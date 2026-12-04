// SidelineReel v1 product service layer. Every function takes the
// verified user id (from the Supabase JWT) and enforces ownership here;
// the tables' RLS policies enforce the same rules for direct PostgREST
// access. Public functions serve only published reels.

import { randomUUID } from "node:crypto";
import { db, createSignedUpload, createSignedDownload } from "./db.js";
import { detectMoments, engineName, detectMomentsFromVideo, videoEngineName, verifyScoreFromVideo } from "./engine.js";

const MAX_UPLOAD_BYTES = 10 * 1024 * 1024 * 1024; // matches storage global + bucket limit (raised 2026-12-04); UI guards lower

// ---------- Freemium tier model (PRD, Dec 3 2026) ----------
// Free: 1 upload per calendar month, footage < 30 min, game reel only —
// individual player reels are GENERATED but locked (no playback URL) —
// and game-reel sharing is capped at 3 email recipients.
// Premium: unlimited uploads up to 3 hours, player reels unlocked,
// any reel shareable to specified email addresses.
// All enforcement is here, server-side; the frontend only renders state.
export const FREE_MONTHLY_UPLOADS = 1;
export const FREE_MAX_DURATION_S = 30 * 60; // footage must be < 30 min
export const PREMIUM_MAX_DURATION_S = 3 * 60 * 60; // up to 3 hours
export const FREE_MAX_RECIPIENTS = 3;
export const MAX_RECIPIENTS = 50; // sanity cap for premium shares

export function upgradeError(message) {
  const err = new Error(message);
  err.status = 402;
  err.code = "UPGRADE_REQUIRED";
  return err;
}

export async function getProfile(userId) {
  const p = await db.one("profiles", `select=*&user_id=eq.${userId}`);
  return p || { user_id: userId, is_premium: false, stripe_customer_id: null, stripe_subscription_id: null, premium_since: null };
}

export async function isPremium(userId) {
  const p = await getProfile(userId);
  return Boolean(p.is_premium);
}

export async function uploadsThisMonth(userId) {
  const now = new Date();
  const monthStart = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1)).toISOString();
  const rows = await db.list(
    "uploads",
    `select=id&user_id=eq.${userId}&created_at=gte.${encodeURIComponent(monthStart)}`
  );
  return rows.length;
}

export async function getMe(userId) {
  const profile = await getProfile(userId);
  const used = await uploadsThisMonth(userId);
  const premium = Boolean(profile.is_premium);
  return {
    tier: premium ? "premium" : "free",
    premium,
    premiumSince: profile.premium_since || null,
    usage: { uploadsThisMonth: used },
    limits: premium
      ? { monthlyUploads: null, maxDurationS: PREMIUM_MAX_DURATION_S, maxShareRecipients: MAX_RECIPIENTS, playerReels: true }
      : { monthlyUploads: FREE_MONTHLY_UPLOADS, maxDurationS: FREE_MAX_DURATION_S, maxShareRecipients: FREE_MAX_RECIPIENTS, playerReels: false },
    stripe: { paymentLink: process.env.STRIPE_PAYMENT_LINK_URL || null },
  };
}

export async function setPremium(userId, { premium, customerId, subscriptionId }) {
  const existing = await db.one("profiles", `select=*&user_id=eq.${userId}`);
  const patch = {
    is_premium: Boolean(premium),
    premium_since: premium ? new Date().toISOString() : null,
    updated_at: new Date().toISOString(),
  };
  if (customerId !== undefined) patch.stripe_customer_id = customerId;
  if (subscriptionId !== undefined) patch.stripe_subscription_id = subscriptionId;
  if (existing) return db.update("profiles", `user_id=eq.${userId}`, patch);
  return db.insert("profiles", { user_id: userId, ...patch });
}

