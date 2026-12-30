import test, { after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
  executeCleanupRpc,
  previewCleanupRpc,
  scanSessionsRpc,
} from "../shared/session-contracts";
import { normalizeTimestampToIso } from "../server/adapters/types";
import { antigravityAdapter, dirMetrics } from "../server/adapters/antigravity";
import { codexAdapter, parseSource } from "../server/adapters/codex";
import { opencodeAdapter } from "../server/adapters/opencode";
import { claudeAdapter } from "../server/adapters/claude";
import { inspectProcesses } from "../server/process-inspector";
import { extractCliSessionId } from "../server/paseo-scanner";
import { scanSessions, clearScanCache } from "../server/scanner";
import {
  hasTable,
  hasTableWithColumns,
  isBusyError,
  readProjectedRows,
  withSqliteReadOnly,
} from "../server/sqlite-ro";

interface FixturePaths {
  paseoHome: string;
  antigravityHome: string;
  codexHome: string;
  opencodeHome: string;
  claudeHome: string;
}

const temporaryRoots: string[] = [];

after(() => {
  for (const root of temporaryRoots) {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

function fixture(): FixturePaths {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "paseo-scanner-"));
  temporaryRoots.push(root);
  const paths: FixturePaths = {
    paseoHome: path.join(root, "paseo"),
    antigravityHome: path.join(root, "antigravity"),
    codexHome: path.join(root, "codex"),
    opencodeHome: path.join(root, "opencode"),
    claudeHome: path.join(root, "claude"),
  };
  for (const directory of Object.values(paths)) {
    fs.mkdirSync(directory, { recursive: true });
  }
  return paths;
}

function createDatabase(file: string, sql: string): DatabaseSync {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const database = new DatabaseSync(file);
  database.exec(sql);
  return database;
}

function writeAgent(
  paths: FixturePaths,
  id: string,
  value: Record<string, unknown>,
): void {
  const file = path.join(paths.paseoHome, "agents", "work", `${id}.json`);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify({ id, ...value }));
}

function addPaseoFixtures(paths: FixturePaths): void {
  fs.mkdirSync(path.join(paths.paseoHome, "projects"), { recursive: true });
  fs.writeFileSync(
    path.join(paths.paseoHome, "projects", "projects.json"),
    JSON.stringify({
      projects: [{ id: "project-1", name: "Project One", path: "/work" }],
    }),
  );
  fs.writeFileSync(
    path.join(paths.paseoHome, "projects", "workspaces.v2.json"),
    JSON.stringify({
      workspaces: [
        {
          id: "workspace-1",
          name: "Workspace One",
          branch: "main",
          path: "/work",
          projectId: "project-1",
        },
      ],
    }),
  );

  writeAgent(paths, "archived-codex", {
    provider: "codex",
    cwd: "/work",
    workspaceId: "workspace-1",
    archivedAt: "2024-01-01T00:00:00.000Z",
    persistence: { sessionId: "codex-archived" },
  });
  writeAgent(paths, "active-codex", {
    provider: "codex",
    cwd: "/work",
    lastStatus: "running",
    persistence: { sessionId: "codex-active" },
  });
  writeAgent(paths, "archived-clean", {
    provider: "codex",
    archivedAt: "2024-01-01T00:00:00.000Z",
    persistence: { sessionId: "codex-clean" },
  });
  writeAgent(paths, "caller-agent", {
    provider: "antigravity",
    archivedAt: "2024-01-01T00:00:00.000Z",
    persistence: { sessionId: "agy-caller" },
  });
  writeAgent(paths, "process-agent", {
    provider: "codex",
    archivedAt: "2024-01-01T00:00:00.000Z",
    persistence: { sessionId: "codex-process" },
  });
  writeAgent(paths, "cycle-a", {
    provider: "codex",
    archivedAt: "2024-01-01T00:00:00.000Z",
    lastStatus: "running",
    parentAgentId: "cycle-b",
    persistence: { sessionId: "cycle-a-session" },
  });
  writeAgent(paths, "cycle-b", {
    provider: "codex",
    archivedAt: "2024-01-01T00:00:00.000Z",
    parentAgentId: "cycle-a",
    persistence: { sessionId: "cycle-b-session" },
  });
  writeAgent(paths, "active-child", {
    provider: "codex",
    archivedAt: "2024-01-01T00:00:00.000Z",
    parentAgentId: "archived-codex",
    lastStatus: "idle",
  });

  const database = createDatabase(
    path.join(paths.paseoHome, "paseo.db"),
    "CREATE TABLE timeline_scopes (agent_id TEXT, subagent_id TEXT, active_count INTEGER);" +
      "CREATE TABLE agent_subscriptions (subscriber_agent_id TEXT, target_agent_id TEXT, bound_to_parent INTEGER);",
  );
  database
    .prepare("INSERT INTO timeline_scopes VALUES (?, ?, ?)")
    .run("archived-codex", "native-1", 1);
  database
    .prepare("INSERT INTO agent_subscriptions VALUES (?, ?, ?)")
    .run("caller-agent", "archived-codex", 1);
  database.close();
}

function addCodexFixtures(paths: FixturePaths): void {
  const database = createDatabase(
    path.join(paths.codexHome, "state_5.sqlite"),
    `
      CREATE TABLE threads (
        id TEXT,
        rollout_path TEXT,
        created_at INTEGER,
        updated_at INTEGER,
        archived_at INTEGER,
        archived INTEGER,
        source TEXT,
        title TEXT,
        cwd TEXT,
        model TEXT,
        tokens_used INTEGER
      );
      CREATE TABLE thread_spawn_edges (
        parent_thread_id TEXT,
        child_thread_id TEXT,
        status TEXT
      );
    `,
  );
  const archivedRollout = path.join(paths.codexHome, "archived.jsonl");
  const childRollout = path.join(paths.codexHome, "child.jsonl");
  const reviewRollout = path.join(paths.codexHome, "review.jsonl");
  fs.writeFileSync(archivedRollout, "1234567890");
  fs.writeFileSync(childRollout, "12345678901234567890");
  fs.writeFileSync(reviewRollout, "review");
  const insert = database.prepare("INSERT INTO threads VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)");
  insert.run(
    "codex-archived",
    archivedRollout,
    1700000000,
    1700000100,
    1700000200,
    1,
    "exec",
    "Archived Codex",
    "/work",
    "gpt",
    100,
  );
  insert.run(
    "codex-child",
    childRollout,
    1700000000,
    1700000100,
    null,
    0,
    JSON.stringify({ type: "thread_spawn", parent_thread_id: "codex-archived" }),
    "Native child",
    "/work",
    "gpt",
    20,
  );
  insert.run(
    "codex-active",
    archivedRollout,
    1700000000,
    1700000100,
    null,
    0,
    "exec",
    "Active Codex",
    "/work",
    "gpt",
    30,
  );
  const cleanRollout = path.join(paths.codexHome, "clean.jsonl");
  const cleanChildRollout = path.join(paths.codexHome, "clean-child.jsonl");
  fs.writeFileSync(cleanRollout, "1234567");
  fs.writeFileSync(cleanChildRollout, "123456789");
  insert.run(
    "codex-clean",
    cleanRollout,
    1700000000,
    1700000100,
    1700000200,
    1,
    "exec",
    "Clean archived",
    "/work",
    "gpt",
    10,
  );
  insert.run(
    "codex-clean-child",
    cleanChildRollout,
    1700000000,
    1700000100,
    null,
    0,
    JSON.stringify({ type: "thread_spawn", parent_thread_id: "codex-clean" }),
    "Clean native child",
    "/work",
    "gpt",
    5,
  );
  insert.run(
    "codex-process",
    archivedRollout,
    1700000000,
    1700000100,
    null,
    0,
    "exec",
    "Process Codex",
    "/work",
    "gpt",
    10,
  );
  insert.run(
    "review",
    reviewRollout,
    1700000000,
    1700000100,
    null,
    0,
    "guardian",
    "Review",
    "/work",
    "gpt",
    20,
  );
  insert.run(
    "ghost",
    path.join(paths.codexHome, "missing.jsonl"),
    1700000000,
    1700000100,
    null,
    0,
    "guardian",
    "Ghost",
    "/work",
    "gpt",
    2,
  );
  insert.run(
    "cycle-a-session",
    archivedRollout,
    1700000000,
    1700000100,
    null,
    0,
    "exec",
    "Cycle A",
    "/work",
    "gpt",
    2,
  );
  insert.run(
    "cycle-b-session",
    archivedRollout,
    1700000000,
    1700000100,
    null,
    0,
    "exec",
    "Cycle B",
    "/work",
    "gpt",
    2,
  );
  database.close();
}

