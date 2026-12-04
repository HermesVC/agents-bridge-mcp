// node scripts/ask.mjs <backend> <workspace> <access> <prompt-file> [session]
// One agent_ask through the bridge's own MCP server (for a client session that has not loaded the MCP yet).
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const [backend, workspace, access, promptFile, session] = process.argv.slice(2);
const transport = new StdioClientTransport({ command: process.execPath, args: [path.join(root, "dist", "server.js")], cwd: root, env: { ...process.env, AGENT_BRIDGE_DEPTH: "" }, stderr: "ignore" });
const c = new Client({ name: "ask", version: "1" });
await c.connect(transport);
const r = await c.callTool({ name: "agent_ask", arguments: { backend, workspace, access, prompt: fs.readFileSync(promptFile, "utf8"), ...(session ? { session } : {}) } }, undefined, { timeout: 3_600_000 });
console.log((r.content ?? []).map((x) => x.text ?? "").join("\n"));
await c.close();
process.exit(r.isError ? 1 : 0);
