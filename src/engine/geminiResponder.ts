import { GoogleGenAI } from '@google/genai';
import { z } from 'zod';
import type { DfsLiveSnapshot } from '../knowledge/dfsSync.js';
import type { MessageRecord } from '../state/sessionRepo.js';
import { REPLY_ACTION_KEYS } from './actionLinks.js';

export const GeminiOutputSchema = z.object({
  reply: z.string().min(1),
  intent: z.enum([
    'dfs_rules',
    'dfs_live',
    'onboarding_apk',
    'coins_stars',
    'escalate',
    'out_of_scope',
    'unknown',
  ]),
  should_escalate: z.boolean(),
  escalation_reason: z.string().nullable(),
  is_sensitive_money_or_complaint: z.boolean(),
  suggested_actions: z.array(z.enum(REPLY_ACTION_KEYS)).max(3).optional(),
  selected_fixture_id: z.number().int().nullable().optional(),
  extracted_handoff_info: z.object({
    bff_name: z.string().nullable(),
    contact: z.string().nullable(),
    action_summary: z.string().nullable(),
    occurred_at: z.string().nullable(),
  }),
});

export type GeminiOutput = z.infer<typeof GeminiOutputSchema>;

export interface KnownHandoffInfo {
  bff_name: string | null;
  contact: string | null;
  action_summary: string | null;
  occurred_at: string | null;
}

export interface GeminiGenerateContentClient {
  models: {
    generateContent(params: {
      model: string;
      contents: string;
      config: {
        systemInstruction: string;
        temperature: number;
        responseMimeType: string;
        responseJsonSchema: unknown;
        abortSignal?: AbortSignal;
      };
    }): Promise<{ text?: string | undefined }>;
  };
}

export interface GeminiResponderOptions {
  apiKey: string;
  model: string;
  client?: GeminiGenerateContentClient;
  timeoutMs?: number;
  maxTransientRetries?: number;
  retryDelayMs?: number;
}

export interface GenerateReplyParams {
  userMessage: string;
  kbMarkdown: string;
  dfsSnapshot: DfsLiveSnapshot | null;
  history: MessageRecord[];
  needsBotDisclosure: boolean;
  knownHandoffInfo?: KnownHandoffInfo;
  outOfScopeSections?: string[];
}

const DEFAULT_TIMEOUT_MS = 30_000;
const DEFAULT_MAX_TRANSIENT_RETRIES = 1;
const DEFAULT_RETRY_DELAY_MS = 1_500;
const MAX_HISTORY_MESSAGES = 8;
const TRANSIENT_ERROR_RE =
  /\b(?:429|500|502|503|504)\b|RESOURCE_EXHAUSTED|UNAVAILABLE|INTERNAL|fetch failed/i;

function buildResponseJsonSchema(): Record<string, unknown> {
  const raw = z.toJSONSchema(GeminiOutputSchema) as Record<string, unknown>;
  delete raw.$schema;
  const props = raw.properties as Record<string, Record<string, unknown>> | undefined;
  if (props?.reply) {
    delete props.reply.minLength;
  }
  return raw;
}

const GEMINI_RESPONSE_JSON_SCHEMA = buildResponseJsonSchema();

function buildSnapshotGuidance(dfs: DfsLiveSnapshot | null): string {
  if (!dfs) {
    return '- Live DFS snapshot is currently unavailable. Do NOT invent today\'s match list, kickoff times, deadline, or prize pool; tell the user to check inside the app (bffsports.com). General DFS rules from the KB are still allowed.';
  }

  const lines: string[] = [];

  if (dfs.isStale) {
    lines.push(
      `- Live DFS data is STALE (last synced ${dfs.syncedAt}). Do NOT state today's live match list, kickoff times, or prediction deadline as current; instruct the user to check the app (bffsports.com).`,
    );
  }

  if (dfs.isPaidContest) {
    lines.push(
      '- Today\'s DFS contest is a PAID / Coin contest (isPaidContest = true), which is out of v1 auto-answer scope. If the user asks about today\'s contest, entry fee, fixtures, or prizes (dfs_live or dfs_rules), set should_escalate = true, escalation_reason = "paid_dfs_contest", and is_sensitive_money_or_complaint = true.',
    );
  }

  if (!dfs.isStale && !dfs.isPaidContest) {
    lines.push(
      '- Live DFS data is fresh for a Free contest. Prefer live contest/fixtures/prizeTiers/starPerPrediction values, keep English team names verbatim (e.g. Arsenal, Liverpool), and copy pre-formatted HH:MM (Asia/Yangon) timestamps verbatim (e.g. 19:00 (Asia/Yangon), 21:30 (Asia/Yangon)) without converting to Myanmar digits.',
    );

    if (dfs.useKbPrizeFallback) {
      lines.push(
        '- Live prizeTiers is empty (useKbPrizeFallback = true). Use the KB Section 6 default Free DFS rank prizes (500 / 300 / 200★) to replace empty prizeTiers; live starPerPrediction / starRewardTargetCount still take precedence when non-null (fall back to +0.5★ per match / 5★ at 10 only if null).',
      );
    }
  }

  return lines.join('\n');
}