// Stripe webhook events -> tier changes. The user is matched by the
// checkout session's client_reference_id, which the frontend sets to
// the Supabase user id when it sends the user to the Payment Link.
export async function applyStripeEvent(event) {
  const type = event?.type;
  const obj = event?.data?.object || {};
  if (type === "checkout.session.completed") {
    const userId = obj.client_reference_id;
    if (!userId) return { handled: false, reason: "no client_reference_id" };
    await setPremium(userId, {
      premium: true,
      customerId: typeof obj.customer === "string" ? obj.customer : undefined,
      subscriptionId: typeof obj.subscription === "string" ? obj.subscription : undefined,
    });
    return { handled: true, userId };
  }
  if (type === "customer.subscription.deleted") {
    const subId = obj.id;
    const rows = subId
      ? await db.list("profiles", `select=*&stripe_subscription_id=eq.${encodeURIComponent(subId)}`)
      : [];
    if (!rows.length) return { handled: false, reason: "subscription not found" };
    await setPremium(rows[0].user_id, { premium: false });
    return { handled: true, userId: rows[0].user_id };
  }
  return { handled: false, reason: "event type not handled" };
}

export async function signUpload(userId, { filename, sizeBytes }) {
  if (sizeBytes && sizeBytes > MAX_UPLOAD_BYTES) {
    const err = new Error(`file too large: limit is ${MAX_UPLOAD_BYTES} bytes`);
    err.status = 413;
    throw err;
  }
  const safe = (filename || "video.mp4").replace(/[^A-Za-z0-9._-]/g, "_");
  const path = `${userId}/${randomUUID()}/${safe}`;
  return createSignedUpload(path);
}

export async function registerUpload(userId, body) {
  // Free-tier enforcement (server-side): duration cap + monthly count.
  const premium = await isPremium(userId);
  const durationS = body.durationS != null ? Number(body.durationS) : null;
  if (durationS != null && Number.isFinite(durationS)) {
    if (!premium && durationS >= FREE_MAX_DURATION_S) {
      throw upgradeError(
        `Free plan covers game footage under 30 minutes — this video is ${Math.round(durationS / 60)} minutes. Upgrade to Premium for games up to 3 hours.`
      );
    }
    if (premium && durationS > PREMIUM_MAX_DURATION_S) {
      const err = new Error("footage is over the 3-hour maximum");
      err.status = 413;
      throw err;
    }
  }
  if (!premium) {
    const used = await uploadsThisMonth(userId);
    if (used >= FREE_MONTHLY_UPLOADS) {
      throw upgradeError(
        "You've used your 1 free upload for this month. Upgrade to Premium for unlimited uploads."
      );
    }
  }
  return db.insert("uploads", {
    user_id: userId,
    title: body.title,
    team_name: body.teamName || null,
    player_name: body.playerName || null,
    jersey_number: body.jerseyNumber || null,
    storage_path: body.storagePath,
    duration_s: body.durationS ?? null,
    size_bytes: body.sizeBytes ?? null,
  });
}

export async function listUploads(userId) {
  return db.list("uploads", `select=*&user_id=eq.${userId}&order=created_at.desc`);
}

async function ownUpload(userId, uploadId) {
  const up = await db.one("uploads", `select=*&id=eq.${uploadId}`);
  if (!up) return null;
  if (up.user_id !== userId) {
    const err = new Error("not your upload");
    err.status = 403;
    throw err;
  }
  return up;
}

export async function playbackForUpload(userId, uploadId) {
  const up = await ownUpload(userId, uploadId);
  if (!up) return null;
  return { url: await createSignedDownload(up.storage_path), upload: up };
}

export async function createJob(userId, { uploadId, presets, prompt }) {
  const up = await ownUpload(userId, uploadId);
  if (!up) return null;
  const job = await db.insert("jobs", {
    user_id: userId,
    upload_id: uploadId,
    presets: presets || [],
    prompt: prompt || null,
    status: "queued",
    // In-app pipeline state (lib/pipeline.js): the job advances in
    // bounded steps from here — chunking → splicing → judging
    // (single AI pass) → finalizing → rendering → done — driven by
    // the frontend's advance polls and the backend's self-chain.
    // No external driver.
    stage: "chunking",
    progress: {},
  });
  const reel = await db.insert("reels", {
    user_id: userId,
    job_id: job.id,
    upload_id: uploadId,
    title: `${up.title} — Highlights`,
    description: prompt || null,
  });
  return { job, reel };
}

export async function listJobs(userId) {
  return db.list("jobs", `select=*&user_id=eq.${userId}&order=created_at.desc`);
}

export async function getJob(userId, jobId) {
  const job = await db.one("jobs", `select=*&id=eq.${jobId}`);
  if (!job) return null;
  if (job.user_id !== userId) {
    const err = new Error("not your job");
    err.status = 403;
    throw err;
  }
  const segments = await db.list("segments", `select=*&job_id=eq.${jobId}&order=start_s.asc`);
  return { job, segments };
}

