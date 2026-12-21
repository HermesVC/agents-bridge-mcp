// Check for the per-model run limit (profiles.rules[].maxConcurrent). Run: npx tsx scripts/test-model-limit.mts
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "bridge-model-limit-"));
const cfgFile = path.join(tmp, "agents.config.json");
function writeCfg(backendMax: number, rules: unknown[]) {
  const pi = { enabled: true, bin: "pi", maxConcurrent: backendMax, profiles: { dir: "profiles", rules, default: "default" } };
  fs.writeFileSync(cfgFile, JSON.stringify({ defaultBackend: "pi", backends: { pi } }));
}
Object.assign(globalThis.process.env, { AGENT_BRIDGE_CONFIG: cfgFile });
delete globalThis.process.env.AGENT_BRIDGE_DEPTH;

const child = (await import("../src/backends/child.ts")) as any;
const { acquire, release, maxConcurrent, noteModel, BackendBusyError } = child;
const profiles = (await import("../src/profiles.ts")) as any;

let failed = 0;
function check(name: string, cond: boolean, extra = "") {
  console.log(`${cond ? "PASS" : "FAIL"}  ${name}${extra ? "  " + extra : ""}`);
  if (!cond) failed++;
}

const rules = [
  { match: "nemochonk", profile: "mistral-5-nano", maxConcurrent: 1 },
  { match: "qwen4", profile: "qwen4", maxConcurrent: 2 },
  { match: "plain", profile: "plain" },
];
writeCfg(3, rules);

// Before any model is known the backend's own limit applies.
check("no model noted yet: the backend limit", maxConcurrent("pi") === 3, `got ${maxConcurrent("pi")}`);

noteModel("pi", "nemochonk-8095/nemochonk-nano");
check("Mistral model: its rule limit 1", maxConcurrent("pi") === 1, `got ${maxConcurrent("pi")}`);

noteModel("pi", "llama-local/Qwen4-35B-A3B");
check("Qwen 4 model (any case): its rule limit 2", maxConcurrent("pi") === 2, `got ${maxConcurrent("pi")}`);

// Two runs fit, the third is refused with the busy error.
acquire("pi");
acquire("pi");
let busy = false;
try {
  acquire("pi");
} catch (e) {
  busy = e instanceof BackendBusyError;
}
check("Qwen 4: a third parallel run is refused", busy);
release("pi");
release("pi");

noteModel("pi", "llama-local/plain-model");
check("a matching rule without maxConcurrent keeps the backend limit", maxConcurrent("pi") === 3, `got ${maxConcurrent("pi")}`);

noteModel("pi", "llama-local/unknown-model");
check("no matching rule: the backend limit", maxConcurrent("pi") === 3, `got ${maxConcurrent("pi")}`);

noteModel("pi", undefined);
check("an undefined model does not reset the last known one", maxConcurrent("pi") === 3, `got ${maxConcurrent("pi")}`);

// A broken limit never breaks the limit check; the profiles validation reports it.
writeCfg(3, [{ match: "nemochonk", profile: "mistral-5-nano", maxConcurrent: 0 }]);
noteModel("pi", "nemochonk-8095/nemochonk-nano");
check("an invalid rule limit falls back to the backend limit", maxConcurrent("pi") === 3, `got ${maxConcurrent("pi")}`);
let invalid = "";
try {
  profiles.profileForModel("pi", "nemochonk-8095/nemochonk-nano");
} catch (e) {
  invalid = e instanceof Error ? e.message : String(e);
}
check("the profiles validation names the bad maxConcurrent", invalid.includes("maxConcurrent must be a positive integer"), invalid);

console.log(failed ? `\n${failed} FAILED` : "\nALL PASS");
process.exit(failed ? 1 : 0);
