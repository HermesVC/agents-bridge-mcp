// node scripts/smoke-session.mjs [backend]  (default pi)
// Kept sessions: a "new" session told a word, the same session asked for it, a one-off run asked for it (must not know).
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const backend = process.argv[2] || "pi";
const word = "ЛАМПА-" + Math.floor(Math.random() * 9000 + 1000);
const transport = new StdioClientTransport({ command: process.execPath, args: [path.join(root, "dist", "server.js")], cwd: root, env: { ...process.env, AGENT_BRIDGE_DEPTH: "" }, stderr: "ignore" });
const c = new Client({ name: "smoke-session", version: "1" });
await c.connect(transport);
const ask = async (prompt, session) => {
  const r = await c.callTool({ name: "agent_ask", arguments: { backend, workspace: root, access: "read", ...(backend === "claude" ? { model: "haiku" } : {}), prompt, ...(session ? { session } : {}) } }, undefined, { timeout: 900000 });
  const t = (r.content ?? []).map((x) => x.text ?? "").join("\n");
  return { ok: !r.isError, text: t, session: (t.match(/^session_id: (\S+)/m) || [])[1], answer: t.split("--- agent response ---")[1]?.trim() ?? t };
};
let failed = 0;
const check = (n, ok, d) => { console.log(`${ok ? "ok  " : "FAIL"} ${n}${d ? " - " + d : ""}`); if (!ok) failed++; };

const a = await ask(`Remember this code word: ${word}. Reply with just "remembered".`, "new");
check("new session started", a.ok && !!a.session, `session ${a.session}; answer: ${a.answer.slice(0, 80)}`);
const b = await ask("What code word did I give you earlier in this conversation? Reply with the word only.", a.session);
check("the same session remembers", b.ok && b.answer.includes(word), `answer: ${b.answer.slice(0, 80)}; session ${b.session}`);
const d = await ask("What code word did I give you earlier in this conversation? Reply with the word only, or NONE.");
check("a one-off run does not", d.ok && !d.answer.includes(word) && !d.session, `answer: ${d.answer.slice(0, 80)}`);
await c.close();
console.log(failed ? `FAILED: ${failed}` : "all passed");
process.exit(failed ? 1 : 0);
