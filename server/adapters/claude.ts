import fs from "node:fs";
import path from "node:path";
import type { CliSession } from "../../shared/session-contracts";
import {
  findPaseoAgent,
  rootAgentIdFor,
  type AdapterOperationResult,
  type AdapterRuntime,
  type CliSessionAdapter,
} from "./types";
import { assertSafeSessionId } from "../cli-runner";

async function files(dir: string, output: string[] = []): Promise<string[]> {
  let entries: fs.Dirent[];
  try {
    entries = await fs.promises.readdir(dir, { withFileTypes: true });
  } catch {
    return output;
  }

  for (const entry of entries) {
    if (entry.isSymbolicLink()) {
      continue;
    }
    const file = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      await files(file, output);
    } else if (entry.isFile() && entry.name.endsWith(".jsonl")) {
      output.push(file);
    }
  }
  return output;
}

export { normalizeTimestampToIso } from "./types";

async function claudeJsonlFiles(
  root: string,
  id: string,
  output: string[] = [],
): Promise<string[]> {
  let entries: fs.Dirent[];
  try {
    entries = await fs.promises.readdir(root, { withFileTypes: true });
  } catch {
    return output;
  }
  for (const entry of entries) {
    if (entry.isSymbolicLink() && entry.name === `${id}.jsonl`) {
      output.push(path.join(root, entry.name));
      continue;
    }
    if (entry.isSymbolicLink()) {
      continue;
    }
    const target = path.join(root, entry.name);
    if (entry.isDirectory()) {
      await claudeJsonlFiles(target, id, output);
      continue;
    }
    if (entry.isFile() && entry.name === `${id}.jsonl`) {
      output.push(target);
    }
  }
  return output;
}

async function deleteClaudeSessions(
  ids: string[],
  runtime: AdapterRuntime = {},
): Promise<AdapterOperationResult> {
  const claudeHome = runtime.paths?.claudeHome ?? runtime.claudeHome;
  if (!claudeHome) {
    return {
      succeededIds: [],
      failedIds: ids.map((id) => ({ id, error: "缺少 Claude 主目录，已拒绝删除" })),
    };
  }
  const root = path.resolve(claudeHome, "projects");
  const succeededIds: string[] = [];
  const failedIds: Array<{ id: string; error: string }> = [];
  const safeIds: string[] = [];
  for (const id of ids) {
    try {
      safeIds.push(assertSafeSessionId(id, "Claude"));
    } catch (error) {
      failedIds.push({ id, error: String(error) });
    }
  }

  const failAll = (error: string): AdapterOperationResult => ({
    succeededIds,
    failedIds: [
      ...failedIds,
      ...safeIds.map((id) => ({ id, error })),
    ],
  });

  let rootStat: fs.Stats;
  try {
    rootStat = await fs.promises.lstat(root);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return failAll("Claude projects 目录不存在，未找到会话文件");
    }
    return failAll(`无法读取 Claude projects 目录: ${String(error)}`);
  }
  if (rootStat.isSymbolicLink()) {
    return failAll("拒绝使用软链形式的 Claude projects 目录");
  }
  if (!rootStat.isDirectory()) {
    return failAll("Claude projects 不是目录，已拒绝删除");
  }

  let homeReal: string;
  let rootReal: string;
  try {
    homeReal = await fs.promises.realpath(claudeHome);
    rootReal = await fs.promises.realpath(root);
  } catch (error) {
    return failAll(`无法确认 Claude 目录安全边界: ${String(error)}`);
  }
  if (rootReal !== path.join(homeReal, "projects")) {
    return failAll("Claude projects 目录软链逃出 Claude 主目录");
  }

  for (const id of safeIds) {
    const targets = await claudeJsonlFiles(root, id);
    if (targets.length === 0) {
      failedIds.push({ id, error: "未找到对应的 Claude 会话文件" });
      continue;
    }
    try {
      const resolvedTargets: string[] = [];
      for (const target of targets) {
        const resolved = path.resolve(target);
        const relative = path.relative(root, resolved);
        if (relative.startsWith("..") || path.isAbsolute(relative)) {
          throw new Error("Claude 会话路径逃出 projects 目录");
        }
        const targetStat = await fs.promises.lstat(resolved);
        if (targetStat.isSymbolicLink()) {
          throw new Error("拒绝删除指向目录外的 Claude 软链");
        }
        const targetReal = await fs.promises.realpath(resolved);
        const realRelative = path.relative(rootReal, targetReal);
        if (realRelative.startsWith("..") || path.isAbsolute(realRelative)) {
          throw new Error("拒绝删除指向目录外的 Claude 文件");
        }
        resolvedTargets.push(resolved);
      }
      for (const resolved of resolvedTargets) {
        await fs.promises.unlink(resolved);
      }
      succeededIds.push(id);
    } catch (error) {
      failedIds.push({ id, error: String(error) });
    }
  }
  return { succeededIds, failedIds };
}

export const claudeAdapter: CliSessionAdapter = {
  id: "claude",
  label: "Claude Code",
  deleteSessions: deleteClaudeSessions,
  async scan(ctx) {
    const root = path.join(ctx.paths.claudeHome, "projects");
    const rootStat = await fs.promises.stat(root).catch(() => undefined);
    const installed = Boolean(rootStat?.isDirectory());
    const result: CliSession[] = [];

    if (!installed) {
      return result;
    }

    for (const file of await files(root)) {
      const id = path.basename(file, ".jsonl");
      const paseo = findPaseoAgent(ctx.paseo.agents, "claude", id);
      const stat = await fs.promises.stat(file).catch(() => undefined);
      result.push({
        id,
        provider: "claude",
        category: paseo
          ? paseo.archivedAt
            ? "paseo_archived"
            : "paseo_active"
          : "standalone_cli",
        paseoAgentId: paseo?.id,
        paseoRootAgentId: rootAgentIdFor(ctx.paseo, paseo?.id),
        bytes: stat?.size ?? 0,
        updatedAt: stat ? new Date(stat.mtimeMs).toISOString() : undefined,
        installed,
        protected: false,
        protectionReasons: [],
        metadata: { file },
      });
    }
    return result;
  },
};