// After a job's segments are (re)written, rebuild its individual
// player reels: one reel per distinct player_label among the segments.
// The game reel (kind='game', created with the job) always covers all
// segments; player reels filter by player_label in getMyReel. Player
// reels are generated for EVERY user — free users see them locked.
export async function finalizeReels(userId, job, upload, segments) {
  await db.remove("reels", `job_id=eq.${job.id}&kind=eq.player`);
  const groups = new Set(segments.map((s) => s.player_label).filter(Boolean));
  const created = [];
  for (const label of groups) {
    created.push(
      await db.insert("reels", {
        user_id: userId,
        job_id: job.id,
        upload_id: job.upload_id,
        kind: "player",
        player_label: label,
        title: `${upload.title} — ${label}`,
        description: job.prompt || null,
      })
    );
  }
  return created;
}

export function withPlayerFallback(upload, segments) {
  const featured = upload?.player_name
    ? `${upload.player_name}${upload.jersey_number ? ` #${upload.jersey_number}` : ""}`
    : null;
  return segments.map((s) => ({ ...s, player_label: s.player_label || featured }));
}

export async function processJob(userId, jobId, { frames, posterDataUrl }) {
  const found = await getJob(userId, jobId);
  if (!found) return null;
  const { job } = found;
  const upload = await db.one("uploads", `select=*&id=eq.${job.upload_id}`);
  await db.update("jobs", `id=eq.${jobId}`, { status: "processing", updated_at: new Date().toISOString() });
  try {
    const foundSegments = withPlayerFallback(
      upload,
      await detectMoments({
        frames,
        presets: job.presets,
        prompt: job.prompt,
        duration: upload?.duration_s ? Number(upload.duration_s) : null,
      })
    );
    await db.remove("segments", `job_id=eq.${jobId}`);
    const inserted = [];
    for (const s of foundSegments) {
      inserted.push(
        await db.insert("segments", { ...s, job_id: jobId, upload_id: job.upload_id, user_id: userId })
      );
    }
    await finalizeReels(userId, job, upload, inserted);
    const engine = engineName();
    const done = await db.update("jobs", `id=eq.${jobId}`, {
      status: "done",
      engine,
      error: null,
      updated_at: new Date().toISOString(),
    });
    if (posterDataUrl) {
      await db.update("reels", `job_id=eq.${jobId}`, { poster_url: posterDataUrl, updated_at: new Date().toISOString() });
    }
    return { job: done, segments: inserted, engine };
  } catch (e) {
    await db.update("jobs", `id=eq.${jobId}`, {
      status: "failed",
      error: String(e.message || e).slice(0, 500),
      updated_at: new Date().toISOString(),
    });
    throw e;
  }
}

// Native-video processing path: the backend mints a signed download URL
// for the upload and hands the video itself to a video-capable model.
// Same job/segment lifecycle as the frame path (processJob above).
export async function processJobVideo(userId, jobId, { posterDataUrl } = {}) {
  const found = await getJob(userId, jobId);
  if (!found) return null;
  const { job } = found;
  const upload = await db.one("uploads", `select=*&id=eq.${job.upload_id}`);
  if (!upload) throw new Error("upload not found");
  await db.update("jobs", `id=eq.${jobId}`, { status: "processing", updated_at: new Date().toISOString() });
  try {
    const videoUrl = await createSignedDownload(upload.storage_path, 3600);
    const { segments: detected, usage, model } = await detectMomentsFromVideo({
      videoUrl,
      presets: job.presets,
      prompt: job.prompt,
      duration: upload?.duration_s ? Number(upload.duration_s) : null,
    });
    const foundSegments = withPlayerFallback(upload, detected);
    await db.remove("segments", `job_id=eq.${jobId}`);
    const inserted = [];
    for (const s of foundSegments) {
      inserted.push(
        await db.insert("segments", { ...s, job_id: jobId, upload_id: job.upload_id, user_id: userId })
      );
    }
    await finalizeReels(userId, job, upload, inserted);
    const engine = videoEngineName();
    const done = await db.update("jobs", `id=eq.${jobId}`, {
      status: "done",
      engine,
      error: null,
      updated_at: new Date().toISOString(),
    });
    if (posterDataUrl) {
      await db.update("reels", `job_id=eq.${jobId}`, { poster_url: posterDataUrl, updated_at: new Date().toISOString() });
    }
    return { job: done, segments: inserted, engine, usage, model };
  } catch (e) {
    await db.update("jobs", `id=eq.${jobId}`, {
      status: "failed",
      engine: videoEngineName(),
      error: String(e.message || e).slice(0, 500),
      updated_at: new Date().toISOString(),
    });
    throw e;
  }
}

