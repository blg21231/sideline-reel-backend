// Share-email delivery via Resend (https://resend.com).
//
// Sharing in SidelineReel means: the coach names recipients, and each
// recipient gets an email carrying a PRIVATE link (/s/<token>) that
// plays exactly the shared item. The token is per-share and
// unguessable; there is no public or enumerable reel URL anywhere in
// the product. Deleting the share row deletes the token with it, so
// revocation is just deletion (see product.deleteShare).
//
// Configuration (backend env only):
//   RESEND_API_KEY — required for delivery; without it shares are
//                    still recorded and delivery reports
//                    "not_configured" honestly.
//   RESEND_FROM    — sender, e.g. "SidelineReel <share@example.com>".
//                    Defaults to Resend's test sender
//                    (onboarding@resend.dev), which Resend restricts
//                    to the account owner's own email address until a
//                    custom domain is verified.
//   APP_URL        — public origin of the frontend, for building the
//                    /s/<token> link. Defaults to the production
//                    frontend origin.
//   RESEND_API_BASE — test hook; defaults to https://api.resend.com.
//
// Every function here is total: delivery failures are returned as
// data, never thrown, so a mail outage can never fail share creation.

const API_BASE = () => (process.env.RESEND_API_BASE || "https://api.resend.com").replace(/\/+$/, "");

export function emailConfigured() {
  return Boolean(process.env.RESEND_API_KEY);
}

export function shareSender() {
  return process.env.RESEND_FROM || "SidelineReel <onboarding@resend.dev>";
}

export function appBaseUrl() {
  return (process.env.APP_URL || "https://sideline-reel-one.vercel.app").replace(/\/+$/, "");
}

export function shareUrl(token) {
  return `${appBaseUrl()}/s/${token}`;
}

const esc = (s) =>
  String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

function emailBodies({ itemTitle, sharerLabel, url }) {
  const subject = `${sharerLabel} shared a highlight with you: ${itemTitle}`;
  const text = [
    `${sharerLabel} shared a SidelineReel highlight with you:`,
    ``,
    `${itemTitle}`,
    ``,
    `Watch it here: ${url}`,
    ``,
    `This is a private link, emailed only to the people named on this`,
    `share. Please don't post it publicly.`,
    ``,
    `— SidelineReel`,
  ].join("\n");
  const html = [
    `<p>${esc(sharerLabel)} shared a SidelineReel highlight with you:</p>`,
    `<p><strong>${esc(itemTitle)}</strong></p>`,
    `<p><a href="${esc(url)}">Watch the highlight</a></p>`,
    `<p style="color:#666;font-size:13px">This is a private link, emailed only to the people named on this share. Please don't post it publicly.</p>`,
    `<p style="color:#666;font-size:13px">— SidelineReel</p>`,
  ].join("\n");
  return { subject, text, html };
}

// One email to one recipient. Returns a result record either way.
export async function sendShareEmail({ to, itemTitle, sharerLabel, url }) {
  const { subject, text, html } = emailBodies({ itemTitle, sharerLabel, url });
  try {
    const res = await fetch(`${API_BASE()}/emails`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${process.env.RESEND_API_KEY}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ from: shareSender(), to: [to], subject, text, html }),
      signal: AbortSignal.timeout(15000),
    });
    const json = await res.json().catch(() => ({}));
    if (!res.ok) {
      return {
        email: to,
        status: "failed",
        error: json.message || `Resend answered ${res.status}`,
      };
    }
    return { email: to, status: "sent", id: json.id || null };
  } catch (e) {
    return { email: to, status: "failed", error: String(e && e.message ? e.message : e) };
  }
}

// ---- Livestream invites ----
// Same delivery contract as shares: total functions, per-recipient
// results, an honest aggregate ("sent" / "partial" / "failed" /
// "not_configured"). The link is the public /live/<id> watch page.
function liveBodies({ itemTitle, url }) {
  const subject = `Live now: ${itemTitle} — watch on SidelineReel`;
  const text = [
    `A game is streaming live on SidelineReel:`,
    ``,
    `${itemTitle}`,
    ``,
    `Watch it live here: ${url}`,
    ``,
    `No account needed — the link opens the live stream. When the`,
    `game ends, the same page will point you to the recording.`,
    ``,
    `— SidelineReel`,
  ].join("\n");
  const html = [
    `<p>A game is streaming live on SidelineReel:</p>`,
    `<p><strong>${esc(itemTitle)}</strong></p>`,
    `<p><a href="${esc(url)}">Watch it live</a></p>`,
    `<p style="color:#666;font-size:13px">No account needed — the link opens the live stream. When the game ends, the same page will point you to the recording.</p>`,
    `<p style="color:#666;font-size:13px">— SidelineReel</p>`,
  ].join("\n");
  return { subject, text, html };
}

export async function sendLiveEmail({ to, itemTitle, url }) {
  const { subject, text, html } = liveBodies({ itemTitle, url });
  try {
    const res = await fetch(`${API_BASE()}/emails`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${process.env.RESEND_API_KEY}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ from: shareSender(), to: [to], subject, text, html }),
      signal: AbortSignal.timeout(15000),
    });
    const json = await res.json().catch(() => ({}));
    if (!res.ok) {
      return { email: to, status: "failed", error: json.message || `Resend answered ${res.status}` };
    }
    return { email: to, status: "sent", id: json.id || null };
  } catch (e) {
    return { email: to, status: "failed", error: String(e && e.message ? e.message : e) };
  }
}

export async function deliverLiveInvite({ recipients, itemTitle, url }) {
  if (!emailConfigured()) {
    return {
      emailDelivery: "not_configured",
      results: recipients.map((email) => ({ email, status: "not_configured" })),
    };
  }
  const results = [];
  for (const to of recipients) {
    results.push(await sendLiveEmail({ to, itemTitle, url }));
  }
  const sent = results.filter((r) => r.status === "sent").length;
  const emailDelivery = sent === results.length ? "sent" : sent > 0 ? "partial" : "failed";
  return { emailDelivery, results };
}

// Deliver a share to all its recipients and summarize honestly:
// "sent" (every recipient), "partial", "failed" (none), or
// "not_configured" (no API key — nothing was attempted).
export async function deliverShare({ recipients, itemTitle, sharerLabel, url }) {
  if (!emailConfigured()) {
    return {
      emailDelivery: "not_configured",
      results: recipients.map((email) => ({ email, status: "not_configured" })),
    };
  }
  const results = [];
  for (const to of recipients) {
    results.push(await sendShareEmail({ to, itemTitle, sharerLabel, url }));
  }
  const sent = results.filter((r) => r.status === "sent").length;
  const emailDelivery = sent === results.length ? "sent" : sent > 0 ? "partial" : "failed";
  return { emailDelivery, results };
}
