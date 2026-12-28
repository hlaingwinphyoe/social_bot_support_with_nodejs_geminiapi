# GEMINI.md — Engineering Context & Guardrails (`social_bot_agent`)

This repository implements **LonLon (`လုံးလုံး`)**, the Burmese-first BFF Sports / DFS customer support bot. Read this guide before modifying code, prompts, database queries, or tests.

## 1. Architecture & Code Conventions

- **TypeScript ESM (`NodeNext`):** Always use `.js` extensions on relative imports (e.g., `import { loadConfig } from './config.js';`).
- **HTTP Transport:** Fastify v5 (`src/transport/server.ts`) + grammY (`src/transport/bot.ts`), **not Express**.
- **Composition Root:** `src/index.ts` wires `loadConfig`, `initDatabase`, `SessionRepo`, `KbLoader`, `DfsSync`, `OpsMonitor`, `GeminiResponder`, `ForumBridge`, `MessagePipeline`, `UserQueue`, `RateLimiter`, grammY bot, and Fastify server.
- **SOLID & Ports:**
  - `src/state/sessionRepo.ts` defines segregated interfaces: `BaseSessionStore`, `PipelineSessionStore`, and `HandoffSessionStore`. Depend on the narrowest port rather than concrete `SessionRepo`.
  - `src/engine/pipeline.ts` depends on narrow ports (`PipelineSessionStore`, `KbContextProvider`, `DfsSnapshotProvider`, `ReplyGenerator`, `ForumBridgePort`) — avoid `as never` mocks in tests.
  - `src/channels/types.ts` defines channel-agnostic `ChannelAdapter` (`sendText(externalUserId, text, options?: SendTextOptions)`). Any future Messenger adapter must implement `ChannelAdapter` cleanly.
  - Keep pure regex/formatting logic in `src/handoff/intakeParser.ts` and `src/engine/actionLinks.ts` rather than mixing parsing/URL construction into I/O classes.

## 2. Database Rules (PostgreSQL + `pg-mem`)

- **Production Driver:** `pg` (`Pool` via `PgPoolLike` in `src/state/db.ts`). All `SessionRepo` methods are `async` and parameterized (`$1..$N`).
- **Multi-Project & Channel Schema:** `sessions`, `messages`, and `handoff_tickets` always include `project_id` (default `'bff'`) and `metadata JSONB`. Preserve `(project_id, channel, external_user_id)` scoping in all queries.
- **`pg-mem` Scope & SQL Compatibility:**
  - `pg-mem` is a `devDependency` strictly for `tests/` and `eval/`. **Never** import `pg-mem` anywhere under `src/` (`tsconfig.json` compiles `src/**/*` only).
  - Keep SQL queries compatible with both PostgreSQL 16+ and `pg-mem` (for example, avoid `IS DISTINCT FROM`, `HAVING`, and `ROW_NUMBER() OVER` in repository queries).
  - Normalize `TIMESTAMPTZ` values via `toIso` / `toNullableIso` in `src/state/sessionRepo.ts`.

## 3. Non-Negotiable Domain & Safety Invariants

1. **Zero Secret Leaks:** Unsolicited OTPs, PINs, and passwords must be redacted by `preGuard` / `intakeParser` (`[REDACTED]`) before saving to `messages`, sending to Gemini, or relaying to the Admin Group.
2. **Never Fabricate URLs:** Gemini outputs enum keys (`suggested_actions`, `selected_fixture_id`) in `GeminiOutputSchema`; **never** allow free-form URLs from the LLM. Only `src/engine/actionLinks.ts` (`resolveReplyButtons`) constructs verified links against `DFS_WEB_BASE_URL` and live `dfsSnapshot.fixtures`.
3. **Zero Buttons on Sensitive/Escalated Flows:** `resolveReplyButtons` must suppress CTA buttons whenever `hadSecret`, `should_escalate`, `is_sensitive_money_or_complaint`, or `BXB_SAFE_DEFLECTION` applies.
4. **Persona & Output Constraints (`postGuard.ts`):**
   - Self-refer only as `လုံးလုံး`, address user as `သူငယ်ချင်း`.
   - ASCII digits only (never Myanmar numerals `၀-၉`).
   - Hard caps: max 4 lines, max 450 characters, max 1 emoji on normal replies, 0 emojis on sensitive/escalating replies.
   - Never confirm deposits/withdrawals/prizes, never promise minute/hour SLAs, never recommend Google Play Store, and never give BXB promo usage instructions.
5. **Async Handoff Race Safety (`forumBridge.ts`):** Always persist `updateMode(..., 'HUMAN_HANDOFF', ...)` **before** async topic posts, and re-check `getOpenTicketByTopic` after awaits so an admin `/resolve` cannot be overwritten.
6. **Paid DFS Contests:** When `dfsSnapshot.isPaidContest` is true, DFS contest/rules/fixture queries must escalate (`paid_dfs_contest`) rather than auto-answering.

## 4. Verification Requirements

Always run all four checks inside `social_bot_agent/` before claiming a task is complete:

```bash
npm test
npm run typecheck
npm run eval -- --mock
npm run build
```

- All existing safety gates in `npm run eval -- --mock` (`gatesPassed: true`, `moneyPrizeErrors: 0`, `escalationRecall: 1`, `policyViolations: 0`) must stay passing.
- Never commit `.env`, `data/`, or `dist/`.
