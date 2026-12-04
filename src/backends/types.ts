/** What every agent backend (cursor, claude, pi) takes and gives back. */

/** read: look and answer, change nothing. edit: may change files in the workspace. */
export type AgentAccess = "read" | "edit";

export interface AgentRunOptions {
  workspace: string;
  prompt: string;
  /** The MCP tool the run came from, for logs. */
  tool: string;
  access: AgentAccess;
  /** Overrides the backend's configured model for this run. */
  model?: string;
  timeoutMs?: number;
  /** Omitted: a one-off run, nothing kept. "new": start a kept session (its id comes back as sessionId).
   *  An id from an earlier result: continue that session - the agent remembers the conversation. */
  session?: string;
}

export interface AgentRunResult {
  ok: boolean;
  backend: string;
  /** The agent's final answer. */
  text: string;
  exitCode: number | null;
  elapsedMs: number;
  timedOut: boolean;
  error?: string;
  /** The kept session's id (pass it as `session` to continue), when the run kept one. */
  sessionId?: string;
  model?: string;
  /** Token counts and cost where the backend reports them. */
  usage?: Record<string, number>;
  /** The tail of stderr, for a failed run. */
  stderrTail?: string;
}

export interface AgentHealth {
  backend: string;
  enabled: boolean;
  ok: boolean;
  detail: string;
  version?: string;
  busy?: boolean;
  /** The model the backend runs with (pi: what it resolved - override, config, or detected from the model server). */
  model?: string;
}

export interface AgentBackend {
  id: string;
  description: string;
  run(options: AgentRunOptions): Promise<AgentRunResult>;
  health(): Promise<AgentHealth>;
}
