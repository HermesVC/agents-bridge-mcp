// Check for task B (Pi model auto-detection). Run: npx tsx scripts/test-pi-model.mts
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "bridge-model-"));
const cfgFile = path.join(tmp, "agents.config.json");
const modelsFile = path.join(tmp, "models.json");
process.env.AGENT_BRIDGE_CONFIG = cfgFile;

let served = "srv-model-x";
let hits = 0;
const server = http.createServer((req, res) => {
  hits++;
  if (req.url === "/v1/models") {
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify({ object: "list", data: [{ id: served, object: "model" }] }));
  } else {
    res.statusCode = 404;
    res.end("not found");
  }
});
await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
const port = (server.address() as { port: number }).port;
const base = `http://127.0.0.1:${port}/v1`;

function writeModels() {
  const model = (id: string) => ({ id, name: id, contextWindow: 1000 });
  fs.writeFileSync(
    modelsFile,
    JSON.stringify({
      providers: {
        other: { baseUrl: "http://127.0.0.1:1/v1", models: [model("srv-model-x")] },
        "p-main": { baseUrl: `http://localhost:${port}/v1/`, models: [model("srv-model-x"), model("strata-like")] },
        "p-main-sub": { baseUrl: base, models: [model("srv-model-x")] },
      },
    }),
  );
}
function writeCfg(pi: Record<string, unknown>) {
  fs.writeFileSync(cfgFile, JSON.stringify({ defaultBackend: "pi", backends: { pi: { enabled: true, bin: "pi", ...pi } } }));
}
writeModels();

const mod = await import("../src/backends/pi-model.ts");
const resolvePiModel = (mod as any).resolvePiModel as (override?: string) => Promise<{ model?: string; source: string; served?: string; error?: string }>;

let failed = 0;
function check(name: string, cond: boolean, extra = "") {
  console.log(`${cond ? "PASS" : "FAIL"}  ${name}${extra ? "  " + extra : ""}`);
  if (!cond) failed++;
}
const show = (r: unknown) => JSON.stringify(r);

check("exports resolvePiModel", typeof resolvePiModel === "function");

const common = { serverUrl: base, piModelsPath: modelsFile, fallbackModel: "fb/model" };

// 1. auto + preferred suffix "-sub" (the default)
writeCfg({ ...common, model: "auto" });
let r = await resolvePiModel();
check("auto picks the -sub provider by default", r.model === "p-main-sub/srv-model-x" && r.source === "auto" && r.served === "srv-model-x", show(r));

// 2. auto without a preferred suffix: the provider whose baseUrl matches (localhost == 127.0.0.1, trailing slash ignored), not "other"
writeCfg({ ...common, model: "auto", preferProviderSuffix: "" });
r = await resolvePiModel();
check("auto, no suffix: a provider on this server (not 'other')", r.model === "p-main/srv-model-x" || r.model === "p-main-sub/srv-model-x", show(r));
check("auto, no suffix: prefers the provider without a suffix (p-main)", r.model === "p-main/srv-model-x", show(r));

// 3. served id that no provider of this server lists -> fallback
served = "unknown-id";
writeCfg({ ...common, model: "auto" });
r = await resolvePiModel();
check("unknown served id -> fallbackModel", r.model === "fb/model" && r.source === "fallback" && r.served === "unknown-id", show(r));
served = "srv-model-x";

// 4. server down -> fallback quickly, with an error text
writeCfg({ ...common, model: "auto", serverUrl: "http://127.0.0.1:1/v1" });
const t0 = Date.now();
r = await resolvePiModel();
const ms = Date.now() - t0;
check("server down -> fallbackModel with error", r.model === "fb/model" && r.source === "fallback" && !!r.error, show(r));
check("server down answered within 5 s", ms < 5000, `${ms} ms`);

// 5. no fallback configured and nothing found -> model undefined (Pi's own default)
writeCfg({ model: "auto", serverUrl: "http://127.0.0.1:1/v1", piModelsPath: modelsFile });
r = await resolvePiModel();
check("no fallback -> model undefined", r.model === undefined && r.source === "fallback", show(r));

// 6. a fixed model in the config is used as is, without asking the server
writeCfg({ ...common, model: "fixed/model-1" });
hits = 0;
r = await resolvePiModel();
check("fixed model used as is, source config", r.model === "fixed/model-1" && r.source === "config", show(r));
check("fixed model: no HTTP request made", hits === 0, `hits ${hits}`);

// 7. a per-call override wins over everything, without asking the server
writeCfg({ ...common, model: "auto" });
hits = 0;
r = await resolvePiModel("call/override");
check("per-call override wins, source override", r.model === "call/override" && r.source === "override", show(r));
check("override: no HTTP request made", hits === 0, `hits ${hits}`);

// 8. missing models.json -> fallback, not a crash
writeCfg({ ...common, model: "auto", piModelsPath: path.join(tmp, "nope.json") });
r = await resolvePiModel();
check("missing Pi models.json -> fallback", r.model === "fb/model" && r.source === "fallback", show(r));

server.close();
fs.rmSync(tmp, { recursive: true, force: true });
console.log(failed ? `\n${failed} FAILED` : "\nALL PASS");
process.exit(failed ? 1 : 0);
