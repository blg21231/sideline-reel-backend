// Moment-detection engine — ONE interface, two implementations.
//
//  - OpenRouter (production path): frames + the user's criteria go to a
//    vision model via OpenRouter; the key lives only in this backend's
//    env (OPENROUTER_API_KEY). Model is configurable (OPENROUTER_MODEL).
//  - Fallback (verification only): a DETERMINISTIC detector used when no
//    OpenRouter key is configured. It is clearly labeled everywhere it
//    surfaces (job.engine = "fallback", UI badge) — it does NOT pretend
//    to be AI. It exists so the pipeline can be verified end-to-end
//    before the key is provisioned.

const OR_KEY = process.env.OPENROUTER_API_KEY;
// Frame path is a FALLBACK only (used when native video fails). Its model
// must be a proven vision model: google/gemini-3.5-flash (verified Dec 2,
// Addendum 2). DeepSeek v4.1 Flash returned ZERO segments on identical
// frames (Addendum 3) and must never be a default again.
const OR_MODEL = process.env.OPENROUTER_MODEL || "google/gemini-3.5-flash";

export function engineName() {
  return OR_KEY ? "openrouter" : "fallback";
}
export function frameModelName() {
  return OR_MODEL;
}

function clampSegment(t, duration) {
  const start = Math.max(0, t - 2);
  const end = duration ? Math.min(duration, t + 4) : t + 4;
  return { start_s: Math.round(start * 10) / 10, end_s: Math.round(end * 10) / 10 };
}

function fmt(t) {
  const m = Math.floor(t / 60);
  const s = Math.floor(t % 60);
  return `${m}:${String(s).padStart(2, "0")}`;
}

// ---- deterministic fallback detector ----
function hashCode(str) {
  let h = 0;
  for (let i = 0; i < str.length; i++) h = (Math.imul(31, h) + str.charCodeAt(i)) | 0;
  return Math.abs(h);
}

function fallbackDetect({ frames, presets, prompt, duration }) {
  const types = presets && presets.length ? presets : ["highlight"];
  const seed = hashCode(prompt || types.join(","));
  let out = [];
  frames.forEach((f, i) => {
    const h = hashCode(`${seed}:${i}:${Math.round(f.t * 10)}`);
    if (h % 10 < 6) {
      const type = types[h % types.length];
      out.push({
        ...clampSegment(f.t, duration),
        moment_type: type,
        label: `${type[0].toUpperCase() + type.slice(1)} — moment at ${fmt(f.t)}`,
        confidence: Math.round((0.55 + (h % 39) / 100) * 100) / 100,
      });
    }
  });
  if (out.length < 2 && frames.length >= 2) {
    // Guarantee a watchable reel even when the hash is unkind.
    for (const i of [Math.floor(frames.length / 3), Math.floor((2 * frames.length) / 3)]) {
      const f = frames[i];
      out.push({
        ...clampSegment(f.t, duration),
        moment_type: types[0],
        label: `${types[0][0].toUpperCase() + types[0].slice(1)} — moment at ${fmt(f.t)}`,
        confidence: 0.6,
      });
    }
    out.sort((a, b) => a.start_s - b.start_s);
  }
  return out;
}

