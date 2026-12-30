import os from "node:os";
import path from "node:path";
import fs from "node:fs";
import {
  cliProviderLabel,
  isCleanableJunkCliCategory,
  type CliProviderId,
  type CliSession,
  type SessionCapabilities,
  type SessionProject,
  type PaseoAgent,
  type ProviderSummary,
  type SessionInventorySnapshot,
} from "../shared/session-contracts";
import {
  inspectProcesses,
  type ProcessInfo,
} from "./process-inspector";
import {
  scanPaseoCore,
  isActiveAgent,
  type PaseoScanResult,
} from "./paseo-scanner";
import { cliAdapters, cliAdapterRegistry } from "./adapters/registry";
import type { ScanPaths } from "./adapters/types";
import { createProtectionEvaluator } from "./protection";
import { mapWithConcurrency } from "./concurrency";

export const defaultScanPaths = (): ScanPaths => {
  const home = os.homedir();
  return {
    paseoHome: process.env.PASEO_HOME || path.join(home, ".paseo"),
    antigravityHome: path.join(home, ".gemini", "antigravity-cli"),
    codexHome: process.env.CODEX_HOME || path.join(home, ".codex"),
    opencodeHome: path.join(home, ".local", "share", "opencode"),
    claudeHome: path.join(home, ".claude"),
  };
};

export interface ScanOptions {
  paths?: Partial<ScanPaths>;
  forceRefresh?: boolean;
  listProcesses?: () => string | Promise<string>;
  callerEnv?: Record<string, string | undefined>;
  cacheTtlMs?: number;
}

let cache:
  | {
      key: string;
      at: number;
      snapshot: SessionInventorySnapshot;
    }
  | undefined;
let cacheGeneration = 0;
const inFlight = new Map<
  string,
  {
    generation: number;
    forceRefresh: boolean;
    promise: Promise<SessionInventorySnapshot>;
  }
>();
let scanSequence = 0;
let latestCacheSequence = 0;
const processListerIds = new WeakMap<Function, number>();
let nextProcessListerId = 1;

function sessionKey(session: Pick<CliSession, "provider" | "id">): string {
  return `cli:${session.provider}:${session.id}`;
}

function isRunningCliSession(session: CliSession): boolean {
  const status = session.metadata?.status;
  const notFullyIdle = session.metadata?.not_fully_idle;
  return (
    status === "CASCADE_RUN_STATUS_RUNNING" ||
    notFullyIdle === 1 ||
    notFullyIdle === "1" ||
    notFullyIdle === true ||
    session.metadata?.activeTurn === true ||
    session.metadata?.busy === true ||
    session.metadata?.recentActivity === true
  );
}

function capabilitiesForProvider(provider: CliProviderId): SessionCapabilities {
  const declared = cliAdapterRegistry.get(provider)?.capabilities ?? {};
  return {
    delete: declared.delete === true,
    archive: declared.archive === true,
    unarchive: declared.unarchive === true,
    compact: declared.compact === true,
    stop: declared.stop === true,
  };
}

function providerFirstState(session: CliSession): {
  providerState: NonNullable<CliSession["providerState"]>;
  storageState: NonNullable<CliSession["storageState"]>;
  integrity: NonNullable<CliSession["integrity"]>;
} {
  const diskOnly = session.category === "orphan_files" || session.metadata?.diskOnly === true;
  const missing = session.category === "ghost_record" || session.rolloutMissing === true;
  const indexPresent = !diskOnly;
  const payloadPresent = !missing && !diskOnly;
  const issues: string[] = [];
  if (!indexPresent) issues.push("index_missing");
  if (!payloadPresent) issues.push("payload_missing");
  const providerState = missing
    ? "missing"
    : diskOnly
      ? "disk_only"
      : session.archived
        ? "archived"
        : isRunningCliSession(session)
          ? "active"
          : "idle";
  return {
    providerState,
    storageState: {
      indexPresent,
      payloadPresent,
      diskOnly,
      backupCount: typeof session.metadata?.backupCount === "number"
        ? Math.max(0, Math.floor(session.metadata.backupCount))
        : 0,
    },
    integrity: {
      indexPayloadMatch: indexPresent && payloadPresent,
      issues,
    },
  };
}

