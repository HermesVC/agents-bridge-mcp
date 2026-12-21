import type { ChildProcessWithoutNullStreams } from "node:child_process";
// (cross-spawn, as execa uses it: on Windows node's own spawn finds neither npm's .cmd shims on PATH, such as pi.cmd,
//  nor runs them without a shell)
import spawn from "cross-spawn";
import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { backendConfig, heartbeatConfig, timeoutFor, type ResolvedHeartbeat } from "./agents-config.js";
import { resolvePiModel } from "./pi-model.js";
import { acquire, bridgeDepth, killTree, release } from "./child.js";
import type { AgentAccess } from "./types.js";
import { recordUsage, type UsageStatus } from "../usage.js";

/**
 * Background runs (agent_start / agent_status / agent_message / agent_result / agent_cancel).
 *
 * A run's agent is a long-lived process the bridge talks to while it works:
 * - pi: `pi --mode rpc` - JSONL commands (prompt, steer, get_state, abort) and session events;
 * - claude: `claude -p --input-format stream-json --output-format stream-json` - user messages on stdin.
 *
 * The bridge reads the event stream and keeps a ring of what the agent did (thinking, text, tool calls and their
 * results, compaction): agent_status reports it without asking the model anything (the heartbeat), and spots a
 * stall or a loop. agent_message puts a question into the running session (after the current step; held back while
 * the agent compacts) and returns the agent's reply.
 */

const LOG_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "logs", "runs");
const TAIL_CHARS = 4000;            // (the heartbeat's tail: about 1000 tokens)
const RING_CHARS = 32_000;          // (what is kept to make the tail from)
const STALL_MS = 5 * 60_000;        // (no event for this long, outside a compaction or a running tool: "stalled")
const HEARTBEAT_TICK_MS = 10_000;   // (the scheduler's granularity: a due heartbeat is emitted on the next tick)
const TOOL_RECORDS_KEPT = 10;       // (tool calls kept for the heartbeat's "last N" - more than it can show)
const HEARTBEAT_LOG = path.resolve(LOG_DIR, "..", "heartbeats.log");   // (one line per heartbeat across all runs)
const PI_FIRST_TOKEN_MARKERS = new Set([
  "text_start", "text_delta", "thinking_start", "thinking_delta", "toolcall_start", "toolcall_delta", "toolcall_end",
]);

/**
 * The bridge's own periodic report (heartbeat): the model never sees it and nothing is asked of it - the bridge
 * just reads the event stream that already flows from the agent process and snapshots what it observed.
 */
const HEARTBEAT_DISCLAIMER =
  "Automated heartbeat from the agent-bridge process (not from the model, no model call was made): a brief progress " +
  "snapshot - the most recent tool calls and a short sample of the text the agent's model produced - so the planning " +
  "agent can tell that work continues and spot a looping model or a stuck agent. It is not an answer; no reply needed.";

export type RunPhase =
  | "starting" | "thinking" | "writing" | "tool" | "compacting" | "waiting" | "done" | "error" | "cancelled" | "timed_out";

export interface RunOptions {
  model?: string;
  session?: string;
  timeoutMs?: number;
  callerSession?: string;
}

interface Entry {
  at: number;
  kind: "thinking" | "text" | "tool_call" | "tool_result" | "compaction" | "user" | "note";
  text: string;
}

interface ClaudeCallUsage {
  input: number;
  cacheRead: number;
  cacheWrite: number;
  output: number;
}

/** One tool call of the running agent, timed by the bridge itself (the model knows nothing about this). */
interface ToolCallRecord {
  key: string;            // (pi's toolCallId / claude's tool_use id; a generated fallback when the stream has none)
  name: string;
  args: string;           // (truncated at capture: the heartbeat shows commands and arguments, never results)
  startedAt: number;
  durationMs?: number;
  error?: boolean;
  ended: boolean;
}

export interface HeartbeatToolCall {
  tool: string;
  args: string;
  duration_ms: number | null;   // (null while the call is still running)
  running: boolean;
  error?: boolean;
  started_at: string;
}

export interface HeartbeatReport {
  generated_at: string;
  run_id: string;
  backend: string;
  phase: RunPhase;
  elapsed_ms: number;
  since_last_event_ms: number;
  status: "ok" | "attention";
  summary: string;
  disclaimer: string;
  last_tool_calls: HeartbeatToolCall[];
  model_text_tail: string;
  loop_suspect?: string;
  stalled: boolean;
}

interface PendingMessage {
  text: string;
  sentAt?: number;
  delivered: boolean;
  reply?: string;
  resolve?: (reply: string | undefined) => void;
}

