import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { MCP_NAME, MCP_VERSION } from "./version.js";

const PROJECT_ROOT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
);

/** Version baked into the running bundle (current MCP process). */
export function getRunningMcpVersion(): string {
  return MCP_VERSION;
}

/**
 * Latest version declared on disk (src/version.ts).
 * If this differs from `mcp_version` in health, MCP reload is required.
 */
export function getLatestMcpVersionFromDisk(): string {
  try {
    const versionFile = path.join(PROJECT_ROOT, "src", "version.ts");
    const content = fs.readFileSync(versionFile, "utf8");
    const match = content.match(/export const MCP_VERSION = "([^"]+)"/);
    if (match?.[1]) {
      return match[1];
    }
  } catch {
    /* fall through */
  }

  try {
    const pkg = JSON.parse(
      fs.readFileSync(path.join(PROJECT_ROOT, "package.json"), "utf8"),
    ) as { version?: string };
    if (pkg.version) {
      return pkg.version;
    }
  } catch {
    /* ignore */
  }

  return MCP_VERSION;
}

export function getMcpVersionInfo(): {
  mcp_name: string;
  mcp_version: string;
  mcp_latest_version: string;
  mcp_up_to_date: boolean;
  dist_mtime?: string;
} {
  const mcpVersion = getRunningMcpVersion();
  const mcpLatestVersion = getLatestMcpVersionFromDisk();
  let distMtime: string | undefined;

  try {
    const distPath = path.join(PROJECT_ROOT, "dist", "server.js");
    distMtime = fs.statSync(distPath).mtime.toISOString();
  } catch {
    /* dist not built */
  }

  return {
    mcp_name: MCP_NAME,
    mcp_version: mcpVersion,
    mcp_latest_version: mcpLatestVersion,
    mcp_up_to_date: mcpVersion === mcpLatestVersion,
    dist_mtime: distMtime,
  };
}
