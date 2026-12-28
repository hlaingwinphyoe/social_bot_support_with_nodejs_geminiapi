# LonLon (`လုံးလုံး`) — Social Bot Support Agent

Burmese-first AI support assistant for **BFF Sports & Daily Fantasy Soccer (DFS)**, built with **Node.js**, **TypeScript (ESM)**, **Fastify**, **grammY**, **PostgreSQL**, and **Google Gemini (`@google/genai`)**.

## Key Features

- **3-Mode Conversation Routing (`MessagePipeline`):**
  - `BOT`: Runs deterministic `preGuard` → Gemini structured JSON (`GeminiResponder`) → deterministic `postGuard` → `ActionLinkResolver` inline URL buttons.
  - `COLLECTING_HANDOFF`: Collects up to 4 missing account fields (BFF name, contact, action, time) across max 2 follow-up prompts before entering full human handoff.
  - `HUMAN_HANDOFF`: Relays user messages/media directly to a dedicated Telegram Admin Group Forum Topic (`[TG]` / `[FB]`) and copies admin replies back to the user.
- **Deterministic Guardrails & Zero-Secret Policy:**
  - `preGuard` & `intakeParser` redact unsolicited OTPs, PINs, and passwords (`[REDACTED]`) before persistence, LLM calls, or admin relay.
  - `postGuard` enforces Burmese persona consistency, 4-line / 450-character caps, ASCII digits, official URL typos, emoji caps, and blocks BXB promo/time-promise leaks.
- **Verified Inline URL Buttons (`actionLinks.ts`):**
  - Gemini outputs enum action keys (`dfs_predictions`, `dfs_prize_pool`, `dfs_leaderboard`, `match_detail`, `open_dfs_web`, `download_android`, `star_shop`) instead of raw URLs.
  - `resolveReplyButtons` maps actions against `DFS_WEB_BASE_URL` and live `dfsSnapshot.fixtures`, dropping stale/fabricated IDs and suppressing buttons on escalations, secrets, or sensitive complaints.
- **Live DFS Snapshot Sync (`DfsSync`):**
  - Polls public `bfs-api` endpoints, formats timestamps in `Asia/Yangon`, caches atomically to `${DATA_DIR}/dfs-live.json`, and tracks staleness + paid contests.
- **Multi-Project & Channel-Ready PostgreSQL State (`pg`):**
  - Composite primary key `(project_id, channel, external_user_id)` and `JSONB` `metadata` columns on `sessions`, `messages`, and `handoff_tickets` support future multi-project and Facebook Messenger adapters.
- **Production Hardening:**
  - Per-user serial debounce queue (`UserQueue`), sliding-window rate limiter (`RateLimiter`), timing-safe Telegram webhook secret check + `update_id` deduplication, `/health` probe, `/status` admin diagnostics, Ops alerts, and graceful `SIGINT`/`SIGTERM` shutdown drain.

---

## Tech Stack

| Layer | Technology |
|---|---|
| Language / Runtime | Node.js + TypeScript (`NodeNext` ESM) |
| HTTP Server | Fastify v5 + Pino logger |
| Telegram SDK | grammY |
| Database | PostgreSQL (`pg` in runtime, `pg-mem` in Vitest/Eval) |
| AI / Validation | `@google/genai` + Zod v4 |
| Testing | Vitest + 100-case mock evaluation suite |

---

## Project Structure

```text
social_bot_agent/
├── deploy/
│   ├── nginx.conf.example       # HTTPS reverse proxy & internal /health rule
│   └── pg-backup.sh             # Daily compressed pg_dump script (7-day retention)
├── eval/
│   ├── dataset.json             # 100 evaluation test cases
│   ├── dfs-fixture.json         # Sample DFS snapshot fixture
│   └── run-eval.ts              # Mock & live Gemini safety/accuracy eval runner
├── kb/
│   └── bff-bot-knowledge-base-v1.0.md
├── src/
│   ├── channels/
│   │   ├── telegramAdapter.ts   # Telegram Bot API + inline keyboard URL buttons
│   │   └── types.ts             # ChannelAdapter, InboundMessage, ReplyButton
│   ├── engine/
│   │   ├── actionLinks.ts       # Enum action -> verified URL button resolver
│   │   ├── geminiResponder.ts   # Gemini JSON mode client + Zod output schema
│   │   ├── pipeline.ts          # MessagePipeline orchestrator & DIP ports
│   │   ├── postGuard.ts         # Deterministic output policy & length guards
│   │   └── preGuard.ts          # Secret redaction, escalation, out-of-scope rules
│   ├── handoff/
│   │   ├── forumBridge.ts       # Admin Forum Topic lifecycle & ticket relay
│   │   └── intakeParser.ts      # Pure 4-field intake parsing & ticket card formatting
│   ├── knowledge/
│   │   ├── dfsSync.ts           # Live bfs-api poller & snapshot staleness tracker
│   │   └── kbLoader.ts          # Markdown KB loader & out-of-scope section splitter
│   ├── ops/
│   │   └── opsMonitor.ts        # Cooldown-throttled alerts & /status formatter
│   ├── queue/
│   │   ├── rateLimiter.ts       # Per-user rate limiter
│   │   └── userQueue.ts         # Debounced per-user FIFO async serializer
│   ├── scripts/
│   │   └── setWebhook.ts        # Manual Telegram webhook registration script
│   ├── state/
│   │   ├── db.ts                # PostgreSQL Pool initialization & schema DDL
│   │   └── sessionRepo.ts       # Async repo + BaseSessionStore / Pipeline / Handoff ports
│   ├── transport/
│   │   ├── bot.ts               # grammY router (/start, /status, /resolve, /note)
│   │   └── server.ts            # Fastify /telegram/webhook & /health server
│   ├── config.ts                # Zod-validated environment configuration
│   └── index.ts                 # Composition root & graceful shutdown
├── tests/                       # Vitest unit, integration & eval tests (pg-mem)
├── ecosystem.config.cjs         # PM2 production configuration
├── package.json
├── tsconfig.json                # Production build config (src/**/*)
└── tsconfig.typecheck.json      # Strict check across src/, tests/, and eval/
```

