// Data module — ALL persistence lives behind this interface.
// REST handlers and MCP tools go through lib/service.js, which goes
// through here. Two transports, one service layer, one store.
//
// Backend selection is CONFIG, not code:
//  - Production (this deployment): SUPABASE_URL + SUPABASE_SERVICE_ROLE_KEY
//    set -> clips live in Supabase Postgres, schema `sideline`, table
//    `clips`, accessed via PostgREST with the service-role key. The key
//    exists ONLY in this backend's env (Vercel project env vars) — never
//    in the frontend, never in a browser.
//  - Fallback (local dev without env): in-memory store seeded from
//    lib/seed.js; resets on cold start. Same interface.

import { SEED } from "./seed.js";

const BASE = process.env.SUPABASE_URL;
const KEY = process.env.SUPABASE_SERVICE_ROLE_KEY;
const useSupabase = Boolean(BASE && KEY);

// ---- in-memory fallback ----
const mem = SEED.clips.map((c) => ({ ...c }));

async function rest(path, opts = {}) {
  const res = await fetch(`${BASE}/rest/v1/clips?${path}`, {
    headers: {
      apikey: KEY,
      Authorization: `Bearer ${KEY}`,
      "Accept-Profile": "sideline",
      "Content-Profile": "sideline",
      "Content-Type": "application/json",
      Prefer: "return=representation",
    },
    cache: "no-store",
    signal: AbortSignal.timeout(15000),
    ...opts,
  });
  if (!res.ok) throw new Error(`Supabase ${res.status}: ${(await res.text()).slice(0, 200)}`);
  return res.status === 204 ? null : res.json();
}

const rowToClip = (r) => ({
  id: r.id, kidId: r.kid_id, gameId: r.game_id,
  title: r.title, time: r.clip_time, status: r.status,
});

export function backendName() {
  return useSupabase ? "supabase" : "memory";
}

export function getMeta() {
  return { team: SEED.team, games: SEED.games, kids: SEED.kids, backend: backendName() };
}

export async function listClips() {
  if (!useSupabase) return mem.map((c) => ({ ...c }));
  const rows = await rest("select=id,game_id,kid_id,title,clip_time,status&order=id.asc");
  return rows.map(rowToClip);
}

export async function findClip(id) {
  if (!useSupabase) {
    const clip = mem.find((c) => c.id === id);
    return clip ? { ...clip } : null;
  }
  const rows = await rest(`select=id,game_id,kid_id,title,clip_time,status&id=eq.${encodeURIComponent(id)}`);
  return rows && rows[0] ? rowToClip(rows[0]) : null;
}

export async function setClipStatus(id, status) {
  if (!["approved", "pending", "removed"].includes(status)) throw new Error("invalid status");
  if (!useSupabase) {
    const clip = mem.find((c) => c.id === id);
    if (!clip) return null;
    clip.status = status;
    return { ...clip };
  }
  const rows = await rest(`id=eq.${encodeURIComponent(id)}`, {
    method: "PATCH",
    body: JSON.stringify({ status, updated_at: new Date().toISOString() }),
  });
  return rows && rows[0] ? rowToClip(rows[0]) : null;
}
