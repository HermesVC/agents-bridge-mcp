import { MCP_VERSION } from "./version.js";
import { AGENT_GUIDELINES } from "./agent-tools.js";

export const CURSOR_AGENT_MCP_INSTRUCTIONS = `<agent_bridge version="${MCP_VERSION}">
${AGENT_GUIDELINES}
</agent_bridge>

<cursor_agent_mcp version="${MCP_VERSION}" status="disabled in agents.config.json unless its cursor backend says enabled">

<who_calls_whom>
  YOU (OpenCode / local planner) call cursor_* tools on MCP server cursor-agent.
  Each cursor_* runs headless "agent -p" — a SEPARATE cloud Cursor agent subprocess.
  The response returns ONLY to OpenCode as tool JSON (field response) — NOT to Cursor IDE chat.
  Do NOT expect the user's open Cursor IDE session to show activity or reply.
</who_calls_whom>

<symmetry>
  delegate-mcp: Cursor IDE planner → OpenCode discussant (local Ornith) via delegate_*
  cursor-agent-mcp: OpenCode planner → Cursor cloud agent via cursor_*
  vp-local-project: read-only VP context for BOTH sides (read_context, contracts, review profiles)
</symmetry>

<mcp_servers>
  vp-local-project — cheap, local. USE FIRST for rules, contracts, grep via search_code.
  cursor-agent (this server) — expensive, slow (15s–5min). Escalation only. Max 1 cursor_* per turn.
  NEVER call cursor_* and delegate_* in the same turn.
</mcp_servers>

<decision_tree>
  VP rules / contracts / review router → vp-local-project only (no cursor_*).
  Git diff code review report → cursor_review (NOT cursor_ask, NOT cursor_debug).
  Debug symptom → hypotheses table, no code fix yet → cursor_debug (NOT cursor_ask).
  Plan / merge strategy / architecture / "how to resolve conflicts" → cursor_ask mode=plan, allow_edits omitted or false.
  Implement / edit files via cloud agent → cursor_ask mode=default, allow_edits=true.
  Merge conflicts / rebase / git strategy → cursor_ask mode=plan — NEVER cursor_debug.
</decision_tree>

<cursor_ask_params>
  mode=plan or mode=ask → read-only. allow_edits MUST be false or omitted (server strips --force).
  mode=default + allow_edits=true → agent may edit files (--force).
  FORBIDDEN: mode=plan + allow_edits=true — conflicting; server ignores allow_edits for plan/ask.
</cursor_ask_params>

<after_cursor_call>
  Wait for the full tool result. Two text blocks: human-readable header + JSON.
  Read header lines ok, elapsed_ms, error, full_log path.
  While running: logs/latest-run.json has status=running; logs/running.json has elapsed_sec.
  Large prompts use stdin (not Windows cmd line) — safe for long plan tasks.
  Plan/review tasks often take 1–15 minutes — do NOT retry until tool result or error returns.
  If ok=false or empty response — tell the user the error; do not claim Cursor IDE replied.
  Do not retry cursor_* in the same turn (CURSOR_BUSY). Next turn only.
</after_cursor_call>

<workspace>
  workspace: absolute path OR alias "vp" (default VP repo). Do NOT pass bare "vp" as relative cwd.
  Omit workspace to use CURSOR_AGENT_DEFAULT_WORKSPACE from .env (see .env.example).
</workspace>

<auth>
  cursor_health() before first cursor_* in a session.
  Works with agent login on this machine OR CURSOR_API_KEY in cursor-agent-mcp/.env.
</auth>

<tools>
  cursor_guidelines — this playbook
  cursor_health — agent CLI, auth, busy, **mcp_version / mcp_latest_version / mcp_up_to_date**
  cursor_ask — one-shot (see decision_tree + cursor_ask_params)
  cursor_review — git diff review with MCP review router
  cursor_debug — debug hypothesis table only (symptom → hypotheses)
</tools>

</cursor_agent_mcp>`;

export function getCursorGuidelines(): string {
  return CURSOR_AGENT_MCP_INSTRUCTIONS;
}
