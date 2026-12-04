// In-app pipeline — the product processes its own uploads, end to
// end, with no external driver (Dec 4, 2026, governing spec).
//
// Design (single-pass, parallel-batch):
//   1. chunking  — resolve duration, lay out the window plan
//      (15s windows on a 10s stride over the master).
//   2. splicing  — cut every window out of the master MECHANICALLY
//      (ffmpeg stream copy over HTTP range requests against a signed
//      master URL; the master is never re-encoded or downloaded) and
//      store the clips under the owner's pipeline/ prefix.
//   3. judging   — ONE AI pass over the spliced clips in parallel
//      batches. Each clip is judged in a hoop-region zoom view (a
//      two-panel crop of the court's upper band) by the stronger
//      model (google/gemini-3.5-flash) under a precision-first
//      standard: positive evidence required (ball visibly through
//      the hoop, or a scoreboard increment in the same clip);
//      borderline is OUT. There is NO second verification stage and
//      no serial drain — a shorter true reel beats a longer padded
//      one. Judged makes are the segments, full stop.
//   4. finalizing — dedupe overlapping windows' double-reports of
//      the same play, rebuild player reels, stamp the poster.
//   5. rendering — standalone MP4s playback serves: one clip per
//      moment, the compiled game reel, one compiled reel per player.
//
// State lives in jobs.stage / jobs.progress; each advanceJob() call
// does a bounded slice of work inside its deadline, persists after
// every unit, and returns. Drivers, both part of the app itself:
// POST /jobs/:id/advance (frontend polling) and the cron/advance-all
// chain (started at job creation; the daily Vercel Cron is a backstop
// sweep — this Hobby team cannot deploy sub-daily crons, deploy error
// Dec 4, 2026, so the self-chain carries between-tick progress).

import { readFileSync, unlinkSync } from "node:fs";
import { db, createSignedDownload, uploadObject, removeObjects } from "./db.js";
import { judgeScoresFromVideo, videoEngineName, judgeModelName } from "./engine.js";
import { finalizeReels, withPlayerFallback, slugify } from "./product.js";
import * as ff from "./ffmpeg.js";

const WINDOW_LEN = 15; // seconds per spliced window
const STRIDE = 10; // 5s overlap: a score cannot hide in a seam
const SPLICE_BATCH = 3; // concurrent cuts per advance slice
const JUDGE_BATCH = 4; // concurrent judging calls per advance slice
const MAX_ITEM_FAILURES = 3; // per window: a persistently failing window is skipped, never fatal alone
const TMP = (name) => `/tmp/sr-${name}`;

const nowIso = () => new Date().toISOString();
const round1 = (n) => Math.round(n * 10) / 10;

function snapshot(job) {
  return { job, stage: job.stage || null, progress: job.progress || {} };
}

async function persist(ctx, patch = {}) {
  const row = await db.update("jobs", `id=eq.${ctx.job.id}`, {
    stage: ctx.job.stage,
    progress: ctx.job.progress,
    status: ctx.job.status,
    updated_at: nowIso(),
    ...patch,
  });
  if (row) ctx.job = row;
  return row;
}

async function failJob(ctx, err) {
  ctx.job.status = "failed";
  ctx.job.stage = "failed";
  try {
    await persist(ctx, { error: String(err?.message || err).slice(0, 500), engine: videoEngineName() });
  } catch {
    // best effort: the original error is what matters
  }
}

const chunkPathFor = (job, offset) => `${job.user_id}/pipeline/${job.id}/win-${offset}.mp4`;

// ---------------- chunking ----------------
async function stepChunking(ctx) {
  const { job, upload } = ctx;
  let duration = upload.duration_s != null ? Number(upload.duration_s) : null;
  if (!duration || !Number.isFinite(duration)) {
    duration = round1(await ff.probeDuration(ctx.masterUrl));
    await db.update("uploads", `id=eq.${upload.id}`, { duration_s: duration });
    upload.duration_s = duration;
  }
  const offsets = [];
  for (let o = 0; o < duration; o += STRIDE) offsets.push(o);
  job.progress = {
    ...job.progress,
    durationS: duration,
    windowsTotal: offsets.length,
    spliced: {}, // offset -> storage path
    spliceFailures: {},
    windowsFailed: 0,
    judged: {}, // offset -> true
    judgeFailures: {},
    makes: 0,
  };
  job.stage = "splicing";
  ctx.transitioned = true;
  await persist(ctx);
}

