import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

/** agents.config.json beside package.json (AGENT_BRIDGE_CONFIG: another file), read on every call. */
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

export interface BackendConfig {
  enabled: boolean;
  note?: string;
  bin?: string;
  node?: string;
  model?: string;
  thinking?: string;
  timeoutMs?: number;
  readTimeoutMs?: number;
  editTimeoutMs?: number;
  editPermissionMode?: string;
  allowedTools?: string[];
  readTools?: string;
  extraArgs?: string[];
  /** Max parallel runs of this backend (default 1: one at a time); re-read on every acquire. */
  maxConcurrent?: number;
}

export interface AgentsConfig {
  defaultBackend: string;
  backends: Record<string, BackendConfig>;
}

const DEFAULTS: AgentsConfig = {
  defaultBackend: "pi",
  backends: {
    cursor: { enabled: false },
    claude: { enabled: true, bin: "claude", editPermissionMode: "acceptEdits" },
    pi: { enabled: true, bin: "pi", model: "llama-local/qwen3.8-flash-next", thinking: "medium" },
  },
};

export function configPath(): string {
  return process.env.AGENT_BRIDGE_CONFIG?.trim() || path.join(ROOT, "agents.config.json");
}

/** The file's settings over the defaults; a file that cannot be read is an error (never silently "all on"). */
export function loadAgentsConfig(): AgentsConfig {
  const file = configPath();
  if (!fs.existsSync(file)) return DEFAULTS;
  let raw: Partial<AgentsConfig>;
  try {
    raw = JSON.parse(fs.readFileSync(file, "utf8")) as Partial<AgentsConfig>;
  } catch (error) {
    throw new Error(`${file}: not valid JSON (${error instanceof Error ? error.message : String(error)})`);
  }
  const backends: Record<string, BackendConfig> = {};
  for (const id of new Set([...Object.keys(DEFAULTS.backends), ...Object.keys(raw.backends ?? {})])) {
    backends[id] = { ...(DEFAULTS.backends[id] ?? { enabled: false }), ...(raw.backends?.[id] ?? {}) };
  }
  return { defaultBackend: raw.defaultBackend?.trim() || DEFAULTS.defaultBackend, backends };
}

/** A run's time limit: the call's own, else the backend's for its access (read 10 min, edit 2 h by default). */
export function timeoutFor(id: string, access: "read" | "edit", override?: number): number {
  if (override && override > 0) return override;
  const cfg = backendConfig(id);
  const own = access === "edit" ? cfg.editTimeoutMs : cfg.readTimeoutMs;
  return own ?? cfg.timeoutMs ?? (access === "edit" ? 7_200_000 : 600_000);
}

export function backendConfig(id: string): BackendConfig {
  return loadAgentsConfig().backends[id] ?? { enabled: false };
}
