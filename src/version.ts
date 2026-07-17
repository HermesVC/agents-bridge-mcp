/**
 * MCP release version — bump on every cursor-agent-mcp change you want agents to detect.
 *
 * After `npm run build` + MCP reload, `cursor_health` must show
 * `mcp_version === mcp_latest_version` and `mcp_up_to_date: true`.
 */
export const MCP_VERSION = "1.5.1";

/** Human-readable label for logs and health output. */
export const MCP_NAME = "cursor-agent-mcp";
