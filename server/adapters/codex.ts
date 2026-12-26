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
import { assertCodexSessionId, invokeCommand, resolveBinary } from "../cli-runner";

interface CodexRow extends Record<string, SQLOutputValue> {}

function safeError(error: unknown, fallback = "文件操作失败"): string {
  const candidate = error && typeof error === "object"
    ? error as { code?: unknown; stderr?: unknown; message?: unknown }
    : undefined;
  const rawCode = candidate?.code;
  const code = typeof rawCode === "number" || typeof rawCode === "string"
    ? String(rawCode)
    : "";
  const message = typeof candidate?.message === "string" ? candidate.message : "";
  const stderr = typeof candidate?.stderr === "string" ? candidate.stderr : "";
  const combined = `${stderr}\n${message}`.toLowerCase();

  if (code === "ENOENT") return `${fallback}（未找到 codex 命令）`;
  if (
    code === "EACCES" ||
    code === "EPERM" ||
    combined.includes("permission denied") ||
    combined.includes("operation not permitted")
  ) {
    return `${fallback}（权限不足）`;
  }
  if (code === "ETIMEDOUT" || message.includes("超时")) return `${fallback}（命令执行超时）`;
  if (code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER" || message.includes("输出超限")) {
    return `${fallback}（命令输出超限）`;
  }
  if (combined.includes("failed to start embedded app server")) {
    return `${fallback}（Codex 本地服务启动失败）`;
  }
  if (
    combined.includes("session not found") ||
    combined.includes("no thread found") ||
    combined.includes("thread_store_not_found")
  ) {
    return `${fallback}（目标会话已不存在）`;
  }
  if (
    combined.includes("sqlite_busy") ||
    combined.includes("database is locked") ||
    combined.includes("thread_store_retryable")
  ) {
    return `${fallback}（Codex 数据库正忙，请稍后重试）`;
  }
  if (combined.includes("failed to delete session")) {
    return `${fallback}（Codex CLI 无法删除该会话，可能已失效或已被移除）`;
  }
  if (/^\d+$/.test(code)) return `${fallback}（CLI 退出码 ${code}）`;
  if (/^[A-Za-z0-9_-]+$/.test(code)) return `${fallback}（${code}）`;
  return fallback;
}

