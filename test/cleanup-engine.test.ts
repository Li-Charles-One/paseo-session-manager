import test, { after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { PluginServerContext } from "@getpaseo/plugin/server";
import { DatabaseSync } from "node:sqlite";
import {
  SessionInventorySnapshotSchema,
  type CliSession,
  type PaseoAgent,
  type SessionInventorySnapshot,
} from "../shared/session-contracts";
import contribute from "../index.server";
import {
  executeCleanup,
  previewCleanup,
  runCliSessionAction,
  runPaseoSessionAction,
} from "../server/cleanup-engine";
import {
  assertSafeSessionId,
  defaultCommandRunner,
  invokeCommand,
  resolveBinary,
  type CommandRunnerFunction,
} from "../server/cli-runner";
import { antigravityAdapter } from "../server/adapters/antigravity";
import { claudeAdapter } from "../server/adapters/claude";
import { codexAdapter } from "../server/adapters/codex";
import { opencodeAdapter } from "../server/adapters/opencode";
import { createProtectionEvaluator } from "../server/protection";
import {
  scanSessions,
  clearScanCache,
  invalidateScanCache,
} from "../server/scanner";

const temporaryRoots: string[] = [];

after(() => {
  for (const root of temporaryRoots) {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

interface FixturePaths {
  paseoHome: string;
  antigravityHome: string;
  codexHome: string;
  opencodeHome: string;
  claudeHome: string;
}

function fixturePaths(): FixturePaths {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "paseo-cleanup-"));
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

function writeAgent(
  paths: FixturePaths,
  id: string,
  value: Record<string, unknown>,
): void {
  const file = path.join(paths.paseoHome, "agents", "work", `${id}.json`);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify({ id, ...value }));
}

function createCodexDatabase(paths: FixturePaths): void {
  const databasePath = path.join(paths.codexHome, "state_5.sqlite");
  const database = new DatabaseSync(databasePath);
  database.exec(`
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
  `);
  const rollout = path.join(paths.codexHome, "archived.jsonl");
  fs.writeFileSync(rollout, "archived rollout");
  const insert = database.prepare(
    "INSERT INTO threads VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
  );
  insert.run(
    "11111111-1111-1111-1111-111111111111",
    rollout,
    1700000000,
    1700000100,
    1700000200,
    1,
    "exec",
    "Archived",
    "/work",
    "gpt",
    1,
  );
  insert.run(
    "22222222-2222-2222-2222-222222222222",
    rollout,
    1700000000,
    1700000100,
    null,
    0,
    "exec",
    "Active",
    "/work",
    "gpt",
    1,
  );
  database.close();
}

function makeRealSqliteFixture(): FixturePaths {
  const paths = fixturePaths();
  writeAgent(paths, "archived-agent", {
    provider: "codex",
    archivedAt: "2024-01-01T00:00:00.000Z",
    persistence: {
      sessionId: "11111111-1111-1111-1111-111111111111",
    },
  });
  writeAgent(paths, "active-agent", {
    provider: "codex",
    lastStatus: "running",
    persistence: {
      sessionId: "22222222-2222-2222-2222-222222222222",
    },
  });
  createCodexDatabase(paths);
  fs.mkdirSync(path.join(paths.claudeHome, "projects"), { recursive: true });
  return paths;
}

function paseoAgent(
  id: string,
  overrides: Partial<PaseoAgent> = {},
): PaseoAgent {
  return {
    id,
    provider: "antigravity",
    archivedAt: "2024-01-01T00:00:00.000Z",
    cliSessionId: `agy-${id}`,
    waitingOnCount: 0,
    nativeSubagentCount: 0,
    children: [],
    protected: false,
    protectionReasons: [],
    bytes: 10,
    ...overrides,
  };
}

function cliSession(
  id: string,
  overrides: Partial<CliSession> = {},
): CliSession {
  return {
    id,
    provider: "antigravity",
    category: "paseo_archived",
    paseoAgentId: id.startsWith("agy-") ? id.slice(4) : undefined,
    bytes: 20,
    installed: true,
    protected: false,
    protectionReasons: [],
    ...overrides,
  };
}

function snapshot(
  agents: PaseoAgent[],
  sessions: CliSession[],
): SessionInventorySnapshot {
  const byId = new Map(agents.map((agent) => [agent.id, agent]));
  const rootAgentId = (agent: PaseoAgent): string => {
    const visited = new Set<string>();
    let current = agent;
    while (
      current.parentAgentId &&
      byId.has(current.parentAgentId) &&
      !visited.has(current.id)
    ) {
      visited.add(current.id);
      current = byId.get(current.parentAgentId) as PaseoAgent;
    }
    return current.id;
  };
  const trees = [...new Set(agents.map(rootAgentId))].map((rootId) => {
    const treeAgents = agents.filter((agent) => rootAgentId(agent) === rootId);
    return {
      rootAgentId: rootId,
      agentIds: treeAgents.map((agent) => agent.id),
      archivedChildCount: treeAgents.slice(1).filter((agent) => Boolean(agent.archivedAt)).length,
      activeChildCount: treeAgents.slice(1).filter((agent) => !agent.archivedAt || agent.lastStatus === "running" || agent.lastStatus === "initializing").length,
      cliBytes: sessions.reduce((sum, item) => sum + item.bytes, 0),
    };
  });
  return SessionInventorySnapshotSchema.parse({
    generatedAt: new Date().toISOString(),
    paseoAgents: agents,
    paseoRootTrees: trees,
    cliSessions: sessions,
    runningProcesses: [],
    providers: [],
    summary: {
      activePaseoCount: agents.filter((agent) => !agent.archivedAt).length,
      archivedPaseoCount: agents.filter((agent) => Boolean(agent.archivedAt)).length,
      paseoRootTreeCount: trees.length,
      cleanableArchivedBytes: 0,
      cliJunkCount: 0,
      cliJunkBytes: 0,
      standaloneCliCount: 0,
      standaloneCliBytes: 0,
      totalReclaimableCount: 0,
      totalReclaimableBytes: 0,
      paseoDbBytes: 0,
      totalCliDiskBytes: sessions.reduce((sum, item) => sum + item.bytes, 0),
    },
    warnings: [],
    installed: {
      antigravity: true,
      codex: true,
      opencode: true,
      claude: true,
    },
  });
}

function depsFor(
  current: SessionInventorySnapshot | (() => SessionInventorySnapshot),
  calls: string[],
  failures: Set<string> = new Set(),
) {
  const runner: CommandRunnerFunction = async (command, args) => {
    calls.push(`${command} ${args.join(" ")}`);
    const key = `${command}:${args.join(":")}`;
    if (failures.has(key)) {
      throw new Error(`故障注入 ${key}`);
    }
    return { stdout: "", stderr: "" };
  };
  return {
    callerEnv: {},
    runner,
    scan: async () => typeof current === "function" ? current() : current,
  };
}

test("真实 SQLite 扫描供预演使用且只选已归档 Paseo", async () => {
  const paths = makeRealSqliteFixture();
  clearScanCache();
  const scanned = await scanSessions({
    forceRefresh: true,
    paths,
    callerEnv: {},
    listProcesses: () => "ps output",
  });
  assert.equal(scanned.paseoAgents.length, 2);
  assert.equal(scanned.cliSessions.length, 2);
  const preview = await previewCleanup(
    {
      preset: "archived_paseo",
      cascadeDeleteCli: true,
      includeNativeSubagents: true,
    },
    {
      paths,
      callerEnv: {},
      scan: async (options) =>
        scanSessions({
          ...options,
          paths,
          callerEnv: {},
          listProcesses: () => "ps output",
        }),
    },
  );
  assert.deepEqual(preview.paseoTargets.map((item) => item.id), ["archived-agent"]);
  assert.deepEqual(
    preview.cliTargets.map((item) => item.id),
    ["11111111-1111-1111-1111-111111111111"],
  );
});

test("五种 preset 去重体积并保护活跃树与 CLI", async () => {
  const archived = paseoAgent("archived");
  const active = paseoAgent("active", {
    archivedAt: undefined,
    lastStatus: "running",
    cliSessionId: "agy-active",
  });
  const child = paseoAgent("child", {
    parentAgentId: "active",
    cliSessionId: "agy-child",
  });
  const sessions = [
    cliSession("agy-archived", { bytes: 100 }),
    cliSession("agy-active", {
      category: "paseo_active",
      paseoAgentId: "active",
      protected: true,
      protectionReasons: ["active_paseo_agent"],
      bytes: 80,
    }),
    cliSession("agy-child", {
      category: "native_subagent",
      parentCliSessionId: "agy-active",
      paseoAgentId: "child",
      bytes: 40,
    }),
    cliSession("junk", {
      category: "empty_shell",
      paseoAgentId: undefined,
      bytes: 30,
    }),
    cliSession("orphan", {
      category: "native_subagent",
      paseoAgentId: undefined,
      bytes: 50,
    }),
    cliSession("standalone", {
      category: "standalone_cli",
      paseoAgentId: undefined,
      bytes: 70,
    }),
  ];
  const current = snapshot([archived, active, child], sessions);
  const deps = depsFor(current, []);
  const archivedPreview = await previewCleanup(
    {
      preset: "archived_paseo",
      cascadeDeleteCli: true,
      includeNativeSubagents: true,
    },
    deps,
  );
  assert.equal(archivedPreview.paseoTargets.length, 2);
  assert.equal(archivedPreview.cliTargets.length, 1);
  const junkPreview = await previewCleanup(
    {
      preset: "cli_junk",
      cascadeDeleteCli: false,
      includeNativeSubagents: false,
    },
    deps,
  );
  assert.deepEqual(junkPreview.cliTargets.map((item) => item.id), ["junk"]);
  const allPreview = await previewCleanup(
    {
      preset: "all_cleanable",
      cascadeDeleteCli: true,
      includeNativeSubagents: true,
    },
    deps,
  );
  assert.deepEqual(
    allPreview.cliTargets.map((item) => item.id).sort(),
    ["agy-archived", "junk"].sort(),
  );
  const treePreview = await previewCleanup(
    {
      preset: "paseo_tree",
      rootAgentId: "active",
      cascadeDeleteCli: true,
      includeNativeSubagents: true,
    },
    deps,
  );
  assert.equal(treePreview.paseoTargets.length, 1);
  assert.ok(treePreview.protectedSkipped.some((item) => item.id === "active"));
  const customPreview = await previewCleanup(
    {
      preset: "custom",
      paseoAgentIds: ["archived"],
      cliTargets: [{ provider: "antigravity", sessionId: "junk" }],
      cascadeDeleteCli: false,
      includeNativeSubagents: false,
    },
    deps,
  );
  assert.deepEqual(customPreview.cliTargets.map((item) => item.id).sort(), ["junk"]);
  assert.equal(customPreview.estimatedReclaimBytes, 40);
});

test(
  "硬保护锁拒绝当前调用者、活跃 Paseo、运行中 CLI 与共享子会话",
  async () => {
  const agents = [
    paseoAgent("caller", {
      cliSessionId: "agy-caller",
      archivedAt: "2024-01-01T00:00:00.000Z",
    }),
    paseoAgent("active", {
      cliSessionId: "agy-active",
      archivedAt: undefined,
      lastStatus: "idle",
    }),
  ];
  const sessions = [
    cliSession("agy-caller", { paseoAgentId: "caller" }),
    cliSession("agy-active", {
      category: "paseo_active",
      paseoAgentId: "active",
      metadata: { status: "CASCADE_RUN_STATUS_RUNNING" },
    }),
    cliSession("agy-child", {
      category: "native_subagent",
      parentCliSessionId: "agy-active",
    }),
  ];
  const calls: string[] = [];
  const preview = await previewCleanup(
    {
      preset: "custom",
      paseoAgentIds: ["caller", "active"],
      cliTargets: [
        { provider: "antigravity", sessionId: "agy-caller" },
        { provider: "antigravity", sessionId: "agy-active" },
        { provider: "antigravity", sessionId: "agy-child" },
      ],
      cascadeDeleteCli: true,
      includeNativeSubagents: true,
    },
    {
      ...depsFor(snapshot(agents, sessions), calls),
      callerEnv: {
        PASEO_AGENT_ID: "caller",
        ANTIGRAVITY_CONVERSATION_ID: "agy-caller",
      },
    },
  );
  assert.equal(preview.paseoTargets.length, 0);
  assert.equal(preview.cliTargets.length, 0);
  assert.ok(preview.protectedSkipped.length >= 3);
  const result = await executeCleanup(
    {
      preset: "custom",
      paseoAgentIds: ["caller", "active"],
      cliTargets: [{ provider: "antigravity", sessionId: "agy-active" }],
      cascadeDeleteCli: true,
      includeNativeSubagents: true,
      confirm: true,
    },
    {
      ...depsFor(snapshot(agents, sessions), calls),
      callerEnv: {
        PASEO_AGENT_ID: "caller",
        ANTIGRAVITY_CONVERSATION_ID: "agy-caller",
      },
    },
  );
  assert.equal(calls.length, 0);
  assert.ok(result.skipped.some((item) => item.id === "caller"));
  },
);

test("TOCTOU 刷新后活跃化的 Paseo 零误删", async () => {
  const archived = snapshot([paseoAgent("agent")], [cliSession("agy-agent")]);
  const active = snapshot([
    paseoAgent("agent", { archivedAt: undefined, lastStatus: "running" }),
  ], [
    cliSession("agy-agent", {
      category: "paseo_active",
      protected: true,
      protectionReasons: ["active_paseo_agent"],
    }),
  ]);
  let scanCount = 0;
  const calls: string[] = [];
  const sequenceDeps = {
    ...depsFor(archived, calls),
    scan: async () => {
      scanCount += 1;
      return scanCount === 1 ? archived : active;
    },
  };
  await previewCleanup(
    {
      preset: "archived_paseo",
      cascadeDeleteCli: true,
      includeNativeSubagents: true,
    },
    sequenceDeps,
  );
  const result = await executeCleanup(
    {
      preset: "archived_paseo",
      cascadeDeleteCli: true,
      includeNativeSubagents: true,
      confirm: true,
    },
    sequenceDeps,
  );
  assert.equal(calls.length, 0);
  assert.equal(result.paseoDeletedCount, 0);
  assert.equal(result.cliDeletedCount, 0);
  assert.equal(result.skipped.some((item) => item.id === "agent"), false);
});

test("执行阶段刷新出新增 Paseo 引用时不动点裁剪全部原生子孙", async () => {
  const initialAgent = paseoAgent("initial-agent", {
    cliSessionId: "refresh-parent",
  });
  const initial = snapshot(
    [initialAgent],
    [
      cliSession("refresh-parent", {
        paseoAgentId: initialAgent.id,
        category: "paseo_archived",
      }),
      cliSession("refresh-child", {
        paseoAgentId: undefined,
        category: "native_subagent",
        parentCliSessionId: "refresh-parent",
      }),
      cliSession("refresh-grandchild", {
        paseoAgentId: undefined,
        category: "native_subagent",
        parentCliSessionId: "refresh-child",
      }),
    ],
  );
  const refreshedAgent = paseoAgent("new-archived-reference", {
    cliSessionId: "refresh-parent",
  });
  const refreshed = snapshot(
    [refreshedAgent],
    [
      cliSession("refresh-parent", {
        paseoAgentId: initialAgent.id,
        category: "paseo_archived",
      }),
      cliSession("refresh-child", {
        paseoAgentId: undefined,
        category: "native_subagent",
        parentCliSessionId: "refresh-parent",
      }),
      cliSession("refresh-grandchild", {
        paseoAgentId: undefined,
        category: "native_subagent",
        parentCliSessionId: "refresh-child",
      }),
    ],
  );
  let scanCount = 0;
  const calls: string[] = [];
  const cliCalls: string[] = [];
  const result = await executeCleanup(
    {
      preset: "custom",
      paseoAgentIds: [initialAgent.id],
      cascadeDeleteCli: true,
      includeNativeSubagents: true,
      cliTargets: [
        { provider: "antigravity", sessionId: "refresh-grandchild" },
        { provider: "antigravity", sessionId: "refresh-child" },
        { provider: "antigravity", sessionId: "refresh-parent" },
      ],
      confirm: true,
    },
    {
      ...depsFor(initial, calls),
      scan: async () => {
        scanCount += 1;
        return scanCount === 1 ? initial : refreshed;
      },
      adapters: new Map([
        [
          "antigravity",
          {
            ...antigravityAdapter,
            deleteSessions: async (ids: string[]) => {
              cliCalls.push(...ids);
              return { succeededIds: ids };
            },
          },
        ],
      ]),
    },
  );
  assert.equal(result.paseoDeletedCount, 1);
  assert.equal(result.cliDeletedCount, 0);
  assert.deepEqual(cliCalls, []);
  for (const id of ["refresh-parent", "refresh-child", "refresh-grandchild"]) {
    assert.ok(result.skipped.some((item) => item.id === id));
  }
});

test("严格先删 Paseo，且 Paseo 失败不会悬空删除 CLI", async () => {
  const first = paseoAgent("first", { cliSessionId: "agy-first" });
  const second = paseoAgent("second", { cliSessionId: "agy-second" });
  const current = snapshot(
    [first, second],
    [
      cliSession("agy-first", { paseoAgentId: "first", bytes: 11 }),
      cliSession("agy-second", { paseoAgentId: "second", bytes: 12 }),
    ],
  );
  const calls: string[] = [];
  const result = await executeCleanup(
    {
      preset: "archived_paseo",
      cascadeDeleteCli: true,
      includeNativeSubagents: true,
      confirm: true,
    },
    {
      ...depsFor(current, calls, new Set(["paseo:delete:first:--json"])),
      callerEnv: { PASEO_CLI: "paseo" },
    },
  );
  const paseoIndexes = calls
    .map((call, index) => call.startsWith("paseo delete") ? index : -1)
    .filter((index) => index >= 0);
  const cliIndexes = calls
    .map((call, index) => call.startsWith("agy ") ? index : -1)
    .filter((index) => index >= 0);
  assert.ok(paseoIndexes.length >= 2);
  assert.ok(cliIndexes.every((index) => index > Math.max(...paseoIndexes)));
  assert.ok(result.failed.some((item) => item.id === "first"));
  assert.ok(result.failed.some((item) => item.id === "agy-first"));
  assert.equal(result.cliDeletedCount, 1);
});

test("Antigravity 批量失败时逐条重试并定位失败 ID", async () => {
  const calls: string[][] = [];
  const runner: CommandRunnerFunction = async (_command, args) => {
    calls.push(args);
    if (args.length > 5 || args.includes("bad")) {
      throw new Error("batch failure");
    }
    return { stdout: "", stderr: "" };
  };
  const result = await antigravityAdapter.deleteSessions?.(
    ["one", "two", "bad"],
    { runner },
  );
  assert.deepEqual(result?.succeededIds, ["one", "two"]);
  assert.deepEqual(result?.failedIds?.map((item) => item.id), ["bad"]);
  assert.equal(calls.length, 4);
  assert.deepEqual(calls[0], ["conversations", "clean", "--yes", "one", "two", "bad"]);
});

test("清理 Phase 1 并发后仍按输入顺序进入 Phase 2", async () => {
  const agents = ["a", "b", "c"].map((id) => paseoAgent(id));
  const sessions = agents.map((agent) => cliSession(`agy-${agent.id}`, { paseoAgentId: agent.id }));
  const current = snapshot(agents, sessions);
  const calls: string[] = [];
  const phase1Finished: number[] = [];
  let phase2Started = 0;
  const runner: CommandRunnerFunction = async (command, args) => {
    calls.push(`${command} ${args.join(" ")}`);
    await new Promise((resolve) => setTimeout(resolve, args[1] === "a" ? 30 : args[1] === "b" ? 10 : 1));
    phase1Finished.push(Date.now());
    return { stdout: "", stderr: "" };
  };
  const result = await executeCleanup({ preset: "archived_paseo", cascadeDeleteCli: true, includeNativeSubagents: true, confirm: true }, {
    ...depsFor(current, calls),
    runner,
    adapters: new Map([["antigravity", { ...antigravityAdapter, deleteSessions: async (ids: string[]) => { phase2Started = Date.now(); calls.push("cli adapter"); return { succeededIds: ids }; } }]]),
  });
  assert.deepEqual(result.succeeded.filter((item) => item.kind === "paseo_agent").map((item) => item.id), ["a", "b", "c"]);
  assert.equal(result.cliDeletedCount, 3);
  const cliIndex = calls.indexOf("cli adapter");
  assert.ok(cliIndex > -1);
  const paseoIndexes = calls.map((call, index) => call.includes(" delete ") ? index : -1).filter((index) => index >= 0);
  assert.ok(paseoIndexes.length > 0 && Math.max(...paseoIndexes) < cliIndex);
  assert.ok(phase2Started >= Math.max(...phase1Finished));
});

test("Antigravity 根目录软链在 CLI 前拒绝且不进入逐条重试", async () => {
  const paths = fixturePaths();
  const outside = path.join(path.dirname(paths.antigravityHome), "antigravity-outside");
  fs.mkdirSync(outside, { recursive: true });
  fs.rmSync(paths.antigravityHome, { recursive: true, force: true });
  fs.symlinkSync(outside, paths.antigravityHome, "dir");
  const calls: string[][] = [];
  const result = await antigravityAdapter.deleteSessions!(["17171717-1717-1717-1717-171717171717"], {
    paths,
    sessions: [{ id: "17171717-1717-1717-1717-171717171717", provider: "antigravity", category: "standalone_cli", bytes: 1, installed: true, protected: false, protectionReasons: [] }],
    runner: async (_command, args) => {
      calls.push(args);
      return { stdout: "", stderr: "" };
    },
  });
  assert.equal(calls.length, 0);
  assert.equal((result?.failedIds ?? []).length, 1);
});

test("Phase 2 Provider 抛错不阻塞其他 Provider", async () => {
  const sessions = [
    cliSession("agy-one", { category: "standalone_cli", paseoAgentId: undefined }),
    cliSession("codex-one", { provider: "codex", category: "standalone_cli", paseoAgentId: undefined }),
  ];
  const current = snapshot([], sessions);
  const calls: string[] = [];
  const result = await executeCleanup({ preset: "custom", cascadeDeleteCli: false, includeNativeSubagents: false, cliTargets: sessions.map((session) => ({ provider: session.provider, sessionId: session.id })), confirm: true }, {
    ...depsFor(current, calls),
    adapters: new Map([
      ["antigravity", { ...antigravityAdapter, deleteSessions: async () => { throw new Error("agy fail"); } }],
      ["codex", { ...codexAdapter, deleteSessions: async (ids: string[]) => ({ succeededIds: ids }) }],
    ]),
  });
  assert.ok(result.failed.some((item) => item.provider === "antigravity"));
  assert.ok(result.succeeded.some((item) => item.provider === "codex" && item.id === "codex-one"));
});

test("参数注入和 Codex 非 UUID 在外部调用前直接拒绝", async () => {
  assert.throws(() => assertSafeSessionId("../tmp", "Antigravity"));
  assert.throws(() => assertSafeSessionId("-rf", "Antigravity"));
  assert.throws(() => assertSafeSessionId("has space", "Antigravity"));
  const calls: string[] = [];
  const runner: CommandRunnerFunction = async (command) => {
    calls.push(command);
    return { stdout: "", stderr: "" };
  };
  const invalid = await codexAdapter.deleteSessions?.(["not-a-uuid"], { runner });
  assert.deepEqual(invalid?.succeededIds, []);
  assert.equal(invalid?.failedIds?.length, 1);
  assert.equal(calls.length, 0);
});

test("Claude 软链逃逸不删除 projects 外部文件", async () => {
  const paths = fixturePaths();
  const projects = path.join(paths.claudeHome, "projects");
  fs.mkdirSync(projects, { recursive: true });
  const outside = path.join(paths.claudeHome, "outside.jsonl");
  fs.writeFileSync(outside, "keep");
  fs.symlinkSync(outside, path.join(projects, "escape.jsonl"));
  const result = await claudeAdapter.deleteSessions?.(["escape"], {
    paths,
  });
  assert.deepEqual(result?.succeededIds, []);
  assert.equal(result?.failedIds?.length, 1);
  assert.equal(fs.readFileSync(outside, "utf8"), "keep");
  assert.equal(fs.existsSync(path.join(projects, "escape.jsonl")), true);
});

test("真实命令超时使用 SIGKILL，输出超限不误报超时", async () => {
  const startedAt = Date.now();
  await assert.rejects(
    defaultCommandRunner(
      process.execPath,
      ["-e", "process.on('SIGTERM', () => {}); setInterval(() => {}, 1000)"],
      { timeoutMs: 80 },
    ),
    (error: unknown) => {
      assert.match(String(error), /命令执行超时/);
      return true;
    },
  );
  assert.ok(Date.now() - startedAt < 2_000);

  await assert.rejects(
    defaultCommandRunner(
      process.execPath,
      ["-e", "process.stdout.write('x'.repeat(1024))"],
      { timeoutMs: 1_000, maxBuffer: 32 },
    ),
    (error: unknown) => {
      assert.match(String(error), /命令输出超限/);
      assert.doesNotMatch(String(error), /命令执行超时/);
      return true;
    },
  );
});

test("Paseo 和 CLI 单条动作的正常与保护分支", async () => {
  const archived = paseoAgent("agent", { cliSessionId: undefined });
  const session = cliSession("agy-agent", { paseoAgentId: undefined });
  const calls: string[] = [];
  const current = snapshot([archived], [session]);
  let deleteScans = 0;
  const deps = {
    ...depsFor(current, calls),
    scan: async () => {
      deleteScans += 1;
      return current;
    },
  };
  const archive = await runPaseoSessionAction(
    { agentId: "agent", action: "archive", cascadeDeleteCli: true },
    {
      ...deps,
      paseo: {
        agents: {
          ref: () => ({ archive: async () => undefined }),
        },
      },
    },
  );
  assert.equal(archive.ok, true);
  assert.equal(calls.length, 0);
  deleteScans = 0;
  const deleted = await runCliSessionAction(
    { provider: "antigravity", sessionId: "agy-agent", action: "delete" },
    deps,
  );
  assert.equal(deleted.ok, true);
  assert.ok(calls.some((call) => call.startsWith("agy conversations clean")));
  assert.equal(deleteScans, 2);
  const protectedResult = await runCliSessionAction(
    { provider: "antigravity", sessionId: "agy-agent", action: "delete" },
    {
      ...depsFor(
        snapshot(
          [paseoAgent("agent", { archivedAt: undefined, lastStatus: "running" })],
          [cliSession("agy-agent", { category: "paseo_active" })],
        ),
        [],
      ),
    },
  );
  assert.equal(protectedResult.ok, false);
});

test("Paseo 删除成功但关联 CLI 被跳过时返回部分完成", async () => {
  const agent = paseoAgent("partial-delete", { cliSessionId: "agy-shared-delete" });
  const otherAgent = paseoAgent("other-reference", { cliSessionId: "agy-shared-delete" });
  const session = cliSession("agy-shared-delete", {
    paseoAgentId: agent.id,
  });
  const current = snapshot([agent, otherAgent], [session]);
  const calls: string[] = [];
  let scans = 0;
  const result = await runPaseoSessionAction(
    { agentId: agent.id, action: "delete", cascadeDeleteCli: true },
    {
      ...depsFor(current, calls),
      scan: async () => {
        scans += 1;
        return current;
      },
    },
  );
  assert.equal(result.ok, false);
  assert.match(result.message, /部分底层 CLI/);
  assert.ok(calls.some((call) => call.includes("delete partial-delete")));
  assert.equal(calls.some((call) => call.startsWith("agy conversations clean")), false);
  assert.equal(scans, 1);
});

test("Paseo 单条动作只接受精确 ID 并保护当前调用会话", async () => {
  const current = snapshot([
    paseoAgent("exact-agent", { cliSessionId: undefined }),
  ], []);
  const calls: string[] = [];
  const missing = await runPaseoSessionAction(
    { agentId: "exact-agent-suffix", action: "archive", cascadeDeleteCli: false },
    { ...depsFor(current, calls), callerEnv: {} },
  );
  assert.equal(missing.ok, false);
  assert.equal(calls.length, 0);

  const self = await runPaseoSessionAction(
    { agentId: "exact-agent", action: "stop", cascadeDeleteCli: false },
    {
      ...depsFor(current, calls),
      callerEnv: { PASEO_AGENT_ID: "exact-agent" },
    },
  );
  assert.equal(self.ok, false);
  assert.match(self.error ?? "", /当前调用会话/);
  assert.equal(calls.length, 0);
});

test("活跃非调用者 Paseo 允许停止和归档，两个调用者标识都拒绝", async () => {
  const active = paseoAgent("active-action", {
    archivedAt: undefined,
    lastStatus: "running",
    cliSessionId: undefined,
  });
  const calls: string[] = [];
  const deps = {
    ...depsFor(snapshot([active], []), calls),
    callerEnv: { PASEO_CLI: "paseo" },
  };
  const stopped = await runPaseoSessionAction(
    { agentId: active.id, action: "stop", cascadeDeleteCli: false },
    deps,
  );
  const archived = await runPaseoSessionAction(
    { agentId: active.id, action: "archive", cascadeDeleteCli: false },
    deps,
  );
  assert.equal(stopped.ok, true);
  assert.equal(archived.ok, true);
  assert.ok(calls.some((call) => call.startsWith("paseo stop active-action")));
  assert.ok(calls.some((call) => call.startsWith("paseo archive active-action")));

  for (const action of ["stop", "archive"] as const) {
    const paseoCaller = await runPaseoSessionAction(
      { agentId: active.id, action, cascadeDeleteCli: false },
      {
        ...depsFor(snapshot([active], []), []),
        callerEnv: { PASEO_AGENT_ID: active.id },
      },
    );
    assert.equal(paseoCaller.ok, false);
    assert.match(paseoCaller.error ?? "", /current|当前调用/);

    const conversationAgent = paseoAgent("conversation-action", {
      cliSessionId: "conversation-action-cli",
      archivedAt: "2024-01-01T00:00:00.000Z",
    });
    const conversationCaller = await runPaseoSessionAction(
      { agentId: conversationAgent.id, action, cascadeDeleteCli: false },
      {
        ...depsFor(
          snapshot(
            [conversationAgent],
            [
              cliSession("conversation-action-cli", {
                paseoAgentId: conversationAgent.id,
                category: "paseo_archived",
              }),
            ],
          ),
          [],
        ),
        callerEnv: { ANTIGRAVITY_CONVERSATION_ID: "conversation-action-cli" },
      },
    );
    assert.equal(conversationCaller.ok, false);
    assert.match(conversationCaller.error ?? "", /current|当前调用/);
  }
});

test("运行中 CLI 子会话只反保父 CLI 和关联 Agent，不污染空闲兄弟", () => {
  const archivedAgent = paseoAgent("archived-parent-agent", {
    cliSessionId: "cli-parent",
  });
  const parent = cliSession("cli-parent", {
    paseoAgentId: undefined,
    category: "standalone_cli",
  });
  const runningChild = cliSession("cli-child-1", {
    paseoAgentId: undefined,
    category: "native_subagent",
    parentCliSessionId: parent.id,
    metadata: { status: "CASCADE_RUN_STATUS_RUNNING" },
  });
  const idleSibling = cliSession("cli-child-2", {
    paseoAgentId: undefined,
    category: "native_subagent",
    parentCliSessionId: parent.id,
  });
  const current = snapshot([archivedAgent], [parent, runningChild, idleSibling]);
  const evaluator = createProtectionEvaluator(current, { callerEnv: {} });
  assert.equal(evaluator.cliSession(runningChild).protected, true);
  assert.equal(evaluator.cliSession(parent).protected, true);
  assert.equal(evaluator.cliSession(idleSibling).protected, false);
  assert.equal(evaluator.paseoAgent(archivedAgent).protected, true);
  assert.ok(
    evaluator.paseoAgent(archivedAgent).reasons.includes("linked_to_active_paseo"),
  );

  const unlinkedAgent = paseoAgent("session-only-agent", {
    provider: undefined,
    cliSessionId: undefined,
  });
  const linkedSession = cliSession("session-only-cli", {
    paseoAgentId: unlinkedAgent.id,
    category: "native_subagent",
    parentCliSessionId: undefined,
    metadata: { status: "CASCADE_RUN_STATUS_RUNNING" },
  });
  const reverseIndex = createProtectionEvaluator(
    snapshot([unlinkedAgent], [linkedSession]),
    { callerEnv: {} },
  );
  assert.ok(
    reverseIndex.paseoAgent(unlinkedAgent).reasons.includes("running_cli_session"),
  );
});

test("向下出队后收到向上信号会重新入队并反保共享归档 Agent", () => {
  const activeAgent = paseoAgent("active-shared-agent", {
    archivedAt: undefined,
    lastStatus: "running",
    cliSessionId: "requeue-parent",
  });
  const archivedAgent = paseoAgent("archived-shared-agent", {
    cliSessionId: "requeue-parent",
  });
  const parent = cliSession("requeue-parent", {
    paseoAgentId: undefined,
    category: "standalone_cli",
  });
  const runningChild = cliSession("requeue-child", {
    paseoAgentId: undefined,
    category: "native_subagent",
    parentCliSessionId: parent.id,
    metadata: { status: "CASCADE_RUN_STATUS_RUNNING" },
  });
  const current = snapshot([activeAgent, archivedAgent], [parent, runningChild]);
  current.runningProcesses = [
    {
      pid: 99,
      provider: "antigravity",
      agentId: activeAgent.id,
      rssBytes: 1,
      elapsed: "00:01",
      command: "agy acp",
    },
  ];
  const evaluator = createProtectionEvaluator(current, { callerEnv: {} });
  const result = evaluator.paseoAgent(archivedAgent);
  assert.equal(result.protected, true);
  assert.ok(result.reasons.includes("linked_to_active_paseo"));
});

test("只有 ANTIGRAVITY_CONVERSATION_ID 也会反保归档 Paseo", () => {
  const agent = paseoAgent("conversation-only-agent", {
    cliSessionId: "conversation-only-cli",
  });
  const session = cliSession("conversation-only-cli", {
    paseoAgentId: agent.id,
    category: "paseo_archived",
  });
  const evaluator = createProtectionEvaluator(snapshot([agent], [session]), {
    callerEnv: { ANTIGRAVITY_CONVERSATION_ID: session.id },
  });
  const result = evaluator.paseoAgent(agent);
  assert.equal(result.protected, true);
  assert.ok(result.reasons.includes("current_caller_session"));
});

test("Codex archive/unarchive 与非 Codex compact 分支", async () => {
  const id = "33333333-3333-3333-3333-333333333333";
  const current = snapshot(
    [paseoAgent("archived", { provider: "codex", cliSessionId: id })],
    [{
      id,
      provider: "codex",
      category: "standalone_cli",
      bytes: 2,
      installed: true,
      protected: false,
      protectionReasons: [],
    }],
  );
  const calls: string[] = [];
  const deps = depsFor(current, calls);
  const archive = await runCliSessionAction(
    { provider: "codex", sessionId: id, action: "archive" },
    deps,
  );
  const unarchive = await runCliSessionAction(
    { provider: "codex", sessionId: id, action: "unarchive" },
    deps,
  );
  assert.equal(archive.ok, true);
  assert.equal(unarchive.ok, true);
  assert.ok(calls.some((call) => call.includes("codex archive")));
  assert.ok(calls.some((call) => call.includes("codex unarchive")));
  const unsupported = await runCliSessionAction(
    { provider: "codex", sessionId: id, action: "compact" },
    deps,
  );
  assert.equal(unsupported.ok, false);
});

test("保护图只向上回溯，并阻止无 agentId 进程误锁", () => {
  const activeRoot = paseoAgent("active-root", {
    archivedAt: undefined,
    lastStatus: "running",
    cliSessionId: "active-root-cli",
  });
  const archivedChild = paseoAgent("archived-child", {
    parentAgentId: "active-root",
    cliSessionId: "archived-child-cli",
    lastStatus: "idle",
  });
  const standalone = cliSession("standalone", {
    paseoAgentId: undefined,
    category: "standalone_cli",
  });
  const first = snapshot(
    [activeRoot, archivedChild],
    [
      cliSession("active-root-cli", {
        paseoAgentId: "active-root",
        category: "paseo_active",
      }),
      cliSession("archived-child-cli", {
        paseoAgentId: "archived-child",
        category: "paseo_archived",
      }),
      standalone,
    ],
  );
  first.runningProcesses = [{
    pid: 42,
    provider: "antigravity",
    agentId: undefined,
    rssBytes: 0,
    elapsed: "00:01",
    command: "agy acp",
  }];
  const firstEvaluator = createProtectionEvaluator(first, { callerEnv: {} });
  assert.equal(firstEvaluator.paseoAgent(archivedChild).protected, false);
  assert.equal(firstEvaluator.cliSession(standalone).protected, false);

  const archivedParent = paseoAgent("archived-parent", {
    cliSessionId: "archived-parent-cli",
  });
  const runningNative = cliSession("running-native", {
    paseoAgentId: undefined,
    category: "native_subagent",
    parentCliSessionId: "archived-parent-cli",
    metadata: { status: "CASCADE_RUN_STATUS_RUNNING" },
  });
  const second = snapshot(
    [archivedParent],
    [
      cliSession("archived-parent-cli", {
        paseoAgentId: "archived-parent",
        category: "paseo_archived",
      }),
      runningNative,
    ],
  );
  const secondEvaluator = createProtectionEvaluator(second, { callerEnv: {} });
  assert.equal(secondEvaluator.paseoAgent(archivedParent).protected, true);
  assert.equal(
    secondEvaluator.paseoAgent(archivedParent).reasons.includes("linked_to_active_paseo"),
    true,
  );
});

test("共享 CLI 只有在全部 Paseo 引用都入选后才会联动删除", async () => {
  const firstAgent = paseoAgent("shared-a", { cliSessionId: "shared-cli" });
  const secondAgent = paseoAgent("shared-b", { cliSessionId: "shared-cli" });
  const shared = cliSession("shared-cli", {
    paseoAgentId: "shared-a",
    category: "paseo_archived",
  });
  const current = snapshot([firstAgent, secondAgent], [shared]);
  const partial = await previewCleanup(
    {
      preset: "custom",
      paseoAgentIds: ["shared-a"],
      cascadeDeleteCli: true,
      includeNativeSubagents: true,
    },
    { scan: async () => current, callerEnv: {} },
  );
  assert.equal(partial.cliTargets.length, 0);
  assert.ok(
    partial.protectedSkipped.some((item) => item.reason.includes("其他 Paseo 会话引用")),
  );
  const complete = await previewCleanup(
    {
      preset: "custom",
      paseoAgentIds: ["shared-a", "shared-b"],
      cascadeDeleteCli: true,
      includeNativeSubagents: true,
    },
    { scan: async () => current, callerEnv: {} },
  );
  assert.deepEqual(complete.cliTargets.map((item) => item.id), ["shared-cli"]);
});

test("all_cleanable 严格按设置和父 CLI 关系选原生子会话", async () => {
  const archived = paseoAgent("archived-root", { cliSessionId: "selected-parent" });
  const current = snapshot(
    [archived],
    [
      cliSession("selected-parent", {
        paseoAgentId: "archived-root",
        category: "paseo_archived",
      }),
      cliSession("selected-child", {
        paseoAgentId: undefined,
        category: "native_subagent",
        parentCliSessionId: "selected-parent",
      }),
      cliSession("nested-orphan-child", {
        paseoAgentId: undefined,
        category: "native_subagent",
        parentCliSessionId: "orphan-native",
      }),
      cliSession("orphan-native", {
        paseoAgentId: undefined,
        category: "native_subagent",
      }),
      cliSession("standalone-parent", {
        paseoAgentId: undefined,
        category: "standalone_cli",
      }),
      cliSession("live-parent-child", {
        paseoAgentId: undefined,
        category: "native_subagent",
        parentCliSessionId: "standalone-parent",
      }),
    ],
  );
  const included = await previewCleanup(
    {
      preset: "all_cleanable",
      cascadeDeleteCli: true,
      includeNativeSubagents: true,
    },
    { scan: async () => current, callerEnv: {} },
  );
  assert.deepEqual(
    included.cliTargets.map((item) => item.id).sort(),
    ["selected-parent", "selected-child"].sort(),
  );
  const excluded = await previewCleanup(
    {
      preset: "all_cleanable",
      cascadeDeleteCli: true,
      includeNativeSubagents: false,
    },
    { scan: async () => current, callerEnv: {} },
  );
  assert.deepEqual(excluded.cliTargets.map((item) => item.id), ["selected-parent"]);
});

test("自动预演只报告当前候选范围内的保护项，并跳过 Codex ghost_record", async () => {
  const active = paseoAgent("unrelated-active", {
    archivedAt: undefined,
    lastStatus: "running",
    cliSessionId: "active-cli",
  });
  const current = snapshot(
    [active],
    [
      cliSession("active-cli", { paseoAgentId: "unrelated-active", category: "paseo_active" }),
      cliSession("empty", { paseoAgentId: undefined, category: "empty_shell" }),
      cliSession("ghost", { provider: "codex", paseoAgentId: undefined, category: "ghost_record" }),
    ],
  );
  const preview = await previewCleanup(
    { preset: "cli_junk", cascadeDeleteCli: false, includeNativeSubagents: false },
    { scan: async () => current, callerEnv: {} },
  );
  assert.deepEqual(preview.cliTargets.map((item) => item.id), ["empty"]);
  assert.equal(preview.protectedSkipped.some((item) => item.id === "active-cli"), false);
  assert.ok(preview.warnings.some((warning) => warning.includes("ghost_record") === false && warning.includes("仅剩索引记录")));
});

test("命令默认限制、裸环境变量和逐条非法 ID 隔离", async () => {
  let received: { timeout?: number; maxBuffer?: number } | undefined;
  await invokeCommandForTest(async (_command, _args, options) => {
    received = options;
    return { stdout: "", stderr: "" };
  });
  assert.equal(received?.timeout, 30_000);
  assert.equal(received?.maxBuffer, 4 * 1024 * 1024);
  assert.equal(resolveBinary("codex", { CODEX: "1" }), "codex");
  assert.equal(resolveBinary("codex", { PASEO_CODEX_BIN: "safe-codex" }), "safe-codex");
  const calls: string[] = [];
  const antigravity = await antigravityAdapter.deleteSessions?.(["bad/id", "valid"], {
    runner: async (_command, args) => {
      calls.push(args.at(-1) ?? "");
      return { stdout: "", stderr: "" };
    },
  });
  assert.deepEqual(antigravity?.succeededIds, ["valid"]);
  assert.deepEqual(antigravity?.failedIds?.map((item) => item.id), ["bad/id"]);
  assert.deepEqual(calls, ["valid"]);
});

test("OpenCode 子会话先于父会话删除，CLI 删除无确认时失败", async () => {
  const order: string[] = [];
  const operation = await opencodeAdapter.deleteSessions?.(["parent", "child"], {
    sessions: [
      cliSession("parent", { provider: "opencode", category: "standalone_cli" }),
      cliSession("child", {
        provider: "opencode",
        category: "native_subagent",
        parentCliSessionId: "parent",
      }),
    ],
    runner: async (_command, args) => {
      order.push(args.at(-1) ?? "");
      return { stdout: "", stderr: "" };
    },
  });
  assert.deepEqual(order, ["child", "parent"]);
  assert.deepEqual(operation?.succeededIds, ["child", "parent"]);

  const session = cliSession("unconfirmed", {
    paseoAgentId: undefined,
    category: "standalone_cli",
  });
  const current = snapshot([], [session]);
  const result = await runCliSessionAction(
    { provider: "antigravity", sessionId: "unconfirmed", action: "delete" },
    {
      scan: async () => current,
      adapters: new Map([
        ["antigravity", {
          ...antigravityAdapter,
          deleteSessions: async () => ({ succeededIds: [] }),
        }],
      ]),
      callerEnv: {},
    },
  );
  assert.equal(result.ok, false);
  assert.match(result.error ?? "", /未确认|共享引用/);
});

test("Claude 缺失目录和空目标都进入 failedIds", async () => {
  const paths = fixturePaths();
  const missing = await claudeAdapter.deleteSessions?.(["missing"], {
    paths,
  });
  assert.deepEqual(missing?.succeededIds, []);
  assert.equal(missing?.failedIds?.length, 1);
  fs.mkdirSync(path.join(paths.claudeHome, "projects"), { recursive: true });
  const empty = await claudeAdapter.deleteSessions?.(["empty"], { paths });
  assert.deepEqual(empty?.succeededIds, []);
  assert.equal(empty?.failedIds?.length, 1);
});

test("统一操作路由尊重适配器显式能力声明", async () => {
  const session = cliSession("capability-locked", {
    paseoAgentId: undefined,
    category: "standalone_cli",
  });
  const current = snapshot([], [session]);
  let called = false;
  const result = await runCliSessionAction(
    { provider: "antigravity", sessionId: session.id, action: "delete" },
    {
      scan: async () => current,
      adapters: new Map([
        ["antigravity", {
          ...antigravityAdapter,
          capabilities: { delete: false },
          deleteSessions: async () => {
            called = true;
            return { succeededIds: [session.id] };
          },
        }],
      ]),
      callerEnv: {},
    },
  );
  assert.equal(result.ok, false);
  assert.match(result.error ?? "", /不支持/);
  assert.equal(called, false);
});

test("Claude projects 目录软链、扫描缓存失效和一键设置都保持安全边界", async () => {
  const symlinkTargets = [".", "external"];
  for (const target of symlinkTargets) {
    const paths = fixturePaths();
    const projects = path.join(paths.claudeHome, "projects");
    const outside = path.join(path.dirname(paths.claudeHome), `claude-${target}-outside`);
    fs.mkdirSync(outside, { recursive: true });
    fs.writeFileSync(path.join(outside, "escape.jsonl"), "keep");
    fs.symlinkSync(target === "." ? "." : outside, projects, "dir");
    const result = await claudeAdapter.deleteSessions?.(["escape"], { paths });
    assert.deepEqual(result?.succeededIds, []);
    assert.equal(result?.failedIds?.length, 1);
    assert.equal(fs.existsSync(path.join(outside, "escape.jsonl")), true);
  }

  const paths = fixturePaths();
  clearScanCache();
  let releaseScan!: () => void;
  let enteredScan!: () => void;
  const scanEntered = new Promise<void>((resolve) => {
    enteredScan = resolve;
  });
  const scanRelease = new Promise<void>((resolve) => {
    releaseScan = resolve;
  });
  const firstScan = scanSessions({
    paths,
    forceRefresh: true,
    callerEnv: {},
    listProcesses: async () => {
      enteredScan();
      await scanRelease;
      return "";
    },
  });
  await scanEntered;
  invalidateScanCache();
  releaseScan();
  const firstSnapshot = await firstScan;
  const secondSnapshot = await scanSessions({
    paths,
    callerEnv: {},
    listProcesses: () => "",
  });
  assert.notEqual(secondSnapshot, firstSnapshot);

  const archived = paseoAgent("settings-agent", {
    cliSessionId: undefined,
  });
  const junk = cliSession("settings-junk", {
    paseoAgentId: undefined,
    category: "empty_shell",
  });
  const settingsSnapshot = snapshot([archived], [junk]);
  const preview = await previewCleanup(
    {
      preset: "all_cleanable",
      cascadeDeleteCli: false,
      includeNativeSubagents: false,
    },
    {
      scan: async () => settingsSnapshot,
      callerEnv: {},
      settings: { includeJunkInOneClick: false },
    },
  );
  assert.deepEqual(preview.cliTargets, []);
  assert.equal(preview.paseoTargets.map((item) => item.id).join(), archived.id);
});

test("写操作串行且 compact 复用适配器返回体积", async () => {
  const session = cliSession("lock-session", {
    paseoAgentId: undefined,
    category: "standalone_cli",
  });
  const current = snapshot([], [session]);
  let active = 0;
  let maximum = 0;
  const runner: CommandRunnerFunction = async () => {
    active += 1;
    maximum = Math.max(maximum, active);
    await new Promise((resolve) => setTimeout(resolve, 5));
    active -= 1;
    return { stdout: "", stderr: "" };
  };
  await Promise.all([
    runCliSessionAction(
      { provider: "antigravity", sessionId: "lock-session", action: "delete" },
      { scan: async () => current, callerEnv: {}, runner },
    ),
    runCliSessionAction(
      { provider: "antigravity", sessionId: "lock-session", action: "delete" },
      { scan: async () => current, callerEnv: {}, runner },
    ),
  ]);
  assert.equal(maximum, 1);

  let scans = 0;
  let clears = 0;
  const compact = await runCliSessionAction(
    { provider: "antigravity", sessionId: "lock-session", action: "compact" },
    {
      scan: async () => {
        scans += 1;
        return current;
      },
      clearCache: () => {
        clears += 1;
      },
      adapters: new Map([
        ["antigravity", {
          ...antigravityAdapter,
          compactSessions: async () => ({ reclaimedBytes: 123 }),
        }],
      ]),
      callerEnv: {},
    },
  );
  assert.equal(compact.ok, true);
  assert.equal(compact.reclaimedBytes, 123);
  assert.equal(scans, 1);
  assert.equal(clears, 1);
});

async function invokeCommandForTest(
  runner: CommandRunnerFunction,
): Promise<void> {
  await invokeCommand(runner, "noop", []);
}

test("index.server 装配全部 RPC、settings、钩子并可触发懒加载", async () => {
  const handles: string[] = [];
  const hookCleanups: Array<() => void> = [];
  const hookCallbacks: Array<() => Promise<void>> = [];
  const handlers = new Map<string, (input: unknown, context?: unknown) => Promise<unknown>>();
  let settingsReads = 0;
  const server = {
    registerSettings: () => {
      handles.push("settings");
      return {
        read: async () => {
          settingsReads += 1;
          return { status: "ready", values: {} };
        },
        subscribe: () => () => {},
      };
    },
    handle: (contract: { name: string }, handler: (input: unknown, context?: unknown) => Promise<unknown>) => {
      handles.push(contract.name);
      handlers.set(contract.name, handler);
    },
    addHook: (_name: string, callback: () => Promise<void>) => {
      hookCallbacks.push(callback);
      const cleanup = () => {
        handles.push("hook-cleanup");
      };
      hookCleanups.push(cleanup);
      return cleanup;
    },
    notifications: {},
  } as unknown as PluginServerContext;
  const cleanup = contribute(server);
  assert.ok(handles.includes("settings"));
  assert.ok(handles.includes("session-manager.scan"));
  assert.ok(handles.includes("session-manager.preview-cleanup"));
  assert.ok(handles.includes("session-manager.execute-cleanup"));
  assert.ok(handles.includes("session-manager.paseo-action"));
  assert.ok(handles.includes("session-manager.cli-action"));
  const scanHandler = handlers.get("session-manager.scan");
  assert.ok(scanHandler);
  await scanHandler({ forceRefresh: true });
  await new Promise((resolve) => setTimeout(resolve, 0));
  const previewHandler = handlers.get("session-manager.preview-cleanup");
  assert.ok(previewHandler);
  const previewRequest = {
    preset: "custom",
    cascadeDeleteCli: false,
    includeNativeSubagents: false,
  };
  await previewHandler(previewRequest, {});
  await previewHandler(previewRequest, {});
  assert.equal(settingsReads, 1);
  const firstHook = hookCallbacks[0];
  assert.ok(firstHook);
  await firstHook();
  cleanup();
  assert.equal(hookCleanups.length, 6);
  assert.equal(handles.filter((item) => item === "hook-cleanup").length, 6);
});

test("磁盘孤儿拒绝 archive 和 compact", async () => {
  const current = snapshot([], [
    cliSession("orphan-disk", {
      category: "orphan_files",
      provider: "antigravity",
      metadata: { diskOnly: true },
    }),
  ]);
  const deps = { scan: async () => current, callerEnv: {} };
  const archive = await runCliSessionAction(
    { provider: "antigravity", sessionId: "orphan-disk", action: "archive" },
    deps,
  );
  const compact = await runCliSessionAction(
    { provider: "antigravity", sessionId: "orphan-disk", action: "compact" },
    deps,
  );
  assert.equal(archive.ok, false);
  assert.equal(compact.ok, false);
  assert.match(archive.message, /磁盘孤儿/);
  assert.match(compact.message, /磁盘孤儿/);
});

test("cleanup preview keeps junk and all-cleanable counts aligned", async () => {
  const agents = [paseoAgent("archived")];
  const sessions = [
    cliSession("agy-archived", { bytes: 12 }),
    cliSession("empty", { category: "empty_shell", paseoAgentId: undefined, bytes: 3 }),
    cliSession("orphan", { category: "paseo_orphan", paseoAgentId: undefined, bytes: 7 }),
    cliSession("ghost", { category: "ghost_record", paseoAgentId: undefined, bytes: 9 }),
  ];
  const current = snapshot(agents, sessions);
  const deps = depsFor(current, []);
  const junk = await previewCleanup({ preset: "cli_junk", cascadeDeleteCli: false, includeNativeSubagents: false }, deps);
  const all = await previewCleanup({ preset: "all_cleanable", cascadeDeleteCli: true, includeNativeSubagents: true }, deps);
  assert.deepEqual(junk.cliTargets.map((target) => target.id), ["empty"]);
  assert.equal(all.totalTargetCount, all.paseoTargets.length + all.cliTargets.length);
  assert.equal(all.cliTargets.some((target) => target.id === "orphan"), false);
  assert.equal(all.cliTargets.some((target) => target.id === "ghost"), false);
});

test("Codex 删除按子先于父排序，且环引用不死循环", async () => {
  const parentId = "11111111-1111-4111-8111-111111111111";
  const childId = "22222222-2222-4222-8222-222222222222";
  const grandChildId = "33333333-3333-4333-8333-333333333333";
  const cycleA = "aaaa1111-1111-4111-8111-111111111111";
  const cycleB = "bbbb2222-2222-4222-8222-222222222222";
  const order: string[] = [];
  const runner: CommandRunnerFunction = async (_command, args) => {
    order.push(args[2] ?? "");
    return { stdout: "", stderr: "" };
  };
  const result = await codexAdapter.deleteSessions?.([parentId, childId, grandChildId], {
    runner,
    sessions: [
      cliSession(parentId, { provider: "codex", category: "paseo_archived" }),
      cliSession(childId, { provider: "codex", category: "native_subagent", parentCliSessionId: parentId }),
      cliSession(grandChildId, { provider: "codex", category: "native_subagent", parentCliSessionId: childId }),
    ],
  });
  assert.deepEqual(order, [grandChildId, childId, parentId]);
  assert.deepEqual(result?.failedIds ?? [], []);
  assert.equal(result?.succeededIds?.length, 3);

  const cycleOrder: string[] = [];
  const cycleResult = await codexAdapter.deleteSessions?.([cycleA, cycleB], {
    runner: async (_command, args) => {
      cycleOrder.push(args[2] ?? "");
      return { stdout: "", stderr: "" };
    },
    sessions: [
      cliSession(cycleA, { provider: "codex", category: "native_subagent", parentCliSessionId: cycleB }),
      cliSession(cycleB, { provider: "codex", category: "native_subagent", parentCliSessionId: cycleA }),
    ],
  });
  assert.equal(cycleOrder.length, 2);
  assert.deepEqual(cycleResult?.failedIds ?? [], []);
  assert.equal(cycleResult?.succeededIds?.length, 2);
});

test("Codex 删除退出码 1 后仅当主库与磁盘均确认已消失才按已清理处理，并守住外部路径/软链/权限错/大小写孤儿", async () => {
  const paths = fixturePaths();
  const goneId = "44444444-4444-4444-8444-444444444444";
  const stillPresentId = "55555555-5555-4555-8555-555555555555";
  const externalOnlyId = "66666666-6666-4666-8666-666666666666";
  const mixedCaseOrphanId = "77777777-7777-4777-8777-777777777777";
  const dbPath = path.join(paths.codexHome, "state_5.sqlite");
  const db = new DatabaseSync(dbPath);
  db.exec("CREATE TABLE threads (id TEXT PRIMARY KEY, rollout_path TEXT, archived INTEGER);");
  const stillFile = path.join(paths.codexHome, "sessions", `rollout-2026-12-26T05-28-00-${stillPresentId}.jsonl`);
  fs.mkdirSync(path.dirname(stillFile), { recursive: true });
  fs.writeFileSync(stillFile, "{}");
  const externalFile = path.join(path.dirname(paths.codexHome), `external-${externalOnlyId}.jsonl`);
  fs.writeFileSync(externalFile, "{}");
  db.prepare("INSERT INTO threads VALUES (?, ?, ?)").run(stillPresentId, stillFile, 1);
  db.prepare("INSERT INTO threads VALUES (?, ?, ?)").run(externalOnlyId, externalFile, 1);
  db.close();

  // Case 1: exit code 1 -> goneId verified absent (succeeds); stillPresentId stays failed; externalOnlyId deletes DB row during CLI call yet leaves external rollout on disk (stays failed!).
  const failingRunner: CommandRunnerFunction = async (_cmd, args) => {
    if (args[2] === externalOnlyId) {
      const wdb = new DatabaseSync(dbPath);
      wdb.prepare("DELETE FROM threads WHERE id = ?").run(externalOnlyId);
      wdb.close();
    }
    const error = Object.assign(new Error(`Command failed in ${paths.codexHome}`), {
      code: 1,
      stderr: "Error: failed to delete session\n",
    });
    throw error;
  };
  const result = await codexAdapter.deleteSessions?.([goneId, stillPresentId, externalOnlyId], {
    paths,
    runner: failingRunner,
  });
  assert.deepEqual(result?.succeededIds, [goneId]);
  assert.deepEqual(
    (result?.failedIds ?? []).map((item) => item.id),
    [stillPresentId, externalOnlyId],
  );
  assert.match(result?.failedIds?.[0]?.error ?? "", /Codex CLI 无法删除该会话/);
  assert.equal((result?.failedIds?.[0]?.error ?? "").includes(paths.codexHome), false);

  // Case 2: permission denied in stderr with exit code 1 must NOT be treated as succeeded even when absent.
  const permDeniedResult = await codexAdapter.deleteSessions?.([goneId], {
    paths,
    runner: async () => {
      throw Object.assign(new Error("failed"), { code: 1, stderr: "Permission denied" });
    },
  });
  assert.deepEqual(permDeniedResult?.succeededIds, []);
  assert.match(permDeniedResult?.failedIds?.[0]?.error ?? "", /权限不足/);

  // Case 3: missing binary ENOENT must NOT be treated as succeeded.
  const enoentResult = await codexAdapter.deleteSessions?.([goneId], {
    paths,
    runner: async () => {
      throw Object.assign(new Error("spawn codex ENOENT"), { code: "ENOENT" });
    },
  });
  assert.deepEqual(enoentResult?.succeededIds, []);
  assert.match(enoentResult?.failedIds?.[0]?.error ?? "", /未找到 codex 命令/);

  // Case 4: mixed-case UUID resolves diskOnly session and deletes via safeDiskDelete without invoking CLI.
  const orphanFile = path.join(paths.codexHome, "sessions", `rollout-2026-12-26T05-28-00-${mixedCaseOrphanId}.jsonl`);
  fs.writeFileSync(orphanFile, "{}");
  let cliInvoked = 0;
  const mixedCaseResult = await codexAdapter.deleteSessions?.([mixedCaseOrphanId.toUpperCase()], {
    paths,
    runner: async () => {
      cliInvoked += 1;
      return { stdout: "", stderr: "" };
    },
    sessions: [
      cliSession(mixedCaseOrphanId, {
        provider: "codex",
        category: "orphan_files",
        metadata: { diskOnly: true },
      }),
    ],
  });
  assert.equal(cliInvoked, 0);
  assert.deepEqual(mixedCaseResult?.failedIds ?? [], []);
  assert.deepEqual(mixedCaseResult?.succeededIds, [mixedCaseOrphanId.toUpperCase()]);
  assert.equal(fs.existsSync(orphanFile), false);

  // Case 5: nested symlink inside sessions/ prevents verifyCodexSessionAbsent from reporting false success.
  const externalDir = path.join(path.dirname(paths.codexHome), "symlinked-sub");
  fs.mkdirSync(externalDir, { recursive: true });
  fs.symlinkSync(externalDir, path.join(paths.codexHome, "sessions", "linked"), "dir");
  const symlinkResult = await codexAdapter.deleteSessions?.([goneId], {
    paths,
    runner: failingRunner,
  });
  assert.deepEqual(symlinkResult?.succeededIds, []);
  assert.equal(symlinkResult?.failedIds?.length, 1);

  // Case 6: if pre-delete rollout_path read fails (e.g., DB not yet readable before CLI), do NOT falsely mark succeeded even if DB is valid & absent after CLI.
  const preReadFailPaths = fixturePaths();
  const preReadDbPath = path.join(preReadFailPaths.codexHome, "state_5.sqlite");
  const preReadFailResult = await codexAdapter.deleteSessions?.([goneId], {
    paths: preReadFailPaths,
    runner: async () => {
      const created = new DatabaseSync(preReadDbPath);
      created.exec("CREATE TABLE threads (id TEXT PRIMARY KEY, rollout_path TEXT, archived INTEGER);");
      created.close();
      throw Object.assign(new Error("failed"), { code: 1, stderr: "Error: failed to delete session\n" });
    },
  });
  assert.deepEqual(preReadFailResult?.succeededIds, []);
  assert.equal(preReadFailResult?.failedIds?.length, 1);

  // Case 7: stale row in Codex Desktop's read-only cache (sqlite/codex.db local_thread_catalog) does NOT block absence confirmation when state_5.sqlite and disk are clean.
  const staleCachePaths = fixturePaths();
  const staleStateDb = new DatabaseSync(path.join(staleCachePaths.codexHome, "state_5.sqlite"));
  staleStateDb.exec("CREATE TABLE threads (id TEXT PRIMARY KEY, rollout_path TEXT, archived INTEGER);");
  staleStateDb.close();
  fs.mkdirSync(path.join(staleCachePaths.codexHome, "sqlite"), { recursive: true });
  const staleCatalogDb = new DatabaseSync(path.join(staleCachePaths.codexHome, "sqlite", "codex.db"));
  staleCatalogDb.exec("CREATE TABLE local_thread_catalog (host_id TEXT, thread_id TEXT, missing_candidate INTEGER);");
  staleCatalogDb.prepare("INSERT INTO local_thread_catalog VALUES (?, ?, ?)").run("local", goneId, 1);
  staleCatalogDb.close();
  const staleCacheResult = await codexAdapter.deleteSessions?.([goneId], {
    paths: staleCachePaths,
    runner: failingRunner,
  });
  assert.deepEqual(staleCacheResult?.succeededIds, [goneId]);
  assert.deepEqual(staleCacheResult?.failedIds ?? [], []);
});

test("provider-first 清理会写入不阻断操作的审计记录", async () => {
  const paths = fixturePaths();
  const current = snapshot([], [
    cliSession("audit-session", {
      provider: "antigravity",
      category: "standalone_cli",
      paseoAgentId: undefined,
      bytes: 7,
    }),
  ]);
  const result = await executeCleanup(
    {
      preset: "custom",
      cascadeDeleteCli: false,
      includeNativeSubagents: false,
      cliTargets: [{ provider: "antigravity", sessionId: "audit-session" }],
      confirm: true,
    },
    {
      ...depsFor(current, []),
      paths,
      adapters: new Map([
        [
          "antigravity",
          {
            ...antigravityAdapter,
            deleteSessions: async (ids: string[]) => ({ succeededIds: ids }),
          },
        ],
      ]),
    },
  );
  assert.equal(result.cliDeletedCount, 1);
  const auditPath = path.join(paths.paseoHome, "session-manager-audit.jsonl");
  const lines = fs.readFileSync(auditPath, "utf8").trim().split("\n");
  assert.equal(lines.length, 1);
  const event = JSON.parse(lines[0]) as Record<string, unknown>;
  assert.equal(event.operation, "cleanup");
  assert.equal(event.succeeded, 1);
  assert.deepEqual(event.requestedCliTargets, [
    { provider: "antigravity", sessionId: "audit-session" },
  ]);
});

test("provider-first 清理 preset 独立选择归档、孤儿和缺失 payload", async () => {
  const current = snapshot([], [
    cliSession("archived-cli", {
      provider: "codex",
      category: "standalone_cli",
      archived: true,
      providerState: "archived",
    }),
    cliSession("orphan-cli", {
      provider: "antigravity",
      category: "orphan_files",
      providerState: "disk_only",
      metadata: { diskOnly: true },
    }),
    cliSession("missing-payload", {
      provider: "opencode",
      category: "ghost_record",
      providerState: "missing",
      storageState: { indexPresent: true, payloadPresent: false, diskOnly: false, backupCount: 0 },
      integrity: { indexPayloadMatch: false, issues: ["payload_missing"] },
    }),
    cliSession("idle-cli", {
      provider: "claude",
      category: "standalone_cli",
      archived: false,
      providerState: "idle",
    }),
  ]);
  const deps = depsFor(current, []);
  const archived = await previewCleanup({
    preset: "archived_cli_sessions",
    cascadeDeleteCli: false,
    includeNativeSubagents: false,
  }, deps);
  assert.deepEqual(archived.cliTargets.map((item) => item.id), ["archived-cli"]);
  const orphans = await previewCleanup({
    preset: "provider_orphans",
    cascadeDeleteCli: false,
    includeNativeSubagents: false,
  }, deps);
  assert.deepEqual(orphans.cliTargets.map((item) => item.id).sort(), ["missing-payload", "orphan-cli"]);
  const missing = await previewCleanup({
    preset: "missing_payloads",
    cascadeDeleteCli: false,
    includeNativeSubagents: false,
  }, deps);
  assert.deepEqual(missing.cliTargets.map((item) => item.id), ["missing-payload"]);
});