// Chunked native-video processing for LONG games. A single
// process-video call is bounded by the function's ~60s budget, which
// a full-length match can exceed; this endpoint analyzes one time
// window per call (the caller uploads window renditions of the same
// game under the owner's own storage prefix), offsets the detected
// timestamps back onto the full game's timeline, and APPENDS them to
// the job's segments. Windows are idempotent: re-running a window
// first clears the segments it previously produced. The final call
// passes finalize=true, which rebuilds the player reels and marks
// the job done. Every second of the game is analyzed by the same
// native-video engine — only the windowing differs.
export async function processJobVideoChunk(
  userId,
  jobId,
  { storagePath, offsetS = 0, chunkDurationS = 0, finalize = false, posterDataUrl } = {}
) {
  const found = await getJob(userId, jobId);
  if (!found) return null;
  const { job } = found;
  const upload = await db.one("uploads", `select=*&id=eq.${job.upload_id}`);
  if (!upload) throw new Error("upload not found");
  if (!storagePath || !storagePath.startsWith(`${userId}/`)) {
    const err = new Error("chunk path must live under your own storage prefix");
    err.status = 400;
    throw err;
  }
  const offset = Number(offsetS) || 0;
  const winLen = Number(chunkDurationS) || 0;
  await db.update("jobs", `id=eq.${jobId}`, { status: "processing", updated_at: new Date().toISOString() });
  try {
    const videoUrl = await createSignedDownload(storagePath, 3600);
    const { segments: detected, usage, model } = await detectMomentsFromVideo({
      videoUrl,
      presets: job.presets,
      prompt: job.prompt,
      duration: null, // chunk-local timestamps; clamped after offsetting
    });
    const fullDur = upload?.duration_s ? Number(upload.duration_s) : null;
    const shifted = detected
      .map((s) => ({
        ...s,
        start_s: Math.round((s.start_s + offset) * 10) / 10,
        end_s: Math.round((fullDur ? Math.min(fullDur, s.end_s + offset) : s.end_s + offset) * 10) / 10,
      }))
      .filter((s) => s.end_s > s.start_s);
    const withFallback = withPlayerFallback(upload, shifted);
    // Idempotent window: drop this window's previous segments first.
    if (winLen > 0) {
      await db.remove(
        "segments",
        `job_id=eq.${jobId}&start_s=gte.${offset}&start_s=lt.${offset + winLen}`
      );
    }
    const inserted = [];
    for (const s of withFallback) {
      inserted.push(
        await db.insert("segments", { ...s, job_id: jobId, upload_id: job.upload_id, user_id: userId })
      );
    }
    let doneJob = null;
    if (finalize) {
      const all = await db.list("segments", `select=*&job_id=eq.${jobId}&order=start_s.asc`);
      await finalizeReels(userId, job, upload, all);
      doneJob = await db.update("jobs", `id=eq.${jobId}`, {
        status: "done",
        engine: videoEngineName(),
        error: null,
        updated_at: new Date().toISOString(),
      });
      if (posterDataUrl) {
        await db.update("reels", `job_id=eq.${jobId}`, { poster_url: posterDataUrl, updated_at: new Date().toISOString() });
      }
    }
    return { job: doneJob || job, segments: inserted, engine: videoEngineName(), usage, model, finalize: Boolean(finalize) };
  } catch (e) {
    await db.update("jobs", `id=eq.${jobId}`, {
      status: "failed",
      engine: videoEngineName(),
      error: String(e.message || e).slice(0, 500),
      updated_at: new Date().toISOString(),
    });
    throw e;
  }
}