function stringValue(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}
function numberValue(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "bigint") {
    const converted = Number(value);
    return Number.isFinite(converted) ? converted : undefined;
  }
  return undefined;
}
function booleanValue(value: unknown): boolean {
  return value === true || value === 1 || value === "1";
}
export function parseSource(value: unknown): Record<string, unknown> | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trimStart();
  if (!trimmed.startsWith("{")) return undefined;
  try {
    const parsed = JSON.parse(trimmed) as unknown;
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? parsed as Record<string, unknown>
      : undefined;
  } catch {
    return undefined;
  }
}
function findNestedString(value: unknown, field: string): string | undefined {
  if (value && typeof value === "object" && !Array.isArray(value)) {
    const record = value as Record<string, unknown>;
    const direct = stringValue(record[field]);
    if (direct) return direct;
    for (const nested of Object.values(record)) {
      const found = findNestedString(nested, field);
      if (found) return found;
    }
  } else if (Array.isArray(value)) {
    for (const nested of value) {
      const found = findNestedString(nested, field);
      if (found) return found;
    }
  }
  return undefined;
}
function sourceIndicates(value: unknown, term: string): boolean {
  return typeof value === "string" && value.toLowerCase().includes(term);
}
function sourceClientFor(originator: unknown, source: unknown, threadSource: unknown): string {
  const origin = stringValue(originator)?.toLowerCase();
  if (origin?.includes("desktop")) return "Codex 桌面端";
  if (origin && /vscode|cursor|windsurf|ide/i.test(origin)) return "VS Code / IDE";
  if (origin === "codex_cli_rs" || source === "cli" || source === "exec" || threadSource === "cli" || threadSource === "exec") return "终端 CLI";
  if (source === "vscode" || threadSource === "vscode") return "VS Code / IDE";
  return "Codex";
}
async function sessionRecordSize(sessionRecordPath: string | undefined): Promise<{ bytes: number; missing: boolean }> {
  if (!sessionRecordPath) return { bytes: 0, missing: true };
  try {
    const stat = await fs.promises.stat(sessionRecordPath);
    return { bytes: stat.size, missing: false };
  } catch {
    return { bytes: 0, missing: true };
  }
}
async function highestStateFile(codexHome: string): Promise<string> {
  let entries: fs.Dirent[] = [];
  try {
    entries = await fs.promises.readdir(codexHome, { withFileTypes: true });
  } catch {
    return path.join(codexHome, "state_5.sqlite");
  }
  let highest = -1;
  let selected: string | undefined;
  for (const entry of entries) {
    const match = entry.name.match(/^state_(\d+)\.sqlite$/);
    if (!match || !entry.isFile()) continue;
    const version = Number(match[1]);
    if (version > highest) {
      highest = version;
      selected = path.join(codexHome, entry.name);
    }
  }
  return selected ?? path.join(codexHome, "state_5.sqlite");
}
async function walkJsonlFiles(root: string, output: string[] = []): Promise<string[]> {
  let entries: fs.Dirent[];
  try {
    entries = await fs.promises.readdir(root, { withFileTypes: true });
  } catch {
    return output;
  }
  for (const entry of entries) {
    if (entry.isSymbolicLink()) continue;
    const target = path.join(root, entry.name);
    if (entry.isDirectory()) await walkJsonlFiles(target, output);
    else if (entry.isFile() && entry.name.endsWith(".jsonl")) output.push(target);
  }
  return output;
}
function uuidFromJsonl(file: string): string | undefined {
  return path.basename(file).match(/^(?:rollout-\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-)?([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.jsonl$/i)?.[1];
}
async function jsonlHeader(file: string): Promise<Record<string, unknown>> {
  try {
    const handle = await fs.promises.open(file, "r");
    try {
      const buffer = Buffer.alloc(16 * 1024);
      const result = await handle.read(buffer, 0, buffer.length, 0);
      const firstLine = buffer.subarray(0, result.bytesRead).toString("utf8").split(/\r?\n/, 1)[0];
      const parsed = JSON.parse(firstLine) as Record<string, unknown>;
      const payload = parsed?.type === "session_meta" && parsed.payload && typeof parsed.payload === "object" ? parsed.payload as Record<string, unknown> : parsed;
      return payload && typeof payload === "object" ? payload : {};
    } finally {
      await handle.close();
    }
  } catch {
    return {};
  }
}
interface DiskJsonl { id: string; file: string; archived: boolean; bytes: number; header: Record<string, unknown>; }
async function discoverDiskJsonl(codexHome: string, stateIds: Set<string>): Promise<DiskJsonl[]> {
  const files = (await Promise.all([
    walkJsonlFiles(path.join(codexHome, "sessions")).then((items) => items.map((file) => [file, false] as const)),
    walkJsonlFiles(path.join(codexHome, "archived_sessions")).then((items) => items.map((file) => [file, true] as const)),
  ])).flat();
  return mapWithConcurrency(files, 24, async ([file, archived]) => {
    const id = uuidFromJsonl(file);
    if (!id) return undefined;
    const stat = await fs.promises.stat(file).catch(() => undefined);
    if (!stat) return undefined;
    return { id, file, archived, bytes: stat.size, header: stateIds.has(id.toLowerCase()) ? {} : await jsonlHeader(file) };
  }).then((items) => items.filter((item): item is DiskJsonl => Boolean(item)));
}
function runtimeSession(runtime: AdapterRuntime, id: string): CliSession | undefined {
  const lower = id.toLowerCase();
  if (runtime.sessions instanceof Map) {
    const direct = runtime.sessions.get(id) ?? runtime.sessions.get(`codex:${id}`);
    if (direct) return direct;
    for (const [key, session] of runtime.sessions) {
      if (
        session.provider === "codex" &&
        (session.id.toLowerCase() === lower ||
          key.toLowerCase() === lower ||
          key.toLowerCase() === `codex:${lower}`)
      ) {
        return session;
      }
    }
    return undefined;
  }
  return runtime.sessions?.find(
    (session) => session.provider === "codex" && session.id.toLowerCase() === lower,
  );
}
async function safeDiskDelete(id: string, codexHome: string): Promise<boolean> {
  const safeId = assertCodexSessionId(id);
  const homeStat = await fs.promises.lstat(codexHome);
  if (homeStat.isSymbolicLink() || !homeStat.isDirectory()) throw new Error("Codex 主目录不是安全目录");
  const homeReal = await fs.promises.realpath(codexHome);
  const stateFile = await highestStateFile(codexHome);
  const stateStat = await fs.promises.lstat(stateFile).catch(() => undefined);
  if (!stateStat || stateStat.isSymbolicLink() || !stateStat.isFile()) throw new Error("Codex 主索引库不可用，已拒绝删除");
  const verification = await withSqliteReadOnlyDetailed(stateFile, (db) =>
    (() => {
      if (!hasTableWithColumns(db, "threads", ["id"])) {
        throw new Error("Codex 主索引库缺少 threads.id，已拒绝删除");
      }
      return readRows<CodexRow>(db, `SELECT 1 AS "found" FROM "threads" WHERE lower("id") = lower(?) LIMIT 1`, [safeId]);
    })(),
  );
  if (verification.immutableFallback) throw new Error("Codex 主索引库使用了不安全回退，已拒绝删除");
  if (verification.value.length > 0) {
    throw new Error("会话已存在于主索引库，已拒绝按磁盘残留删除");
  }
  const pending: string[] = [];
  for (const directory of ["sessions", "archived_sessions"]) {
    const root = path.join(codexHome, directory);
    let rootStat: fs.Stats;
    try { rootStat = await fs.promises.lstat(root); } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
      throw error;
    }
    if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) throw new Error(`Codex ${directory} 目录不安全`);
    const rootReal = await fs.promises.realpath(root);
    if (rootReal !== path.join(homeReal, directory)) throw new Error(`Codex ${directory} 目录越界`);
    for (const file of await walkJsonlFiles(root)) {
      if (uuidFromJsonl(file)?.toLowerCase() !== safeId.toLowerCase()) continue;
      const stat = await fs.promises.lstat(file);
      if (stat.isSymbolicLink() || !stat.isFile()) throw new Error("拒绝删除软链形式的 Codex 会话文件");
      const real = await fs.promises.realpath(file);
      const relative = path.relative(rootReal, real);
      if (!relative || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) throw new Error("Codex 会话文件越出安全目录");
      pending.push(real);
    }
  }
  if (pending.length === 0) return false;
  for (const real of pending) await fs.promises.unlink(real);
  return true;
}
function shouldVerifyAbsentAfterCliError(error: unknown): boolean {
  if (!error || typeof error !== "object") {
    return true;
  }
  const candidate = error as { code?: unknown; stderr?: unknown; message?: unknown };
  const code = typeof candidate.code === "string" ? candidate.code : "";
  if (
    code === "ENOENT" ||
    code === "EACCES" ||
    code === "EPERM" ||
    code === "ETIMEDOUT" ||
    code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER"
  ) {
    return false;
  }
  const message = typeof candidate.message === "string" ? candidate.message : "";
  const stderr = typeof candidate.stderr === "string" ? candidate.stderr : "";
  const combined = `${stderr}\n${message}`.toLowerCase();
  if (
    message.includes("超时") ||
    message.includes("输出超限") ||
    combined.includes("permission denied") ||
    combined.includes("operation not permitted") ||
    combined.includes("eacces") ||
    combined.includes("eperm") ||
    combined.includes("failed to start embedded app server") ||
    combined.includes("sqlite_busy") ||
    combined.includes("database is locked") ||
    combined.includes("thread_store_retryable")
  ) {
    return false;
  }
  return true;
}

