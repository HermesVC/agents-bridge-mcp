// Token usage ledger and reports without a model or a real agent. Run: npx tsx scripts/test-usage.mts
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";
import { spawn } from "node:child_process";
import type { AgentRunResult } from "../src/backends/types.js";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "agent-bridge-usage-"));
const usageRoot = path.join(tmp, "usage");
const cfgFile = path.join(tmp, "agents.config.json");
const profileDir = path.join(tmp, "profiles");
fs.mkdirSync(profileDir);
process.env.TZ = "UTC";
process.env.AGENT_BRIDGE_USAGE_DIR = usageRoot;
process.env.AGENT_BRIDGE_CONFIG = cfgFile;
delete process.env.AGENT_BRIDGE_DEPTH;

const profileText = { default: "default profile\n", "pi-profile": "pi profile\n", "claude-profile": "claude profile\n" };
for (const [id, expected] of Object.entries(profileText)) {
  const file = path.join(profileDir, `${id}.md`);
  fs.writeFileSync(file, `previous ${id} text\n`);
  fs.writeFileSync(file, expected);
}
const profiles = {
  dir: profileDir,
  rules: [
    { match: "pi/", profile: "pi-profile" },
    { match: "claude/", profile: "claude-profile" },
  ],
  default: "default",
};
fs.writeFileSync(cfgFile, JSON.stringify({
  defaultBackend: "pi",
  backends: {
    pi: { enabled: true, bin: "pi", model: "pi/configured", profiles },
    claude: { enabled: true, bin: "claude", model: "claude/configured", profiles },
  },
}));

// Env is set before these imports: the ledger directory and bridge session are process-local.
const { BRIDGE_SESSION, closeUsageDatabase, recordSyncUsage, recordUsage, usageReport } = await import("../src/usage.js");
const { AgentRun } = await import("../src/backends/runs.js");
const { resolveClaudeModel } = await import("../src/backends/claude.js");
const { registerAgentTools } = await import("../src/agent-tools.js");

const iso = (ms: number) => new Date(ms).toISOString().replace("Z", "+00:00");
const at = (day: number, hour = 12) => new Date(2026, 11, day, hour, 0, 0, 0).getTime();
const sunday = at(20, 19);
const monday = at(21, 10);
const basicDir = path.join(usageRoot, "basic");
const timingDir = path.join(usageRoot, "timing");
process.env.AGENT_BRIDGE_USAGE_DIR = basicDir;

function syncResult(overrides: Partial<AgentRunResult> = {}): AgentRunResult {
  return {
    ok: true,
    backend: "pi",
    text: "answer",
    exitCode: 0,
    elapsedMs: 10,
    timedOut: false,
    ...overrides,
  };
}

const require = createRequire(import.meta.url);
const dbColumns = [
  "run_id", "backend", "model", "profile", "caller_session", "bridge_session", "pi_session",
  "access", "status", "started_at", "ended_at", "wall_ms", "calls", "input", "cache_read",
  "cache_write", "output", "processed", "context_peak", "prefill_ms", "generate_ms", "timed_calls",
  "processed_timed", "output_timed", "cost_usd", "day", "week",
] as const;

function openTestDb(directory: string): any {
  const { DatabaseSync } = require("node:sqlite");
  return new DatabaseSync(path.join(directory, "usage.sqlite"));
}

function testDay(value: string): string {
  return /^(\d{4}-\d{2}-\d{2})T/.exec(value)?.[1] ?? new Date(value).toISOString().slice(0, 10);
}

function testWeek(value: string): string {
  const date = new Date(`${testDay(value)}T00:00:00Z`);
  const day = date.getUTCDay() || 7;
  date.setUTCDate(date.getUTCDate() + 4 - day);
  const year = date.getUTCFullYear();
  const week = Math.ceil(((date.getTime() - Date.UTC(year, 0, 1)) / 86400000 + 1) / 7);
  return `${year}-W${String(week).padStart(2, "0")}`;
}

// Ledger assertions always read SQLite, never the retired JSONL store.
function readLines(directory: string): any[] {
  closeUsageDatabase();
  const db = openTestDb(directory);
  try {
    return db.prepare("SELECT * FROM runs ORDER BY rowid").all().map((line: any) => ({ ...line }));
  } finally {
    db.close();
  }
}

function writeLines(directory: string, lines: any[]): void {
  closeUsageDatabase();
  process.env.AGENT_BRIDGE_USAGE_DIR = directory;
  fs.mkdirSync(directory, { recursive: true });
  // Initialize the real schema through the public lazy opener before seeding raw rows.
  usageReport({ group_by: "day", from: "2000-01-01", to: "2000-01-01" });
  closeUsageDatabase();
  const db = openTestDb(directory);
  try {
    db.prepare("DELETE FROM runs").run();
    const insert = db.prepare(`INSERT OR REPLACE INTO runs (${dbColumns.join(", ")}) VALUES (${dbColumns.map(() => "?").join(", ")})`);
    for (const line of lines) {
      insert.run(...dbColumns.map((column) => column === "day" ? testDay(line.started_at) : column === "week" ? testWeek(line.started_at) : line[column] ?? null));
    }
  } finally {
    db.close();
  }
}

function row(report: ReturnType<typeof usageReport>, key: string): any {
  const found = report.rows.find((candidate) => candidate.key === key);
  assert.ok(found, `missing report row ${key}`);
  return found;
}

