/** Smoke: plan mode must return non-empty text via --output-format json parser. */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { runCursorAgent } from "../src/agent-runner.ts";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const useLatest = process.env.SMOKE_USE_LATEST === "1";
const defaultPrompt = "Reply with one sentence about VP parallel validation.";

let prompt = defaultPrompt;
if (useLatest) {
  const latestPath = path.join(root, "logs", "latest-prompt.txt");
  if (fs.existsSync(latestPath)) {
    prompt = fs.readFileSync(latestPath, "utf8");
  }
}

console.log("prompt_chars:", prompt.length, useLatest ? "(from latest-prompt.txt)" : "(default short)");

const result = await runCursorAgent({
  workspace: process.env.CURSOR_AGENT_DEFAULT_WORKSPACE?.trim() || process.cwd(),
  prompt,
  tool: "cursor_ask",
  mode: "plan",
});

console.log(
  JSON.stringify(
    {
      ok: result.ok,
      elapsedMs: result.elapsedMs,
      stdoutLen: result.stdout.length,
      error: result.error,
      preview: result.stdout.slice(0, 300),
      sessionId: result.sessionId,
    },
    null,
    2,
  ),
);

if (!result.ok || result.stdout.length < 20) {
  process.exit(1);
}
