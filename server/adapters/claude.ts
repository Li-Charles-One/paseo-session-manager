import fs from "node:fs";
import path from "node:path";
import type { CliSession } from "../../shared/session-contracts";
import {
  type AdapterOperationResult,
  type AdapterRuntime,
  type CliSessionAdapter,
  normalizeTimestampToIso,
} from "./types";
import { mapWithConcurrency } from "../concurrency";
import { assertSafeSessionId } from "../cli-runner";

function safeError(error: unknown, fallback = "文件操作失败"): string {
  const code = error && typeof error === "object" && "code" in error
    ? String((error as { code?: unknown }).code ?? "")
    : "";
  return code ? `${fallback}（${code}）` : fallback;
}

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

interface ClaudeHeader {
  cwd?: string;
  gitBranch?: string;
  timestamp?: string;
  title?: string;
}

async function readClaudeHeader(file: string): Promise<{ header: ClaudeHeader; size: number; mtimeMs: number } | undefined> {
  let handle: fs.promises.FileHandle | undefined;
  let text: string;
  let size = 0;
  let mtimeMs = 0;
  try {
    handle = await fs.promises.open(file, "r");
    const stat = await handle.stat();
    size = stat.size;
    mtimeMs = stat.mtimeMs;
    const buffer = Buffer.alloc(4096);
    const result = await handle.read(buffer, 0, buffer.length, 0);
    text = buffer.subarray(0, result.bytesRead).toString("utf8");
  } catch {
    return undefined;
  } finally {
    try { await handle?.close(); } catch { /* file may disappear */ }
  }
  let cwd: string | undefined;
  let gitBranch: string | undefined;
  let timestamp: string | undefined;
  let title: string | undefined;
  for (const line of text.split(/\r?\n/)) {
    if (!line.trim()) continue;
    let value: unknown;
    try { value = JSON.parse(line); } catch { continue; }
    if (!value || typeof value !== "object") continue;
    const record = value as Record<string, unknown>;
    const nestedPayload = record.payload && typeof record.payload === "object"
      ? record.payload as Record<string, unknown> : undefined;
    const sessionMeta = record.session_meta && typeof record.session_meta === "object"
      ? record.session_meta as Record<string, unknown> : undefined;
    const payload = nestedPayload ?? sessionMeta ?? record;
    if (!cwd && typeof (payload.cwd ?? record.cwd) === "string") cwd = (payload.cwd ?? record.cwd) as string;
    if (!gitBranch && typeof (payload.gitBranch ?? record.gitBranch) === "string") gitBranch = (payload.gitBranch ?? record.gitBranch) as string;
    const timestampValue = payload.timestamp ?? record.timestamp;
    if (!timestamp && (typeof timestampValue === "string" || typeof timestampValue === "number")) {
      timestamp = String(timestampValue);
    }
    const message = record.message && typeof record.message === "object"
      ? record.message as Record<string, unknown> : undefined;
    const role = record.type === "user" || message?.role === "user";
    const content = message?.content ?? payload.content;
    if (!title && role) {
      const raw = typeof content === "string" ? content :
        Array.isArray(content) ? content.map((item) => {
          if (typeof item === "string") return item;
          return typeof item === "object" && item && typeof (item as Record<string, unknown>).text === "string"
            ? (item as Record<string, unknown>).text as string : "";
        }).join(" ") : "";
      const compact = raw.replace(/\s+/g, " ").trim();
      if (compact) title = compact.slice(0, 120);
    }
  }
  return { header: { cwd, gitBranch, timestamp, title }, size, mtimeMs };
}

function claudeFileInfo(root: string, file: string): { category: CliSession["category"]; parentCliSessionId?: string } {
  const relative = path.relative(root, file).split(path.sep);
  if (relative.length >= 4 && relative[relative.length - 2] === "subagents") {
    return { category: "native_subagent", parentCliSessionId: relative[relative.length - 3] };
  }
  return { category: "standalone_cli" };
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
      failedIds.push({ id, error: safeError(error, "会话 ID 不安全") });
    }
  }

  const failAll = (error: string): AdapterOperationResult => ({
    succeededIds,
    failedIds: [
      ...failedIds,
      ...safeIds.map((id) => ({ id, error })),
    ],
  });

  let homeStat: fs.Stats;
  try {
    homeStat = await fs.promises.lstat(claudeHome);
  } catch (error) {
    return failAll(`无法读取 Claude 主目录${safeError(error)}`);
  }
  if (homeStat.isSymbolicLink() || !homeStat.isDirectory()) {
    return failAll("拒绝使用软链形式的 Claude 主目录");
  }

  let rootStat: fs.Stats;
  try {
    rootStat = await fs.promises.lstat(root);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return failAll("Claude projects 目录不存在，未找到会话文件");
    }
    return failAll(`无法读取 Claude projects 目录${safeError(error)}`);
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
    return failAll(`无法确认 Claude 目录安全边界${safeError(error)}`);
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
      const cleanupDirs = new Set<string>();
      for (const resolved of resolvedTargets) {
        const subagentsDir = path.dirname(resolved);
        if (path.basename(subagentsDir) === "subagents") {
          cleanupDirs.add(subagentsDir);
          cleanupDirs.add(path.dirname(subagentsDir));
        }
      }
      for (const directory of cleanupDirs) {
        try {
          const stat = await fs.promises.lstat(directory);
          if (stat.isSymbolicLink() || !stat.isDirectory()) continue;
          const real = await fs.promises.realpath(directory);
          const relative = path.relative(rootReal, real);
          const segments = relative.split(path.sep).filter(Boolean);
          if (!relative || relative.startsWith("..") || path.isAbsolute(relative) || segments.length < 2) continue;
          if ((await fs.promises.readdir(directory)).length === 0) {
            await fs.promises.rmdir(directory);
          }
        } catch {
          // Empty-shell cleanup is best effort after a successful unlink.
        }
      }
      succeededIds.push(id);
    } catch (error) {
      failedIds.push({ id, error: safeError(error, "Claude 删除失败") });
    }
  }
  return { succeededIds, failedIds };
}

export const claudeAdapter: CliSessionAdapter = {
  id: "claude",
  label: "Claude Code",
  deleteSessions: deleteClaudeSessions,
  capabilities: { delete: true },
  async scan(ctx) {
    const root = path.join(ctx.paths.claudeHome, "projects");
    const rootStatPromise = fs.promises.stat(root).catch(() => undefined);
    const filesPromise = files(root);
    const rootStat = await rootStatPromise;
    const installed = Boolean(rootStat?.isDirectory());

    if (!installed) {
      return [];
    }

    const sessionFiles = await filesPromise;
    return mapWithConcurrency(sessionFiles, 16, async (file) => {
      const id = path.basename(file, ".jsonl");
      const loaded = await readClaudeHeader(file);
      const header = loaded?.header ?? {};
      const relation = claudeFileInfo(root, file);
      return {
        id,
        provider: "claude",
        category: relation.category,
        parentCliSessionId: relation.parentCliSessionId,
        cwd: header.cwd,
        metadata: header.gitBranch ? { gitBranch: header.gitBranch } : undefined,
        title: header.title,
        bytes: loaded?.size ?? 0,
        createdAt: normalizeTimestampToIso(header.timestamp),
        updatedAt: loaded ? new Date(loaded.mtimeMs).toISOString() : undefined,
        installed,
        protected: false,
        protectionReasons: [],
        sourceClient: "Claude Code",
      } satisfies CliSession;
    });
  },
};
