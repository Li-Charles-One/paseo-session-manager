import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
  CleanupPreviewSchema,
  CleanupResultSchema,
  SessionInventorySnapshotSchema,
  type SessionInventorySnapshot,
} from "../shared/session-contracts";
import { previewCleanup, executeCleanup } from "../server/cleanup-engine";
import {
  dirBytes,
  antigravityAdapter,
} from "../server/adapters/antigravity";
import { invalidateScanCache, scanSessions } from "../server/scanner";
import { createProtectionEvaluator } from "../server/protection";
import type { ScanPaths } from "../server/adapters/types";

function largeSnapshot(): SessionInventorySnapshot {
  const paseoAgents = Array.from({ length: 600 }, (_, index) => ({
    id: `agent-${index}`,
    provider: "codex",
    cliSessionId: `cli-${index}`,
    ...(index < 300 ? {} : { archivedAt: "2024-01-01T00:00:00.000Z" }),
    protected: false,
    protectionReasons: [],
    bytes: 10,
  }));
  const cliSessions = Array.from({ length: 900 }, (_, index) => ({
    id: `cli-${index}`,
    provider: "codex" as const,
    category: index < 600 ? "paseo_archived" as const : "standalone_cli" as const,
    ...(index < 600 ? { paseoAgentId: `agent-${index}` } : {}),
    bytes: 5,
    installed: true,
    protected: false,
    protectionReasons: [],
  }));
  const tree = {
    rootAgentId: "agent-0",
    agentIds: paseoAgents.map((agent) => agent.id),
    archivedChildCount: 300,
    activeChildCount: 299,
    cliBytes: 0,
  };
  return SessionInventorySnapshotSchema.parse({
    generatedAt: new Date().toISOString(),
    paseoAgents,
    paseoRootTrees: [tree],
    cliSessions,
    runningProcesses: [],
    providers: [],
    summary: {
      activePaseoCount: 300,
      archivedPaseoCount: 300,
      paseoRootTreeCount: 1,
      cleanableArchivedBytes: 0,
      cliJunkCount: 0,
      cliJunkBytes: 0,
      standaloneCliCount: 300,
      standaloneCliBytes: 1500,
      totalReclaimableCount: 0,
      totalReclaimableBytes: 0,
      paseoDbBytes: 0,
      totalCliDiskBytes: 4500,
    },
    warnings: [],
    installed: {
      antigravity: false,
      codex: true,
      opencode: false,
      claude: false,
    },
  });
}

function scanPaths(root: string): ScanPaths {
  return {
    paseoHome: path.join(root, "paseo"),
    antigravityHome: path.join(root, "antigravity"),
    codexHome: path.join(root, "codex"),
    opencodeHome: path.join(root, "opencode"),
    claudeHome: path.join(root, "claude"),
  };
}

test("600 Paseo and 900 CLI selection stays exact and schema-valid", async () => {
  const snapshot = largeSnapshot();
  let calls = 0;
  const first = await previewCleanup(
    {
      preset: "archived_paseo",
      cascadeDeleteCli: true,
      includeNativeSubagents: true,
    },
    {
      callerEnv: {},
      scan: async (options) => {
        calls += 1;
        assert.equal(options.forceRefresh, false);
        return snapshot;
      },
    },
  );
  const second = await previewCleanup(
    {
      preset: "archived_paseo",
      cascadeDeleteCli: true,
      includeNativeSubagents: true,
    },
    {
      callerEnv: {},
      forceRefresh: true,
      scan: async (options) => {
        calls += 1;
        assert.equal(options.forceRefresh, true);
        return snapshot;
      },
    },
  );
  assert.equal(first.paseoTargets.length, 300);
  assert.equal(first.cliTargets.length, 300);
  assert.equal(first.estimatedReclaimBytes, 4500);
  assert.equal(second.totalTargetCount, 600);
  assert.equal(calls, 2);
  assert.doesNotThrow(() => CleanupPreviewSchema.parse(first));
  assert.doesNotThrow(() => SessionInventorySnapshotSchema.parse(snapshot));
});