function hydrateProviderFirstModel(sessions: CliSession[]): SessionProject[] {
  const projects = new Map<string, SessionProject>();
  for (const session of sessions) {
    const state = providerFirstState(session);
    session.providerState = state.providerState;
    session.storageState = state.storageState;
    session.integrity = state.integrity;
    session.capabilities = capabilitiesForProvider(session.provider);
    const metadata = session.metadata ?? {};
    const projectId = typeof metadata.projectId === "string" ? metadata.projectId : undefined;
    const workspaceId = typeof metadata.workspaceId === "string" ? metadata.workspaceId : undefined;
    const workspaceName = typeof metadata.workspaceName === "string" ? metadata.workspaceName : undefined;
    const projectName = typeof metadata.projectName === "string" ? metadata.projectName : undefined;
    const branch = typeof metadata.gitBranch === "string" ? metadata.gitBranch : undefined;
    if (!session.cwd && !projectId && !workspaceId) {
      continue;
    }
    const cwd = session.cwd ? path.resolve(session.cwd) : undefined;
    const id = projectId ?? cwd ?? workspaceId as string;
    const project: SessionProject = {
      id,
      name: projectName ?? workspaceName ?? (cwd ? path.basename(cwd) || cwd : id),
      cwd,
      workspaceId,
      workspaceName,
      branch,
      sources: [
        ...(projectId ? ["provider_project"] : []),
        ...(workspaceId ? ["provider_workspace"] : []),
        ...(cwd ? ["cwd"] : []),
      ],
    };
    session.project = project;
    projects.set(id, project);
  }
  return [...projects.values()].sort((left, right) => left.id.localeCompare(right.id));
}

function processProvider(kind: ProcessInfo["kind"]): CliProviderId {
  return kind;
}

function uniqueSessions(sessions: CliSession[]): CliSession[] {
  const seen = new Set<string>();
  const result: CliSession[] = [];
  for (const session of sessions) {
    const key = sessionKey(session);
    if (seen.has(key)) {
      continue;
    }
    seen.add(key);
    result.push(session);
  }
  return result;
}

function bytesForKeys(keys: Set<string>, byKey: Map<string, CliSession>): number {
  let bytes = 0;
  for (const key of keys) {
    bytes += byKey.get(key)?.bytes ?? 0;
  }
  return bytes;
}

async function installedProviders(paths: ScanPaths): Promise<Record<CliProviderId, boolean>> {
  const codexInstalled = fs.promises
    .readdir(paths.codexHome, { withFileTypes: true })
    .then((entries) => entries.some((entry) => entry.isFile() && /^state_\d+\.sqlite$/.test(entry.name)))
    .catch(() => false);
  const checks = await Promise.all([
    fs.promises
      .stat(path.join(paths.antigravityHome, "conversation_summaries.db"))
      .then(() => true)
      .catch(() => false),
    codexInstalled,
    fs.promises
      .stat(path.join(paths.opencodeHome, "opencode.db"))
      .then(() => true)
      .catch(() => false),
    fs.promises
      .stat(path.join(paths.claudeHome, "projects"))
      .then((stat) => stat.isDirectory())
      .catch(() => false),
  ]);
  return {
    antigravity: checks[0],
    codex: checks[1],
    opencode: checks[2],
    claude: checks[3],
  };
}

function protectSessions(
  agents: PaseoAgent[],
  sessions: CliSession[],
  processes: ProcessInfo[],
  callerEnv: Record<string, string | undefined>,
): void {
  const runningProcesses = processes.map((process) => ({
    pid: process.pid,
    provider: processProvider(process.kind),
    agentId: process.paseoAgentId,
    rssBytes: process.rssBytes,
    elapsed: process.elapsed,
    command: process.command,
  }));
  const evaluator = createProtectionEvaluator(
    {
      paseoAgents: agents,
      cliSessions: sessions,
      runningProcesses,
    } as SessionInventorySnapshot,
    { callerEnv },
  );
  for (const agent of agents) {
    const result = evaluator.paseoAgent(agent);
    agent.protected = result.protected;
    agent.protectionReasons = result.protected ? [...result.reasons] : [];
  }
  for (const session of sessions) {
    const result = evaluator.cliSession(session);
    session.protected = result.protected;
    session.protectionReasons = result.protected ? [...result.reasons] : [];
  }
}