// ---------------- splicing ----------------
async function spliceWindow(ctx, offset) {
  const { job } = ctx;
  const duration = job.progress.durationS;
  const len = Math.min(WINDOW_LEN, duration - offset);
  const tmp = TMP(`${job.id}-win-${offset}.mp4`);
  const path = chunkPathFor(job, offset);
  try {
    await ff.cutCopy(ctx.masterUrl, offset, len, tmp);
    await uploadObject(path, readFileSync(tmp), "video/mp4");
    return path;
  } finally {
    try { unlinkSync(tmp); } catch {}
  }
}

async function stepSplicing(ctx) {
  const { job } = ctx;
  const p = job.progress;
  const duration = p.durationS;
  const all = [];
  for (let o = 0; o < duration; o += STRIDE) all.push(o);
  while (true) {
    const todo = all.filter((o) => !p.spliced[o] && (p.spliceFailures[o] || 0) < MAX_ITEM_FAILURES);
    const givenUp = all.filter((o) => !p.spliced[o] && (p.spliceFailures[o] || 0) >= MAX_ITEM_FAILURES);
    if (!todo.length) {
      p.windowsFailed = givenUp.length;
      break;
    }
    if (Date.now() > ctx.deadline) return;
    const batch = todo.slice(0, SPLICE_BATCH);
    const results = await Promise.allSettled(batch.map((o) => spliceWindow(ctx, o)));
    let progressed = false;
    for (let i = 0; i < batch.length; i++) {
      if (results[i].status === "fulfilled") {
        p.spliced[batch[i]] = results[i].value;
        progressed = true;
      } else {
        p.spliceFailures[batch[i]] = (p.spliceFailures[batch[i]] || 0) + 1;
      }
    }
    await persist(ctx);
    if (!progressed) return; // transport trouble; a later advance retries
  }
  if (!Object.keys(p.spliced).length) throw new Error("every window failed to splice");
  job.stage = "judging";
  ctx.transitioned = true;
  await persist(ctx);
}

// ---------------- judging (the single AI pass) ----------------
async function judgeWindow(ctx, offset) {
  const { job, upload } = ctx;
  const p = job.progress;
  const chunkPath = p.spliced[offset];
  const duration = p.durationS;
  const len = Math.min(WINDOW_LEN, duration - offset);
  const zoomTmp = TMP(`${job.id}-zoom-${offset}.mp4`);
  const zoomPath = `${job.user_id}/pipeline/${job.id}/zoom-${offset}.mp4`;
  try {
    const chunkUrl = await createSignedDownload(chunkPath, 3600);
    await ff.renderZoomComposite(chunkUrl, zoomTmp);
    await uploadObject(zoomPath, readFileSync(zoomTmp), "video/mp4");
    const zoomUrl = await createSignedDownload(zoomPath, 3600);
    const { segments } = await judgeScoresFromVideo({
      videoUrl: zoomUrl,
      prompt: job.prompt,
      duration: len,
    });
    const shifted = segments
      .map((s) => ({
        ...s,
        start_s: round1(s.start_s + offset),
        end_s: round1(Math.min(duration, s.end_s + offset)),
      }))
      .filter((s) => s.end_s > s.start_s);
    const withFallback = withPlayerFallback(upload, shifted);
    // Idempotent window: clear anything this window produced before.
    await db.remove(
      "segments",
      `job_id=eq.${job.id}&start_s=gte.${offset}&start_s=lt.${offset + len}`
    );
    for (const s of withFallback) {
      await db.insert("segments", {
        ...s,
        job_id: job.id,
        upload_id: job.upload_id,
        user_id: job.user_id,
        verified: true, // judged makes are final; there is no second stage
      });
    }
    return withFallback.length;
  } finally {
    try { unlinkSync(zoomTmp); } catch {}
    removeObjects([chunkPath, zoomPath]).catch(() => {});
  }
}

async function stepJudging(ctx) {
  const { job } = ctx;
  const p = job.progress;
  const offsets = Object.keys(p.spliced).map(Number).sort((a, b) => a - b);
  while (true) {
    const todo = offsets.filter((o) => !p.judged[o] && (p.judgeFailures[o] || 0) < MAX_ITEM_FAILURES);
    if (!todo.length) break;
    if (Date.now() > ctx.deadline) return;
    const batch = todo.slice(0, JUDGE_BATCH);
    const results = await Promise.allSettled(batch.map((o) => judgeWindow(ctx, o)));
    let progressed = false;
    for (let i = 0; i < batch.length; i++) {
      if (results[i].status === "fulfilled") {
        p.judged[batch[i]] = true;
        p.makes += results[i].value;
        progressed = true;
      } else {
        p.judgeFailures[batch[i]] = (p.judgeFailures[batch[i]] || 0) + 1;
        if (p.judgeFailures[batch[i]] >= MAX_ITEM_FAILURES) progressed = true; // judged-empty by exhaustion
      }
    }
    await persist(ctx);
    if (!progressed) return;
  }
  job.stage = "finalizing";
  ctx.transitioned = true;
  await persist(ctx);
}

