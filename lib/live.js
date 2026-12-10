// SidelineReel livestreaming (Dec 9, 2026 — the livestream PRD).
//
// Flow: a signed-in coach creates a stream session here, publishes
// from the browser over WHIP (WebRTC) to the self-hosted MediaMTX
// media server, and anyone with the link watches HLS on the public
// /live/<id> page — no sign-in gate. When the stream ends, the
// media server's watcher uploads the recording into the game-videos
// bucket and calls the internal finalize endpoint, which registers
// it as a normal upload (a game) in the coach's library, ready for
// the standard highlight pipeline.
//
// Session state lives in a small JSON manifest object in the same
// storage bucket (livestream-meta/<id>.json), written/read with the
// service role — no new database table. The stream id is a
// 192-bit random token: like share links, the id IS the credential
// for the public watch page, and it is never enumerable.
//
// Configuration (backend env):
//   LIVE_PUBLIC_BASE — public HTTPS origin of the media server
//     (Caddy in front of MediaMTX), e.g. https://203.0.113.10.sslip.io
//     WHIP publish URL:  <base>/<id>/whip
//     HLS playback URL:  <base>/<id>_out/index.m3u8
//
// The media server transcodes every published stream to a twin
// path, <id>_out, re-encoded to H.264 + AAC (an ffmpeg relay on
// the media VM). Browsers publish WebRTC with whatever codec they
// have — VP8/Opus on machines without an H.264 encoder — and
// MediaMTX's HLS muxer and recorder silently DROP tracks they
// can't carry (a VP8 publish produced an audio-only stream and an
// audio-only recording on Dec 9, 2026). Viewers and the recorder
// therefore only ever touch the _out path, which is guaranteed
// H.264 + AAC regardless of what the publisher sent.

import { randomBytes } from "node:crypto";
import { db, uploadObject, downloadObject, createSignedUpload, listStorageObjects } from "./db.js";
import * as email from "./email.js";

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
export const MAX_LIVE_RECIPIENTS = 50;

export function liveConfigured() {
  return Boolean(process.env.LIVE_PUBLIC_BASE);
}

function liveBase() {
  return (process.env.LIVE_PUBLIC_BASE || "").replace(/\/+$/, "");
}

export function whipUrl(id) {
  return `${liveBase()}/${id}/whip`;
}
export function hlsUrl(id) {
  return `${liveBase()}/${id}_out/index.m3u8`;
}
export function watchUrl(id) {
  return `${email.appBaseUrl()}/live/${id}`;
}

const metaPath = (id) => `livestream-meta/${id}.json`;

export async function readManifest(id) {
  if (!/^[A-Za-z0-9_-]{16,64}$/.test(String(id || ""))) return null;
  try {
    const buf = await downloadObject(metaPath(id));
    return JSON.parse(buf.toString("utf8"));
  } catch {
    return null;
  }
}

async function writeManifest(m) {
  await uploadObject(metaPath(m.id), Buffer.from(JSON.stringify(m)), "application/json");
  return m;
}

export async function createStream(userId, { title, teamName } = {}) {
  if (!liveConfigured()) {
    const err = new Error("livestreaming is not configured on this server");
    err.status = 503;
    throw err;
  }
  const id = randomBytes(24).toString("base64url");
  const m = await writeManifest({
    id,
    userId,
    title: (title || "").trim() || "Livestream",
    teamName: (teamName || "").trim() || null,
    status: "live",
    createdAt: new Date().toISOString(),
    endedAt: null,
    uploadId: null,
    storagePath: null,
    notified: [],
  });
  return {
    id: m.id,
    title: m.title,
    teamName: m.teamName,
    status: m.status,
    whipUrl: whipUrl(id),
    hlsUrl: hlsUrl(id),
    watchUrl: watchUrl(id),
  };
}

async function ownManifest(userId, id) {
  const m = await readManifest(id);
  if (!m) return null;
  if (m.userId !== userId) {
    const err = new Error("not your stream");
    err.status = 403;
    throw err;
  }
  return m;
}

// Email the watch link to the named recipients (the team roster or
// individuals — the coach supplies the addresses). Delivery uses the
// same Resend path and honest per-recipient reporting as reel shares.
export async function notifyStream(userId, id, { recipients } = {}) {
  const m = await ownManifest(userId, id);
  if (!m) return null;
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
  if (emails.length > MAX_LIVE_RECIPIENTS) {
    const err = new Error(`too many recipients (max ${MAX_LIVE_RECIPIENTS})`);
    err.status = 400;
    throw err;
  }
  const { emailDelivery, results } = await email.deliverLiveInvite({
    recipients: emails,
    itemTitle: m.teamName ? `${m.title} — ${m.teamName}` : m.title,
    url: watchUrl(id),
  });
  m.notified = [...new Set([...(m.notified || []), ...emails])];
  await writeManifest(m);
  return { id, recipients: emails, emailDelivery, delivery: results };
}