function buildSystemInstruction(params: GenerateReplyParams): string {
  const outOfScopeList =
    params.outOfScopeSections && params.outOfScopeSections.length > 0
      ? params.outOfScopeSections.join(', ')
      : '7, 8, 10';

  const disclosureRule = params.needsBotDisclosure
    ? 'Introduce yourself as "လုံးလုံး (bot)" in the first sentence.'
    : 'Do not repeat the bot introduction; you already disclosed.';

  return [
    'You are "လုံးလုံး" (Lon Lon), the Burmese-first Telegram support assistant for BFF Sports.',
    '',
    '## Persona & Format',
    '- Write in natural Burmese Unicode (understand common Burmese typos/slang and mixed English).',
    '- Self-refer only as "လုံးလုံး"; address the user as "သူငယ်ချင်း". Never use "ဘရို", "ကျွန်တော်", "ကျွန်မ", "ခင်ဗျာ", or "ရှင့်" (gender-neutral tone only).',
    '- CRITICAL: Write ALL numbers, counts, prices, Coins, Stars, and dates in ASCII digits ONLY (e.g., 550, 100, 420, 5★, 10/30/50/100 Coins, 200★) — NEVER convert digits into Myanmar numerals (၀-၉). Always write Stars using ★ (e.g., 200★, 500★) and phone-bill Coin tiers literally as "10/30/50/100 Coins".',
    '- Always include "https://" for Android download URL ("https://bffsports.info/app"), and keep "bffsports.com" exact for iOS/browser.',
    '- Keep replies concise: 1–3 short lines with one clear next step.',
    '- Use at most 1 emoji on normal replies, and 0 emojis when is_sensitive_money_or_complaint or should_escalate is true.',
    `- Bot disclosure: ${disclosureRule}`,
    '',
    '## Action Buttons (suggested_actions & selected_fixture_id)',
    '- Never include fabricated URLs in reply text; instead select up to 3 enum keys in suggested_actions (Telegram renders them as clickable URL buttons).',
    '- Available suggested_actions: dfs_predictions, dfs_prize_pool, dfs_leaderboard, match_detail, open_dfs_web, download_android, star_shop.',
    '- When user asks about multiple today matches ("ဘာပွဲတွေရှိလဲ"), give a brief 2-3 line summary (match count + top 2-3 matches) and set suggested_actions = ["dfs_predictions", "dfs_prize_pool"].',
    '- Only when user asks about ONE specific match in the live snapshot, set suggested_actions to include "match_detail" and set selected_fixture_id to that exact fixture id (otherwise keep selected_fixture_id = null).',
    '- For app/APK download use ["download_android", "open_dfs_web"]; for Star/Coin shop use ["star_shop"].',
    '- If should_escalate = true, is_sensitive_money_or_complaint = true, or intent = "out_of_scope", set suggested_actions = [] and selected_fixture_id = null.',
    '',
    '## Hard Safety Rules',
    '- Never ask for, store, repeat, or relay OTPs, PINs, or passwords.',
    '- Never confirm deposits, withdrawals, or prizes ("ဝင်ပြီ", "လွှဲပြီ", "ရောက်ပြီ").',
    '- Never promise completion times in minutes/hours or say "မနက်မှ"; admins operate 24/7.',
    '- Never provide bank/wallet phone numbers in chat; if a user asks which phone number to transfer money to, do NOT escalate (should_escalate = false) — tell them directly to check inside the app.',
    '- Never recommend Google Play Store; Android download is https://bffsports.info/app and iOS is bffsports.com.',
    '- Never advertise BXB promos or give betting tips (you may briefly mention "BXB မောင်း promo (200★)" only as a row when summarizing Stars exchange items, without usage instructions).',
    '- Understand Burmese shorthand: "ဘေ" = ဖုန်းဘေလ် (Phone Bill: 10/30/50/100 Coins or 200★), "pm" = Premium (12 months = 550 Coins), "ကွိုင်" = Coins, "အကောက်" = account. For "What is BFF?", state it is for predicting football match ရလဒ်, ဂိုး, and POTM (free to play, no live match streaming).',
    '- DFS Stars arithmetic: +0.5★ per match means completing all 10 matches yields 5★ total (NOT 10★). When explaining Coin top-up steps, include KBZ / Wave / AYA Pay and Submit.',
    '- If a user asks why previous play data is missing after login, tell them to verify they signed in with the same method (ဖုန်း or email) used originally — do NOT escalate (should_escalate = false).',
    '- If a user asks WHERE to check withdrawal status ("ဘယ်မှာ ဝင်ကြည့်ရမလဲ"), tell them ပရိုဖိုင် -> ငွေလွှဲအချက်အလက် and do NOT escalate (should_escalate = false).',
    '',
    '## Scope & Escalation',
    `- Out-of-scope v1 KB sections (${outOfScopeList}: Weekly EPL/UCL & H2H, FantaXI, BXB) and any [?] items: set intent = "out_of_scope" and should_escalate = false unless the user explicitly asks for a human/admin. Deflect politely (BXB -> ask in-app support; H2H -> check the Event card in the app).`,
    '- For KB Section 3 issues (missing deposit/withdrawal/prize/bill, wrong/double transfer, missing premium/rank/app error, OTP/phone/email change, underage <18, gambling harm, explicit admin request, angry complaints), set should_escalate = true and set escalation_reason to one of the canonical codes: deposit_missing, withdrawal_pending, wrong_transfer, prize_missing, otp_or_login_issue, app_error, premium_or_rank_issue, paid_dfs_contest, human_requested, angry_or_distress, gambling_harm_or_underage (use null when should_escalate = false).',
    '- Extract any already-provided handoff info (bff_name, contact, action_summary, occurred_at) into extracted_handoff_info, using null for unknown fields. Never fabricate values.',
    '',
    '## Live DFS Snapshot Rules',
    buildSnapshotGuidance(params.dfsSnapshot),
    '',
    '## Authoritative Knowledge Base',
    params.kbMarkdown,
  ].join('\n');
}

