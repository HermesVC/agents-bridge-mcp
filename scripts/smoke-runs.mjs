// node scripts/smoke-runs.mjs  - background runs on Pi (local model): heartbeat, a question mid-run, the result,
// a deliberate loop caught by loop_suspect, and cancel.
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const transport = new StdioClientTransport({ command: process.execPath, args: [path.join(root, "dist", "server.js")], cwd: root, env: { ...process.env, AGENT_BRIDGE_DEPTH: "" }, stderr: "ignore" });
const c = new Client({ name: "smoke-runs", version: "1" });
await c.connect(transport);
const call = async (name, args) => {
  const r = await c.callTool({ name, arguments: args }, undefined, { timeout: 3_600_000 });
  const t = (r.content ?? []).map((x) => x.text ?? "").join("\n");
  let j;
  try { j = JSON.parse(t); } catch { j = undefined; }
  return { isError: r.isError, text: t, json: j };
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let failed = 0;
const check = (n, ok, d = "") => { console.log(`${ok ? "ok  " : "FAIL"} ${n}${d ? " - " + d : ""}`); if (!ok) failed++; };
const one = (s) => s.replace(/\s+/g, " ").slice(-160);

// 1. a longer read-only task: heartbeat, a question, the result
const st = await call("agent_start", { backend: "pi", workspace: root, access: "read",
  prompt: "Go through every .ts file under src/ (use ls / find / read). For each file list its exported functions and classes with file:line. Then write a 5-line summary of what this project does." });
check("agent_start returns a run_id at once", !st.isError && !!st.json?.run_id, st.text.slice(0, 200));
const id = st.json?.run_id;
const hashes = new Set();
let asked = false;
for (let i = 0; i < 40; i++) {
  await sleep(15000);
  const s = (await call("agent_status", { run_id: id })).json;
  hashes.add(s.tail_hash);
  console.log(`     [${i}] phase=${s.phase}${s.tool ? ":" + s.tool : ""} since=${s.since_last_event_ms}ms changed=${s.changed_since_last_status} calls=${s.calls} ctx=${s.context_peak} loop=${s.loop_suspect ?? "-"} | ${one(s.tail)}`);
  if (!asked && s.calls >= 2 && !s.result_ready) {
    asked = true;
    const m = await call("agent_message", { run_id: id, wait_ms: 240000 });
    console.log("     agent_message ->", JSON.stringify(m.json).slice(0, 600));
    check("a question mid-run gets a reply", !!m.json?.reply, m.json?.note ?? "");
  }
  if (s.result_ready) break;
}
check("the heartbeat's tail changed while it worked", hashes.size >= 3, `${hashes.size} distinct tails`);
const res = await call("agent_result", { run_id: id, wait_ms: 600000 });
console.log(res.text.split("\n").slice(0, 12).join("\n"));
check("agent_result has the finished answer", /finished: true/.test(res.text) && /phase: done/.test(res.text));

// 2. a deliberate loop
const lp = await call("agent_start", { backend: "pi", workspace: root, access: "read",
  prompt: "This is a test of a loop detector. Call the ls tool on the folder src exactly 6 times in a row, each time with exactly the same arguments, one call per step, without explaining. Then answer: done." });
const lid = lp.json?.run_id;
let caught;
for (let i = 0; i < 30 && !caught; i++) {
  await sleep(8000);
  const s = (await call("agent_status", { run_id: lid })).json;
  if (s.loop_suspect) caught = s.loop_suspect;
  if (s.result_ready) break;
}
check("loop_suspect catches the same tool call repeated", !!caught, caught ?? "not seen");
await call("agent_result", { run_id: lid, wait_ms: 300000 });

// 3. cancel
const cn = await call("agent_start", { backend: "pi", workspace: root, access: "read", prompt: "Read every file under src/ one by one and summarise each in detail." });
await sleep(10000);
const cc = await call("agent_cancel", { run_id: cn.json?.run_id });
check("agent_cancel stops the run", cc.json?.phase === "cancelled", JSON.stringify(cc.json));
const after = await call("agent_start", { backend: "pi", workspace: root, access: "read", prompt: "Answer with one word: ok" });
check("the backend is free again after cancel", !after.isError && !!after.json?.run_id, after.text.slice(0, 160));
await call("agent_result", { run_id: after.json?.run_id, wait_ms: 120000 });

await c.close();
console.log(failed ? `FAILED: ${failed}` : "all passed");
process.exit(failed ? 1 : 0);
