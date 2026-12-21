import fs from "node:fs";
import { randomUUID } from "node:crypto";
import { execa } from "execa";
import { backendConfig, timeoutFor } from "./agents-config.js";
import { resolvePiModel } from "./pi-model.js";
import { isBusy, runChild, tail } from "./child.js";
import type { AgentBackend, AgentHealth, AgentRunOptions, AgentRunResult } from "./types.js";

/** Pi with the local model: `pi -p --mode json --no-session`, the prompt on stdin, the workspace as its cwd. */
const ID = "pi";

/** node + cli.js where bin is the bundle (no pi.cmd -> cmd chain on Windows), else bin as a command. */
function command(): { cmd: string; prefix: string[] } {
  const cfg = backendConfig(ID);
  const bin = cfg.bin || "pi";
  if (bin.endsWith(".js")) return { cmd: cfg.node || process.execPath, prefix: [bin] };
  return { cmd: bin, prefix: [] };
}

/** The session a run keeps: none (one-off), a new id for "new", or the id it continues. */
function sessionOf(options: AgentRunOptions): string | undefined {
  const s = options.session?.trim();
  if (!s) return undefined;
  return s === "new" ? randomUUID() : s;
}

function args(options: AgentRunOptions, session: string | undefined, model: string | undefined): string[] {
  const cfg = backendConfig(ID);
  // (a kept session is Pi's own session file, by id, in its usual place for the workspace - `pi --session <id>`
  //  opens it in the terminal UI too)
  const a = ["-p", "--mode", "json", ...(session ? ["--session-id", session] : ["--no-session"])];
  if (model) a.push("--model", model);
  if (cfg.thinking?.trim()) a.push("--thinking", cfg.thinking.trim());
  if (options.access === "read") {
    // (read-only: the reading tools alone, and no MCP servers - an MCP tool may write)
    a.push("--tools", cfg.readTools || "read,grep,find,ls", "--no-mcp");
  }
  return [...a, ...(cfg.extraArgs ?? []), "Do the task given above."];
}

interface PiMessage {
  role?: string;
  content?: unknown;
  stopReason?: string;
  usage?: Record<string, unknown>;
  model?: string;
  errorMessage?: string;
}

function textOf(message: PiMessage | undefined): string {
  if (!message || !Array.isArray(message.content)) return typeof message?.content === "string" ? message.content : "";
  return message.content
    .filter((b): b is { type: string; text: string } => !!b && (b as { type?: string }).type === "text")
    .map((b) => b.text)
    .join("\n")
    .trim();
}

/** The JSONL stream: the last assistant message is the answer; usage summed over the assistant messages. */
function parse(stdout: string): { text: string; sessionId?: string; usage: Record<string, number>; error?: string; model?: string } {
  let sessionId: string | undefined;
  let last: PiMessage | undefined;
  const usage: Record<string, number> = {};
  let error: string | undefined;
  for (const raw of stdout.split("\n")) {
    const line = raw.replace(/\r$/, "").trim();
    if (!line.startsWith("{")) continue;
    let rec: { type?: string; id?: string; message?: PiMessage; assistantMessageEvent?: { type?: string; error?: unknown } };
    try {
      rec = JSON.parse(line);
    } catch {
      continue;
    }
    if (rec.type === "session" && rec.id) sessionId = rec.id;
    if (rec.type === "message_end" && rec.message?.role === "assistant") {
      last = rec.message;
      // A message's usage is that one model call's: its input is the whole context so far (mostly cache reads), so
      // the sum over a run's calls counts the same context once per step.  Kept: the calls, the largest context one
      // call saw (what the window holds), the output generated, and the sum (prompt tokens processed in all).
      const u = rec.message.usage ?? {};
      const num = (k: string) => (typeof u[k] === "number" ? (u[k] as number) : 0);
      const ctx = num("input") + num("cacheRead") + num("cacheWrite");
      usage.calls = (usage.calls ?? 0) + 1;
      usage.context_peak = Math.max(usage.context_peak ?? 0, ctx);
      usage.input = (usage.input ?? 0) + num("input");
      usage.cacheRead = (usage.cacheRead ?? 0) + num("cacheRead");
      usage.cacheWrite = (usage.cacheWrite ?? 0) + num("cacheWrite");
      usage.output = (usage.output ?? 0) + num("output");
      // Keep the old aggregate for existing result logs; the usage ledger maps the raw fields separately.
      usage.prompt_processed_sum = (usage.prompt_processed_sum ?? 0) + ctx;
      if (rec.message.stopReason === "error") error = rec.message.errorMessage || "the model's stream ended in an error";
    }
  }
  return { text: textOf(last), sessionId, usage, error, model: last?.model };
}

export const piBackend: AgentBackend = {
  id: ID,
  description: "Pi with the local model (llama-local): the token-saving mode",
  async run(options: AgentRunOptions): Promise<AgentRunResult> {
    const { cmd, prefix } = command();
    const session = sessionOf(options);
    const resolved = await resolvePiModel(options.model);
    const r = await runChild(ID, cmd, [...prefix, ...args(options, session, resolved.model)], {
      cwd: options.workspace,
      input: options.prompt,
      timeoutMs: timeoutFor(ID, options.access, options.timeoutMs),
    });
    const p = parse(r.stdout);
    const ok = !r.timedOut && r.exitCode === 0 && !p.error && !!p.text;
    return {
      ok,
      backend: ID,
      text: p.text,
      exitCode: r.exitCode,
      elapsedMs: r.elapsedMs,
      timedOut: r.timedOut,
      error: ok ? undefined : r.error ?? p.error ?? (p.text ? `pi exited with ${r.exitCode}` : "pi: no assistant answer in its JSON stream"),
      sessionId: session ? p.sessionId || session : undefined,
      model: p.model || resolved.model || undefined,
      usage: p.usage,
      stderrTail: ok ? undefined : tail(r.stderr || r.stdout),
    };
  },
  async health(): Promise<AgentHealth> {
    const cfg = backendConfig(ID);
    const resolved = await resolvePiModel();
    const base = { backend: ID, enabled: cfg.enabled, busy: isBusy(ID), model: resolved.model };
    const { cmd, prefix } = command();
    if (prefix[0] && !fs.existsSync(prefix[0])) return { ...base, ok: false, detail: `no ${prefix[0]}` };
    try {
      const v = await execa(cmd, [...prefix, "--version"], { timeout: 30_000, reject: false, windowsHide: true });
      const version = String(v.stdout ?? "").trim();
      return {
        ...base,
        ok: v.exitCode === 0,
        version,
        detail: v.exitCode === 0
          ? `model ${resolved.model ?? "(Pi's default)"} (${resolved.source}${resolved.served ? ", server serves " + resolved.served : ""}${resolved.error ? "; " + resolved.error : ""})`
          : tail(String(v.stderr ?? "")),
      };
    } catch (error) {
      return { ...base, ok: false, detail: error instanceof Error ? error.message : String(error) };
    }
  },
};
