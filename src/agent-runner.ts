import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { execa } from "execa";
import { config } from "./config.js";
import { persistPrompt, persistRunStart } from "./payload.js";
import { parseAgentPrintOutput } from "./parse-agent-output.js";
import type { CursorAgentMode } from "./prompts.js";
import { agentPathHint, resolveAgentBin } from "./resolve-agent.js";

const LOG_DIR = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
  "logs",
);
function agentBin(): string {
  return resolveAgentBin(config.agentBin);
}

export interface CursorRunOptions {
  workspace: string;
  prompt: string;
  tool?: string;
  mode?: CursorAgentMode;
  timeoutMs?: number;
  allowEdits?: boolean;
}

export interface CursorRunResult {
  ok: boolean;
  exitCode: number | null;
  stdout: string;
  stderr: string;
  elapsedMs: number;
  timedOut: boolean;
  sessionId?: string;
  error?: string;
}

/** Reject parallel sync cursor runs — same pattern as delegate DELEGATE_BUSY. */
let syncRunInFlight = false;

export class CursorBusyError extends Error {
  constructor() {
    super(
      "CURSOR_BUSY: One sync cursor_* run is already in progress. " +
        "Wait for the result, then call the next cursor tool.",
    );
    this.name = "CursorBusyError";
  }
}

export function isCursorSyncRunInFlight(): boolean {
  return syncRunInFlight;
}

async function withRunGate<T>(fn: () => Promise<T>): Promise<T> {
  if (syncRunInFlight) {
    throw new CursorBusyError();
  }
  syncRunInFlight = true;
  try {
    return await fn();
  } finally {
    syncRunInFlight = false;
  }
}

async function disableDelegateMcp(): Promise<void> {
  await execa(agentBin(), ["mcp", "disable", "delegate"], {
    reject: false,
    timeout: 15_000,
    shell: process.platform === "win32",
  });
}

export async function checkCursorHealth(): Promise<{
  ok: boolean;
  agentFound: boolean;
  apiKeySet: boolean;
  agentBin: string;
  version?: string;
  inFlight: boolean;
  detail?: string;
}> {
  const apiKeySet = Boolean(config.apiKey || process.env.CURSOR_API_KEY?.trim());
  const bin = agentBin();

  try {
    const versionRun = await execa(bin, ["--version"], {
      reject: false,
      timeout: 15_000,
      shell: process.platform === "win32",
    });
    const version = (versionRun.stdout || versionRun.stderr).trim();
    const agentFound = versionRun.exitCode === 0 && version.length > 0;

    let loggedIn = apiKeySet;
    if (!loggedIn && agentFound) {
      const statusRun = await execa(bin, ["status"], {
        reject: false,
        timeout: 15_000,
        shell: process.platform === "win32",
      });
      const statusText = `${statusRun.stdout}\n${statusRun.stderr}`;
      loggedIn = /Logged in/i.test(statusText) && statusRun.exitCode === 0;
    }

    return {
      ok: agentFound && loggedIn,
      agentFound,
      apiKeySet: loggedIn,
      agentBin: bin,
      version: agentFound ? version : undefined,
      inFlight: syncRunInFlight,
      detail: !agentFound
        ? `agent CLI not found at ${bin}. Expected: ${agentPathHint()}. Install: irm https://cursor.com/install?win32=true | iex`
        : !loggedIn
          ? "Not authenticated — run: agent login OR set CURSOR_API_KEY in cursor-agent-mcp/.env"
          : undefined,
    };
  } catch (error) {
    return {
      ok: false,
      agentFound: false,
      apiKeySet,
      inFlight: syncRunInFlight,
      detail: error instanceof Error ? error.message : String(error),
    };
  }
}

export async function runCursorAgent(options: CursorRunOptions): Promise<CursorRunResult> {
  return withRunGate(() => runCursorAgentInner(options));
}

