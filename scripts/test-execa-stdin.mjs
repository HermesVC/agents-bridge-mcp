import { execa } from "execa";
import path from "node:path";
import fs from "node:fs";

const bin =
  process.env.CURSOR_AGENT_BIN ||
  path.join(process.env.LOCALAPPDATA, "cursor-agent", "agent.cmd");
const ws = process.env.CURSOR_AGENT_DEFAULT_WORKSPACE?.trim() || process.cwd();
const prompt = "Reply with exactly one word: capture-test";

const baseArgs = ["-p", "--trust", "--approve-mcps", "--workspace", ws, "--mode", "ask"];

for (const shell of [true, false]) {
  const t0 = Date.now();
  const r = await execa(bin, baseArgs, {
    input: prompt,
    reject: false,
    shell,
    all: true,
    timeout: 120_000,
  });
  const combined = (r.all ?? `${r.stdout}\n${r.stderr}`).trim();
  console.log(
    JSON.stringify({
      shell,
      exitCode: r.exitCode,
      elapsedMs: Date.now() - t0,
      stdoutLen: r.stdout?.length ?? 0,
      stderrLen: r.stderr?.length ?? 0,
      allLen: combined.length,
      preview: combined.slice(0, 200),
    }),
  );
}

const promptFile = path.join(process.cwd(), "logs", "test-prompt.txt");
fs.mkdirSync(path.dirname(promptFile), { recursive: true });
fs.writeFileSync(promptFile, prompt, "utf8");

const t0 = Date.now();
const r3 = await execa(
  "cmd.exe",
  ["/c", `type "${promptFile}" | "${bin}" -p --trust --approve-mcps --workspace "${ws}" --mode ask`],
  { reject: false,
    shell: false,
    all: true,
    timeout: 120_000 },
);
const combined3 = (r3.all ?? `${r3.stdout}\n${r3.stderr}`).trim();
console.log(
  JSON.stringify({
    method: "cmd-pipe",
    exitCode: r3.exitCode,
    elapsedMs: Date.now() - t0,
    allLen: combined3.length,
    preview: combined3.slice(0, 200),
  }),
);
