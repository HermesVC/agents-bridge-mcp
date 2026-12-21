// The heartbeat mechanism without a model and without touching running servers: a fake pi RPC agent
// (scripts/fixtures/fake-pi-agent.js) and a temp config with a short interval. Run: npx tsx scripts/test-heartbeat.mts
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "agent-bridge-hb-"));
const workspace = fs.mkdtempSync(path.join(os.tmpdir(), "agent-bridge-ws-"));
const cfgFile = path.join(tmp, "agents.config.json");
process.env.AGENT_BRIDGE_CONFIG = cfgFile;
process.env.AGENT_BRIDGE_USAGE_DIR = path.join(tmp, "usage");   // (keep the new ledger out of the repository)
process.env.FAKE_PI_LINGER_MS = "60000";   // (the fake stays alive until the test cancels it)

const fixture = path.join(root, "scripts", "fixtures", "fake-pi-agent.js");
const writeCfg = (heartbeat: unknown) =>
  fs.writeFileSync(
    cfgFile,
    JSON.stringify({
      defaultBackend: "pi",
      backends: {
        cursor: { enabled: false },
        claude: { enabled: false },
        pi: { enabled: true, bin: fixture, node: process.execPath, model: "fake/test", maxConcurrent: 4, readTimeoutMs: 300_000 },
      },
      ...(heartbeat === undefined ? {} : { heartbeat }),
    }),
  );

// (env first: the modules read process.env when they load)
const { heartbeatConfig } = await import("../src/backends/agents-config.js");
const { startRun } = await import("../src/backends/runs.js");
const { closeUsageDatabase } = await import("../src/usage.js");
const LOG_DIR = path.join(root, "src", "logs", "runs");   // (runs.ts under tsx resolves its logs beside src/)
const HB_LOG = path.join(root, "src", "logs", "heartbeats.log");

// 1) defaults and sanitizing: no heartbeat section -> 10 min / 3 tools / 200 chars
writeCfg(undefined);
assert.deepEqual(heartbeatConfig(), { enabled: true, intervalMs: 600_000, toolsCount: 3, textChars: 200 });
// (nonsense values fall back to the defaults instead of breaking the scheduler)
writeCfg({ enabled: true, intervalMinutes: -5, toolsCount: 0, textChars: "x" });
assert.deepEqual(heartbeatConfig(), { enabled: true, intervalMs: 600_000, toolsCount: 3, textChars: 200 });
writeCfg({ enabled: false });
assert.equal(heartbeatConfig().enabled, false);
console.log("ok  config defaults and sanitizing");