async function linkPaseoAndCli(
  paseo: PaseoScanResult,
  sessions: CliSession[],
  missingCheckProviders: Set<CliProviderId> = new Set(),
): Promise<void> {
  const paseoManagedCwd = /(?:^|[/\\])\.paseo[/\\](?:worktrees|workspaces|managed)(?:[/\\]|$)/i;
  const activeCwds = new Set(
    paseo.agents
      .filter((agent) => isActiveAgent(agent) && agent.cwd)
      .map((agent) => path.resolve(agent.cwd as string)),
  );
  const missingCwdSessions = sessions.filter((session) => {
    const desktopOrIde = session.sourceClient === "Codex 桌面端" || session.sourceClient === "VS Code / IDE";
    return !paseo.agentByProviderSession?.has(`${session.provider}:${session.id}`) &&
      session.category === "standalone_cli" && !desktopOrIde && session.cwd && paseoManagedCwd.test(session.cwd) && !activeCwds.has(path.resolve(session.cwd));
  });
  const missingBySession = new Map<string, boolean>();
  await mapWithConcurrency(missingCwdSessions, 16, async (session) => {
    try {
      await fs.promises.stat(session.cwd as string);
      missingBySession.set(sessionKey(session), false);
    } catch (error) {
      missingBySession.set(sessionKey(session), (error as NodeJS.ErrnoException)?.code === "ENOENT");
    }
  });
  for (const session of sessions) {
    const linked = paseo.agentByProviderSession?.get(
      `${session.provider}:${session.id}`,
    );
    if (!linked) {
      session.paseoAgentId = undefined;
      session.paseoRootAgentId = undefined;
      const desktopOrIde = session.sourceClient === "Codex 桌面端" || session.sourceClient === "VS Code / IDE";
      const missingCwd = missingBySession.get(sessionKey(session)) ?? false;
      if (session.category === "standalone_cli" && !desktopOrIde && session.cwd && missingCwd) {
        session.category = "paseo_orphan";
        session.sourceClient = "Paseo 已删";
      }
      continue;
    }
    session.sourceClient = "Paseo";
    session.paseoAgentId = linked.id;
    session.paseoRootAgentId = (
      paseo.rootAgentIdByAgentId ?? paseo.rootAgentById
    )?.get(linked.id);
    session.category = linked.archivedAt ? "paseo_archived" : "paseo_active";
  }
  const cliKeys = new Set(sessions.map((session) => `${session.provider}:${session.id}`));
  for (const agent of paseo.agents) {
    if (
      !agent.provider ||
      !agent.cliSessionId ||
      !missingCheckProviders.has(agent.provider as CliProviderId)
    ) {
      agent.cliSessionMissing = undefined;
      continue;
    }
    agent.cliSessionMissing = !cliKeys.has(`${agent.provider}:${agent.cliSessionId}`);
  }
}