function addOpenCodeFixtures(paths: FixturePaths): void {
  const database = createDatabase(
    path.join(paths.opencodeHome, "opencode.db"),
    `
      CREATE TABLE session_v2 (
        id TEXT,
        project_id TEXT,
        parent_id TEXT,
        directory TEXT,
        title TEXT,
        model TEXT,
        time_created INTEGER,
        time_updated INTEGER,
        time_archived INTEGER,
        tokens_used INTEGER
      );
      CREATE TABLE project (id TEXT);
      CREATE TABLE worktree (id TEXT);
    `,
  );
  const insert = database.prepare("INSERT INTO session_v2 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)");
  insert.run(
    "open-archived",
    "project-1",
    null,
    "/work",
    "Open archived",
    "model",
    1700000000000,
    1700000100000,
    1700000200000,
    50,
  );
  insert.run(
    "open-child",
    "project-1",
    "open-archived",
    "/work",
    "Open child",
    "model",
    1700000000000,
    1700000100000,
    null,
    20,
  );
  database.prepare("INSERT INTO project VALUES (?)").run("project-1");
  database.prepare("INSERT INTO worktree VALUES (?)").run("worktree-1");
  database.close();
}

function addAntigravityFixtures(paths: FixturePaths): void {
  const database = createDatabase(
    path.join(paths.antigravityHome, "conversation_summaries.db"),
    `
      CREATE TABLE conversation_summaries (
        conversation_id TEXT,
        title TEXT,
        preview TEXT,
        step_count INTEGER,
        last_modified_time INTEGER,
        workspace_uris TEXT,
        status TEXT,
        parent_conversation_id TEXT,
        spawner_conversation_id TEXT,
        non_top_level INTEGER,
        not_fully_idle INTEGER,
        killed INTEGER,
        raw_summary BLOB
      );
    `,
  );
  const insert = database.prepare("INSERT INTO conversation_summaries VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)");
  insert.run(
    "agy-caller",
    "Caller",
    "preview",
    1,
    1700000200000,
    JSON.stringify(["file:///work"]),
    "CASCADE_RUN_STATUS_IDLE",
    null,
    null,
    0,
    0,
    0,
    Buffer.from([0, 1, 2, 3]),
  );
  insert.run(
    "agy-running",
    "Running",
    "preview",
    3,
    1700000200000,
    "[]",
    "CASCADE_RUN_STATUS_RUNNING",
    null,
    null,
    0,
    0,
    0,
    Buffer.from([4, 5]),
  );
  insert.run(
    "agy-empty",
    "Empty",
    "preview",
    0,
    1700000200000,
    "[]",
    "CASCADE_RUN_STATUS_IDLE",
    null,
    null,
    0,
    0,
    0,
    Buffer.from([6]),
  );
  insert.run(
    "agy-title",
    "Title",
    "preview",
    2,
    1700000200000,
    "[]",
    "CASCADE_RUN_STATUS_IDLE",
    null,
    null,
    0,
    0,
    0,
    Buffer.from([7]),
  );
  insert.run(
    "agy-native",
    "Native",
    "preview",
    1,
    1700000200000,
    "[]",
    "CASCADE_RUN_STATUS_IDLE",
    "agy-running",
    null,
    1,
    0,
    0,
    Buffer.from([8]),
  );
  database.close();

  const transcript = path.join(
    paths.antigravityHome,
    "brain",
    "agy-title",
    ".system_generated",
    "logs",
    "transcript.jsonl",
  );
  fs.mkdirSync(path.dirname(transcript), { recursive: true });
  fs.writeFileSync(transcript, "Generate a title and a git branch name\nextra");
}

function addClaudeFixtures(paths: FixturePaths): void {
  const file = path.join(paths.claudeHome, "projects", "work", "claude-1.jsonl");
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, "{}\n");
}

function addAllFixtures(paths: FixturePaths): void {
  addPaseoFixtures(paths);
  addCodexFixtures(paths);
  addOpenCodeFixtures(paths);
  addAntigravityFixtures(paths);
  addClaudeFixtures(paths);
}

const absoluteProcessFixture = [
  "  PID PPID ELAPSED RSS COMMAND",
  " 12 1 00:10 42 /Users/demo/.local/bin/agy acp PASEO_AGENT_ID=\"process-agent\"",
  " 13 1 00:11 64 /opt/homebrew/bin/codex app-server -c shell_environment_policy.set.PASEO_AGENT_ID=\"process-agent\"",
  " 14 1 00:12 32 /opt/homebrew/bin/opencode serve",
].join("\n");

test("normalizes INTEGER seconds, milliseconds, bigint and invalid placeholders", () => {
  assert.equal(normalizeTimestampToIso(1700000000), "2023-11-14T22:13:20.000Z");
  assert.equal(normalizeTimestampToIso(1700000000000), "2023-11-14T22:13:20.000Z");
  assert.equal(normalizeTimestampToIso(1700000000n), "2023-11-14T22:13:20.000Z");
  assert.equal(normalizeTimestampToIso("0001-01-01T00:00:00Z"), undefined);
  assert.equal(normalizeTimestampToIso(0), undefined);
  assert.equal(normalizeTimestampToIso("not-a-date"), undefined);
});

test("keeps RPC names legal and does not expose host paths", () => {
  assert.equal(scanSessionsRpc.name, "session-manager.scan");
  assert.equal(previewCleanupRpc.name, "session-manager.preview-cleanup");
  assert.equal(executeCleanupRpc.name, "session-manager.execute-cleanup");
  assert.equal(scanSessionsRpc.input.safeParse({ paths: { paseoHome: "/tmp" } }).success, false);
  assert.equal(scanSessionsRpc.input.safeParse({ forceRefresh: true }).success, true);
});

test("extracts plugin, thread and native session ids", () => {
  assert.equal(
    extractCliSessionId({
      persistence: {
        sessionId: "x",
        nativeHandle: "n",
        metadata: {
          threadId: "t",
          pluginProviderPersistence: { data: { sessionId: "p" } },
        },
      },
      runtimeInfo: { sessionId: 'plugin:{"data":{"sessionId":"z"}}' },
    }),
    "z",
  );
  assert.equal(
    extractCliSessionId({ persistence: { metadata: { threadId: "t" } } }),
    "t",
  );
});

