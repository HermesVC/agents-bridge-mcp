import { execAgent } from "../src/agent-exec.ts";

const t0 = Date.now();
const result = await execAgent(
  "C:/Users/<user>/AppData/Local/cursor-agent/agent.cmd",
  [
    "-p",
    "--trust",
    "--approve-mcps",
    "--workspace",
    "E:/Software/OpenServer/domains/vp",
    "--mode",
    "ask",
    "--output-format",
    "json",
    "Reply with exactly one word: ok",
  ],
  { timeout: 45_000, all: true },
);

console.log(
  JSON.stringify({
    exit: result.exitCode,
    ms: Date.now() - t0,
    preview: (result.all ?? "").slice(0, 120),
  }),
);

process.exit(result.exitCode === 0 ? 0 : 1);