test("Scanner handles 600 Paseo files and 900 CLI rows", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "paseo-scale-"));
  const paths = scanPaths(root);
  try {
    fs.mkdirSync(path.join(paths.paseoHome, "agents", "work"), { recursive: true });
    for (let index = 0; index < 600; index += 1) {
      fs.writeFileSync(
        path.join(paths.paseoHome, "agents", "work", `agent-${index}.json`),
        JSON.stringify({
          id: `agent-${index}`,
          provider: "codex",
          archivedAt: "2024-01-01T00:00:00.000Z",
          persistence: { sessionId: `cli-${index}` },
        }),
      );
    }
    fs.mkdirSync(paths.codexHome, { recursive: true });
    const database = new DatabaseSync(path.join(paths.codexHome, "state_5.sqlite"));
    database.exec(`CREATE TABLE threads (
      id TEXT, rollout_path TEXT, created_at INTEGER, updated_at INTEGER,
      archived_at INTEGER, archived INTEGER, source TEXT, title TEXT,
      cwd TEXT, model TEXT, tokens_used INTEGER
    )`);
    const insert = database.prepare(
      "INSERT INTO threads VALUES (?, NULL, ?, ?, NULL, 1, 'exec', ?, '/work', 'model', 1)",
    );
    for (let index = 0; index < 900; index += 1) {
      insert.run(`cli-${index}`, 1700000000, 1700000000, `CLI ${index}`);
    }
    database.close();

    const snapshot = await scanSessions({
      paths,
      forceRefresh: true,
      callerEnv: {},
      listProcesses: () => "",
    });
    assert.equal(snapshot.paseoAgents.length, 600);
    assert.equal(snapshot.cliSessions.length, 900);
    assert.notStrictEqual(snapshot.paseoAgents[0].protectionReasons, snapshot.paseoAgents[1].protectionReasons);
    assert.notStrictEqual(snapshot.cliSessions[0].protectionReasons, snapshot.cliSessions[1].protectionReasons);
    assert.doesNotThrow(() => SessionInventorySnapshotSchema.parse(snapshot));
    const preview = await previewCleanup(
      { preset: "archived_paseo", cascadeDeleteCli: false, includeNativeSubagents: false },
      { paths, callerEnv: {} },
    );
    assert.equal(preview.paseoTargets.length, 600);
    assert.equal(preview.cliTargets.length, 0);
    assert.doesNotThrow(() => CleanupPreviewSchema.parse(preview));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("Antigravity dirBytes refreshes nested growth and compact release", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "paseo-dir-cache-"));
  try {
    const nested = path.join(root, "brain", "session", "nested");
    const file = path.join(nested, "payload");
    fs.mkdirSync(nested, { recursive: true });
    fs.writeFileSync(file, "1234");
    assert.equal(await dirBytes(path.join(root, "brain", "session")), 4);
    fs.writeFileSync(file, "123456789");
    assert.equal(await dirBytes(path.join(root, "brain", "session")), 9);

    const result = await antigravityAdapter.compactSessions?.(["session"], {
      paths: { antigravityHome: root },
      runner: async () => {
        fs.writeFileSync(file, "12");
        return { stdout: "", stderr: "" };
      },
    });
    assert.equal(result?.reclaimedBytes, 7);

    const paths = scanPaths(root);
    Object.values(paths).forEach((directory) => fs.mkdirSync(directory, { recursive: true }));
    for (let index = 0; index < 50; index += 1) {
      await scanSessions({ paths, forceRefresh: true, callerEnv: {}, listProcesses: () => "" });
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("Concurrent scans coalesce and old generations cannot populate cache", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "paseo-scan-race-"));
  const paths = scanPaths(root);
  Object.values(paths).forEach((directory) => fs.mkdirSync(directory, { recursive: true }));
  let entered!: () => void;
  let release!: () => void;
  const enteredPromise = new Promise<void>((resolve) => { entered = resolve; });
  const releasePromise = new Promise<void>((resolve) => { release = resolve; });
  let processCalls = 0;
  invalidateScanCache();
  const first = scanSessions({
    paths,
    forceRefresh: true,
    callerEnv: {},
    listProcesses: async () => {
      processCalls += 1;
      entered();
      await releasePromise;
      return "";
    },
  });
  await enteredPromise;
  const joined = scanSessions({ paths, callerEnv: {}, listProcesses: () => "" });
  invalidateScanCache();
  release();
  const firstSnapshot = await first;
  const joinedSnapshot = await joined;
  assert.notStrictEqual(firstSnapshot, joinedSnapshot);
  const refreshed = await scanSessions({ paths, callerEnv: {}, listProcesses: () => "" });
  assert.notStrictEqual(refreshed, firstSnapshot);
  assert.equal(processCalls, 2);
  fs.rmSync(root, { recursive: true, force: true });
});

