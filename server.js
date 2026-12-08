// Local dev entry — same Fastify app as the Vercel deployment
// (lib/app.js), run as a long-running process. Defaults to 0.0.0.0:8787
// for Cloud Run/containers; HOST=127.0.0.1 restores local-only binding.
// Vercel never runs this file (it uses api/index.js), so this is Vercel-safe.
import { buildApp } from "./lib/app.js";

const PORT = Number(process.env.PORT || 8787);
const HOST = process.env.HOST || "0.0.0.0";

if (!process.env.SERVICE_TOKEN) {
  console.error("SERVICE_TOKEN is not set.");
  process.exit(1);
}

const app = buildApp();
app.listen({ port: PORT, host: HOST }).then(() => {
  app.log.info(`sideline-reel backend listening on http://${HOST}:${PORT} (REST + MCP /mcp)`);
});
