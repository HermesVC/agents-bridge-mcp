import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { CursorRunResult } from "./agent-runner.js";

const LOG_DIR = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
  "logs",
);

/** Keep tool result small enough for OpenCode + Ornith context. */
const MAX_RESPONSE_CHARS = 24_000;

export function truncateText(text: string, max = MAX_RESPONSE_CHARS): {
  text: string;
  truncated: boolean;
  omitted: number;
} {
  if (text.length <= max) {
    return { text, truncated: false, omitted: 0 };
  }
  const head = Math.floor(max * 0.75);
  const tail = max - head - 80;
  const trimmed =
    text.slice(0, head) +
    `\n\n… [truncated ${text.length - max} chars] …\n\n` +
    text.slice(-tail);
  return { text: trimmed, truncated: true, omitted: text.length - max };
}

function ensureLogDir(): void {
  fs.mkdirSync(LOG_DIR, { recursive: true });
}

export function persistRunLog(tool: string, payload: Record<string, unknown>): string {
  ensureLogDir();
  const file = path.join(LOG_DIR, "latest-run.json");
  fs.writeFileSync(file, JSON.stringify({ at: new Date().toISOString(), tool, ...payload }, null, 2), "utf8");
  return file;
}

/** Written immediately when cursor_* starts — proves MCP received the call. */
export function persistRunStart(
  tool: string,
  payload: Record<string, unknown>,
): string {
  ensureLogDir();
  const file = path.join(LOG_DIR, "latest-run.json");
  fs.writeFileSync(
    file,
    JSON.stringify(
      {
        at: new Date().toISOString(),
        tool,
        status: "running",
        ...payload,
      },
      null,
      2,
    ),
    "utf8",
  );
  return file;
}

export function persistPrompt(prompt: string): string {
  ensureLogDir();
  const file = path.join(LOG_DIR, "latest-prompt.txt");
  fs.writeFileSync(file, prompt, "utf8");
  return file;
}

export interface CursorToolMeta {
  ok: boolean;
  tool: string;
  workspace: string;
  elapsed_ms: number;
  timed_out?: boolean;
  error?: string;
  exit_code?: number | null;
}

export function formatCursorToolResult(
  meta: CursorToolMeta,
  run: CursorRunResult,
): {
  content: Array<{ type: "text"; text: string }>;
  isError?: boolean;
} {
  const rawResponse = (run.stdout || run.stderr || "").trim();
  const { text: response, truncated, omitted } = truncateText(rawResponse);
  const summary = response.slice(0, 2000);

  const logPath = persistRunLog(meta.tool, {
    ...meta,
    exit_code: run.exitCode,
    session_id: run.sessionId,
    response_chars: rawResponse.length,
    truncated,
    response: rawResponse,
  });

  const header = [
    "=== CURSOR AGENT RESULT (for OpenCode / Ornith) ===",
    `ok: ${meta.ok}`,
    `tool: ${meta.tool}`,
    `workspace: ${meta.workspace}`,
    `elapsed_ms: ${meta.elapsed_ms}`,
    run.exitCode != null ? `exit_code: ${run.exitCode}` : "",
    meta.error ? `error: ${meta.error}` : "",
    meta.timed_out ? "timed_out: true" : "",
    truncated ? `response_truncated: true (omitted ${omitted} chars)` : "",
    `full_log: ${logPath}`,
    "",
    "--- agent response (summary) ---",
    summary || "(empty — agent CLI returned no text; check workspace and full_log)",
    truncated ? `\n… [see full_log for complete response] …` : "",
  ]
    .filter(Boolean)
    .join("\n");

  const jsonBlock = JSON.stringify(
    {
      ...meta,
      exit_code: run.exitCode,
      response_truncated: truncated,
      response_omitted_chars: truncated ? omitted : 0,
      full_log: logPath,
      response,
    },
    null,
    2,
  );

  return {
    content: [
      { type: "text", text: header },
      { type: "text", text: jsonBlock },
    ],
    isError: !meta.ok,
  };
}

export function formatErrorResult(tool: string, error: unknown): {
  content: Array<{ type: "text"; text: string }>;
  isError: true;
} {
  const message = error instanceof Error ? error.message : String(error);
  const text = [
    "=== CURSOR AGENT ERROR ===",
    `tool: ${tool}`,
    `error: ${message}`,
    "",
    "Fix workspace (absolute path or alias 'vp'), auth (agent login), or retry next turn.",
  ].join("\n");

  persistRunLog(tool, { ok: false, error: message });

  return {
    content: [{ type: "text", text }],
    isError: true,
  };
}