// 2) a real run against the fake agent: the scheduler emits on its own, nothing asks the model
writeCfg({ enabled: true, intervalMinutes: 0.05, toolsCount: 3, textChars: 200 });
const hbLogBefore = fs.existsSync(HB_LOG) ? fs.statSync(HB_LOG).size : 0;
const run = startRun("pi", workspace, "read", "fake task for the heartbeat test", {});
const hbFile = path.join(LOG_DIR, `${run.id}.heartbeat.json`);
try {
  const deadline = Date.now() + 40_000;
  while (!fs.existsSync(hbFile) && Date.now() < deadline) await new Promise((r) => setTimeout(r, 500));
  assert.ok(fs.existsSync(hbFile), `no heartbeat file within 40 s (run ${run.id})`);
  const hb = JSON.parse(fs.readFileSync(hbFile, "utf8"));

  assert.equal(hb.run_id, run.id);
  assert.equal(hb.status, "ok");
  assert.equal(hb.summary, "All fine: the agent is working.");
  assert.ok(hb.disclaimer.includes("planning agent"), "the disclaimer must address the planning agent");
  assert.ok(/no model call/i.test(hb.disclaimer), "the disclaimer must say no model call was made");
  assert.equal(hb.last_tool_calls.length, 3, "toolsCount=3: exactly the last three calls");
  const read = hb.last_tool_calls.find((t: { tool: string }) => t.tool === "read");
  assert.ok(read, "the read call is among the last three");
  assert.equal(read.duration_ms, 1200, "the duration the agent reported is used as is");
  assert.equal(read.running, false);
  assert.ok(read.args.includes("src/heartbeat.ts"), "the call's arguments are shown");
  assert.ok(hb.model_text_tail.length <= 201, `textChars=200 respected (got ${hb.model_text_tail.length})`);
  assert.ok(hb.model_text_tail.includes("All three checks passed."), "the model's text tail is the latest text");
  assert.equal(hb.stalled, false);
  console.log("ok  heartbeat emitted on schedule: tools with durations, text tail, summary");
  console.log(JSON.stringify(hb, null, 2));   // (the sample the planning agent would read)

  // (the same report is kept for agent_status and one line went into the shared log)
  assert.equal(run.lastHeartbeat()?.summary, hb.summary);
  assert.ok(run.nextHeartbeatInMs() >= 0);
  const logNew = fs.readFileSync(HB_LOG, "utf8").slice(hbLogBefore);
  assert.ok(logNew.includes(run.id) && logNew.includes("\tok\t"), "one line per heartbeat in heartbeats.log");

  // 3) the report is a snapshot: generated on demand with other limits, without disturbing the run
  const small = run.heartbeat({ enabled: true, intervalMs: 0, toolsCount: 1, textChars: 10 });
  assert.equal(small.status, "ok");
  assert.ok(small.last_tool_calls.length <= 1, "toolsCount honoured on demand too");
  assert.ok(small.model_text_tail.length <= 11, `the tail is truncated to textChars (got ${small.model_text_tail.length})`);
  assert.ok(small.model_text_tail.startsWith("…"), "a truncated tail is marked with …");
  console.log("ok  on-demand report honours toolsCount and truncates the tail");

  // 4) the attention path: a fake agent repeating the same tool call - loop_suspect must turn the report around
  process.env.FAKE_PI_SCENARIO = "loop";
  const run2 = startRun("pi", workspace, "read", "fake task for the attention test", {});
  const hbFile2 = path.join(LOG_DIR, `${run2.id}.heartbeat.json`);
  try {
    await new Promise((r) => setTimeout(r, 5000));   // (the normal timeline plus the three identical calls land within ~4 s)
    const attn = run2.heartbeat(heartbeatConfig());
    assert.equal(attn.status, "attention", attn.summary);
    assert.ok(attn.summary.startsWith("Attention:"), attn.summary);
    assert.ok(attn.summary.includes("3 times in a row"), attn.summary);
    assert.ok(attn.loop_suspect, "loop_suspect is reported");
    assert.equal(attn.stalled, false);
    console.log("ok  a looping agent turns the heartbeat to attention:", attn.summary);
  } finally {
    run2.cancel();
    fs.rmSync(hbFile2, { force: true });
  }

  // 5) the end of a run is one "finished" line in the shared log (what a watcher on the file wakes on)
  const finished = fs.readFileSync(HB_LOG, "utf8").slice(hbLogBefore).split("\n").find((l) => l.includes(run2.id) && l.includes("\tfinished\t"));
  assert.ok(finished, "a finished line for the cancelled run");
  assert.ok(finished.includes("Finished: cancelled"), finished);
  console.log("ok  the end of a run is logged:", finished.split("\t").slice(3).join(" "));
} finally {
  run.cancel();
  // (cancel kills the fake agent via a setTimeout; rmSync's retryDelay blocks the event loop, so give the
  //  kill a moment to land before removing the workspace the fake agent had as its cwd)
  await new Promise((r) => setTimeout(r, 1500));
  closeUsageDatabase();
  fs.rmSync(hbFile, { force: true });
  if (fs.existsSync(HB_LOG)) {
    fs.writeFileSync(HB_LOG, fs.readFileSync(HB_LOG, "utf8").slice(0, hbLogBefore));   // (take the test lines back out)
  }
  fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 500 });
  fs.rmSync(workspace, { recursive: true, force: true, maxRetries: 5, retryDelay: 500 });
}
console.log("heartbeat test passed");