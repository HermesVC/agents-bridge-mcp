// Work-profile resolution without a real model or agent. Run: npx tsx scripts/test-profiles.mts
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "bridge-profiles-"));
const profileDir = path.join(tmp, "profiles");
fs.mkdirSync(profileDir);
const cfgFile = path.join(tmp, "agents.config.json");
const modelsFile = path.join(tmp, "models.json");
process.env.AGENT_BRIDGE_CONFIG = cfgFile;

let served = "unmatched-model";
const server = http.createServer((req, res) => {
  if (req.url === "/v1/models") {
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify({ object: "list", data: [{ id: served, object: "model" }] }));
  } else {
    res.statusCode = 404;
    res.end("not found");
  }
});
await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
const port = (server.address() as { port: number }).port;
const base = `http://127.0.0.1:${port}/v1`;

const texts: Record<string, string> = {
  default: "default profile text\n",
  "mistral-5-nano": "mistral profile text\n",
  qwen4: "qwen profile text\n",
  first: "first matching rule\n",
  second: "second matching rule\n",
  editable: "profile before edit\n",
};
// Use real, distinct old text before installing each expected fixture; no sentinel values are needed.
for (const [id, expected] of Object.entries(texts)) {
  const file = path.join(profileDir, `${id}.md`);
  fs.writeFileSync(file, `previous ${id} profile text\n`);
  fs.writeFileSync(file, expected);
}

function writeModels() {
  const ids = ["nemochonk-nano", "Qwen4-35B-A3B", "some-other-model", "editable-model"];
  fs.writeFileSync(
    modelsFile,
    JSON.stringify({
      providers: {
        "p-test": {
          baseUrl: base,
          models: ids.map((id) => ({ id, name: id, contextWindow: 1000 })),
        },
      },
    }),
  );
}
writeModels();

function writeCfg(pi: Record<string, unknown>, extraBackends: Record<string, unknown> = {}) {
  fs.writeFileSync(
    cfgFile,
    JSON.stringify({ defaultBackend: "pi", backends: { pi: { enabled: true, bin: "pi", ...pi }, ...extraBackends } }),
  );
}

const common = { serverUrl: base, piModelsPath: modelsFile, preferProviderSuffix: "" };
const profiles = {
  dir: path.relative(root, profileDir),
  rules: [
    { match: "nemochonk", profile: "mistral-5-nano" },
    { match: "mistral", profile: "mistral-5-nano" },
    { match: "qwen4", profile: "qwen4" },
  ],
  default: "default",
};

const { resolveProfile, profileForModel, safeProfile } = await import("../src/profiles.ts");
type Profile = Awaited<ReturnType<typeof resolveProfile>>;
type SafeProfile = ReturnType<typeof safeProfile>;
let failed = 0;
function check(name: string, cond: boolean, extra = "") {
  console.log(`${cond ? "PASS" : "FAIL"}  ${name}${extra ? "  " + extra : ""}`);
  if (!cond) failed++;
}
const show = (value: unknown) => JSON.stringify(value);
const callProfile = (backend = "pi", model?: string): Promise<Profile> => resolveProfile(backend, model);

