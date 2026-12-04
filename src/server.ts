import "./load-env.js";

import { maybeRebuildSync } from "./maybe-rebuild.js";



maybeRebuildSync();



import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";

import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";

import { z } from "zod";

import {

  checkCursorHealth,

  CursorBusyError,

  isCursorSyncRunInFlight,

  runCursorAgent,

} from "./agent-runner.js";

import { resolveWorkspace } from "./config.js";

import { CURSOR_AGENT_MCP_INSTRUCTIONS, getCursorGuidelines } from "./guidelines.js";

import { formatCursorToolResult, formatErrorResult } from "./payload.js";

import { buildDebugPrompt, buildReviewPrompt } from "./prompts.js";
import { MCP_VERSION } from "./version.js";
import { registerAgentTools } from "./agent-tools.js";
import { backendConfig } from "./backends/agents-config.js";



const server = new McpServer(

  {

    name: "agent-bridge (cursor-agent-mcp)",

    version: MCP_VERSION,

  },

  {

    instructions: CURSOR_AGENT_MCP_INSTRUCTIONS,

  },

);



const workspaceSchema = z

  .string()

  .optional()

  .describe(

    "Absolute repo path, alias 'vp' (= default VP repo), or omit for default workspace.",

  );



function textPayload(value: unknown) {

  return {

    content: [

      {

        type: "text" as const,

        text: typeof value === "string" ? value : JSON.stringify(value, null, 2),

      },

    ],

  };

}



function busyPayload(error: CursorBusyError) {

  return formatErrorResult("cursor_*", error);

}



async function wrapRun<T>(

  tool: string,

  fn: () => Promise<T>,

): Promise<T | ReturnType<typeof formatErrorResult>> {

  try {

    const cursor = backendConfig("cursor");
    if (!cursor.enabled) {
      // (agents.config.json: cursor off - the tools stay for the clients that name them, and say so)
      throw new Error(
        "the cursor backend is disabled in agents.config.json" + (cursor.note ? ` (${cursor.note})` : "") +
          ". Use agent_ask / agent_review with backend=claude or backend=pi.",
      );
    }

    return await fn();

  } catch (error) {

    if (error instanceof CursorBusyError) {

      return busyPayload(error);

    }

    return formatErrorResult(tool, error);

  }

}



server.tool(

  "cursor_guidelines",

  {},

  async () =>

    textPayload(getCursorGuidelines() + "\n\nCall this when unsure which cursor_* tool or params to use."),

);



server.tool("cursor_health", {}, async () => textPayload(await checkCursorHealth()));



server.tool(

  "cursor_ask",

  {

    prompt: z

      .string()

      .describe(

        "Question or task for cloud Cursor agent. Response returns to OpenCode only (not IDE chat).",

      ),

    workspace: workspaceSchema,

    mode: z

      .enum(["ask", "plan", "default"])

      .optional()

      .describe(

        "plan/ask = read-only plan or Q&A. default = may edit if allow_edits=true. " +

          "Merge/git strategy → plan. Do NOT use cursor_debug for merge.",

      ),

    allow_edits: z

      .boolean()

      .optional()

      .describe(

        "Only with mode=default. Ignored for plan/ask (no --force). " +

          "NEVER set true together with mode=plan.",

      ),

  },

  async ({ prompt, workspace, mode, allow_edits }) =>

    wrapRun("cursor_ask", async () => {

      const ws = resolveWorkspace(workspace);

      const resolvedMode = mode ?? (allow_edits ? "default" : "ask");

      const readOnly = resolvedMode === "plan" || resolvedMode === "ask";

      const result = await runCursorAgent({
        workspace: ws,
        prompt: prompt.trim(),
        tool: "cursor_ask",
        mode: resolvedMode,
        allowEdits: !readOnly && allow_edits === true,
      });



      return formatCursorToolResult(

        {

          ok: result.ok,

          tool: "cursor_ask",

          workspace: ws,

          elapsed_ms: result.elapsedMs,

          timed_out: result.timedOut,

          error: result.error,

          exit_code: result.exitCode,

        },

        result,

      );

    }),

);



server.tool(

  "cursor_review",

  {

    workspace: workspaceSchema,

    base: z

      .string()

      .optional()

      .describe("Git ref for diff base, e.g. origin/main. Empty = working tree only."),

    extra: z

      .string()

      .optional()

      .describe("Extra focus for the review. NOT for merge conflict resolution — use cursor_ask mode=plan."),

  },

  async ({ workspace, base, extra }) =>

    wrapRun("cursor_review", async () => {

      const ws = resolveWorkspace(workspace);

      const prompt = buildReviewPrompt(ws, base ?? "", extra ?? "");

      const result = await runCursorAgent({
        workspace: ws,
        prompt,
        tool: "cursor_review",
        mode: "ask",
      });



      return formatCursorToolResult(

        {

          ok: result.ok,

          tool: "cursor_review",

          workspace: ws,

          elapsed_ms: result.elapsedMs,

          timed_out: result.timedOut,

          error: result.error,

          exit_code: result.exitCode,

        },

        result,

      );

    }),

);



server.tool(

  "cursor_debug",

  {

    symptom: z

      .string()

      .describe(

        "Runtime bug symptom (expected vs actual). NOT for merge conflicts, git, or implementation plans.",

      ),

    workspace: workspaceSchema,

    module: z

      .string()

      .optional()

      .describe("Hint: validation, import, rpc, stone-geometry, …"),

  },

  async ({ symptom, workspace, module }) =>

    wrapRun("cursor_debug", async () => {

      const ws = resolveWorkspace(workspace);

      const moduleHint = module?.trim()

        ? `Начальный module hint: ${module.trim()}`

        : "Определи module по симптому.";

      const prompt = buildDebugPrompt(ws, symptom, moduleHint);

      const result = await runCursorAgent({
        workspace: ws,
        prompt,
        tool: "cursor_debug",
        mode: "ask",
      });



      return formatCursorToolResult(

        {

          ok: result.ok,

          tool: "cursor_debug",

          workspace: ws,

          elapsed_ms: result.elapsedMs,

          timed_out: result.timedOut,

          error: result.error,

          exit_code: result.exitCode,

        },

        result,

      );

    }),

);



registerAgentTools(server);

const transport = new StdioServerTransport();

process.stderr.write(`[cursor-agent-mcp] v${MCP_VERSION} ready (stdio)\n`);

await server.connect(transport);


