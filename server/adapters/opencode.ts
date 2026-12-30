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
import { hasColumn, hasTable, readProjectedRows, readRows, readRowsIfTable, sqliteFileBytes, withSqliteReadOnlyDetailed } from "../sqlite-ro";
import {
  assertSafeSessionId,
  invokeCommand,
  resolveBinary,
} from "../cli-runner";
import { mapWithConcurrency } from "../concurrency";

interface OpenCodeRow extends Record<string, SQLOutputValue> {}

const OPENCODE_DELETE_CONCURRENCY = 2;

function stringValue(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function numberValue(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isFinite(value)) {
    return value;
  }
  if (typeof value === "bigint") {
    const converted = Number(value);
    return Number.isFinite(converted) ? converted : undefined;
  }
  return undefined;
}

function rowCount(row: OpenCodeRow | undefined): number {
  return Math.max(0, Math.floor(numberValue(row?.count) ?? 0));
}

function tokensUsed(row: OpenCodeRow): number | undefined {
  const direct = numberValue(row.tokens_used);
  if (direct !== undefined) {
    return direct;
  }
  const parts = [
    numberValue(row.tokens_input),
    numberValue(row.tokens_output),
    numberValue(row.tokens_reasoning),
  ].filter((value): value is number => value !== undefined);
  return parts.length > 0 ? parts.reduce((sum, value) => sum + value, 0) : undefined;
}

export { normalizeTimestampToIso } from "./types";

async function deleteOpenCodeSessions(
  ids: string[],
  runtime: AdapterRuntime = {},
): Promise<AdapterOperationResult> {
  const succeededIds: string[] = [];
  const failedIds: Array<{ id: string; error: string }> = [];
  const safeIds: string[] = [];
  for (const id of ids) {
    try {
      safeIds.push(assertSafeSessionId(id, "OpenCode"));
    } catch (error) {
      failedIds.push({ id, error: String(error) });
    }
  }
  const sessionList = runtime.sessions instanceof Map
    ? [...runtime.sessions.values()]
    : runtime.sessions ?? [];
  const sessionByKey = new Map(
    sessionList.map((session) => [
      `${session.provider}:${session.id}`,
      session,
    ]),
  );
  const depthMemo = new Map<string, number>();
  const binary = resolveBinary("opencode", runtime.env);
  const depth = (id: string, visiting = new Set<string>()): number => {
    if (depthMemo.has(id)) {
      return depthMemo.get(id) ?? 0;
    }
    if (visiting.has(id)) {
      return 0;
    }
    visiting.add(id);
    const session = sessionByKey.get(`opencode:${id}`);
    const parent = session?.parentCliSessionId;
    const value = parent && sessionByKey.has(`opencode:${parent}`)
      ? depth(parent, visiting) + 1
      : 0;
    depthMemo.set(id, value);
    return value;
  };
  const ordered = safeIds
    .map((id) => ({ id, depth: depth(id) }))
    .sort((left, right) => right.depth - left.depth);
  let offset = 0;
  while (offset < ordered.length) {
    const currentDepth = ordered[offset]?.depth;
    const batch: Array<{ id: string; depth: number }> = [];
    while (ordered[offset]?.depth === currentDepth) {
      batch.push(ordered[offset]);
      offset += 1;
    }
    const results = await mapWithConcurrency(batch, OPENCODE_DELETE_CONCURRENCY, async ({ id }) => {
      try {
        await invokeCommand(
          runtimeCommandRunner(runtime),
          binary,
          ["session", "delete", id],
          { timeout: runtime.timeoutMs ?? runtime.timeout, maxBuffer: runtime.maxBuffer, env: runtime.env },
        );
        return { id, error: undefined };
      } catch (error) {
        return { id, error: String(error) };
      }
    });
    for (const result of results) {
      if (result.error) failedIds.push({ id: result.id, error: result.error });
      else succeededIds.push(result.id);
    }
  }
  return { succeededIds, failedIds };
}

