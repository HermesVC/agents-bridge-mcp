import fs from "node:fs";
import path from "node:path";

function envString(name: string, fallback: string): string {
  const value = process.env[name]?.trim();
  return value || fallback;
}

function envInt(name: string, fallback: number): number {
  const raw = process.env[name]?.trim();
  if (!raw) return fallback;
  const parsed = Number.parseInt(raw, 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

export const config = {
  apiKey: envString("CURSOR_API_KEY", ""),
  // Machine-specific: set CURSOR_AGENT_DEFAULT_WORKSPACE in .env (see .env.example).
  defaultWorkspace: envString("CURSOR_AGENT_DEFAULT_WORKSPACE", ""),
  model: envString("CURSOR_AGENT_MODEL", ""),
  timeoutMs: envInt("CURSOR_AGENT_TIMEOUT_MS", 300_000),
  agentBin: envString("CURSOR_AGENT_BIN", "agent"),
} as const;

export function resolveWorkspace(input?: string): string {
  let raw = input?.trim() || config.defaultWorkspace.trim();
  if (!raw) {
    throw new Error(
      "workspace is required — absolute repo path, alias 'vp', or omit for default.",
    );
  }

  const aliases: Record<string, string> = {
    vp: config.defaultWorkspace,
  };
  const alias = aliases[raw.toLowerCase()];
  if (alias) {
    raw = alias;
  }

  const dir = path.resolve(raw);
  if (!fs.existsSync(dir)) {
    throw new Error(`workspace does not exist: ${dir}`);
  }
  if (!fs.statSync(dir).isDirectory()) {
    throw new Error(`workspace is not a directory: ${dir}`);
  }
  return dir;
}