test("scans real INTEGER fixtures, protects six classes and de-duplicates reclaim bytes", async () => {
  const paths = fixture();
  addAllFixtures(paths);
  clearScanCache();
  const snapshot = await scanSessions({
    paths,
    forceRefresh: true,
    callerEnv: {
      PASEO_AGENT_ID: "caller-agent",
      ANTIGRAVITY_CONVERSATION_ID: "agy-caller",
    },
    listProcesses: () => absoluteProcessFixture,
  });
  assert.equal(snapshot.warnings.length, 0);

  const archived = snapshot.cliSessions.find((session) => session.id === "codex-archived");
  const child = snapshot.cliSessions.find((session) => session.id === "codex-child");
  const running = snapshot.cliSessions.find((session) => session.id === "agy-running");
  const empty = snapshot.cliSessions.find((session) => session.id === "agy-empty");
  const title = snapshot.cliSessions.find((session) => session.id === "agy-title");
  const native = snapshot.cliSessions.find((session) => session.id === "agy-native");
  assert.equal(archived?.providerState, "archived");
  assert.equal(archived?.capabilities?.archive, true);
  assert.equal(archived?.storageState?.indexPresent, true);
  assert.equal(archived?.integrity?.indexPayloadMatch, true);
  assert.equal(snapshot.cliSessions.find((session) => session.id === "codex-active")?.providerState, "idle");
  assert.equal(snapshot.projects.some((project) => project.cwd === "/work"), true);
  assert.equal(archived?.createdAt, "2023-11-14T22:13:20.000Z");
  assert.equal(snapshot.cliSessions.find((session) => session.id === "open-archived")?.createdAt, "2023-11-14T22:13:20.000Z");
  assert.equal(snapshot.cliSessions.find((session) => session.id === "open-child")?.category, "native_subagent");
  assert.equal(empty?.category, "empty_shell");
  assert.equal(title?.category, "title_helper");
  assert.equal(native?.category, "native_subagent");
  assert.equal(archived?.category, "paseo_archived");
  assert.equal(child?.category, "native_subagent");

  assert.ok(snapshot.paseoAgents.find((agent) => agent.id === "active-codex")?.protectionReasons.includes("active_paseo_agent"));
  assert.ok(snapshot.paseoAgents.find((agent) => agent.id === "caller-agent")?.protectionReasons.includes("current_caller_session"));
  assert.ok(snapshot.paseoAgents.find((agent) => agent.id === "process-agent")?.protectionReasons.includes("active_process_detected"));
  assert.equal(snapshot.paseoAgents.find((agent) => agent.id === "archived-codex")?.protectionReasons.includes("has_active_child_agent"), false);
  assert.ok(snapshot.paseoAgents.find((agent) => agent.id === "cycle-b")?.protected);
  assert.ok(running?.protectionReasons.includes("running_cli_session"));
  assert.ok(running?.protectionReasons.includes("current_caller_session") === false);
  assert.ok(
    snapshot.cliSessions
      .find((session) => session.id === "codex-process")
      ?.protectionReasons.includes("active_process_detected"),
  );
  assert.equal(child?.protectionReasons.includes("linked_to_active_paseo"), false);
  assert.ok(snapshot.cliSessions.find((session) => session.id === "agy-caller")?.protectionReasons.includes("current_caller_session"));

  assert.equal(snapshot.paseoAgents.find((agent) => agent.id === "archived-codex")?.workspaceName, "Workspace One");
  assert.equal(snapshot.paseoAgents.find((agent) => agent.id === "archived-codex")?.projectName, "Project One");
  assert.equal(snapshot.paseoAgents.find((agent) => agent.id === "archived-codex")?.waitingOnCount, 0);
  assert.equal(snapshot.paseoAgents.find((agent) => agent.id === "caller-agent")?.waitingOnCount, 1);
  assert.equal(snapshot.paseoAgents.find((agent) => agent.id === "archived-codex")?.nativeSubagentCount, 1);
  assert.equal(snapshot.providers.find((provider) => provider.provider === "opencode")?.projectCount, 1);
  assert.equal(snapshot.providers.find((provider) => provider.provider === "opencode")?.worktreeCount, 1);
  assert.ok(snapshot.runningProcesses.every((process) => process.rssBytes > 0));
  assert.ok(snapshot.runningProcesses.some((process) => process.provider === "codex" && process.agentId === "process-agent"));

  assert.equal(snapshot.summary.cliJunkCount, 2);
  assert.ok(snapshot.summary.standaloneCliCount >= 1);
  assert.ok(snapshot.summary.totalReclaimableCount < snapshot.cliSessions.length);
  assert.ok(snapshot.summary.totalReclaimableBytes >= snapshot.summary.cliJunkBytes);
  assert.ok(snapshot.summary.cleanableArchivedBytes <= snapshot.summary.totalReclaimableBytes);
  assert.ok(snapshot.summary.totalReclaimableCount >= snapshot.summary.cliJunkCount);
  assert.equal(snapshot.summary.cleanableArchivedBytes, 472);
  const reclaimableSessionBytes = new Map(
    snapshot.cliSessions
      .filter((session) => session.category === "paseo_archived" || session.category === "native_subagent")
      .map((session) => [`${session.provider}:${session.id}`, session.bytes]),
  );
  assert.ok(reclaimableSessionBytes.has("codex:codex-clean"));
  assert.ok(reclaimableSessionBytes.has("codex:codex-clean-child"));
  assert.doesNotThrow(() => JSON.stringify(snapshot));
  for (const session of snapshot.cliSessions) {
    assert.equal(
      Object.values(session.metadata ?? {}).some((value) => value instanceof Uint8Array),
      false,
    );
  }
});

test("uses cache and forceRefresh while preserving process input", async () => {
  const paths = fixture();
  addAllFixtures(paths);
  clearScanCache();
  let processCalls = 0;
  const listProcesses = () => {
    processCalls += 1;
    return absoluteProcessFixture;
  };
  const first = await scanSessions({ paths, listProcesses });
  const second = await scanSessions({ paths, listProcesses: () => "  PID PPID ELAPSED RSS COMMAND\n" });
  assert.notEqual(second, first);
  assert.equal(processCalls, 1);
  const refreshed = await scanSessions({
    paths,
    forceRefresh: true,
    listProcesses: () => "  PID PPID ELAPSED RSS COMMAND\n",
  });
  assert.notEqual(refreshed, first);
  assert.equal(refreshed.runningProcesses.length, 0);
});

test("returns process warnings instead of throwing and closes SQLite reads", async () => {
  const warnings: string[] = [];
  assert.deepEqual(
    await inspectProcesses(() => Promise.reject(new Error("ps unavailable")), warnings),
    [],
  );
  assert.equal(warnings.length, 1);

  const root = fs.mkdtempSync(path.join(os.tmpdir(), "paseo-sqlite-"));
  temporaryRoots.push(root);
  const file = path.join(root, "read.sqlite");
  const database = createDatabase(file, "CREATE TABLE item (value TEXT); INSERT INTO item VALUES ('ok');");
  database.close();
  const value = await withSqliteReadOnly(file, (db) =>
    (db.prepare("SELECT value FROM item").get() as { value: string }).value,
  );
  assert.equal(value, "ok");
});

test("propagates malformed SQLite errors instead of treating a table as absent", async () => {
  const malformed = {
    prepare() {
      throw new Error("file is not a database");
    },
  } as unknown as DatabaseSync;
  assert.throws(() => hasTable(malformed, "item"), /file is not a database/);

  const root = fs.mkdtempSync(path.join(os.tmpdir(), "paseo-bad-sqlite-"));
  temporaryRoots.push(root);
  const file = path.join(root, "broken.sqlite");
  fs.writeFileSync(file, "not a sqlite database");
  await assert.rejects(withSqliteReadOnly(file, (db) => hasTable(db, "item")));

  const validFile = path.join(root, "wal-fallback.sqlite");
  const database = createDatabase(validFile, "CREATE TABLE item (value TEXT); INSERT INTO item VALUES ('ok');");
  database.close();
  let callbackCalls = 0;
  const value = await withSqliteReadOnly(validFile, (db) => {
    callbackCalls += 1;
    if (callbackCalls === 1) {
      throw { errcode: 264 };
    }
    return (db.prepare("SELECT value FROM item").get() as { value: string }).value;
  });
  assert.equal(value, "ok");
  assert.equal(callbackCalls, 2);
});

test("projects available SQLite columns and tolerates real missing tables", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "paseo-projection-"));
  temporaryRoots.push(root);
  const databaseFile = path.join(root, "minimal.sqlite");
  const database = createDatabase(databaseFile, "CREATE TABLE item (id TEXT);");
  database.prepare("INSERT INTO item VALUES (?)").run("one");
  database.close();
  const rows = await withSqliteReadOnly(databaseFile, (db) =>
    readProjectedRows(db, "item", ["id", "missing"]),
  );
  assert.equal(rows.length, 1);
  assert.equal(rows[0]?.id, "one");

  const paths = fixture();
  const paseoDb = createDatabase(
    path.join(paths.paseoHome, "paseo.db"),
    "CREATE TABLE timeline_scopes (legacy TEXT);",
  );
  paseoDb.close();
  const openCodeDb = createDatabase(
    path.join(paths.opencodeHome, "opencode.db"),
    "CREATE TABLE session_v2 (id TEXT, cwd TEXT, tokens_input INTEGER, tokens_output INTEGER, tokens_reasoning INTEGER);",
  );
  openCodeDb.prepare("INSERT INTO session_v2 VALUES (?, ?, ?, ?, ?)").run(
    "open-minimal",
    "/work",
    2,
    3,
    4,
  );
  openCodeDb.close();
  const snapshot = await scanSessions({
    paths,
    forceRefresh: true,
    callerEnv: {},
    listProcesses: () => "",
  });
  assert.equal(snapshot.warnings.length, 0);
  const openSession = snapshot.cliSessions.find((session) => session.id === "open-minimal");
  assert.equal(openSession?.cwd, "/work");
  assert.equal(openSession?.tokensUsed, 9);
});