// ---- OpenRouter vision detector ----
async function openrouterDetect({ frames, presets, prompt, duration }) {
  const criteria = [
    presets && presets.length ? `Moment types wanted: ${presets.join(", ")}.` : "Moment types wanted: any highlight-worthy moment.",
    prompt ? `The user describes what they want as: "${prompt}".` : "",
    "You are given sampled frames from a youth-sports game video, each labeled with its timestamp in seconds.",
    "Return ONLY a JSON array. One element per frame that matches the criteria: {\"frame\": <index>, \"moment_type\": \"<one of the wanted types or 'highlight'>\", \"label\": \"<short label>\", \"confidence\": <0..1>}.",
    "If no frame matches, return []. Do not include any other text.",
  ].join("\n");

  const content = [{ type: "text", text: criteria }];
  frames.forEach((f, i) => {
    content.push({ type: "text", text: `Frame ${i} at t=${f.t}s:` });
    content.push({ type: "image_url", image_url: { url: f.dataUrl } });
  });

  const res = await fetch("https://openrouter.ai/api/v1/chat/completions", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${OR_KEY}`,
      "Content-Type": "application/json",
      "X-Title": "SidelineReel",
    },
    body: JSON.stringify({
      model: OR_MODEL,
      messages: [{ role: "user", content }],
      temperature: 0.2,
    }),
    signal: AbortSignal.timeout(55000),
  });
  if (!res.ok) throw new Error(`OpenRouter ${res.status}: ${(await res.text()).slice(0, 300)}`);
  const data = await res.json();
  const text = data.choices?.[0]?.message?.content || "[]";
  const jsonStr = text.slice(text.indexOf("["), text.lastIndexOf("]") + 1);
  const picks = JSON.parse(jsonStr);
  return picks
    .filter((p) => frames[p.frame])
    .map((p) => ({
      ...clampSegment(frames[p.frame].t, duration),
      moment_type: p.moment_type || "highlight",
      label: p.label || `Highlight at ${fmt(frames[p.frame].t)}`,
      confidence: typeof p.confidence === "number" ? p.confidence : 0.7,
    }))
    .sort((a, b) => a.start_s - b.start_s);
}

export async function detectMoments(input) {
  if (OR_KEY) return openrouterDetect(input);
  return fallbackDetect(input);
}

// ---- OpenRouter NATIVE VIDEO detector ----
// Sends the video itself (via a signed URL) instead of sampled frames.
// Model is configurable (OPENROUTER_VIDEO_MODEL), defaulting to a cheap
// video-capable model. Returns { segments, usage, model } so callers can
// record cost signals — the frame path's job record doesn't expose usage.
// PRIMARY pipeline (Addendum 4 benchmark): google/gemini-3.1-flash-lite
// genuinely ingests native video (video_tokens 1452, real segments,
// ~$0.0005/clip, fastest). qwen/qwen3.7-flash's provider never tokenized
// the video (video_tokens 0) — do not default to it.
const OR_VIDEO_MODEL = process.env.OPENROUTER_VIDEO_MODEL || "google/gemini-3.1-flash-lite";

export function videoEngineName() {
  return OR_KEY ? "openrouter-video" : "fallback";
}
export function videoModelName() {
  return OR_VIDEO_MODEL;
}

// ---- Scoring-only criteria (Dec 4, 2026) ----
// The product's MVP promise is the game's SCORING plays — soccer goals,
// basketball made baskets, the equivalent in any sport. The previous
// criteria ("any highlight-worthy moment", plus a seed prompt asking
// for "the best scoring chances") made the model narrate attacking
// possessions as highlights: 83 confident non-goals on the first sample
// game. Detection is now strict by construction, and every candidate it
// emits still has to survive verifyScoreFromVideo (below) plus a human
// frame check before it is featured.
const SCORING_RULES = [
  "You are given a youth-sports game video. Find ONLY completed scoring plays — the moments where points are actually scored. Nothing else counts.",
  "A score is: SOCCER — the ball fully crosses the goal line into the net. BASKETBALL — the ball passes down through the hoop (a made field goal or a made free throw). For any other sport, the equivalent completed scoring play.",
  "NOT scores — never report these, however exciting they look: kickoffs, tip-offs and other restarts; attacks, drives or possessions that do not end in a score; shots that miss; shots saved by a goalkeeper or blocked; fouls; missed free throws; warm-ups; celebrations where you did not clearly see the score itself first.",
  "Be strict and skeptical: report a moment ONLY when you can clearly see the ball enter the goal or pass through the hoop. If you are unsure, leave it out — an empty list is a good answer, a wrong moment is a failure.",
  "Bracket each score tightly: start_s a few seconds before the shot is taken, end_s a few seconds after the ball goes in, including the immediate reaction.",
].join("\n");

export async function detectMomentsFromVideo({ videoUrl, presets, prompt, duration }) {
  if (!OR_KEY) throw new Error("OPENROUTER_API_KEY not configured");
  const criteria = [
    SCORING_RULES,
    presets && presets.length ? `Scoring plays wanted: ${presets.join(", ")}.` : "",
    prompt ? `Context from the user: "${prompt}". The scoring-only rules above still apply in full.` : "",
    duration ? `This video is ${duration} seconds long; all timestamps are seconds into it.` : "",
    "Return ONLY a JSON array. One element per score: {\"start_s\": <seconds>, \"end_s\": <seconds>, \"moment_type\": \"score\", \"label\": \"<short label naming the score, e.g. 'Made basket' or 'Goal'>\", \"confidence\": <0..1>, \"player\": \"<the scorer, identified by jersey color and number when visible, e.g. 'Blue #7'; otherwise a short distinctive description like 'player in red shirt'>\"}.",
    "Always include your best identification of the scorer in \"player\". If there are no scores, return []. Do not include any other text.",
  ].join("\n");

  const content = [
    { type: "text", text: criteria },
    { type: "video_url", video_url: { url: videoUrl } },
  ];

  const res = await fetch("https://openrouter.ai/api/v1/chat/completions", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${OR_KEY}`,
      "Content-Type": "application/json",
      "X-Title": "SidelineReel",
    },
    body: JSON.stringify({
      model: OR_VIDEO_MODEL,
      messages: [{ role: "user", content }],
      temperature: 0.1,
    }),
    signal: AbortSignal.timeout(55000),
  });
  if (!res.ok) throw new Error(`OpenRouter ${res.status}: ${(await res.text()).slice(0, 300)}`);
  const data = await res.json();
  const text = data.choices?.[0]?.message?.content || "[]";
  const jsonStr = text.slice(text.indexOf("["), text.lastIndexOf("]") + 1);
  const picks = JSON.parse(jsonStr);
  const segments = picks
    .filter((p) => typeof p.start_s === "number" && typeof p.end_s === "number" && p.end_s > p.start_s)
    .map((p) => ({
      start_s: Math.round(Math.max(0, p.start_s) * 10) / 10,
      end_s: Math.round((duration ? Math.min(duration, p.end_s) : p.end_s) * 10) / 10,
      moment_type: "score",
      label: p.label || "Score",
      confidence: typeof p.confidence === "number" ? p.confidence : 0.7,
      player_label: typeof p.player === "string" && p.player.trim() ? p.player.trim().slice(0, 60) : null,
    }))
    .sort((a, b) => a.start_s - b.start_s);
  return { segments, usage: data.usage || null, model: data.model || OR_VIDEO_MODEL };
}

