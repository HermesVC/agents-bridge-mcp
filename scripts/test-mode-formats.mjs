import { execa } from "execa";
import path from "node:path";

const bin = path.join(process.env.LOCALAPPDATA, "cursor-agent", "agent.cmd");
const ws = process.env.CURSOR_AGENT_DEFAULT_WORKSPACE?.trim() || process.cwd();
const prompt = "Reply with exactly: mode-check";

for (const mode of ["ask", "plan", "default"]) {
  for (const format of ["text", "json"]) {
    const args = [
      "-p",
      "--trust",
      "--approve-mcps",
      "--workspace",
      ws,
      "--output-format",
      format,
    ];
    if (mode !== "default") args.push("--mode", mode);
    const t0 = Date.now();
    const r = await execa(bin, args, {
      input: prompt,
      reject: false,
      shell: true,
      timeout: 120_000,
    });
    const out = r.stdout?.trim() ?? "";
    console.log(
      JSON.stringify({
        mode,
        format,
        exitCode: r.exitCode,
        elapsedMs: Date.now() - t0,
        outLen: out.length,
        preview: out.slice(0, 120),
      }),
    );
  }
}
