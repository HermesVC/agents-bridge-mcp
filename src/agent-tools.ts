import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { resolveWorkspace } from "./config.js";
import { configPath, heartbeatConfig, loadAgentsConfig } from "./backends/agents-config.js";
import { bridgeDepth } from "./backends/child.js";
import { allBackends, backendIds, resolveBackend } from "./backends/registry.js";
import { resolveProfile, safeProfile, type SafeProfile } from "./profiles.js";
import { getRun, listRuns, startRun } from "./backends/runs.js";
import type { AgentAccess, AgentRunResult } from "./backends/types.js";
import { persistRunLog, persistRunStart, truncateText } from "./payload.js";
import { recordSyncUsage, recordUsage, usageReport } from "./usage.js";

/** The agent_* tools: one interface over the backends (claude, pi, cursor) of agents.config.json. */

export const AGENT_GUIDELINES = `agent-bridge: run another coding agent on a task and get its answer back.

Backends (agents.config.json - enabled, model, timeouts):
- pi: Pi with the local model (llama-local, 127.0.0.1:8095). Cheap; good for mechanical work against a precise spec and
  checks: scripts, wiring, refactoring by example, porting by pattern, docs, runs of a measurement protocol, reading and
  summarising a codebase. Weak at subtle low-level logic (GPU kernels, numerics, layouts): review everything it writes.
- claude: Claude Code headless. The quality mode - for the local agent to ask for a plan, a review, or a hard fix.
- cursor: disabled (no longer used).

Tools:
- agent_ask({ prompt, backend?, workspace?, access?, model?, session?, caller_session? }) - access "read" (default: look and answer, no
  edits) or "edit" (may change files in the workspace: give it a branch or a worktree, then review the diff).
  session: omit for a one-off run; "new" keeps the session and returns its session_id; pass that id again to continue
  the same conversation (the agent keeps what it read and did).
- agent_review({ backend?, workspace?, base?, extra?, caller_session? }) - review the working tree (or base...HEAD), read-only.
- agent_health({ backend? }), agent_backends() - what is enabled and reachable.
- Long work in the background: agent_start (returns run_id at once) -> agent_status({ run_id }) every few minutes:
  the heartbeat, no model call - phase, since_last_event_ms, the last ~1000 tokens of what it did (tail), whether the
  tail changed since the last status, loop_suspect, stalled -> agent_result({ run_id, wait_ms? }). The bridge also
  emits its own heartbeat every heartbeat.intervalMinutes (default 10, agents.config.json): agent_status's
  heartbeat.last - disclaimer + the last toolsCount tool calls (name, args, duration) + the last textChars chars of
  the model's text + summary. On an "All fine: the agent is working." summary just tell the user that one sentence;
  on "Attention: ..." investigate (tail, loop_suspect, stalled) before doing anything else. agent_message({
  run_id, message? }) asks the running agent (omit message: "report your progress now"); it arrives after the
  current step and waits out a compaction; the reply comes back. agent_cancel stops a run. Timeouts: read 10 min,
  edit 2 h.

Each local model has a work profile (task size, what not to delegate, lines every prompt must carry, what to re-check). Call \`agent_profile\` once per session before the first run and follow it.
Pass \`caller_session\` to group runs by your chat across MCP restarts.

Rules: parallel runs are limited per model by the maxConcurrent of its profiles rule, else per backend by the backend maxConcurrent (default 1; the local model server decides how many it can serve); a run started by an agent cannot start another
(AGENT_BRIDGE_DEPTH); the answer is evidence to check, not a fact - verify file:line claims and run the tests yourself.
Write the prompt as a complete task: goal, files, constraints, what done looks like, how to check it.`;

const backendSchema = z
  .string()
  .optional()
  .describe(`Agent backend: ${backendIds().join(" | ")}; omit for agents.config.json's defaultBackend.`);
const workspaceSchema = z
  .string()
  .optional()
  .describe("Absolute path of the repo or folder the agent works in (its cwd); alias 'vp'; omit for the default.");
const callerSessionSchema = z
  .string()
  .max(200)
  .optional()
  .describe("Optional caller chat label (maximum 200 characters) used to group usage runs.");

function text(value: unknown) {
  return { content: [{ type: "text" as const, text: typeof value === "string" ? value : JSON.stringify(value, null, 2) }] };
}

function errorResult(tool: string, error: unknown) {
  const message = error instanceof Error ? error.message : String(error);
  persistRunLog(tool, { ok: false, error: message });
  return { content: [{ type: "text" as const, text: `=== AGENT ERROR ===\ntool: ${tool}\nerror: ${message}` }], isError: true };
}

