import os from "node:os";
import path from "node:path";
import fs from "node:fs";
import {
  cliProviderLabel,
  isJunkCliCategory,
  SessionInventorySnapshotSchema,
  type CliProviderId,
  type CliSession,
  type PaseoAgent,
  type ProviderSummary,
  type SessionInventorySnapshot,
} from "../shared/session-contracts";
import { scanPaseo, type PaseoScanResult } from "./paseo-scanner";
import { cliAdapters } from "./adapters/registry";
import type { ScanPaths } from "./adapters/types";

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

function sessionKey(session: Pick<CliSession, "provider" | "id">): string {
  return `cli:${session.provider}:${session.id}`;
}

function addReason(
  object: { protected: boolean; protectionReasons: CliSession["protectionReasons"] },
  reason: CliSession["protectionReasons"][number],
): boolean {
  const changed = !object.protected || !object.protectionReasons.includes(reason);
  object.protected = true;
  if (!object.protectionReasons.includes(reason)) {
    object.protectionReasons.push(reason);
  }
  return changed;
}

function isActivePaseoAgent(agent: PaseoAgent): boolean {
  return (
    !agent.archivedAt ||
    agent.lastStatus === "running" ||
    agent.lastStatus === "idle" ||
    agent.lastStatus === "initializing"
  );
}

function isRunningCliSession(session: CliSession): boolean {
  if (session.provider !== "antigravity") {
    return false;
  }
  const status = session.metadata?.status;
  const notFullyIdle = session.metadata?.not_fully_idle;
  return (
    status === "CASCADE_RUN_STATUS_RUNNING" ||
    notFullyIdle === 1 ||
    notFullyIdle === "1" ||
    notFullyIdle === true
  );
}

