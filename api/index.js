// Vercel serverless entry — the Fastify app from lib/app.js, run as a
// function in this backend's OWN Vercel project (sideline-reel-backend).
// vercel.json rewrites all paths here; lib/app.js registers routes at
// both /x and /api/x so the observed URL doesn't matter.

import { buildApp } from "../lib/app.js";

const app = buildApp();
const ready = app.ready();

export default async function handler(req, res) {
  await ready;
  app.server.emit("request", req, res);
}