function formatRun(tool: string, workspace: string, access: AgentAccess, r: AgentRunResult, profile?: SafeProfile) {
  const { text: response, truncated, omitted } = truncateText(r.text || "");
  const profileError = profile?.profile_error;
  const log = persistRunLog(tool, {
    ...r,
    workspace,
    access,
    response_chars: r.text.length,
    ...(profile !== undefined
      ? { profile: profile.profile, ...(profileError ? { profile_error: profileError } : {}) }
      : {}),
  });
  const header = [
    `=== AGENT RESULT (${r.backend}) ===`,
    `ok: ${r.ok}`,
    `tool: ${tool}`,
    `workspace: ${workspace}`,
    `access: ${access}`,
    r.model ? `model: ${r.model}` : "",
    r.sessionId ? `session_id: ${r.sessionId} (pass as session to continue)` : "",
    `elapsed_ms: ${r.elapsedMs}`,
    r.timedOut ? "timed_out: true" : "",
    r.error ? `error: ${r.error}` : "",
    r.usage && Object.keys(r.usage).length ? `usage: ${JSON.stringify(r.usage)}` : "",
    truncated ? `response_truncated: true (omitted ${omitted} chars; full text in full_log)` : "",
    `full_log: ${log}`,
    profile !== undefined ? `profile: ${profile.profile ?? "null"}` : "",
    profileError ? `profile_error: ${profileError}` : "",
    "",
    "--- agent response ---",
    response || "(no answer text)",
    !r.ok && r.stderrTail ? `\n--- stderr (tail) ---\n${r.stderrTail}` : "",
  ]
    .filter(Boolean)
    .join("\n");
  return { content: [{ type: "text" as const, text: header }], isError: !r.ok };
}

/** A rejected synchronous backend call is still a finished run with no observed usage. */
function recordSyncError(backend: string, access: AgentAccess, callerSession: string | undefined, startedAt: number, model?: string): void {
  recordUsage({
    backend,
    model: model?.trim() || null,
    caller_session: callerSession,
    access,
    status: "error",
    started_at: startedAt,
    ended_at: Date.now(),
  });
}

function reviewPrompt(workspace: string, base: string, extra: string): string {
  const diff = base.trim()
    ? `git diff ${base.trim()}...HEAD and git log --oneline ${base.trim()}..HEAD`
    : "git status, git diff and git diff --cached";
  return [
    "Code review, read-only: change no file, do not commit.",
    `Workspace: ${workspace}`,
    `1. Collect the changes: ${diff}.`,
    "2. Follow the repository's own review rules if it has them (AGENTS.md, CLAUDE.md, docs/).",
    "3. For each finding: severity (blocker / major / minor / nit), file:line, what is wrong, a concrete failure case.",
    "4. Say what you could not verify. No findings is a valid answer.",
    extra.trim() ? `Focus: ${extra.trim()}` : "",
  ]
    .filter(Boolean)
    .join("\n");
}

const REPORT_PROMPT =
  "Коротко доложи прямо сейчас: что уже сделано, что делаешь в данный момент, что осталось, есть ли проблемы. " +
  "После ответа продолжай работу с того места, где остановился.";

