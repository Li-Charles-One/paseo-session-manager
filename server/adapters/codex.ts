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
import { readProjectedRows, sqliteFileBytes, withSqliteReadOnly } from "../sqlite-ro";
import {
  assertCodexSessionId,
  invokeCommand,
  resolveBinary,
} from "../cli-runner";

interface CodexRow extends Record<string, SQLOutputValue> {}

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

function booleanValue(value: unknown): boolean {
  return value === true || value === 1 || value === "1";
}

function parseSource(value: unknown): Record<string, unknown> | undefined {
  if (typeof value !== "string") {
    return undefined;
  }
  try {
    const parsed = JSON.parse(value) as unknown;
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? parsed as Record<string, unknown>
      : undefined;
  } catch {
    return undefined;
  }
}

function findNestedString(
  value: unknown,
  field: string,
): string | undefined {
  if (value && typeof value === "object" && !Array.isArray(value)) {
    const record = value as Record<string, unknown>;
    const direct = stringValue(record[field]);
    if (direct) {
      return direct;
    }
    for (const nested of Object.values(record)) {
      const found = findNestedString(nested, field);
      if (found) {
        return found;
      }
    }
  } else if (Array.isArray(value)) {
    for (const nested of value) {
      const found = findNestedString(nested, field);
      if (found) {
        return found;
      }
    }
  }
  return undefined;
}

function sourceIndicates(value: unknown, term: string): boolean {
  if (typeof value === "string") {
    return value.toLowerCase().includes(term);
  }
  return false;
}

async function sessionRecordSize(
  sessionRecordPath: string | undefined,
): Promise<{ bytes: number; missing: boolean }> {
  if (!sessionRecordPath) {
    return { bytes: 0, missing: true };
  }
  try {
    const stat = await fs.promises.stat(sessionRecordPath);
    return { bytes: stat.size, missing: false };
  } catch {
    return { bytes: 0, missing: true };
  }
}

export { normalizeTimestampToIso } from "./types";

async function deleteCodexSessions(
  ids: string[],
  runtime: AdapterRuntime = {},
): Promise<AdapterOperationResult> {
  const succeededIds: string[] = [];
  const failedIds: Array<{ id: string; error: string }> = [];
  for (const id of ids) {
    try {
      const safeId = assertCodexSessionId(id);
      await invokeCommand(
        runtimeCommandRunner(runtime),
        resolveBinary("codex", runtime.env),
        ["delete", "--force", safeId],
        { timeout: runtime.timeoutMs ?? runtime.timeout, maxBuffer: runtime.maxBuffer, env: runtime.env },
      );
      succeededIds.push(id);
    } catch (error) {
      const message = String(error);
      if (/not found|不存在|missing|会话记录文件/i.test(message)) {
        failedIds.push({
          id,
          error:
            `Codex 会话记录文件不存在，已安全跳过 ${id}，` +
            "没有直接修改数据库",
        });
      } else {
        failedIds.push({ id, error: message });
      }
    }
  }
  return { succeededIds, failedIds };
}

async function archiveCodexSession(
  id: string,
  runtime: AdapterRuntime = {},
): Promise<AdapterOperationResult> {
  const safeId = assertCodexSessionId(id);
  await invokeCommand(
    runtimeCommandRunner(runtime),
    resolveBinary("codex", runtime.env),
    ["archive", safeId],
    { timeout: runtime.timeoutMs ?? runtime.timeout, maxBuffer: runtime.maxBuffer, env: runtime.env },
  );
  return { succeededIds: [safeId] };
}

async function unarchiveCodexSession(
  id: string,
  runtime: AdapterRuntime = {},
): Promise<AdapterOperationResult> {
  const safeId = assertCodexSessionId(id);
  await invokeCommand(
    runtimeCommandRunner(runtime),
    resolveBinary("codex", runtime.env),
    ["unarchive", safeId],
    { timeout: runtime.timeoutMs ?? runtime.timeout, maxBuffer: runtime.maxBuffer, env: runtime.env },
  );
  return { succeededIds: [safeId] };
}

