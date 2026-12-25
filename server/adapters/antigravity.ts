import fs from "node:fs";
import path from "node:path";
import type { SQLOutputValue } from "node:sqlite";
import type { CliSession } from "../../shared/session-contracts";
import {
  findPaseoAgent,
  normalizeTimestampToIso,
  rootAgentIdFor,
  sanitizeMetadata,
  type AdapterOperationResult,
  type AdapterRuntime,
  type CliSessionAdapter,
  runtimeCommandRunner,
} from "./types";
import { readRowsIfTable, sqliteFileBytes, withSqliteReadOnly } from "../sqlite-ro";
import {
  assertSafeSessionId,
  invokeCommand,
  resolveBinary,
} from "../cli-runner";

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

async function antigravitySessionBytes(home: string, id: string): Promise<number> {
  return (
    (await fileBytes(path.join(home, "conversations", `${id}.db`))) +
    (await fileBytes(path.join(home, "conversations", `${id}.db-wal`))) +
    (await fileBytes(path.join(home, "conversations", `${id}.db-shm`))) +
    (await dirBytes(path.join(home, "brain", id))) +
    (await fileBytes(path.join(home, "annotations", `${id}.pbtxt`)))
  );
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
      failedIds.push({ id, error: String(error) });
    }
  }
  const binary = resolveBinary("agy", runtime.env);

  for (let offset = 0; offset < safeIds.length; offset += 25) {
    const batch = safeIds.slice(offset, offset + 25);
    try {
      await invokeCommand(
        runtimeCommandRunner(runtime),
        binary,
        ["conversations", "clean", "--yes", ...batch],
        { timeout: runtime.timeoutMs ?? runtime.timeout, maxBuffer: runtime.maxBuffer, env: runtime.env },
      );
      succeededIds.push(...batch);
    } catch (error) {
      for (const id of batch) {
        try {
          await invokeCommand(
            runtimeCommandRunner(runtime),
            binary,
            ["conversations", "clean", "--yes", id],
            { timeout: runtime.timeoutMs ?? runtime.timeout, maxBuffer: runtime.maxBuffer, env: runtime.env },
          );
          succeededIds.push(id);
        } catch (itemError) {
          failedIds.push({ id, error: String(itemError) });
        }
      }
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
      failedIds.push({ id, error: String(error) });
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
    failedIds.push(...safeIds.map((id) => ({ id, error: String(error) })));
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