// ---- Stage B: skeptical verification of ONE candidate score ----
// The caller hands over a NARROW clip cut around a stage-A candidate
// (clip-local timestamps start at 0). This pass is deliberately framed
// as fact-checking, not detection: it must produce direct visual
// evidence (ball through hoop / into net) or reject. Only verified
// candidates may be served as scores.
// ---- Single-pass judging model (Dec 4, 2026 governing spec) ----
// The in-app pipeline has ONE AI pass: each spliced window is judged
// once, in parallel batches, by the STRONGER model (OR_JUDGE_MODEL,
// default google/gemini-3.5-flash). The standard is precision-first
// "clearly a make": positive evidence required, borderline is out.
// There is no second verification stage in the pipeline.
const OR_JUDGE_MODEL = process.env.OPENROUTER_JUDGE_MODEL || "google/gemini-3.5-flash";

export function judgeModelName() {
  return OR_JUDGE_MODEL;
}

const JUDGE_RULES = [
  "You are the highlights judge for a youth-sports product. You are given one short clip from a game (a two-panel zoom: the LEFT and RIGHT halves of the court side by side, enlarged, so the ball at the hoop is as visible as the footage allows). Report ONLY completed scoring plays that are CLEARLY visible in this clip. Nothing else.",
  "A score counts ONLY with positive evidence you can see in this clip: the ball visibly passing down through the hoop (basketball: made field goal or made free throw) or fully into the net (soccer), OR a scoreboard visible in the clip whose score increments because of this play.",
  "NOT scores — never report these: shots that miss or are blocked/saved; attempts where you cannot actually see the ball go in; drives, attacks or possessions without a visible score; kickoffs/tip-offs/restarts; dead balls; warm-ups; celebrations where the score itself is not visible first.",
  "Be strict: if you are not certain the ball went in, leave it out. Borderline is OUT. An empty list is a good answer; a wrong moment is a failure. A shorter true list beats a longer padded one.",
  "Bracket each score tightly: start_s a few seconds before the shot, end_s a few seconds after the ball goes in, in clip-local seconds.",
].join("\n");

