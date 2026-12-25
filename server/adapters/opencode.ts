import fs from "node:fs";
import path from "node:path";
import type { SQLOutputValue } from "node:sqlite";
import type { CliSession } from "../../shared/session-contracts";
import {
  findPaseoAgent,
  normalizeTimestampToIso,
  rootAgentIdFor,
  sanitizeMetadata,
  type CliSessionAdapter,
} from "./types";
import { readRowsIfTable, sqliteFileBytes, withSqliteReadOnly } from "../sqlite-ro";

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

export const opencodeAdapter: CliSessionAdapter = {
  id: "opencode",
  label: "OpenCode",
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
            ...readRowsIfTable<OpenCodeRow>(
              db,
              "session_v2",
              "SELECT * FROM session_v2",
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

    const result: CliSession[] = [];
    for (const row of rows) {
      const id = stringValue(row.id);
      if (!id) {
        continue;
      }
      const parentCliSessionId = stringValue(row.parent_id);
      const paseo = findPaseoAgent(ctx.paseo.agents, "opencode", id);
      const archivedAt = normalizeTimestampToIso(row.time_archived);
      let category: CliSession["category"];
      if (paseo) {
        category = paseo.archivedAt ? "paseo_archived" : "paseo_active";
      } else if (parentCliSessionId) {
        category = "native_subagent";
      } else {
        category = "standalone_cli";
      }

      result.push({
        id,
        provider: "opencode",
        title: stringValue(row.title),
        category,
        parentCliSessionId,
        paseoAgentId: paseo?.id,
        paseoRootAgentId: rootAgentIdFor(ctx.paseo, paseo?.id),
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
        metadata: sanitizeMetadata(row),
      });
    }
    return result;
  },
};