export interface RunStatus {
  run_id: string;
  backend: string;
  workspace: string;
  access: AgentAccess;
  session_id?: string;
  phase: RunPhase;
  tool?: string;
  started_at: string;
  elapsed_ms: number;
  since_last_event_ms: number;
  calls: number;
  context_peak: number;
  output_tokens: number;
  tail: string;
  tail_hash: string;
  changed_since_last_status: boolean;
  loop_suspect?: string;
  stalled: boolean;
  queued_messages: number;
  error?: string;
  result_ready: boolean;
}

/** The plain text of a Pi user message: a string, or the text blocks of a content array. */
function userMessageText(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .map((b) => (b && typeof b === "object" && typeof (b as { text?: unknown }).text === "string" ? (b as { text: string }).text : ""))
      .join("\n");
  }
  return shortJson(content, 2000);
}

/** Whitespace-insensitive form for matching a sent message against the echoed one. */
function normalizeForMatch(s: string): string {
  return s.replace(/\s+/g, " ").trim();
}

function shortJson(v: unknown, max = 300): string {
  let s: string;
  try {
    s = typeof v === "string" ? v : JSON.stringify(v);
  } catch {
    s = String(v);
  }
  return s.length > max ? s.slice(0, max) + "…" : s;
}

/** JSONL splitter: records end at LF only (not U+2028 / U+2029, valid inside JSON strings). */
function lineSplitter(onLine: (line: string) => void): (chunk: Buffer) => void {
  let rest = "";
  return (chunk: Buffer) => {
    rest += chunk.toString("utf8");
    let at: number;
    while ((at = rest.indexOf("\n")) >= 0) {
      const line = rest.slice(0, at).replace(/\r$/, "");
      rest = rest.slice(at + 1);
      if (line.trim()) onLine(line);
    }
  };
}

export class AgentRun {
  readonly id = randomUUID();
  readonly startedAt = Date.now();
  phase: RunPhase = "starting";
  tool?: string;
  sessionId?: string;
  error?: string;
  result?: string;
  calls = 0;
  contextPeak = 0;
  outputTokens = 0;
  private inputTokens = 0;
  private cacheReadTokens = 0;
  private cacheWriteTokens = 0;
  private prefillMs = 0;
  private generateMs = 0;
  private timedCalls = 0;
  private processedTimed = 0;
  private outputTimed = 0;
  private costUsd: number | null = null;
  private model: string | null = null;
  private piMessageStart?: number;
  private piMessageFirst?: number;
  private claudeUsageByMessage = new Map<string, ClaudeCallUsage>();
  private claudeAnonymousMessage = 0;
  private lastEventAt = Date.now();
  private ring: Entry[] = [];
  private ringChars = 0;
  private lastStatusHash = "";
  private toolSigs: string[] = [];
  private proc?: ChildProcessWithoutNullStreams;
  private timer?: NodeJS.Timeout;
  private finished = false;
  private compacting = false;
  private outbox: PendingMessage[] = [];      // (questions held back while the agent compacts)
  private awaitingReply: PendingMessage[] = [];
  private lastAssistantText = "";
  private doneWaiters: Array<() => void> = [];
  private claudeResults = 0;
  private claudeSent = 1;                      // (claude: user messages sent - the first is the task)
  private toolRecords: ToolCallRecord[] = [];
  private toolSeq = 0;
  private lastHeartbeatReport?: HeartbeatReport;
  nextHeartbeatAt = 0;                         // (set by start(); the scheduler emits once it passes)

  constructor(
    readonly backend: "pi" | "claude",
    readonly workspace: string,
    readonly access: AgentAccess,
    private readonly prompt: string,
    private readonly opts: RunOptions,
  ) {
    this.model = opts.model?.trim() || null;
  }

  // ---- the event ring and the heartbeat

  private push(kind: Entry["kind"], text: string): void {
    if (!text) return;
    const last = this.ring[this.ring.length - 1];
    if (last && last.kind === kind && (kind === "thinking" || kind === "text")) {
      last.text += text;   // (deltas of one block join one entry)
    } else {
      this.ring.push({ at: Date.now(), kind, text });
    }
    this.ringChars += text.length;
    while (this.ringChars > RING_CHARS && this.ring.length > 1) {
      this.ringChars -= this.ring.shift()!.text.length;
    }
  }

  private touch(): void {
    this.lastEventAt = Date.now();
  }

  tail(): string {
    const lines = this.ring.map((e) => {
      const tag = e.kind === "thinking" ? "[thinking]" : e.kind === "text" ? "[text]" : `[${e.kind}]`;
      return `${tag} ${e.text}`;
    });
    const all = lines.join("\n");
    return all.length > TAIL_CHARS ? "…" + all.slice(-TAIL_CHARS) : all;
  }

  // ---- the periodic heartbeat (the bridge's own report; the model is never asked and never told)