// Stage-B verification of ONE candidate segment (Dec 4, 2026). The
// caller cuts a narrow clip around the candidate, uploads it under the
// owner's own prefix, and passes its path plus the clip's start offset
// on the full game's timeline. The skeptical verifier (engine.js) must
// see the ball enter the goal/hoop; on success the segment is rewritten
// with the verifier's tight timestamps, label and scorer, and its
// self-reported confidence is cleared (verified evidence replaces the
// percentage). On failure the segment is deleted — unconfirmed
// candidates never reach a reel.
export async function verifyJobSegment(userId, jobId, { segmentId, storagePath, clipStartS = 0 } = {}) {
  const found = await getJob(userId, jobId);
  if (!found) return null;
  const seg = (found.segments || []).find((s) => s.id === segmentId);
  if (!seg) return null;
  if (!storagePath || !storagePath.startsWith(`${userId}/`)) {
    const err = new Error("clip path must live under your own storage prefix");
    err.status = 400;
    throw err;
  }
  const videoUrl = await createSignedDownload(storagePath, 3600);
  const v = await verifyScoreFromVideo({ videoUrl });
  if (!v.verified) {
    await db.remove("segments", `id=eq.${segmentId}`);
    return { verified: false, evidence: v.evidence, segmentId };
  }
  const base = Number(clipStartS) || 0;
  const patch = {
    start_s: Math.round((base + Math.max(0, v.start_s)) * 10) / 10,
    end_s: Math.round((base + Math.max(v.start_s, v.end_s)) * 10) / 10,
    moment_type: "score",
    label: v.label || seg.label,
    player_label: v.player_label || seg.player_label,
    confidence: null,
  };
  const updated = await db.update("segments", `id=eq.${segmentId}`, patch);
  return { verified: true, evidence: v.evidence, segment: updated };
}

// Rebuild a job's player reels from its CURRENT segments and mark the
// job done. Used after chunked stage-A + per-candidate verification:
// the segments that remain are exactly the ones that may be served.
export async function finalizeJob(userId, jobId, { posterDataUrl } = {}) {
  const found = await getJob(userId, jobId);
  if (!found) return null;
  const { job } = found;
  const upload = await db.one("uploads", `select=*&id=eq.${job.upload_id}`);
  if (!upload) throw new Error("upload not found");
  const all = await db.list("segments", `select=*&job_id=eq.${jobId}&order=start_s.asc`);
  await finalizeReels(userId, job, upload, all);
  const done = await db.update("jobs", `id=eq.${jobId}`, {
    status: "done",
    engine: videoEngineName(),
    error: null,
    updated_at: new Date().toISOString(),
  });
  if (posterDataUrl) {
    await db.update("reels", `job_id=eq.${jobId}`, { poster_url: posterDataUrl, updated_at: new Date().toISOString() });
  }
  return { job: done, segments: all };
}

export async function listMyReels(userId) {
  const reels = await db.list("reels", `select=*&user_id=eq.${userId}&order=created_at.desc`);
  const enriched = await enrichReels(reels);
  if (!enriched.length) return enriched;
  const premium = await isPremium(userId);
  const jobIds = [...new Set(enriched.map((r) => r.job_id))].join(",");
  const segments = await db.list("segments", `select=job_id,player_label&job_id=in.(${jobIds})`);
  return enriched.map((r) => {
    const mine = segments.filter(
      (s) => s.job_id === r.job_id && (r.kind !== "player" || s.player_label === r.player_label)
    );
    return {
      ...r,
      kind: r.kind || "game",
      moment_count: mine.length,
      locked: r.kind === "player" && !premium,
    };
  });
}

async function enrichReels(reels) {
  if (!reels.length) return reels;
  const ids = reels.map((r) => r.upload_id).join(",");
  const uploads = await db.list("uploads", `select=id,title,team_name,player_name,jersey_number,duration_s&id=in.(${ids})`);
  const byId = Object.fromEntries(uploads.map((u) => [u.id, u]));
  return reels.map((r) => ({ ...r, upload: byId[r.upload_id] || null }));
}

