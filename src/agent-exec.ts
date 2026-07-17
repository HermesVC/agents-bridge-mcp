import fs from "node:fs";
import path from "node:path";
import { execa, type Result, type StdioOption } from "execa";

export interface AgentInvocation {
  command: string;
  prefixArgs: string[];
}

/** Same date sort as cursor-agent.ps1 Parse-VersionString → YYYYMMDD int. */
function versionSortKey(name: string): number {
  const datePart = name.split("-")[0] ?? name;
  const parts = datePart.split(".");
  if (parts.length !== 3) {
    return 0;
  }
  const year = parts[0] ?? "0";
  const month = (parts[1] ?? "0").padStart(2, "0");
  const day = (parts[2] ?? "0").padStart(2, "0");
  return Number.parseInt(`${year}${month}${day}`, 10);
}

function resolveNodeAgent(agentBin: string): AgentInvocation | null {
  const scriptDir = path.dirname(agentBin);
  const versionsDir = path.join(scriptDir, "versions");
  if (!fs.existsSync(versionsDir)) {
    return null;
  }

  const versionName = fs
    .readdirSync(versionsDir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && /^\d{4}\.\d/.test(entry.name))
    .map((entry) => entry.name)
    .sort((a, b) => versionSortKey(a) - versionSortKey(b))
    .at(-1);

  if (!versionName) {
    return null;
  }

  const nodePath = path.join(versionsDir, versionName, "node.exe");
  const indexPath = path.join(versionsDir, versionName, "index.js");
  if (!fs.existsSync(nodePath) || !fs.existsSync(indexPath)) {
    return null;
  }

  return { command: nodePath, prefixArgs: [indexPath] };
}

/**
 * Resolve Cursor CLI to node.exe + index.js (Windows).
 * Skips agent.cmd → cmd → powershell — that chain can hang when MCP stdio is busy.
 */
export function resolveAgentInvocation(agentBin: string): AgentInvocation {
  const nodeAgent = resolveNodeAgent(agentBin);
  if (nodeAgent) {
    return nodeAgent;
  }

  if (process.platform === "win32") {
    const scriptDir = path.dirname(agentBin);
    const ps1 = path.join(scriptDir, "cursor-agent.ps1");
    if (fs.existsSync(ps1)) {
      const systemRoot = process.env.SystemRoot ?? "C:\\Windows";
      const powershell = path.join(
        systemRoot,
        "System32",
        "WindowsPowerShell",
        "v1.0",
        "powershell.exe",
      );
      return {
        command: fs.existsSync(powershell) ? powershell : "powershell.exe",
        prefixArgs: ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", ps1],
      };
    }
  }

  return { command: agentBin, prefixArgs: [] };
}

export interface ExecAgentOptions {
  input?: string;
  timeout?: number;
  env?: NodeJS.ProcessEnv;
  reject?: boolean;
  all?: boolean;
  maxBuffer?: number;
  onSpawn?: (context: { pid: number }) => void;
}

/** Windows cmd.exe limit ~8191; keep margin for flags. */
export const PROMPT_ARG_MAX_CHARS = 6_000;

const BASE_EXEC_OPTIONS = {
  shell: false as const,
  windowsHide: true,
  forceKillAfterDelay: 5_000,
  cleanup: true,
};

export async function killProcessTree(pid: number): Promise<void> {
  if (!Number.isFinite(pid) || pid <= 0) {
    return;
  }

  if (process.platform === "win32") {
    await execa("taskkill", ["/PID", String(pid), "/T", "/F"], {
      reject: false,
      windowsHide: true,
    });
    return;
  }

  try {
    process.kill(-pid, "SIGKILL");
  } catch {
    try {
      process.kill(pid, "SIGKILL");
    } catch {
      /* ignore */
    }
  }
}

function buildStdio(useStdinPipe: boolean): [StdioOption, StdioOption, StdioOption] {
  return useStdinPipe ? ["pipe", "pipe", "pipe"] : ["ignore", "pipe", "pipe"];
}

/**
 * Spawn Cursor agent CLI.
 * Short prompts go as argv + stdin ignored (agent must not read MCP stdio).
 * Long prompts use a dedicated stdin pipe to node.exe only.
 */
export async function execAgent(
  agentBin: string,
  args: string[],
  options: ExecAgentOptions = {},
): Promise<Result> {
  const inv = resolveAgentInvocation(agentBin);
  let childPid: number | undefined;

  let promptInput = options.input?.trim();
  let spawnArgs = [...inv.prefixArgs, ...args];

  if (promptInput && promptInput.length <= PROMPT_ARG_MAX_CHARS) {
    spawnArgs = [...spawnArgs, promptInput];
    promptInput = undefined;
  }

  const useStdinPipe = Boolean(promptInput);

  const result = await execa(inv.command, spawnArgs, {
    ...BASE_EXEC_OPTIONS,
    stdio: buildStdio(useStdinPipe),
    input: promptInput,
    timeout: options.timeout,
    env: options.env ?? process.env,
    reject: options.reject ?? false,
    all: options.all,
    maxBuffer: options.maxBuffer,
    onSpawn: ({ pid }: { pid: number }) => {
      childPid = pid;
      options.onSpawn?.({ pid });
    },
  });

  if (result.timedOut && childPid !== undefined) {
    await killProcessTree(childPid);
  }

  return result;
}

export function isProcessAlive(pid: number): boolean {
  if (!Number.isFinite(pid) || pid <= 0) {
    return false;
  }

  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    const code = error as NodeJS.ErrnoException;
    return code.code === "EPERM";
  }
}

export function describeAgentInvocation(agentBin: string): string {
  const inv = resolveAgentInvocation(agentBin);
  return [inv.command, ...inv.prefixArgs].join(" ");
}