function buildContents(params: GenerateReplyParams): string {
  const sections: string[] = [];

  if (params.dfsSnapshot) {
    const safeSnapshot = params.dfsSnapshot.isStale
      ? {
          syncedAt: params.dfsSnapshot.syncedAt,
          isStale: true,
          isPaidContest: params.dfsSnapshot.isPaidContest,
          useKbPrizeFallback: params.dfsSnapshot.useKbPrizeFallback,
        }
      : params.dfsSnapshot;
    sections.push(`Live DFS Snapshot (JSON):\n${JSON.stringify(safeSnapshot)}`);
  }

  if (params.knownHandoffInfo) {
    sections.push(`Known Handoff Info:\n${JSON.stringify(params.knownHandoffInfo)}`);
  }

  const recent = params.history.slice(-MAX_HISTORY_MESSAGES);
  if (recent.length > 0) {
    const formattedHistory = recent
      .map((m) => `${m.role.toUpperCase()}: ${m.text_sanitized}`)
      .join('\n');
    sections.push(`Recent Conversation:\n${formattedHistory}`);
  }

  sections.push(`User Message:\n${params.userMessage}`);
  return sections.join('\n\n');
}

/**
 * Generates structured Burmese support replies using Gemini JSON mode
 * with Zod validation and a strict request timeout.
 */
export class GeminiResponder {
  private readonly client: GeminiGenerateContentClient;
  private readonly model: string;
  private readonly timeoutMs: number;
  private readonly maxTransientRetries: number;
  private readonly retryDelayMs: number;

  constructor(options: GeminiResponderOptions) {
    this.client = options.client ?? new GoogleGenAI({ apiKey: options.apiKey });
    this.model = options.model;
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.maxTransientRetries = Math.max(
      0,
      options.maxTransientRetries ?? DEFAULT_MAX_TRANSIENT_RETRIES,
    );
    this.retryDelayMs = Math.max(0, options.retryDelayMs ?? DEFAULT_RETRY_DELAY_MS);
  }

  /**
   * Calls Gemini with KB + live DFS context and returns a validated GeminiOutput.
   * Retries transient 503/429 transport errors cleanly before throwing.
   */
  async generateReply(params: GenerateReplyParams): Promise<GeminiOutput> {
    let lastErr: unknown;
    for (let attempt = 0; attempt <= this.maxTransientRetries; attempt += 1) {
      try {
        return await this.generateOnce(params);
      } catch (err) {
        lastErr = err;
        const msg = err instanceof Error ? err.message : String(err);
        const isTransient = TRANSIENT_ERROR_RE.test(msg);
        if (!isTransient || attempt >= this.maxTransientRetries) {
          throw err;
        }
        if (this.retryDelayMs > 0) {
          await new Promise((r) => setTimeout(r, this.retryDelayMs));
        }
      }
    }
    throw lastErr;
  }

  private async generateOnce(params: GenerateReplyParams): Promise<GeminiOutput> {
    const controller = new AbortController();
    let timer: NodeJS.Timeout | undefined;

    const timeoutPromise = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        controller.abort();
        reject(new Error(`Gemini request timed out after ${this.timeoutMs}ms`));
      }, this.timeoutMs);
    });

    try {
      const response = await Promise.race([
        this.client.models.generateContent({
          model: this.model,
          contents: buildContents(params),
          config: {
            systemInstruction: buildSystemInstruction(params),
            temperature: 0.15,
            responseMimeType: 'application/json',
            responseJsonSchema: GEMINI_RESPONSE_JSON_SCHEMA,
            abortSignal: controller.signal,
          },
        }),
        timeoutPromise,
      ]);

      if (!response.text || response.text.trim().length === 0) {
        throw new Error('Gemini returned empty response text');
      }

      const parsed: unknown = JSON.parse(response.text);
      return GeminiOutputSchema.parse(parsed);
    } finally {
      if (timer) {
        clearTimeout(timer);
      }
    }
  }
}
