// Fastify app builder — shared by the local dev server (server.js) and the
// Vercel serverless entry (api/index.js). One app, two runtimes.
//
// Two products live here:
//  1. The original Ajaia-rehearsal demo (seeded clips, approve/remove) —
//     gated by the scoped SERVICE_TOKEN, kept under its existing routes.
//  2. SidelineReel v1 (the real product): user accounts via Supabase Auth.
//     User routes require a valid Supabase JWT (verified against the
//     project JWKS); ownership is enforced in lib/product.js and by RLS
//     in the database. Public routes serve published reels only.
//     SERVICE_TOKEN remains for admin/MCP only.

import Fastify from "fastify";
import { createHmac, timingSafeEqual } from "node:crypto";
import { createRemoteJWKSet, jwtVerify } from "jose";
import { getState, approveClip, removeClip } from "./service.js";
import { backendName } from "./store.js";
import { handleMcpRequest } from "./mcp.js";
import * as product from "./product.js";
import * as live from "./live.js";
import * as pipeline from "./pipeline.js";
import { emailConfigured } from "./email.js";
import { engineName, frameModelName, videoModelName, judgeModelName } from "./engine.js";

const SERVICE_TOKEN = process.env.SERVICE_TOKEN;
const SUPABASE_URL = process.env.SUPABASE_URL;
const JWKS = SUPABASE_URL
  ? createRemoteJWKSet(new URL(`${SUPABASE_URL}/auth/v1/.well-known/jwks.json`))
  : null;

