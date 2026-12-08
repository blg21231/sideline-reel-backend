# SidelineReel — Backend & Processing Worker

The backend for **SidelineReel**, a service that turns one full youth-sports
game video into highlight reels automatically: a coach uploads a game, the
AI finds the scoring plays, and the system cuts a game reel plus a reel for
every player, which the coach shares with families by email.

This repository contains the REST + MCP API **and** the source of the
background processing worker (`processor-service/`, deployed separately as
a Google Cloud Run Job). The web frontend is a separate repository
(`sideline-reel`).

- **Live API:** https://sideline-reel-backend.vercel.app
- **Live app:** https://sideline-reel-one.vercel.app

## Architecture

| Component | What it is | Where it runs |
|---|---|---|
| Frontend | Next.js 15 app (separate repo) | Vercel |
| This API | Node.js (≥20) + Fastify 5, ESM | Vercel (`api/index.js`) or `node server.js` |
| Processing worker | `processor-service/` — batch runner around the pipeline | Google Cloud Run Jobs, fired every minute by Cloud Scheduler |
| Data & files | Supabase Postgres (schema `sideline`) + private Storage bucket `game-videos` | Supabase |
| AI | OpenRouter — Gemini 3.1 Flash Lite (triage) + Gemini 3.5 Flash (strict judge) | API |
| Payments | Stripe Payment Link + webhook | Stripe |
| Share email | Resend, one unguessable token link per share | API |

```
Coach ─► Frontend ─► API ─► creates job row in Supabase
                        ▲            │
                        │            ▼
              reels/playback    Worker (Cloud Run, every minute)
              (signed URLs)     claims the job → splice → triage →
                                double-verified judging → render reels
```

The API and the worker share one pipeline implementation. The worker owns
all processing: the frontend only observes job state, and the API's
in-process advance endpoints remain for operations use only.

## How processing works

1. The client uploads the game video directly to Supabase Storage on a
   signed URL issued by `POST /uploads/sign`, then creates a job.
2. The worker claims the job (a time-boxed claim fence makes overlapping
   executions safe) and works in short, persisted slices, round-robin
   across active jobs.
3. The game is spliced into 10-second windows. A recall-first triage model
   flags candidate windows; each candidate is then judged **twice** by two
   independent strict-judge calls, and a play counts only where the two
   verdicts agree. A play counts only if its outcome is seen in the clip —
   the ball through the hoop with the net moving, or the scoreboard
   incrementing.
4. Agreed plays become segments; ffmpeg renders the game reel and one
   reel per player. A partial game reel is re-rendered as plays land, so
   coaches can start watching early.

## Product rules (tiers)

| | Free | Premium ($20/mo) |
|---|---|---|
| Uploads | 1 per month | Unlimited |
| Footage analyzed | First 30 minutes | Full game, up to 3 hours |
| Game reel | ✔ | ✔ |
| Player reels | Generated, **locked** (name + moment count shown) | Unlocked |
| Sharing | Up to 3 email recipients | Any named recipients |

Caps are enforced server-side from the job owner's profile.

## API surface

All routes also answer under `/api/...`. User routes require a Supabase
JWT (JWKS-verified); a small set of service routes use a scoped
`SERVICE_TOKEN`.

- **Account:** `GET /me` (tier, usage, limits)
- **Uploads:** `POST /uploads/sign`, `POST /uploads`, `GET /uploads`,
  `GET /uploads/:id/playback`
- **Jobs:** `POST /jobs`, `GET /jobs`, `GET /jobs/:id`, plus ops
  endpoints (`process`, `advance`, `finalize`, `verify-segment`,
  `/internal/jobs/advance-all`, `/cron/advance`)
- **Reels:** `GET /reels/mine`, `GET /reels/:id` (playback URL minted
  only for the owner and only when the tier allows it)
- **Shares:** `POST /reels/:id/share`, `POST /segments/:id/share`,
  `GET /reels/:id/shares`, `DELETE /shares/:id` (revokes the token),
  `GET /shares/:token` (public, noindex view of exactly the shared item)
