import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { backendConfig, type BackendConfig } from "./agents-config.js";
import { noteModel } from "./child.js";

/**
 * Which model the pi backend runs with. A config `model` of "auto" asks the model server
 * (GET <serverUrl>/models, OpenAI format) which model it serves, then maps that id onto a
 * provider of Pi's own registry (~/.pi/agent/models.json) so Pi can be started with
 * `--model provider/<served id>`. Never throws: anything it cannot resolve falls back to
 * the config's `fallbackModel`, or to Pi's own default when that is not set either.
 */

export interface PiModelResolution {
  model?: string;              // "provider/id" for Pi's --model; undefined = let Pi use its own default
  source: "override" | "config" | "auto" | "fallback";
  served?: string;             // the id the server reported, when it answered
  serverUrl?: string;
  error?: string;              // why auto-detection did not find a model
}

/** The pi backend's extra settings (agents.config.json) - not in BackendConfig, so read here. */
interface PiModelConfig {
  serverUrl?: string;
  piModelsPath?: string;
  preferProviderSuffix?: string;
  fallbackModel?: string;
}

/** Pi's own model registry: { providers: { [name]: { baseUrl, models: [{ id }] } } }. */
interface PiModelsRegistry {
  providers?: Record<string, { baseUrl?: unknown; models?: Array<{ id?: unknown }> }>;
}

const SERVER_TIMEOUT_MS = 3000;

export async function resolvePiModel(override?: string): Promise<PiModelResolution> {
  const resolved = await resolveUnnoted(override);
  // The server's own model (not a per-call override) sets the per-model run limit of the backend.
  if (resolved.source !== "override") noteModel("pi", resolved.model);
  return resolved;
}

async function resolveUnnoted(override?: string): Promise<PiModelResolution> {
  try {
    const cfg = backendConfig("pi") as BackendConfig & PiModelConfig;   // (read on every call: the file may change under us)
    const serverUrl = (cfg.serverUrl ?? "").trim() || "http://127.0.0.1:8095/v1";
    const piModelsPath = (cfg.piModelsPath ?? "").trim() || path.join(os.homedir(), ".pi", "agent", "models.json");
    const preferProviderSuffix = cfg.preferProviderSuffix ?? "-sub";
    const fallback = (cfg.fallbackModel ?? "").trim() || undefined;

    const called = (override ?? "").trim();
    if (called) return { model: called, source: "override" };
    const configured = (cfg.model ?? "").trim();
    if (!configured) return { source: "config" };   // (nothing set: Pi's own default)
    if (configured !== "auto") return { model: configured, source: "config" };

    // "auto": what the server serves, mapped onto a provider of Pi's own registry
    let served: string | undefined;
    try {
      const want = normalizeUrl(serverUrl);
      const res = await fetch(serverUrl.replace(/\/+$/, "") + "/models", { signal: AbortSignal.timeout(SERVER_TIMEOUT_MS) });
      if (!res.ok) throw new Error(`the model server answered HTTP ${res.status}`);
      const body = (await res.json()) as { data?: Array<{ id?: unknown }> } | null | undefined;
      const id = body?.data?.[0]?.id;
      served = typeof id === "string" && id ? id : undefined;
      if (!served) throw new Error("the model server's /models has no model id");

      const candidates: string[] = [];
      for (const [name, provider] of Object.entries(readRegistry(piModelsPath).providers ?? {})) {
        const baseUrl = provider?.baseUrl;
        if (typeof baseUrl !== "string" || !sameUrl(baseUrl, want)) continue;
        if ((provider.models ?? []).some((m) => m?.id === served)) candidates.push(name);
      }
      if (!candidates.length) {
        return { model: fallback, source: "fallback", served, serverUrl, error: `no provider in Pi's models file lists ${served} on this server` };
      }
      const preferred = preferProviderSuffix ? candidates.find((n) => n.endsWith(preferProviderSuffix)) : undefined;
      const provider = preferred ?? candidates[0];
      return { model: `${provider}/${served}`, source: "auto", served, serverUrl };
    } catch (error) {
      return { model: fallback, source: "fallback", served, serverUrl, error: shortReason(error) };
    }
  } catch (error) {
    return { model: undefined, source: "fallback", error: shortReason(error) };
  }
}

/** The one form a server URL can take here: protocol and host lower-cased (localhost -> 127.0.0.1), port kept,
 *  path without a trailing "/". */
function normalizeUrl(raw: string): string {
  const u = new URL(raw);
  const host = u.hostname === "localhost" ? "127.0.0.1" : u.hostname.toLowerCase();
  return `${u.protocol.toLowerCase()}${host}${u.port ? `:${u.port}` : ""}${u.pathname.replace(/\/+$/, "")}`;
}

function sameUrl(a: string, want: string): boolean {
  try {
    return normalizeUrl(a) === want;
  } catch {
    return false;
  }
}

function readRegistry(file: string): PiModelsRegistry {
  let raw: string;
  try {
    raw = fs.readFileSync(file, "utf8");
  } catch {
    throw new Error(`no Pi models file at ${file}`);
  }
  try {
    return JSON.parse(raw.replace(/^﻿/, "")) as PiModelsRegistry;   // (a BOM from an editor would break JSON.parse)
  } catch {
    throw new Error(`Pi models file ${file} is not valid JSON`);
  }
}

function shortReason(error: unknown): string {
  let text: string;
  if (error instanceof Error) {
    if (error.name === "TimeoutError" || error.name === "AbortError") return `the model server did not answer within ${SERVER_TIMEOUT_MS / 1000} s`;
    const cause = (error as { cause?: unknown }).cause;
    text = cause instanceof Error && cause.message ? `${error.message}: ${cause.message}` : error.message || error.name;
  } else {
    text = String(error);
  }
  return text.length > 160 ? text.slice(0, 160) + "…" : text;
}
