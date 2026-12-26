import { DatabaseSync } from "node:sqlite";
import fs from "node:fs";
import type { SQLInputValue, SQLOutputValue } from "node:sqlite";

export type SqliteRow = Record<string, SQLOutputValue>;
export type SqliteReadCallback<T> = (
  db: DatabaseSync,
) => T | PromiseLike<T>;

const MAX_ATTEMPTS = 4;

function errorCode(error: unknown): number | undefined {
  if (typeof error !== "object" || error === null) {
    return undefined;
  }

  const candidate = error as {
    errcode?: unknown;
    code?: unknown;
  };
  if (candidate.errcode !== undefined) {
    const numeric = Number(candidate.errcode);
    if (Number.isFinite(numeric)) {
      return numeric;
    }
  }
  if (candidate.code !== undefined) {
    const numeric = Number(candidate.code);
    if (Number.isFinite(numeric)) {
      return numeric;
    }
  }
  return undefined;
}

export function isBusyError(error: unknown): boolean {
  const code = errorCode(error);
  return code !== undefined && ((code & 0xff) === 5 || (code & 0xff) === 6);
}

function isWalRecoveryError(error: unknown, dbPath: string): boolean {
  const code = errorCode(error);
  if (code === 264 || code === 520 || code === 1288) {
    return true;
  }
  if (code !== 8) {
    return false;
  }

  return fs.existsSync(`${dbPath}-wal`) || fs.existsSync(`${dbPath}-shm`);
}

function delay(milliseconds: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, milliseconds);
  });
}

function openReadOnly(dbPath: string, immutable: boolean): DatabaseSync {
  const target = immutable
    ? `file:${encodeURIComponent(dbPath)}?mode=ro&immutable=1`
    : dbPath;
  return new DatabaseSync(target, { readOnly: true });
}

interface OpenedDatabase {
  db: DatabaseSync;
  immutable: boolean;
}

async function openWithRetry(
  dbPath: string,
  immutableFallback = false,
): Promise<OpenedDatabase> {
  let lastError: unknown;

  for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt += 1) {
    try {
      const db = openReadOnly(dbPath, immutableFallback);
      try {
        db.exec("PRAGMA busy_timeout=250");
        db.exec("PRAGMA query_only=ON");
      } catch {
        // Some SQLite builds reject read-only pragmas. The connection is usable.
      }
      return { db, immutable: immutableFallback };
    } catch (error) {
      lastError = error;
      if (!immutableFallback && isWalRecoveryError(error, dbPath)) {
        immutableFallback = true;
        attempt -= 1;
        continue;
      }
      if (!isBusyError(error) || attempt === MAX_ATTEMPTS - 1) {
        throw error;
      }
      await delay(20 * 2 ** attempt);
    }
  }

  throw lastError;
}

export async function withSqliteReadOnlyDetailed<T>(
  dbPath: string,
  callback: SqliteReadCallback<T>,
): Promise<{ value: T; immutableFallback: boolean }> {
  let lastError: unknown;
  let immutableFallback = false;

  for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt += 1) {
    let db: DatabaseSync | undefined;
    let immutable = false;
    try {
      const opened = await openWithRetry(dbPath, immutableFallback);
      db = opened.db;
      immutable = opened.immutable;
      immutableFallback = immutable;
      const value = await callback(db);
      return { value, immutableFallback };
    } catch (error) {
      lastError = error;
      if (!immutable && isWalRecoveryError(error, dbPath)) {
        immutableFallback = true;
        attempt -= 1;
        continue;
      }
      if (!isBusyError(error) || attempt === MAX_ATTEMPTS - 1) {
        throw error;
      }
      await delay(20 * 2 ** attempt);
    } finally {
      try {
        db?.close();
      } catch {
        // Closing an already closed connection is harmless for a read-only scan.
      }
    }
  }

  throw lastError;
}

export async function withSqliteReadOnly<T>(
  dbPath: string,
  callback: SqliteReadCallback<T>,
): Promise<T> {
  return (await withSqliteReadOnlyDetailed(dbPath, callback)).value;
}

export function readRows<T extends SqliteRow = SqliteRow>(
  db: DatabaseSync,
  sql: string,
  params: SQLInputValue[] = [],
): T[] {
  return db.prepare(sql).all(...params) as T[];
}

const SQLITE_IDENTIFIER = /^[A-Za-z_][A-Za-z0-9_]*$/;

function assertIdentifier(value: string, kind: string): void {
  if (!SQLITE_IDENTIFIER.test(value)) {
    throw new Error(`无效的 SQLite ${kind} 标识符`);
  }
}

function quotedIdentifier(value: string, kind: string): string {
  assertIdentifier(value, kind);
  return `"${value}"`;
}

export function getTableColumns(db: DatabaseSync, table: string): Set<string> {
  assertIdentifier(table, "表");
  const rows = readRows<{ name?: SQLOutputValue }>(
    db,
    `PRAGMA table_info(${quotedIdentifier(table, "表")})`,
  );
  return new Set(
    rows
      .map((row) => row.name)
      .filter((name): name is string => typeof name === "string"),
  );
}

export function hasColumn(
  db: DatabaseSync,
  table: string,
  column: string,
): boolean {
  assertIdentifier(column, "列");
  return getTableColumns(db, table).has(column);
}

export function readProjectedRows<T extends SqliteRow = SqliteRow>(
  db: DatabaseSync,
  table: string,
  desiredColumns: readonly string[],
  extraWhere?: string,
): T[] {
  const columns = getTableColumns(db, table);
  const projected = desiredColumns.filter((column) => {
    assertIdentifier(column, "列");
    return columns.has(column);
  });
  if (projected.length === 0) {
    return [];
  }
  const where = extraWhere ? ` WHERE ${extraWhere}` : "";
  const selectedColumns = projected
    .map((column) => quotedIdentifier(column, "列"))
    .join(", ");
  return readRows<T>(
    db,
    `SELECT ${selectedColumns} FROM ${quotedIdentifier(table, "表")}${where}`,
  );
}

export function hasTable(db: DatabaseSync, table: string): boolean {
  return (
    readRows(db, "SELECT name FROM sqlite_master WHERE type='table' AND name=?", [
      table,
    ]).length > 0
  );
}

export function hasTableWithColumns(
  db: DatabaseSync,
  table: string,
  requiredColumns: string[],
): boolean {
  if (!hasTable(db, table)) return false;
  const columns = getTableColumns(db, table);
  return requiredColumns.every((column) => {
    assertIdentifier(column, "列");
    return columns.has(column);
  });
}

export function readRowsIfTable<T extends SqliteRow = SqliteRow>(
  db: DatabaseSync,
  table: string,
  sql: string,
  params: SQLInputValue[] = [],
): T[] {
  return hasTable(db, table) ? readRows<T>(db, sql, params) : [];
}

export async function sqliteFileBytes(file: string): Promise<number> {
  const sizes = await Promise.all(["", "-wal", "-shm"].map(async (suffix) => {
    try {
      return (await fs.promises.stat(`${file}${suffix}`)).size;
    } catch {
      return 0;
    }
  }));
  return sizes.reduce((sum, size) => sum + size, 0);
}

export function closeReadonlyDatabase(db: DatabaseSync): void {
  try {
    db.close();
  } catch {
    // Kept for callers that still own a manually opened test connection.
  }
}