export const codexAdapter: CliSessionAdapter = {
  id: "codex",
  label: "Codex",
  deleteSessions: deleteCodexSessions,
  archiveSession: archiveCodexSession,
  unarchiveSession: unarchiveCodexSession,
  async scan(ctx) {
    const dbFile = path.join(ctx.paths.codexHome, "state_5.sqlite");
    const rows: CodexRow[] = [];
    const edges: CodexRow[] = [];
    const dbExists = await fs.promises.stat(dbFile).catch(() => undefined);
    if (dbExists) {
      try {
        await withSqliteReadOnly(dbFile, (db) => {
          rows.push(
            ...readProjectedRows<CodexRow>(
              db,
              "threads",
              [
                "id",
                "rollout_path",
                "created_at",
                "updated_at",
                "archived_at",
                "archived",
                "source",
                "title",
                "cwd",
                "model",
                "step_count",
                "tokens_used",
              ],
            ),
          );
          edges.push(
            ...readProjectedRows<CodexRow>(
              db,
              "thread_spawn_edges",
              ["parent_thread_id", "child_thread_id"],
            ),
          );
        });
      } catch (error) {
        ctx.warnings.push(`Codex 数据库读取失败: ${String(error)}`);
      }
    }

    ctx.providerStats?.set("codex", {
      databaseBytes: await sqliteFileBytes(dbFile),
    });

    const parentByChild = new Map<string, string>();
    for (const edge of edges) {
      const child = stringValue(edge.child_thread_id);
      const parent = stringValue(edge.parent_thread_id);
      if (child && parent) {
        parentByChild.set(child, parent);
      }
    }

    if (edges.length === 0) {
      for (const row of rows) {
        const source = parseSource(row.source);
        const child = stringValue(row.id);
        const parent = findNestedString(source, "parent_thread_id");
        if (child && parent) {
          parentByChild.set(child, parent);
        }
      }
    }

    const childIds = new Set(parentByChild.keys());
    return mapWithConcurrency(rows, 16, async (row): Promise<CliSession | undefined> => {
      const id = stringValue(row.id);
      if (!id) {
        return undefined;
      }

      const source = parseSource(row.source);
      const sessionRecordPath = stringValue(row.rollout_path);
      const sessionRecord = await sessionRecordSize(sessionRecordPath);
      const archivedAt = normalizeTimestampToIso(row.archived_at);
      const archived =
        booleanValue(row.archived) || Boolean(archivedAt);
      let category: CliSession["category"];
      if (childIds.has(id) || sourceIndicates(row.source, "thread_spawn")) {
        category = "native_subagent";
      } else if (sourceIndicates(row.source, "guardian") || source?.type === "guardian") {
        category = sessionRecord.missing ? "ghost_record" : "auto_review";
      } else {
        category = sessionRecord.missing ? "ghost_record" : "standalone_cli";
      }

      return {
        id,
        provider: "codex",
        title: stringValue(row.title),
        category,
        subCategory:
          sourceIndicates(row.source, "guardian") || source?.type === "guardian"
            ? "guardian"
            : undefined,
        parentCliSessionId: parentByChild.get(id),
        cwd: stringValue(row.cwd),
        model: stringValue(row.model),
        stepCount: numberValue(row.step_count),
        tokensUsed: numberValue(row.tokens_used),
        archived,
        bytes: sessionRecord.bytes,
        rolloutMissing: sessionRecord.missing,
        createdAt: normalizeTimestampToIso(row.created_at),
        updatedAt: normalizeTimestampToIso(row.updated_at),
        archivedAt,
        installed: Boolean(dbExists),
        protected: false,
        protectionReasons: [],
        ...(sessionRecord.missing ? { metadata: { rolloutMissing: true } } : {}),
      } as CliSession;
    }).then((sessions) => sessions.filter((session): session is CliSession => Boolean(session)));
  },
};