export const opencodeAdapter: CliSessionAdapter = {
  id: "opencode",
  label: "OpenCode",
  deleteSessions: deleteOpenCodeSessions,
  capabilities: { delete: true },
  async scan(ctx) {
    const dbFile = path.join(ctx.paths.opencodeHome, "opencode.db");
    const dbExists = await fs.promises.stat(dbFile).catch(() => undefined);
    const rows: OpenCodeRow[] = [];
    const byteBySession = new Map<string, number>();
    let projectCount: number | undefined;
    let worktreeCount: number | undefined;
    let storageReadable = true;

    if (dbExists) {
      try {
        const detailed = await withSqliteReadOnlyDetailed(dbFile, (db) => {
          const localRows: OpenCodeRow[] = [];
          const localBytes = new Map<string, number>();
          const v2Rows = readProjectedRows<OpenCodeRow>(
              db,
              "session_v2",
              [
                "id",
                "parent_id",
                "directory",
                "cwd",
                "project_id",
                "workspace_id",
                "title",
                "model",
                "time_created",
                "time_updated",
                "time_archived",
                "step_count",
                "tokens_used",
                "tokens_input",
                "tokens_output",
                "tokens_reasoning",
                "time_busy",
                "time_idle",
              ],
            );
          localRows.push(...v2Rows);
          const byId = new Map(v2Rows.map((row) => [stringValue(row.id), row]));
          for (const row of readProjectedRows<OpenCodeRow>(db, "session", [
            "id", "parent_id", "directory", "cwd", "project_id", "workspace_id", "title", "model",
            "time_created", "time_updated", "time_archived", "step_count",
            "tokens_used", "tokens_input", "tokens_output", "tokens_reasoning",
            "time_busy", "time_idle",
          ])) {
            const id = stringValue(row.id);
            if (id && !byId.has(id)) {
              localRows.push(row);
              byId.set(id, row);
            }
          }
          const aggregateSpecs: Array<{ table: string; data?: boolean }> = [
            { table: "session_message", data: true },
            { table: "session_part", data: true },
            { table: "session_asset" },
            { table: "blob_v2" },
          ];
          for (const spec of aggregateSpecs) {
            try {
              if (!hasTable(db, spec.table) || !hasColumn(db, spec.table, "session_id")) continue;
              const column = spec.data && hasColumn(db, spec.table, "data")
                ? "SUM(LENGTH(CAST(data AS BLOB)))"
                : hasColumn(db, spec.table, "bytes") ? "SUM(bytes)" : undefined;
              if (!column) continue;
              for (const aggregate of readRows<OpenCodeRow>(db, `SELECT session_id, ${column} AS total_bytes FROM ${spec.table} GROUP BY session_id`)) {
                const id = stringValue(aggregate.session_id);
                const bytes = numberValue(aggregate.total_bytes) ?? 0;
                if (id) localBytes.set(id, (localBytes.get(id) ?? 0) + Math.max(0, bytes));
              }
            } catch { /* one corrupt aggregate table does not hide the rest */ }
          }
          let localProjectCount: number | undefined;
          let localWorktreeCount: number | undefined;
          try { localProjectCount = rowCount(
            readRowsIfTable<OpenCodeRow>(
              db,
              "project",
              "SELECT COUNT(*) AS count FROM project",
            )[0],
          ); } catch { /* optional table */ }
          try { localWorktreeCount = rowCount(
            readRowsIfTable<OpenCodeRow>(
              db,
              "worktree",
              "SELECT COUNT(*) AS count FROM worktree",
            )[0],
          ); } catch { /* optional table */ }
          return { rows: localRows, byteBySession: localBytes, projectCount: localProjectCount, worktreeCount: localWorktreeCount };
        });
        rows.push(...detailed.value.rows);
        for (const [id, bytes] of detailed.value.byteBySession) byteBySession.set(id, bytes);
        projectCount = detailed.value.projectCount;
        worktreeCount = detailed.value.worktreeCount;
        if (detailed.immutableFallback) {
          storageReadable = false;
          ctx.warnings.push("OpenCode 主索引库使用 WAL 回退只读快照，保留已读记录并停止旧 JSON 回退合并");
        }
      } catch (error) {
        ctx.warnings.push(`OpenCode 数据库读取失败: ${String(error)}`);
      }
    }

    const storageDir = path.join(ctx.paths.opencodeHome, "storage", "session");
    const knownIds = new Set(rows.map((row) => stringValue(row.id)).filter((id): id is string => Boolean(id)));
    const storageFiles: string[] = [];
    const storageRoots = [storageDir];
    for (const root of storageReadable ? storageRoots : []) {
      const entries = await fs.promises.readdir(root, { withFileTypes: true }).catch(() => [] as fs.Dirent[]);
      for (const entry of entries) {
        if (entry.isSymbolicLink()) continue;
        const target = path.join(root, entry.name);
        if (entry.isFile() && entry.name.endsWith(".json")) storageFiles.push(target);
        else if (entry.isDirectory()) {
          const nested = await fs.promises.readdir(target, { withFileTypes: true }).catch(() => [] as fs.Dirent[]);
          for (const child of nested) {
            if (child.isFile() && !child.isSymbolicLink() && child.name.endsWith(".json")) storageFiles.push(path.join(target, child.name));
          }
        }
      }
    }
    const storageRows = await mapWithConcurrency(storageFiles, 16, async (file) => {
      const id = path.basename(file, ".json");
      if (knownIds.has(id)) return undefined;
      const stat = await fs.promises.stat(file).catch(() => undefined);
      if (!stat || stat.size > 256 * 1024) return undefined;
      let payload: Record<string, unknown> = {};
      try { payload = JSON.parse(await fs.promises.readFile(file, { encoding: "utf8" })) as Record<string, unknown>; } catch { /* retain id and bytes */ }
      return { id, row: { id, title: payload.title as SQLOutputValue, directory: payload.directory as SQLOutputValue, time_created: payload.time_created as SQLOutputValue, time_updated: payload.time_updated as SQLOutputValue }, size: stat.size };
    });
    for (const item of storageRows) {
      if (!item || knownIds.has(item.id)) continue;
      rows.push(item.row);
      knownIds.add(item.id);
      byteBySession.set(item.id, item.size);
    }

    ctx.providerStats?.set("opencode", {
      databaseBytes: await sqliteFileBytes(dbFile),
      projectCount,
      worktreeCount,
    });

    return rows.flatMap((row): CliSession[] => {
      const id = stringValue(row.id);
      if (!id) {
        return [];
      }
      const parentCliSessionId = stringValue(row.parent_id);
      const archivedAt = normalizeTimestampToIso(row.time_archived);
      let category: CliSession["category"];
      if (parentCliSessionId) {
        category = "native_subagent";
      } else {
        category = "standalone_cli";
      }

      return [{
        id,
        provider: "opencode",
        title: stringValue(row.title),
        category,
        parentCliSessionId,
        cwd: stringValue(row.directory ?? row.cwd),
        model: stringValue(row.model),
        stepCount: numberValue(row.step_count),
        tokensUsed: tokensUsed(row),
        archived: Boolean(archivedAt),
        bytes: byteBySession.get(id) ?? 0,
        createdAt: normalizeTimestampToIso(row.time_created),
        updatedAt: normalizeTimestampToIso(row.time_updated),
        archivedAt,
        installed: Boolean(dbExists),
        protected: false,
        protectionReasons: [],
        sourceClient: "OpenCode",
        metadata: {
          ...(stringValue(row.project_id) ? { projectId: stringValue(row.project_id) } : {}),
          ...(stringValue(row.workspace_id) ? { workspaceId: stringValue(row.workspace_id) } : {}),
          ...(numberValue(row.time_busy) !== undefined &&
          (numberValue(row.time_busy) ?? 0) > 0 &&
          (!(numberValue(row.time_idle) ?? 0) || (numberValue(row.time_busy) ?? 0) > (numberValue(row.time_idle) ?? 0))
            ? { busy: true } : {}),
        },
      } satisfies CliSession];
    });
  },
};
