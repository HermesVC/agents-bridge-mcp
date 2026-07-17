import { spawn } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const childScript = path.join(root, "scripts", "test-mcp-stdio-child.mjs");

const child = spawn("npx", ["tsx", childScript], {
  cwd: root,
  stdio: ["pipe", "pipe", "inherit"],
  shell: true,
  windowsHide: true,
});

child.stdin.write('{"jsonrpc":"2.0","method":"notifications/initialized"}\n');
child.stdin.write('{"jsonrpc":"2.0","method":"tools/call","id":1}\n');

let out = "";
child.stdout.on("data", (chunk) => {
  out += chunk.toString();
});

const done = await new Promise((resolve, reject) => {
  const timer = setTimeout(() => {
    child.kill("SIGTERM");
    reject(new Error("timeout 60s — agent hung with MCP-style stdin on parent"));
  }, 60_000);

  child.on("close", (code) => {
    clearTimeout(timer);
    resolve({ code, out: out.trim() });
  });
  child.on("error", reject);
});

console.log(JSON.stringify(done, null, 2));
const parsed = (() => {
  try {
    return JSON.parse(done.out.split("\n").find((line) => line.startsWith("{")) ?? "{}");
  } catch {
    return {};
  }
})();
if (done.code !== 0 || parsed.exit !== 0 || (parsed.ms ?? 0) > 45_000) {
  process.exit(1);
}