function captureErrorMessage(fn: () => unknown): string {
  try {
    fn();
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
  return "no error was thrown";
}
async function captureAsyncErrorMessage(fn: () => Promise<unknown>): Promise<string> {
  try {
    await fn();
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
  return "no error was thrown";
}
function safeCall(backend: string, model: string | null): SafeProfile | string {
  try {
    return safeProfile(backend, model);
  } catch (error) {
    return `safeProfile threw: ${error instanceof Error ? error.message : String(error)}`;
  }
}

try {
  // 1. served id nemochonk-nano -> mistral-5-nano, first matching rule and current file text
  served = "nemochonk-nano";
  writeCfg({ ...common, model: "auto", profiles });
  let result = await callProfile();
  check(
    "1 nemochonk-nano selects mistral-5-nano and reads its text",
    result?.profile === "mistral-5-nano" &&
      result.matchedRule === "nemochonk" &&
      result.model === "p-test/nemochonk-nano" &&
      result.file === path.join(profileDir, "mistral-5-nano.md") &&
      result.text === texts["mistral-5-nano"],
    show(result),
  );

  // 2. matching ignores case in both the served id and the rule
  served = "Qwen4-35B-A3B";
  result = await callProfile();
  check(
    "2 Qwen4-35B-A3B selects qwen4 case-insensitively",
    result?.profile === "qwen4" && result.matchedRule === "qwen4" && result.text === texts.qwen4,
    show(result),
  );

  // 3. no rule matches -> default, with no matched rule
  served = "some-other-model";
  result = await callProfile();
  check(
    "3 some-other-model selects default",
    result?.profile === "default" && result.matchedRule === null && result.text === texts.default,
    show(result),
  );

  // 4. two rules match -> the first one wins
  served = "nemochonk-nano";
  writeCfg({
    ...common,
    model: "auto",
    profiles: {
      ...profiles,
      rules: [
        { match: "nemochonk", profile: "first" },
        { match: "nano", profile: "second" },
      ],
    },
  });
  result = await callProfile();
  check(
    "4 two matching rules use the first",
    result?.profile === "first" && result.matchedRule === "nemochonk" && result.text === texts.first,
    show(result),
  );

  // 5. server down and no fallback -> no model -> default
  writeCfg({ ...common, model: "auto", serverUrl: "http://127.0.0.1:1/v1", profiles });
  result = await callProfile();
  check(
    "5 server down without a model selects default",
    result?.profile === "default" && result.model === null && result.matchedRule === null,
    show(result),
  );

  // 6. absent profiles key -> null, without changing the backend config reader
  writeCfg({ ...common, model: "auto" });
  result = await callProfile();
  check("6 profiles absent returns null", result === null, show(result));

  // 7. a rule can name a missing profile file; the error must name that absolute path
  served = "nemochonk-nano";
  writeCfg({
    ...common,
    model: "auto",
    profiles: { ...profiles, rules: [{ match: "nemochonk", profile: "missing" }] },
  });
  let errorMessage = "no error was thrown";
  try {
    await callProfile();
  } catch (error) {
    errorMessage = error instanceof Error ? error.message : String(error);
  }
  const missingFile = path.join(profileDir, "missing.md");
  check(
    "7 missing profile file reports its path",
    errorMessage === `profile file not found: ${missingFile}`,
    errorMessage,
  );

  // 8. the file is read on every call, not cached after the first resolution
  served = "editable-model";
  writeCfg({ ...common, model: "auto", profiles: { ...profiles, rules: [{ match: "editable", profile: "editable" }] } });
  result = await callProfile();
  const firstText = result?.text ?? "no text was returned";
  check("8 first read returns the before-edit text", firstText === texts.editable, firstText);
  fs.writeFileSync(path.join(profileDir, "editable.md"), "profile after edit\n");
  result = await callProfile();
  const secondText = result?.text ?? "no text was returned";
  check(
    "8 second call returns the edited text without a rebuild or cache",
    secondText === "profile after edit\n" && secondText !== firstText,
    secondText,
  );

  // A per-run model override must select the profile of the model that run actually uses.
  writeCfg({ ...common, model: "auto", profiles });
  result = await callProfile("pi", "call/Qwen4-35B-A3B");
  check(
    "per-run model override selects its own profile",
    result?.profile === "qwen4" && result.model === "call/Qwen4-35B-A3B" && result.matchedRule === "qwen4",
    show(result),
  );

  // FIX-1: a non-pi backend uses its configured model and does not need the pi model server.
  writeCfg(
    { ...common, model: "auto" },
    { claude: { enabled: true, bin: "claude", model: "Configured/Qwen4-35B-A3B", profiles } },
  );
  result = await callProfile("claude");
  check(
    "non-pi backend uses its configured model",
    result?.profile === "qwen4" && result.model === "Configured/Qwen4-35B-A3B" && result.matchedRule === "qwen4",
    show(result),
  );

  const unknownMessage = await captureAsyncErrorMessage(() => callProfile("not-a-backend"));
  check("unknown backend throws", unknownMessage.includes('unknown backend "not-a-backend"'), unknownMessage);

  // FIX-1: malformed blocks throw from profileForModel and are contained by safeProfile.
  const malformed: Array<{ name: string; value: Record<string, unknown> }> = [
    { name: "missing rules", value: { dir: profiles.dir, default: "default" } },
    { name: "rule without match", value: { ...profiles, rules: [{ profile: "default" }] } },
    { name: "dir is not a string", value: { ...profiles, dir: 42 } },
  ];
  for (const item of malformed) {
    writeCfg({ ...common, model: "fixed/model", profiles: item.value });
    const prefix = `invalid profiles config in ${cfgFile}:`;
    const message = captureErrorMessage(() => profileForModel("pi", "fixed/model"));
    check(
      `${item.name}: profileForModel reports invalid profiles config`,
      message.startsWith(prefix),
      message,
    );
    const safe = safeCall("pi", "fixed/model");
    check(
      `${item.name}: safeProfile returns profile_error`,
      typeof safe !== "string" &&
        safe.profile === null &&
        !!safe.profile_error &&
        safe.profile_error.startsWith(prefix),
      show(safe),
    );
  }

  // A missing file is also contained by safeProfile, with the absolute path in profile_error.
  writeCfg({
    ...common,
    model: "fixed/model",
    profiles: { ...profiles, rules: [{ match: "fixed", profile: "missing" }] },
  });
  const safeMissing = safeCall("pi", "fixed/model");
  check(
    "safeProfile missing file returns its path in profile_error",
    typeof safeMissing !== "string" &&
      safeMissing.profile === null &&
      safeMissing.profile_error === `profile file not found: ${missingFile}`,
    show(safeMissing),
  );

  // scripts/test-mcp-stdio.mjs has no in-process tool-call helper, so MCP-layer calls are not tested here.
  console.log("SKIP  agent_profile and agent_health through MCP: no in-process tool-call helper in test-mcp-stdio.mjs");
} finally {
  server.close();
  fs.rmSync(tmp, { recursive: true, force: true });
}

console.log(failed ? `\n${failed} FAILED` : "\nALL PASS");
process.exit(failed ? 1 : 0);