export async function getMyReel(userId, reelId) {
  const reel = await db.one("reels", `select=*&id=eq.${reelId}`);
  if (!reel) return null;
  if (reel.user_id !== userId) {
    const err = new Error("not your reel");
    err.status = 403;
    throw err;
  }
  const allSegments = await db.list("segments", `select=*&job_id=eq.${reel.job_id}&order=start_s.asc`);
  let segments = allSegments;
  if (reel.kind === "player") {
    segments = allSegments.filter((s) => s.player_label === reel.player_label);
  }
  const upload = await db.one("uploads", `select=*&id=eq.${reel.upload_id}`);
  const premium = await isPremium(userId);
  // Sibling reels from the same game, so the reel page surfaces BOTH
  // reel types per the PRD: the game reel and one reel per player
  // (name/jersey + moment count; locked for free owners).
  const jobReels = await db.list("reels", `select=*&job_id=eq.${reel.job_id}&order=created_at.asc`);
  const gameReelRow = jobReels.find((r) => (r.kind || "game") !== "player") || null;
  const gameReel = gameReelRow
    ? { id: gameReelRow.id, title: gameReelRow.title, moment_count: allSegments.filter((s) => s.included).length }
    : null;
  const playerReels = jobReels
    .filter((r) => r.kind === "player")
    .map((pr) => ({
      id: pr.id,
      player_label: pr.player_label,
      title: pr.title,
      moment_count: allSegments.filter((s) => s.player_label === pr.player_label && s.included).length,
      locked: !premium,
    }));
  // Locked player reel (free owner): segment metadata (labels,
  // timestamps, counts) stays visible as the Premium teaser, but NO
  // signed playback URL is minted — playback is blocked server-side.
  const locked = reel.kind === "player" && !premium;
  if (locked) return { reel, segments, upload, playbackUrl: null, locked: true, playerReels, gameReel };
  // Playback serves the reel's RENDERED standalone file when one
  // exists (a compiled MP4 of just the moments), never timestamp
  // seeks over the full-game master. Segments then carry cumulative
  // play offsets inside the rendered file plus their own clip URLs.
  const url = await createSignedDownload(reel.rendered_path || upload.storage_path);
  const scoped = allSegments.filter((s) => s.included);
  const scopedForReel = reel.kind === "player" ? scoped.filter((s) => s.player_label === reel.player_label) : scoped;
  const enriched = await withPlaybackOffsets(scopedForReel, Boolean(reel.rendered_path));
  const byId = new Map(enriched.map((s) => [s.id, s]));
  const outSegments = segments.map((s) => byId.get(s.id) || s);
  return { reel, segments: outSegments, upload, playbackUrl: url, locked: false, playerReels, gameReel };
}

// Annotate segments for playback against a rendered reel file: each
// segment gets cumulative play_start_s/play_end_s inside the rendered
// compilation (its position there, not its game timestamp), and a
// signed clipUrl when the moment has its own rendered clip file.
async function withPlaybackOffsets(segments, rendered) {
  let acc = 0;
  const out = [];
  for (const s of segments) {
    const dur = Math.max(0, Number(s.end_s) - Number(s.start_s));
    const seg = { ...s };
    if (rendered) {
      seg.play_start_s = Math.round(acc * 10) / 10;
      seg.play_end_s = Math.round((acc + dur) * 10) / 10;
    }
    if (s.clip_path) seg.clipUrl = await createSignedDownload(s.clip_path);
    acc += dur;
    out.push(seg);
  }
  return out;
}

export function slugify(title, id) {
  const base = (title || "reel").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 40) || "reel";
  return `${base}-${id.slice(0, 6)}`;
}

// NOTE: there is deliberately no reel-editing surface (no title edits,
// no publish toggle, no segment curation). The PRD puts reel editing
// out of scope. Reels are never public: sharing by email (shareReel
// below) records the named recipients only — it creates no link.

// ---------- Sharing by email ----------
// Records a share (recipients + reel + timestamp). That is all it
// does: no public link is created, returned, or implied. Email
// DELIVERY is not wired for this app (no sending provider
// configured), so the API says so plainly — recipients recorded,
// nothing sent.
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