async function strictHasMatchingJsonl(
  root: string,
  targetLower: string,
): Promise<boolean> {
  const entries = await fs.promises.readdir(root, { withFileTypes: true });
  for (const entry of entries) {
    if (entry.isSymbolicLink()) {
      throw new Error("Codex 会话目录包含软链，无法确认已删除");
    }
    const target = path.join(root, entry.name);
    if (entry.isDirectory()) {
      if (await strictHasMatchingJsonl(target, targetLower)) {
        return true;
      }
      continue;
    }
    if (entry.isFile() && entry.name.endsWith(".jsonl")) {
      if (uuidFromJsonl(target)?.toLowerCase() === targetLower) {
        return true;
      }
    }
  }
  return false;
}

async function readPreDeleteRolloutPaths(
  codexHome: string | undefined,
  ids: string[],
): Promise<{ ok: boolean; paths: Map<string, string> }> {
  const paths = new Map<string, string>();
  if (!codexHome || ids.length === 0) {
    return { ok: false, paths };
  }
  try {
    const homeStat = await fs.promises.lstat(codexHome);
    if (homeStat.isSymbolicLink() || !homeStat.isDirectory()) {
      return { ok: false, paths };
    }
    const stateFile = await highestStateFile(codexHome);
    const stateStat = await fs.promises.lstat(stateFile);
    if (stateStat.isSymbolicLink() || !stateStat.isFile()) {
      return { ok: false, paths };
    }
    const wanted = new Set(ids.map((id) => id.toLowerCase()));
    const detailed = await withSqliteReadOnlyDetailed(stateFile, (db) => {
      if (!hasTableWithColumns(db, "threads", ["id"])) {
        return false;
      }
      if (!hasTableWithColumns(db, "threads", ["rollout_path"])) {
        return true;
      }
      for (const row of readProjectedRows<CodexRow>(db, "threads", ["id", "rollout_path"])) {
        const id = stringValue(row.id)?.toLowerCase();
        const rolloutPath = stringValue(row.rollout_path);
        if (id && rolloutPath && wanted.has(id)) {
          paths.set(id, rolloutPath);
        }
      }
      return true;
    });
    if (detailed.immutableFallback || !detailed.value) {
      return { ok: false, paths: new Map() };
    }
    return { ok: true, paths };
  } catch {
    return { ok: false, paths: new Map() };
  }
}