function registerRunTools(server: McpServer): void {
  server.tool(
    "agent_start",
    {
      prompt: z.string().describe("The complete task: goal, files, constraints, what done looks like, how to check it."),
      backend: z.enum(["pi", "claude"]).optional().describe("pi (default) or claude."),
      workspace: workspaceSchema,
      access: z.enum(["read", "edit"]).optional().describe("read (default) or edit."),
      model: z.string().optional(),
      session: z.string().optional().describe('Omit: nothing kept. "new": a kept session. An id: continue that session.'),
      caller_session: callerSessionSchema,
      timeout_ms: z.number().int().positive().optional().describe("Default: readTimeoutMs (10 min) / editTimeoutMs (2 h)."),
    },
    async ({ prompt, backend, workspace, access, model, session, caller_session, timeout_ms }) => {
      try {
        const id = (backend ?? "pi") as "pi" | "claude";
        resolveBackend(id);   // (enabled?)
        const ws = resolveWorkspace(workspace);
        const run = startRun(id, ws, access ?? "read", prompt.trim(), { model, session, timeoutMs: timeout_ms, callerSession: caller_session });
        return text({
          run_id: run.id,
          backend: id,
          workspace: ws,
          access: access ?? "read",
          session_id: run.sessionId,
          next: "agent_status({ run_id }) for the heartbeat; agent_message to ask it something; agent_result when done",
        });
      } catch (error) {
        return errorResult("agent_start", error);
      }
    },
  );

  server.tool(
    "agent_status",
    { run_id: z.string() },
    async ({ run_id }) => {
      try {
        const run = getRun(run_id);
        const hb = heartbeatConfig();
        return text({
          ...run.status(),
          heartbeat: {
            enabled: hb.enabled,
            interval_ms: hb.intervalMs,
            next_in_ms: run.nextHeartbeatInMs(),
            last: run.lastHeartbeat() ?? null,
            note:
              "the bridge's own periodic report (no model call, the model never sees it): disclaimer + the last tool " +
              "calls with durations + a short sample of the model's text + summary. summary 'All fine: the agent is " +
              "working.' -> tell the user that one sentence; 'Attention: ...' -> investigate before anything else.",
          },
        });
      } catch (error) {
        return errorResult("agent_status", error);
      }
    },
  );

  server.tool(
    "agent_message",
    {
      run_id: z.string(),
      message: z.string().optional().describe("What to tell or ask the running agent; omit for a progress report."),
      wait_ms: z.number().int().positive().optional().describe("How long to wait for its reply (default 180000)."),
    },
    async ({ run_id, message, wait_ms }) => {
      try {
        const run = getRun(run_id);
        const r = await run.message(message?.trim() || REPORT_PROMPT, wait_ms ?? 180_000);
        return text({
          run_id,
          delivered: r.delivered,
          held_for_compaction: r.queuedForCompaction,
          reply: r.reply ?? null,
          note: r.reply
            ? undefined
            : r.delivered
              ? "delivered, no reply yet: it answers after its current step - check agent_status later"
              : "not delivered yet (the agent is in the middle of a step or compacting) - it will be",
          phase: run.status().phase,
        });
      } catch (error) {
        return errorResult("agent_message", error);
      }
    },
  );

  server.tool(
    "agent_result",
    {
      run_id: z.string(),
      wait_ms: z.number().int().nonnegative().optional().describe("Wait up to this long for the run to finish (default 0)."),
    },
    async ({ run_id, wait_ms }) => {
      try {
        const run = getRun(run_id);
        if (wait_ms) await run.waitDone(wait_ms);
        const s = run.status();
        return {
          content: [
            {
              type: "text" as const,
              text: [
                `=== AGENT RUN ${run_id} (${s.backend}) ===`,
                `finished: ${s.result_ready}`,
                `phase: ${s.phase}`,
                s.error ? `error: ${s.error}` : "",
                s.session_id ? `session_id: ${s.session_id}` : "",
                `elapsed_ms: ${s.elapsed_ms}`,
                `usage: ${JSON.stringify({ calls: s.calls, context_peak: s.context_peak, output: s.output_tokens })}`,
                "",
                s.result_ready ? "--- agent response ---\n" + (run.result ?? "(no answer text)") : "(still running: agent_status for the heartbeat)",
              ]
                .filter(Boolean)
                .join("\n"),
            },
          ],
          isError: s.result_ready && s.phase !== "done",
        };
      } catch (error) {
        return errorResult("agent_result", error);
      }
    },
  );

  server.tool("agent_cancel", { run_id: z.string() }, async ({ run_id }) => {
    try {
      const run = getRun(run_id);
      run.cancel();
      return text({ run_id, phase: run.status().phase });
    } catch (error) {
      return errorResult("agent_cancel", error);
    }
  });

  server.tool("agent_runs", {}, async () =>
    text(listRuns().map((r) => {
      const s = r.status();
      return { run_id: s.run_id, backend: s.backend, phase: s.phase, elapsed_ms: s.elapsed_ms, workspace: s.workspace };
    })),
  );
}