function buildReclaimSets(
  paseo: PaseoAgent[],
  sessions: CliSession[],
): {
  cleanableArchived: Set<string>;
  junk: Set<string>;
  standalone: Set<string>;
  total: Set<string>;
} {
  const byKey = new Map(sessions.map((session) => [sessionKey(session), session]));
  const childrenByKey = new Map<string, CliSession[]>();
  for (const session of sessions) {
    if (!session.parentCliSessionId) {
      continue;
    }
    const parentKey = sessionKey({
      provider: session.provider,
      id: session.parentCliSessionId,
    });
    const children = childrenByKey.get(parentKey) ?? [];
    children.push(session);
    childrenByKey.set(parentKey, children);
  }

  const cleanableArchived = new Set<string>();
  const junk = new Set<string>();
  const standalone = new Set<string>();
  const total = new Set<string>();
  const archivedAgents = new Set(
    paseo
      .filter((agent) => Boolean(agent.archivedAt) && !agent.protected)
      .map((agent) => agent.id),
  );

  for (const session of sessions) {
    const key = sessionKey(session);
    if (
      !session.protected &&
      isCleanableJunkCliCategory(session.category)
    ) {
      junk.add(key);
      total.add(key);
    }
    if (
      !session.protected &&
      (session.category === "standalone_cli" || session.category === "auto_review")
    ) {
      standalone.add(key);
    }
  }

  const pendingArchived: CliSession[] = sessions.filter(
    (session) =>
      !session.protected &&
      Boolean(session.paseoAgentId) &&
      archivedAgents.has(session.paseoAgentId as string),
  );
  const visitedArchived = new Set<string>();
  let archivedIndex = 0;
  while (archivedIndex < pendingArchived.length) {
    const session = pendingArchived[archivedIndex++];
    if (!session) {
      continue;
    }
    const key = sessionKey(session);
    if (visitedArchived.has(key)) {
      continue;
    }
    visitedArchived.add(key);
    if (!session.protected) {
      cleanableArchived.add(key);
      total.add(key);
    }
    for (const child of childrenByKey.get(key) ?? []) {
      if (!child.protected && child.category === "native_subagent") {
        pendingArchived.push(child);
      }
    }
  }

  const pendingNative = sessions.filter(
    (session) => {
      if (
        session.protected ||
        session.category !== "native_subagent" ||
        session.paseoAgentId
      ) {
        return false;
      }
      const parentKey = session.parentCliSessionId
        ? sessionKey({ provider: session.provider, id: session.parentCliSessionId })
        : undefined;
      return parentKey ? total.has(parentKey) : session.sourceClient === "Paseo";
    },
  );
  const visitedNative = new Set<string>();
  let nativeIndex = 0;
  while (nativeIndex < pendingNative.length) {
    const session = pendingNative[nativeIndex++];
    if (!session) {
      continue;
    }
    const key = sessionKey(session);
    if (visitedNative.has(key)) {
      continue;
    }
    visitedNative.add(key);
    if (!session.protected && !session.paseoAgentId) {
      total.add(key);
      for (const child of childrenByKey.get(key) ?? []) {
        if (
          !child.protected &&
          child.category === "native_subagent" &&
          !child.paseoAgentId
        ) {
          pendingNative.push(child);
        }
      }
    }
  }

  return { cleanableArchived, junk, standalone, total };
}

function buildProviderSummaries(
  sessions: CliSession[],
  stats: Map<CliProviderId, { databaseBytes?: number; projectCount?: number; worktreeCount?: number }>,
  installed: Record<CliProviderId, boolean>,
  totalReclaimable: Set<string>,
  junk: Set<string>,
): ProviderSummary[] {
  interface ProviderAggregate {
    totalCount: number;
    activeCount: number;
    totalBytes: number;
    cleanableCount: number;
    cleanableBytes: number;
    junkCount: number;
  }
  const aggregates = new Map<CliProviderId, ProviderAggregate>();
  for (const adapter of cliAdapters) {
    aggregates.set(adapter.id, {
      totalCount: 0,
      activeCount: 0,
      totalBytes: stats.get(adapter.id)?.databaseBytes ?? 0,
      cleanableCount: 0,
      cleanableBytes: 0,
      junkCount: 0,
    });
  }
  for (const session of sessions) {
    const aggregate = aggregates.get(session.provider);
    if (!aggregate) {
      continue;
    }
    const key = sessionKey(session);
    aggregate.totalCount += 1;
    aggregate.totalBytes += session.bytes;
    if (session.category === "paseo_active" || isRunningCliSession(session)) {
      aggregate.activeCount += 1;
    }
    if (totalReclaimable.has(key)) {
      aggregate.cleanableCount += 1;
      aggregate.cleanableBytes += session.bytes;
    }
    if (junk.has(key)) {
      aggregate.junkCount += 1;
    }
  }
  return cliAdapters.map((adapter) => {
    const aggregate = aggregates.get(adapter.id) as ProviderAggregate;
    const providerStats = stats.get(adapter.id);
    return {
      provider: adapter.id,
      label: adapter.label || cliProviderLabel(adapter.id),
      installed: installed[adapter.id],
      totalCount: aggregate.totalCount,
      activeCount: aggregate.activeCount,
      cleanableCount: aggregate.cleanableCount,
      junkCount: aggregate.junkCount,
      totalBytes: aggregate.totalBytes,
      reclaimableBytes: aggregate.cleanableBytes,
      projectCount: providerStats?.projectCount,
      worktreeCount: providerStats?.worktreeCount,
    };
  });
}

