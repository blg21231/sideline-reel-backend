// Service layer — the single set of operations for the SidelineReel domain.
// The REST API (lib/app.js) and the MCP tools (lib/mcp.js) both call these
// exact functions, so a state change made over MCP is visible over REST
// and vice versa.

import { getMeta, listClips, findClip, setClipStatus } from "./store.js";

export async function getState() {
  return { ...getMeta(), clips: await listClips() };
}

export async function listClipsFiltered({ status, kidId } = {}) {
  const clips = await listClips();
  return clips.filter(
    (c) => (!status || c.status === status) && (!kidId || c.kidId === kidId)
  );
}

export async function getClip(id) {
  return findClip(id);
}

export async function approveClip(id) {
  return setClipStatus(id, "approved");
}

export async function removeClip(id) {
  return setClipStatus(id, "removed");
}
