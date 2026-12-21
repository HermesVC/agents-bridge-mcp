import { execa } from "execa";
import { execFileSync } from "node:child_process";
import { backendConfig, modelMaxConcurrent } from "./agents-config.js";

/** How deep in a chain of agents this process is: 0 for a server a person's client started. */
export function bridgeDepth(): number {
  const n = Number.parseInt(process.env.AGENT_BRIDGE_DEPTH ?? "0", 10);
  return Number.isFinite(n) && n > 0 ? n : 0;
}

export class NestedRunError extends Error {
  constructor() {
    super(
      "This agent-bridge server runs inside an agent another agent-bridge call started (AGENT_BRIDGE_DEPTH " +
        `${bridgeDepth()}): it does not start another agent, so agents cannot call each other in a loop.`,
    );
    this.name = "NestedRunError";
  }
}

export class BackendBusyError extends Error {
  constructor(id: string, running: number, limit: number) {
    super(`${id}: ${running} run(s) already in progress, the limit is ${limit} (maxConcurrent of the model's profiles rule, else of the backend, in agents.config.json).`);
    this.name = "BackendBusyError";
  }
}

const running = new Map<string, number>();
/** The model each backend's server last resolved to: one server serves one model, so its limit is that model's. */
const lastModel = new Map<string, string>();

/** Remember the model a backend's server resolved to (health, every run), for the per-model run limit. */
export function noteModel(id: string, model: string | undefined): void {
  if (model) lastModel.set(id, model);
}

/**
 * The run limit, re-read on every call (the file can change while running): the maxConcurrent of the profiles
 * rule matching the last resolved model when it sets one, else the backend's maxConcurrent. Before any model is
 * known (a fresh server) the backend's value applies, so keep that one conservative.
 */
export function maxConcurrent(id: string): number {
  const perModel = modelMaxConcurrent(id, lastModel.get(id));
  if (perModel !== undefined) return perModel;
  const value = backendConfig(id).maxConcurrent;
  return typeof value === "number" && Number.isFinite(value) && value >= 1 ? Math.floor(value) : 1;
}

export function runningCount(id: string): number {
  return running.get(id) ?? 0;
}

export function isBusy(id: string): boolean {
  return runningCount(id) >= maxConcurrent(id);
}

/** A backend slot taken for a background run (released when the run ends): the same per-backend limit as runChild. */
export function acquire(id: string): void {
  if (bridgeDepth() > 0) throw new NestedRunError();
  if (isBusy(id)) throw new BackendBusyError(id, runningCount(id), maxConcurrent(id));
  running.set(id, runningCount(id) + 1);
}
export function release(id: string): void {
  const next = runningCount(id) - 1;
  if (next <= 0) running.delete(id);
  else running.set(id, next);
}

export interface ChildResult {
  exitCode: number | null;
  stdout: string;
  stderr: string;
  elapsedMs: number;
  timedOut: boolean;
  error?: string;
}

export function killTree(pid: number | undefined): void {
  if (!pid) return;
  try {
    if (process.platform === "win32") {
      execFileSync("taskkill", ["/PID", String(pid), "/T", "/F"], { stdio: "ignore" });
    } else {
      process.kill(-pid, "SIGKILL");
    }
  } catch {
    /* already gone */
  }
}

/** One agent process: the prompt on stdin, stdout / stderr collected, the whole tree killed on the timeout. */
export async function runChild(
  id: string,
  command: string,
  args: string[],
  options: { cwd: string; input: string; timeoutMs: number; env?: Record<string, string> },
): Promise<ChildResult> {
  if (bridgeDepth() > 0) throw new NestedRunError();
  acquire(id);
  const started = Date.now();
  let timedOut = false;
  try {
    const child = execa(command, args, {
      cwd: options.cwd,
      input: options.input,
      env: { ...options.env, AGENT_BRIDGE_DEPTH: String(bridgeDepth() + 1) },
      extendEnv: true,
      reject: false,
      stripFinalNewline: false,
      maxBuffer: 256 * 1024 * 1024,
      windowsHide: true,
      encoding: "utf8",
    });
    const timer = setTimeout(() => {
      timedOut = true;
      killTree(child.pid);
    }, options.timeoutMs);
    const r = await child;
    clearTimeout(timer);
    return {
      exitCode: r.exitCode ?? null,
      stdout: String(r.stdout ?? ""),
      stderr: String(r.stderr ?? ""),
      elapsedMs: Date.now() - started,
      timedOut,
      error: timedOut
        ? `timed out after ${options.timeoutMs} ms (the agent's process tree was killed)`
        : r.failed && r.exitCode == null
          ? r.shortMessage
          : undefined,
    };
  } finally {
    release(id);
  }
}

export function tail(text: string, chars = 2000): string {
  return text.length > chars ? "…" + text.slice(-chars) : text;
}