  /** The last `chars` characters of what the model produced (thinking + text; tool calls are reported separately). */
  private modelTextTail(chars: number): string {
    let out = "";
    for (let i = this.ring.length - 1; i >= 0 && out.length < chars; i--) {
      const e = this.ring[i];
      if (e.kind === "thinking" || e.kind === "text") out = e.text + out;
    }
    return out.length > chars ? "…" + out.slice(-chars) : out;
  }

  private rememberToolStart(key: string | undefined, name: string, args: string): void {
    this.toolRecords.push({ key: key || `${name}@${++this.toolSeq}`, name, args, startedAt: Date.now(), ended: false });
    if (this.toolRecords.length > TOOL_RECORDS_KEPT) this.toolRecords.shift();
  }

  /** Pair the end of a call with its start: by the tool-call id, else the newest unfinished call of the same name. */
  private endToolCall(
    key: string | undefined,
    name: string | undefined,
    error: boolean | undefined,
    reportedMs: number | undefined,
  ): void {
    let rec = key ? this.toolRecords.find((r) => r.key === key && !r.ended) : undefined;
    if (!rec && name) {
      for (let i = this.toolRecords.length - 1; i >= 0; i--) {
        if (!this.toolRecords[i].ended && this.toolRecords[i].name === name) {
          rec = this.toolRecords[i];
          break;
        }
      }
    }
    if (!rec) return;
    rec.ended = true;
    rec.error = error === true;
    rec.durationMs =
      typeof reportedMs === "number" && Number.isFinite(reportedMs) && reportedMs >= 0
        ? Math.round(reportedMs)   // (pi reports durationMs itself; prefer the agent's own number)
        : Date.now() - rec.startedAt;
  }

  /**
   * The heartbeat report: a pure snapshot of what the bridge observed - no model call, nothing sent to the agent.
   * The disclaimer travels with it, so the planning agent reads it as a progress snapshot, not as an answer.
   */
  heartbeat(hb: ResolvedHeartbeat): HeartbeatReport {
    const since = Date.now() - this.lastEventAt;
    const active = !this.finished;
    const stalled = active && since > STALL_MS && this.phase !== "compacting" && this.phase !== "tool";
    const loop = active ? this.loopSuspect() : undefined;
    const reasons: string[] = [];
    if (stalled) reasons.push(`no event for ${Math.round(since / 1000)} s (phase: ${this.phase})`);
    if (loop) reasons.push(loop);
    const tools: HeartbeatToolCall[] = this.toolRecords.slice(-hb.toolsCount).map((r) => ({
      tool: r.name,
      args: r.args,
      duration_ms: r.ended ? r.durationMs ?? Date.now() - r.startedAt : null,
      running: !r.ended,
      ...(r.error ? { error: true } : {}),
      started_at: new Date(r.startedAt).toISOString(),
    }));
    return {
      generated_at: new Date().toISOString(),
      run_id: this.id,
      backend: this.backend,
      phase: this.phase,
      elapsed_ms: Date.now() - this.startedAt,
      since_last_event_ms: since,
      status: reasons.length ? "attention" : "ok",
      summary: reasons.length ? `Attention: ${reasons.join("; ")}.` : "All fine: the agent is working.",
      disclaimer: HEARTBEAT_DISCLAIMER,
      last_tool_calls: tools,
      model_text_tail: this.modelTextTail(hb.textChars),
      ...(loop ? { loop_suspect: loop } : {}),
      stalled,
    };
  }

  /** Build, keep for agent_status, and persist: the per-run JSON plus one line in logs/heartbeats.log. */
  emitHeartbeat(hb: ResolvedHeartbeat): HeartbeatReport {
    const report = this.heartbeat(hb);
    this.lastHeartbeatReport = report;
    try {
      fs.mkdirSync(LOG_DIR, { recursive: true });
      fs.writeFileSync(path.join(LOG_DIR, `${this.id}.heartbeat.json`), JSON.stringify(report, null, 2), "utf8");
    } catch {
      /* logs are best effort */
    }
    this.logHeartbeatLine(report.status, report.summary, report.generated_at);
    return report;
  }

  /** One line of logs/heartbeats.log: time, run id, backend, status (ok | attention | finished), summary.
   *  A watcher (e.g. Claude Code's Monitor on this file) can wake on "attention" and "finished" only. */
  private logHeartbeatLine(status: string, summary: string, at = new Date().toISOString()): void {
    try {
      fs.mkdirSync(path.dirname(HEARTBEAT_LOG), { recursive: true });
      fs.appendFileSync(HEARTBEAT_LOG, `${at}\t${this.id}\t${this.backend}\t${status}\t${summary.replace(/\s+/g, " ")}\n`, "utf8");
    } catch {
      /* logs are best effort */
    }
  }

