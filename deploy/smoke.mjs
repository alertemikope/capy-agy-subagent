#!/usr/bin/env node
// Minimal client for a capy-agy remote server, no dependencies.
// Usage: CAPY_AGY_TOKEN_FILE=<file with the bearer token> node deploy/smoke.mjs <url> [tool] [json-args]
// Without a tool it initializes and lists the tools. The token is read from the file and never printed.
import { readFileSync } from "node:fs";

const [url, tool, rawArgs] = process.argv.slice(2);
if (!url || !process.env.CAPY_AGY_TOKEN_FILE) {
  console.error("Usage: CAPY_AGY_TOKEN_FILE=<file> node deploy/smoke.mjs <https://host/mcp> [tool] [json-args]");
  process.exit(2);
}
const token = readFileSync(process.env.CAPY_AGY_TOKEN_FILE, "utf8").trim();
let id = 0;
async function rpc(method, params) {
  const res = await fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json, text/event-stream", authorization: "Bearer " + token, "mcp-protocol-version": "2025-06-18" },
    body: JSON.stringify({ jsonrpc: "2.0", id: ++id, method, params }),
  });
  const text = await res.text();
  if (!res.ok) throw new Error(method + ": HTTP " + res.status + " " + text.slice(0, 300));
  const body = JSON.parse(text);
  if (body.error) throw new Error(method + ": " + JSON.stringify(body.error));
  return body.result;
}
const init = await rpc("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "capy-agy-smoke", version: "1" } });
if (!tool) {
  const { tools } = await rpc("tools/list", {});
  console.log(JSON.stringify({ server: init.serverInfo, tools: tools.map((t) => t.name) }, null, 2));
} else {
  const r = await rpc("tools/call", { name: tool, arguments: rawArgs ? JSON.parse(rawArgs) : {} });
  const text = r.content?.map((c) => c.text).join("\n") ?? JSON.stringify(r);
  console.log(text);
  if (r.isError) process.exit(1);
}
