import { checkCursorHealth, isCursorSyncRunInFlight, runCursorAgent } from "../agent-runner.js";
import { backendConfig } from "./agents-config.js";
import { bridgeDepth, NestedRunError } from "./child.js";
import type { AgentBackend, AgentHealth, AgentRunOptions, AgentRunResult } from "./types.js";

/** The Cursor agent CLI, as the cursor_* tools always ran it (agent-runner.ts). Off in agents.config.json. */
const ID = "cursor";

export const cursorBackend: AgentBackend = {
  id: ID,
  description: "Cursor agent CLI (cloud) - not used any more, disabled in agents.config.json",
  async run(options: AgentRunOptions): Promise<AgentRunResult> {
    if (bridgeDepth() > 0) throw new NestedRunError();
    const r = await runCursorAgent({
      workspace: options.workspace,
      prompt: options.prompt,
      tool: options.tool,
      mode: options.access === "edit" ? "default" : "ask",
      allowEdits: options.access === "edit",
      timeoutMs: options.timeoutMs,
    });
    return {
      ok: r.ok,
      backend: ID,
      text: (r.stdout || "").trim(),   // (agent-runner gives the agent's answer as stdout)
      exitCode: r.exitCode,
      elapsedMs: r.elapsedMs,
      timedOut: r.timedOut,
      error: r.error,
      sessionId: r.sessionId,
      stderrTail: r.ok ? undefined : r.stderr.slice(-2000),
    };
  },
  async health(): Promise<AgentHealth> {
    const enabled = backendConfig(ID).enabled;
    const h = await checkCursorHealth();
    return {
      backend: ID,
      enabled,
      ok: h.ok,
      version: h.version,
      busy: isCursorSyncRunInFlight(),
      detail: h.detail ?? (h.agentFound ? h.agentBin : `agent CLI not found (${h.agentBin})`),
    };
  },
};
