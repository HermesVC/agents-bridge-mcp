import { execa } from "execa";
import fs from "node:fs";
import path from "node:path";

const bin = path.join(process.env.LOCALAPPDATA, "cursor-agent", "agent.cmd");
const ws = process.env.CURSOR_AGENT_DEFAULT_WORKSPACE?.trim() || process.cwd();
const prompt = fs.readFileSync(path.join(process.cwd(), "logs", "latest-prompt.txt"), "utf8");

console.log("prompt_chars:", prompt.length);

for (const format of ["text", "json"]) {
  const args = [
    "-p",
    "--trust",
    "--approve-mcps",
    "--workspace",
    ws,
    "--mode",
    "plan",
    "--output-format",
    format,
  ];
  const t0 = Date.now();
  const r = await execa(bin, args, {
    input: prompt,
    reject: false,
    shell: true,
    timeout: 600_000,
    maxBuffer: 50 * 1024 * 1024,
  });
  console.log(
    JSON.stringify({
      format,
      exitCode: r.exitCode,
      elapsedMs: Date.now() - t0,
      stdoutLen: r.stdout?.length ?? 0,
      stderrLen: r.stderr?.length ?? 0,
      stdoutHead: r.stdout?.slice(0, 400),
      stderrHead: r.stderr?.slice(0, 200),
    }),
  );
}
