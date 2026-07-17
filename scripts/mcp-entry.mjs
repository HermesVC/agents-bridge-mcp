/**
 * MCP entry: rebuild when src/ changed, then stdio → dist/server.js
 */
import { spawn, execFileSync } from "node:child_process";
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const dist = path.join(root, "dist", "server.js");
const srcDir = path.join(root, "src");

function readMcpVersion() {
  try {
    const content = readFileSync(path.join(root, "src", "version.ts"), "utf8");
    const match = content.match(/export const MCP_VERSION = "([^"]+)"/);
    if (match?.[1]) {
      return match[1];
    }
  } catch {
    /* fall through */
  }
  try {
    return JSON.parse(readFileSync(path.join(root, "package.json"), "utf8")).version ?? "?";
  } catch {
    return "?";
  }
}

const mcpVersion = readMcpVersion();
process.stderr.write(`[cursor-agent-mcp] v${mcpVersion} starting\n`);

function newestMtimeInDir(dir) {
  let max = 0;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      max = Math.max(max, newestMtimeInDir(full));
    } else if (entry.isFile()) {
      max = Math.max(max, statSync(full).mtimeMs);
    }
  }
  return max;
}

if (!existsSync(dist) || newestMtimeInDir(srcDir) > statSync(dist).mtimeMs) {
  process.stderr.write(`[cursor-agent-mcp] v${mcpVersion} building dist…\n`);
  execFileSync("npm", ["run", "build"], { cwd: root, stdio: "inherit", shell: true });
}

const child = spawn(process.execPath, [dist], {
  cwd: root,
  stdio: "inherit",
  env: process.env,
});

child.on("exit", (code, signal) => {
  process.exit(signal ? 1 : (code ?? 1));
});
