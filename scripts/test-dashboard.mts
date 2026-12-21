// Dashboard HTTP checks with a temporary SQLite ledger. Run: npx tsx scripts/test-dashboard.mts
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "agent-bridge-dashboard-"));
const usageDir = path.join(tmp, "usage");
const configFile = path.join(tmp, "agents.config.json");
process.env.TZ = "UTC";
process.env.AGENT_BRIDGE_USAGE_DIR = usageDir;
process.env.AGENT_BRIDGE_CONFIG = configFile;
delete process.env.AGENT_BRIDGE_DEPTH;
fs.writeFileSync(configFile, JSON.stringify({
  defaultBackend: "pi",
  backends: {
    pi: { enabled: true, bin: "pi" },
    claude: { enabled: true, bin: "claude" },
  },
}));

function statusWithHost(url: string, host: string): Promise<number> {
  return new Promise((resolve, reject) => {
    const request = http.request(url, { headers: { host } }, (response) => {
      response.resume();
      response.on("end", () => resolve(response.statusCode ?? 0));
    });
    request.on("error", reject);
    request.end();
  });
}

let server: import("node:http").Server | undefined;
let closeDashboardDatabase = () => {};
try {
  const { closeUsageDatabase, recordUsage, usageReport } = await import("../src/usage.js");
  const piAt = Date.parse("2026-12-20T12:00:00.000Z");
  const claudeAt = Date.parse("2026-12-21T12:00:00.000Z");
  // Replace differently valued old rows so every expected dashboard value has a distinct prior seed.
  for (const runId of ["dash-pi", "dash-claude"]) {
    recordUsage({
      run_id: runId, backend: "pi", model: "old/model", caller_session: "old-chat", pi_session: "old-pi",
      access: "edit", status: "error", started_at: piAt - 100000, ended_at: piAt - 99000,
      usage: { calls: 99, input: 999, cacheRead: 99, cacheWrite: 99, output: 999 },
    });
  }
  recordUsage({
    run_id: "dash-pi", backend: "pi", model: "pi/dashboard", caller_session: "chat-a", pi_session: "pi-a",
    access: "read", status: "done", started_at: piAt, ended_at: piAt + 1234,
    usage: { calls: 1, input: 100, cacheRead: 7, cacheWrite: 11, output: 13 },
    prefill_ms: 40, generate_ms: 60, timed_calls: 1, processed_timed: 111, output_timed: 13,
  });
  recordUsage({
    run_id: "dash-claude", backend: "claude", model: "claude/dashboard", caller_session: "chat-b",
    access: "edit", status: "done", started_at: claudeAt, ended_at: claudeAt + 2345,
    usage: { num_turns: 2, input_tokens: 200, cache_read_input_tokens: 17, cache_creation_input_tokens: 19, output_tokens: 23, total_cost_usd: 0.45 },
  });
  const expected = usageReport({ group_by: "day", from: "2026-12-20", to: "2026-12-21" });
  closeUsageDatabase();

  const { createUsageDashboardServer } = await import("../scripts/usage-dashboard.mjs");
  ({ closeUsageDatabase: closeDashboardDatabase } = await import("../dist/usage-lib.js"));
  server = createUsageDashboardServer();
  await new Promise<void>((resolve) => server!.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  assert.ok(address && typeof address === "object");
  assert.equal(address.address, "127.0.0.1");
  const base = `http://127.0.0.1:${address.port}`;

  const pageResponse = await fetch(`${base}/`);
  assert.equal(pageResponse.status, 200);
  assert.match(pageResponse.headers.get("content-type") ?? "", /text\/html/);
  const page = await pageResponse.text();
  assert.match(page, /Agent usage dashboard/);
  assert.doesNotMatch(page, /https?:\/\//);
  const dashboardLibResponse = await fetch(`${base}/lib.mjs`);
  assert.equal(dashboardLibResponse.status, 200);
  assert.match(dashboardLibResponse.headers.get("content-type") ?? "", /javascript/);
  const dashboardLib = await dashboardLibResponse.text();
  assert.match(dashboardLib, /assignSeriesSlots/);
  assert.match(dashboardLib, /niceTicks/);
  assert.doesNotMatch(dashboardLib, /https?:\/\//);
  console.log("ok  dashboard page and shared module are self-contained");

  const apiResponse = await fetch(`${base}/api/usage?group_by=day&from=2026-12-20&to=2026-12-21`);
  assert.equal(apiResponse.status, 200);
  assert.deepEqual(await apiResponse.json(), expected);
  console.log("ok  dashboard API returns the same day report as usageReport");

  const narrowResponse = await fetch(`${base}/api/usage?group_by=day&from=2026-12-20&to=2026-12-20`);
  const narrow = await narrowResponse.json();
  assert.deepEqual(narrow.rows.map((row: { key: string }) => row.key), ["2026-12-20"]);
  assert.equal(narrow.total.runs, 1);
  console.log("ok  dashboard API applies inclusive from/to filters");

  const badResponse = await fetch(`${base}/api/usage?group_by=not-a-group`);
  assert.equal(badResponse.status, 400);
  assert.match(await badResponse.text(), /group_by/);
  console.log("ok  invalid dashboard group_by returns 400 with a message");

  const badDateResponse = await fetch(`${base}/api/usage?group_by=day&from=not-a-date`);
  assert.equal(badDateResponse.status, 400);
  assert.match(await badDateResponse.text(), /invalid usage date/);
  console.log("ok  invalid dashboard dates return 400");

  const localhostHostStatus = await statusWithHost(`${base}/`, `localhost:${address.port}`);
  assert.equal(localhostHostStatus, 200);
  const forbiddenStatus = await statusWithHost(`${base}/api/usage?group_by=day`, "rebinding.example");
  assert.equal(forbiddenStatus, 403);
  const foreignPortStatus = await statusWithHost(`${base}/`, "127.0.0.1:1");
  assert.equal(foreignPortStatus, 403);
  const noHostStatus = await new Promise<number>((resolve, reject) => {
    // A raw HTTP/1.0 request is the only way to send no Host header at all.
    const socket = net.connect(address.port, "127.0.0.1", () => socket.end("GET / HTTP/1.0\r\n\r\n"));
    let text = "";
    socket.on("data", (chunk) => { text += chunk.toString("latin1"); });
    socket.on("end", () => resolve(Number(/^HTTP\/1\.[01] (\d+)/.exec(text)?.[1] ?? 0)));
    socket.on("error", reject);
  });
  assert.equal(noHostStatus, 403);
  console.log("ok  dashboard Host guard allows loopback names and rejects other hosts");

  const originalUsageDir = process.env.AGENT_BRIDGE_USAGE_DIR;
  const blockedUsageFile = path.join(tmp, "usage-is-a-file");
  try {
    closeDashboardDatabase();
    fs.writeFileSync(blockedUsageFile, "not a directory");
    process.env.AGENT_BRIDGE_USAGE_DIR = blockedUsageFile;
    const unavailableResponse = await fetch(`${base}/api/usage?group_by=day`);
    assert.equal(unavailableResponse.status, 503);
    assert.match((await unavailableResponse.json()).error, /./);
  } finally {
    process.env.AGENT_BRIDGE_USAGE_DIR = originalUsageDir;
    closeDashboardDatabase();
  }
  console.log("ok  operational dashboard errors return 503");
} finally {
  if (server) {
    await new Promise<void>((resolve) => {
      server!.close(() => resolve());
      server!.closeAllConnections();
    });
  }
  closeDashboardDatabase();
  const { closeUsageDatabase } = await import("../src/usage.js");
  closeUsageDatabase();
  fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}