async function runCursorAgentInner(options: CursorRunOptions): Promise<CursorRunResult> {
  const t0 = Date.now();
  const timeoutMs = options.timeoutMs ?? config.timeoutMs;
  const mode = options.mode ?? "ask";
  const apiKey = config.apiKey || process.env.CURSOR_API_KEY?.trim() || "";

  if (!apiKey) {
    const statusRun = await execa(agentBin(), ["status"], {
      reject: false,
      timeout: 15_000,
      shell: process.platform === "win32",
    });
    const statusText = `${statusRun.stdout}\n${statusRun.stderr}`;
    if (!/Logged in/i.test(statusText) || statusRun.exitCode !== 0) {
      return {
        ok: false,
        exitCode: null,
        stdout: "",
        stderr: "",
        elapsedMs: Date.now() - t0,
        timedOut: false,
        error:
          "Not authenticated. Run: agent login OR set CURSOR_API_KEY in cursor-agent-mcp/.env",
      };
    }
  }

  await disableDelegateMcp();

  const args = [
    "-p",
    "--trust",
    "--approve-mcps",
    "--workspace",
    options.workspace,
    "--output-format",
    "json",
  ];

  const readOnlyMode = mode === "plan" || mode === "ask";
  if (options.allowEdits && !readOnlyMode) {
    args.push("--force");
  }

  if (config.model) {
    args.push("--model", config.model);
  }

  if (mode !== "default") {
    args.push("--mode", mode);
  }

  // Prompt via stdin — avoids Windows ~8191 char command-line limit on long tasks.
  const prompt = options.prompt.trim();
  const promptPath = persistPrompt(prompt);
  persistRunStart(options.tool ?? "cursor_ask", {
    workspace: options.workspace,
    mode,
    prompt_chars: prompt.length,
    prompt_file: promptPath,
    timeout_ms: timeoutMs,
  });

  fs.mkdirSync(LOG_DIR, { recursive: true });
  const heartbeatFile = path.join(LOG_DIR, "running.json");

  const heartbeat = setInterval(() => {
    const elapsedSec = Math.round((Date.now() - t0) / 1000);
    fs.writeFileSync(
      heartbeatFile,
      JSON.stringify({ at: new Date().toISOString(), elapsed_sec: elapsedSec, workspace: options.workspace }),
      "utf8",
    );
  }, 15_000);

  try {
    const result = await execa(agentBin(), args, {
      input: prompt,
      env: apiKey ? { ...process.env, CURSOR_API_KEY: apiKey } : process.env,
      timeout: timeoutMs,
      reject: false,
      shell: process.platform === "win32",
      all: true,
      maxBuffer: 50 * 1024 * 1024,
    });

    const combined = result.all ?? `${result.stdout}\n${result.stderr}`.trim();
    const timedOut = result.timedOut === true;
    const parsed = parseAgentPrintOutput(result.stdout ?? "");
    const responseText =
      parsed.text.trim() ||
      (parsed.rawFormat === "text-fallback" ? combined : "");
    const agentError = parsed.isError;

    const cmdlineTooLong =
      result.exitCode !== 0 &&
      combined.length < 200 &&
      /command line|командн/i.test(combined);

    const emptySuccess =
      result.exitCode === 0 &&
      !timedOut &&
      !responseText &&
      !agentError;

    return {
      ok: result.exitCode === 0 && !timedOut && !agentError && !emptySuccess,
      exitCode: result.exitCode,
      stdout: responseText,
      stderr: result.stderr,
      elapsedMs: Date.now() - t0,
      timedOut,
      sessionId: parsed.sessionId,
      error:
        emptySuccess
          ? "agent exited 0 but returned empty result — check logs/latest-prompt.txt and retry"
          : agentError
            ? "agent reported is_error in JSON output"
            : cmdlineTooLong
              ? "Prompt too long for Windows command line — should use stdin; report this bug."
              : result.exitCode !== 0
                ? `agent exited with code ${result.exitCode}${combined ? `: ${combined.slice(0, 500)}` : ""}`
                : timedOut
                  ? `timed out after ${timeoutMs}ms`
                  : undefined,
    };
  } catch (error) {
    return {
      ok: false,
      exitCode: null,
      stdout: "",
      stderr: "",
      elapsedMs: Date.now() - t0,
      timedOut: false,
      error: error instanceof Error ? error.message : String(error),
    };
  } finally {
    clearInterval(heartbeat);
    try {
      fs.unlinkSync(path.join(LOG_DIR, "running.json"));
    } catch {
      /* ignore */
    }
  }
}