- **Public:** `GET /public/sample` (the landing page's sample game),
  `GET /health`
- **Admin:** `POST /admin/premium` (SERVICE_TOKEN-gated manual tier grant;
  Stripe webhook is the normal path)
- **MCP:** `/mcp` — stateless Streamable HTTP over the same service layer
  (`npm run verify:mcp` exercises it)

## Data model (Supabase, schema `sideline`)

| Table | Holds |
|---|---|
| `profiles` | One row per user: premium flag, Stripe customer/subscription ids |
| `uploads` | Game videos: owner, title, storage path, duration, size |
| `jobs` | Processing jobs: status, stage, progress JSON (windows, triage/verify stats), worker claim |
| `segments` | Verified plays: job/upload, start/end, player identity (team + number), clip path |
| `reels` | Rendered reels: `kind` = game/player/clip, owner, job/upload, rendered path, publish slug |
| `shares` | Shares: exactly one item (reel or segment), recipient emails, access token, delivery status |

Display titles are derived from these fields at read time. Playback URLs
are signed at read time and never stored. Reel and segment ownership is
checked on every read — one account cannot read another's games.

## Project structure

```
api/index.js        Vercel entry point
server.js           Standalone HTTP entry (local / containers)
lib/app.js          Route registration (REST + MCP)
lib/product.js      Product domain: tiers, uploads, jobs, reels, shares
lib/pipeline.js     Processing pipeline (splice → triage → judge → render)
lib/engine.js       Model calls via OpenRouter (video triage + judging)
lib/db.js           Supabase PostgREST + Storage access
lib/email.js        Share email via Resend (never throws into the request path)
lib/service.js      Service layer shared by REST and MCP
lib/store.js        Store for the service layer
lib/mcp.js          MCP server (Streamable HTTP)
lib/seed.js         Demo seed data
scripts/mcp-client.js   MCP verification client
processor-service/  The Cloud Run worker: worker.js + the pipeline it runs,
                    its Dockerfile, DEPLOY.md runbook, and a smoke test.
                    Its source of truth is maintained alongside this repo
                    and mirrored here so the submitted source is complete.
```

## Local setup

```bash
npm install
cp .env.example .env.local   # fill in the values
npm start                    # http://127.0.0.1:8787
```

## Environment variables

Names only — real values live in the Vercel project settings, GCP Secret
Manager (worker), and local `.env.local` (git-ignored). See `.env.example`.

| Variable | Purpose |
|---|---|
| `SUPABASE_URL` | Supabase project URL |
| `SUPABASE_SERVICE_ROLE_KEY` | Service-role key (server/worker only; bypasses RLS, never shipped to the browser) |
| `SERVICE_TOKEN` | Scoped token for service/admin routes |
| `OPENROUTER_API_KEY` | OpenRouter key for all AI calls (backend/worker env only) |
| `OPENROUTER_MODEL` | Default model for text-side judging |
| `OPENROUTER_VIDEO_MODEL` | Video model (triage), default Gemini 3.1 Flash Lite |
| `OPENROUTER_TRIAGE_MODEL` | Triage model override |
| `OPENROUTER_JUDGE_MODEL` | Strict judge model override, default Gemini 3.5 Flash |
| `STRIPE_PAYMENT_LINK_URL` | Premium checkout link |
| `STRIPE_WEBHOOK_SECRET` | Verifies Stripe webhook signatures |
| `RESEND_API_KEY` | Resend key for share email |
| `RESEND_FROM` | Verified sender address for share email |
| `RESEND_API_BASE` | Resend API base override (optional) |
| `APP_URL` | Public app base URL used in share emails |
| `CRON_SECRET` | Guards the `/cron/advance` ops endpoint |
| `FFMPEG_PATH` | ffmpeg binary override (optional) |
| `HOST` / `PORT` | Standalone server bind (defaults 127.0.0.1:8787) |

The worker additionally takes `WORKER_CONCURRENCY`, `WORKER_SLICE_MS`,
`WORKER_JOB_MAX_MS`, `WORKER_RUN_MAX_MS`, `WORKER_MAX_JOBS`,
`WORKER_CLAIM_MS`, `DOUBLE_VERIFY`, `WORKER_LOOP`, `WORKER_POLL_MS` —
see `processor-service/.env.example` and `processor-service/DEPLOY.md`.

## Scripts

| Command | What it does |
|---|---|
| `npm start` | Run the API server |
| `npm run verify:mcp` | Verify the MCP endpoint with the sample client |
| `npm --prefix processor-service run smoke` | Worker smoke test (13 assertions) |

## Deployment

- **API:** `~/.npm-global/bin/vercel deploy --prod --scope bruceligao-1227s-projects` from this directory.
- **Worker:** Cloud Build + Cloud Run Job update — full runbook in `processor-service/DEPLOY.md`.