export function buildApp() {
  const app = Fastify({ logger: true, bodyLimit: 16 * 1024 * 1024 });

  // CORS: the product frontend is a browser app on its own origin calling
  // this API with a JWT in the Authorization header (no cookies), so
  // reflecting the request origin is safe here.
  app.addHook("onRequest", async (request, reply) => {
    const origin = request.headers.origin;
    if (origin) {
      reply.header("Access-Control-Allow-Origin", origin);
      reply.header("Vary", "Origin");
      reply.header("Access-Control-Allow-Headers", "Authorization, Content-Type");
      reply.header("Access-Control-Allow-Methods", "GET, POST, PATCH, DELETE, OPTIONS");
    }
    if (request.method === "OPTIONS") return reply.code(204).send();
  });

  function serviceAuthorized(request) {
    return SERVICE_TOKEN && request.headers.authorization === `Bearer ${SERVICE_TOKEN}`;
  }
  function requireService(request, reply) {
    if (!serviceAuthorized(request)) {
      reply.code(401).send({ error: "unauthorized: Bearer SERVICE_TOKEN required" });
      return false;
    }
    return true;
  }

  // Returns the verified user id, or sends 401 and returns null.
  async function requireUser(request, reply) {
    const h = request.headers.authorization || "";
    const token = h.startsWith("Bearer ") ? h.slice(7) : null;
    if (!token || !JWKS || token === SERVICE_TOKEN) {
      reply.code(401).send({ error: "unauthorized: valid Supabase user JWT required" });
      return null;
    }
    try {
      const { payload } = await jwtVerify(token, JWKS, {
        issuer: `${SUPABASE_URL}/auth/v1`,
        audience: "authenticated",
      });
      return payload.sub;
    } catch {
      reply.code(401).send({ error: "unauthorized: invalid or expired JWT" });
      return null;
    }
  }

  function handleErr(err, reply) {
    const status = err.status || 500;
    if (status >= 500) app.log.error(err);
    return reply
      .code(status)
      .send({ error: err.message || "internal error", ...(err.code ? { code: err.code } : {}) });
  }

  // Routes are registered at both /x and /api/x: Vercel rewrites every
  // path to the api/index function, and which URL the function observes
  // (original vs rewritten) must not change the API contract.
  const paths = (p) => [p, `/api${p}`];
  const both = (method, p, handler) => paths(p).forEach((path) => app[method](path, handler));

  // ---------- health (public) ----------
  both("get", "/health", async () => ({
    ok: true,
    service: "sideline-reel-backend",
    backend: backendName(),
    product: "sideline-reel-v1",
    engine: engineName(),
    primary_pipeline: "native-video",
    judge_model: judgeModelName(),
    video_model: videoModelName(),
    frame_fallback_model: frameModelName(),
    tiers: "freemium",
    stripe_payment_link: process.env.STRIPE_PAYMENT_LINK_URL ? "configured" : "not_configured",
    stripe_webhook: process.env.STRIPE_WEBHOOK_SECRET ? "configured" : "not_configured",
    emailDelivery: emailConfigured() ? "configured" : "not_configured",
    livestream: live.liveConfigured() ? "configured" : "not_configured",
  }));

  // ---------- rehearsal demo (SERVICE_TOKEN) ----------
  both("get", "/clips", async (request, reply) => {
    if (!requireService(request, reply)) return;
    return getState();
  });
  for (const verb of ["approve", "remove"]) {
    both("post", `/clips/:id/${verb}`, async (request, reply) => {
      if (!requireService(request, reply)) return;
      const clip = verb === "approve" ? await approveClip(request.params.id) : await removeClip(request.params.id);
      if (!clip) return reply.code(404).send({ error: `clip not found: ${request.params.id}` });
      return { ok: true, clip };
    });
  }
  both("all", "/mcp", async (request, reply) => {
    if (!requireService(request, reply)) return;
    reply.hijack();
    try {
      await handleMcpRequest(request.raw, reply.raw, request.body);
    } catch (err) {
      app.log.error(err);
      if (!reply.raw.headersSent) {
        reply.raw.writeHead(500, { "Content-Type": "application/json" });
        reply.raw.end(JSON.stringify({ error: "mcp transport error" }));
      }
    }
  });

  // ---------- SidelineReel: account / tier ----------
  both("get", "/me", async (request, reply) => {
    const userId = await requireUser(request, reply);
    if (!userId) return;
    try {
      return await product.getMe(userId);
    } catch (e) {
      return handleErr(e, reply);
    }
  });

  // Manual/admin activation (SERVICE_TOKEN): the documented fallback
  // path for Premium activation, also used to seed the demo accounts.
  both("post", "/admin/premium", async (request, reply) => {
    if (!requireService(request, reply)) return;
    try {
      const { userId, premium, customerId, subscriptionId } = request.body || {};
      if (!userId || typeof premium !== "boolean") {
        return reply.code(400).send({ error: "userId and premium (boolean) required" });
      }
      return await product.setPremium(userId, { premium, customerId, subscriptionId });
    } catch (e) {
      return handleErr(e, reply);
    }
  });

  // ---------- Stripe webhook ----------
  // Registered in an encapsulated scope so ONLY these routes parse the
  // JSON body as a raw string — Stripe signature verification needs the
  // exact bytes Stripe sent. Activation is honest: premium flips only
  // on a signature-verified checkout.session.completed whose
  // client_reference_id names the user. If STRIPE_WEBHOOK_SECRET is
  // not configured the route answers 503 instead of pretending.
  function verifyStripeSignature(rawBody, header, secret) {
    if (!header || typeof header !== "string") return false;
    const parts = Object.fromEntries(
      header.split(",").map((kv) => {
        const i = kv.indexOf("=");
        return [kv.slice(0, i).trim(), kv.slice(i + 1).trim()];
      })
    );
    const t = parts.t;
    const v1 = parts.v1;
    if (!t || !v1) return false;
    if (Math.abs(Date.now() / 1000 - Number(t)) > 300) return false;
    const expected = createHmac("sha256", secret).update(`${t}.${rawBody}`).digest("hex");
    const a = Buffer.from(expected);
    const b = Buffer.from(v1);
    return a.length === b.length && timingSafeEqual(a, b);
  }
  app.register(async (scope) => {
    scope.addContentTypeParser("application/json", { parseAs: "string" }, (req, body, done) =>
      done(null, body)
    );
    const webhook = async (request, reply) => {
      const secret = process.env.STRIPE_WEBHOOK_SECRET;
      if (!secret) {
        return reply.code(503).send({ error: "stripe webhook not configured" });
      }
      const raw = typeof request.body === "string" ? request.body : "";
      if (!verifyStripeSignature(raw, request.headers["stripe-signature"], secret)) {
        return reply.code(400).send({ error: "invalid stripe signature" });
      }
      let event;
      try {
        event = JSON.parse(raw);
      } catch {
        return reply.code(400).send({ error: "invalid payload" });
      }
      try {
        const result = await product.applyStripeEvent(event);
        return { received: true, ...result };
      } catch (e) {
        return handleErr(e, reply);
      }
    };
    scope.post("/stripe/webhook", webhook);
    scope.post("/api/stripe/webhook", webhook);
  });

  // ---------- SidelineReel v1: uploads ----------
  both("post", "/uploads/sign", async (request, reply) => {
    const userId = await requireUser(request, reply);
    if (!userId) return;
    try {
      return await product.signUpload(userId, request.body || {});
    } catch (e) {
      return handleErr(e, reply);
    }
  });
  both("post", "/uploads", async (request, reply) => {
    const userId = await requireUser(request, reply);
    if (!userId) return;
    try {
      return await product.registerUpload(userId, request.body || {});
    } catch (e) {
      return handleErr(e, reply);
    }
  });
  both("get", "/uploads", async (request, reply) => {
    const userId = await requireUser(request, reply);
    if (!userId) return;
    try {
      return await product.listUploads(userId);
    } catch (e) {
      return handleErr(e, reply);
    }
  });
  both("get", "/uploads/:id/playback", async (request, reply) => {
    const userId = await requireUser(request, reply);
    if (!userId) return;
    try {
      const out = await product.playbackForUpload(userId, request.params.id);
      if (!out) return reply.code(404).send({ error: "upload not found" });
      return out;
    } catch (e) {
      return handleErr(e, reply);
    }
  });

  // ---------- SidelineReel v1: jobs ----------
  both("post", "/jobs", async (request, reply) => {
    const userId = await requireUser(request, reply);
    if (!userId) return;
    try {
      const out = await product.createJob(userId, request.body || {});
      if (!out) return reply.code(404).send({ error: "upload not found" });
      // No kick (removed Dec 7, 2026, worker-ownership pass):
      // processing is owned by the standalone GCP worker
      // (processor-service on Cloud Run Jobs, 1-minute scheduler),
      // which claims queued jobs itself. The app's old self-chain
      // kick made the APP a competing driver — its 75s claims
      // fenced the worker out of jobs the user was watching. The
      // advance endpoints below remain for manual/ops use only;
      // nothing in the app starts them automatically anymore.
      return out;
    } catch (e) {
      return handleErr(e, reply);
    }
  });
  both("get", "/jobs", async (request, reply) => {
    const userId = await requireUser(request, reply);
    if (!userId) return;
    try {
      return await product.listJobs(userId);
    } catch (e) {
      return handleErr(e, reply);
    }
  });
  both("get", "/jobs/:id", async (request, reply) => {
    const userId = await requireUser(request, reply);
    if (!userId) return;
    try {
      const out = await product.getJob(userId, request.params.id);
      if (!out) return reply.code(404).send({ error: "job not found" });
      // Read-only twin of the advance response (Dec 7, 2026): the
      // upload page OBSERVES processing — the GCP worker owns it —
      // and renders from this shape: the job row's stage/progress
      // plus highlights found so far. Pure reads; a GET never
      // claims or advances the job.
      out.stage = out.job.stage || null;
      out.progress = out.job.progress || {};
      out.highlights = await pipeline.getHighlights(request.params.id).catch(() => []);
      return out;
    } catch (e) {
      return handleErr(e, reply);
    }
  });
  both("post", "/jobs/:id/process", async (request, reply) => {
    const userId = await requireUser(request, reply);
    if (!userId) return;
    try {
      const body = request.body || {};
      // DEFAULT = native video. The frame path is an explicit fallback:
      // it runs only when the caller actually supplies frames[]. A call
      // with no frames runs the primary video pipeline instead of 400ing.
      if (!Array.isArray(body.frames) || body.frames.length === 0) {
        const out = await product.processJobVideo(userId, request.params.id, body);
        if (!out) return reply.code(404).send({ error: "job not found" });
        return out;
      }
      const out = await product.processJob(userId, request.params.id, body);
      if (!out) return reply.code(404).send({ error: "job not found" });
      return out;
    } catch (e) {
      return handleErr(e, reply);
    }
  });
  both("post", "/jobs/:id/process-video", async (request, reply) => {
    const userId = await requireUser(request, reply);
    if (!userId) return;
    try {
      const out = await product.processJobVideo(userId, request.params.id, request.body || {});
      if (!out) return reply.code(404).send({ error: "job not found" });
      return out;
    } catch (e) {
      return handleErr(e, reply);
    }
  });
  // Long-game analysis: one time window per call (see
  // processJobVideoChunk in lib/product.js). Same engine, windowed.
  both("post", "/jobs/:id/process-video-chunk", async (request, reply) => {
    const userId = await requireUser(request, reply);
    if (!userId) return;
    try {
      const out = await product.processJobVideoChunk(userId, request.params.id, request.body || {});
      if (!out) return reply.code(404).send({ error: "job not found" });
      return out;
    } catch (e) {
      return handleErr(e, reply);
    }
  });

  // Stage-B verification of one candidate segment against a narrow
  // clip (see verifyJobSegment in lib/product.js), and reel finalize
  // after chunked processing + verification.
  both("post", "/jobs/:id/verify-segment", async (request, reply) => {
    const userId = await requireUser(request, reply);
    if (!userId) return;
    try {
      const out = await product.verifyJobSegment(userId, request.params.id, request.body || {});
      if (!out) return reply.code(404).send({ error: "job or segment not found" });
      return out;
    } catch (e) {
      return handleErr(e, reply);
    }
  });
  both("post", "/jobs/:id/finalize", async (request, reply) => {
    const userId = await requireUser(request, reply);
    if (!userId) return;
    try {
      const out = await product.finalizeJob(userId, request.params.id, request.body || {});
      if (!out) return reply.code(404).send({ error: "job not found" });
      return out;
    } catch (e) {
      return handleErr(e, reply);
    }
  });

  // ---------- Pipeline advance endpoints (manual/ops only) ----------
  // Processing is owned by the standalone GCP worker
  // (processor-service); these endpoints remain for manual/ops
  // use. NOTHING calls them automatically: the job-creation kick
  // and the Vercel Cron schedule were removed Dec 7, 2026, and the
  // frontend only reads job state (GET /jobs/:id). Each call does
  // one bounded slice of work.
  both("post", "/jobs/:id/advance", async (request, reply) => {
    const userId = await requireUser(request, reply);
    if (!userId) return;
    try {
      const found = await product.getJob(userId, request.params.id);
      if (!found) return reply.code(404).send({ error: "job not found" });
      const out = await pipeline.advanceJob(request.params.id, { deadlineMs: 46000 });
      if (!out) return reply.code(404).send({ error: "job not found" });
      // Incremental results: highlights found so far ride every
      // advance response so the upload page can surface playable
      // clips as they are judged + rendered, not only at the end.
      out.highlights = await pipeline.getHighlights(request.params.id).catch(() => []);
      return out;
    } catch (e) {
      return handleErr(e, reply);
    }
  });
  both("post", "/internal/jobs/advance-all", async (request, reply) => {
    if (!requireService(request, reply)) return;
    try {
      const baseUrl = `${request.protocol}://${request.hostname}`;
      const chainDepth = Number(request.body?.chainDepth) || 0;
      return await pipeline.advanceAllActive({ deadlineMs: 46000, baseUrl, chainDepth });
    } catch (e) {
      return handleErr(e, reply);
    }
  });
  const cronAdvance = async (request, reply) => {
    const cronSecret = process.env.CRON_SECRET;
    const auth = request.headers.authorization || "";
    const isCronPlatform = (request.headers["user-agent"] || "").includes("vercel-cron");
    if (!serviceAuthorized(request) && !(cronSecret && auth === `Bearer ${cronSecret}`) && !isCronPlatform) {
      return reply.code(401).send({ error: "unauthorized" });
    }
    try {
      const baseUrl = `${request.protocol}://${request.hostname}`;
      return await pipeline.advanceAllActive({ deadlineMs: 46000, baseUrl, chainDepth: 0 });
    } catch (e) {
      return handleErr(e, reply);
    }
  };
  both("get", "/cron/advance", cronAdvance);
  both("post", "/cron/advance", cronAdvance);

  // ---------- SidelineReel v1: reels ----------
  both("get", "/reels/mine", async (request, reply) => {
    const userId = await requireUser(request, reply);
    if (!userId) return;
    try {
      return await product.listMyReels(userId);
    } catch (e) {
      return handleErr(e, reply);
    }
  });
  both("get", "/reels/:id", async (request, reply) => {
    const userId = await requireUser(request, reply);
    if (!userId) return;
    try {
      const out = await product.getMyReel(userId, request.params.id);
      if (!out) return reply.code(404).send({ error: "reel not found" });
      return out;
    } catch (e) {
      return handleErr(e, reply);
    }
  });
  // No PATCH /reels/:id: reel editing (titles, publish toggles) is
  // out of scope per the PRD. A reel goes public only via sharing.
  both("post", "/reels/:id/share", async (request, reply) => {
    const userId = await requireUser(request, reply);
    if (!userId) return;
    try {
      const out = await product.shareReel(userId, request.params.id, request.body || {});
      if (!out) return reply.code(404).send({ error: "reel not found" });
      return out;
    } catch (e) {
      return handleErr(e, reply);
    }
  });
  both("get", "/reels/:id/shares", async (request, reply) => {
    const userId = await requireUser(request, reply);
    if (!userId) return;
    try {
      const out = await product.listShares(userId, request.params.id);
      if (!out) return reply.code(404).send({ error: "reel not found" });
      return out;
    } catch (e) {
      return handleErr(e, reply);
    }
  });
  // A single clip (segment) shares exactly like a reel: named email
  // recipients, each emailed the share's private token link.
  both("post", "/segments/:id/share", async (request, reply) => {
    const userId = await requireUser(request, reply);
    if (!userId) return;
    try {
      const out = await product.shareSegment(userId, request.params.id, request.body || {});
      if (!out) return reply.code(404).send({ error: "clip not found" });
      return out;
    } catch (e) {
      return handleErr(e, reply);
    }
  });
  both("get", "/segments/:id/shares", async (request, reply) => {
    const userId = await requireUser(request, reply);
    if (!userId) return;
    try {
      const out = await product.listSegmentShares(userId, request.params.id);
      if (!out) return reply.code(404).send({ error: "clip not found" });
      return out;
    } catch (e) {
      return handleErr(e, reply);
    }
  });
  // No PATCH /segments/:id: curating segments in/out of a reel is
  // reel editing — out of scope per the PRD.

  // Deleting a share revokes it: the share's access token dies with
  // the row, so its emailed link stops resolving immediately.
  both("delete", "/shares/:id", async (request, reply) => {
    const userId = await requireUser(request, reply);
    if (!userId) return;
    try {
      const out = await product.deleteShare(userId, request.params.id);
      if (!out) return reply.code(404).send({ error: "share not found" });
      return out;
    } catch (e) {
      return handleErr(e, reply);
    }
  });

  // ---------- SidelineReel v1: livestreaming ----------
  // Coach routes (Supabase JWT): create a stream session, email the
  // watch link, end the stream. The media path itself (WHIP ingest,
  // HLS) is the self-hosted MediaMTX server — see lib/live.js.
  both("post", "/streams", async (request, reply) => {
    const userId = await requireUser(request, reply);
    if (!userId) return;
    try {
      return await live.createStream(userId, request.body || {});
    } catch (e) {
      return handleErr(e, reply);
    }
  });
  both("post", "/streams/:id/notify", async (request, reply) => {
    const userId = await requireUser(request, reply);
    if (!userId) return;
    try {
      const out = await live.notifyStream(userId, request.params.id, request.body || {});
      if (!out) return reply.code(404).send({ error: "stream not found" });
      return out;
    } catch (e) {
      return handleErr(e, reply);
    }
  });
  both("post", "/streams/:id/end", async (request, reply) => {
    const userId = await requireUser(request, reply);
    if (!userId) return;
    try {
      const out = await live.endStream(userId, request.params.id);
      if (!out) return reply.code(404).send({ error: "stream not found" });
      return out;
    } catch (e) {
      return handleErr(e, reply);
    }
  });
  // Public watch-page state for /live/:id — the stream id is the
  // credential (unguessable, per-stream), exactly like share tokens.
  both("get", "/live/:id", async (request, reply) => {
    try {
      const out = await live.publicLive(request.params.id);
      if (!out) return reply.code(404).send({ error: "this live link is not available" });
      return out;
    } catch (e) {
      return handleErr(e, reply);
    }
  });
  // Media-server watcher (SERVICE_TOKEN): where to upload the
  // finished recording, and the registration call once it lands.
  both("post", "/internal/streams/:id/sign-upload", async (request, reply) => {
    if (!requireService(request, reply)) return;
    try {
      const out = await live.signStreamRecording(request.params.id);
      if (!out) return reply.code(404).send({ error: "stream not found" });
      return out;
    } catch (e) {
      return handleErr(e, reply);
    }
  });
  both("post", "/internal/streams/:id/finalize", async (request, reply) => {
    if (!requireService(request, reply)) return;
    try {
      const out = await live.finalizeStreamRecording(request.params.id, request.body || {});
      if (!out) return reply.code(404).send({ error: "stream not found" });
      return out;
    } catch (e) {
      return handleErr(e, reply);
    }
  });

  // ---------- SidelineReel v1: public ----------
  // No /gallery: there is no community or discovery surface. Public
  // access is exactly two things — the single designated landing-page
  // sample game, and shared items resolved by their per-share access
  // token. There is no public reel-by-slug route and nothing
  // enumerable: a share's token is unguessable, is known only to the
  // coach and the recipients it was emailed to, and dies with the
  // share.
  both("get", "/shares/:token", async (request, reply) => {
    try {
      const out = await product.getSharedItem(request.params.token);
      if (!out) return reply.code(404).send({ error: "this share link is no longer available" });
      return out;
    } catch (e) {
      return handleErr(e, reply);
    }
  });
  both("get", "/public/sample", async (request, reply) => {
    try {
      const out = await product.getSampleGame();
      if (!out) return reply.code(404).send({ error: "no sample game designated" });
      return out;
    } catch (e) {
      return handleErr(e, reply);
    }
  });

  return app;
}