// ---------------- finalizing: dedupe → reels → poster ----------------
async function stepFinalizing(ctx) {
  const { job, upload } = ctx;
  const segs = (
    await db.list("segments", `select=*&job_id=eq.${job.id}&order=start_s.asc`)
  ).slice().sort((a, b) => Number(a.start_s) - Number(b.start_s));
  // Overlapping windows can both report the same play: within ~3s,
  // keep the tighter bracket (the reference pipeline's dedupe rule).
  const kept = [];
  for (const s of segs) {
    const prev = kept[kept.length - 1];
    if (prev && Number(s.start_s) - Number(prev.start_s) <= 3) {
      const dNew = Number(s.end_s) - Number(s.start_s);
      const dPrev = Number(prev.end_s) - Number(prev.start_s);
      if (dNew < dPrev) {
        await db.remove("segments", `id=eq.${prev.id}`);
        kept[kept.length - 1] = s;
      } else {
        await db.remove("segments", `id=eq.${s.id}`);
      }
    } else {
      kept.push(s);
    }
  }
  job.progress.makes = kept.length;
  await finalizeReels(job.user_id, job, upload, kept);
  // Poster: first moment (or mid-game), scaled small — it is stored
  // as a data URL and rides in reel payloads, so size matters. Game
  // reel only; player reels reuse the game's poster slot by design of
  // the payload (they render their own first frame client-side).
  try {
    const posterT = kept.length ? Number(kept[0].start_s) + 1 : Math.floor(Number(upload.duration_s) / 2);
    const pf = TMP(`${job.id}-poster.jpg`);
    await ff.extractPoster(ctx.masterUrl, posterT, pf);
    const poster = `data:image/jpeg;base64,${readFileSync(pf).toString("base64")}`;
    try { unlinkSync(pf); } catch {}
    const reels = await db.list("reels", `select=id,kind&job_id=eq.${job.id}`);
    const game = reels.find((r) => (r.kind || "game") !== "player");
    if (game) {
      await db.update("reels", `id=eq.${game.id}`, { poster_url: poster, updated_at: nowIso() });
    }
  } catch {
    // poster is cosmetic; never fail the job over it
  }
  job.stage = "rendering";
  ctx.transitioned = true;
  await persist(ctx);
}

// ---------------- rendering ----------------
async function renderSegmentClip(ctx, seg) {
  const { job } = ctx;
  const tmp = TMP(`${job.id}-clip-${seg.id}.mp4`);
  const path = `${job.user_id}/pipeline/${job.id}/render-clip-${seg.id}.mp4`;
  try {
    await ff.renderClip(ctx.masterUrl, Number(seg.start_s), Number(seg.end_s) - Number(seg.start_s), tmp, {
      timeoutMs: 240000,
    });
    await uploadObject(path, readFileSync(tmp), "video/mp4");
    await db.update("segments", `id=eq.${seg.id}`, { clip_path: path });
    seg.clip_path = path;
  } finally {
    try { unlinkSync(tmp); } catch {}
  }
}

async function renderReel(ctx, reel, segs) {
  const { job } = ctx;
  const tmp = TMP(`${job.id}-reel-${reel.id}.mp4`);
  const path = `${job.user_id}/pipeline/${job.id}/render-reel-${reel.id}.mp4`;
  try {
    const urls = [];
    for (const s of segs) urls.push(await createSignedDownload(s.clip_path, 3600));
    await ff.concatRemote(urls, tmp, { timeoutMs: 240000 });
    await uploadObject(path, readFileSync(tmp), "video/mp4");
    await db.update("reels", `id=eq.${reel.id}`, { rendered_path: path, updated_at: nowIso() });
    reel.rendered_path = path;
  } finally {
    try { unlinkSync(tmp); } catch {}
  }
}