export function registerAgentTools(server: McpServer): void {
  registerRunTools(server);
  server.tool("agent_guidelines", {}, async () => text(AGENT_GUIDELINES));

  server.tool(
    "agent_usage",
    {
      group_by: z.enum(["day", "week", "caller_session", "bridge_session", "pi_session", "model", "run"]),
      from: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional().describe("Inclusive local start date (YYYY-MM-DD)."),
      to: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional().describe("Inclusive local end date (YYYY-MM-DD)."),
      backend: z.enum(["pi", "claude"]).optional(),
      caller_session: callerSessionSchema,
      limit: z.number().int().positive().optional().describe("Maximum grouped rows (default 50; the total is returned separately)."),
    },
    async ({ group_by, from, to, backend, caller_session, limit }) => {
      try {
        return text(usageReport({ group_by, from, to, backend, caller_session, limit }));
      } catch (error) {
        return errorResult("agent_usage", error);
      }
    },
  );

  server.tool("agent_profile", { backend: backendSchema }, async ({ backend }) => {
    try {
      const id = backend?.trim() || loadAgentsConfig().defaultBackend;
      const profile = await resolveProfile(id);
      if (!profile) {
        return text({ backend: id, profile: null, note: "no profiles configured for this backend" });
      }
      return text({
        backend: profile.backend,
        model: profile.model,
        profile: profile.profile,
        matched_rule: profile.matchedRule,
        file: profile.file,
        text: profile.text,
      });
    } catch (error) {
      return errorResult("agent_profile", error);
    }
  });

  server.tool("agent_backends", {}, async () => {
    const cfg = loadAgentsConfig();
    return text({
      config: configPath(),
      default_backend: cfg.defaultBackend,
      bridge_depth: bridgeDepth(),
      backends: Object.fromEntries(
        allBackends().map((b) => [b.id, { enabled: cfg.backends[b.id]?.enabled ?? false, description: b.description, model: cfg.backends[b.id]?.model || undefined, note: cfg.backends[b.id]?.note }]),
      ),
    });
  });

  server.tool("agent_health", { backend: backendSchema }, async ({ backend }) => {
    try {
      const list = backend?.trim() ? [backend.trim()] : backendIds();
      const out = [];
      for (const id of list) {
        const b = allBackends().find((x) => x.id === id);
        if (!b) throw new Error(`unknown backend "${id}"`);
        const health = await b.health();
        const profile = safeProfile(id, health.model ?? null);
        out.push({ ...health, ...profile });
      }
      return text({ bridge_depth: bridgeDepth(), backends: out });
    } catch (error) {
      return errorResult("agent_health", error);
    }
  });

  server.tool(
    "agent_ask",
    {
      prompt: z.string().describe("The complete task: goal, files, constraints, what done looks like, how to check it."),
      backend: backendSchema,
      workspace: workspaceSchema,
      access: z
        .enum(["read", "edit"])
        .optional()
        .describe("read (default): look and answer, no edits. edit: may change files in the workspace."),
      model: z.string().optional().describe("Overrides the backend's configured model for this run."),
      timeout_ms: z.number().int().positive().optional().describe("Overrides the backend's timeout (ms)."),
      session: z
        .string()
        .optional()
        .describe(
          'Omit: a one-off run, nothing kept. "new": start a kept session - the result\'s session_id continues it. ' +
            "An earlier session_id: continue that conversation (same backend and workspace).",
        ),
      caller_session: callerSessionSchema,
    },
    async ({ prompt, backend, workspace, access, model, timeout_ms, session, caller_session }) => {
      try {
        const b = resolveBackend(backend);
        const ws = resolveWorkspace(workspace);
        const acc: AgentAccess = access ?? "read";
        persistRunStart("agent_ask", { backend: b.id, workspace: ws, access: acc });
        const startedAt = Date.now();
        let r: AgentRunResult;
        try {
          r = await b.run({ workspace: ws, prompt: prompt.trim(), tool: "agent_ask", access: acc, model, timeoutMs: timeout_ms, session });
        } catch (error) {
          recordSyncError(b.id, acc, caller_session, startedAt, model);
          throw error;
        }
        recordSyncUsage(b.id, r, { access: acc, caller_session, started_at: startedAt, ended_at: Date.now() });
        const profile = safeProfile(b.id, r.model ?? null);
        return formatRun("agent_ask", ws, acc, r, profile);
      } catch (error) {
        return errorResult("agent_ask", error);
      }
    },
  );

  server.tool(
    "agent_review",
    {
      backend: backendSchema,
      workspace: workspaceSchema,
      base: z.string().optional().describe("Git ref of the diff base, e.g. origin/main; empty: the working tree."),
      extra: z.string().optional().describe("What to look at in particular."),
      caller_session: callerSessionSchema,
    },
    async ({ backend, workspace, base, extra, caller_session }) => {
      try {
        const b = resolveBackend(backend);
        const ws = resolveWorkspace(workspace);
        persistRunStart("agent_review", { backend: b.id, workspace: ws, access: "read" });
        const startedAt = Date.now();
        let r: AgentRunResult;
        try {
          r = await b.run({ workspace: ws, prompt: reviewPrompt(ws, base ?? "", extra ?? ""), tool: "agent_review", access: "read" });
        } catch (error) {
          recordSyncError(b.id, "read", caller_session, startedAt);
          throw error;
        }
        recordSyncUsage(b.id, r, { access: "read", caller_session, started_at: startedAt, ended_at: Date.now() });
        return formatRun("agent_review", ws, "read", r);
      } catch (error) {
        return errorResult("agent_review", error);
      }
    },
  );
}
