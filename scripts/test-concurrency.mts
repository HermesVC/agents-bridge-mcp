// Check for task A (per-backend maxConcurrent). Run: npx tsx scripts/test-concurrency.mts
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "bridge-conc-"));
const cfgFile = path.join(tmp, "agents.config.json");
function writeCfg(piMax: unknown, claudeMax?: unknown) {
  const pi: Record<string, unknown> = { enabled: true, bin: "pi" };
  if (piMax !== undefined) pi.maxConcurrent = piMax;
  const claude: Record<string, unknown> = { enabled: true, bin: "claude" };
  if (claudeMax !== undefined) claude.maxConcurrent = claudeMax;
  fs.writeFileSync(cfgFile, JSON.stringify({ defaultBackend: "pi", backends: { pi, claude } }));
}
process.env.AGENT_BRIDGE_CONFIG = cfgFile;
delete process.env.AGENT_BRIDGE_DEPTH;

const child = await import("../src/backends/child.ts");
const { acquire, release, isBusy, runningCount, maxConcurrent, runChild, BackendBusyError } = child as any;

let failed = 0;
function check(name: string, cond: boolean, extra = "") {
  console.log(`${cond ? "PASS" : "FAIL"}  ${name}${extra ? "  " + extra : ""}`);
  if (!cond) failed++;
}
function throwsBusy(fn: () => void): boolean {
  try {
    fn();
    return false;
  } catch (e) {
    return e instanceof BackendBusyError;
  }
}

check("exports runningCount/maxConcurrent", typeof runningCount === "function" && typeof maxConcurrent === "function");

// limit 3 for pi, default (1) for claude
writeCfg(3);
check("maxConcurrent(pi) = 3 from config", maxConcurrent("pi") === 3, `got ${maxConcurrent("pi")}`);
check("maxConcurrent(claude) defaults to 1", maxConcurrent("claude") === 1, `got ${maxConcurrent("claude")}`);
acquire("pi");
acquire("pi");
check("not busy at 2 of 3", isBusy("pi") === false);
acquire("pi");
check("busy at 3 of 3", isBusy("pi") === true);
check("runningCount(pi) = 3", runningCount("pi") === 3, `got ${runningCount("pi")}`);
check("4th acquire throws BackendBusyError", throwsBusy(() => acquire("pi")));
check("count unchanged after refused acquire", runningCount("pi") === 3);
release("pi");
check("after release: count 2, not busy", runningCount("pi") === 2 && isBusy("pi") === false);
acquire("pi");
release("pi");
release("pi");
release("pi");
release("pi"); // one extra release must not go below zero
check("extra release keeps count at 0", runningCount("pi") === 0, `got ${runningCount("pi")}`);

acquire("claude");
check("claude second acquire throws (limit 1)", throwsBusy(() => acquire("claude")));
release("claude");

// bad values fall back to 1
for (const bad of [0, -2, "abc", 2.5, null]) {
  writeCfg(bad);
  const m = maxConcurrent("pi");
  check(`maxConcurrent(pi) with ${JSON.stringify(bad)} -> 1 (2.5 may floor to 2)`, bad === 2.5 ? m === 2 : m === 1, `got ${m}`);
}

// the limit is read on each call (config file edited while running)
writeCfg(2);
check("config re-read: limit 2", maxConcurrent("pi") === 2);

// runChild honours the same limit and releases on finish
const sleeper = [process.execPath, ["-e", "setTimeout(()=>{}, 400)"]] as const;
writeCfg(2);
const both = await Promise.allSettled([
  runChild("pi", sleeper[0], [...sleeper[1]], { cwd: tmp, input: "", timeoutMs: 10_000 }),
  runChild("pi", sleeper[0], [...sleeper[1]], { cwd: tmp, input: "", timeoutMs: 10_000 }),
]);
check("two runChild in parallel with limit 2 both succeed", both.every((r) => r.status === "fulfilled"));
check("count back to 0 after runChild", runningCount("pi") === 0, `got ${runningCount("pi")}`);

writeCfg(1);
const one = await Promise.allSettled([
  runChild("pi", sleeper[0], [...sleeper[1]], { cwd: tmp, input: "", timeoutMs: 10_000 }),
  runChild("pi", sleeper[0], [...sleeper[1]], { cwd: tmp, input: "", timeoutMs: 10_000 }),
]);
const rejected = one.filter((r) => r.status === "rejected") as PromiseRejectedResult[];
check("limit 1: exactly one of two parallel runChild is refused with BackendBusyError",
  rejected.length === 1 && rejected[0].reason instanceof BackendBusyError);
check("busy error message names the limit", rejected.length === 1 && /maxConcurrent/.test(String(rejected[0].reason?.message)));
check("count back to 0 at the end", runningCount("pi") === 0);

fs.rmSync(tmp, { recursive: true, force: true });
console.log(failed ? `\n${failed} FAILED` : "\nALL PASS");
process.exit(failed ? 1 : 0);