async function stepRendering(ctx) {
  const { job } = ctx;
  const segs = (
    await db.list("segments", `select=*&job_id=eq.${job.id}&order=start_s.asc`)
  ).slice().sort((a, b) => Number(a.start_s) - Number(b.start_s));
  // Moment clips, one at a time (encoding is the CPU-bound unit; the
  // deadline check between clips keeps each advance bounded).
  for (const s of segs) {
    if (s.clip_path) continue;
    if (Date.now() > ctx.deadline) return;
    await renderSegmentClip(ctx, s);
    await persist(ctx);
  }
  // Compiled reels: game first, then one per player.
  const reels = await db.list("reels", `select=*&job_id=eq.${job.id}&order=created_at.asc`);
  const gameReel = reels.find((r) => (r.kind || "game") !== "player");
  const ordered = [
    ...(gameReel ? [gameReel] : []),
    ...reels.filter((r) => r.kind === "player"),
  ];
  for (const reel of ordered) {
    if (reel.rendered_path) continue;
    const mine =
      reel.kind === "player" ? segs.filter((s) => s.player_label === reel.player_label) : segs;
    if (!mine.length) continue;
    if (Date.now() > ctx.deadline) return;
    await renderReel(ctx, reel, mine);
    await persist(ctx);
  }
  // Done. Sample-designated jobs also publish their reels (the
  // landing page serves exactly one designated sample game).
  if (job.progress.publishSample) {
    const fresh = await db.list("reels", `select=*&job_id=eq.${job.id}`);
    for (const r of fresh) {
      if (!r.published) {
        await db.update("reels", `id=eq.${r.id}`, {
          published: true,
          slug: slugify(r.title, r.id),
          updated_at: nowIso(),
        });
      }
    }
  }
  job.status = "done";
  job.stage = "done";
  ctx.transitioned = true;
  await persist(ctx, { engine: `${videoEngineName()}+judge:${judgeModelName()}`, error: null });
}

// ---------------- the advance driver ----------------
const STAGE_STEPS = {
  chunking: stepChunking,
  splicing: stepSplicing,
  judging: stepJudging,
  finalizing: stepFinalizing,
  rendering: stepRendering,
};

export async function advanceJob(jobId, { deadlineMs = 50000 } = {}) {
  let job = await db.one("jobs", `select=*&id=eq.${jobId}`);
  if (!job) return null;
  if (job.status === "done" || job.status === "failed") return snapshot(job);
  // Claim the job with a compare-and-swap on updated_at so a frontend
  // poll and a chain tick never drive the same job simultaneously.
  const claimed = await db.update(
    "jobs",
    `id=eq.${jobId}&updated_at=eq.${encodeURIComponent(job.updated_at)}`,
    { status: "processing", updated_at: nowIso() }
  );
  if (!claimed) {
    const fresh = await db.one("jobs", `select=*&id=eq.${jobId}`);
    return snapshot(fresh || job);
  }
  job = claimed;
  job.progress = job.progress || {};
  const upload = await db.one("uploads", `select=*&id=eq.${job.upload_id}`);
  const ctx = {
    job,
    upload,
    deadline: Date.now() + deadlineMs,
    transitioned: false,
    masterUrl: null,
  };
  if (!upload) {
    await failJob(ctx, new Error("upload not found"));
    return snapshot(ctx.job);
  }
  try {
    ctx.masterUrl = await createSignedDownload(upload.storage_path, 3600);
    let guard = 0;
    while (guard++ < 10) {
      const step = STAGE_STEPS[job.stage || "chunking"];
      if (!step) break;
      ctx.transitioned = false;
      await step(ctx);
      if (job.status === "done" || job.status === "failed") break;
      if (!ctx.transitioned) break; // stage still has unit work; next advance continues it
      if (Date.now() > ctx.deadline - 5000) break;
    }
  } catch (e) {
    await failJob(ctx, e);
  }
  return snapshot(ctx.job);
}

// Advance every active job a slice (chain/cron driver). When work
// remains and a public base URL is known, chain one more invocation
// so jobs keep moving without any external driver.
export async function advanceAllActive({ deadlineMs = 50000, baseUrl = null, chainDepth = 0 } = {}) {
  const jobs = await db.list(
    "jobs",
    "select=*&status=in.(queued,processing)&order=updated_at.asc&limit=10"
  );
  const deadline = Date.now() + deadlineMs;
  const results = [];
  for (const j of jobs) {
    const remaining = deadline - Date.now();
    if (remaining < 10000) break;
    const out = await advanceJob(j.id, { deadlineMs: Math.min(remaining, 50000) });
    if (out) results.push({ jobId: j.id, stage: out.stage, status: out.job.status });
  }
  let chained = false;
  if (baseUrl && chainDepth < 500) {
    const stillActive = await db.list(
      "jobs",
      "select=id&status=in.(queued,processing)&limit=1"
    );
    if (stillActive.length) {
      chained = true;
      const fire = fetch(`${baseUrl}/api/internal/jobs/advance-all`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${process.env.SERVICE_TOKEN || ""}`,
        },
        body: JSON.stringify({ chainDepth: chainDepth + 1 }),
      }).catch(() => {});
      // Give the request a moment to leave this invocation; the
      // chained invocation runs independently to completion.
      await Promise.race([fire, new Promise((r) => setTimeout(r, 1500))]);
    }
  }
  return { advanced: results, chained, chainDepth };
}
