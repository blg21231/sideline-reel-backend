# SidelineReel Backend (Tier 2)

Standalone Node.js backend for SidelineReel — its own codebase and its own
Vercel project (**sideline-reel-backend**), separate from the frontend
(sideline-reel-rehearsal). Built Dec 2, 2026 from the node-api POC.

- **Live:** https://sideline-reel-backend.vercel.app
- **Stack:** Node 24 + Fastify 5 + official `@modelcontextprotocol/sdk`,
  run as Vercel serverless functions (`api/index.js` + vercel.json
  rewrites; `framework: null` so Vercel doesn't apply its Fastify preset).
- **One service layer, two transports:** `lib/service.js` over
  `lib/store.js`; REST and MCP call the same functions.
  - REST: `GET /health` (public), `GET /clips`, `POST /clips/:id/approve`,
    `POST /clips/:id/remove` (routes also answer under `/api/...`).
  - MCP: `/mcp`, stateless Streamable HTTP, tools `list_clips`,
    `get_state`, `approve_clip`, `remove_clip`.
- **Auth:** `Authorization: Bearer <SERVICE_TOKEN>` on everything except
  `/health`. No/wrong token → 401 on REST and MCP. The token is a scoped
  service token (frontend server side + agents), NOT user auth —
  SidelineReel is a public demo with no user accounts, by design.
- **Data:** Supabase Postgres, schema `sideline`, table `clips`
  (id, game_id, kid_id, title, clip_time, status, created_at,
  updated_at), seeded with the Westside U12 Hawks rehearsal data.
  Accessed via PostgREST with the service-role key, which exists ONLY in
  this project's Vercel env vars (+ local `.env.local`, gitignored).
- **Env vars (backend project, Production):** `SERVICE_TOKEN`,
  `SUPABASE_URL`, `SUPABASE_SERVICE_ROLE_KEY`.
- **Local dev:** `npm start` runs the same app on 127.0.0.1:8787
  (needs `.env.local`). `SERVICE_TOKEN=... node scripts/mcp-client.js <baseUrl>`
  verifies MCP.
- **Deploy:** `~/.npm-global/bin/vercel deploy --prod --scope bruceligao-1227s-projects`
  from this directory.

## SidelineReel v1 product API (added Dec 2, 2026)

The real product lives alongside the rehearsal routes above:
`lib/product.js` (service layer), `lib/db.js` (PostgREST + Storage,
schema `sideline`: uploads/jobs/segments/reels, private bucket
`game-videos`), `lib/engine.js` (moment detection — OpenRouter vision
when `OPENROUTER_API_KEY` is set in this project's env, otherwise a
clearly-labeled deterministic fallback). User routes require a Supabase
JWT (JWKS-verified); public routes serve published reels only.
Frontend: `../product-app/` (Vercel project `sideline-reel`).
Full detail: `../SIDELINEREEL-V1-REPORT.md`.
