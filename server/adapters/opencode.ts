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
import { readProjectedRows, readRowsIfTable, sqliteFileBytes, withSqliteReadOnly } from "../sqlite-ro";
import {
  assertSafeSessionId,
  invokeCommand,
  resolveBinary,
} from "../cli-runner";

interface OpenCodeRow extends Record<string, SQLOutputValue> {}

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
  safeIds.sort((left, right) => depth(right) - depth(left));
  for (const id of safeIds) {
    try {
      await invokeCommand(
        runtimeCommandRunner(runtime),
        resolveBinary("opencode", runtime.env),
        ["session", "delete", id],
        { timeout: runtime.timeoutMs ?? runtime.timeout, maxBuffer: runtime.maxBuffer, env: runtime.env },
      );
      succeededIds.push(id);
    } catch (error) {
      failedIds.push({ id, error: String(error) });
    }
  }
  return { succeededIds, failedIds };
}

export const opencodeAdapter: CliSessionAdapter = {
  id: "opencode",
  label: "OpenCode",
  deleteSessions: deleteOpenCodeSessions,
  async scan(ctx) {
    const dbFile = path.join(ctx.paths.opencodeHome, "opencode.db");
    const dbExists = await fs.promises.stat(dbFile).catch(() => undefined);
    const rows: OpenCodeRow[] = [];
    let projectCount: number | undefined;
    let worktreeCount: number | undefined;

    if (dbExists) {
      try {
        await withSqliteReadOnly(dbFile, (db) => {
          rows.push(
            ...readProjectedRows<OpenCodeRow>(
              db,
              "session_v2",
              [
                "id",
                "parent_id",
                "directory",
                "cwd",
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
              ],
            ),
          );
          projectCount = rowCount(
            readRowsIfTable<OpenCodeRow>(
              db,
              "project",
              "SELECT COUNT(*) AS count FROM project",
            )[0],
          );
          worktreeCount = rowCount(
            readRowsIfTable<OpenCodeRow>(
              db,
              "worktree",
              "SELECT COUNT(*) AS count FROM worktree",
            )[0],
          );
        });
      } catch (error) {
        ctx.warnings.push(`OpenCode 数据库读取失败: ${String(error)}`);
      }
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
        bytes: 0,
        createdAt: normalizeTimestampToIso(row.time_created),
        updatedAt: normalizeTimestampToIso(row.time_updated),
        archivedAt,
        installed: Boolean(dbExists),
        protected: false,
        protectionReasons: [],
      } satisfies CliSession];
    });
  },
};