  lastHeartbeat(): HeartbeatReport | undefined {
    return this.lastHeartbeatReport;
  }

  nextHeartbeatInMs(): number {
    return this.nextHeartbeatAt ? Math.max(0, this.nextHeartbeatAt - Date.now()) : 0;
  }

  /** The same tool call (name and arguments) three times in a row, or one long line repeated over and over. */
  private loopSuspect(): string | undefined {
    const n = this.toolSigs.length;
    if (n >= 3 && this.toolSigs[n - 1] === this.toolSigs[n - 2] && this.toolSigs[n - 2] === this.toolSigs[n - 3]) {
      return `the same tool call 3 times in a row: ${this.toolSigs[n - 1].slice(0, 200)}`;
    }
    // (repeated lines only in what the agent itself thinks and writes - files it reads repeat their imports)
    const own = this.ring
      .filter((e) => e.kind === "thinking" || e.kind === "text")
      .map((e) => e.text)
      .join("\n")
      .slice(-TAIL_CHARS * 2);
    const counts = new Map<string, number>();
    for (const line of own.split(/\n|(?<=[.!?])\s+/)) {
      const l = line.trim();
      if (l.length < 24) continue;
      counts.set(l, (counts.get(l) ?? 0) + 1);
    }
    for (const [line, c] of counts) if (c >= 5) return `a line repeated ${c} times: ${line.slice(0, 160)}`;
    return undefined;
  }

  status(): RunStatus {
    const tail = this.tail();
    const hash = createHash("sha1").update(tail).digest("hex").slice(0, 12);
    const changed = hash !== this.lastStatusHash;
    this.lastStatusHash = hash;
    const since = Date.now() - this.lastEventAt;
    const active = !this.finished;
    return {
      run_id: this.id,
      backend: this.backend,
      workspace: this.workspace,
      access: this.access,
      session_id: this.sessionId,
      phase: this.phase,
      tool: this.phase === "tool" ? this.tool : undefined,
      started_at: new Date(this.startedAt).toISOString(),
      elapsed_ms: Date.now() - this.startedAt,
      since_last_event_ms: since,
      calls: this.calls,
      context_peak: this.contextPeak,
      output_tokens: this.outputTokens,
      tail,
      tail_hash: hash,
      changed_since_last_status: changed,
      loop_suspect: active ? this.loopSuspect() : undefined,
      stalled: active && since > STALL_MS && this.phase !== "compacting" && this.phase !== "tool",
      queued_messages: this.outbox.length + this.awaitingReply.filter((m) => !m.delivered).length,
      error: this.error,
      result_ready: this.finished,
    };
  }

  private persist(): void {
    try {
      fs.mkdirSync(LOG_DIR, { recursive: true });
      const s = this.status();
      fs.writeFileSync(path.join(LOG_DIR, `${this.id}.json`), JSON.stringify({ ...s, result: this.result }, null, 2), "utf8");
    } catch {
      /* logs are best effort */
    }
  }

  // ---- lifecycle

  start(): void {
    const hb = heartbeatConfig();   // (read before acquire: a broken config file must not leak a backend slot)
    acquire(this.backend);
    try {
      if (this.backend === "pi") {
        this.startPi().catch((e) => this.finish("error", e instanceof Error ? e.message : String(e)));
      } else {
        this.startClaude();
      }
    } catch (error) {
      release(this.backend);
      throw error;
    }
    const limit = timeoutFor(this.backend, this.access, this.opts.timeoutMs);
    this.timer = setTimeout(() => this.finish("timed_out", `timed out after ${limit} ms`), limit);
    this.nextHeartbeatAt = Date.now() + hb.intervalMs;   // (the first report one interval in; the scheduler keeps it going)
    this.persist();
  }

  private spawnAgent(cmd: string, args: string[]): ChildProcessWithoutNullStreams {
    const p = spawn(cmd, args, {
      cwd: this.workspace,
      env: { ...process.env, AGENT_BRIDGE_DEPTH: String(bridgeDepth() + 1) },
      windowsHide: true,
    }) as ChildProcessWithoutNullStreams;
    p.stdout.on("data", lineSplitter((line) => this.onLine(line)));
    let errTail = "";
    p.stderr.on("data", (c: Buffer) => {
      errTail = (errTail + c.toString("utf8")).slice(-4000);
    });
    p.on("exit", (code) => {
      if (!this.finished) this.finish(code === 0 && this.result !== undefined ? "done" : "error", code === 0 ? undefined : `the agent exited with ${code}: ${errTail.slice(-600)}`);
    });
    p.on("error", (e) => this.finish("error", e.message));
    this.proc = p;
    return p;
  }

  private send(obj: unknown): void {
    if (this.proc && !this.proc.stdin.destroyed) this.proc.stdin.write(JSON.stringify(obj) + "\n");
  }