function applyTreeCliBytes(
  paseo: PaseoScanResult,
  sessions: CliSession[],
): void {
  const byKey = new Map(sessions.map((session) => [sessionKey(session), session]));
  const childrenByKey = new Map<string, CliSession[]>();
  for (const session of sessions) {
    if (!session.parentCliSessionId) {
      continue;
    }
    const parentKey = sessionKey({ provider: session.provider, id: session.parentCliSessionId });
    const children = childrenByKey.get(parentKey) ?? [];
    children.push(session);
    childrenByKey.set(parentKey, children);
  }
  const rootByAgent =
    paseo.rootAgentIdByAgentId ?? paseo.rootAgentById ?? new Map<string, string>();
  const sessionRoot = new Map<string, string>();
  const pending: Array<{ session: CliSession; root: string }> = [];
  for (const session of sessions) {
    if (session.paseoAgentId) {
      const root = rootByAgent.get(session.paseoAgentId);
      if (root) {
        pending.push({ session, root });
      }
    }
  }
  let pendingIndex = 0;
  while (pendingIndex < pending.length) {
    const item = pending[pendingIndex++];
    if (!item) {
      continue;
    }
    const key = sessionKey(item.session);
    if (sessionRoot.has(key)) {
      continue;
    }
    sessionRoot.set(key, item.root);
    for (const child of childrenByKey.get(key) ?? []) {
      pending.push({ session: child, root: item.root });
    }
  }
  const bytesByRoot = new Map<string, number>();
  for (const [key, root] of sessionRoot) {
    bytesByRoot.set(root, (bytesByRoot.get(root) ?? 0) + (byKey.get(key)?.bytes ?? 0));
  }
  for (const tree of paseo.rootTrees) {
    tree.cliBytes = bytesByRoot.get(tree.rootAgentId) ?? 0;
  }
}

function emptyPaseoResult(): PaseoScanResult {
  return {
    agents: [],
    rootTrees: [],
    dbBytes: 0,
    warnings: [],
    processes: [],
    agentByProviderSession: new Map(),
    rootAgentIdByAgentId: new Map(),
  };
}

