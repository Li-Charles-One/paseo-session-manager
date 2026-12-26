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
  const dirStat = await fs.promises.stat(dir).catch(() => undefined);
  if (!dirStat?.isDirectory()) {
    return 0;
  }
  let entries: fs.Dirent[];
  try {
    entries = await fs.promises.readdir(dir, { withFileTypes: true });
  } catch {
    return 0;
  }

  return (await Promise.all(
    entries.map((entry) => {
      if (entry.isSymbolicLink()) {
        return Promise.resolve(0);
      }
      const child = path.join(dir, entry.name);
      return entry.isDirectory() ? dirBytes(child) : fileBytes(child);
    }),
  )).reduce((sum, bytes) => sum + bytes, 0);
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
    const rows: AntigravityRow[] = [];
    const dbExists = await fs.promises.stat(dbFile).catch(() => undefined);

    if (dbExists) {
      try {
        await withSqliteReadOnly(dbFile, (db) => {
          rows.push(
            ...readProjectedRows<AntigravityRow>(
              db,
              "conversation_summaries",
              [
                "conversation_id",
                "title",
                "step_count",
                "last_modified_time",
                "status",
                "parent_conversation_id",
                "spawner_conversation_id",
                "non_top_level",
                "not_fully_idle",
              ],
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

    return mapWithConcurrency(rows, 16, async (row): Promise<CliSession | undefined> => {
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
        id,
        ".system_generated",
        "logs",
        "transcript.jsonl",
      );
      const stepCount = numberValue(row.step_count);
      const titleHelper =
        stepCount === 2 && (await hasTitleMarker(transcript));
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

      const conversationBytes =
        await antigravitySessionBytes(home, id);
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

      return {
        id,
        provider: "antigravity",
        title: stringValue(row.title),
        category,
        parentCliSessionId,
        stepCount,
        archived: false,
        bytes: conversationBytes,
        updatedAt: normalizeTimestampToIso(row.last_modified_time),
        installed: Boolean(dbExists),
        protected: false,
        protectionReasons: [],
        metadata,
      } as CliSession;
    }).then((sessions) => sessions.filter((session): session is CliSession => Boolean(session)));
  },
};