  private async startPi(): Promise<void> {
    this.model = null;   // (auto is not a resolved model; wait for resolvePiModel)
    const resolved = await resolvePiModel(this.opts.model);
    this.model = resolved.model ?? null;
    if (this.finished) return;   // (cancelled while we asked the model server: no process is spawned)
    const cfg = backendConfig("pi");
    const bin = cfg.bin || "pi";
    const [cmd, prefix] = bin.endsWith(".js") ? [cfg.node || process.execPath, [bin]] : [bin, []];
    const s = this.opts.session?.trim();
    this.sessionId = s ? (s === "new" ? randomUUID() : s) : undefined;
    const args = [...prefix, "--mode", "rpc", ...(this.sessionId ? ["--session-id", this.sessionId] : ["--no-session"])];
    const model = resolved.model;
    if (model) args.push("--model", model);
    if (cfg.thinking?.trim()) args.push("--thinking", cfg.thinking.trim());
    if (this.access === "read") args.push("--tools", cfg.readTools || "read,grep,find,ls", "--no-mcp");
    args.push(...(cfg.extraArgs ?? []));
    this.spawnAgent(cmd, args);
    this.send({ id: "task", type: "prompt", message: this.prompt });
  }

  private startClaude(): void {
    const cfg = backendConfig("claude");
    const s = this.opts.session?.trim();
    const fresh = s === "new" ? randomUUID() : undefined;
    this.sessionId = s ? fresh ?? s : undefined;
    const args = ["-p", "--input-format", "stream-json", "--output-format", "stream-json", "--verbose"];
    if (!s) args.push("--no-session-persistence");
    else if (fresh) args.push("--session-id", fresh);
    else args.push("--resume", s);
    const model = this.opts.model?.trim() || cfg.model?.trim();
    this.model = model || null;
    if (model) args.push("--model", model);
    if (this.access === "read") args.push("--permission-mode", "plan");
    else {
      args.push("--permission-mode", cfg.editPermissionMode || "acceptEdits");
      if (cfg.allowedTools?.length) args.push("--allowedTools", ...cfg.allowedTools);
    }
    args.push(...(cfg.extraArgs ?? []));
    this.spawnAgent(cfg.bin || "claude", args);
    this.send({ type: "user", message: { role: "user", content: this.prompt } });
  }

  private finish(phase: UsageStatus, error?: string): void {
    if (this.finished) return;
    this.finished = true;
    this.phase = phase;
    if (error) this.error = error;
    if (this.result === undefined && this.lastAssistantText) this.result = this.lastAssistantText;
    if (this.timer) clearTimeout(this.timer);
    for (const m of [...this.outbox, ...this.awaitingReply]) m.resolve?.(undefined);
    this.outbox = [];
    this.awaitingReply = [];
    if (this.proc && this.proc.exitCode === null) {
      try {
        this.proc.stdin.end();
      } catch {
        /* closed */
      }
      const pid = this.proc.pid;
      setTimeout(() => {
        if (this.proc && this.proc.exitCode === null) killTree(pid);
      }, phase === "done" ? 5000 : 0);
    }
    release(this.backend);
    this.persist();
    recordUsage({
      run_id: this.id,
      backend: this.backend,
      model: this.model,
      caller_session: this.opts.callerSession,
      pi_session: this.backend === "pi" ? this.sessionId ?? null : null,
      access: this.access,
      status: phase,
      started_at: this.startedAt,
      ended_at: Date.now(),
      calls: this.calls,
      input: this.inputTokens,
      cache_read: this.cacheReadTokens,
      cache_write: this.cacheWriteTokens,
      output: this.outputTokens,
      context_peak: this.contextPeak,
      prefill_ms: this.prefillMs,
      generate_ms: this.generateMs,
      timed_calls: this.timedCalls,
      processed_timed: this.processedTimed,
      output_timed: this.outputTimed,
      cost_usd: this.backend === "claude" ? this.costUsd : null,
    });
    this.logHeartbeatLine("finished", `Finished: ${phase}${this.error ? ` - ${this.error.slice(0, 200)}` : ""}.`);
    for (const w of this.doneWaiters.splice(0)) w();
  }

  cancel(): void {
    if (this.finished) return;
    if (this.backend === "pi") this.send({ type: "abort" });
    this.finish("cancelled", "cancelled by agent_cancel");
  }

  isFinished(): boolean {
    return this.finished;
  }

  waitDone(ms: number): Promise<void> {
    if (this.finished) return Promise.resolve();
    return new Promise((resolve) => {
      const t = setTimeout(resolve, ms);
      this.doneWaiters.push(() => {
        clearTimeout(t);
        resolve();
      });
    });
  }

  // ---- a question to the running agent

