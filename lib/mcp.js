// MCP server — the same service-layer operations as the REST API, exposed
// as MCP tools via the official @modelcontextprotocol/sdk.
// Transport: Streamable HTTP, stateless (a fresh server+transport per
// request, JSON responses) — the serverless-compatible mode. Mounted by
// lib/app.js on /mcp in the SAME process as the REST API. Auth is enforced
// by lib/app.js before the request reaches this module (SERVICE_TOKEN).

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { z } from "zod";
import { getState, listClipsFiltered, approveClip, removeClip } from "./service.js";

function jsonResult(value) {
  return { content: [{ type: "text", text: JSON.stringify(value, null, 2) }] };
}

function errorResult(message) {
  return { content: [{ type: "text", text: JSON.stringify({ error: message }) }], isError: true };
}

export function buildMcpServer() {
  const server = new McpServer({ name: "sideline-reel", version: "1.0.0" });

  server.registerTool(
    "list_clips",
    {
      title: "List clips",
      description: "List SidelineReel highlight clips, optionally filtered by status or kidId.",
      inputSchema: {
        status: z.enum(["approved", "pending", "removed"]).optional(),
        kidId: z.string().optional(),
      },
    },
    async ({ status, kidId }) => jsonResult({ clips: await listClipsFiltered({ status, kidId }) })
  );

  server.registerTool(
    "get_state",
    {
      title: "Get full state",
      description: "Return team, games, kids and all clips (same payload as GET /clips).",
      inputSchema: {},
    },
    async () => jsonResult(await getState())
  );

  server.registerTool(
    "approve_clip",
    {
      title: "Approve clip",
      description: "Coach curation: mark a clip approved by id (e.g. c2).",
      inputSchema: { id: z.string() },
    },
    async ({ id }) => {
      const clip = await approveClip(id);
      return clip ? jsonResult({ ok: true, clip }) : errorResult(`clip not found: ${id}`);
    }
  );

  server.registerTool(
    "remove_clip",
    {
      title: "Remove clip",
      description: "Coach curation: mark a clip removed by id (e.g. c2).",
      inputSchema: { id: z.string() },
    },
    async ({ id }) => {
      const clip = await removeClip(id);
      return clip ? jsonResult({ ok: true, clip }) : errorResult(`clip not found: ${id}`);
    }
  );

  return server;
}

// Stateless Streamable HTTP: one server + transport per request.
export async function handleMcpRequest(req, res, body) {
  const server = buildMcpServer();
  const transport = new StreamableHTTPServerTransport({
    sessionIdGenerator: undefined,
    enableJsonResponse: true,
  });
  res.on("close", () => {
    transport.close();
    server.close();
  });
  await server.connect(transport);
  await transport.handleRequest(req, res, body);
}
