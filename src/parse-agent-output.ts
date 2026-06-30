/**
 * Parse `agent -p --output-format json` stdout.
 * Plan/ask modes often emit nothing on text format despite exit 0.
 */
export interface ParsedAgentOutput {
  text: string;
  isError: boolean;
  sessionId?: string;
  rawFormat: "json-result" | "json-ndjson" | "text-fallback";
}

export function parseAgentPrintOutput(rawStdout: string): ParsedAgentOutput {
  const trimmed = rawStdout.trim();
  if (!trimmed) {
    return { text: "", isError: false, rawFormat: "text-fallback" };
  }

  const lines = trimmed.split(/\r?\n/).filter((line) => line.trim().length > 0);
  let lastResult: ParsedAgentOutput | null = null;

  for (const line of lines) {
    try {
      const obj = JSON.parse(line) as Record<string, unknown>;
      if (obj.type === "result" && typeof obj.result === "string") {
        lastResult = {
          text: obj.result,
          isError: obj.is_error === true,
          sessionId: typeof obj.session_id === "string" ? obj.session_id : undefined,
          rawFormat: lines.length > 1 ? "json-ndjson" : "json-result",
        };
      }
    } catch {
      /* not JSON line */
    }
  }

  if (lastResult) {
    return lastResult;
  }

  try {
    const obj = JSON.parse(trimmed) as Record<string, unknown>;
    if (typeof obj.result === "string") {
      return {
        text: obj.result,
        isError: obj.is_error === true,
        sessionId: typeof obj.session_id === "string" ? obj.session_id : undefined,
        rawFormat: "json-result",
      };
    }
  } catch {
    /* plain text */
  }

  return { text: trimmed, isError: false, rawFormat: "text-fallback" };
}
