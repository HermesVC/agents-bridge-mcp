import { backendConfig, loadAgentsConfig } from "./agents-config.js";
import { claudeBackend } from "./claude.js";
import { cursorBackend } from "./cursor.js";
import { piBackend } from "./pi.js";
import type { AgentBackend } from "./types.js";

/** Every backend this server knows; whether one may run is agents.config.json's `enabled`. */
const BACKENDS = new Map<string, AgentBackend>([
  [cursorBackend.id, cursorBackend],
  [claudeBackend.id, claudeBackend],
  [piBackend.id, piBackend],
]);

export function backendIds(): string[] {
  return [...BACKENDS.keys()];
}

export class BackendDisabledError extends Error {
  constructor(id: string, note?: string) {
    super(`backend "${id}" is disabled in agents.config.json${note ? ` (${note})` : ""}`);
    this.name = "BackendDisabledError";
  }
}

/** The backend to run: the one asked for, else the config's default; unknown or disabled is an error. */
export function resolveBackend(id?: string): AgentBackend {
  const key = id?.trim() || loadAgentsConfig().defaultBackend;
  const backend = BACKENDS.get(key);
  if (!backend) throw new Error(`unknown backend "${key}" (known: ${backendIds().join(", ")})`);
  const cfg = backendConfig(key);
  if (!cfg.enabled) throw new BackendDisabledError(key, cfg.note);
  return backend;
}

export function allBackends(): AgentBackend[] {
  return [...BACKENDS.values()];
}
