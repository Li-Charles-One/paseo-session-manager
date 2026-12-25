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

interface AntigravityRow extends Record<string, SQLOutputValue> {}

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
    return (await fs.promises.stat(file)).size;
  } catch {
    return 0;
  }
}

async function dirBytes(dir: string): Promise<number> {
  let entries: fs.Dirent[];
  try {
    entries = await fs.promises.readdir(dir, { withFileTypes: true });
  } catch {
    return 0;
  }

  let total = 0;
  for (const entry of entries) {
    if (entry.isSymbolicLink()) {
      continue;
    }
    const child = path.join(dir, entry.name);
    total += entry.isDirectory()
      ? await dirBytes(child)
      : await fileBytes(child);
  }
  return total;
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

function parseWorkspaceUris(value: unknown): unknown {
  if (typeof value !== "string") {
    return value;
  }
  try {
    return JSON.parse(value) as unknown;
  } catch {
    return value;
  }
}

export { normalizeTimestampToIso } from "./types";
export { dirBytes, hasTitleMarker };

export const antigravityAdapter: CliSessionAdapter = {
  id: "antigravity",
  label: "Antigravity",
  async scan(ctx) {
    const home = ctx.paths.antigravityHome;
    const dbFile = path.join(home, "conversation_summaries.db");
    const result: CliSession[] = [];
    const rows: AntigravityRow[] = [];
    const dbExists = await fs.promises.stat(dbFile).catch(() => undefined);

    if (dbExists) {
      try {
        await withSqliteReadOnly(dbFile, (db) => {
          rows.push(
            ...readRowsIfTable<AntigravityRow>(
              db,
              "conversation_summaries",
              `
                SELECT conversation_id,
                       title,
                       preview,
                       step_count,
                       last_modified_time,
                       workspace_uris,
                       status,
                       parent_conversation_id,
                       spawner_conversation_id,
                       non_top_level,
                       not_fully_idle,
                       killed
                FROM conversation_summaries
              `,
            ),
          );
        });
      } catch (error) {
        ctx.warnings.push(`Antigravity 数据库读取失败: ${String(error)}`);
      }
    }

    ctx.providerStats?.set("antigravity", {
      databaseBytes: await sqliteFileBytes(dbFile),
    });

    for (const row of rows) {
      const id = stringValue(row.conversation_id);
      if (!id) {
        continue;
      }
      const parentCliSessionId =
        stringValue(row.parent_conversation_id) ??
        stringValue(row.spawner_conversation_id);
      const paseo = findPaseoAgent(ctx.paseo.agents, "antigravity", id);
      const native =
        numberValue(row.non_top_level) === 1 || Boolean(parentCliSessionId);
      const transcript = path.join(
        home,
        "brain",
        id,
        ".system_generated",
        "logs",
        "transcript.jsonl",
      );
      const stepCount = numberValue(row.step_count);
      const titleHelper =
        stepCount === 2 && (await hasTitleMarker(transcript));
      let category: CliSession["category"];
      if (paseo) {
        category = paseo.archivedAt ? "paseo_archived" : "paseo_active";
      } else if (native) {
        category = "native_subagent";
      } else if (stepCount === 0) {
        category = "empty_shell";
      } else if (titleHelper) {
        category = "title_helper";
      } else {
        category = "standalone_cli";
      }

      const conversationBytes =
        (await fileBytes(path.join(home, "conversations", `${id}.db`))) +
        (await fileBytes(path.join(home, "conversations", `${id}.db-wal`))) +
        (await fileBytes(path.join(home, "conversations", `${id}.db-shm`))) +
        (await dirBytes(path.join(home, "brain", id))) +
        (await fileBytes(path.join(home, "annotations", `${id}.pbtxt`)));
      const metadata = sanitizeMetadata({
        conversation_id: row.conversation_id,
        preview: row.preview,
        step_count: row.step_count,
        last_modified_time: row.last_modified_time,
        workspace_uris: parseWorkspaceUris(row.workspace_uris),
        status: row.status,
        parent_conversation_id: row.parent_conversation_id,
        spawner_conversation_id: row.spawner_conversation_id,
        non_top_level: row.non_top_level,
        not_fully_idle: row.not_fully_idle,
        killed: row.killed,
      });

      result.push({
        id,
        provider: "antigravity",
        title: stringValue(row.title),
        category,
        parentCliSessionId,
        paseoAgentId: paseo?.id,
        paseoRootAgentId: rootAgentIdFor(ctx.paseo, paseo?.id),
        stepCount,
        archived: false,
        bytes: conversationBytes,
        updatedAt: normalizeTimestampToIso(row.last_modified_time),
        installed: Boolean(dbExists),
        protected: false,
        protectionReasons: [],
        metadata,
      });
    }
    return result;
  },
};
