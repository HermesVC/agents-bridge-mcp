import fs from "node:fs";
import { randomUUID } from "node:crypto";
import { execa } from "execa";
import { backendConfig, timeoutFor } from "./agents-config.js";
import { isBusy, runChild, tail } from "./child.js";
import type { AgentBackend, AgentHealth, AgentRunOptions, AgentRunResult } from "./types.js";

/** Claude Code headless: `claude -p --output-format json`, the prompt on stdin, the workspace as its cwd. */
const ID = "claude";

function args(options: AgentRunOptions, fresh: string | undefined): string[] {
  const cfg = backendConfig(ID);
  const a = ["-p", "--output-format", "json"];
  // (no session asked for: nothing kept; "new": a new kept session under our id; an id: continue that one)
  const s = options.session?.trim();
  if (!s) a.push("--no-session-persistence");
  else if (fresh) a.push("--session-id", fresh);
  else a.push("--resume", s);
  const model = options.model?.trim() || cfg.model?.trim();
  if (model) a.push("--model", model);
  if (options.access === "read") {
    a.push("--permission-mode", "plan");   // (plan mode: it reads and answers, it does not edit)
  } else {
    a.push("--permission-mode", cfg.editPermissionMode || "acceptEdits");
    if (cfg.allowedTools?.length) a.push("--allowedTools", ...cfg.allowedTools);
  }
  return [...a, ...(cfg.extraArgs ?? [])];
}

interface ClaudeJson {
  result?: string;
  is_error?: boolean;
  subtype?: string;
  session_id?: string;
  total_cost_usd?: number;
  num_turns?: number;
  usage?: Record<string, unknown>;
  modelUsage?: Record<string, unknown>;
}

/**
 * Prefer an explicitly supplied model, then the configured one, then the model that did the work: modelUsage also
 * lists Claude Code's helper calls (a small model), so the key with the most output tokens wins over the first key.
 */
export function resolveClaudeModel(
  requestedModel: string | undefined,
  configuredModel: string | undefined,
  modelUsage: Record<string, unknown> | undefined,
): string | undefined {
  const explicit = requestedModel?.trim() || configuredModel?.trim();
  if (explicit) return explicit;
  let best: string | undefined;
  let bestOutput = -1;
  for (const [key, value] of Object.entries(modelUsage ?? {})) {
    const output = (value as { outputTokens?: unknown } | null)?.outputTokens;
    const tokens = typeof output === "number" && Number.isFinite(output) ? output : 0;
    if (tokens > bestOutput) {
      best = key;
      bestOutput = tokens;
    }
  }
  return best;
}

function parse(stdout: string): ClaudeJson | null {
  const text = stdout.trim();
  const at = text.lastIndexOf("\n{");   // (the result object is the last JSON on stdout)
  for (const candidate of [text, at >= 0 ? text.slice(at + 1) : ""]) {
    if (!candidate) continue;
    try {
      return JSON.parse(candidate) as ClaudeJson;
    } catch {
      /* try the next */
    }
  }
  return null;
}

export const claudeBackend: AgentBackend = {
  id: ID,
  description: "Claude Code headless (claude -p): the quality mode",
  async run(options: AgentRunOptions): Promise<AgentRunResult> {
    const cfg = backendConfig(ID);
    const fresh = options.session?.trim() === "new" ? randomUUID() : undefined;
    const r = await runChild(ID, cfg.bin || "claude", args(options, fresh), {
      cwd: options.workspace,
      input: options.prompt,
      timeoutMs: timeoutFor(ID, options.access, options.timeoutMs),
    });
    const j = parse(r.stdout);
    const usage: Record<string, number> = {};
    for (const [k, v] of Object.entries(j?.usage ?? {})) if (typeof v === "number") usage[k] = v;
    if (typeof j?.total_cost_usd === "number") usage.total_cost_usd = j.total_cost_usd;
    if (typeof j?.num_turns === "number") usage.num_turns = j.num_turns;
    const ok = !r.timedOut && r.exitCode === 0 && !!j && !j.is_error;
    return {
      ok,
      backend: ID,
      text: j?.result ?? "",
      exitCode: r.exitCode,
      elapsedMs: r.elapsedMs,
      timedOut: r.timedOut,
      // (an error result carries its reason as `result` - "Failed to authenticate: ..." - not as `subtype`)
      error: ok
        ? undefined
        : r.error ?? (j ? `claude: ${(j.is_error && j.result?.trim()) || j.subtype || "error"}` : "claude: no JSON result on stdout"),
      sessionId: options.session?.trim() ? j?.session_id || fresh || options.session.trim() : undefined,
      model: resolveClaudeModel(options.model, cfg.model, j?.modelUsage),
      usage,
      stderrTail: ok ? undefined : tail(r.stderr || r.stdout),
    };
  },
  async health(): Promise<AgentHealth> {
    const cfg = backendConfig(ID);
    const base = { backend: ID, enabled: cfg.enabled, busy: isBusy(ID) };
    const bin = cfg.bin || "claude";
    if (bin.includes("/") && !fs.existsSync(bin)) return { ...base, ok: false, detail: `no ${bin}` };
    try {
      const v = await execa(bin, ["--version"], { timeout: 30_000, reject: false, windowsHide: true });
      const version = String(v.stdout ?? "").trim();
      return { ...base, ok: v.exitCode === 0, version, detail: v.exitCode === 0 ? bin : tail(String(v.stderr ?? "")) };
    } catch (error) {
      return { ...base, ok: false, detail: error instanceof Error ? error.message : String(error) };
    }
  },
};