async function verifyCodexSessionAbsent(
  safeId: string,
  codexHome: string | undefined,
  preDeleteRolloutsOk: boolean,
  preDeleteRolloutPath?: string,
): Promise<boolean> {
  if (!codexHome || !preDeleteRolloutsOk) {
    return false;
  }
  try {
    const homeStat = await fs.promises.lstat(codexHome);
    if (homeStat.isSymbolicLink() || !homeStat.isDirectory()) {
      return false;
    }
    const homeReal = await fs.promises.realpath(codexHome);
    const stateFile = await highestStateFile(codexHome);
    const stateStat = await fs.promises.lstat(stateFile);
    if (stateStat.isSymbolicLink() || !stateStat.isFile()) {
      return false;
    }
    const stateCheck = await withSqliteReadOnlyDetailed(stateFile, (db) => {
      if (!hasTableWithColumns(db, "threads", ["id"])) {
        return { valid: false, found: true };
      }
      const rows = readRows<CodexRow>(
        db,
        `SELECT 1 AS "found" FROM "threads" WHERE lower("id") = lower(?) LIMIT 1`,
        [safeId],
      );
      return { valid: true, found: rows.length > 0 };
    });
    if (stateCheck.immutableFallback || !stateCheck.value.valid || stateCheck.value.found) {
      return false;
    }

    if (preDeleteRolloutPath) {
      const rolloutStat = await fs.promises.lstat(preDeleteRolloutPath).catch((error) => {
        if ((error as NodeJS.ErrnoException)?.code === "ENOENT") return undefined;
        throw error;
      });
      if (rolloutStat) {
        return false;
      }
    }

    const catalogDb = path.join(codexHome, "sqlite", "codex.db");
    const catalogStat = await fs.promises.lstat(catalogDb).catch((error) => {
      if ((error as NodeJS.ErrnoException)?.code === "ENOENT") return undefined;
      throw error;
    });
    if (catalogStat) {
      if (catalogStat.isSymbolicLink() || !catalogStat.isFile()) {
        return false;
      }
      const catalogCheck = await withSqliteReadOnlyDetailed(catalogDb, (db) => {
        if (!hasTableWithColumns(db, "local_thread_catalog", ["thread_id"])) {
          return false;
        }
        const rows = readRows<CodexRow>(
          db,
          `SELECT 1 AS "found" FROM "local_thread_catalog" WHERE lower("thread_id") = lower(?) LIMIT 1`,
          [safeId],
        );
        return rows.length > 0;
      });
      if (catalogCheck.immutableFallback || catalogCheck.value) {
        return false;
      }
    }

    const targetLower = safeId.toLowerCase();
    for (const directory of ["sessions", "archived_sessions"]) {
      const root = path.join(codexHome, directory);
      const rootStat = await fs.promises.lstat(root).catch((error) => {
        if ((error as NodeJS.ErrnoException)?.code === "ENOENT") return undefined;
        throw error;
      });
      if (!rootStat) continue;
      if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) return false;
      const rootReal = await fs.promises.realpath(root);
      if (rootReal !== path.join(homeReal, directory)) return false;
      if (await strictHasMatchingJsonl(root, targetLower)) {
        return false;
      }
    }
    return true;
  } catch {
    return false;
  }
}

