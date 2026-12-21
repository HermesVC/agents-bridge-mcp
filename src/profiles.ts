import fs from "node:fs";
import path from "node:path";
import { backendConfig, configPath, ROOT, type BackendConfig, type ProfilesConfig } from "./backends/agents-config.js";
import { resolvePiModel } from "./backends/pi-model.js";
import { backendIds } from "./backends/registry.js";

export interface ResolvedProfile {
  backend: string;
  model: string | null;
  profile: string;
  file: string;
  text: string;
  matchedRule: string | null;
}

export interface SafeProfile {
  profile: string | null;
  profile_error?: string;
}

function invalidProfiles(what: string): Error {
  return new Error(`invalid profiles config in ${configPath()}: ${what}`);
}

function validatedProfiles(cfg: BackendConfig): ProfilesConfig | null {
  const raw = cfg.profiles as unknown;
  if (raw === undefined) return null;
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
    throw invalidProfiles("profiles must be an object");
  }

  const value = raw as Record<string, unknown>;
  if (typeof value.dir !== "string") throw invalidProfiles("profiles.dir must be a string");
  if (!Array.isArray(value.rules)) throw invalidProfiles("profiles.rules must be an array");
  for (let index = 0; index < value.rules.length; index++) {
    const rule = value.rules[index];
    if (rule === null || typeof rule !== "object" || Array.isArray(rule)) {
      throw invalidProfiles(`profiles.rules[${index}] must be an object`);
    }
    const entry = rule as Record<string, unknown>;
    if (typeof entry.match !== "string" || entry.match.trim().length === 0) {
      throw invalidProfiles(`profiles.rules[${index}].match must be a non-empty string`);
    }
    if (typeof entry.profile !== "string" || entry.profile.trim().length === 0) {
      throw invalidProfiles(`profiles.rules[${index}].profile must be a non-empty string`);
    }
    if (entry.maxConcurrent !== undefined && !(Number.isInteger(entry.maxConcurrent) && (entry.maxConcurrent as number) >= 1)) {
      throw invalidProfiles(`profiles.rules[${index}].maxConcurrent must be a positive integer`);
    }
  }
  if (typeof value.default !== "string") throw invalidProfiles("profiles.default must be a string");
  return value as unknown as ProfilesConfig;
}

function checkBackend(backendId: string): string {
  const id = backendId.trim();
  if (!backendIds().includes(id)) {
    throw new Error(`unknown backend "${id}" (known: ${backendIds().join(", ")})`);
  }
  return id;
}

/** Resolve a profile synchronously from an already resolved model; never performs HTTP. */
export function profileForModel(backendId: string, model: string | null): ResolvedProfile | null {
  const id = checkBackend(backendId);
  const cfg = backendConfig(id);
  const profiles = validatedProfiles(cfg);
  if (!profiles) return null;

  // Non-pi backends have no auto-detection: their configured model is the available model.
  const configuredModel = id === "pi" ? null : cfg.model?.trim() || null;
  const resolvedModel = model?.trim() || configuredModel;
  const matched = resolvedModel
    ? profiles.rules.find((rule) => resolvedModel.toLowerCase().includes(rule.match.toLowerCase()))
    : undefined;
  const profile = matched?.profile ?? profiles.default;
  const file = path.join(path.resolve(ROOT, profiles.dir), `${profile}.md`);

  let text: string;
  try {
    text = fs.readFileSync(file, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      throw new Error(`profile file not found: ${file}`);
    }
    throw error;
  }

  return { backend: id, model: resolvedModel, profile, file, text, matchedRule: matched?.match ?? null };
}

/** Resolve the model as the run tools do, then read its profile; only this path may throw for bad profiles. */
export async function resolveProfile(backendId: string, modelOverride?: string): Promise<ResolvedProfile | null> {
  const id = checkBackend(backendId);
  let model: string | null;
  if (id === "pi") {
    const resolved = await resolvePiModel(modelOverride);
    model = resolved.model?.trim() || null;
  } else {
    model = modelOverride?.trim() || backendConfig(id).model?.trim() || null;
  }
  return profileForModel(id, model);
}

/** Profile lookup for run/health callers: profile errors are data, never a reason to fail the caller. */
export function safeProfile(backendId: string, model: string | null): SafeProfile {
  try {
    const resolved = profileForModel(backendId, model);
    return { profile: resolved?.profile ?? null };
  } catch (error) {
    return {
      profile: null,
      profile_error: error instanceof Error ? error.message : String(error),
    };
  }
}
