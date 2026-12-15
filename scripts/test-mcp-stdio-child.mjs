import { execAgent } from "../src/agent-exec.ts";

// Machine-specific paths come from the environment (see .env.example), never from this file.
const bin = process.env.CURSOR_AGENT_BIN?.trim() || "agent";
const workspace = process.env.CURSOR_AGENT_DEFAULT_WORKSPACE?.trim();
if (!workspace) {
  console.error("Set CURSOR_AGENT_DEFAULT_WORKSPACE (see .env.example) before running this script.");
  process.exit(1);
}

const t0 = Date.now();
const result = await execAgent(
  bin,
  [
    "-p",
    "--trust",
    "--approve-mcps",
    "--workspace",
    workspace,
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