test("recognizes SQLite extended busy and locked error codes", () => {
  assert.equal(isBusyError({ code: 261 }), true);
  assert.equal(isBusyError({ errcode: 517 }), true);
  assert.equal(isBusyError({ code: 6 }), true);
  assert.equal(isBusyError({ code: 14 }), false);
});

test("propagates Antigravity caller and running protection to archived Paseo ancestors", async () => {
  const paths = fixture();
  addPaseoFixtures(paths);
  writeAgent(paths, "archived-antigravity-parent", {
    provider: "antigravity",
    archivedAt: "2024-01-01T00:00:00.000Z",
    persistence: { sessionId: "agy-parent" },
  });
  writeAgent(paths, "archived-antigravity-child", {
    provider: "antigravity",
    archivedAt: "2024-01-01T00:00:00.000Z",
    parentAgentId: "archived-antigravity-parent",
    persistence: { sessionId: "agy-running" },
  });
  addAntigravityFixtures(paths);

  clearScanCache();
  const callerSnapshot = await scanSessions({
    paths,
    forceRefresh: true,
    callerEnv: { ANTIGRAVITY_CONVERSATION_ID: "agy-running" },
    listProcesses: () => "",
  });
  assert.equal(
    callerSnapshot.paseoAgents.find((agent) => agent.id === "archived-antigravity-child")?.protected,
    true,
  );
  assert.equal(
    callerSnapshot.paseoAgents.find((agent) => agent.id === "archived-antigravity-parent")?.protectionReasons.includes("has_active_child_agent"),
    true,
  );

  clearScanCache();
  const runningSnapshot = await scanSessions({
    paths,
    forceRefresh: true,
    callerEnv: {},
    listProcesses: () => "",
  });
  assert.equal(
    runningSnapshot.paseoAgents.find((agent) => agent.id === "archived-antigravity-child")?.protectionReasons.includes("running_cli_session"),
    true,
  );
  assert.equal(
    runningSnapshot.paseoAgents.find((agent) => agent.id === "archived-antigravity-parent")?.protected,
    true,
  );
});

test("protects a shared CLI session when only one archived Paseo Agent is active", async () => {
  const paths = fixture();
  addPaseoFixtures(paths);
  writeAgent(paths, "shared-agent-a", {
    provider: "codex",
    archivedAt: "2024-01-01T00:00:00.000Z",
    persistence: { sessionId: "codex-shared" },
  });
  writeAgent(paths, "shared-agent-b", {
    provider: "codex",
    archivedAt: "2024-01-01T00:00:00.000Z",
    persistence: { sessionId: "codex-shared" },
  });
  const database = createDatabase(
    path.join(paths.codexHome, "state_5.sqlite"),
    "CREATE TABLE threads (id TEXT, rollout_path TEXT, created_at INTEGER, updated_at INTEGER, archived_at INTEGER, archived INTEGER, source TEXT, title TEXT, cwd TEXT, model TEXT, tokens_used INTEGER);",
  );
  database
    .prepare("INSERT INTO threads VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)")
    .run("codex-shared", "", 1700000000, 1700000100, 1700000200, 1, "exec", "Shared", "/work", "gpt", 1);
  database.close();

  clearScanCache();
  const snapshot = await scanSessions({
    paths,
    forceRefresh: true,
    callerEnv: {},
    listProcesses: () =>
      [
        "  PID PPID ELAPSED RSS COMMAND",
        " 21 1 00:01 1 /opt/homebrew/bin/codex app-server PASEO_AGENT_ID=\"shared-agent-a\"",
      ].join("\n"),
  });
  const shared = snapshot.cliSessions.find((session) => session.id === "codex-shared");
  assert.equal(shared?.protected, true);
  assert.equal(shared?.protectionReasons.includes("active_process_detected"), true);
  assert.equal(snapshot.paseoAgents.find((agent) => agent.id === "shared-agent-a")?.protected, true);
  assert.equal(snapshot.paseoAgents.find((agent) => agent.id === "shared-agent-b")?.protected, false);
});

test("does not warn when Claude projects directory is absent", async () => {
  const paths = fixture();
  fs.rmSync(paths.claudeHome, { recursive: true, force: true });
  clearScanCache();
  const snapshot = await scanSessions({ paths, forceRefresh: true, listProcesses: () => "" });
  assert.equal(snapshot.installed.claude, false);
  assert.equal(snapshot.warnings.some((warning) => warning.includes("Claude")), false);
});

test("reads migrated Paseo agents and workspaces from SQLite", async () => {
  const paths = fixture();
  const activeId = "11111111-1111-4111-8111-111111111111";
  const archivedId = "22222222-2222-4222-8222-222222222222";
  const activeAgentId = "paseo-active";
  const archivedAgentId = "paseo-archived";
  const database = createDatabase(
    path.join(paths.paseoHome, "paseo.db"),
    `
      CREATE TABLE agents (
        id TEXT PRIMARY KEY, provider TEXT, cwd TEXT, workspace_id TEXT,
        title TEXT, last_status TEXT, created_at TEXT, updated_at TEXT,
        last_activity_at TEXT, archived_at TEXT, record_json TEXT
      );
      CREATE TABLE agent_provider_sessions (
        agent_id TEXT, provider TEXT, session_id TEXT,
        is_current INTEGER, is_session_id INTEGER
      );
      CREATE TABLE workspaces (workspace_id TEXT, project_id TEXT, record_json TEXT);
    `,
  );
  database.prepare("INSERT INTO workspaces VALUES (?, ?, ?)").run(
    "workspace-1",
    "project-1",
    JSON.stringify({
      workspaceId: "workspace-1",
      projectId: "project-1",
      cwd: "/work/project",
      displayName: "project-workspace",
      branch: "main",
    }),
  );
  database.prepare("INSERT INTO agents VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)").run(
    activeAgentId,
    "codex",
    "/work/project",
    "workspace-1",
    "Active agent",
    "running",
    "2026-01-01T00:00:00.000Z",
    "2026-01-01T00:01:00.000Z",
    "2026-01-01T00:01:00.000Z",
    null,
    JSON.stringify({
      id: activeAgentId,
      provider: "codex",
      runtimeInfo: { sessionId: activeId },
      workspaceId: "workspace-1",
    }),
  );
  database.prepare("INSERT INTO agents VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)").run(
    archivedAgentId,
    "codex",
    "/work/project",
    "workspace-1",
    "Archived agent",
    "closed",
    "2026-01-01T00:00:00.000Z",
    "2026-01-01T00:01:00.000Z",
    "2026-01-01T00:01:00.000Z",
    "2026-01-01T00:02:00.000Z",
    JSON.stringify({ id: archivedAgentId, provider: "codex", workspaceId: "workspace-1" }),
  );
  database.prepare("INSERT INTO agent_provider_sessions VALUES (?, ?, ?, ?, ?)").run(
    archivedAgentId,
    "codex",
    archivedId,
    1,
    1,
  );
  database.close();

  const codex = createDatabase(
    path.join(paths.codexHome, "state_5.sqlite"),
    "CREATE TABLE threads (id TEXT, rollout_path TEXT, created_at TEXT, updated_at TEXT, archived_at TEXT, archived INTEGER, title TEXT, cwd TEXT);",
  );
  codex.prepare("INSERT INTO threads VALUES (?, ?, ?, ?, ?, ?, ?, ?)").run(
    activeId,
    null,
    "2026-01-01T00:00:00.000Z",
    "2026-01-01T00:01:00.000Z",
    null,
    0,
    "Active CLI",
    "/work/project",
  );
  codex.prepare("INSERT INTO threads VALUES (?, ?, ?, ?, ?, ?, ?, ?)").run(
    archivedId,
    null,
    "2026-01-01T00:00:00.000Z",
    "2026-01-01T00:01:00.000Z",
    null,
    0,
    "Archived CLI",
    "/work/project",
  );
  codex.close();

  const snapshot = await scanSessions({
    paths,
    forceRefresh: true,
    callerEnv: {},
    listProcesses: () => "",
  });
  assert.equal(snapshot.paseoAgents.length, 2);
  assert.equal(snapshot.summary.activePaseoCount, 1);
  assert.equal(snapshot.summary.archivedPaseoCount, 1);
  assert.equal(snapshot.paseoRootTrees.length, 2);
  const active = snapshot.paseoAgents.find((agent) => agent.id === activeAgentId);
  assert.equal(active?.cliSessionId, activeId);
  assert.equal(active?.workspaceName, "project-workspace");
  assert.equal(active?.projectId, "project-1");
  assert.equal(active?.projectName, "project-workspace");
  assert.equal(active?.protected, true);
  assert.equal(active?.bytes, 0);
  assert.equal(snapshot.cliSessions.find((session) => session.id === activeId)?.paseoAgentId, activeAgentId);
});