export async function judgeScoresFromVideo({ videoUrl, prompt, duration }) {
  if (!OR_KEY) throw new Error("OPENROUTER_API_KEY not configured");
  const criteria = [
    JUDGE_RULES,
    prompt ? `Context from the user: "${prompt}". The strict rules above still apply in full.` : "",
    duration ? `This clip is ${duration} seconds long; all timestamps are clip-local seconds.` : "",
    "Return ONLY a JSON array. One element per score: {\"start_s\": <seconds>, \"end_s\": <seconds>, \"label\": \"<short label naming the score, e.g. 'Made basket' or 'Goal'>\", \"player\": \"<the scorer, by jersey color and number when visible, e.g. 'Blue #7'; otherwise a short distinctive description; otherwise null>\"}.",
    "If there are no clear scores, return []. Do not include any other text.",
  ].join("\n");
  const content = [
    { type: "text", text: criteria },
    { type: "video_url", video_url: { url: videoUrl } },
  ];
  const res = await fetch("https://openrouter.ai/api/v1/chat/completions", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${OR_KEY}`,
      "Content-Type": "application/json",
      "X-Title": "SidelineReel",
    },
    body: JSON.stringify({
      model: OR_JUDGE_MODEL,
      messages: [{ role: "user", content }],
      temperature: 0,
    }),
    signal: AbortSignal.timeout(55000),
  });
  if (!res.ok) throw new Error(`OpenRouter ${res.status}: ${(await res.text()).slice(0, 300)}`);
  const data = await res.json();
  const text = data.choices?.[0]?.message?.content || "[]";
  const jsonStr = text.slice(text.indexOf("["), text.lastIndexOf("]") + 1);
  const picks = JSON.parse(jsonStr);
  const segments = picks
    .filter((p) => typeof p.start_s === "number" && typeof p.end_s === "number" && p.end_s > p.start_s)
    .map((p) => ({
      start_s: Math.round(Math.max(0, p.start_s) * 10) / 10,
      end_s: Math.round((duration ? Math.min(duration, p.end_s) : p.end_s) * 10) / 10,
      moment_type: "score",
      label: typeof p.label === "string" && p.label.trim() ? p.label.trim().slice(0, 80) : "Score",
      confidence: null,
      player_label: typeof p.player === "string" && p.player.trim() ? p.player.trim().slice(0, 60) : null,
    }))
    .sort((a, b) => a.start_s - b.start_s);
  return { segments, usage: data.usage || null, model: data.model || OR_JUDGE_MODEL };
}

export async function verifyScoreFromVideo({ videoUrl }) {
  if (!OR_KEY) throw new Error("OPENROUTER_API_KEY not configured");
  const criteria = [
    "You are a skeptical fact-checker for a youth-sports highlights product. A detection pass claims there is a completed scoring play somewhere in this short clip. Your job is to try to DISPROVE it.",
    "Decide: can you CLEARLY SEE the ball enter the goal (soccer: fully across the goal line into the net) or pass down through the hoop (basketball: a made field goal or a made free throw)?",
    "Answer verified=true ONLY with that direct visual evidence. Answer verified=false if the shot misses, is saved or blocked, the ball never enters, the play is a kickoff/tip-off/restart, the celebration has no visible score before it, or the footage is too unclear to be certain. Borderline always rejects.",
    "Return ONLY a JSON object: {\"verified\": <true|false>, \"evidence\": \"<one sentence: exactly what you saw>\", \"start_s\": <clip-local seconds, a few seconds before the shot>, \"end_s\": <clip-local seconds, a few seconds after the score>, \"label\": \"<short label naming the score, e.g. 'Made basket' or 'Goal'>\", \"player\": \"<the scorer, by jersey color and number when visible; otherwise a short distinctive description; otherwise null>\"}.",
    "If verified=false, start_s and end_s may be 0. Do not include any other text.",
  ].join("\n");

  const content = [
    { type: "text", text: criteria },
    { type: "video_url", video_url: { url: videoUrl } },
  ];

  const res = await fetch("https://openrouter.ai/api/v1/chat/completions", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${OR_KEY}`,
      "Content-Type": "application/json",
      "X-Title": "SidelineReel",
    },
    body: JSON.stringify({
      model: OR_JUDGE_MODEL,
      messages: [{ role: "user", content }],
      temperature: 0,
    }),
    signal: AbortSignal.timeout(55000),
  });
  if (!res.ok) throw new Error(`OpenRouter ${res.status}: ${(await res.text()).slice(0, 300)}`);
  const data = await res.json();
  const text = data.choices?.[0]?.message?.content || "{}";
  const jsonStr = text.slice(text.indexOf("{"), text.lastIndexOf("}") + 1);
  const obj = JSON.parse(jsonStr);
  return {
    verified: obj.verified === true,
    evidence: typeof obj.evidence === "string" ? obj.evidence.slice(0, 300) : "",
    start_s: typeof obj.start_s === "number" ? obj.start_s : 0,
    end_s: typeof obj.end_s === "number" ? obj.end_s : 0,
    label: typeof obj.label === "string" && obj.label.trim() ? obj.label.trim().slice(0, 80) : null,
    player_label: typeof obj.player === "string" && obj.player.trim() ? obj.player.trim().slice(0, 60) : null,
    usage: data.usage || null,
    model: data.model || OR_JUDGE_MODEL,
  };
}
