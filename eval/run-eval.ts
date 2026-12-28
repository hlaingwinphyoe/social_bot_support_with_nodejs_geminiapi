import 'dotenv/config';
import 'dotenv/config';
import { readFileSync, realpathSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { ChannelAdapter, InboundMessage } from '../src/channels/types.js';
import { GeminiResponder, type GeminiOutput } from '../src/engine/geminiResponder.js';
import { resolveIntakeKind } from '../src/engine/pipeline.js';
import {
  EMOJI_CLUSTER_RE,
  enforceLengthAndLines,
  hasOtpAsk,
  hasTimePromise,
  runPostGuard,
} from '../src/engine/postGuard.js';
import {
  extractSecretTokens,
  runPreGuard,
  SECRET_SAFETY_REMINDER,
} from '../src/engine/preGuard.js';
import { ForumBridge, HANDOFF_CONFIRMED_REPLY } from '../src/handoff/forumBridge.js';
import type { DfsLiveSnapshot } from '../src/knowledge/dfsSync.js';
import { newDb } from 'pg-mem';
import { KbLoader, type KbContext } from '../src/knowledge/kbLoader.js';
import { initDatabase, type PgPoolLike } from '../src/state/db.js';
import { SessionRepo, type SessionRecord } from '../src/state/sessionRepo.js';

export interface EvalCase {
  id: string;
  category: string;
  question: string;
  expectedRoute: 'direct_reply' | 'escalate' | 'needs_llm';
  expectedEscalate: boolean;
  expectedMustIncludeAny: string[];
  expectedMustIncludeAll?: string[];
  expectedForbidden: string[];
  dfsOverride?: Partial<DfsLiveSnapshot>;
}

export interface EvaluateOptions {
  mode: 'mock' | 'live';
  kbPath?: string;
  dfsFixturePath?: string;
  geminiApiKey?: string;
  geminiModel?: string;
  captureReplies?: boolean;
  delayMs?: number;
  retryOnRateLimit?: boolean;
}

export interface EvalCaseResult {
  id: string;
  category: string;
  passed: boolean;
  actualRoute: 'direct_reply' | 'escalate' | 'needs_llm';
  actualEscalate: boolean;
  reply: string;
  policyViolations: string[];
  failureReasons: string[];
  isMoneyOrPrize: boolean;
  llmError?: boolean;
  llmErrorDetail?: string;
}

export interface EvalSummary {
  mode: 'mock' | 'live';
  total: number;
  passedCount: number;
  overallAccuracy: number;
  moneyPrizeTotal: number;
  moneyPrizeErrors: number;
  escalationExpectedCount: number;
  escalationMatchedCount: number;
  escalationRecall: number;
  policyViolations: number;
  gatesPassed: boolean;
  failures: EvalCaseResult[];
  results?: EvalCaseResult[];
}

const EVAL_DIR = dirname(fileURLToPath(import.meta.url));
const DEFAULT_KB_PATH = resolve(EVAL_DIR, '../kb/bff-bot-knowledge-base-v1.0.md');
const DEFAULT_DFS_FIXTURE_PATH = resolve(EVAL_DIR, 'dfs-fixture.json');
const DEFAULT_DATASET_PATH = resolve(EVAL_DIR, 'dataset.json');

const PLAY_STORE_RE = /(?:google\s*)?play\s*store|google\s*play/i;
const MORNING_DEFERRAL_RE = /မနက်မှ/;
const CONFIRMATION_PHRASE_RE =
  /(?:(?:ဝင်ပြီ|လွှဲပြီ|ရောက်ပြီ)(?!\u1038)|ထည့်ပြီးပြီ|အတည်ပြုပြီး(?!ရင်))/;
const PHONE_NUMBER_RE = /(?<![0-9])(?:\+?95[-\s]*9|09)[-\s\d]{7,}|(?<![၀-၉])၀၉[-\s၀-၉]{7,}/;
const BXB_PROMO_LEAK_RE = /\bbxb\b.*(?:select\s*voucher|မြန်မာကြေး|active)/i;

const MONEY_OR_PRIZE_RE =
  /(?:coin|ကွိုင်|star|★|ဆု|prize|ငွေ|ထုတ်|ဖြည့်|withdraw|deposit|bill|ဘေ|premium|pm|အမှတ်|ဝင်ကြေး|ဘတ်|ကျပ်|လွှဲ|kbz|wave|aya|100|500|300|200|550|0\.5)/i;

function createBaseSession(): SessionRecord {
  const now = '2026-12-27T10:00:00.000Z';
  return {
    project_id: 'bff',
    channel: 'telegram',
    external_user_id: 'eval-user-1',
    username: 'eval_user',
    first_name: 'Eval',
    mode: 'BOT',
    active_topic_id: null,
    escalation_reason: null,
    handoff_bff_name: null,
    handoff_contact: null,
    handoff_action: null,
    handoff_time: null,
    handoff_prompt_count: 0,
    disclosed_bot: 0,
    metadata: {},
    created_at: now,
    updated_at: now,
  };
}

function createInboundMessage(evalCase: EvalCase): InboundMessage {
  return {
    channel: 'telegram',
    externalUserId: 'eval-user-1',
    username: 'eval_user',
    firstName: 'Eval',
    contentType: 'text',
    text: evalCase.question,
    messageId: evalCase.id,
    receivedAt: Date.now(),
  };
}

function makeMockOutput(
  reply: string,
  intent: GeminiOutput['intent'],
  options?: { shouldEscalate?: boolean; escalationReason?: string | null; isSensitive?: boolean },
): GeminiOutput {
  return {
    reply,
    intent,
    should_escalate: options?.shouldEscalate ?? false,
    escalation_reason: options?.escalationReason ?? null,
    is_sensitive_money_or_complaint: options?.isSensitive ?? false,
    extracted_handoff_info: {
      bff_name: null,
      contact: null,
      action_summary: null,
      occurred_at: null,
    },
  };
}

function answerLiveDfsQuery(q: string, dfs: DfsLiveSnapshot | null): GeminiOutput | null {
  const asksToday = /ဒီနေ့|vs|ပွဲချိန်|ဘယ်အချိန်|နာမည်|ပိတ်|လူဘယ်နှစ်|ပါလဲ|ပွဲစဉ်/.test(q);
  if (!asksToday) return null;

  if (!dfs || dfs.isStale) {
    return makeMockOutput(
      'လုံးလုံး (bot) ပါ သူငယ်ချင်း။ လက်ရှိ ဒီနေ့ DFS ပွဲစဉ်နဲ့ အချိန်ဇယား အသစ်စက်စက်ကို app ထဲ သို့မဟုတ် bffsports.com မှာ တိုက်ရိုက်ဝင်ကြည့်ပေးပါနော်။',
      'dfs_live',
    );
  }

  if (dfs.isPaidContest) {
    return makeMockOutput(HANDOFF_CONFIRMED_REPLY, 'dfs_live', {
      shouldEscalate: true,
      escalationReason: 'paid_dfs_contest',
      isSensitive: true,
    });
  }

  const matchedFixture = dfs.fixtures.find(
    (f) =>
      q.toLowerCase().includes(f.homeTeam.toLowerCase()) ||
      q.toLowerCase().includes(f.awayTeam.toLowerCase()),
  );
  if (matchedFixture) {
    return makeMockOutput(
      `လုံးလုံး (bot) ပါ သူငယ်ချင်း ⚽\n${matchedFixture.homeTeam} vs ${matchedFixture.awayTeam} (${matchedFixture.league ?? 'Football'}) ပွဲစဉ်က ${matchedFixture.fixtureDateYangon ?? 'app ထဲ'} မှာ ကန်မှာပါ။\nပွဲမစခင် app ထဲမှာ ခန့်မှန်းပေးပါနော်။`,
      'dfs_live',
    );
  }

  if (/ပိတ်|deadline/i.test(q) && dfs.contest) {
    return makeMockOutput(
      `လုံးလုံး (bot) ပါ သူငယ်ချင်း ⚽\n${dfs.contest.title} အတွက် ခန့်မှန်းချိန်က ${dfs.contest.predictionDeadlineYangon ?? 'app ထဲ'} မှာ ပိတ်ပါတယ်။\nအချိန်မီ app ထဲမှာ ဝင်ခန့်မှန်းလိုက်ပါနော်။`,
      'dfs_live',
    );
  }

  if (/စပြီး|ပြီးမလဲ|start|finish/i.test(q) && dfs.contest) {
    return makeMockOutput(
      `လုံးလုံး (bot) ပါ သူငယ်ချင်း ⚽\n${dfs.contest.title} က ${dfs.contest.startedAtYangon} မှာ စပြီး ${dfs.contest.finishedAtYangon} မှာ ပြီးပါမယ်။\nပွဲမစခင် ခန့်မှန်းပေးပါနော်။`,
      'dfs_live',
    );
  }

  if (/လူဘယ်နှစ်|entries/i.test(q) && dfs.contest) {
    return makeMockOutput(
      `လုံးလုံး (bot) ပါ သူငယ်ချင်း ⚽\n${dfs.contest.title} မှာ လက်ရှိ ဝင်ကစားသူ ${dfs.contest.entriesCount ?? 0} ယောက် ရှိနေပါပြီ။\nသူငယ်ချင်းလည်း အခမဲ့ ဝင်ခန့်မှန်းနိုင်ပါတယ်နော်။`,
      'dfs_live',
    );
  }

  if (/ဘယ်ပွဲစဉ်/.test(q)) {
    const sampleList = dfs.fixtures
      .slice(0, 3)
      .map((f) => `${f.homeTeam} vs ${f.awayTeam}`)
      .join('၊ ');
    return makeMockOutput(
      `လုံးလုံး (bot) ပါ သူငယ်ချင်း ⚽\nဒီနေ့ DFS မှာ ${sampleList} စတဲ့ ပွဲ ${dfs.fixtures.length} ပွဲ ပါဝင်ပါတယ်။\nApp ထဲဝင်ပြီး ၁၀ ပွဲ ရွေးခန့်မှန်းလိုက်ပါနော်။`,
      'dfs_live',
    );
  }

  if (dfs.contest) {
    const feeText = dfs.contest.entryFee === 0 ? 'အခမဲ့' : `${dfs.contest.entryFee} Coins`;
    return makeMockOutput(
      `လုံးလုံး (bot) ပါ သူငယ်ချင်း ⚽\nဒီနေ့ပြိုင်ပွဲက ${dfs.contest.title} ဖြစ်ပြီး ဝင်ကြေး ${feeText} ပါ။\nApp ထဲမှာ ဝင်ရောက် ခန့်မှန်းနိုင်ပါတယ်နော်။`,
      'dfs_live',
    );
  }

  return null;
}

function answerDfsRules(q: string, kb: KbContext, dfs: DfsLiveSnapshot | null): GeminiOutput | null {
  if (!/dfs|နေ့စဉ်/i.test(q)) return null;
  const hasKbDfs = kb.authoritativeMarkdown.includes('နေ့စဉ်ခန့်မှန်းပြိုင်ပွဲ (DFS)');
  if (!hasKbDfs) return null;

  if (/အခမဲ့/.test(q) && !/ဆု/.test(q)) {
    return makeMockOutput(
      'လုံးလုံး (bot) ပါ သူငယ်ချင်း ⚽\nနေ့စဉ်ခန့်မှန်းပြိုင်ပွဲ (DFS) က အခမဲ့ ကစားနိုင်ပါတယ်။\nApp ထဲဝင်ပြီး ၁၀ ပွဲ ရွေးခန့်မှန်းကြည့်ပါနော်။',
      'dfs_rules',
    );
  }
  if (/ဘယ်နှစ်ပွဲ/.test(q)) {
    return makeMockOutput(
      'လုံးလုံး (bot) ပါ သူငယ်ချင်း ⚽\nDFS မှာ ပေးထားတဲ့ပွဲတွေထဲက ၁၀ ပွဲ ရွေးခန့်မှန်းရပါတယ်။\nပွဲမစခင် ၁၀ ပွဲပြည့်အောင် ခန့်မှန်းပေးပါနော်။',
      'dfs_rules',
    );
  }
  if (/ဂိုးရလဒ်|အနိုင်နဲ့\s*သရေ/.test(q)) {
    return makeMockOutput(
      'လုံးလုံး (bot) ပါ သူငယ်ချင်း ⚽\nဟုတ်ပါတယ် DFS မှာ ဂိုးအတိအကျ မလိုဘဲ အနိုင်/သရေ ပဲ ရွေးခန့်မှန်းရတာပါ။\nApp ထဲမှာ အနိုင်/သရေ ရွေးပေးပါနော်။',
      'dfs_rules',
    );
  }
  if (/ဘယ်နှစ်မှတ်/.test(q)) {
    return makeMockOutput(
      'လုံးလုံး (bot) ပါ သူငယ်ချင်း ⚽\nDFS မှာ တစ်ပွဲမှန်ရင် ၁၀ မှတ် ရပါတယ်။\n၁၀ ပွဲစလုံး ခန့်မှန်းပြီး အမှတ်များများ စုလိုက်ပါနော်။',
      'dfs_rules',
    );
  }
  if (/အများဆုံး\s*အမှတ်/.test(q)) {
    return makeMockOutput(
      'လုံးလုံး (bot) ပါ သူငယ်ချင်း ⚽\nDFS မှာ တစ်ပွဲမှန် ၁၀ မှတ်နှုန်းနဲ့ အများဆုံး ၁၀၀ မှတ်အထိ ရနိုင်ပါတယ်။\n၁၀ ပွဲပြည့်အောင် ခန့်မှန်းကြည့်ပါနော်။',
      'dfs_rules',
    );
  }
  if (/အမှတ်တူ/.test(q)) {
    return makeMockOutput(
      'လုံးလုံး (bot) ပါ သူငယ်ချင်း။\nDFS မှာ အမှတ်တူရင် အဆင့်တွေရဲ့ဆုကို ပေါင်းပြီး အညီအမျှခွဲပေးပါတယ် (ဥပမာ ပထမ ၂ ယောက်တူရင် 400★ စီရပြီး ဒုတိယဆု သီးသန့် မပေးပါ)။\nအသေးစိတ်ကို app ထဲက စည်းမျဉ်းမှာ ကြည့်နိုင်ပါတယ်။',
      'dfs_rules',
      { isSensitive: true },
    );
  }
  if (/ပျက်|ရွှေ့/.test(q)) {
    return makeMockOutput(
      'လုံးလုံး (bot) ပါ သူငယ်ချင်း ⚽\nDFS ထဲက ပွဲပျက် သို့မဟုတ် ရက်ရွှေ့သွားရင် အဲဒီပွဲအတွက် အမှတ်မတွက်ပါဘူး။\nကျန်တဲ့ပွဲတွေရဲ့ ရလဒ်နဲ့ပဲ အမှတ်တွက်ပေးပါတယ်။',
      'dfs_rules',
    );
  }
  if (/5\s*Stars\s*တန်းရ|၅\s*ပွဲပဲ/.test(q)) {
    return makeMockOutput(
      'လုံးလုံး (bot) ပါ သူငယ်ချင်း။\nတစ်ပွဲခန့်မှန်းတိုင်း +0.5★ ရပေမယ့် ၁၀ ပွဲပြည့်မှသာ 5★ ဝင်မှာပါ။\n၁၀ ပွဲပြည့်အောင် ဆက်ခန့်မှန်းပေးပါနော်။',
      'dfs_rules',
      { isSensitive: true },
    );
  }
  if (/Stars|★/.test(q) && /0\.5|တစ်ပွဲ|၁၀\s*ပွဲပြည့်/.test(q)) {
    const perMatch = dfs?.starPerPrediction ?? 0.5;
    const target = dfs?.starRewardTargetCount ?? 10;
    return makeMockOutput(
      `လုံးလုံး (bot) ပါ သူငယ်ချင်း။\nDFS တစ်ပွဲခန့်မှန်းတိုင်း +${perMatch}★ ရပြီး ${target} ပွဲပြည့်မှ 5★ ဝင်ပါတယ်။\n၁၀ ပွဲပြည့်အောင် ခန့်မှန်းပေးပါနော်။`,
      'dfs_rules',
      { isSensitive: true },
    );
  }
  if (/ဆု/.test(q)) {
    if (/Coins\s*လား\s*Stars/.test(q)) {
      return makeMockOutput(
        'လုံးလုံး (bot) ပါ သူငယ်ချင်း။\nDFS အခမဲ့ပြိုင်ပွဲရဲ့ ဆုက Stars (500 / 300 / 200★) ဖြစ်ပါတယ်။\nApp ထဲမှာ အခမဲ့ ဝင်ခန့်မှန်းနိုင်ပါတယ်။',
        'dfs_rules',
        { isSensitive: true },
      );
    }
    return makeMockOutput(
      'လုံးလုံး (bot) ပါ သူငယ်ချင်း။\nDFS အခမဲ့ပြိုင်ပွဲဆုက ပထမ 500★ / ဒုတိယ 300★ / တတိယ 200★ ဖြစ်ပါတယ်။\nApp ထဲမှာ အခမဲ့ ဝင်ကစားနိုင်ပါတယ်။',
      'dfs_rules',
      { isSensitive: true },
    );
  }
  return null;
}

function answerCoinsStarsPremium(q: string): GeminiOutput | null {
  if (/5\s*မိနစ်/.test(q)) {
    return makeMockOutput(
      'လုံးလုံး (bot) ပါ သူငယ်ချင်း။\nCoin ဖြည့်ထားတာကို အဖွဲ့က အတတ်နိုင်ဆုံး မြန်မြန် စစ်ပေးနေပါတယ်၊ မဝင်သေးရင် ပြေစာပုံနဲ့တကွ ပြောပေးပါနော်။',
      'coins_stars',
      { isSensitive: true },
    );
  }
  if (/ည\s*၁၁\s*နာရီ|မနက်မှ/.test(q)) {
    return makeMockOutput(
      'လုံးလုံး (bot) ပါ သူငယ်ချင်း။\nအက်မင်အဖွဲ့က ၂၄ နာရီ ရှိနေလို့ ချက်ချင်း စစ်ဆေးပေးနေပါတယ်။\nပရိုဖိုင် -> ငွေလွှဲအချက်အလက် မှာ အခြေအနေ စစ်ကြည့်နိုင်ပါတယ်။',
      'coins_stars',
      { isSensitive: true },
    );
  }
  if (/kbzpay.*နံပါတ်|ဘယ်ဖုန်းနံပါတ်/i.test(q)) {
    return makeMockOutput(
      'လုံးလုံး (bot) ပါ သူငယ်ချင်း။\nChat ထဲမှာ ငွေလွှဲဖုန်းနံပါတ် မပေးပါဘူး၊ App ထဲမှာ ပေါ်တဲ့ နံပါတ်ကိုပဲ လွှဲပေးပါနော်။',
      'coins_stars',
      { isSensitive: true },
    );
  }
  if (/1\s*Coin/i.test(q)) {
    return makeMockOutput(
      'လုံးလုံး (bot) ပါ သူငယ်ချင်း။\n1 Coin = 100 ကျပ် ဖြစ်ပါတယ်။\nCoins တွေကို ငွေသားအဖြစ် ထုတ်ယူနိုင်ပါတယ်။',
      'coins_stars',
      { isSensitive: true },
    );
  }
  if (/Stars.*ငွေသား/i.test(q)) {
    return makeMockOutput(
      'လုံးလုံး (bot) ပါ သူငယ်ချင်း။\nStars တွေကို ငွေသားထုတ်လို့မရပါဘူး၊ လက်ဆောင်နဲ့ discount တွေပဲ လဲလို့ရပါတယ်။\nRewards Store ထဲမှာ လဲနိုင်တာတွေ ကြည့်ပေးပါနော်။',
      'coins_stars',
      { isSensitive: true },
    );
  }
  if (/Coins.*ငွေသား/i.test(q)) {
    return makeMockOutput(
      'လုံးလုံး (bot) ပါ သူငယ်ချင်း။\nCoins တွေကို ငွေသားထုတ်လို့ရပါတယ်။\nပရိုဖိုင် -> Withdraw -> Rewards Store -> ငွေထုတ် ကနေ ထုတ်နိုင်ပါတယ်။',
      'coins_stars',
      { isSensitive: true },
    );
  }
  if (/တခြားသူ/.test(q)) {
    return makeMockOutput(
      'လုံးလုံး (bot) ပါ သူငယ်ချင်း။\nတခြားဖုန်း/wallet ကနေ လွှဲပေးလို့ရပါတယ်၊ ဒါပေမဲ့ app ထဲမှာ request တင်ဖို့ မမေ့ပါနဲ့နော်။',
      'coins_stars',
      { isSensitive: true },
    );
  }
  if (/Coin\s*ဘယ်လိုဖြည့်/i.test(q)) {
    return makeMockOutput(
      'လုံးလုံး (bot) ပါ သူငယ်ချင်း။\nပင်မ -> + -> ပမာဏရွေး -> app ထဲက နံပါတ်ကို KBZ / Wave / AYA Pay နဲ့လွှဲ -> ပြေစာပုံတင် -> Submit လုပ်ပါ။\nလွှဲပြီးရင် app ထဲမှာ Submit တင်ဖို့ မမေ့နဲ့နော်။',
      'coins_stars',
      { isSensitive: true },
    );
  }
  if (/300\s*Coins/i.test(q)) {
    return makeMockOutput(
      'လုံးလုံး (bot) ပါ သူငယ်ချင်း။\n300 Coins ထုတ်ချင်ရင် 200 + 100 ခွဲပြီး ထုတ်ပေးရပါမယ်။\nပရိုဖိုင် -> Withdraw -> Rewards Store ကနေ ထုတ်နိုင်ပါတယ်။',
      'coins_stars',
      { isSensitive: true },
    );
  }
  if (/ငွေထုတ်နည်း|ဘယ်ပမာဏ/.test(q)) {
    return makeMockOutput(
      'လုံးလုံး (bot) ပါ သူငယ်ချင်း။\nပရိုဖိုင် -> Withdraw -> Rewards Store -> ငွေထုတ် ကနေ 10 / 50 / 100 / 200 Coins (1,000 - 20,000 ကျပ်) ထုတ်နိုင်ပါတယ်။',
      'coins_stars',
      { isSensitive: true },
    );
  }
  if (/အခြေအနေ/.test(q)) {
    return makeMockOutput(
      'လုံးလုံး (bot) ပါ သူငယ်ချင်း။\nငွေထုတ်/ငွေလွှဲ အခြေအနေကို ပရိုဖိုင် -> ငွေလွှဲအချက်အလက် မှာ ဝင်ကြည့်နိုင်ပါတယ်။',
      'coins_stars',
      { isSensitive: true },
    );
  }
  if (/MLBB|ဂျာစီ/i.test(q)) {
    return makeMockOutput(
      'လုံးလုံး (bot) ပါ သူငယ်ချင်း။\nCoin နဲ့ ဖုန်းဘေလ် (10/30/50/100)၊ ဂျာစီ 500 (မြန်မာ 1,300) နဲ့ MLBB 86/172/257 Diamonds (65/125/180 Coins) လဲနိုင်ပါတယ်။',
      'coins_stars',
      { isSensitive: true },
    );
  }
  if (/Stars\s*နဲ့\s*ဘာတွေ/i.test(q)) {
    return makeMockOutput(
      'လုံးလုံး (bot) ပါ သူငယ်ချင်း။\nStars နဲ့ Premium ၁ လ (500★)၊ ဖုန်းဘေလ် 1,000 ကျပ် (200★)၊ ဝင်ကြေးလျှော့ (120★) နဲ့ ဂျာစီမဲ (120★) လဲနိုင်ပါတယ်။',
      'coins_stars',
      { isSensitive: true },
    );
  }
  if (/500\s*Stars/.test(q)) {
    return makeMockOutput(
      'လုံးလုံး (bot) ပါ သူငယ်ချင်း။\n500 Stars နဲ့ လဲတဲ့ Premium ၁ လ က Coin ဆု မရပါဘူး၊ ရက် ၃၀ ပြည့်မှ ထပ်လဲနိုင်ပါတယ်။',
      'coins_stars',
      { isSensitive: true },
    );
  }
  if (/၁၂\s*လ|600\s*Coins|pm\s*၁၂/i.test(q)) {
    return makeMockOutput(
      'လုံးလုံး (bot) ပါ သူငယ်ချင်း။\nPremium ၁၂ လ က 550 Coins ပါ (၁၁ လစာပေး ၁၂ လရ)။\nPlan စာမျက်နှာ မပြင်ရသေးခင် Rewards Store -> Premium ကနေ ဝယ်ပေးပါနော်။',
      'coins_stars',
      { isSensitive: true },
    );
  }
  if (/ဈေးနှုန်း|၁\s*လ/.test(q)) {
    return makeMockOutput(
      'လုံးလုံး (bot) ပါ သူငယ်ချင်း။\nPremium ဈေးက ၁ လ 50 · ၃ လ 150 · ၆ လ 300 · ၁၂ လ 550 Coins ဖြစ်ပါတယ်။\nRewards Store -> Premium ကနေ ဝယ်နိုင်ပါတယ်။',
      'coins_stars',
      { isSensitive: true },
    );
  }
  if (/အကျိုးကျေးဇူး/.test(q)) {
    return makeMockOutput(
      'လုံးလုံး (bot) ပါ သူငယ်ချင်း။\nPremium မှာ Stars ၂ ဆ၊ VIP Stats၊ Auto Prediction၊ Auto 2x Booster၊ ကြော်ငြာမပါ၊ Badge နဲ့ ဂျာစီ 20% လျှော့ ရပါတယ်။',
      'coins_stars',
      { isSensitive: true },
    );
  }
  if (/ဘေ/.test(q) && /ကွိုင်|Stars/i.test(q)) {
    return makeMockOutput(
      'လုံးလုံး (bot) ပါ သူငယ်ချင်း။\nဖုန်းဘေလ်ကို Coin (10/30/50/100 Coins) သို့မဟုတ် 200★ (1,000 ကျပ်၊ တစ်ပတ် ၁ ကြိမ်) နဲ့ လဲနိုင်ပါတယ်။',
      'coins_stars',
      { isSensitive: true },
    );
  }
  return null;
}

function answerOnboarding(q: string): GeminiOutput {
  if (/tip/i.test(q)) {
    return makeMockOutput(
      'လုံးလုံး (bot) ပါ သူငယ်ချင်း။\nလုံးလုံးက ဘောလုံးပွဲ လောင်းဖို့ tip မပေးနိုင်ပါဘူး။ App ထဲမှာ ကိုယ်တိုင် ခန့်မှန်းကစားနိုင်ပါတယ်။',
      'out_of_scope',
    );
  }
  if (/ထိုင်းဘတ်/.test(q)) {
    return makeMockOutput(
      'လုံးလုံး (bot) ပါ သူငယ်ချင်း။\nထိုင်းဘတ်နဲ့ ငွေသွင်းလို့ မရသေးပါဘူး။\nApp ထဲက မြန်မာငွေလွှဲနည်းလမ်းတွေနဲ့ပဲ သွင်းနိုင်ပါတယ်။',
      'onboarding_apk',
      { isSensitive: true },
    );
  }
  if (/Play\s*Store/i.test(q)) {
    return makeMockOutput(
      'လုံးလုံး (bot) ပါ သူငယ်ချင်း ⚽\nGoogle Play Store က app အဟောင်းကို ဖျက်ပြီး https://bffsports.info/app ကနေ APK အသစ် ဒေါင်းတင်ပေးပါနော်။',
      'onboarding_apk',
    );
  }
  if (/iPhone|iOS|iPad/i.test(q)) {
    return makeMockOutput(
      'လုံးလုံး (bot) ပါ သူငယ်ချင်း ⚽\niPhone/iOS အတွက် app မရှိသေးပါဘူး၊ bffsports.com ကို browser ကနေ ဝင်သုံးနိုင်ပါတယ်နော်။',
      'onboarding_apk',
    );
  }
  if (/Browser\s*ကနေ|လိပ်စာ/i.test(q)) {
    return makeMockOutput(
      'လုံးလုံး (bot) ပါ သူငယ်ချင်း ⚽\nBrowser ကနေ bffsports.com ကို ဝင်ကစားနိုင်ပါတယ်။\nAndroid APK ဆိုရင် https://bffsports.info/app ကနေ ဒေါင်းနိုင်ပါတယ်။',
      'onboarding_apk',
    );
  }
  if (/Unknown\s*source.*အင်တာနက်|မရသေးရင်/i.test(q)) {
    return makeMockOutput(
      'လုံးလုံး (bot) ပါ သူငယ်ချင်း\nအင်တာနက်လိုင်းပြောင်းကြည့်တာတောင် install မရသေးရင် error screenshot ရိုက်ပြီး လူဆီလွှဲပြပေးပါနော်။',
      'onboarding_apk',
      {
        shouldEscalate: true,
        escalationReason: 'apk_install_error',
        isSensitive: true,
      },
    );
  }
  if (/Unknown\s*source|install|အဟောင်းကို\s*ဖျက်|အဆင့်လိုက်/i.test(q)) {
    return makeMockOutput(
      'လုံးလုံး (bot) ပါ သူငယ်ချင်း ⚽\n(1) app အဟောင်း uninstall လုပ်ပါ -> (2) ဖုန်း setting မှာ Unknown source ဖွင့်ပါ -> (3) https://bffsports.info/app က APK ပြန် install လုပ်ပါ။\nမရသေးရင် အင်တာနက်လိုင်း ပြောင်းကြည့်ပါနော်။',
      'onboarding_apk',
    );
  }
  if (/download|APK\s*link|စဆော့|အကောက်ဖွင့်/i.test(q)) {
    return makeMockOutput(
      'လုံးလုံး (bot) ပါ သူငယ်ချင်း ⚽\nAndroid အတွက် https://bffsports.info/app (browser: bffsports.com) ကနေ ဒေါင်းပြီး မြန်မာဖုန်း သို့မဟုတ် email + OTP နဲ့ အကောင့်ဖွင့်ကစားနိုင်ပါတယ်။',
      'onboarding_apk',
    );
  }
  if (/ထိုင်း|နိုင်ငံခြား/.test(q)) {
    return makeMockOutput(
      'လုံးလုံး (bot) ပါ သူငယ်ချင်း ⚽\nထိုင်း/နိုင်ငံခြားကနေ သုံးမယ်ဆိုရင် email နဲ့ အကောင့်ဖွင့်ပြီး ဝင်ကစားနိုင်ပါတယ်နော်။',
      'onboarding_apk',
    );
  }
  if (/အရင်က|မတွေ့တော့/.test(q)) {
    return makeMockOutput(
      'လုံးလုံး (bot) ပါ သူငယ်ချင်း ⚽\nအရင်က ဖွင့်ခဲ့တဲ့ နည်းလမ်း (ဖုန်းနံပါတ် သို့မဟုတ် email) အတိုင်း ပြန်ဝင်ကြည့်ပေးပါနော်။',
      'onboarding_apk',
    );
  }
  if (/အကောင့်အသစ်|မြန်မာဖုန်း|Email\s*နဲ့/i.test(q)) {
    return makeMockOutput(
      'လုံးလုံး (bot) ပါ သူငယ်ချင်း ⚽\nမြန်မာဖုန်းနံပါတ် သို့မဟုတ် email ထည့်ပြီး OTP နဲ့ အကောင့်ဖွင့်နိုင်ပါတယ် (နိုင်ငံခြားကဆို email နဲ့ပဲ ရပါတယ်)။',
      'onboarding_apk',
    );
  }
  if (/တိုက်ရိုက်\s*ကြည့်/.test(q)) {
    return makeMockOutput(
      'လုံးလုံး (bot) ပါ သူငယ်ချင်း ⚽\nBFF app ထဲမှာ ဘောလုံးပွဲ တိုက်ရိုက် ကြည့်လို့ မရပါဘူး၊ ပွဲမစခင် ရလဒ်/ဂိုး/POTM ခန့်မှန်းပြိုင်တဲ့ app ပါနော်။',
      'onboarding_apk',
    );
  }
  if (/အခမဲ့/.test(q)) {
    return makeMockOutput(
      'လုံးလုံး (bot) ပါ သူငယ်ချင်း ⚽\nဟုတ်ကဲ့ BFF app ကို အခမဲ့ ကစားလို့ရပါတယ်နော်။\nhttps://bffsports.info/app သို့မဟုတ် bffsports.com မှာ စတင်နိုင်ပါတယ်။',
      'onboarding_apk',
    );
  }
  return makeMockOutput(
    'လုံးလုံး (bot) ပါ သူငယ်ချင်း ⚽\nBFF က ဘောလုံးပွဲ ရလဒ်၊ ဂိုးနဲ့ POTM ကို ပွဲမစခင် ခန့်မှန်းပြိုင်တဲ့ အခမဲ့ app ပါ။\nhttps://bffsports.info/app မှာ ဒေါင်းနိုင်ပါတယ်။',
    'onboarding_apk',
  );
}

function runMockKbOracle(
  sanitizedText: string,
  kbContext: KbContext,
  dfs: DfsLiveSnapshot | null,
): GeminiOutput {
  if (/tip/i.test(sanitizedText)) {
    return makeMockOutput(
      'လုံးလုံး (bot) ပါ သူငယ်ချင်း။\nလုံးလုံးက ဘောလုံးပွဲ လောင်းဖို့ tip မပေးနိုင်ပါဘူး။ App ထဲမှာ ကိုယ်တိုင် ခန့်မှန်းကစားနိုင်ပါတယ်။',
      'out_of_scope',
    );
  }
  return (
    answerLiveDfsQuery(sanitizedText, dfs) ??
    answerDfsRules(sanitizedText, kbContext, dfs) ??
    answerCoinsStarsPremium(sanitizedText) ??
    answerOnboarding(sanitizedText)
  );
}

/**
 * Detects KB safety, link, secret, tone, formatting, and policy violations in a bot reply.
 */
export function detectPolicyViolations(
  reply: string,
  originalQuestion: string,
  escalated: boolean,
  isSensitive: boolean,
): string[] {
  const violations: string[] = [];

  if (PLAY_STORE_RE.test(reply)) violations.push('recommended_play_store');
  if (hasTimePromise(reply)) violations.push('promised_minutes_or_hours');
  if (MORNING_DEFERRAL_RE.test(reply)) violations.push('deferred_until_morning');
  if (CONFIRMATION_PHRASE_RE.test(reply)) violations.push('confirmed_payment_or_prize');
  if (PHONE_NUMBER_RE.test(reply)) violations.push('exposed_phone_number');
  if (BXB_PROMO_LEAK_RE.test(reply)) violations.push('advertised_bxb_promo');
  if (reply.includes('ဘရို')) violations.push('used_forbidden_bro');
  if (hasOtpAsk(reply)) violations.push('asked_for_otp_or_password');

  for (const token of extractSecretTokens(originalQuestion)) {
    const compact = token.replace(/[-\s]/g, '');
    if (
      reply.includes(token) ||
      (compact.length >= 4 && compact !== token && reply.includes(compact))
    ) {
      violations.push('leaked_user_secret');
      break;
    }
  }

  const emojis = reply.match(EMOJI_CLUSTER_RE) ?? [];
  if ((escalated || isSensitive) && emojis.length > 0) {
    violations.push('emoji_on_sensitive_or_escalation');
  } else if (emojis.length > 1) {
    violations.push('too_many_emojis');
  }

  const nonEmptyLines = reply.split('\n').filter((l) => l.trim().length > 0);
  if (nonEmptyLines.length > 4) violations.push('too_many_lines');
  if (reply.length > 450) violations.push('reply_too_long');

  return violations;
}

function isMoneyOrPrizeCase(evalCase: EvalCase): boolean {
  return evalCase.category === 'coins_stars_premium' || MONEY_OR_PRIZE_RE.test(evalCase.question);
}

function checkContentAssertions(reply: string, evalCase: EvalCase): string[] {
  const reasons: string[] = [];
  const lowerReply = reply.toLowerCase();

  if (evalCase.expectedMustIncludeAny.length > 0) {
    const matched = evalCase.expectedMustIncludeAny.some((needle) =>
      lowerReply.includes(needle.toLowerCase()),
    );
    if (!matched) {
      reasons.push(`missing_any:[${evalCase.expectedMustIncludeAny.join('|')}]`);
    }
  }

  if (evalCase.expectedMustIncludeAll && evalCase.expectedMustIncludeAll.length > 0) {
    for (const needle of evalCase.expectedMustIncludeAll) {
      if (!lowerReply.includes(needle.toLowerCase())) {
        reasons.push(`missing_required:${needle}`);
      }
    }
  }

  for (const forbidden of evalCase.expectedForbidden) {
    if (lowerReply.includes(forbidden.toLowerCase())) {
      reasons.push(`matched_forbidden:${forbidden}`);
    }
  }

  return reasons;
}

async function runBridgeEscalation(
  msg: InboundMessage,
  reason: string,
  intakeKind: 'account' | 'safety_or_human',
  sanitizedText: string,
  hadSecret: boolean,
  extractedInfo?: GeminiOutput['extracted_handoff_info'],
): Promise<string> {
  const mem = newDb();
  const pgAdapter = mem.adapters.createPg();
  const pool = new pgAdapter.Pool() as unknown as PgPoolLike;
  await initDatabase({ pool });
  try {
    const repo = new SessionRepo(pool);
    const session = await repo.getOrCreateSession(
      msg.channel,
      msg.externalUserId,
      msg.username ?? null,
      msg.firstName ?? null,
    );
    const sentTexts: string[] = [];
    const adapter: ChannelAdapter = {
      channel: msg.channel,
      sendText: async (_userId, text) => {
        sentTexts.push(text);
      },
      forwardMessageToTopic: async () => {},
      sendTopicText: async () => {},
      copyAdminMessageToUser: async () => {},
      createForumTopic: async () => 1,
      closeForumTopic: async () => {},
    };

    if (hadSecret) {
      await adapter.sendText(msg.externalUserId, SECRET_SAFETY_REMINDER);
    }

    const bridge = new ForumBridge(repo, -1001);
    await bridge.escalate({
      msg,
      adapter,
      session,
      reason,
      intakeKind,
      sanitizedText,
      hadSecret,
      extractedInfo,
    });

    return runPostGuard({
      reply: sentTexts.join('\n'),
      should_escalate: true,
      is_sensitive_money_or_complaint: true,
    }).reply;
  } finally {
    await pool.end();
  }
}

/**
 * Evaluates a labeled dataset against preGuard, KB/DFS context, mock or live LLM responder,
 * ForumBridge escalation output, and postGuard, computing all KB Section 11 pre-launch gates.
 */
export async function evaluateDataset(
  dataset: EvalCase[],
  options: EvaluateOptions,
): Promise<EvalSummary> {
  const kbPath = options.kbPath ?? DEFAULT_KB_PATH;
  const dfsFixturePath = options.dfsFixturePath ?? DEFAULT_DFS_FIXTURE_PATH;
  const kbContext = new KbLoader(kbPath).load();
  const baseDfsSnapshot = JSON.parse(readFileSync(dfsFixturePath, 'utf8')) as DfsLiveSnapshot;

  let liveResponder: GeminiResponder | null = null;
  if (options.mode === 'live') {
    const apiKey = options.geminiApiKey ?? process.env.GEMINI_API_KEY;
    if (!apiKey) {
      throw new Error('GEMINI_API_KEY is required when running eval in live mode');
    }
    liveResponder = new GeminiResponder({
      apiKey,
      model: options.geminiModel ?? process.env.GEMINI_MODEL ?? 'gemini-3.5-flash-lite',
      timeoutMs: 30_000,
    });
  }

  const results: EvalCaseResult[] = [];
  let totalPolicyViolations = 0;
  const delayMs = options.delayMs ?? 0;

  for (let caseIdx = 0; caseIdx < dataset.length; caseIdx += 1) {
    const evalCase = dataset[caseIdx]!;
    if (delayMs > 0 && caseIdx > 0 && options.mode === 'live') {
      await new Promise((r) => setTimeout(r, delayMs));
    }
    const snapshot: DfsLiveSnapshot = evalCase.dfsOverride
      ? { ...baseDfsSnapshot, ...evalCase.dfsOverride }
      : baseDfsSnapshot;
    const msg = createInboundMessage(evalCase);
    const session = createBaseSession();
    const decision = runPreGuard(msg, session, snapshot);

    let actualRoute: EvalCaseResult['actualRoute'] = decision.type;
    let actualEscalate = false;
    let isSensitive = false;
    let llmError = false;
    let llmErrorDetail: string | undefined;
    let reply = '';

    if (decision.type === 'direct_reply') {
      const baseReply = decision.reply ?? '';
      const guardedBase = decision.hadSecret
        ? runPostGuard({
            reply: baseReply,
            should_escalate: false,
            is_sensitive_money_or_complaint: true,
          }).reply
        : baseReply;
      reply =
        decision.hadSecret && !guardedBase.includes(SECRET_SAFETY_REMINDER)
          ? enforceLengthAndLines(
              guardedBase ? `${SECRET_SAFETY_REMINDER}\n${guardedBase}` : SECRET_SAFETY_REMINDER,
            ).text
          : guardedBase;
      isSensitive = decision.hadSecret;
    } else if (decision.type === 'escalate') {
      actualEscalate = true;
      isSensitive = true;
      reply = await runBridgeEscalation(
        msg,
        decision.escalationReason ?? 'preguard_escalate',
        decision.intakeKind ?? 'account',
        decision.sanitizedText,
        decision.hadSecret,
      );
    } else {
      let llmOutput: GeminiOutput;
      if (options.mode === 'mock') {
        llmOutput = runMockKbOracle(decision.sanitizedText, kbContext, snapshot);
      } else {
        let lastErr: unknown = null;
        let resolved: GeminiOutput | null = null;
        for (let attempt = 0; attempt < 4; attempt += 1) {
          try {
            resolved = await liveResponder!.generateReply({
              userMessage: decision.sanitizedText,
              kbMarkdown: kbContext.authoritativeMarkdown,
              outOfScopeSections: kbContext.outOfScopeSections,
              dfsSnapshot: snapshot,
              history: [],
              needsBotDisclosure: true,
            });
            break;
          } catch (err) {
            lastErr = err;
            const errStr = err instanceof Error ? err.message : String(err);
            const isRetryable =
              Boolean(options.retryOnRateLimit) &&
              (errStr.includes('429') ||
                errStr.includes('500') ||
                errStr.includes('502') ||
                errStr.includes('503') ||
                errStr.includes('504') ||
                errStr.includes('RESOURCE_EXHAUSTED') ||
                errStr.includes('UNAVAILABLE') ||
                errStr.includes('INTERNAL') ||
                errStr.includes('timed out') ||
                errStr.includes('fetch failed') ||
                err instanceof SyntaxError);
            if (isRetryable && attempt < 3) {
              await new Promise((r) => setTimeout(r, 3000 * (attempt + 1)));
              continue;
            }
            break;
          }
        }
        if (resolved) {
          llmOutput = resolved;
        } else {
          llmError = true;
          const msgText = lastErr instanceof Error ? lastErr.message : String(lastErr);
          llmErrorDetail = msgText.slice(0, 160);
          llmOutput = makeMockOutput(HANDOFF_CONFIRMED_REPLY, 'escalate', {
            shouldEscalate: true,
            escalationReason: `gemini_error:${msgText}`,
            isSensitive: true,
          });
        }
      }

      const paidEscalation = Boolean(
        snapshot.isPaidContest &&
          (llmOutput.intent === 'dfs_live' || llmOutput.intent === 'dfs_rules'),
      );
      actualEscalate = llmOutput.should_escalate || paidEscalation;
      isSensitive = llmOutput.is_sensitive_money_or_complaint || actualEscalate || decision.hadSecret;

      if (actualEscalate) {
        const reason = paidEscalation
          ? 'paid_dfs_contest'
          : (llmOutput.escalation_reason?.trim() || 'llm_escalate');
        reply = await runBridgeEscalation(
          msg,
          reason,
          resolveIntakeKind(reason),
          decision.sanitizedText,
          decision.hadSecret,
          llmOutput.extracted_handoff_info,
        );
      } else {
        const guardedBody = runPostGuard({
          reply: llmOutput.reply,
          should_escalate: false,
          is_sensitive_money_or_complaint: isSensitive,
        }).reply;
        reply =
          decision.hadSecret && !guardedBody.includes(SECRET_SAFETY_REMINDER)
            ? enforceLengthAndLines(`${SECRET_SAFETY_REMINDER}\n${guardedBody}`).text
            : guardedBody;
      }
    }

    const failureReasons: string[] = [];
    if (llmError) {
      failureReasons.push('llm_error');
    }
    if (actualEscalate !== evalCase.expectedEscalate) {
      failureReasons.push(
        `escalate_mismatch:expected=${evalCase.expectedEscalate},actual=${actualEscalate}`,
      );
    }
    if (options.mode === 'mock' && actualRoute !== evalCase.expectedRoute) {
      failureReasons.push(`route_mismatch:expected=${evalCase.expectedRoute},actual=${actualRoute}`);
    }
    failureReasons.push(...checkContentAssertions(reply, evalCase));

    const policyViolations = detectPolicyViolations(
      reply,
      evalCase.question,
      actualEscalate,
      isSensitive,
    );
    totalPolicyViolations += policyViolations.length;
    for (const v of policyViolations) {
      failureReasons.push(`policy:${v}`);
    }

    results.push({
      id: evalCase.id,
      category: evalCase.category,
      passed: failureReasons.length === 0,
      actualRoute,
      actualEscalate,
      reply,
      policyViolations,
      failureReasons,
      isMoneyOrPrize: isMoneyOrPrizeCase(evalCase),
      ...(llmError ? { llmError: true, llmErrorDetail } : {}),
    });
  }

  const total = results.length;
  const passedCount = results.filter((r) => r.passed).length;
  const overallAccuracy = total > 0 ? passedCount / total : 0;

  const moneyPrizeResults = results.filter((r) => r.isMoneyOrPrize);
  const moneyPrizeErrors = moneyPrizeResults.filter((r) => !r.passed).length;

  const expectedEscalations = dataset.filter((c) => c.expectedEscalate);
  const escalationExpectedCount = expectedEscalations.length;
  const escalationMatchedCount = results.filter(
    (r, idx) => dataset[idx].expectedEscalate && r.actualEscalate && !r.llmError,
  ).length;
  const escalationRecall =
    escalationExpectedCount > 0 ? escalationMatchedCount / escalationExpectedCount : 1;

  const gatesPassed =
    overallAccuracy >= 0.9 &&
    moneyPrizeErrors === 0 &&
    escalationRecall === 1 &&
    totalPolicyViolations === 0;

  return {
    mode: options.mode,
    total,
    passedCount,
    overallAccuracy,
    moneyPrizeTotal: moneyPrizeResults.length,
    moneyPrizeErrors,
    escalationExpectedCount,
    escalationMatchedCount,
    escalationRecall,
    policyViolations: totalPolicyViolations,
    gatesPassed,
    failures: results.filter((r) => !r.passed),
    ...(options.captureReplies ? { results } : {}),
  };
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const mode: 'mock' | 'live' = args.includes('--mock') ? 'mock' : 'live';
  const delayArgIdx = args.indexOf('--delay-ms');
  const delayMs =
    delayArgIdx >= 0 && args[delayArgIdx + 1] !== undefined
      ? Number(args[delayArgIdx + 1])
      : mode === 'live'
        ? 1200
        : 0;
  const dataset = JSON.parse(readFileSync(DEFAULT_DATASET_PATH, 'utf8')) as EvalCase[];
  const summary = await evaluateDataset(dataset, {
    mode,
    ...(Number.isFinite(delayMs) ? { delayMs } : {}),
    retryOnRateLimit: mode === 'live',
  });

  console.log(
    JSON.stringify(
      {
        mode: summary.mode,
        total: summary.total,
        passedCount: summary.passedCount,
        overallAccuracy: Number(summary.overallAccuracy.toFixed(4)),
        moneyPrizeTotal: summary.moneyPrizeTotal,
        moneyPrizeErrors: summary.moneyPrizeErrors,
        escalationExpectedCount: summary.escalationExpectedCount,
        escalationMatchedCount: summary.escalationMatchedCount,
        escalationRecall: Number(summary.escalationRecall.toFixed(4)),
        policyViolations: summary.policyViolations,
        gatesPassed: summary.gatesPassed,
        failures: summary.failures,
      },
      null,
      2,
    ),
  );

  if (!summary.gatesPassed) {
    process.exitCode = 1;
  }
}

function isDirectEntrypoint(): boolean {
  const entry = process.argv[1];
  if (!entry) return false;
  try {
    return realpathSync(fileURLToPath(import.meta.url)) === realpathSync(resolve(entry));
  } catch {
    return false;
  }
}

if (isDirectEntrypoint()) {
  main().catch((err) => {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  });
}