  /** The message goes in after the current step (Pi's steer; held back during a compaction); resolves with the reply. */
  message(text: string, waitMs: number): Promise<{ delivered: boolean; queuedForCompaction: boolean; reply?: string }> {
    if (this.finished) return Promise.reject(new Error(`run ${this.id} has finished (${this.phase}): continue it with agent_ask / agent_start and its session_id instead`));
    return new Promise((resolve) => {
      const m: PendingMessage = { text, delivered: false };
      const queued = this.compacting;
      const timer = setTimeout(() => {
        m.resolve = undefined;
        resolve({ delivered: m.delivered, queuedForCompaction: queued });
      }, waitMs);
      m.resolve = (reply) => {
        clearTimeout(timer);
        resolve({ delivered: true, queuedForCompaction: queued, reply });
      };
      if (this.compacting) this.outbox.push(m);
      else this.deliver(m);
    });
  }

  private deliver(m: PendingMessage): void {
    m.sentAt = Date.now();
    this.awaitingReply.push(m);
    if (this.backend === "pi") {
      this.send({ type: "steer", message: m.text });
    } else {
      this.claudeSent++;
      this.send({ type: "user", message: { role: "user", content: m.text } });
    }
  }

  private flushOutbox(): void {
    for (const m of this.outbox.splice(0)) this.deliver(m);
  }

  /** An assistant message finished: the reply of the oldest delivered question waiting for one, if any. */
  private onAssistantText(text: string): void {
    if (!text) return;
    this.lastAssistantText = text;
    const m = this.awaitingReply.find((x) => x.delivered);
    if (m) {
      this.awaitingReply.splice(this.awaitingReply.indexOf(m), 1);
      m.resolve?.(text);
    }
  }

  // ---- the event streams

  private onLine(line: string): void {
    let rec: Record<string, unknown>;
    try {
      rec = JSON.parse(line);
    } catch {
      return;
    }
    this.touch();
    if (this.backend === "pi") this.onPiEvent(rec);
    else this.onClaudeEvent(rec);
  }

