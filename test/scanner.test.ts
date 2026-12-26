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
import { inspectProcesses } from "../server/process-inspector";
import { extractCliSessionId } from "../server/paseo-scanner";
import { scanSessions, clearScanCache } from "../server/scanner";
import {
  hasTable,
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
  " 12 1 00:10 42 /Users/huajin/.local/bin/agy acp PASEO_AGENT_ID=\"process-agent\"",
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

  assert.equal(snapshot.summary.cliJunkCount, 3);
  assert.ok(snapshot.summary.standaloneCliCount >= 1);
  assert.ok(snapshot.summary.totalReclaimableCount < snapshot.cliSessions.length);
  assert.ok(snapshot.summary.totalReclaimableBytes >= snapshot.summary.cliJunkBytes);
  assert.ok(snapshot.summary.cleanableArchivedBytes <= snapshot.summary.totalReclaimableBytes);
  assert.ok(snapshot.summary.totalReclaimableCount >= snapshot.summary.cliJunkCount);
  assert.equal(snapshot.summary.cleanableArchivedBytes, 46);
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
