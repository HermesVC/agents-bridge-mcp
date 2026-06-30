import fs from "node:fs";
import os from "node:os";
import path from "node:path";

/** Resolve Cursor CLI `agent` when OpenCode MCP has minimal PATH (no cursor-agent dir). */
export function resolveAgentBin(configured?: string): string {
  const fromEnv = configured?.trim();
  if (fromEnv && (fromEnv.includes(path.sep) || fromEnv.includes("/"))) {
    if (fs.existsSync(fromEnv)) return fromEnv;
  }

  if (fromEnv && fromEnv !== "agent") {
    return fromEnv;
  }

  if (process.platform === "win32") {
    const localAppData = process.env.LOCALAPPDATA || path.join(os.homedir(), "AppData", "Local");
    const candidates = [
      path.join(localAppData, "cursor-agent", "agent.cmd"),
      path.join(localAppData, "cursor-agent", "cursor-agent.cmd"),
    ];
    for (const candidate of candidates) {
      if (fs.existsSync(candidate)) return candidate;
    }
  }

  return fromEnv || "agent";
}

export function agentPathHint(): string {
  if (process.platform === "win32") {
    const localAppData = process.env.LOCALAPPDATA || path.join(os.homedir(), "AppData", "Local");
    return path.join(localAppData, "cursor-agent", "agent.cmd");
  }
  return "agent (in PATH)";
}
