import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { MCP_VERSION } from "./version.js";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const dist = path.join(root, "dist", "server.js");
const srcDir = path.join(root, "src");

function newestMtimeInDir(dir: string): number {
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

function needsBuild(): boolean {
  if (!existsSync(dist)) return true;
  return newestMtimeInDir(srcDir) > statSync(dist).mtimeMs;
}

export function maybeRebuildSync(): void {
  if (!needsBuild()) {
    process.stderr.write(`[cursor-agent-mcp] v${MCP_VERSION} dist up to date\n`);
    return;
  }
  process.stderr.write(`[cursor-agent-mcp] v${MCP_VERSION} src changed — running build…\n`);
  execFileSync("npm", ["run", "build"], { cwd: root, stdio: "inherit", shell: true });
}