  private onPiEvent(rec: Record<string, unknown>): void {
    const type = rec.type as string;
    if (type === "turn_start") {
      // (Headers can arrive only after prefill; turn_start precedes request preparation.)
      this.piMessageStart = Date.now();
      this.piMessageFirst = undefined;
      return;
    }
    if (type === "response") {
      if (rec.id === "task" && rec.success === false) this.finish("error", `pi refused the task: ${shortJson(rec.error)}`);
      return;
    }
    if (type === "compaction_start") {
      this.compacting = true;
      this.phase = "compacting";
      this.push("compaction", `started (${shortJson(rec.reason)})`);
      return;
    }
    if (type === "compaction_end") {
      this.compacting = false;
      this.phase = "thinking";
      this.push("compaction", "finished");
      this.flushOutbox();
      return;
    }
    if (type === "message_start") {
      const msg = rec.message as { role?: string; content?: unknown } | undefined;
      if (msg?.role === "assistant") {
        // message_start is the fallback for agents that do not emit turn_start.
        if (this.piMessageStart === undefined) this.piMessageStart = Date.now();
        this.piMessageFirst = undefined;
      }
      if (msg?.role === "user") {
        // Compare plain text, not JSON: JSON escapes quotes and newlines, so a message with a quote in its
        // first 80 chars never matched, stayed "undelivered" and was re-sent on every agent_settled (FIX-4a, 2026-12-14).
        const text = normalizeForMatch(userMessageText(msg.content));
        const m = this.awaitingReply.find((x) => !x.delivered && text.includes(normalizeForMatch(x.text).slice(0, 80)));
        if (m) {
          m.delivered = true;   // (the steer reached the model: the next assistant message answers it)
          this.push("user", `[question delivered] ${m.text}`);
        }
      }
      return;
    }
    if (type === "message_update") {
      const ev = rec.assistantMessageEvent as { type?: string; delta?: string; toolCall?: { name?: string; arguments?: unknown } } | undefined;
      if (this.piMessageStart !== undefined && this.piMessageFirst === undefined &&
          PI_FIRST_TOKEN_MARKERS.has(ev?.type ?? "")) {
        this.piMessageFirst = Date.now();
      }
      if (ev?.type === "thinking_delta") {
        this.phase = "thinking";
        this.push("thinking", ev.delta ?? "");
      } else if (ev?.type === "text_delta") {
        this.phase = "writing";
        this.push("text", ev.delta ?? "");
      }
      return;
    }
    if (type === "tool_execution_start") {
      const name = String(rec.toolName ?? "?");
      const args = shortJson(rec.args, 400);
      this.phase = "tool";
      this.tool = name;
      this.toolSigs.push(`${name} ${args}`);
      if (this.toolSigs.length > 20) this.toolSigs.shift();
      this.push("tool_call", `${name} ${args}`);
      this.rememberToolStart(typeof rec.toolCallId === "string" ? rec.toolCallId : undefined, name, args);
      return;
    }
    if (type === "tool_execution_end") {
      const result = rec.result as { content?: Array<{ text?: string }> } | undefined;
      const text = (result?.content ?? []).map((c) => c.text ?? "").join(" ");
      this.push("tool_result", `${rec.toolName}${rec.isError ? " ERROR" : ""}: ${text.slice(0, 300)}`);
      this.endToolCall(
        typeof rec.toolCallId === "string" ? rec.toolCallId : undefined,
        typeof rec.toolName === "string" ? rec.toolName : undefined,
        rec.isError,
        typeof rec.durationMs === "number" ? rec.durationMs : undefined,
      );
      this.phase = "thinking";
      return;
    }
    if (type === "message_end") {
      const msg = rec.message as { role?: string; content?: unknown; usage?: Record<string, number>; stopReason?: string; errorMessage?: string; model?: string } | undefined;
      if (msg?.role !== "assistant") return;
      if (!this.model && typeof msg.model === "string" && msg.model.trim()) this.model = msg.model.trim();
      const u = msg.usage ?? {};
      const num = (key: string) => {
        const value = u[key];
        return typeof value === "number" && Number.isFinite(value) ? value : 0;
      };
      const input = num("input");
      const cacheRead = num("cacheRead");
      const cacheWrite = num("cacheWrite");
      const output = num("output");
      const ctx = input + cacheRead + cacheWrite;
      this.calls++;
      this.inputTokens += input;
      this.cacheReadTokens += cacheRead;
      this.cacheWriteTokens += cacheWrite;
      this.contextPeak = Math.max(this.contextPeak, ctx);
      this.outputTokens += output;
      if (this.piMessageStart !== undefined && this.piMessageFirst !== undefined) {
        const endedAt = Date.now();
        this.prefillMs += this.piMessageFirst - this.piMessageStart;
        this.generateMs += endedAt - this.piMessageFirst;
        this.timedCalls++;
        this.processedTimed += input + cacheWrite;
        this.outputTimed += output;
      }
      this.piMessageStart = undefined;
      this.piMessageFirst = undefined;
      const text = Array.isArray(msg.content)
        ? msg.content.filter((b: { type?: string }) => b?.type === "text").map((b: { text?: string }) => b.text ?? "").join("\n").trim()
        : "";
      if (msg.stopReason === "error") this.push("note", `model error: ${msg.errorMessage ?? "?"}`);
      this.onAssistantText(text);
      return;
    }
    if (type === "agent_settled") {
      const undelivered = this.awaitingReply.filter((m) => !m.delivered);
      if (undelivered.length || this.outbox.length) {
        // (the agent finished before a question reached it: it is idle now, so the question starts a new turn)
        for (const m of [...this.outbox.splice(0), ...undelivered]) {
          if (!this.awaitingReply.includes(m)) this.awaitingReply.push(m);
          // A prompt to an idle agent always reaches the model: mark it delivered now, so it can never be sent twice.
          if (!m.delivered) {
            m.delivered = true;
            this.push("user", `[question delivered as a new turn] ${m.text}`);
          }
          this.send({ type: "prompt", message: m.text });
        }
        return;
      }
      this.result = this.lastAssistantText;
      this.finish("done");
    }
  }

  /** Count one usage per Claude message id; later blocks replace that id's earlier usage. */
  private recordClaudeUsage(msg: { id?: unknown; usage?: Record<string, number> } | undefined): void {
    const u = msg?.usage ?? {};
    const num = (key: string) => {
      const value = u[key];
      return typeof value === "number" && Number.isFinite(value) ? value : 0;
    };
    const id = typeof msg?.id === "string" && msg.id ? `id:${msg.id}` : `anonymous:${++this.claudeAnonymousMessage}`;
    this.claudeUsageByMessage.set(id, {
      input: num("input_tokens"),
      cacheRead: num("cache_read_input_tokens"),
      cacheWrite: num("cache_creation_input_tokens"),
      output: num("output_tokens"),
    });
    let input = 0;
    let cacheRead = 0;
    let cacheWrite = 0;
    let output = 0;
    let contextPeak = 0;
    for (const usage of this.claudeUsageByMessage.values()) {
      input += usage.input;
      cacheRead += usage.cacheRead;
      cacheWrite += usage.cacheWrite;
      output += usage.output;
      contextPeak = Math.max(contextPeak, usage.input + usage.cacheRead + usage.cacheWrite);
    }
    this.calls = this.claudeUsageByMessage.size;
    this.inputTokens = input;
    this.cacheReadTokens = cacheRead;
    this.cacheWriteTokens = cacheWrite;
    this.outputTokens = output;
    this.contextPeak = contextPeak;
  }

