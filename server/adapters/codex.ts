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

async function rolloutSize(
  rolloutPath: string | undefined,
): Promise<{ bytes: number; missing: boolean }> {
  if (!rolloutPath) {
    return { bytes: 0, missing: true };
  }
  try {
    const stat = await fs.promises.stat(rolloutPath);
    return { bytes: stat.size, missing: false };
  } catch {
    return { bytes: 0, missing: true };
  }
}

export { normalizeTimestampToIso } from "./types";

export const codexAdapter: CliSessionAdapter = {
  id: "codex",
  label: "Codex",
  async scan(ctx) {
    const dbFile = path.join(ctx.paths.codexHome, "state_5.sqlite");
    const rows: CodexRow[] = [];
    const edges: CodexRow[] = [];
    const dbExists = await fs.promises.stat(dbFile).catch(() => undefined);
    if (dbExists) {
      try {
        await withSqliteReadOnly(dbFile, (db) => {
          rows.push(
            ...readRowsIfTable<CodexRow>(db, "threads", "SELECT * FROM threads"),
          );
          edges.push(
            ...readRowsIfTable<CodexRow>(
              db,
              "thread_spawn_edges",
              "SELECT * FROM thread_spawn_edges",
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
    const result: CliSession[] = [];
    for (const row of rows) {
      const id = stringValue(row.id);
      if (!id) {
        continue;
      }

      const source = parseSource(row.source);
      const sourceText = typeof row.source === "string" ? row.source : "";
      const paseo = findPaseoAgent(ctx.paseo.agents, "codex", id);
      const rolloutPath = stringValue(row.rollout_path);
      const rollout = await rolloutSize(rolloutPath);
      const archivedAt = normalizeTimestampToIso(row.archived_at);
      const archived =
        booleanValue(row.archived) || Boolean(archivedAt);
      let category: CliSession["category"];
      if (paseo) {
        category = paseo.archivedAt ? "paseo_archived" : "paseo_active";
      } else if (childIds.has(id) || sourceIndicates(row.source, "thread_spawn")) {
        category = "native_subagent";
      } else if (sourceIndicates(row.source, "guardian") || source?.type === "guardian") {
        category = rollout.missing ? "ghost_record" : "auto_review";
      } else {
        category = rollout.missing ? "ghost_record" : "standalone_cli";
      }

      result.push({
        id,
        provider: "codex",
        title: stringValue(row.title),
        category,
        subCategory:
          sourceIndicates(row.source, "guardian") || source?.type === "guardian"
            ? "guardian"
            : undefined,
        parentCliSessionId: parentByChild.get(id),
        paseoAgentId: paseo?.id,
        paseoRootAgentId: rootAgentIdFor(ctx.paseo, paseo?.id),
        cwd: stringValue(row.cwd),
        model: stringValue(row.model),
        stepCount: numberValue(row.step_count),
        tokensUsed: numberValue(row.tokens_used),
        archived,
        bytes: rollout.bytes,
        rolloutMissing: rollout.missing,
        createdAt: normalizeTimestampToIso(row.created_at),
        updatedAt: normalizeTimestampToIso(row.updated_at),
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