test("marks Paseo agents whose referenced CLI record is missing", async () => {
  const paths = fixture();
  writeAgent(paths, "missing-cli-agent", {
    provider: "codex",
    archivedAt: "2024-01-01T00:00:00.000Z",
    persistence: { sessionId: "missing-cli-session" },
  });
  const codex = createDatabase(
    path.join(paths.codexHome, "state_5.sqlite"),
    "CREATE TABLE threads (id TEXT, rollout_path TEXT, created_at TEXT, updated_at TEXT, archived_at TEXT, archived INTEGER, title TEXT, cwd TEXT);",
  );
  codex.close();

  const snapshot = await scanSessions({
    paths,
    forceRefresh: true,
    callerEnv: {},
    listProcesses: () => "",
  });
  const agent = snapshot.paseoAgents.find((item) => item.id === "missing-cli-agent");
  assert.equal(agent?.cliSessionMissing, true);
  assert.equal(snapshot.summary.paseoMissingCliCount, 1);
  assert.ok(snapshot.warnings.some((warning) => warning.includes("底层 CLI 记录已不存在")));
});

test("does not classify a missing CLI when that provider is unavailable", async () => {
  const paths = fixture();
  writeAgent(paths, "uninstalled-cli-agent", {
    provider: "codex",
    archivedAt: "2024-01-01T00:00:00.000Z",
    persistence: { sessionId: "unavailable-cli-session" },
  });

  const snapshot = await scanSessions({
    paths,
    forceRefresh: true,
    callerEnv: {},
    listProcesses: () => "",
  });
  const agent = snapshot.paseoAgents.find((item) => item.id === "uninstalled-cli-agent");
  assert.equal(agent?.cliSessionMissing, undefined);
  assert.equal(snapshot.summary.paseoMissingCliCount, 0);
});

test("Paseo 聚合只统计有效文本并按订阅者优先", async () => {
  const paths = fixture();
  writeAgent(paths, "archived-codex", { provider: "codex", archivedAt: "2024-01-01T00:00:00.000Z" });
  writeAgent(paths, "subscription-priority", { provider: "codex", archivedAt: "2024-01-01T00:00:00.000Z" });
  fs.mkdirSync(path.join(paths.paseoHome, "projects"), { recursive: true });
  fs.writeFileSync(path.join(paths.paseoHome, "projects", "projects.json"), "[]");
  fs.writeFileSync(path.join(paths.paseoHome, "projects", "workspaces.v2.json"), "[]");
  const db = createDatabase(path.join(paths.paseoHome, "paseo.db"), "CREATE TABLE timeline_scopes (agent_id, subagent_id); CREATE TABLE agent_subscriptions (subscriber_agent_id, target_agent_id);");
  db.prepare("INSERT INTO timeline_scopes VALUES (?, ?)").run("archived-codex", "native-2");
  db.prepare("INSERT INTO timeline_scopes VALUES (?, ?)").run("", "native-3");
  db.prepare("INSERT INTO timeline_scopes VALUES (?, ?)").run(123, "native-4");
  db.prepare("INSERT INTO agent_subscriptions VALUES (?, ?)").run("", "archived-codex");
  db.prepare("INSERT INTO agent_subscriptions VALUES (?, ?)").run(null, "archived-codex");
  db.prepare("INSERT INTO agent_subscriptions VALUES (?, ?)").run(123, "archived-codex");
  db.prepare("INSERT INTO agent_subscriptions VALUES (?, ?)").run("subscription-priority", "archived-codex");
  db.close();
  const snapshot = await scanSessions({ paths, forceRefresh: true, listProcesses: () => "" });
  const agent = snapshot.paseoAgents.find((item) => item.id === "archived-codex");
  assert.equal(agent?.nativeSubagentCount, 1);
  assert.equal(agent?.waitingOnCount, 3);
  assert.equal(snapshot.paseoAgents.find((item) => item.id === "subscription-priority")?.waitingOnCount, 1);
});

test("Paseo agent_subscriptions 单列不会生成 COALESCE 单参错误", async () => {
  const paths = fixture();
  writeAgent(paths, "single-column", { provider: "codex", archivedAt: "2024-01-01T00:00:00.000Z" });
  const db = createDatabase(path.join(paths.paseoHome, "paseo.db"), "CREATE TABLE agent_subscriptions (agent_id TEXT);");
  db.prepare("INSERT INTO agent_subscriptions VALUES (?)").run("single-column");
  db.close();
  const snapshot = await scanSessions({ paths, forceRefresh: true, listProcesses: () => "" });
  assert.equal(snapshot.paseoAgents.find((item) => item.id === "single-column")?.waitingOnCount, 1);
  assert.equal(snapshot.warnings.some((warning) => warning.includes("Paseo 数据库读取失败")), false);
});

test("Codex 与 OpenCode 坏库扫描会写入数据库警告", async () => {
  const paths = fixture();
  fs.mkdirSync(path.join(paths.codexHome, "sqlite"), { recursive: true });
  fs.writeFileSync(path.join(paths.codexHome, "sqlite", "codex.db"), "坏的 codex 数据库");
  fs.writeFileSync(path.join(paths.opencodeHome, "opencode.db"), "坏的 opencode 数据库");
  const codexWarnings: string[] = [];
  const opencodeWarnings: string[] = [];
  await codexAdapter.scan({ paths, warnings: codexWarnings });
  await opencodeAdapter.scan({ paths, warnings: opencodeWarnings });
  assert.equal(codexWarnings.some((warning) => warning.includes("Codex 辅助数据库读取失败")), true);
  assert.equal(opencodeWarnings.some((warning) => warning.includes("OpenCode 数据库读取失败")), true);
});

test("Antigravity 大小写 UUID 共用索引且磁盘残留删除仍受主库保护", async () => {
  const paths = fixture();
  const upperId = "AAAAAAAA-AAAA-AAAA-AAAA-AAAAAAAAAAAA";
  const lowerId = upperId.toLowerCase();
  const db = createDatabase(path.join(paths.antigravityHome, "conversation_summaries.db"), "CREATE TABLE conversation_summaries (conversation_id TEXT, step_count INTEGER);");
  db.prepare("INSERT INTO conversation_summaries VALUES (?, ?)").run(upperId, 1);
  db.close();
  fs.mkdirSync(path.join(paths.antigravityHome, "brain", lowerId), { recursive: true });
  fs.writeFileSync(path.join(paths.antigravityHome, "brain", lowerId, "payload"), "disk");
  const sessions = await antigravityAdapter.scan({ paths, warnings: [] });
  assert.equal(sessions.some((session) => session.category === "orphan_files"), false);
  assert.ok((sessions.find((session) => session.id === upperId)?.bytes ?? 0) > 0);
  const result = await antigravityAdapter.deleteSessions!([lowerId], {
    paths,
    sessions: [{ id: lowerId, provider: "antigravity", category: "orphan_files", bytes: 1, installed: true, protected: false, protectionReasons: [] }],
  });
  assert.equal((result?.failedIds ?? []).length, 1);
  assert.equal(fs.existsSync(path.join(paths.antigravityHome, "brain", lowerId)), true);
});