---

## Environment Variables

Copy `.env.example` to `.env` and configure:

| Variable | Required | Default | Description |
|---|---|---|---|
| `PORT` | No | `3001` | HTTP server port |
| `TELEGRAM_BOT_TOKEN` | Yes | — | Bot token from `@BotFather` |
| `TELEGRAM_WEBHOOK_SECRET` | Yes | — | Secret header checked on `x-telegram-bot-api-secret-token` |
| `TELEGRAM_WEBHOOK_URL` | Yes | — | Public HTTPS `/telegram/webhook` URL |
| `ADMIN_GROUP_ID` | Yes | — | Telegram Forum-enabled Admin Supergroup ID (negative integer) |
| `GEMINI_API_KEY` | Yes | — | Google Gemini API key |
| `GEMINI_MODEL` | No | `gemini-3.5-flash-lite` | Gemini model ID |
| `BFS_API_BASE_URL` | Yes | — | Base URL for `bfs-api` (e.g., `http://127.0.0.1:8000/api`) |
| `DFS_WEB_BASE_URL` | No | `https://dailyfantasysoccer.com` | Public DFS web app base URL for inline buttons |
| `KB_FILE_PATH` | No | `./kb/bff-bot-knowledge-base-v1.0.md` | Authoritative Markdown KB path |
| `DFS_SYNC_INTERVAL_MS` | No | `300000` | DFS sync interval (ms) |
| `DFS_STALE_AFTER_MS` | No | `3600000` | Threshold marking DFS snapshot stale (ms) |
| `DEBOUNCE_MS` | No | `1500` | Per-user inbound message merge window (ms) |
| `DATABASE_URL` | Yes | — | PostgreSQL URI (`postgres://...` or `postgresql://...`) |
| `DATABASE_SSL` | No | `false` | Enable TLS (`rejectUnauthorized: false`) for managed Postgres |
| `DATA_DIR` | No | `./data` | Local cache directory (`dfs-live.json`, backups) |
| `RATE_LIMIT_MAX_PER_MIN` | No | `10` | Max user messages per rate-limit window |
| `RATE_LIMIT_WINDOW_MS` | No | `60000` | Rate-limit window duration (ms) |
| `OPS_ALERT_COOLDOWN_MS` | No | `1800000` | Cooldown between repeated Admin Group ops alerts (ms) |
| `AUTO_SET_WEBHOOK` | No | `true` | Auto-sync Telegram webhook on startup when mismatched |

---

## Local Development

1. **Install dependencies:**
   ```bash
   cd social_bot_agent
   npm install
   ```
2. **Start a local PostgreSQL server** (Docker, DBngin, or Homebrew) and create the database:
   ```sql
   CREATE DATABASE social_bot_db;
   ```
   *(Schema tables `sessions`, `messages`, and `handoff_tickets` are created automatically on startup by `initDatabase`.)*
3. **Configure `.env`:**
   ```bash
   cp .env.example .env
   ```
4. **Run in watch mode:**
   ```bash
   npm run dev
   ```
   To test live Telegram updates locally, expose port `3001` via `cloudflared tunnel --url http://127.0.0.1:3001` and set `TELEGRAM_WEBHOOK_URL=https://<tunnel-host>/telegram/webhook` in `.env`.

---

## Scripts & Verification

```bash
npm test                  # Run full Vitest suite (in-memory pg-mem)
npm run typecheck         # Type-check src/, tests/, and eval/
npm run eval -- --mock    # Run 100-case deterministic safety & accuracy eval
npm run build             # Compile src/ to dist/
npm run set-webhook       # Manually register Telegram webhook from .env
npm start                 # Run compiled production server (node dist/index.js)
```

---

## Production Deployment (DigitalOcean Droplet)

1. **Install & initialize PostgreSQL on the Droplet:**
   ```bash
   sudo apt update && sudo apt install -y postgresql postgresql-contrib
   sudo -u postgres psql -c "CREATE USER social_bot WITH PASSWORD 'STRONG_PASSWORD';"
   sudo -u postgres psql -c "CREATE DATABASE social_bot OWNER social_bot;"
   ```
2. **Deploy & start with PM2:**
   ```bash
   npm ci && npm run build
   pm2 start ecosystem.config.cjs --env production
   ```
3. **Configure Nginx reverse proxy** using [deploy/nginx.conf.example](deploy/nginx.conf.example) and verify health locally:
   ```bash
   curl -s http://127.0.0.1:3001/health
   ```
4. **Schedule daily PostgreSQL backups (`crontab -e`):**
   ```cron
   0 3 * * * /var/www/social_bot_agent/deploy/pg-backup.sh >> /var/log/lonlone-pg-backup.log 2>&1
   ```

## Admin Group Commands

- Reply inside a user forum topic → Forwarded back to that user's chat.
- `/note <text>` (inside topic) → Internal admin note; not sent to the user.
- `/resolve` (inside topic) → Marks ticket resolved, closes forum topic, resets session to `BOT` mode.
- `/status` (in main General chat of Admin Group) → Reports uptime, Postgres health, KB status, DFS freshness, open tickets, and error counters.
