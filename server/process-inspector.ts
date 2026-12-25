import { execFile } from "node:child_process";

export type ProcessKind = "antigravity" | "codex" | "opencode";

export interface ProcessInfo {
  pid: number;
  ppid: number;
  elapsed: string;
  rssBytes: number;
  rss: number;
  command: string;
  paseoAgentId?: string;
  kind: ProcessKind;
}

export type ListProcesses = () => string | Promise<string>;

function listSystemProcesses(): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(
      "ps",
      ["-eo", "pid,ppid,etime,rss,command"],
      { encoding: "utf8" },
      (error, stdout) => {
        if (error) {
          reject(error);
          return;
        }
        resolve(stdout);
      },
    );
  });
}

function processKind(command: string): ProcessKind | undefined {
  if (/(?:^|[\s/])agy\s+acp\b/.test(command)) {
    return "antigravity";
  }
  if (/(?:^|[\s/])codex\s+app-server\b/.test(command)) {
    return "codex";
  }
  if (/(?:^|[\s/])opencode\s+serve\b/.test(command)) {
    return "opencode";
  }
  return undefined;
}

function explicitAgentId(command: string): string | undefined {
  const match = command.match(
    /PASEO_AGENT_ID\s*=\s*(?:"([^"]+)"|'([^']+)'|([^\s]+))/,
  );
  return match?.[1] ?? match?.[2] ?? match?.[3];
}

export async function inspectProcesses(
  listProcesses: ListProcesses = listSystemProcesses,
  warnings: string[] = [],
): Promise<ProcessInfo[]> {
  let output: string;
  try {
    const value = await listProcesses();
    if (typeof value !== "string") {
      throw new TypeError("进程列表不是文本");
    }
    output = value;
  } catch (error) {
    warnings.push(`运行进程读取失败: ${String(error)}`);
    return [];
  }

  const result: ProcessInfo[] = [];
  for (const line of output.split(/\r?\n/).slice(1)) {
    const match = line
      .trim()
      .match(/^(\d+)\s+(\d+)\s+(\S+)\s+(\d+)\s+(.+)$/);
    if (!match) {
      continue;
    }

    const kind = processKind(match[5]);
    if (!kind) {
      continue;
    }

    const rss = Number(match[4]);
    result.push({
      pid: Number(match[1]),
      ppid: Number(match[2]),
      elapsed: match[3],
      rssBytes: Number.isFinite(rss) ? rss * 1024 : 0,
      rss: Number.isFinite(rss) ? rss * 1024 : 0,
      command: match[5],
      kind,
      paseoAgentId: explicitAgentId(match[5]),
    });
  }
  return result;
}