test("OpenCode storage 同名 JSON 只产生一条会话并保留一次字节计数", async () => {
  const paths = fixture();
  const id = "duplicate-storage-id";
  fs.mkdirSync(path.join(paths.opencodeHome, "storage", "session", "one"), { recursive: true });
  fs.mkdirSync(path.join(paths.opencodeHome, "storage", "session", "two"), { recursive: true });
  fs.writeFileSync(path.join(paths.opencodeHome, "storage", "session", "one", `${id}.json`), JSON.stringify({ title: "one" }));
  fs.writeFileSync(path.join(paths.opencodeHome, "storage", "session", "two", `${id}.json`), JSON.stringify({ title: "two" }));
  const sessions = await opencodeAdapter.scan({ paths, warnings: [] });
  assert.equal(sessions.filter((session) => session.id === id).length, 1);
});

test("Antigravity dirMetrics 递归计量并跳过软链", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "paseo-antigravity-metrics-"));
  temporaryRoots.push(root);
  fs.mkdirSync(path.join(root, "nested"), { recursive: true });
  fs.writeFileSync(path.join(root, "a"), "1234");
  fs.writeFileSync(path.join(root, "nested", "b"), "123456");
  fs.symlinkSync(path.join(root, "a"), path.join(root, "nested", "link"));
  const metrics = await dirMetrics(root);
  assert.equal(metrics.bytes, 10);
  assert.ok(metrics.newestMtimeMs > 0);
});

test("Codex parseSource 快速拒绝非 JSON 并保留嵌套字段", () => {
  assert.equal(parseSource("exec"), undefined);
  assert.deepEqual(parseSource(" {\"nested\": {\"id\": 1}} "), { nested: { id: 1 } });
  assert.equal(parseSource(42), undefined);
});


test("Antigravity finds unindexed disk residue and counts nested bytes", async () => {
  const paths = fixture();
  const orphanId = "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa";
  const brain = path.join(paths.antigravityHome, "brain", orphanId, "deep", "step.bin");
  fs.mkdirSync(path.dirname(brain), { recursive: true });
  fs.writeFileSync(brain, "1234567");
  fs.mkdirSync(path.join(paths.antigravityHome, "annotations"), { recursive: true });
  fs.writeFileSync(path.join(paths.antigravityHome, "annotations", `${orphanId}.pbtxt`), "abc");
  const old = new Date(Date.now() - 20 * 60_000);
  fs.utimesSync(path.join(paths.antigravityHome, "brain", orphanId), old, old);
  fs.utimesSync(path.join(paths.antigravityHome, "annotations", `${orphanId}.pbtxt`), old, old);
  addAntigravityFixtures(paths);
  const sessions = await antigravityAdapter.scan({ paths, warnings: [] });
  const orphan = sessions.find((session) => session.id === orphanId);
  assert.equal(orphan?.category, "orphan_files");
  assert.equal(orphan?.sourceClient, "磁盘孤儿残留");
  assert.equal(orphan?.bytes, 10);
  assert.equal(orphan?.metadata?.diskOnly, true);
});

test("hasTableWithColumns distinguishes missing tables and columns", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "paseo-schema-"));
  temporaryRoots.push(root);
  const file = path.join(root, "schema.sqlite");
  const database = createDatabase(file, "CREATE TABLE item (value TEXT);");
  assert.equal(hasTableWithColumns(database, "item", ["value"]), true);
  assert.equal(hasTableWithColumns(database, "item", ["id"]), false);
  assert.equal(hasTableWithColumns(database, "missing", ["id"]), false);
  database.close();
});

test("Antigravity missing main table emits no disk orphan and refuses deletion", async () => {
  const paths = fixture();
  const id = "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa";
  createDatabase(path.join(paths.antigravityHome, "conversation_summaries.db"), "").close();
  fs.mkdirSync(path.join(paths.antigravityHome, "brain", id), { recursive: true });
  fs.writeFileSync(path.join(paths.antigravityHome, "brain", id, "x"), "x");
  const warnings: string[] = [];
  const sessions = await antigravityAdapter.scan({ paths, warnings });
  assert.equal(sessions.some((session) => session.category === "orphan_files"), false);
  assert.equal(warnings.some((warning) => warning.includes("缺少")), true);
  const result = await antigravityAdapter.deleteSessions!([id], {
    paths,
    sessions: [{ id, provider: "antigravity", category: "orphan_files", bytes: 1, installed: true, protected: false, protectionReasons: [] }],
  });
  assert.equal((result?.succeededIds ?? []).length, 0);
  assert.equal((result?.failedIds ?? []).length, 1);
  assert.equal(fs.existsSync(path.join(paths.antigravityHome, "brain", id)), true);
});

test("Codex missing threads.id emits no disk orphan and refuses deletion", async () => {
  const paths = fixture();
  const id = "bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb";
  createDatabase(path.join(paths.codexHome, "state_5.sqlite"), "").close();
  fs.mkdirSync(path.join(paths.codexHome, "sessions", "2026"), { recursive: true });
  fs.writeFileSync(path.join(paths.codexHome, "sessions", "2026", `${id}.jsonl`), "disk");
  const warnings: string[] = [];
  const sessions = await codexAdapter.scan({ paths, warnings });
  assert.equal(sessions.some((session) => session.category === "orphan_files"), false);
  assert.equal(warnings.some((warning) => warning.includes("threads.id")), true);
  const result = await codexAdapter.deleteSessions!([id], {
    paths,
    sessions: [{ id, provider: "codex", category: "orphan_files", bytes: 4, installed: true, protected: false, protectionReasons: [] }],
  });
  assert.equal((result?.succeededIds ?? []).length, 0);
  assert.equal((result?.failedIds ?? []).length, 1);
  assert.equal(fs.existsSync(path.join(paths.codexHome, "sessions", "2026", `${id}.jsonl`)), true);
});

test("Codex indexed rollout falls back to archived disk JSONL", async () => {
  const paths = fixture();
  const id = "cccccccc-cccc-cccc-cccc-cccccccccccc";
  const database = createDatabase(path.join(paths.codexHome, "state_5.sqlite"), "CREATE TABLE threads (id TEXT, rollout_path TEXT, archived INTEGER);");
  database.prepare("INSERT INTO threads VALUES (?, ?, ?)").run(id, path.join(paths.codexHome, "gone.jsonl"), 0);
  database.close();
  const file = path.join(paths.codexHome, "archived_sessions", "2026", `rollout-2026-12-26T10-00-00-${id}.jsonl`);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, "archived rollout");
  const sessions = await codexAdapter.scan({ paths, warnings: [] });
  const session = sessions.find((item) => item.id === id);
  assert.equal(session?.category, "standalone_cli");
  assert.equal(session?.archived, true);
  assert.equal(session?.bytes, Buffer.byteLength("archived rollout"));
});

test("Antigravity deep transcript mtime protects an old top-level directory", async () => {
  const paths = fixture();
  const id = "dddddddd-dddd-dddd-dddd-dddddddddddd";
  createDatabase(path.join(paths.antigravityHome, "conversation_summaries.db"), "CREATE TABLE conversation_summaries (conversation_id TEXT);").close();
  const transcript = path.join(paths.antigravityHome, "brain", id, ".system_generated", "logs", "transcript.jsonl");
  fs.mkdirSync(path.dirname(transcript), { recursive: true });
  fs.writeFileSync(transcript, "recent");
  const old = new Date(Date.now() - 30 * 60_000);
  fs.utimesSync(path.join(paths.antigravityHome, "brain", id), old, old);
  const recent = new Date(Date.now() - 60_000);
  fs.utimesSync(transcript, recent, recent);
  const sessions = await antigravityAdapter.scan({ paths, warnings: [] });
  const orphan = sessions.find((session) => session.id === id);
  assert.equal(orphan?.category, "orphan_files");
  assert.equal(orphan?.metadata?.recentActivity, true);
});