test("The same listProcesses reference coalesces and reuses its cache entry", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "paseo-scan-same-lister-"));
  const paths = scanPaths(root);
  Object.values(paths).forEach((directory) => fs.mkdirSync(directory, { recursive: true }));
  let entered!: () => void;
  let release!: () => void;
  const enteredPromise = new Promise<void>((resolve) => { entered = resolve; });
  const releasePromise = new Promise<void>((resolve) => { release = resolve; });
  let processCalls = 0;
  const listProcesses = async () => {
    processCalls += 1;
    entered();
    await releasePromise;
    return "";
  };
  try {
    invalidateScanCache();
    const first = scanSessions({ paths, callerEnv: {}, listProcesses });
    await enteredPromise;
    const joined = scanSessions({ paths, callerEnv: {}, listProcesses });
    release();
    const [firstSnapshot, joinedSnapshot] = await Promise.all([first, joined]);
    assert.equal(processCalls, 1);
    assert.strictEqual(joinedSnapshot, firstSnapshot);
    const cached = await scanSessions({ paths, callerEnv: {}, listProcesses });
    assert.strictEqual(cached, firstSnapshot);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("Different listProcesses references use isolated cache entries", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "paseo-scan-different-listers-"));
  const paths = scanPaths(root);
  Object.values(paths).forEach((directory) => fs.mkdirSync(directory, { recursive: true }));
  let firstCalls = 0;
  let secondCalls = 0;
  const firstLister = async () => {
    firstCalls += 1;
    return "";
  };
  const secondLister = async () => {
    secondCalls += 1;
    return "";
  };
  try {
    invalidateScanCache();
    const first = await scanSessions({ paths, callerEnv: {}, listProcesses: firstLister });
    const second = await scanSessions({ paths, callerEnv: {}, listProcesses: secondLister });
    assert.equal(firstCalls, 1);
    assert.equal(secondCalls, 1);
    assert.notStrictEqual(second, first);
    const firstAgain = await scanSessions({ paths, callerEnv: {}, listProcesses: firstLister });
    assert.equal(firstCalls, 2);
    assert.notStrictEqual(firstAgain, first);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("A ttl-zero scan does not disturb a publishable scan in flight", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "paseo-scan-ttl-zero-"));
  const paths = scanPaths(root);
  Object.values(paths).forEach((directory) => fs.mkdirSync(directory, { recursive: true }));
  let entered!: () => void;
  let release!: () => void;
  const enteredPromise = new Promise<void>((resolve) => { entered = resolve; });
  const releasePromise = new Promise<void>((resolve) => { release = resolve; });
  let processCalls = 0;
  const listProcesses = async () => {
    processCalls += 1;
    if (processCalls === 1) {
      entered();
      await releasePromise;
    }
    return "";
  };
  try {
    invalidateScanCache();
    const normal = scanSessions({ paths, callerEnv: {}, listProcesses });
    await enteredPromise;
    const uncached = scanSessions({
      paths,
      callerEnv: {},
      listProcesses,
      cacheTtlMs: 0,
    });
    const joined = scanSessions({ paths, callerEnv: {}, listProcesses });
    const uncachedSnapshot = await uncached;
    release();
    const [normalSnapshot, joinedSnapshot] = await Promise.all([normal, joined]);
    assert.equal(processCalls, 2);
    assert.notStrictEqual(uncachedSnapshot, normalSnapshot);
    assert.strictEqual(joinedSnapshot, normalSnapshot);
    assert.strictEqual(
      await scanSessions({ paths, callerEnv: {}, listProcesses }),
      normalSnapshot,
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("A force refresh publishes for same-generation joins and retries after invalidation", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "paseo-scan-force-refresh-"));
  const paths = scanPaths(root);
  Object.values(paths).forEach((directory) => fs.mkdirSync(directory, { recursive: true }));
  let entered!: () => void;
  let release!: () => void;
  const enteredPromise = new Promise<void>((resolve) => { entered = resolve; });
  const releasePromise = new Promise<void>((resolve) => { release = resolve; });
  let processCalls = 0;
  const listProcesses = async () => {
    processCalls += 1;
    if (processCalls === 1) {
      entered();
      await releasePromise;
    }
    return "";
  };
  try {
    invalidateScanCache();
    const force = scanSessions({ paths, forceRefresh: true, callerEnv: {}, listProcesses });
    await enteredPromise;
    const joined = scanSessions({ paths, callerEnv: {}, listProcesses });
    release();
    const [forceSnapshot, joinedSnapshot] = await Promise.all([force, joined]);
    assert.equal(processCalls, 1);
    assert.strictEqual(joinedSnapshot, forceSnapshot);

    invalidateScanCache();
    let staleEntered!: () => void;
    let staleRelease!: () => void;
    const staleEnteredPromise = new Promise<void>((resolve) => { staleEntered = resolve; });
    const staleReleasePromise = new Promise<void>((resolve) => { staleRelease = resolve; });
    processCalls = 0;
    const retryLister = async () => {
      processCalls += 1;
      if (processCalls === 1) {
        staleEntered();
        await staleReleasePromise;
      }
      return "";
    };
    const staleForce = scanSessions({
      paths,
      forceRefresh: true,
      callerEnv: {},
      listProcesses: retryLister,
    });
    await staleEnteredPromise;
    invalidateScanCache();
    staleRelease();
    const retried = await staleForce;
    assert.equal(processCalls, 2);
    assert.strictEqual(
      await scanSessions({ paths, callerEnv: {}, listProcesses: retryLister }),
      retried,
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("Concurrent force refreshes share one scan", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "paseo-scan-force-join-"));
  const paths = scanPaths(root);
  Object.values(paths).forEach((directory) => fs.mkdirSync(directory, { recursive: true }));
  let entered!: () => void;
  let release!: () => void;
  const enteredPromise = new Promise<void>((resolve) => { entered = resolve; });
  const releasePromise = new Promise<void>((resolve) => { release = resolve; });
  let processCalls = 0;
  const listProcesses = async () => {
    processCalls += 1;
    entered();
    await releasePromise;
    return "";
  };
  try {
    invalidateScanCache();
    const first = scanSessions({ paths, forceRefresh: true, callerEnv: {}, listProcesses });
    await enteredPromise;
    const second = scanSessions({ paths, forceRefresh: true, callerEnv: {}, listProcesses });
    release();
    const [firstSnapshot, secondSnapshot] = await Promise.all([first, second]);
    assert.equal(processCalls, 1);
    assert.strictEqual(secondSnapshot, firstSnapshot);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("Cleanup write lock serializes work and releases after an exception", async () => {
  const snapshot = SessionInventorySnapshotSchema.parse({
    ...largeSnapshot(),
    paseoAgents: [{ id: "lock-agent", archivedAt: "2024-01-01T00:00:00.000Z", bytes: 1 }],
    paseoRootTrees: [{ rootAgentId: "lock-agent", agentIds: ["lock-agent"], archivedChildCount: 0, activeChildCount: 0, cliBytes: 0 }],
    cliSessions: [],
  });
  let active = 0;
  let maximum = 0;
  const runner = async () => {
    active += 1;
    maximum = Math.max(maximum, active);
    await new Promise((resolve) => setTimeout(resolve, 5));
    active -= 1;
    return { stdout: "", stderr: "" };
  };
  const deps = {
    callerEnv: {},
    scan: async () => snapshot,
    runner,
  };
  const [first, second] = await Promise.all([
    executeCleanup({ preset: "archived_paseo", cascadeDeleteCli: false, includeNativeSubagents: false, confirm: true }, deps),
    executeCleanup({ preset: "archived_paseo", cascadeDeleteCli: false, includeNativeSubagents: false, confirm: true }, deps),
  ]);
  assert.equal(maximum, 1);
  assert.doesNotThrow(() => CleanupResultSchema.parse(first));
  assert.doesNotThrow(() => CleanupResultSchema.parse(second));

  let shouldThrow = true;
  const failingDeps = {
    ...deps,
    scan: async () => {
      if (shouldThrow) {
        shouldThrow = false;
        throw new Error("synthetic scan failure");
      }
      return snapshot;
    },
  };
  await assert.rejects(
    executeCleanup({ preset: "archived_paseo", cascadeDeleteCli: false, includeNativeSubagents: false, confirm: true }, failingDeps),
  );
  await executeCleanup(
    { preset: "archived_paseo", cascadeDeleteCli: false, includeNativeSubagents: false, confirm: true },
    failingDeps,
  );
});

test("Corrupt JSON, missing tables and missing directories produce warnings without a crash", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "paseo-corrupt-"));
  const paths = scanPaths(root);
  fs.mkdirSync(path.join(paths.paseoHome, "agents"), { recursive: true });
  fs.writeFileSync(path.join(paths.paseoHome, "agents", "broken.json"), "{broken");
  const snapshot = await scanSessions({ paths, forceRefresh: true, callerEnv: {}, listProcesses: () => "" });
  assert.ok(snapshot.warnings.some((warning) => warning.includes("Agent")));
  assert.doesNotThrow(() => SessionInventorySnapshotSchema.parse(snapshot));
  fs.rmSync(root, { recursive: true, force: true });
});

test("大规模未保护节点复用冻结评估结果且不共享可变原因数组", () => {
  const snapshot = largeSnapshot();
  const evaluator = createProtectionEvaluator(snapshot, { callerEnv: {} });
  const first = evaluator.paseoAgent(snapshot.paseoAgents[300]);
  const second = evaluator.paseoAgent(snapshot.paseoAgents[301]);
  assert.strictEqual(first, second);
  assert.equal(Object.isFrozen(first), true);
  assert.equal(Object.isFrozen(first.reasons), true);
  assert.equal(first.protected, false);
  assert.deepEqual(first.reasons, []);
});
