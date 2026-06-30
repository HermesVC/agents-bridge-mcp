/** Smoke: plan mode must return non-empty text via --output-format json parser. */
import fs from "node:fs";
import path from "node:path";
import { runCursorAgent } from "../src/agent-runner.ts";

const promptPath = path.join(process.cwd(), "logs", "latest-prompt.txt");
const prompt = fs.existsSync(promptPath)
  ? fs.readFileSync(promptPath, "utf8")
  : "Reply with one sentence about VP parallel validation.";

console.log("prompt_chars:", prompt.length);

const result = await runCursorAgent({
  workspace: "E:/Software/OpenServer/domains/vp",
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