// The coach ends the stream: the public link stops serving live
// video (the watch page flips to its ended state) and the recording
// finalizes asynchronously via the media-server watcher.
export async function endStream(userId, id) {
  const m = await ownManifest(userId, id);
  if (!m) return null;
  if (m.status !== "ended") {
    m.status = "ended";
    m.endedAt = new Date().toISOString();
    await writeManifest(m);
  }
  return { id, status: m.status, endedAt: m.endedAt, uploadId: m.uploadId || null };
}

// Public watch-page state. Exposes no owner identity — only what a
// viewer needs: whether the stream is live (and where to watch) or
// ended (and that the recording lives behind sign-in).
export async function publicLive(id) {
  const m = await readManifest(id);
  if (!m) return null;
  const live = m.status === "live";
  return {
    id: m.id,
    status: m.status,
    title: m.title,
    teamName: m.teamName,
    hlsUrl: live ? hlsUrl(id) : null,
    recordingReady: Boolean(m.uploadId),
  };
}

// Streams that have ENDED but whose recording has not been
// registered yet (no uploadId on the manifest): the watcher is
// still uploading the recording, or its upload died. The library
// surfaces these as "uploading" placeholder entries (see
// product.listMyReels) so a finished stream is visible in My Reels
// from the moment it ends, not only once finalize lands. Only
// recent endings are returned — a stream whose upload never
// arrived must not linger in the library forever.
export const PENDING_UPLOAD_MAX_AGE_MS = 24 * 60 * 60 * 1000; // 24 h

export async function listEndedUnfinalizedStreams(userId, { maxAgeMs = PENDING_UPLOAD_MAX_AGE_MS } = {}) {
  const names = await listStorageObjects("livestream-meta", { limit: 1000, offset: 0 });
  const cutoff = Date.now() - maxAgeMs;
  const out = [];
  for (const name of names) {
    if (!name.endsWith(".json")) continue;
    const m = await readManifest(name.slice(0, -".json".length));
    if (!m) continue;
    if (m.userId !== userId) continue;
    if (m.status !== "ended" || m.uploadId) continue;
    const endedMs = m.endedAt ? new Date(m.endedAt).getTime() : NaN;
    if (!Number.isFinite(endedMs) || endedMs < cutoff) continue;
    out.push(m);
  }
  out.sort((a, b) => String(b.endedAt).localeCompare(String(a.endedAt)));
  return out;
}

// ---- internal (SERVICE_TOKEN): media-server watcher ----

// The watcher asks where to PUT the finished recording: a signed
// upload URL under the stream owner's own storage prefix, exactly
// like a browser upload.
export async function signStreamRecording(id) {
  const m = await readManifest(id);
  if (!m) return null;
  const path = `${m.userId}/livestream-${id}.mp4`;
  const signed = await createSignedUpload(path);
  return { ...signed, userId: m.userId };
}

// The watcher confirms the recording is in storage: register it as
// a normal upload (game) in the owner's library and mark the
// manifest ended with the upload linked. Idempotent — a repeat call
// returns the existing registration. Tier upload limits do not
// apply: a livestream is a game the coach already played, not a
// fresh upload slot.
//
// Saving is automatic; highlight processing is NOT (Bruce's product
// direction, Dec 9, 2026). No job is created here: the coach starts
// processing from the game's page with Generate highlights, which
// calls the same POST /jobs the upload flow uses. Until then the
// game has no reel row — product.listMyReels / getMyReel surface
// the upload itself as a jobless library entry, so the saved stream
// is visible and watchable from the moment it lands.
export async function finalizeStreamRecording(id, { storagePath, durationS, sizeBytes } = {}) {
  const m = await readManifest(id);
  if (!m) return null;
  if (m.uploadId) {
    const existing = await db.one("uploads", `select=*&id=eq.${m.uploadId}`);
    return { manifest: m, upload: existing, job: null, alreadyRegistered: true };
  }
  const expected = `${m.userId}/livestream-${id}.mp4`;
  if (storagePath !== expected) {
    const err = new Error(`unexpected storage path for this stream: ${storagePath}`);
    err.status = 400;
    throw err;
  }
  const upload = await db.insert("uploads", {
    user_id: m.userId,
    title: m.title,
    team_name: m.teamName,
    player_name: null,
    jersey_number: null,
    storage_path: storagePath,
    duration_s: durationS ?? null,
    size_bytes: sizeBytes ?? null,
  });
  m.status = "ended";
  m.endedAt = m.endedAt || new Date().toISOString();
  m.uploadId = upload.id;
  m.storagePath = storagePath;
  await writeManifest(m);
  return { manifest: m, upload, job: null, alreadyRegistered: false };
}