async function scanSessionsUncached(
  options: ScanOptions,
  paths: ScanPaths,
  callerEnv: Record<string, string | undefined>,
  now: number,
  generationAtStart: number,
  key: string,
  sequence: number | undefined,
  canPublishCache: boolean,
): Promise<SessionInventorySnapshot> {
  const warnings: string[] = [];
  const providerStats = new Map<
    CliProviderId,
    { databaseBytes?: number; projectCount?: number; worktreeCount?: number }
  >();
  const paseoPromise = scanPaseoCore(paths).catch((error) => {
    warnings.push(`Paseo 扫描失败: ${String(error)}`);
    return emptyPaseoResult();
  });
  const processesPromise = inspectProcesses(options.listProcesses, warnings);
  const installedPromise = installedProviders(paths);
  const successfulAdapterProviders = new Set<CliProviderId>();
  const adapterPromises = cliAdapters.map((adapter) =>
    adapter.scan({
      paths,
      warnings,
      listProcesses: options.listProcesses,
      providerStats,
    }).then((sessions) => {
      successfulAdapterProviders.add(adapter.id);
      return sessions;
    }).catch((error) => {
      warnings.push(`${adapter.label} 扫描失败: ${String(error)}`);
      return [] as CliSession[];
    }),
  );

  const [paseo, processes, adapterResults, installed] = await Promise.all([
    paseoPromise,
    processesPromise,
    Promise.all(adapterPromises),
    installedPromise,
  ]);
  warnings.push(...paseo.warnings);
  const unique = uniqueSessions(adapterResults.flat());
  const missingCheckProviders = new Set(
    [...successfulAdapterProviders].filter((provider) => installed[provider]),
  );
  await linkPaseoAndCli(paseo, unique, missingCheckProviders);
  const missingPaseoCliCount = paseo.agents.filter((agent) => agent.cliSessionMissing).length;
  const projects = hydrateProviderFirstModel(unique);
  protectSessions(paseo.agents, unique, processes, callerEnv);
  if (missingPaseoCliCount > 0) {
    const cleanableMissingCount = paseo.agents.filter(
      (agent) => agent.cliSessionMissing && !agent.protected,
    ).length;
    warnings.push(
      `检测到 ${missingPaseoCliCount} 条 Paseo 会话引用的底层 CLI 记录已不存在，其中 ${cleanableMissingCount} 条可从 Paseo 页面清理残留`,
    );
  }
  applyTreeCliBytes(paseo, unique);

  const byKey = new Map(unique.map((session) => [sessionKey(session), session]));
  const cleanableSets = buildReclaimSets(paseo.agents, unique);
  const junkBytes = bytesForKeys(cleanableSets.junk, byKey);
  const standaloneBytes = bytesForKeys(cleanableSets.standalone, byKey);
  let cleanableAgentBytes = 0;
  let cleanableArchivedCount = 0;
  let activePaseoCount = 0;
  let archivedPaseoCount = 0;
  let paseoOrphanCount = 0;
  let paseoOrphanBytes = 0;
  let paseoMissingCliCount = 0;
  let orphanFilesCount = 0;
  let orphanFilesBytes = 0;
  let sessionBytes = 0;
  for (const agent of paseo.agents) {
    if (agent.archivedAt) {
      archivedPaseoCount += 1;
      if (!agent.protected) {
        cleanableArchivedCount += 1;
        cleanableAgentBytes += agent.bytes;
      }
    } else {
      activePaseoCount += 1;
    }
    if (agent.cliSessionMissing) {
      paseoMissingCliCount += 1;
    }
  }
  for (const session of unique) {
    sessionBytes += session.bytes;
    if (session.protected) continue;
    if (session.category === "paseo_orphan") {
      paseoOrphanCount += 1;
      paseoOrphanBytes += session.bytes;
    } else if (session.category === "orphan_files") {
      orphanFilesCount += 1;
      orphanFilesBytes += session.bytes;
    }
  }
  const cleanableArchivedBytes = bytesForKeys(cleanableSets.cleanableArchived, byKey) + cleanableAgentBytes;
  const databaseBytes = [...providerStats.values()].reduce(
    (sum, stats) => sum + (stats.databaseBytes ?? 0),
    0,
  );
  const providers = buildProviderSummaries(
    unique,
    providerStats,
    installed,
    cleanableSets.total,
    cleanableSets.junk,
  );
  const runningProcesses = processes.map((process) => ({
    pid: process.pid,
    provider: processProvider(process.kind),
    agentId: process.paseoAgentId,
    rssBytes: process.rssBytes,
    elapsed: process.elapsed,
    command: process.command,
  }));
  const snapshot: SessionInventorySnapshot = {
    generatedAt: new Date(now).toISOString(),
    paseoAgents: paseo.agents,
    paseoRootTrees: paseo.rootTrees,
    cliSessions: unique,
    projects,
    runningProcesses,
    providers,
    summary: {
      activePaseoCount,
      archivedPaseoCount,
      cleanableArchivedCount,
      paseoRootTreeCount: paseo.rootTrees.length,
      cleanableArchivedBytes,
      cliJunkCount: cleanableSets.junk.size,
      cliJunkBytes: junkBytes,
      paseoOrphanCount,
      paseoOrphanBytes,
      paseoMissingCliCount,
      orphanFilesCount,
      orphanFilesBytes,
      standaloneCliCount: cleanableSets.standalone.size,
      standaloneCliBytes: standaloneBytes,
      totalReclaimableCount: paseo.agents.filter((agent) => Boolean(agent.archivedAt) && !agent.protected).length + cleanableSets.total.size,
      totalReclaimableBytes: bytesForKeys(cleanableSets.total, byKey) + cleanableAgentBytes,
      paseoDbBytes: paseo.dbBytes,
      totalCliDiskBytes: sessionBytes + databaseBytes,
    },
    warnings,
    installed,
  };
  if (
    generationAtStart === cacheGeneration &&
    canPublishCache &&
    sequence !== undefined &&
    latestCacheSequence === sequence
  ) {
    cache = {
      key,
      at: now,
      snapshot,
    };
  }
  return snapshot;
}

