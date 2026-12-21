import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

/** Repository root from either src/backends (tsx) or dist (the bundle). */
export const ROOT = (() => {
  let dir = path.dirname(fileURLToPath(import.meta.url));
  while (true) {
    if (fs.existsSync(path.join(dir, "package.json"))) return dir;
    const parent = path.dirname(dir);
    if (parent === dir) return path.resolve(dir, "..");
    dir = parent;
  }
})();

export interface ProfileRule {
  match: string;
  profile: string;
  /** Parallel runs this model can take (its server's slots); overrides the backend's maxConcurrent. */
  maxConcurrent?: number;
}

export interface ProfilesConfig {
  dir: string;
  rules: ProfileRule[];
  default: string;
}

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
  /** Work-profile files and model matching rules; absent means this backend has no profile. */
  profiles?: ProfilesConfig;
}

/**
 * The bridge's own periodic status report (heartbeat): pure observation, no model call. Every
 * `intervalMinutes` each active run gets a report - the last `toolsCount` tool calls (name, args,
 * duration) and the last `textChars` characters of the model's text - so the planning agent can tell
 * that work continues and spot a looping model or a stuck agent.
 */
export interface HeartbeatConfig {
  enabled?: boolean;
  intervalMinutes?: number;
  toolsCount?: number;
  textChars?: number;
}

export interface AgentsConfig {
  defaultBackend: string;
  backends: Record<string, BackendConfig>;
  heartbeat?: HeartbeatConfig;
}

const DEFAULTS: AgentsConfig = {
  defaultBackend: "pi",
  backends: {
    cursor: { enabled: false },
    claude: { enabled: true, bin: "claude", editPermissionMode: "acceptEdits" },
    pi: { enabled: true, bin: "pi", model: "llama-local/qwen3.8-flash-next", thinking: "medium" },
  },
  heartbeat: { enabled: true, intervalMinutes: 10, toolsCount: 3, textChars: 200 },
};

const DEFAULT_HEARTBEAT: Required<HeartbeatConfig> = {
  enabled: true,
  intervalMinutes: 10,
  toolsCount: 3,
  textChars: 200,
};

export interface ResolvedHeartbeat {
  enabled: boolean;
  intervalMs: number;
  toolsCount: number;
  textChars: number;
}

function positiveNumber(value: unknown, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : fallback;
}

/** The heartbeat settings with defaults filled in and values sanitized; re-read on every use (the file can change). */
export function heartbeatConfig(): ResolvedHeartbeat {
  const hb = loadAgentsConfig().heartbeat ?? {};
  return {
    enabled: hb.enabled !== false,
    intervalMs: Math.round(positiveNumber(hb.intervalMinutes, DEFAULT_HEARTBEAT.intervalMinutes) * 60_000),
    toolsCount: Math.floor(positiveNumber(hb.toolsCount, DEFAULT_HEARTBEAT.toolsCount)),
    textChars: Math.floor(positiveNumber(hb.textChars, DEFAULT_HEARTBEAT.textChars)),
  };
}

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
  return {
    defaultBackend: raw.defaultBackend?.trim() || DEFAULTS.defaultBackend,
    backends,
    heartbeat: { ...DEFAULT_HEARTBEAT, ...(raw.heartbeat ?? {}) },
  };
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

/**
 * The per-model run limit: the maxConcurrent of the first profiles rule matching this model (the same
 * case-insensitive substring match the work profiles use), when that rule sets a valid one; undefined otherwise,
 * so the caller keeps the backend's own limit. Lenient on purpose: the limit check must never throw on a broken
 * profiles block (profiles.ts reports such a block).
 */
export function modelMaxConcurrent(id: string, model: string | null | undefined): number | undefined {
  if (!model) return undefined;
  const rules = backendConfig(id).profiles?.rules;
  if (!Array.isArray(rules)) return undefined;
  const lower = model.toLowerCase();
  const rule = rules.find((r) => typeof r?.match === "string" && r.match.trim() !== "" && lower.includes(r.match.toLowerCase()));
  const value = rule?.maxConcurrent;
  return typeof value === "number" && Number.isFinite(value) && value >= 1 ? Math.floor(value) : undefined;
}
