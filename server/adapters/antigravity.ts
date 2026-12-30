import fs from "node:fs";
import path from "node:path";
import type { SQLOutputValue } from "node:sqlite";
import type { CliSession } from "../../shared/session-contracts";
import {
  normalizeTimestampToIso,
  type AdapterOperationResult,
  type AdapterRuntime,
  type CliSessionAdapter,
  runtimeCommandRunner,
} from "./types";
import { mapWithConcurrency } from "../concurrency";
import {
  hasTableWithColumns,
  readRows,
  readProjectedRows,
  sqliteFileBytes,
  withSqliteReadOnlyDetailed,
} from "../sqlite-ro";
import {
  assertSafeSessionId,
  invokeCommand,
  resolveBinary,
} from "../cli-runner";

interface AntigravityRow extends Record<string, SQLOutputValue> {}

function safeError(error: unknown, fallback = "文件操作失败"): string {
  const code = error && typeof error === "object" && "code" in error
    ? String((error as { code?: unknown }).code ?? "")
    : "";
  return code ? `${fallback}（${code}）` : fallback;
}

function stringValue(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function numberValue(value: unknown): number {
  if (typeof value === "number" && Number.isFinite(value)) {
    return value;
  }
  if (typeof value === "bigint") {
    const converted = Number(value);
    return Number.isFinite(converted) ? converted : 0;
  }
  return 0;
}

async function fileBytes(file: string): Promise<number> {
  try {
    const stat = await fs.promises.lstat(file);
    return stat.isSymbolicLink() ? 0 : stat.size;
  } catch {
    return 0;
  }
}

async function dirMetrics(dir: string): Promise<{ bytes: number; newestMtimeMs: number }> {
  const dirStat = await fs.promises.lstat(dir).catch(() => undefined);
  if (!dirStat?.isDirectory() || dirStat.isSymbolicLink()) {
    return { bytes: 0, newestMtimeMs: 0 };
  }
  const stack = [dir];
  let total = 0;
  let newestMtimeMs = dirStat.mtimeMs;
  while (stack.length > 0) {
    const current = stack.pop() as string;
    let entries: fs.Dirent[];
    try {
      entries = await fs.promises.readdir(current, { withFileTypes: true });
    } catch {
      continue;
    }
    for (let offset = 0; offset < entries.length; offset += 16) {
      const batch = entries.slice(offset, offset + 16);
      const stats = await Promise.all(batch.map(async (entry) => {
        if (entry.isSymbolicLink()) return undefined;
        const child = path.join(current, entry.name);
        return { child, stat: await fs.promises.lstat(child).catch(() => undefined) };
      }));
      for (const item of stats) {
        if (!item?.stat) continue;
        newestMtimeMs = Math.max(newestMtimeMs, item.stat.mtimeMs);
        if (item.stat.isDirectory()) {
          stack.push(item.child);
        } else {
          total += item.stat.size;
        }
      }
    }
  }
  return { bytes: total, newestMtimeMs };
}

interface DirectoryIndex {
  conversationFilesById: Map<string, string[]>;
  brainDirs: Map<string, string>;
  annotationFiles: Map<string, string>;
}

async function readDirectoryIndex(home: string): Promise<DirectoryIndex> {
  const conversationFilesById = new Map<string, string[]>();
  const brainDirs = new Map<string, string>();
  const annotationFiles = new Map<string, string>();
  const [conversations, brain, annotations] = await Promise.all([
    fs.promises.readdir(path.join(home, "conversations"), { withFileTypes: true }).catch(() => [] as fs.Dirent[]),
    fs.promises.readdir(path.join(home, "brain"), { withFileTypes: true }).catch(() => [] as fs.Dirent[]),
    fs.promises.readdir(path.join(home, "annotations"), { withFileTypes: true }).catch(() => [] as fs.Dirent[]),
  ]);
  for (const entry of conversations) {
    if (entry.isSymbolicLink() || !entry.isFile() || !/\.db(?:-wal|-shm)?$/.test(entry.name)) continue;
    const id = entry.name.replace(/\.db(?:-wal|-shm)?$/, "");
    const key = id.toLowerCase();
    const files = conversationFilesById.get(key) ?? [];
    files.push(path.join(home, "conversations", entry.name));
    conversationFilesById.set(key, files);
  }
  for (const entry of brain) {
    if (!entry.isSymbolicLink() && entry.isDirectory()) {
      brainDirs.set(entry.name.toLowerCase(), entry.name);
    }
  }
  for (const entry of annotations) {
    if (!entry.isSymbolicLink() && entry.isFile() && entry.name.endsWith(".pbtxt")) {
      const id = entry.name.slice(0, -6);
      annotationFiles.set(id.toLowerCase(), id);
    }
  }
  return { conversationFilesById, brainDirs, annotationFiles };
}

async function dirBytes(dir: string): Promise<number> {
  return (await dirMetrics(dir)).bytes;
}

async function hasTitleMarker(file: string): Promise<boolean> {
  let handle: fs.promises.FileHandle | undefined;
  try {
    handle = await fs.promises.open(file, "r");
    const buffer = Buffer.alloc(2048);
    const result = await handle.read(buffer, 0, buffer.length, 0);
    return buffer.subarray(0, result.bytesRead).toString("utf8").includes(
      "Generate a title and a git branch name",
    );
  } catch {
    return false;
  } finally {
    try {
      await handle?.close();
    } catch {
      // The file may have disappeared while it was being inspected.
    }
  }
}

async function antigravitySessionBytes(home: string, id: string): Promise<number> {
  const bytes = await Promise.all([
    fileBytes(path.join(home, "conversations", `${id}.db`)),
    fileBytes(path.join(home, "conversations", `${id}.db-wal`)),
    fileBytes(path.join(home, "conversations", `${id}.db-shm`)),
    dirBytes(path.join(home, "brain", id)),
    fileBytes(path.join(home, "annotations", `${id}.pbtxt`)),
  ]);
  return bytes.reduce((sum, value) => sum + value, 0);
}

function workspaceCwd(value: unknown): string | undefined {
  const values = Array.isArray(value)
    ? value
    : typeof value === "string"
      ? (() => {
          try {
            const parsed = JSON.parse(value);
            return Array.isArray(parsed) ? parsed : [value];
          } catch {
            return [value];
          }
        })()
      : [];
  for (const item of values) {
    if (typeof item !== "string" || !item.startsWith("file://")) {
      continue;
    }
    try {
      const parsed = new URL(item);
      if (parsed.protocol !== "file:" || parsed.hostname) {
        continue;
      }
      const decoded = decodeURIComponent(parsed.pathname);
      if (decoded.startsWith("/") && !decoded.includes("\0")) {
        return decoded;
      }
    } catch {
      // Ignore malformed workspace URIs.
    }
  }
  return undefined;
}

async function orphanDiskRows(
  home: string,
  index: DirectoryIndex,
  indexedIds: Set<string>,
): Promise<CliSession[]> {
  const pathsById = new Map<string, string[]>();
  const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
  const add = (id: string, target: string): void => {
    try {
      const safeId = assertSafeSessionId(id, "Antigravity");
      if (!uuid.test(safeId)) return;
      const key = safeId.toLowerCase();
      if (indexedIds.has(key)) {
        return;
      }
      const paths = pathsById.get(key) ?? [];
      paths.push(target);
      pathsById.set(key, paths);
    } catch {
      // Hidden files and malformed IDs are ignored.
    }
  };
  for (const [id, targets] of index.conversationFilesById) {
    for (const target of targets) add(id, target);
  }
  for (const id of index.brainDirs.values()) add(id, path.join(home, "brain", id));
  for (const id of index.annotationFiles.values()) add(id, path.join(home, "annotations", `${id}.pbtxt`));

  const result = await mapWithConcurrency([...pathsById.values()], 8, async (targets): Promise<CliSession> => {
    const id = path.basename(targets[0]).replace(/\.db(?:-wal|-shm)?$|\.pbtxt$/, "") || path.basename(path.dirname(targets[0]));
    let bytes = 0;
    let newest = 0;
    let recentWal = false;
    for (const target of targets) {
      const isFile = /\.db(?:-wal|-shm)?$/.test(target) || target.endsWith(".pbtxt");
      const targetMetrics = isFile
        ? await fs.promises.lstat(target).then((targetStat) => ({ bytes: targetStat.isSymbolicLink() ? 0 : targetStat.size, newestMtimeMs: targetStat.mtimeMs, recentWal: target.endsWith(".db-wal") && targetStat.size > 0 })).catch(() => ({ bytes: 0, newestMtimeMs: 0, recentWal: false }))
        : { ...(await dirMetrics(target)), recentWal: false };
      bytes += targetMetrics.bytes;
      newest = Math.max(newest, targetMetrics.newestMtimeMs);
      if (targetMetrics.recentWal) recentWal = true;
    }
    const recentActivity = recentWal || (newest > 0 && Date.now() - newest < 10 * 60_000);
    return {
      id,
      provider: "antigravity",
      title: "无索引残留目录",
      category: "orphan_files",
      sourceClient: "磁盘孤儿残留",
      bytes,
      ...(newest > 0 ? { updatedAt: new Date(newest).toISOString() } : {}),
      installed: true,
      protected: false,
      protectionReasons: [],
      metadata: { diskOnly: true, ...(recentActivity ? { recentActivity: true } : {}) },
    };
  });
  return result;
}

export { normalizeTimestampToIso } from "./types";
export { dirBytes, dirMetrics, hasTitleMarker };

async function deleteAntigravitySessions(
  ids: string[],
  runtime: AdapterRuntime = {},
): Promise<AdapterOperationResult> {
  const succeededIds: string[] = [];
  const failedIds: Array<{ id: string; error: string }> = [];
  const safeIds: string[] = [];
  for (const id of ids) {
    try {
      safeIds.push(assertSafeSessionId(id, "Antigravity"));
    } catch (error) {
      failedIds.push({ id, error: safeError(error, "会话 ID 不安全") });
    }
  }
  const sessionMap = new Map<string, CliSession>();
  if (runtime.sessions instanceof Map) {
    for (const [key, session] of runtime.sessions) {
      sessionMap.set(key, session);
      sessionMap.set(session.id, session);
    }
  } else {
    for (const session of runtime.sessions ?? []) {
      sessionMap.set(session.id, session);
    }
  }
  const diskOnlyIds = new Set<string>();
  for (const id of safeIds) {
    const session = sessionMap.get(id);
    if (session?.category === "orphan_files" || session?.metadata?.diskOnly === true) {
      diskOnlyIds.add(id);
    }
  }
  const dbIds = [...new Set(safeIds.filter((id) => !diskOnlyIds.has(id)))];
  const home = runtime.paths?.antigravityHome ?? runtime.antigravityHome;

  const removeDiskOnly = async (id: string, includeConversation = true): Promise<void> => {
    if (!home) {
      throw new Error("缺少 Antigravity 数据目录，无法删除磁盘残留");
    }
    const homeStat = await fs.promises.lstat(home);
    if (homeStat.isSymbolicLink() || !homeStat.isDirectory()) {
      throw new Error("Antigravity 数据目录不是安全的真实目录");
    }
    const homeReal = await fs.promises.realpath(home);
    const dbFile = path.join(home, "conversation_summaries.db");
    const dbStat = await fs.promises.lstat(dbFile).catch(() => undefined);
    if (!dbStat || dbStat.isSymbolicLink() || !dbStat.isFile()) {
      throw new Error("Antigravity 主索引库不可用，已拒绝删除");
    }
    const verification = await withSqliteReadOnlyDetailed(dbFile, (db) => {
      if (!hasTableWithColumns(db, "conversation_summaries", ["conversation_id"])) {
        throw new Error("Antigravity 主索引库缺少 conversation_summaries.conversation_id，已拒绝删除");
      }
      return readRows<AntigravityRow>(db, `SELECT 1 AS "found" FROM "conversation_summaries" WHERE lower("conversation_id") = lower(?) LIMIT 1`, [id]);
    });
    if (verification.immutableFallback) throw new Error("Antigravity 主索引库使用了不安全回退，已拒绝删除");
    if (verification.value.length > 0) {
      throw new Error("会话已存在于主索引库，已拒绝按磁盘残留删除");
    }
    const targets = [
      ["brain", id] as const,
      ["annotations", `${id}.pbtxt`] as const,
      ...(includeConversation
        ? [
            ["conversations", `${id}.db`] as const,
            ["conversations", `${id}.db-wal`] as const,
            ["conversations", `${id}.db-shm`] as const,
          ]
        : []),
    ];
    const pending: Array<{ target: string; stat: fs.Stats; directory: boolean }> = [];
    for (const [bucket, name] of targets) {
      assertSafeSessionId(id, "Antigravity");
      const bucketPath = path.join(home, bucket);
      const bucketStat = await fs.promises.lstat(bucketPath).catch(() => undefined);
      if (!bucketStat) continue;
      if (bucketStat.isSymbolicLink()) throw new Error("拒绝通过软链删除 Antigravity 磁盘残留");
      if (!bucketStat.isDirectory()) throw new Error("Antigravity 子目录类型异常");
      const bucketReal = await fs.promises.realpath(bucketPath);
      const expectedBucket = path.join(homeReal, bucket);
      if (bucketReal !== expectedBucket) {
        throw new Error("拒绝越界删除 Antigravity 磁盘残留");
      }
      const target = path.join(bucketPath, name);
      const targetStat = await fs.promises.lstat(target).catch(() => undefined);
      if (!targetStat) {
        continue;
      }
      if (targetStat.isSymbolicLink()) {
        throw new Error("拒绝删除软链形式的 Antigravity 磁盘残留");
      }
      const targetReal = await fs.promises.realpath(target);
      const relative = path.relative(bucketReal, targetReal);
      if (relative !== name) {
        throw new Error("拒绝越界删除 Antigravity 磁盘残留");
      }
      const expectedDirectory = bucket === "brain";
      if (targetStat.isDirectory() !== expectedDirectory) throw new Error("Antigravity 磁盘残留类型异常");
      pending.push({ target, stat: targetStat, directory: expectedDirectory });
    }
    if (pending.length === 0) {
      throw new Error("未找到可删除的磁盘残留");
    }
    for (const item of pending) {
      if (item.directory) await fs.promises.rm(item.target, { recursive: true, force: false });
      else await fs.promises.unlink(item.target);
    }
  };

  const diskResults = await mapWithConcurrency([...diskOnlyIds], 8, async (id) => {
    try {
      await removeDiskOnly(id);
      return { id, ok: true as const };
    } catch (error) {
      return { id, ok: false as const, error: safeError(error, "磁盘残留删除失败") };
    }
  });
  for (const result of diskResults) {
    if (result.ok) succeededIds.push(result.id);
    else failedIds.push({ id: result.id, error: result.error });
  }

  const cleanupDbResidue = async (id: string, validatedHomeReal?: string): Promise<void> => {
    if (!home || !validatedHomeReal) {
      return;
    }
    const pending: Array<{ target: string; directory: boolean }> = [];
    for (const [bucket, name] of [["brain", id], ["annotations", `${id}.pbtxt`]] as const) {
      assertSafeSessionId(id, "Antigravity");
      const bucketPath = path.join(home, bucket);
      const bucketStat = await fs.promises.lstat(bucketPath).catch((error) => {
        if ((error as NodeJS.ErrnoException)?.code === "ENOENT") return undefined;
        throw error;
      });
      if (!bucketStat) continue;
      if (bucketStat.isSymbolicLink() || !bucketStat.isDirectory()) throw new Error("Antigravity 子目录不安全");
      const bucketReal = await fs.promises.realpath(bucketPath);
      if (bucketReal !== path.join(validatedHomeReal, bucket)) throw new Error("拒绝越界删除 Antigravity 磁盘残留");
      const target = path.join(bucketPath, name);
      const targetStat = await fs.promises.lstat(target).catch((error) => {
        if ((error as NodeJS.ErrnoException)?.code === "ENOENT") return undefined;
        throw error;
      });
      if (!targetStat) continue;
      if (targetStat.isSymbolicLink()) throw new Error("拒绝删除软链形式的 Antigravity 残留");
      const targetReal = await fs.promises.realpath(target);
      const relative = path.relative(bucketReal, targetReal);
      if (relative !== name) throw new Error("Antigravity 残留路径越界");
      const expectedDirectory = bucket === "brain";
      if (targetStat.isDirectory() !== expectedDirectory) throw new Error("Antigravity 残留类型异常");
      pending.push({ target, directory: expectedDirectory });
    }
    for (const item of pending) {
      try {
        if (item.directory) await fs.promises.rm(item.target, { recursive: true, force: false });
        else await fs.promises.unlink(item.target);
      } catch (error) {
        if ((error as NodeJS.ErrnoException)?.code !== "ENOENT") throw error;
      }
    }
    for (const [bucket, name] of [["brain", id], ["annotations", `${id}.pbtxt`]] as const) {
      const residual = await fs.promises.lstat(path.join(home, bucket, name)).catch((error) => {
        if ((error as NodeJS.ErrnoException)?.code === "ENOENT") return undefined;
        throw error;
      });
      if (residual) {
        throw new Error("Antigravity 删除后仍有残留");
      }
    }
  };
  const binary = resolveBinary("agy", runtime.env);

  const validateCleanupRoots = async (): Promise<string | undefined> => {
    if (!home) return undefined;
    const homeStat = await fs.promises.lstat(home).catch((error) => {
      if ((error as NodeJS.ErrnoException)?.code === "ENOENT") return undefined;
      throw error;
    });
    if (!homeStat) return undefined;
    if (homeStat.isSymbolicLink() || !homeStat.isDirectory()) throw new Error("Antigravity 数据目录不安全");
    const homeReal = await fs.promises.realpath(home);
    for (const bucket of ["brain", "annotations", "conversations"]) {
      const bucketPath = path.join(home, bucket);
      const bucketStat = await fs.promises.lstat(bucketPath).catch((error) => {
        if ((error as NodeJS.ErrnoException)?.code === "ENOENT") return undefined;
        throw error;
      });
      if (!bucketStat) continue;
      if (bucketStat.isSymbolicLink() || !bucketStat.isDirectory()) throw new Error("Antigravity 子目录不安全");
      if ((await fs.promises.realpath(bucketPath)) !== path.join(homeReal, bucket)) throw new Error("拒绝越界删除 Antigravity 磁盘残留");
    }
    return homeReal;
  };

  for (let offset = 0; offset < dbIds.length; offset += 25) {
    const batch = dbIds.slice(offset, offset + 25);
    let validatedHomeReal: string | undefined;
    try {
      validatedHomeReal = await validateCleanupRoots();
    } catch (error) {
      failedIds.push(...batch.map((id) => ({ id, error: safeError(error, "Antigravity 根目录不安全") })));
      continue;
    }
    try {
      await invokeCommand(
        runtimeCommandRunner(runtime),
        binary,
        ["conversations", "clean", "--yes", ...batch],
        { timeout: runtime.timeoutMs ?? runtime.timeout, maxBuffer: runtime.maxBuffer, env: runtime.env },
      );
    } catch {
      for (const id of batch) {
        try {
          await invokeCommand(
            runtimeCommandRunner(runtime),
            binary,
            ["conversations", "clean", "--yes", id],
            { timeout: runtime.timeoutMs ?? runtime.timeout, maxBuffer: runtime.maxBuffer, env: runtime.env },
          );
        } catch (itemError) {
          failedIds.push({ id, error: safeError(itemError, "Antigravity 删除失败") });
          continue;
        }
        try {
          await cleanupDbResidue(id, validatedHomeReal);
          succeededIds.push(id);
        } catch (itemError) {
          failedIds.push({ id, error: safeError(itemError, "数据库残留清理失败") });
        }
      }
      continue;
    }
    const results = await mapWithConcurrency(batch, 12, async (id) => {
      try {
        await cleanupDbResidue(id, validatedHomeReal);
        return { id, ok: true as const };
      } catch (error) {
        return { id, ok: false as const, error: safeError(error, "数据库残留清理失败") };
      }
    });
    for (const result of results) {
      if (result.ok) succeededIds.push(result.id);
      else failedIds.push({ id: result.id, error: result.error });
    }
  }
  return { succeededIds, failedIds };
}

async function compactAntigravitySessions(
  ids: string[],
  runtime: AdapterRuntime = {},
): Promise<AdapterOperationResult> {
  const safeIds: string[] = [];
  const failedIds: Array<{ id: string; error: string }> = [];
  for (const id of ids) {
    try {
      safeIds.push(assertSafeSessionId(id, "Antigravity"));
    } catch (error) {
      failedIds.push({ id, error: safeError(error, "会话 ID 不安全") });
    }
  }
  if (safeIds.length === 0) {
    return { succeededIds: [], failedIds };
  }
  const home = runtime.paths?.antigravityHome ?? runtime.antigravityHome;
  const before = home
    ? await Promise.all(safeIds.map((id) => antigravitySessionBytes(home, id)))
    : safeIds.map(() => 0);
  try {
    await invokeCommand(
      runtimeCommandRunner(runtime),
      resolveBinary("agy", runtime.env),
      ["conversations", "compact", "--yes", ...safeIds],
      { timeout: runtime.timeoutMs ?? runtime.timeout, maxBuffer: runtime.maxBuffer, env: runtime.env },
    );
  } catch (error) {
    failedIds.push(...safeIds.map((id) => ({ id, error: safeError(error, "Antigravity 压缩失败") })));
    return { succeededIds: [], failedIds };
  }
  const after = home
    ? await Promise.all(safeIds.map((id) => antigravitySessionBytes(home, id)))
    : safeIds.map(() => 0);
  return {
    succeededIds: safeIds,
    failedIds,
    reclaimedBytes: Math.max(
      0,
      before.reduce((sum, bytes, index) => sum + bytes - after[index], 0),
    ),
  };
}

export const antigravityAdapter: CliSessionAdapter = {
  id: "antigravity",
  label: "Antigravity",
  deleteSessions: deleteAntigravitySessions,
  compactSessions: compactAntigravitySessions,
  capabilities: { delete: true, compact: true },
  async scan(ctx) {
    const home = ctx.paths.antigravityHome;
    const dbFile = path.join(home, "conversation_summaries.db");
    const directoryIndexPromise = readDirectoryIndex(home);
    const dbExists = await fs.promises.stat(dbFile).catch(() => undefined);
    let rows: AntigravityRow[] = [];
    let indexReadable = false;
    let immutableFallback = false;

    if (dbExists) {
      try {
        const detailed = await withSqliteReadOnlyDetailed(dbFile, (db) => {
          const valid = hasTableWithColumns(db, "conversation_summaries", ["conversation_id"]);
          return {
            valid,
            rows: valid ? readProjectedRows<AntigravityRow>(
              db, "conversation_summaries", [
                "conversation_id",
                "title",
                "step_count",
                "last_modified_time",
                "status",
                "parent_conversation_id",
                "spawner_conversation_id",
                "non_top_level",
                "not_fully_idle",
                "source",
                "workspace_uris",
                "project_id",
                "agent_name",
              ],
            ) : [],
          };
        });
        rows = detailed.value.rows;
        if (!detailed.value.valid) {
          ctx.warnings.push("Antigravity 主索引库缺少 conversation_summaries.conversation_id，已停止磁盘孤儿判断");
        } else if (detailed.immutableFallback) {
          immutableFallback = true;
          ctx.warnings.push("Antigravity 主索引库使用 WAL 回退只读快照，保留已读记录并停止磁盘孤儿判断");
        } else {
          indexReadable = true;
        }
      } catch (error) {
        ctx.warnings.push(`Antigravity 数据库读取失败: ${String(error)}`);
      }
    }

    ctx.providerStats?.set("antigravity", {
      databaseBytes: await sqliteFileBytes(dbFile),
    });

    const indexedIds = new Set(
      rows
        .map((row) => stringValue(row.conversation_id))
        .filter((id): id is string => Boolean(id))
        .map((id) => id.toLowerCase()),
    );
    const directoryIndex = await directoryIndexPromise;
    const sessions = await mapWithConcurrency(rows, 16, async (row): Promise<CliSession | undefined> => {
      const id = stringValue(row.conversation_id);
      if (!id) {
        return undefined;
      }
      const parentCliSessionId =
        stringValue(row.parent_conversation_id) ??
        stringValue(row.spawner_conversation_id);
      const native =
        numberValue(row.non_top_level) === 1 || Boolean(parentCliSessionId);
      const transcript = path.join(
        home,
        "brain",
        directoryIndex.brainDirs.get(id.toLowerCase()) ?? id,
        ".system_generated",
        "logs",
        "transcript.jsonl",
      );
      const stepCount = numberValue(row.step_count);
      const titleHelper =
        stepCount === 2 && directoryIndex.brainDirs.has(id.toLowerCase()) && (await hasTitleMarker(transcript));
      let category: CliSession["category"];
      if (native) {
        category = "native_subagent";
      } else if (stepCount === 0) {
        category = "empty_shell";
      } else if (titleHelper) {
        category = "title_helper";
      } else {
        category = "standalone_cli";
      }
      if (immutableFallback && (category === "empty_shell" || category === "title_helper")) {
        category = "standalone_cli";
      }

      const indexedFiles = directoryIndex.conversationFilesById.get(id.toLowerCase()) ?? [];
      const fileSizes = await Promise.all(indexedFiles.map((file) => fileBytes(file)));
      const brainDir = directoryIndex.brainDirs.get(id.toLowerCase());
      const brainBytes = brainDir
        ? await dirBytes(path.join(home, "brain", brainDir))
        : 0;
      const annotationId = directoryIndex.annotationFiles.get(id.toLowerCase());
      const annotationBytes = annotationId
        ? await fileBytes(path.join(home, "annotations", `${annotationId}.pbtxt`))
        : 0;
      const conversationBytes = fileSizes.reduce((sum, value) => sum + value, 0) + brainBytes + annotationBytes;
      const status = stringValue(row.status);
      const notFullyIdle =
        row.not_fully_idle === 1 ||
        row.not_fully_idle === "1" ||
        row.not_fully_idle === 1n ||
        (row.not_fully_idle as unknown) === true;
      const metadata =
        status === "CASCADE_RUN_STATUS_RUNNING" ||
        notFullyIdle
          ? {
              ...(status ? { status } : {}),
              not_fully_idle: notFullyIdle ? 1 : 0,
            }
          : undefined;
      const projectId = stringValue(row.project_id);
      const sessionMetadata = {
        ...(metadata ?? {}),
        ...(projectId ? { projectId } : {}),
      };

      return {
        id,
        provider: "antigravity",
        sourceClient: "Antigravity",
        title: stringValue(row.title) ?? stringValue(row.agent_name),
        cwd: workspaceCwd(row.workspace_uris),
        category,
        parentCliSessionId,
        stepCount,
        archived: false,
        bytes: conversationBytes,
        updatedAt: normalizeTimestampToIso(row.last_modified_time),
        installed: Boolean(dbExists),
        protected: false,
        protectionReasons: [],
        metadata: Object.keys(sessionMetadata).length > 0 ? sessionMetadata : undefined,
      } as CliSession;
    }).then((mapped) => mapped.filter((session): session is CliSession => Boolean(session)));
    return [...sessions, ...(dbExists && indexReadable ? await orphanDiskRows(home, directoryIndex, indexedIds) : [])];
  },
};
