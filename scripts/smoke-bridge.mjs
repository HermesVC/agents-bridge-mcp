// node scripts/smoke-bridge.mjs [--run-pi] [--run-claude]
// The agent_* tools through a real MCP client over stdio: the tool list, the backends, cursor_* refused while the
// cursor backend is disabled, the loop guard (AGENT_BRIDGE_DEPTH=1), health; with --run-pi / --run-claude one short
// read-only run of that backend (Pi: the local model; Claude: its cheapest model) in this folder.
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const server = path.join(root, "dist", "server.js");
const runPi = process.argv.includes("--run-pi");
const runClaude = process.argv.includes("--run-claude");
let failed = 0;

function check(name, cond, detail = "") {
  console.log(`${cond ? "ok  " : "FAIL"} ${name}${detail ? " - " + detail : ""}`);
  if (!cond) failed++;
}

async function connect(env = {}) {
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [server],
    cwd: root,
    env: { ...process.env, ...env },
    stderr: "ignore",
  });
  const client = new Client({ name: "smoke-bridge", version: "1" });
  await client.connect(transport);
  return client;
}

const textOf = (r) => (r.content ?? []).map((c) => c.text ?? "").join("\n");

const c = await connect({ AGENT_BRIDGE_DEPTH: "" });
const tools = (await c.listTools()).tools.map((t) => t.name).sort();
for (const t of ["agent_ask", "agent_review", "agent_health", "agent_backends", "agent_guidelines", "cursor_ask", "cursor_health"]) {
  check(`tool ${t} listed`, tools.includes(t));
}
const backends = JSON.parse(textOf(await c.callTool({ name: "agent_backends", arguments: {} })));
check("cursor disabled, claude and pi enabled", !backends.backends.cursor.enabled && backends.backends.claude.enabled && backends.backends.pi.enabled, JSON.stringify(Object.fromEntries(Object.entries(backends.backends).map(([k, v]) => [k, v.enabled]))));
const cur = await c.callTool({ name: "cursor_ask", arguments: { prompt: "hi", workspace: root } });
check("cursor_ask refused while disabled", cur.isError && /disabled/.test(textOf(cur)));
const curBackend = await c.callTool({ name: "agent_ask", arguments: { prompt: "hi", backend: "cursor", workspace: root } });
check("agent_ask backend=cursor refused while disabled", curBackend.isError && /disabled/.test(textOf(curBackend)));
const health = JSON.parse(textOf(await c.callTool({ name: "agent_health", arguments: {} })));
for (const h of health.backends) console.log(`     health ${h.backend}: enabled=${h.enabled} ok=${h.ok} ${h.version ?? ""} ${h.detail ?? ""}`.trimEnd());
check("pi and claude CLIs answer --version", health.backends.filter((h) => h.backend !== "cursor").every((h) => h.ok));

if (runPi) {
  const r = await c.callTool({ name: "agent_ask", arguments: { backend: "pi", workspace: root, access: "read",
    prompt: "Read package.json in the current folder and answer with its \"name\" and \"version\" fields only, as name@version." } });
  const t = textOf(r);
  console.log(t.split("\n").slice(0, 14).join("\n"));
  check("pi read-only run answers from the file", !r.isError && /cursor-agent-mcp@2\.0\.0/.test(t));
}
if (runClaude) {
  const r = await c.callTool({ name: "agent_ask", arguments: { backend: "claude", workspace: root, access: "read", model: "haiku",
    prompt: "Read package.json in the current folder and answer with its \"name\" and \"version\" fields only, as name@version." } });
  const t = textOf(r);
  console.log(t.split("\n").slice(0, 14).join("\n"));
  check("claude read-only run answers from the file", !r.isError && /cursor-agent-mcp@2\.0\.0/.test(t));
}
await c.close();

const nested = await connect({ AGENT_BRIDGE_DEPTH: "1" });
const n = await nested.callTool({ name: "agent_ask", arguments: { prompt: "hi", backend: "pi", workspace: root } });
check("a server inside an agent refuses to start another (loop guard)", n.isError && /AGENT_BRIDGE_DEPTH/.test(textOf(n)));
await nested.close();

console.log(failed ? `FAILED: ${failed}` : "all passed");
process.exit(failed ? 1 : 0);