test("Codex active turn metadata survives seconds and milliseconds timestamps", async () => {
  const paths = fixture();
  const first = "eeeeeeee-eeee-eeee-eeee-eeeeeeeeeeee";
  const second = "ffffffff-ffff-ffff-ffff-ffffffffffff";
  const database = createDatabase(path.join(paths.codexHome, "state_5.sqlite"), "CREATE TABLE threads (id TEXT, rollout_path TEXT);");
  database.prepare("INSERT INTO threads VALUES (?, ?)").run(first, "");
  database.prepare("INSERT INTO threads VALUES (?, ?)").run(second, "");
  database.close();
  const catalog = createDatabase(path.join(paths.codexHome, "sqlite", "codex.db"), "CREATE TABLE active_chat_turns (thread_id TEXT, observed_at_ms INTEGER);");
  catalog.prepare("INSERT INTO active_chat_turns VALUES (?, ?)").run(first, Math.floor(Date.now() / 1000));
  catalog.prepare("INSERT INTO active_chat_turns VALUES (?, ?)").run(second, Date.now());
  catalog.close();
  const sessions = await codexAdapter.scan({ paths, warnings: [] });
  assert.equal(sessions.find((session) => session.id === first)?.metadata?.activeTurn, true);
  assert.equal(sessions.find((session) => session.id === second)?.metadata?.activeTurn, true);
});

test("Codex deletion runs same-depth sessions with bounded concurrency", async () => {
  const parentId = "11111111-1111-4111-8111-111111111111";
  const childA = "22222222-2222-4222-8222-222222222222";
  const childB = "33333333-3333-4333-8333-333333333333";
  let active = 0;
  let peak = 0;
  const events: string[] = [];
  const result = await codexAdapter.deleteSessions?.([parentId, childA, childB], {
    runner: async (_command, args) => {
      const id = args[2] ?? "";
      active += 1;
      peak = Math.max(peak, active);
      events.push(`start:${id}`);
      await new Promise((resolve) => setTimeout(resolve, 5));
      events.push(`end:${id}`);
      active -= 1;
      return { stdout: "", stderr: "" };
    },
    sessions: [
      { id: parentId, provider: "codex", category: "paseo_archived", bytes: 1, installed: true, protected: false, protectionReasons: [] },
      { id: childA, provider: "codex", category: "native_subagent", parentCliSessionId: parentId, bytes: 1, installed: true, protected: false, protectionReasons: [] },
      { id: childB, provider: "codex", category: "native_subagent", parentCliSessionId: parentId, bytes: 1, installed: true, protected: false, protectionReasons: [] },
    ],
  });

  assert.equal(peak, 2);
  assert.deepEqual(result?.failedIds ?? [], []);
  assert.deepEqual(result?.succeededIds ?? [], [childA, childB, parentId]);
  assert.ok(events.indexOf(`end:${childA}`) < events.indexOf(`start:${parentId}`));
  assert.ok(events.indexOf(`end:${childB}`) < events.indexOf(`start:${parentId}`));
});

test("OpenCode deletion runs same-depth sessions with bounded concurrency", async () => {
  const parentId = "opencode-parent";
  const childA = "opencode-child-a";
  const childB = "opencode-child-b";
  let active = 0;
  let peak = 0;
  const events: string[] = [];
  const result = await opencodeAdapter.deleteSessions?.([parentId, childA, childB], {
    runner: async (_command, args) => {
      const id = args[2] ?? "";
      active += 1;
      peak = Math.max(peak, active);
      events.push(`start:${id}`);
      await new Promise((resolve) => setTimeout(resolve, 5));
      events.push(`end:${id}`);
      active -= 1;
      return { stdout: "", stderr: "" };
    },
    sessions: [
      { id: parentId, provider: "opencode", category: "paseo_archived", bytes: 1, installed: true, protected: false, protectionReasons: [] },
      { id: childA, provider: "opencode", category: "native_subagent", parentCliSessionId: parentId, bytes: 1, installed: true, protected: false, protectionReasons: [] },
      { id: childB, provider: "opencode", category: "native_subagent", parentCliSessionId: parentId, bytes: 1, installed: true, protected: false, protectionReasons: [] },
    ],
  });

  assert.equal(peak, 2);
  assert.deepEqual(result?.failedIds ?? [], []);
  assert.deepEqual(result?.succeededIds ?? [], [childA, childB, parentId]);
  assert.ok(events.indexOf(`end:${childA}`) < events.indexOf(`start:${parentId}`));
  assert.ok(events.indexOf(`end:${childB}`) < events.indexOf(`start:${parentId}`));
});

test("OpenCode aggregates message and part bytes and marks busy sessions", async () => {
  const paths = fixture();
  const database = createDatabase(path.join(paths.opencodeHome, "opencode.db"), "CREATE TABLE session_v2 (id TEXT, time_busy INTEGER, time_idle INTEGER); CREATE TABLE session_message (session_id TEXT, data BLOB); CREATE TABLE session_part (session_id TEXT, data BLOB);");
  database.prepare("INSERT INTO session_v2 VALUES (?, ?, ?)").run("open-bytes", 20, 5);
  database.prepare("INSERT INTO session_message VALUES (?, ?)").run("open-bytes", Buffer.from("1234"));
  database.prepare("INSERT INTO session_part VALUES (?, ?)").run("open-bytes", Buffer.from("567890"));
  database.close();
  const sessions = await opencodeAdapter.scan({ paths, warnings: [] });
  const session = sessions.find((item) => item.id === "open-bytes");
  assert.equal(session?.bytes, 10);
  assert.equal(session?.metadata?.busy, true);
});

test("Claude discovers native subagent headers and removes only empty session directories", async () => {
  const paths = fixture();
  const file = path.join(paths.claudeHome, "projects", "project", "parent", "subagents", "child.jsonl");
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify({ type: "session_meta", payload: { cwd: "/work" } }) + "\n" + JSON.stringify({ type: "user", message: { content: "subtask title" } }));
  const sessions = await claudeAdapter.scan({ paths, warnings: [] });
  const session = sessions[0];
  assert.equal(session?.category, "native_subagent");
  assert.equal(session?.parentCliSessionId, "parent");
  assert.equal(session?.cwd, "/work");
  assert.equal(session?.title, "subtask title");
  const result = await claudeAdapter.deleteSessions?.(["child"], { paths, sessions });
  assert.deepEqual(result?.failedIds, []);
  assert.equal(fs.existsSync(path.join(paths.claudeHome, "projects", "project")), true);
  assert.equal(fs.existsSync(path.join(paths.claudeHome, "projects", "project", "parent")), false);
});

test("Paseo orphan relinking only applies to missing standalone CLI cwd", async () => {
  const paths = fixture();
  const database = createDatabase(path.join(paths.codexHome, "state_5.sqlite"), "CREATE TABLE threads (id TEXT, rollout_path TEXT, source TEXT, cwd TEXT);");
  const missing = path.join(paths.paseoHome, ".paseo", "worktrees", "gone");
  const standaloneRollout = path.join(paths.codexHome, "standalone.jsonl");
  const desktopRollout = path.join(paths.codexHome, "desktop.jsonl");
  const childRollout = path.join(paths.codexHome, "child.jsonl");
  fs.writeFileSync(standaloneRollout, "standalone");
  fs.writeFileSync(desktopRollout, "desktop");
  fs.writeFileSync(childRollout, "child");
  database.prepare("INSERT INTO threads VALUES (?, ?, ?, ?)").run("standalone", standaloneRollout, "exec", missing);
  database.prepare("INSERT INTO threads VALUES (?, ?, ?, ?)").run("desktop", desktopRollout, "vscode", missing);
  database.prepare("INSERT INTO threads VALUES (?, ?, ?, ?)").run("child", childRollout, "thread_spawn", missing);
  database.close();
  clearScanCache();
  const snapshot = await scanSessions({ paths, forceRefresh: true, listProcesses: () => "" });
  assert.equal(snapshot.cliSessions.find((session) => session.id === "standalone")?.category, "paseo_orphan");
  assert.notEqual(snapshot.cliSessions.find((session) => session.id === "desktop")?.category, "paseo_orphan");
  assert.notEqual(snapshot.cliSessions.find((session) => session.id === "child")?.category, "paseo_orphan");
});