  private onClaudeEvent(rec: Record<string, unknown>): void {
    const type = rec.type as string;
    if (type === "system" && rec.subtype === "init") {
      if (typeof rec.session_id === "string" && this.sessionId) this.sessionId = rec.session_id;
      if (!this.model && typeof rec.model === "string" && rec.model.trim()) this.model = rec.model.trim();
      return;
    }
    if (type === "system" && typeof rec.subtype === "string" && /compact/.test(rec.subtype)) {
      this.push("compaction", String(rec.subtype));
      return;
    }
    if (type === "assistant") {
      const msg = rec.message as { id?: string; content?: Array<Record<string, unknown>>; usage?: Record<string, number> } | undefined;
      this.recordClaudeUsage(msg);
      let text = "";
      for (const b of msg?.content ?? []) {
        if (b.type === "thinking") {
          this.phase = "thinking";
          this.push("thinking", String(b.thinking ?? ""));
        } else if (b.type === "text") {
          this.phase = "writing";
          this.push("text", String(b.text ?? ""));
          text += String(b.text ?? "");
        } else if (b.type === "tool_use") {
          const sig = `${b.name} ${shortJson(b.input, 400)}`;
          this.phase = "tool";
          this.tool = String(b.name);
          this.toolSigs.push(sig);
          if (this.toolSigs.length > 20) this.toolSigs.shift();
          this.push("tool_call", sig);
          this.rememberToolStart(typeof b.id === "string" ? b.id : undefined, String(b.name), shortJson(b.input, 400));
        }
      }
      // (claude: a question is "delivered" once it is written; its reply is the next assistant text)
      for (const m of this.awaitingReply) m.delivered = true;
      if (text.trim()) this.onAssistantText(text.trim());
      return;
    }
    if (type === "user") {
      const msg = rec.message as { content?: Array<Record<string, unknown>> } | undefined;
      for (const b of msg?.content ?? []) {
        if (b.type === "tool_result") {
          const c = Array.isArray(b.content) ? b.content.map((x: { text?: string }) => x.text ?? "").join(" ") : String(b.content ?? "");
          this.push("tool_result", `${b.is_error ? "ERROR " : ""}${c.slice(0, 300)}`);
          this.endToolCall(typeof b.tool_use_id === "string" ? b.tool_use_id : undefined, undefined, b.is_error, undefined);
          this.phase = "thinking";
        }
      }
      return;
    }
    if (type === "result") {
      this.claudeResults++;
      if (typeof rec.total_cost_usd === "number" && Number.isFinite(rec.total_cost_usd)) this.costUsd = rec.total_cost_usd;
      if (typeof rec.result === "string" && rec.result.trim()) this.lastAssistantText = rec.result.trim();
      if (this.claudeResults >= this.claudeSent && !this.outbox.length) {
        this.result = this.lastAssistantText;
        this.finish(rec.is_error ? "error" : "done", rec.is_error ? `claude: ${shortJson(rec.result)}` : undefined);
      }
    }
  }
}

// ---- the heartbeat scheduler

let heartbeatTimer: NodeJS.Timeout | undefined;

/** Every tick: each active run whose interval has passed gets its report; the interval is re-read from the config. */
function heartbeatTick(): void {
  let hb: ResolvedHeartbeat;
  try {
    hb = heartbeatConfig();
  } catch {
    return;   // (a broken config file: skip this tick; the next one reads again, and tool calls report the error)
  }
  if (!hb.enabled) return;
  const now = Date.now();
  for (const run of RUNS.values()) {
    if (run.isFinished() || now < run.nextHeartbeatAt) continue;
    run.emitHeartbeat(hb);
    run.nextHeartbeatAt = now + hb.intervalMs;
  }
}

function ensureHeartbeatLoop(): void {
  if (heartbeatTimer) return;
  heartbeatTimer = setInterval(heartbeatTick, HEARTBEAT_TICK_MS);
  heartbeatTimer.unref();
}

// ---- the registry

const RUNS = new Map<string, AgentRun>();

export function startRun(
  backend: "pi" | "claude",
  workspace: string,
  access: AgentAccess,
  prompt: string,
  opts: RunOptions,
): AgentRun {
  const run = new AgentRun(backend, workspace, access, prompt, opts);
  run.start();
  RUNS.set(run.id, run);
  ensureHeartbeatLoop();
  return run;
}

export function getRun(id: string): AgentRun {
  const run = RUNS.get(id.trim());
  if (!run) throw new Error(`no run ${id} in this bridge process (runs live as long as the MCP server; logs/runs/<id>.json keeps the last state)`);
  return run;
}

export function listRuns(): AgentRun[] {
  return [...RUNS.values()];
}