function orderCodexIdsChildrenFirst(
  entries: Array<{ id: string; safeId: string }>,
  runtime: AdapterRuntime,
): Array<{ id: string; safeId: string }> {
  const sessionList = runtime.sessions instanceof Map
    ? [...runtime.sessions.values()]
    : runtime.sessions ?? [];
  const sessionByLowerId = new Map<string, CliSession>();
  for (const session of sessionList) {
    if (session.provider === "codex") {
      sessionByLowerId.set(session.id.toLowerCase(), session);
    }
  }
  const depthMemo = new Map<string, number>();
  const depth = (lowerId: string, visiting = new Set<string>()): number => {
    if (depthMemo.has(lowerId)) {
      return depthMemo.get(lowerId) ?? 0;
    }
    if (visiting.has(lowerId)) {
      return 0;
    }
    visiting.add(lowerId);
    const parent = sessionByLowerId.get(lowerId)?.parentCliSessionId?.toLowerCase();
    const value = parent && sessionByLowerId.has(parent)
      ? depth(parent, visiting) + 1
      : 0;
    depthMemo.set(lowerId, value);
    return value;
  };
  return [...entries].sort(
    (left, right) => depth(right.safeId.toLowerCase()) - depth(left.safeId.toLowerCase()),
  );
}

async function deleteCodexSessions(ids: string[], runtime: AdapterRuntime = {}): Promise<AdapterOperationResult> {
  const succeededIds: string[] = [];
  const failedIds: Array<{ id: string; error: string }> = [];
  const codexHome = runtime.paths?.codexHome ?? (runtime as AdapterRuntime & { codexHome?: string }).codexHome;
  const binary = resolveBinary("codex", runtime.env);
  const validEntries: Array<{ id: string; safeId: string }> = [];
  const seen = new Set<string>();
  for (const id of ids) {
    try {
      const safeId = assertCodexSessionId(id);
      const normalized = safeId.toLowerCase();
      if (seen.has(normalized)) {
        continue;
      }
      seen.add(normalized);
      validEntries.push({ id, safeId });
    } catch (error) {
      failedIds.push({ id, error: safeError(error, "Codex 删除失败") });
    }
  }
  const ordered = orderCodexIdsChildrenFirst(validEntries, runtime);
  const preDeleteRollouts = await readPreDeleteRolloutPaths(
    codexHome,
    ordered.map((entry) => entry.safeId),
  );
  for (const { id, safeId } of ordered) {
    try {
      const session = runtimeSession(runtime, id);
      const diskOnly = session?.category === "orphan_files" || session?.metadata?.diskOnly === true;
      if (diskOnly) {
        if (!codexHome) throw new Error("缺少 Codex 主目录，已拒绝删除磁盘孤儿");
        if (!(await safeDiskDelete(safeId, codexHome))) throw new Error("未找到对应的 Codex 磁盘会话文件");
      } else {
        try {
          await invokeCommand(runtimeCommandRunner(runtime), binary, ["delete", "--force", safeId], { timeout: runtime.timeoutMs ?? runtime.timeout, maxBuffer: runtime.maxBuffer, env: runtime.env });
        } catch (error) {
          if (
            !shouldVerifyAbsentAfterCliError(error) ||
            !(await verifyCodexSessionAbsent(
              safeId,
              codexHome,
              preDeleteRollouts.ok,
              preDeleteRollouts.paths.get(safeId.toLowerCase()),
            ))
          ) {
            throw error;
          }
        }
      }
      succeededIds.push(id);
    } catch (error) {
      failedIds.push({ id, error: safeError(error, "Codex 删除失败") });
    }
  }
  return { succeededIds, failedIds };
}
export { normalizeTimestampToIso } from "./types";
async function archiveCodexSession(id: string, runtime: AdapterRuntime = {}): Promise<AdapterOperationResult> {
  const safeId = assertCodexSessionId(id);
  await invokeCommand(runtimeCommandRunner(runtime), resolveBinary("codex", runtime.env), ["archive", safeId], { timeout: runtime.timeoutMs ?? runtime.timeout, maxBuffer: runtime.maxBuffer, env: runtime.env });
  return { succeededIds: [safeId] };
}
async function unarchiveCodexSession(id: string, runtime: AdapterRuntime = {}): Promise<AdapterOperationResult> {
  const safeId = assertCodexSessionId(id);
  await invokeCommand(runtimeCommandRunner(runtime), resolveBinary("codex", runtime.env), ["unarchive", safeId], { timeout: runtime.timeoutMs ?? runtime.timeout, maxBuffer: runtime.maxBuffer, env: runtime.env });
  return { succeededIds: [safeId] };
}
export const codexAdapter: CliSessionAdapter = {
  id: "codex", label: "Codex", deleteSessions: deleteCodexSessions, archiveSession: archiveCodexSession, unarchiveSession: unarchiveCodexSession,
  async scan(ctx) {
    const dbFile = await highestStateFile(ctx.paths.codexHome);
    let rows: CodexRow[] = [];
    let edges: CodexRow[] = [];
    const catalogDb = path.join(ctx.paths.codexHome, "sqlite", "codex.db");
    const catalogPromise = (async () => {
      const catalog = new Map<string, CodexRow>();
      const activeTurns = new Set<string>();
      const catalogStat = await fs.promises.stat(catalogDb).catch(() => undefined);
      if (catalogStat) {
        try {
          const detailed = await withSqliteReadOnlyDetailed(catalogDb, (db) => ({
            catalog: readProjectedRows<CodexRow>(db, "local_thread_catalog", ["thread_id", "display_title", "cwd", "source_kind", "thread_source", "originator", "source_created_at", "source_updated_at"]),
            turns: readProjectedRows<CodexRow>(db, "active_chat_turns", ["thread_id", "observed_at_ms"]),
          }));
          for (const row of detailed.value.catalog) {
            const id = stringValue(row.thread_id); if (id) catalog.set(id, row);
          }
          for (const row of detailed.value.turns) {
            const id = stringValue(row.thread_id); if (!id) continue;
            const raw = numberValue(row.observed_at_ms);
            const observed = raw === undefined ? Date.now() : raw < 1e12 ? raw * 1000 : raw;
            if (Math.abs(Date.now() - observed) <= 2 * 60 * 60 * 1000) activeTurns.add(id);
          }
          if (detailed.immutableFallback) ctx.warnings.push("Codex 辅助数据库使用 WAL 回退只读快照，保留运行态保护记录");
        } catch (error) { ctx.warnings.push(`Codex 辅助数据库读取失败: ${String(error)}`); }
      }
      return { catalog, activeTurns, catalogStat };
    })();
    const dbExists = await fs.promises.stat(dbFile).catch(() => undefined);
    let indexReadable = false;
    if (dbExists) {
      try {
        const detailed = await withSqliteReadOnlyDetailed(dbFile, (db) => {
          const valid = hasTableWithColumns(db, "threads", ["id"]);
          return {
            valid,
            rows: valid ? readProjectedRows<CodexRow>(db, "threads", ["id", "rollout_path", "created_at", "updated_at", "archived_at", "archived", "source", "title", "cwd", "model", "step_count", "tokens_used", "originator", "git_branch", "attached_thread_parent_id", "thread_source", "name"]) : [],
          edges: readProjectedRows<CodexRow>(db, "thread_spawn_edges", ["parent_thread_id", "child_thread_id"]),
          };
        });
        rows = detailed.value.rows;
        edges = detailed.value.edges;
        if (!detailed.value.valid) {
          ctx.warnings.push("Codex 主索引库缺少 threads.id，已停止磁盘孤儿判断");
        } else if (detailed.immutableFallback) {
          ctx.warnings.push("Codex 主索引库使用 WAL 回退只读快照，保留已读记录并停止磁盘孤儿判断");
        } else {
          indexReadable = true;
        }
      } catch (error) { ctx.warnings.push(`Codex 数据库读取失败: ${String(error)}`); }
    }
    const { catalog, activeTurns, catalogStat } = await catalogPromise;
    const stateIds = new Set(rows.map((row) => stringValue(row.id)?.toLowerCase()).filter((id): id is string => Boolean(id)));
    const diskFiles = indexReadable ? await discoverDiskJsonl(ctx.paths.codexHome, stateIds) : [];
    const diskById = new Map<string, DiskJsonl>();
    const diskByPath = new Map<string, number>();
    for (const file of diskFiles) {
      const key = file.id.toLowerCase();
      if (!diskById.has(key)) diskById.set(key, file);
      diskByPath.set(path.resolve(file.file), file.bytes);
    }
    ctx.providerStats?.set("codex", { databaseBytes: await sqliteFileBytes(dbFile) });
    const parentByChild = new Map<string, string>();
    const sourceById = new Map<string, Record<string, unknown> | undefined>();
    for (const edge of edges) {
      const child = stringValue(edge.child_thread_id); const parent = stringValue(edge.parent_thread_id);
      if (child && parent) parentByChild.set(child, parent);
    }
    for (const row of rows) {
      const child = stringValue(row.id);
      const source = child ? (sourceById.has(child) ? sourceById.get(child) : (sourceById.set(child, parseSource(row.source)), sourceById.get(child))) : undefined;
      const parent = stringValue(row.attached_thread_parent_id) ?? findNestedString(source, "parent_thread_id");
      if (child && parent && !parentByChild.has(child)) parentByChild.set(child, parent);
    }
    const childIds = new Set(parentByChild.keys());
    const sessions = await mapWithConcurrency(rows, 16, async (row): Promise<CliSession | undefined> => {
      const id = stringValue(row.id); if (!id) return undefined;
      const source = sourceById.get(id); const catalogRow = catalog.get(id) ?? catalog.get(id.toLowerCase()); const disk = diskById.get(id.toLowerCase());
      const rolloutPath = stringValue(row.rollout_path);
      const diskBytes = rolloutPath ? diskByPath.get(path.resolve(rolloutPath)) : undefined;
      const sessionRecord = diskBytes === undefined ? await sessionRecordSize(rolloutPath) : { bytes: diskBytes, missing: false };
      const archivedAt = normalizeTimestampToIso(row.archived_at);
      const archived = booleanValue(row.archived) || Boolean(archivedAt) || Boolean(disk?.archived);
      const missing = sessionRecord.missing && !disk;
      const category: CliSession["category"] = missing
        ? "ghost_record"
        : childIds.has(id) || sourceIndicates(row.source, "thread_spawn")
          ? "native_subagent"
          : sourceIndicates(row.source, "guardian") || source?.type === "guardian"
            ? "auto_review"
            : "standalone_cli";
      const originator = row.originator ?? catalogRow?.originator ?? source?.originator;
      const sourceKind = row.source ?? catalogRow?.source_kind ?? source?.source;
      const threadSource = row.thread_source ?? catalogRow?.thread_source;
      const metadata: Record<string, unknown> = {};
      if (missing) metadata.rolloutMissing = true;
      if (activeTurns.has(id)) metadata.activeTurn = true;
      return {
        id, provider: "codex", title: stringValue(row.title) ?? stringValue(row.name) ?? stringValue(catalogRow?.display_title), category,
        subCategory: sourceIndicates(row.source, "guardian") || source?.type === "guardian" ? "guardian" : undefined,
        parentCliSessionId: parentByChild.get(id), cwd: stringValue(row.cwd) ?? stringValue(catalogRow?.cwd), model: stringValue(row.model),
        stepCount: numberValue(row.step_count), tokensUsed: numberValue(row.tokens_used), archived, bytes: sessionRecord.missing ? (disk?.bytes ?? 0) : sessionRecord.bytes, rolloutMissing: missing,
        createdAt: normalizeTimestampToIso(row.created_at) ?? normalizeTimestampToIso(catalogRow?.source_created_at), updatedAt: normalizeTimestampToIso(row.updated_at) ?? normalizeTimestampToIso(catalogRow?.source_updated_at), archivedAt,
        sourceClient: sourceClientFor(originator, sourceKind, threadSource), installed: Boolean(dbExists), protected: false, protectionReasons: [], ...(Object.keys(metadata).length > 0 ? { metadata } : {}),
      } as CliSession;
    }).then((values) => values.filter((session): session is CliSession => Boolean(session)));
    for (const [id, catalogRow] of catalog) {
      if (stateIds.has(id.toLowerCase())) continue;
      const disk = diskById.get(id.toLowerCase());
      sessions.push({ id, provider: "codex", category: disk ? "orphan_files" : "ghost_record", title: stringValue(catalogRow.display_title), cwd: stringValue(catalogRow.cwd), bytes: disk?.bytes ?? 0, archived: Boolean(disk?.archived), sourceClient: sourceClientFor(catalogRow.originator, catalogRow.source_kind, catalogRow.thread_source), createdAt: normalizeTimestampToIso(catalogRow.source_created_at), updatedAt: normalizeTimestampToIso(catalogRow.source_updated_at), installed: Boolean(catalogStat), protected: false, protectionReasons: [], metadata: { ...(disk ? { diskOnly: true } : { rolloutMissing: true, catalogOnly: true }), ...(activeTurns.has(id) ? { activeTurn: true } : {}) } });
    }
    for (const disk of diskFiles) {
      if (stateIds.has(disk.id.toLowerCase()) || catalog.has(disk.id) || catalog.has(disk.id.toLowerCase())) continue;
      const header = disk.header;
      sessions.push({ id: disk.id, provider: "codex", category: "orphan_files", title: stringValue(header.title), cwd: stringValue(header.cwd), bytes: disk.bytes, archived: disk.archived, createdAt: normalizeTimestampToIso(header.timestamp), updatedAt: normalizeTimestampToIso(header.timestamp), sourceClient: sourceClientFor(header.originator, header.source, header.thread_source), installed: Boolean(dbExists), protected: false, protectionReasons: [], metadata: { diskOnly: true, ...(activeTurns.has(disk.id) ? { activeTurn: true } : {}) } });
    }
    return sessions;
  },
};