try {
  // 1-2) Seed an old, different ledger line first, then replace it with two known runs.
  fs.mkdirSync(basicDir, { recursive: true });
  const oldLine = {
    run_id: "old-run", backend: "old-backend", model: "old-model", profile: "old-profile",
    caller_session: "old-caller", bridge_session: "old-bridge", pi_session: "old-pi",
    access: "old-access", status: "cancelled",
    started_at: "2000-01-01T00:00:00+00:00", ended_at: "2000-01-01T00:00:01+00:00",
    wall_ms: 999, calls: 999, input: 999, cache_read: 999, cache_write: 999, output: 999,
    processed: 999, context_peak: 999, prefill_ms: 999, generate_ms: 999, timed_calls: 999,
    processed_timed: 999, output_timed: 999, cost_usd: 999, day: "1999-01-01", week: "1999-W01",
  };
  recordUsage({
    run_id: "run-pi-a",
    backend: "pi",
    model: "pi/model-a",
    caller_session: "chat-label",
    pi_session: "pi-session-a",
    access: "edit",
    status: "done",
    started_at: sunday,
    ended_at: sunday + 1234,
    usage: { calls: 1, input: 100, cacheRead: 7, cacheWrite: 11, output: 13 },
    context_peak: 118,
    prefill_ms: 40,
    generate_ms: 60,
    timed_calls: 1,
    processed_timed: 111,
    output_timed: 13,
    cost_usd: 99, // (Pi must ignore even a supplied cost)
  });
  recordUsage({
    run_id: "run-claude-b",
    backend: "claude",
    model: "claude/model-b",
    pi_session: "not-a-pi-session",
    access: "read",
    status: "error",
    started_at: monday,
    ended_at: monday + 2345,
    usage: {
      num_turns: 2,
      input_tokens: 200,
      cache_read_input_tokens: 17,
      cache_creation_input_tokens: 19,
      output_tokens: 23,
      total_cost_usd: 0.45,
    },
    context_peak: 236,
  });

  const expectedPi = {
    run_id: "run-pi-a",
    backend: "pi",
    model: "pi/model-a",
    profile: "pi-profile",
    caller_session: "chat-label",
    bridge_session: BRIDGE_SESSION,
    pi_session: "pi-session-a",
    access: "edit",
    status: "done",
    started_at: iso(sunday),
    ended_at: iso(sunday + 1234),
    wall_ms: 1234,
    calls: 1,
    input: 100,
    cache_read: 7,
    cache_write: 11,
    output: 13,
    processed: 111,
    context_peak: 118,
    prefill_ms: 40,
    generate_ms: 60,
    timed_calls: 1,
    processed_timed: 111,
    output_timed: 13,
    cost_usd: null,
    day: "2026-12-20",
    week: "2026-W51",
  };
  const expectedClaude = {
    run_id: "run-claude-b",
    backend: "claude",
    model: "claude/model-b",
    profile: "claude-profile",
    caller_session: BRIDGE_SESSION,
    bridge_session: BRIDGE_SESSION,
    pi_session: null,
    access: "read",
    status: "error",
    started_at: iso(monday),
    ended_at: iso(monday + 2345),
    wall_ms: 2345,
    calls: 2,
    input: 200,
    cache_read: 17,
    cache_write: 19,
    output: 23,
    processed: 219,
    context_peak: 236,
    prefill_ms: 0,
    generate_ms: 0,
    timed_calls: 0,
    processed_timed: 0,
    output_timed: 0,
    cost_usd: 0.45,
    day: "2026-12-21",
    week: "2026-W52",
  };
  // Every field had a different old value before the expected records were written.
  for (const key of Object.keys(expectedPi)) {
    assert.notEqual((oldLine as any)[key], (expectedPi as any)[key], `old seed for ${key}`);
    assert.notEqual((oldLine as any)[key], (expectedClaude as any)[key], `old seed for ${key}`);
  }
  const basicLines = readLines(basicDir);
  assert.equal(basicLines.length, 2);
  assert.deepEqual(basicLines[0], expectedPi);
  assert.deepEqual(basicLines[1], expectedClaude);
  console.log("ok  two exact SQLite rows; pi/claude usage fields and processed mapping");

  // Synchronous results have no timing, and retain their Pi session and final status.
  const syncDir = path.join(usageRoot, "sync");
  process.env.AGENT_BRIDGE_USAGE_DIR = syncDir;
  const syncRecord = recordSyncUsage("pi", syncResult({
    model: "pi/sync",
    sessionId: "sync-pi-session",
    usage: { calls: 1, input: 31, cacheRead: 4, cacheWrite: 5, output: 6 },
  }), { run_id: "sync-run", access: "read", started_at: sunday, ended_at: sunday + 10 });
  assert.equal(syncRecord.pi_session, "sync-pi-session");
  assert.equal(syncRecord.status, "done");
  assert.equal(syncRecord.timed_calls, 0);
  assert.equal(syncRecord.prefill_ms, 0);
  assert.equal(syncRecord.generate_ms, 0);
  assert.equal(syncRecord.processed, 36);
  const timedOutRecord = recordSyncUsage("claude", syncResult({ ok: false, timedOut: true, usage: { input_tokens: 8 } }), {
    run_id: "sync-timeout", access: "read", started_at: sunday, ended_at: sunday + 20,
  });
  assert.equal(timedOutRecord.status, "timed_out");
  assert.equal(timedOutRecord.cost_usd, null);
  console.log("ok  synchronous usage mapping, Pi session, and timed_out status");

  // 3) Feed the private RPC handler directly with a controlled bridge clock.
  process.env.AGENT_BRIDGE_USAGE_DIR = timingDir;
  const realNow = Date.now;
  let clock = Date.parse("2026-12-22T12:00:00.000Z");
  let timingRun: InstanceType<typeof AgentRun>;
  try {
    Date.now = () => clock;
    timingRun = new AgentRun("pi", tmp, "read", "timed fixture", {
      session: "pi-timed-session", callerSession: "timing-chat",
    });
    (timingRun as any).persist = () => {};
    (timingRun as any).logHeartbeatLine = () => {};
    (timingRun as any).sessionId = "pi-timed-session";
    const event = (record: Record<string, unknown>) => (timingRun as any).onPiEvent(record);

    clock += 10;
    event({ type: "message_start", message: { role: "assistant", content: [] } });
    clock += 30;
    event({ type: "message_update", assistantMessageEvent: { type: "thinking_delta", delta: "first" } });
    clock += 100;
    event({
      type: "message_end",
      message: {
        role: "assistant", content: [], stopReason: "stop", model: "pi/message-end",
        usage: { input: 100, cacheRead: 50, cacheWrite: 20, output: 10 },
      },
    });

    // A second call has no delta: its tokens count, but it must not enter timed sums.
    clock += 10;
    event({ type: "message_start", message: { role: "assistant", content: [] } });
    clock += 50;
    event({
      type: "message_end",
      message: {
        role: "assistant", content: [], stopReason: "stop",
        usage: { input: 200, cacheRead: 70, cacheWrite: 30, output: 20 },
      },
    });
    clock += 500;
    (timingRun as any).finish("done");
  } finally {
    Date.now = realNow;
  }
  const timingLines = readLines(timingDir);
  assert.equal(timingLines.length, 1);
  const timing = timingLines[0];
  assert.equal(timing.calls, 2);
  assert.equal(timing.input, 300);
  assert.equal(timing.cache_read, 120);
  assert.equal(timing.cache_write, 50);
  assert.equal(timing.output, 30);
  assert.equal(timing.processed, 350);
  assert.equal(timing.context_peak, 300);
  assert.equal(timing.prefill_ms, 30);
  assert.equal(timing.generate_ms, 100);
  assert.equal(timing.timed_calls, 1);
  assert.equal(timing.processed_timed, 120);
  assert.equal(timing.output_timed, 10);
  assert.equal(timing.pi_session, "pi-timed-session");
  assert.equal(timing.model, "pi/message-end");
  console.log("ok  Pi RPC timing: one timed call and one untimed call");

  process.env.AGENT_BRIDGE_USAGE_DIR = timingDir;
  const speedReport = usageReport({ group_by: "run", from: "2026-12-22", to: "2026-12-22" });
  const speedRow = row(speedReport, timing.run_id);
  assert.equal(speedRow.prefill_tok_s, 4000); // 120 processed tokens / 0.030 s
  assert.equal(speedRow.gen_tok_s, 100);      // 10 output tokens / 0.100 s
  assert.equal(speedRow.processed, 350);      // all calls still contribute to token totals
  console.log("ok  speeds use timed-call token sums only");

  // FIX-1: request preparation belongs to prefill, and a tool call can be the first token.
  const turnDir = path.join(usageRoot, "turn");
  process.env.AGENT_BRIDGE_USAGE_DIR = turnDir;
  let turnRun: InstanceType<typeof AgentRun>;
  try {
    Date.now = () => clock;
    clock = Date.parse("2026-12-23T12:00:00.000Z");
    turnRun = new AgentRun("pi", tmp, "read", "turn timing fixture", {});
    (turnRun as any).persist = () => {};
    (turnRun as any).logHeartbeatLine = () => {};
    assert.notEqual((turnRun as any).prefillMs, 60);
    assert.notEqual((turnRun as any).timedCalls, 1);
    const turnEvent = (record: Record<string, unknown>) => (turnRun as any).onPiEvent(record);
    turnEvent({ type: "turn_start" });
    clock += 40;
    turnEvent({ type: "message_start", message: { role: "assistant", content: [] } });
    clock += 20;
    turnEvent({ type: "message_update", assistantMessageEvent: { type: "toolcall_start" } });
    clock += 100;
    turnEvent({
      type: "message_end",
      message: {
        role: "assistant", content: [], stopReason: "stop",
        usage: { input: 40, cacheRead: 5, cacheWrite: 7, output: 11 },
      },
    });
    clock += 500;
    (turnRun as any).finish("done");
  } finally {
    Date.now = realNow;
  }
  const turnLines = readLines(turnDir);
  assert.equal(turnLines.length, 1);
  const turn = turnLines[0];
  assert.equal(turn.prefill_ms, 60);
  assert.equal(turn.generate_ms, 100);
  assert.equal(turn.timed_calls, 1);
  assert.equal(turn.processed_timed, 47);
  assert.equal(turn.output_timed, 11);
  assert.equal(turn.processed, 47);
  console.log("ok  turn_start prefill includes the pause before message_start; toolcall_start is timed");

  // FIX-1: Claude sends one assistant event per content block; usage belongs to the message id.
  const claudeDir = path.join(usageRoot, "claude-events");
  process.env.AGENT_BRIDGE_USAGE_DIR = claudeDir;
  let claudeRun: InstanceType<typeof AgentRun>;
  try {
    Date.now = () => clock;
    clock = Date.parse("2026-12-24T12:00:00.000Z");
    claudeRun = new AgentRun("claude", tmp, "read", "claude event fixture", {});
    (claudeRun as any).persist = () => {};
    (claudeRun as any).logHeartbeatLine = () => {};
    assert.notEqual((claudeRun as any).calls, 1);
    assert.notEqual((claudeRun as any).inputTokens, 20);
    const claudeEvent = (record: Record<string, unknown>) => (claudeRun as any).onClaudeEvent(record);
    claudeEvent({ type: "system", subtype: "init", model: "claude/init-model" });
    claudeEvent({
      type: "assistant",
      message: {
        id: "message-one", content: [{ type: "text", text: "first block" }],
        usage: { input_tokens: 10, cache_read_input_tokens: 1, cache_creation_input_tokens: 2, output_tokens: 3 },
      },
    });
    assert.equal((claudeRun as any).calls, 1);
    assert.equal((claudeRun as any).inputTokens, 10);
    claudeEvent({
      type: "assistant",
      message: {
        id: "message-one", content: [{ type: "text", text: "second block" }],
        usage: { input_tokens: 20, cache_read_input_tokens: 4, cache_creation_input_tokens: 5, output_tokens: 6 },
      },
    });
    assert.equal((claudeRun as any).inputTokens, 20); // (the last usage wins, rather than 10 + 20)
    claudeEvent({
      type: "assistant",
      message: {
        content: [{ type: "text", text: "anonymous block" }],
        usage: { input_tokens: 7, cache_read_input_tokens: 2, cache_creation_input_tokens: 3, output_tokens: 4 },
      },
    });
    assert.equal((claudeRun as any).calls, 2); // (an event without an id is its own call)
    claudeEvent({ type: "result", result: "done", total_cost_usd: 0.75, is_error: false });
  } finally {
    Date.now = realNow;
  }
  const claudeLines = readLines(claudeDir);
  assert.equal(claudeLines.length, 1);
  const claude = claudeLines[0];
  assert.equal(claude.calls, 2);
  assert.equal(claude.input, 27);
  assert.equal(claude.cache_read, 6);
  assert.equal(claude.cache_write, 8);
  assert.equal(claude.output, 10);
  assert.equal(claude.processed, 35);
  assert.equal(claude.context_peak, 29);
  assert.equal(claude.model, "claude/init-model");
  assert.equal(claude.cost_usd, 0.75);
  assert.equal(claude.timed_calls, 0);
  const modelUsage = { "claude/first": {}, "claude/second": {} };
  assert.equal(resolveClaudeModel(undefined, undefined, modelUsage), "claude/first");
  // The helper model listed first must not win over the model that produced the answer.
  const withHelper = { "claude-haiku-helper": { outputTokens: 40 }, "claude-main": { outputTokens: 900 } };
  assert.equal(resolveClaudeModel(undefined, undefined, withHelper), "claude-main");
  assert.equal(resolveClaudeModel("claude/explicit", undefined, modelUsage), "claude/explicit");
  assert.equal(resolveClaudeModel(undefined, "claude/configured", modelUsage), "claude/configured");
  console.log("ok  Claude message-id usage, init model, and sync modelUsage fallback");

  // 4) Reports: local day, ISO week, sessions, model, totals, filters, and limit.
  process.env.AGENT_BRIDGE_USAGE_DIR = basicDir;
  const range = { from: "2026-12-20", to: "2026-12-21" };
  const days = usageReport({ group_by: "day", ...range });
  assert.deepEqual(days.rows.map((r) => r.key), ["2026-12-21", "2026-12-20"]);
  assert.equal(row(days, "2026-12-20").processed, 111);
  assert.equal(row(days, "2026-12-21").processed, 219);
  assert.equal(row(days, "2026-12-20").prefill_tok_s, 2775);
  assert.equal(row(days, "2026-12-20").gen_tok_s, 13 / 0.06);
  assert.equal(days.total.runs, 2);
  assert.equal(days.total.calls, 3);
  assert.equal(days.total.input, 300);
  assert.equal(days.total.cache_read, 24);
  assert.equal(days.total.cache_write, 30);
  assert.equal(days.total.processed, 330);
  assert.equal(days.total.output, 36);
  assert.equal(days.total.wall_ms, 3579);
  assert.equal(days.total.cost_usd, 0.45);

  const weeks = usageReport({ group_by: "week", ...range });
  assert.deepEqual(weeks.rows.map((r) => r.key), ["2026-W52", "2026-W51"]);
  assert.equal(weeks.total.runs, 2);
  assert.equal(row(weeks, "2026-W51").runs, 1);
  assert.equal(row(weeks, "2026-W52").runs, 1);

  const callers = usageReport({ group_by: "caller_session", ...range });
  assert.equal(row(callers, "chat-label").first_at, iso(sunday));
  assert.equal(row(callers, "chat-label").last_at, iso(sunday));
  assert.deepEqual(row(callers, "chat-label").models, ["pi/model-a"]);
  assert.deepEqual(row(callers, "chat-label").backends, ["pi"]);
  assert.equal(row(callers, BRIDGE_SESSION).runs, 1);
  const bridges = usageReport({ group_by: "bridge_session", ...range });
  assert.equal(row(bridges, BRIDGE_SESSION).first_at, iso(sunday));
  assert.equal(row(bridges, BRIDGE_SESSION).last_at, iso(monday));
  assert.deepEqual(row(bridges, BRIDGE_SESSION).models, ["claude/model-b", "pi/model-a"]);
  assert.deepEqual(row(bridges, BRIDGE_SESSION).backends, ["claude", "pi"]);

  const piSessions = usageReport({ group_by: "pi_session", ...range });
  assert.equal(piSessions.skipped_pi_sessions, 1);
  assert.deepEqual(piSessions.rows.map((r) => r.key), ["pi-session-a"]);
  assert.equal(piSessions.total.runs, 1); // (unnamed-session runs are skipped, not included in the total)
  assert.equal(piSessions.total.processed, row(piSessions, "pi-session-a").processed);
  assert.equal(piSessions.total.runs, piSessions.rows.reduce((sum, r) => sum + r.runs, 0));
  const models = usageReport({ group_by: "model", ...range });
  assert.equal(row(models, "pi/model-a").runs, 1);
  assert.equal(row(models, "claude/model-b").runs, 1);
  assert.equal(usageReport({ group_by: "model", backend: "claude", ...range }).total.runs, 1);
  assert.equal(usageReport({ group_by: "model", caller_session: "chat-label", ...range }).total.runs, 1);
  // The filter is normalized like the recorded label: padded matches, empty means no filter.
  assert.equal(usageReport({ group_by: "model", caller_session: "  chat-label  ", ...range }).total.runs, 1);
  assert.equal(
    usageReport({ group_by: "model", caller_session: "   ", ...range }).total.runs,
    usageReport({ group_by: "model", ...range }).total.runs,
  );
  assert.equal(usageReport({ group_by: "day", ...range, limit: 1 }).rows.length, 1);
  console.log("ok  day/week/session/model reports, totals, filters, and limit");

  // FIX-1: recency, not alphabetical keys, orders run and session groups.
  const orderDir = path.join(usageRoot, "order");
  const orderLines = readLines(basicDir);
  orderLines[0].bridge_session = "zzz-bridge";
  orderLines[0].pi_session = "zzz-pi";
  orderLines[1].bridge_session = "aaa-bridge";
  orderLines[1].pi_session = "aaa-pi";
  writeLines(orderDir, orderLines);
  process.env.AGENT_BRIDGE_USAGE_DIR = orderDir;
  const orderedRuns = usageReport({ group_by: "run", ...range });
  assert.deepEqual(orderedRuns.rows.map((r) => r.key), ["run-claude-b", "run-pi-a"]);
  const orderedCallers = usageReport({ group_by: "caller_session", ...range });
  assert.deepEqual(orderedCallers.rows.map((r) => r.key), [BRIDGE_SESSION, "chat-label"]);
  const orderedBridges = usageReport({ group_by: "bridge_session", ...range });
  assert.deepEqual(orderedBridges.rows.map((r) => r.key), ["aaa-bridge", "zzz-bridge"]);
  const orderedPi = usageReport({ group_by: "pi_session", ...range });
  assert.deepEqual(orderedPi.rows.map((r) => r.key), ["aaa-pi", "zzz-pi"]);
  assert.equal(orderedPi.total.runs, orderedPi.rows.reduce((sum, r) => sum + r.runs, 0));
  assert.equal(orderedPi.total.processed, orderedPi.rows.reduce((sum, r) => sum + r.processed, 0));
  assert.equal(orderedPi.skipped_pi_sessions, 0);
  console.log("ok  run and session rows sort by recency; pi_session total sums grouped rows");

  const clashLines = readLines(orderDir);
  clashLines[1].run_id = "total";
  writeLines(orderDir, clashLines);
  const clashReport = usageReport({ group_by: "run", ...range });
  assert.equal(clashReport.rows.filter((r) => r.key === "total").length, 1);
  assert.equal(clashReport.total.runs, 2);
  console.log("ok  a run key named total does not collide with the separate total object");

  // The date in a ledger timestamp keeps its own local offset, even when the process zone is UTC.
  const offsetDir = path.join(usageRoot, "offset");
  const offsetRecord = {
    ...expectedPi,
    run_id: "offset-run",
    started_at: "2026-12-20T23:30:00-05:00",
    ended_at: "2026-12-21T04:30:01.234+00:00",
  };
  writeLines(offsetDir, [offsetRecord]);
  process.env.AGENT_BRIDGE_USAGE_DIR = offsetDir;
  const offsetReport = usageReport({ group_by: "day", ...range });
  assert.equal(row(offsetReport, "2026-12-20").runs, 1);
  console.log("ok  report day uses the timestamp's local offset");

  const unknownModelDir = path.join(usageRoot, "unknown-model");
  const unknownModelRecord = { ...expectedClaude, run_id: "unknown-model", model: null };
  writeLines(unknownModelDir, [unknownModelRecord]);
  process.env.AGENT_BRIDGE_USAGE_DIR = unknownModelDir;
  const unknownModelReport = usageReport({ group_by: "caller_session", ...range });
  assert.deepEqual(row(unknownModelReport, BRIDGE_SESSION).models, [null]);
  console.log("ok  session models retain an unknown (null) model");

  // 5) Two old JSONL files are imported once; a corrupt line is only a migration diagnostic.
  const migrationDir = path.join(usageRoot, "migration");
  const migrationSource = readLines(basicDir);
  const migrationExtra = {
    ...migrationSource[0], run_id: "migration-extra", started_at: iso(monday), ended_at: iso(monday + 3456),
  };
  fs.mkdirSync(migrationDir, { recursive: true });
  fs.writeFileSync(path.join(migrationDir, "2026-12.jsonl"), `${JSON.stringify(migrationSource[0])}\n{not valid json}\n`);
  fs.writeFileSync(path.join(migrationDir, "2026-12-extra.jsonl"), `${JSON.stringify(migrationSource[1])}\n${JSON.stringify(migrationExtra)}\n`);
  let migrationStderr = "";
  const originalMigrationWrite = process.stderr.write;
  let migrated: ReturnType<typeof usageReport>;
  try {
    process.stderr.write = ((chunk: unknown) => {
      migrationStderr += String(chunk);
      return true;
    }) as typeof process.stderr.write;
    process.env.AGENT_BRIDGE_USAGE_DIR = migrationDir;
    migrated = usageReport({ group_by: "day", ...range });
  } finally {
    process.stderr.write = originalMigrationWrite;
  }
  assert.match(migrationStderr, /imported 3 rows/);
  assert.match(migrationStderr, /skipped 1 lines/);
  assert.match(migrationStderr, /renamed 2 files/);
  assert.equal(migrated.skipped_lines, 0);
  assert.equal(migrated.total.runs, 3);
  for (const name of ["2026-12.jsonl", "2026-12-extra.jsonl"]) {
    assert.equal(fs.existsSync(path.join(migrationDir, name)), false);
    const importedFiles = fs.readdirSync(migrationDir).filter((file) => file.startsWith(`${name}.imported-`));
    assert.equal(importedFiles.length, 1);
    assert.equal(fs.existsSync(path.join(migrationDir, `${name}.imported`)), false);
  }
  const importedCount = readLines(migrationDir).length;
  assert.equal(importedCount, 3);
  const secondOpen = usageReport({ group_by: "day", ...range });
  assert.equal(secondOpen.total.runs, 3);
  assert.equal(readLines(migrationDir).length, importedCount);
  console.log("ok  JSONL migration imports valid rows, counts corrupt lines, and renames files uniquely");

  // FIX-1: a source file can reappear; duplicates are ignored and the new row is imported.
  const reappearingRecord = {
    ...migrationExtra,
    run_id: "migration-reappearing",
    input: 777,
    processed: 788,
    output: 99,
  };
  fs.writeFileSync(path.join(migrationDir, "2026-12.jsonl"), `${JSON.stringify(migrationSource[0])}\n${JSON.stringify(reappearingRecord)}\n`);
  closeUsageDatabase();
  const reopened = usageReport({ group_by: "run", from: "2026-12-20", to: "2026-12-22" });
  assert.equal(reopened.total.runs, 4);
  assert.equal(row(reopened, "migration-reappearing").processed, 788);
  assert.equal(readLines(migrationDir).length, 4);
  assert.equal(fs.readdirSync(migrationDir).filter((file) => file.startsWith("2026-12.jsonl.imported-")).length, 2);
  console.log("ok  reappearing JSONL is imported again without duplicate rows");

  // FIX-1: a rename failure is diagnosed after commit and does not make the open fail.
  const renameDir = path.join(usageRoot, "rename-failure");
  const renameRecord = { ...migrationSource[0], run_id: "rename-failure", input: 456, processed: 467 };
  fs.mkdirSync(renameDir, { recursive: true });
  fs.writeFileSync(path.join(renameDir, "rename.jsonl"), `${JSON.stringify(renameRecord)}\n`);
  const originalRename = fs.renameSync;
  let renameStderr = "";
  let renameReport: ReturnType<typeof usageReport>;
  try {
    fs.renameSync = (() => { throw new Error("rename fixture failed"); }) as typeof fs.renameSync;
    process.stderr.write = ((chunk: unknown) => {
      renameStderr += String(chunk);
      return true;
    }) as typeof process.stderr.write;
    process.env.AGENT_BRIDGE_USAGE_DIR = renameDir;
    renameReport = usageReport({ group_by: "day", from: "2026-12-20", to: "2026-12-21" });
  } finally {
    fs.renameSync = originalRename;
    process.stderr.write = originalMigrationWrite;
  }
  assert.equal(renameReport.total.runs, 1);
  assert.match(renameStderr, /usage migration failed for rename\.jsonl/);
  assert.match(renameStderr, /rename fixture failed/);
  assert.equal(fs.existsSync(path.join(renameDir, "rename.jsonl")), true);
  recordUsage({
    run_id: "after-rename-failure", backend: "pi", access: "read", status: "done",
    started_at: sunday, ended_at: sunday + 10, usage: { calls: 1, input: 12, output: 3 },
  });
  const afterRename = readLines(renameDir);
  assert.equal(afterRename.length, 2);
  assert.ok(afterRename.some((line) => line.run_id === "after-rename-failure" && line.input === 12));
  console.log("ok  failed migration rename is logged and the ledger still records");

  // FIX-1: a second connection waits for a lock holder instead of losing its write.
  const busyDir = path.join(usageRoot, "busy-timeout");
  process.env.AGENT_BRIDGE_USAGE_DIR = busyDir;
  const busyBase = {
    run_id: "busy-run", backend: "pi", access: "read" as const, status: "done" as const,
    started_at: sunday, ended_at: sunday + 10,
  };
  recordUsage({ ...busyBase, usage: { calls: 1, input: 999, output: 99 } });
  closeUsageDatabase();
  const busyDbFile = path.join(busyDir, "usage.sqlite");
  const lockScript = `
    const { DatabaseSync } = require("node:sqlite");
    const db = new DatabaseSync(process.argv[1], { timeout: 2000 });
    db.exec("BEGIN IMMEDIATE");
    console.log("locked");
    setTimeout(() => { db.exec("COMMIT"); db.close(); }, 250);
  `;
  const lockChild = spawn(process.execPath, ["-e", lockScript, busyDbFile], { stdio: ["ignore", "pipe", "pipe"] });
  const lockExit = new Promise<number | null>((resolve) => lockChild.once("exit", resolve));
  let lockStderr = "";
  lockChild.stderr.on("data", (chunk) => { lockStderr += String(chunk); });
  await new Promise<void>((resolve, reject) => {
    let output = "";
    lockChild.stdout.on("data", (chunk) => {
      output += String(chunk);
      if (output.includes("locked")) resolve();
    });
    lockChild.once("error", reject);
    lockChild.once("exit", (code) => { if (!output.includes("locked")) reject(new Error(`lock holder exited ${code}: ${lockStderr}`)); });
  });
  const busyStarted = Date.now();
  recordUsage({ ...busyBase, usage: { calls: 2, input: 123, output: 45 } });
  const busyWait = Date.now() - busyStarted;
  const lockExitCode = await lockExit;
  assert.equal(lockExitCode, 0, lockStderr);
  const busyRows = readLines(busyDir);
  assert.equal(busyRows.length, 1);
  assert.equal(busyRows[0].input, 123);
  assert.equal(busyRows[0].output, 45);
  assert.ok(busyWait >= 100, `write did not wait for the lock: ${busyWait}ms`);
  console.log("ok  SQLite busy timeout waits for a competing transaction and preserves the write");

  // The stored calendar columns use the timestamp's own offset and ISO Monday weeks.
  const basicRows = readLines(basicDir);
  const sundayRow = basicRows.find((line) => line.run_id === "run-pi-a");
  const mondayRow = basicRows.find((line) => line.run_id === "run-claude-b");
  assert.equal(sundayRow.day, "2026-12-20");
  assert.equal(sundayRow.week, "2026-W51");
  assert.equal(mondayRow.day, "2026-12-21");
  assert.equal(mondayRow.week, "2026-W52");
  console.log("ok  SQLite day/week columns use timestamp offset and ISO Monday weeks");

  // INSERT OR REPLACE keeps one row and the latest value for a repeated run id.
  const replaceDir = path.join(usageRoot, "replace");
  process.env.AGENT_BRIDGE_USAGE_DIR = replaceDir;
  const replaceBase = {
    run_id: "replace-run", backend: "pi", model: "pi/replace", access: "read" as const, status: "done" as const,
    started_at: sunday, ended_at: sunday + 10,
  };
  recordUsage({ ...replaceBase, usage: { calls: 1, input: 10, cacheWrite: 2, output: 3 } });
  recordUsage({ ...replaceBase, ended_at: sunday + 20, usage: { calls: 2, input: 20, cacheWrite: 4, output: 5 } });
  const replacedRows = readLines(replaceDir);
  assert.equal(replacedRows.length, 1);
  assert.equal(replacedRows[0].input, 20);
  assert.equal(replacedRows[0].processed, 24);
  assert.equal(replacedRows[0].wall_ms, 20);
  console.log("ok  repeated run_id uses INSERT OR REPLACE and keeps one current row");

  // FIX-1: a newer schema version is left untouched and its diagnostic is emitted only once.
  const versionDir = path.join(usageRoot, "schema-version");
  writeLines(versionDir, [oldLine]);
  const versionDb = openTestDb(versionDir);
  versionDb.exec("PRAGMA user_version = 7");
  versionDb.close();
  process.env.AGENT_BRIDGE_USAGE_DIR = versionDir;
  let versionStderr = "";
  try {
    process.stderr.write = ((chunk: unknown) => {
      versionStderr += String(chunk);
      return true;
    }) as typeof process.stderr.write;
    usageReport({ group_by: "day", from: "2000-01-01", to: "2000-01-01" });
    closeUsageDatabase();
    usageReport({ group_by: "day", from: "2000-01-01", to: "2000-01-01" });
  } finally {
    process.stderr.write = originalMigrationWrite;
    closeUsageDatabase();
  }
  const finalVersionDb = openTestDb(versionDir);
  const finalVersion = finalVersionDb.prepare("PRAGMA user_version").get().user_version;
  finalVersionDb.close();
  assert.equal(finalVersion, 7);
  assert.equal((versionStderr.match(/newer than supported/g) ?? []).length, 1);
  console.log("ok  newer SQLite schema version is preserved and logged once");

  // The warning filter is narrow: it suppresses only Node's exact SQLite experimental warning.
  const observedWarnings: Error[] = [];
  const warningListener = (warning: Error) => observedWarnings.push(warning);
  process.on("warning", warningListener);
  try {
    process.emitWarning("SQLite is an experimental feature and might change at any time", { type: "ExperimentalWarning" });
    process.emitWarning("ordinary usage warning", { type: "Warning" });
    await new Promise((resolve) => setImmediate(resolve));
  } finally {
    process.off("warning", warningListener);
  }
  assert.ok(observedWarnings.some((warning) => warning.message === "ordinary usage warning"));
  assert.equal(observedWarnings.some((warning) => warning.message.includes("SQLite is an experimental feature")), false);
  console.log("ok  SQLite warning filter leaves other warnings untouched");

  // FIX-1: whitespace-only caller labels fall back to the bridge session.
  const emptyCallerDir = path.join(usageRoot, "empty-caller");
  writeLines(emptyCallerDir, [oldLine]);
  process.env.AGENT_BRIDGE_USAGE_DIR = emptyCallerDir;
  const oldCaller = recordUsage({
    run_id: "old-empty-caller", backend: "pi", model: "pi/old", caller_session: "old-caller",
    access: "read", status: "done", started_at: at(24), ended_at: at(24) + 1, usage: { calls: 1, input: 1 },
  });
  const emptyCaller = recordUsage({
    run_id: "empty-caller", backend: "pi", model: "pi/empty", caller_session: "   ",
    access: "read", status: "done", started_at: at(25), ended_at: at(25) + 1, usage: { calls: 1, input: 2 },
  });
  assert.notEqual(oldCaller.caller_session, emptyCaller.caller_session);
  assert.equal(emptyCaller.caller_session, BRIDGE_SESSION);
  const emptyCallerReport = usageReport({
    group_by: "caller_session", from: "2026-12-25", to: "2026-12-25", caller_session: BRIDGE_SESSION,
  });
  assert.deepEqual(emptyCallerReport.rows.map((r) => r.key), [BRIDGE_SESSION]);
  assert.equal(emptyCallerReport.total.runs, 1);
  console.log("ok  empty caller_session uses BRIDGE_SESSION");

  // FIX-1: a rejected synchronous backend run is logged with zero usage and the same error result.
  const syncErrorDir = path.join(usageRoot, "sync-error");
  writeLines(syncErrorDir, [{ ...oldLine, run_id: "old-sync-error" }]);
  process.env.AGENT_BRIDGE_USAGE_DIR = syncErrorDir;
  const handlers = new Map<string, (args: any) => Promise<any>>();
  registerAgentTools({
    tool(name: string, ...args: any[]) {
      handlers.set(name, args.at(-1));
    },
  } as any);
  const ask = handlers.get("agent_ask");
  assert.ok(ask);
  const previousDepth = process.env.AGENT_BRIDGE_DEPTH;
  let syncErrorResult: any;
  const syncErrorAt = Date.parse("2026-12-26T12:00:00.000Z");
  try {
    process.env.AGENT_BRIDGE_DEPTH = "1";
    Date.now = () => syncErrorAt;
    syncErrorResult = await ask({
      prompt: "throw before the child starts", backend: "claude", workspace: tmp, access: "read", caller_session: "sync-error-chat",
    });
  } finally {
    Date.now = realNow;
    if (previousDepth === undefined) delete process.env.AGENT_BRIDGE_DEPTH;
    else process.env.AGENT_BRIDGE_DEPTH = previousDepth;
  }
  assert.ok(syncErrorResult);
  assert.equal(syncErrorResult.isError, true);
  assert.match(syncErrorResult.content[0].text, /=== AGENT ERROR ===/);
  const syncErrorLines = readLines(syncErrorDir);
  assert.equal(syncErrorLines.length, 2);
  const syncError = syncErrorLines.find((line) => line.run_id !== "old-sync-error");
  assert.ok(syncError);
  assert.notEqual(syncError.run_id, "old-sync-error");
  assert.equal(syncError.status, "error");
  assert.equal(syncError.caller_session, "sync-error-chat");
  assert.equal(syncError.started_at, iso(syncErrorAt));
  assert.equal(syncError.ended_at, iso(syncErrorAt));
  assert.equal(syncError.wall_ms, 0);
  for (const key of ["calls", "input", "cache_read", "cache_write", "output", "processed", "context_peak", "prefill_ms", "generate_ms", "timed_calls", "processed_timed", "output_timed"]) {
    assert.equal(syncError[key], 0, key);
  }
  assert.equal(syncError.cost_usd, null);
  console.log("ok  throwing synchronous run records error with zero usage and returns the error");

  // 6) A ledger path that is a file must not prevent finish/cancel.
  const failureFile = path.join(tmp, "usage-is-a-file");
  fs.writeFileSync(failureFile, "not a directory");
  process.env.AGENT_BRIDGE_USAGE_DIR = failureFile;
  let failureRun: InstanceType<typeof AgentRun>;
  let stderr = "";
  const originalWrite = process.stderr.write;
  try {
    failureRun = new AgentRun("pi", tmp, "read", "write failure fixture", { model: "pi/failure" });
    (failureRun as any).persist = () => {};
    (failureRun as any).logHeartbeatLine = () => {};
    process.stderr.write = ((chunk: unknown) => {
      stderr += String(chunk);
      return true;
    }) as typeof process.stderr.write;
    failureRun.cancel();
    assert.equal(failureRun.isFinished(), true);
  } finally {
    process.stderr.write = originalWrite;
  }
  assert.match(stderr, /usage write failed/);
  console.log("ok  ledger write failure goes to stderr and the run still finishes");

  console.log("usage test passed");
} finally {
  closeUsageDatabase();
  fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}