test("Antigravity immutable WAL fallback keeps rows and suppresses disk orphans", async () => {
  const paths = fixture();
  const id = "12121212-1212-1212-1212-121212121212";
  const database = createDatabase(path.join(paths.antigravityHome, "conversation_summaries.db"), "CREATE TABLE conversation_summaries (conversation_id TEXT, step_count INTEGER);");
  database.prepare("INSERT INTO conversation_summaries VALUES (?, ?)").run(id, 0);
  database.close();
  const orphanId = "13131313-1313-1313-1313-131313131313";
  fs.mkdirSync(path.join(paths.antigravityHome, "brain", orphanId), { recursive: true });
  fs.writeFileSync(path.join(paths.antigravityHome, "brain", orphanId, "x"), "x");
  const prototype = DatabaseSync.prototype as unknown as { prepare: (...args: unknown[]) => unknown };
  const originalPrepare = prototype.prepare;
  let injected = false;
  prototype.prepare = function(this: unknown, ...args: unknown[]): unknown {
    if (!injected) {
      injected = true;
      throw { errcode: 264 };
    }
    return originalPrepare.apply(this, args);
  };
  try {
    const warnings: string[] = [];
    const sessions = await antigravityAdapter.scan({ paths, warnings });
    const retained = sessions.find((session) => session.id === id);
    assert.equal(retained?.category, "standalone_cli");
    assert.equal(sessions.some((session) => session.id === orphanId), false);
    assert.equal(warnings.some((warning) => warning.includes("WAL 回退")), true);
  } finally {
    prototype.prepare = originalPrepare;
  }
});

test("Antigravity disk cleanup rejects a symlink before removing the brain directory", async () => {
  const paths = fixture();
  const id = "14141414-1414-1414-1414-141414141414";
  createDatabase(path.join(paths.antigravityHome, "conversation_summaries.db"), "CREATE TABLE conversation_summaries (conversation_id TEXT);").close();
  fs.mkdirSync(path.join(paths.antigravityHome, "brain", id), { recursive: true });
  fs.mkdirSync(path.join(paths.antigravityHome, "annotations"), { recursive: true });
  const outside = path.join(paths.antigravityHome, "outside.pbtxt");
  fs.writeFileSync(outside, "outside");
  fs.symlinkSync(outside, path.join(paths.antigravityHome, "annotations", `${id}.pbtxt`));
  const result = await antigravityAdapter.deleteSessions!([id], {
    paths,
    sessions: [{ id, provider: "antigravity", category: "orphan_files", bytes: 1, installed: true, protected: false, protectionReasons: [] }],
  });
  assert.equal((result?.succeededIds ?? []).length, 0);
  assert.equal(fs.existsSync(path.join(paths.antigravityHome, "brain", id)), true);
  assert.equal((result?.failedIds?.[0]?.error ?? "").includes(paths.antigravityHome), false);
});

test("Antigravity deletion succeeds when its home disappeared after the CLI command", async () => {
  const paths = fixture();
  fs.rmSync(paths.antigravityHome, { recursive: true, force: true });
  const calls: string[] = [];
  const result = await antigravityAdapter.deleteSessions!(["15151515-1515-1515-1515-151515151515"], {
    paths,
    sessions: [{ id: "15151515-1515-1515-1515-151515151515", provider: "antigravity", category: "standalone_cli", bytes: 1, installed: true, protected: false, protectionReasons: [] }],
    runner: async (_command, args) => { calls.push(...args); return { stdout: "", stderr: "" }; },
  });
  assert.deepEqual(result?.failedIds ?? [], []);
  assert.deepEqual(result?.succeededIds ?? [], ["15151515-1515-1515-1515-151515151515"]);
  assert.equal(calls[0], "conversations");
});

test("Codex disk cleanup rejects a symlink home without exposing its path", async () => {
  const paths = fixture();
  const id = "16161616-1616-1616-1616-161616161616";
  const outside = path.join(path.dirname(paths.codexHome), "codex-outside");
  fs.mkdirSync(outside, { recursive: true });
  fs.rmSync(paths.codexHome, { recursive: true, force: true });
  fs.symlinkSync(outside, paths.codexHome, "dir");
  const result = await codexAdapter.deleteSessions!([id], {
    paths,
    sessions: [{ id, provider: "codex", category: "orphan_files", bytes: 1, installed: true, protected: false, protectionReasons: [] }],
  });
  assert.equal((result?.succeededIds ?? []).length, 0);
  assert.equal((result?.failedIds?.[0]?.error ?? "").includes(paths.codexHome), false);
});

test("Codex ignores stale local_thread_catalog-only rows while enriching indexed and disk-orphan sessions", async () => {
  const paths = fixture();
  const indexedId = "12121212-1212-4121-8121-121212121212";
  const stateGhostId = "13131313-1313-4131-8131-131313131313";
  const diskOrphanId = "23232323-2323-4232-8232-232323232323";
  const staleCatalogId = "34343434-3434-4343-8343-343434343434";
  const remoteCatalogId = "45454545-4545-4454-8454-454545454545";

  const stateDb = createDatabase(
    path.join(paths.codexHome, "state_5.sqlite"),
    "CREATE TABLE threads (id TEXT, rollout_path TEXT, archived INTEGER);",
  );
  const indexedFile = path.join(paths.codexHome, "sessions", `rollout-2026-12-26T10-00-00-${indexedId}.jsonl`);
  fs.mkdirSync(path.dirname(indexedFile), { recursive: true });
  fs.writeFileSync(indexedFile, "{}");
  stateDb.prepare("INSERT INTO threads VALUES (?, ?, ?)").run(indexedId, indexedFile, 0);
  stateDb.prepare("INSERT INTO threads VALUES (?, ?, ?)").run(stateGhostId, path.join(paths.codexHome, "sessions", "missing.jsonl"), 0);
  stateDb.close();

  const orphanFile = path.join(paths.codexHome, "sessions", `rollout-2026-12-26T10-05-00-${diskOrphanId}.jsonl`);
  fs.writeFileSync(orphanFile, "{}");

  const catalogDb = createDatabase(
    path.join(paths.codexHome, "sqlite", "codex.db"),
    "CREATE TABLE local_thread_catalog (host_id TEXT, thread_id TEXT, display_title TEXT, cwd TEXT, source_kind TEXT, missing_candidate INTEGER);",
  );
  catalogDb.prepare("INSERT INTO local_thread_catalog VALUES (?, ?, ?, ?, ?, ?)").run("local", indexedId, "Indexed Title", "/work/indexed", "vscode", 0);
  catalogDb.prepare("INSERT INTO local_thread_catalog VALUES (?, ?, ?, ?, ?, ?)").run("chatgpt:remote", indexedId, "Remote Override Should Be Ignored", "/remote", "vscode", 0);
  catalogDb.prepare("INSERT INTO local_thread_catalog VALUES (?, ?, ?, ?, ?, ?)").run("local", diskOrphanId, "Orphan Title", "/work/orphan", "vscode", 1);
  catalogDb.prepare("INSERT INTO local_thread_catalog VALUES (?, ?, ?, ?, ?, ?)").run("local", staleCatalogId, "Stale Deleted Chat", "/work/stale", "vscode", 1);
  catalogDb.prepare("INSERT INTO local_thread_catalog VALUES (?, ?, ?, ?, ?, ?)").run("chatgpt:remote", remoteCatalogId, "Remote Cloud Chat", "/remote/cloud", "vscode", 0);
  catalogDb.close();

  const sessions = await codexAdapter.scan({ paths, warnings: [] });
  assert.deepEqual(
    sessions.map((item) => item.id).sort(),
    [indexedId, stateGhostId, diskOrphanId].sort(),
  );
  const indexed = sessions.find((item) => item.id === indexedId);
  assert.equal(indexed?.title, "Indexed Title");
  assert.equal(indexed?.sourceClient, "VS Code / IDE");
  const stateGhost = sessions.find((item) => item.id === stateGhostId);
  assert.equal(stateGhost?.category, "ghost_record");
  const orphan = sessions.find((item) => item.id === diskOrphanId);
  assert.equal(orphan?.category, "orphan_files");
  assert.equal(orphan?.title, "Orphan Title");
  assert.equal(orphan?.cwd, "/work/orphan");
  assert.equal(orphan?.sourceClient, "VS Code / IDE");
  assert.equal(orphan?.metadata?.diskOnly, true);
});
