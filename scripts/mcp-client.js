// MCP verification client — connects to the running server's /mcp
// endpoint with the official SDK client, lists the tools, calls
// approve_clip on a clip that starts out "pending" (c4), then calls
// list_clips to show the state change made over MCP.
//
// Usage:  SERVICE_TOKEN=dev-token node scripts/mcp-client.js [baseUrl]

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";

const base = process.argv[2] || `http://127.0.0.1:${process.env.PORT || 8787}`;
const token = process.env.SERVICE_TOKEN;
if (!token) {
  console.error("SERVICE_TOKEN is not set");
  process.exit(1);
}

const transport = new StreamableHTTPClientTransport(new URL(`${base}/mcp`), {
  requestInit: { headers: { Authorization: `Bearer ${token}` } },
});
const client = new Client({ name: "sideline-reel-verify-client", version: "0.1.0" });

await client.connect(transport);

const tools = await client.listTools();
console.log("TOOLS:", tools.tools.map((t) => t.name).join(", "));

const approve = await client.callTool({ name: "approve_clip", arguments: { id: "c4" } });
console.log("CALL approve_clip {id: 'c4'} ->");
console.log(approve.content.map((c) => c.text).join("\n"));

const list = await client.callTool({ name: "list_clips", arguments: { status: "approved" } });
console.log("CALL list_clips {status: 'approved'} ->");
console.log(list.content.map((c) => c.text).join("\n"));

await client.close();