function processProvider(kind: "antigravity" | "codex" | "opencode"): CliProviderId {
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

function descendantsOf(
  root: CliSession,
  sessions: CliSession[],
): CliSession[] {
  const result: CliSession[] = [];
  const visited = new Set<string>([sessionKey(root)]);
  const pending = [root];
  while (pending.length > 0) {
    const parent = pending.shift();
    if (!parent) {
      continue;
    }
    for (const child of sessions) {
      if (
        child.provider !== parent.provider ||
        child.parentCliSessionId !== parent.id
      ) {
        continue;
      }
      const key = sessionKey(child);
      if (visited.has(key)) {
        continue;
      }
      visited.add(key);
      result.push(child);
      pending.push(child);
    }
  }
  return result;
}

function addSessionKey(
  target: Set<string>,
  session: CliSession,
): void {
  target.add(sessionKey(session));
}

function bytesForKeys(keys: Set<string>, byKey: Map<string, CliSession>): number {
  let bytes = 0;
  for (const key of keys) {
    bytes += byKey.get(key)?.bytes ?? 0;
  }
  return bytes;
}

function countByProvider(
  keys: Set<string>,
  byKey: Map<string, CliSession>,
  provider: CliProviderId,
): number {
  let count = 0;
  for (const key of keys) {
    if (byKey.get(key)?.provider === provider) {
      count += 1;
    }
  }
  return count;
}

async function installedProviders(paths: ScanPaths): Promise<Record<CliProviderId, boolean>> {
  const checks = await Promise.all([
    fs.promises
      .stat(path.join(paths.antigravityHome, "conversation_summaries.db"))
      .then(() => true)
      .catch(() => false),
    fs.promises
      .stat(path.join(paths.codexHome, "state_5.sqlite"))
      .then(() => true)
      .catch(() => false),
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
  processes: PaseoScanResult["processes"],
  callerEnv: Record<string, string | undefined>,
): void {
  const sessionsByKey = new Map(sessions.map((session) => [sessionKey(session), session]));
  const agentsById = new Map(agents.map((agent) => [agent.id, agent]));

  const matchingSessions = (agent: PaseoAgent): CliSession[] =>
    agent.provider && agent.cliSessionId
      ? sessions.filter(
          (session) =>
            session.provider === agent.provider && session.id === agent.cliSessionId,
        )
      : [];

  const addAgentReason = (
    agent: PaseoAgent,
    reason: CliSession["protectionReasons"][number],
  ): void => {
    addReason(agent, reason);
  };

  const addSessionReason = (
    session: CliSession,
    reason: CliSession["protectionReasons"][number],
  ): void => {
    addReason(session, reason);
  };

  // Direct protection marks are completed before relationship propagation.
  for (const agent of agents) {
    if (isActivePaseoAgent(agent)) {
      addAgentReason(agent, "active_paseo_agent");
    }
  }

  const callerAgentId = callerEnv.PASEO_AGENT_ID;
  if (callerAgentId) {
    const caller = agentsById.get(callerAgentId);
    if (caller) {
      addAgentReason(caller, "current_caller_session");
      for (const session of matchingSessions(caller)) {
        addSessionReason(session, "current_caller_session");
      }
      for (const session of sessions) {
        if (session.paseoAgentId === caller.id) {
          addSessionReason(session, "current_caller_session");
        }
      }
    }
  }

  for (const process of processes) {
    if (!process.paseoAgentId) {
      continue;
    }
    const agent = process.paseoAgentId
      ? agentsById.get(process.paseoAgentId)
      : undefined;
    if (agent) {
      addAgentReason(agent, "active_process_detected");
      for (const session of sessions) {
        if (
          session.provider === processProvider(process.kind) &&
          session.id === agent.cliSessionId
        ) {
          addSessionReason(session, "active_process_detected");
        }
      }
    }
  }

  for (const session of sessions) {
    if (isRunningCliSession(session)) {
      addSessionReason(session, "running_cli_session");
    }
  }

  const callerConversationId = callerEnv.ANTIGRAVITY_CONVERSATION_ID;
  if (callerConversationId) {
    for (const agent of agents) {
      if (
        agent.provider === "antigravity" &&
        agent.cliSessionId === callerConversationId
      ) {
        addAgentReason(agent, "current_caller_session");
      }
    }
    for (const session of sessions.filter(
      (session) =>
        session.provider === "antigravity" && session.id === callerConversationId,
    )) {
      addSessionReason(session, "current_caller_session");
    }
  }

  // Propagate protection through both graphs until no new mark is added.
  const maxIterations = Math.max(1, (agents.length + sessions.length) * 4);
  let changed = true;
  let iterations = 0;
  while (changed && iterations < maxIterations) {
    changed = false;
    iterations += 1;

    for (const session of sessions) {
      if (!session.protected) {
        continue;
      }

      const directReason = session.protectionReasons.find(
        (reason) =>
          reason === "running_cli_session" ||
          reason === "current_caller_session",
      );
      if (directReason) {
        for (const agent of agents) {
          if (
            agent.provider !== session.provider ||
            agent.cliSessionId !== session.id
          ) {
            continue;
          }
          changed = addReason(agent, directReason) || changed;
        }
      }

      if (session.parentCliSessionId) {
        const parent = sessionsByKey.get(
          sessionKey({ provider: session.provider, id: session.parentCliSessionId }),
        );
        if (parent) {
          changed = addReason(parent, "linked_to_active_paseo") || changed;
        }
      }

      for (const child of sessions) {
        if (
          child.provider === session.provider &&
          child.parentCliSessionId === session.id &&
          child.category === "native_subagent"
        ) {
          changed = addReason(child, "linked_to_active_paseo") || changed;
        }
      }
    }

    for (const agent of agents) {
      if (!agent.protected) {
        continue;
      }
      if (agent.parentAgentId) {
        const parent = agentsById.get(agent.parentAgentId);
        if (parent) {
          changed = addReason(parent, "has_active_child_agent") || changed;
        }
      }
      for (const session of matchingSessions(agent)) {
        changed = addReason(session, "linked_to_active_paseo") || changed;
      }
    }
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
    if (!session.protected && isJunkCliCategory(session.category)) {
      addSessionKey(junk, session);
      addSessionKey(total, session);
    }
    if (
      !session.protected &&
      (session.category === "standalone_cli" || session.category === "auto_review")
    ) {
      addSessionKey(standalone, session);
    }
    if (
      !session.protected &&
      session.category === "native_subagent" &&
      !session.paseoAgentId
    ) {
      addSessionKey(total, session);
    }
  }

  for (const session of sessions) {
    if (
      session.protected ||
      !session.paseoAgentId ||
      !archivedAgents.has(session.paseoAgentId)
    ) {
      continue;
    }
    addSessionKey(cleanableArchived, session);
    addSessionKey(total, session);
    for (const child of descendantsOf(session, sessions)) {
      if (!child.protected && child.category === "native_subagent") {
        addSessionKey(cleanableArchived, child);
        addSessionKey(total, child);
      }
    }
  }

  for (const key of [...total]) {
    if (!byKey.has(key)) {
      total.delete(key);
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
  return cliAdapters.map((adapter) => {
    const providerSessions = sessions.filter(
      (session) => session.provider === adapter.id,
    );
    const providerStats = stats.get(adapter.id);
    const totalBytes =
      providerSessions.reduce((sum, session) => sum + session.bytes, 0) +
      (providerStats?.databaseBytes ?? 0);
    return {
      provider: adapter.id,
      label: adapter.label || cliProviderLabel(adapter.id),
      installed: installed[adapter.id],
      totalCount: providerSessions.length,
      activeCount: providerSessions.filter(
        (session) =>
          session.category === "paseo_active" || isRunningCliSession(session),
      ).length,
      cleanableCount: countByProvider(totalReclaimable, new Map(providerSessions.map((session) => [sessionKey(session), session])), adapter.id),
      junkCount: countByProvider(junk, new Map(providerSessions.map((session) => [sessionKey(session), session])), adapter.id),
      totalBytes,
      reclaimableBytes: [...totalReclaimable]
        .filter((key) => key.startsWith(`cli:${adapter.id}:`))
        .reduce((sum, key) =>
          sum + (providerSessions.find((session) => sessionKey(session) === key)?.bytes ?? 0),
        0),
      projectCount: providerStats?.projectCount,
      worktreeCount: providerStats?.worktreeCount,
    };
  });
}

function cacheKey(paths: ScanPaths, callerEnv: Record<string, string | undefined>): string {
  return JSON.stringify({
    paths,
    paseoAgentId: callerEnv.PASEO_AGENT_ID,
    antigravityConversationId: callerEnv.ANTIGRAVITY_CONVERSATION_ID,
  });
}

export async function scanSessions(
  options: ScanOptions = {},
): Promise<SessionInventorySnapshot> {
  const now = Date.now();
  const ttl = options.cacheTtlMs ?? 5000;
  const paths = { ...defaultScanPaths(), ...(options.paths ?? {}) };
  const callerEnv = options.callerEnv ?? process.env;
  const key = cacheKey(paths, callerEnv);
  if (
    !options.forceRefresh &&
    cache &&
    cache.key === key &&
    now - cache.at < ttl
  ) {
    return cache.snapshot;
  }

  const warnings: string[] = [];
  let paseo: PaseoScanResult;
  try {
    paseo = await scanPaseo(paths, options.listProcesses);
    warnings.push(...paseo.warnings);
  } catch (error) {
    warnings.push(`Paseo 扫描失败: ${String(error)}`);
    paseo = {
      agents: [],
      rootTrees: [],
      dbBytes: 0,
      warnings: [],
      processes: [],
    };
  }

  const providerStats = new Map<
    CliProviderId,
    { databaseBytes?: number; projectCount?: number; worktreeCount?: number }
  >();
  const sessions: CliSession[] = [];
  for (const adapter of cliAdapters) {
    try {
      sessions.push(
        ...(await adapter.scan({
          paths,
          paseo,
          warnings,
          listProcesses: options.listProcesses,
          providerStats,
        })),
      );
    } catch (error) {
      warnings.push(`${adapter.label} 扫描失败: ${String(error)}`);
    }
  }

  const unique = uniqueSessions(sessions);
  protectSessions(paseo.agents, unique, paseo.processes, callerEnv);

  const byKey = new Map(unique.map((session) => [sessionKey(session), session]));
  for (const tree of paseo.rootTrees) {
    const treeAgentIds = new Set(tree.agents.map((agent) => agent.id));
    const treeSessions = unique.filter(
      (session) => session.paseoAgentId && treeAgentIds.has(session.paseoAgentId),
    );
    const treeKeys = new Set<string>();
    for (const session of treeSessions) {
      addSessionKey(treeKeys, session);
      for (const child of descendantsOf(session, unique)) {
        addSessionKey(treeKeys, child);
      }
    }
    tree.cliBytes = bytesForKeys(treeKeys, byKey);
  }

  const cleanableSets = buildReclaimSets(paseo.agents, unique);
  const junkBytes = bytesForKeys(cleanableSets.junk, byKey);
  const standaloneBytes = bytesForKeys(cleanableSets.standalone, byKey);
  const cleanableArchivedBytes = bytesForKeys(cleanableSets.cleanableArchived, byKey);
  const sessionBytes = unique.reduce((sum, session) => sum + session.bytes, 0);
  const databaseBytes = [...providerStats.values()].reduce(
    (sum, stats) => sum + (stats.databaseBytes ?? 0),
    0,
  );
  const installed = await installedProviders(paths);
  const providers = buildProviderSummaries(
    unique,
    providerStats,
    installed,
    cleanableSets.total,
    cleanableSets.junk,
  );
  const activePaseoCount = paseo.agents.filter((agent) => !agent.archivedAt).length;
  const archivedPaseoCount = paseo.agents.filter((agent) => Boolean(agent.archivedAt)).length;
  const runningProcesses = paseo.processes.map((process) => ({
    pid: process.pid,
    provider: processProvider(process.kind),
    agentId: process.paseoAgentId,
    rssBytes: process.rssBytes,
    elapsed: process.elapsed,
    command: process.command,
  }));

  const snapshot = SessionInventorySnapshotSchema.parse({
    generatedAt: new Date(now).toISOString(),
    paseoAgents: paseo.agents,
    paseoRootTrees: paseo.rootTrees,
    cliSessions: unique,
    runningProcesses,
    providers,
    summary: {
      activePaseoCount,
      archivedPaseoCount,
      paseoRootTreeCount: paseo.rootTrees.length,
      cleanableArchivedBytes,
      cliJunkCount: cleanableSets.junk.size,
      cliJunkBytes: junkBytes,
      standaloneCliCount: cleanableSets.standalone.size,
      standaloneCliBytes: standaloneBytes,
      totalReclaimableCount: cleanableSets.total.size,
      totalReclaimableBytes: bytesForKeys(cleanableSets.total, byKey),
      paseoDbBytes: paseo.dbBytes,
      totalCliDiskBytes: sessionBytes + databaseBytes,
    },
    warnings,
    installed,
  });
  cache = { key, at: now, snapshot };
  return snapshot;
}

export function clearScanCache(): void {
  cache = undefined;
}

export { normalizeTimestampToIso } from "./adapters/types";