export async function shareReel(userId, reelId, { recipients }) {
  const reel = await db.one("reels", `select=*&id=eq.${reelId}`);
  if (!reel) return null;
  if (reel.user_id !== userId) {
    const err = new Error("not your reel");
    err.status = 403;
    throw err;
  }
  const emails = [...new Set((recipients || []).map((e) => String(e).trim().toLowerCase()).filter(Boolean))];
  if (!emails.length) {
    const err = new Error("add at least one recipient email");
    err.status = 400;
    throw err;
  }
  const bad = emails.filter((e) => !EMAIL_RE.test(e));
  if (bad.length) {
    const err = new Error(`invalid email address: ${bad[0]}`);
    err.status = 400;
    throw err;
  }
  const premium = await isPremium(userId);
  if (!premium) {
    if (reel.kind === "player") {
      throw upgradeError("Individual player reels are a Premium feature — upgrade to share them.");
    }
    if (emails.length > FREE_MAX_RECIPIENTS) {
      throw upgradeError(
        `Free plan shares a game reel with up to ${FREE_MAX_RECIPIENTS} people — you listed ${emails.length}. Upgrade to Premium to share with everyone.`
      );
    }
  }
  if (emails.length > MAX_RECIPIENTS) {
    const err = new Error(`too many recipients (max ${MAX_RECIPIENTS})`);
    err.status = 400;
    throw err;
  }
  // Sharing records the named recipients ONLY. Per the PRD, a share
  // is a coach naming the people a reel goes to — it creates no
  // public link, publishes nothing, and returns no URL. Email
  // DELIVERY is not wired yet (no sending provider configured), so
  // the API says so plainly: recipients are recorded, nothing was
  // sent, and nothing pretends otherwise.
  const share = await db.insert("shares", { user_id: userId, reel_id: reelId, recipients: emails });
  return {
    share,
    recipients: emails,
    emailDelivery: "not_configured",
  };
}

export async function listShares(userId, reelId) {
  const reel = await db.one("reels", `select=*&id=eq.${reelId}`);
  if (!reel) return null;
  if (reel.user_id !== userId) {
    const err = new Error("not your reel");
    err.status = 403;
    throw err;
  }
  return db.list("shares", `select=*&reel_id=eq.${reelId}&order=created_at.desc`);
}

// NOTE: there is deliberately no gallery/discovery surface. The
// product has no community concept: a reel is reachable only by its
// owner (and, once email delivery exists, by its named recipients).
// There are no public reel links. The ONE public exception is the
// landing-page sample below — a single designated game, not a listing.

// The landing-page sample: exactly one designated game — the newest
// upload titled "Sample Game…" that has published reels. Returns the
// game reel and the individual player reels cut from that one game,
// each in the same shape as getPublicReel. Nothing else is listed.
export async function getSampleGame() {
  const uploads = await db.list(
    "uploads",
    "select=*&title=ilike.Sample%20Game*&order=created_at.desc"
  );
  for (const up of uploads) {
    const reels = await db.list(
      "reels",
      `select=*&upload_id=eq.${up.id}&published=eq.true&order=created_at.asc`
    );
    // The sample story needs BOTH reel kinds published; an upload
    // with only a shared game reel is not the sample.
    if (!reels.some((r) => r.kind === "player")) continue;
    const game = reels.find((r) => (r.kind || "game") !== "player") || reels[0];
    const gameFull = await getPublicReel(game.slug);
    if (!gameFull) continue;
    const playerReels = [];
    for (const p of reels.filter((r) => r.kind === "player")) {
      const full = await getPublicReel(p.slug);
      if (full) playerReels.push(full);
    }
    return {
      upload: {
        id: up.id,
        title: up.title,
        team_name: up.team_name,
        duration_s: up.duration_s,
      },
      gameReel: gameFull,
      playerReels,
    };
  }
  return null;
}

export async function getPublicReel(slug) {
  const reel = await db.one("reels", `select=*&slug=eq.${encodeURIComponent(slug)}&published=eq.true`);
  if (!reel) return null;
  let segments = await db.list(
    "segments",
    `select=*&job_id=eq.${reel.job_id}&included=eq.true&order=start_s.asc`
  );
  if (reel.kind === "player") {
    segments = segments.filter((s) => s.player_label === reel.player_label);
  }
  const upload = await db.one("uploads", `select=id,title,team_name,player_name,jersey_number,duration_s,storage_path&id=eq.${reel.upload_id}`);
  // Serve the rendered standalone compilation when the reel has one;
  // the master is only the fallback for unrendered legacy reels.
  const url = await createSignedDownload(reel.rendered_path || upload.storage_path);
  return { reel, segments: await withPlaybackOffsets(segments, Boolean(reel.rendered_path)), upload, playbackUrl: url };
}