function cacheKey(
  paths: ScanPaths,
  callerEnv: Record<string, string | undefined>,
  listProcesses?: ScanOptions["listProcesses"],
): string {
  let processListerId = 0;
  if (typeof listProcesses === "function") {
    processListerId = processListerIds.get(listProcesses) ?? 0;
    if (processListerId === 0) {
      processListerId = nextProcessListerId++;
      processListerIds.set(listProcesses, processListerId);
    }
  }
  return [paths.paseoHome, paths.antigravityHome, paths.codexHome, paths.opencodeHome, paths.claudeHome, callerEnv.PASEO_AGENT_ID ?? "", callerEnv.ANTIGRAVITY_CONVERSATION_ID ?? "", processListerId].join("\0");
}

async function scanSessionsInternal(
  options: ScanOptions = {},
  retryOnGenerationChange = true,
): Promise<SessionInventorySnapshot> {
  const now = Date.now();
  const generationAtStart = cacheGeneration;
  const ttl = options.cacheTtlMs ?? 5000;
  const paths = { ...defaultScanPaths(), ...(options.paths ?? {}) };
  const callerEnv = options.callerEnv ?? process.env;
  const key = cacheKey(paths, callerEnv, options.listProcesses);
  const forceRefresh = options.forceRefresh === true;
  const canReadCache = !forceRefresh && ttl > 0;
  const canPublishCache = ttl > 0;
  if (canReadCache && cache && cache.key === key && now - cache.at < ttl) {
    return cache.snapshot;
  }
  const currentInFlight = inFlight.get(key);
  if (
    (forceRefresh || canReadCache) &&
    currentInFlight?.generation === generationAtStart &&
    (!forceRefresh || currentInFlight.forceRefresh)
  ) {
    return currentInFlight.promise;
  }
  const sequence = canPublishCache ? ++scanSequence : undefined;
  if (canPublishCache && sequence !== undefined) {
    latestCacheSequence = sequence;
  }
  const promise = scanSessionsUncached(
    options,
    paths,
    callerEnv,
    now,
    generationAtStart,
    key,
    sequence,
    canPublishCache,
  );
  if (canPublishCache) {
    inFlight.set(key, {
      generation: generationAtStart,
      forceRefresh,
      promise,
    });
  }
  try {
    const snapshot = await promise;
    if (
      retryOnGenerationChange &&
      forceRefresh &&
      generationAtStart !== cacheGeneration
    ) {
      return scanSessionsInternal(options, false);
    }
    return snapshot;
  } finally {
    if (canPublishCache && inFlight.get(key)?.promise === promise) {
      inFlight.delete(key);
    }
  }
}

export function scanSessions(
  options: ScanOptions = {},
): Promise<SessionInventorySnapshot> {
  return scanSessionsInternal(options);
}

export function clearScanCache(): void {
  invalidateScanCache();
}

export function invalidateScanCache(): void {
  cacheGeneration += 1;
  cache = undefined;
  inFlight.clear();
}

export { normalizeTimestampToIso } from "./adapters/types";
