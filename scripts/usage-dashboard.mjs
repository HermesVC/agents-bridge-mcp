import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const pageFile = path.join(root, "scripts", "usage-dashboard.html");
const libFile = path.join(root, "scripts", "usage-dashboard-lib.mjs");
const usageLibFile = path.join(root, "dist", "usage-lib.js");
const groupByValues = new Set(["day", "week", "caller_session", "bridge_session", "pi_session", "model", "run"]);

class ValidationError extends Error {}

let usageLibPromise;
let closeDashboardDatabase = () => {};

function loadUsageLib() {
  if (!usageLibPromise) {
    usageLibPromise = import("../dist/usage-lib.js").then((lib) => {
      closeDashboardDatabase = lib.closeUsageDatabase;
      return lib;
    });
  }
  return usageLibPromise;
}

function reportOptions(search) {
  const groupBy = search.get("group_by");
  if (!groupByValues.has(groupBy)) {
    throw new ValidationError(`invalid group_by "${groupBy ?? ""}"; expected ${[...groupByValues].join(" | ")}`);
  }
  const options = { group_by: groupBy };
  for (const key of ["from", "to"]) {
    if (search.has(key)) options[key] = search.get(key);
  }
  const backend = search.get("backend");
  if (backend && backend !== "all") {
    if (backend !== "pi" && backend !== "claude") throw new ValidationError(`invalid backend "${backend}"; expected all | pi | claude`);
    options.backend = backend;
  }
  if (search.has("caller_session")) options.caller_session = search.get("caller_session");
  if (search.has("model")) options.model = search.get("model");
  const excluded = search.getAll("exclude_model");
  if (excluded.length) options.exclude_models = excluded;
  if (search.has("limit")) {
    const raw = search.get("limit");
    if (!/^\d+$/.test(raw ?? "") || !Number.isSafeInteger(Number(raw))) throw new ValidationError("limit must be a non-negative integer");
    options.limit = Number(raw);
  }
  return options;
}

function sendJson(response, status, value) {
  response.statusCode = status;
  response.setHeader("content-type", "application/json; charset=utf-8");
  response.setHeader("cache-control", "no-store");
  response.end(JSON.stringify(value));
}

function isValidationError(error) {
  if (error instanceof ValidationError) return true;
  const message = error instanceof Error ? error.message : String(error);
  // usageReport uses ordinary Errors for its public date validation; SQLite errors stay operational.
  return /^invalid usage date |^usage from date /.test(message);
}

function hostAllowed(request) {
  const port = request.socket.localPort;
  const host = request.headers.host;
  return host === `127.0.0.1:${port}` || host === `localhost:${port}`;
}

export function createUsageDashboardServer() {
  const page = fs.readFileSync(pageFile, "utf8");
  const dashboardLib = fs.readFileSync(libFile, "utf8");
  return http.createServer(async (request, response) => {
    // The Host check must run before routing so DNS rebinding cannot reach even static assets.
    if (!hostAllowed(request)) {
      response.statusCode = 403;
      response.end("forbidden");
      return;
    }
    if (request.method !== "GET") {
      response.statusCode = 405;
      response.setHeader("allow", "GET");
      response.end("method not allowed");
      return;
    }
    const url = new URL(request.url ?? "/", "http://127.0.0.1");
    if (url.pathname === "/") {
      response.statusCode = 200;
      response.setHeader("content-type", "text/html; charset=utf-8");
      response.setHeader("cache-control", "no-store");
      response.end(page);
      return;
    }
    if (url.pathname === "/lib.mjs") {
      response.statusCode = 200;
      response.setHeader("content-type", "text/javascript; charset=utf-8");
      response.setHeader("cache-control", "no-store");
      response.end(dashboardLib);
      return;
    }
    if (url.pathname !== "/api/usage") {
      response.statusCode = 404;
      response.end("not found");
      return;
    }
    try {
      const { usageReport } = await loadUsageLib();
      sendJson(response, 200, usageReport(reportOptions(url.searchParams)));
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      sendJson(response, isValidationError(error) ? 400 : 503, { error: message.slice(0, 200) });
    }
  });
}

async function main() {
  if (!fs.existsSync(usageLibFile)) {
    console.error("run npm run build first");
    process.exit(1);
  }
  await loadUsageLib();
  const rawPort = process.env.AGENT_BRIDGE_DASHBOARD_PORT?.trim() || "8097";
  const port = Number(rawPort);
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error(`invalid dashboard port: ${rawPort}`);
  const server = createUsageDashboardServer();
  server.listen(port, "127.0.0.1", () => {
    const address = server.address();
    const actualPort = typeof address === "object" && address ? address.port : port;
    console.log(`Usage dashboard: http://127.0.0.1:${actualPort}/`);
  });
  let stopping = false;
  const stop = () => {
    if (stopping) return;
    stopping = true;
    server.close(() => {
      closeDashboardDatabase();
      process.exit(0);
    });
    setTimeout(() => {
      closeDashboardDatabase();
      process.exit(1);
    }, 2000).unref();
  };
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  main().catch((error) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  });
}
