import { z } from "zod";
import {
  CleanupPreviewSchema,
  CleanupResultSchema,
  formatBytes,
  type CleanupRequest,
  type CliProviderId,
  type CliSession,
  type PaseoAgent,
  type SessionInventorySnapshot,
} from "../shared/session-contracts";
import {
  defaultScanPaths,
  invalidateScanCache,
  scanSessions,
  type ScanOptions,
} from "./scanner";
import {
  assertSafeSessionId,
  invokeCommand,
  resolveBinary,
  resolvePaseoCli,
  type CommandRunner,
} from "./cli-runner";
import {
  createProtectionEvaluator,
  type ProtectionEvaluator,
} from "./protection";
import {
  cliAdapterRegistry,
} from "./adapters/registry";
import type {
  AdapterRuntime,
  CliSessionAdapter,
  ScanPaths,
} from "./adapters/types";

export type CleanupPreview = z.output<typeof CleanupPreviewSchema>;
export type CleanupResult = z.output<typeof CleanupResultSchema>;

export interface PaseoActionApi {
  agents?: {
    ref(agentId: string): {
      archive(): Promise<unknown>;
    };
  };
}

export interface CleanupEngineDeps {
  paths?: Partial<ScanPaths>;
  callerEnv?: Record<string, string | undefined>;
  runner?: CommandRunner;
  commandRunner?: CommandRunner;
  timeout?: number;
  timeoutMs?: number;
  maxBuffer?: number;
  settings?: {
    includeJunkInOneClick?: boolean;
    cascadeDeleteCli?: boolean;
  };
  paseo?: PaseoActionApi;
  adapters?: Map<CliProviderId, CliSessionAdapter>;
  scan?: (options: ScanOptions) => Promise<SessionInventorySnapshot>;
  scanSessions?: (options: ScanOptions) => Promise<SessionInventorySnapshot>;
  clearCache?: () => void;
}

let cleanupWriteTail: Promise<void> = Promise.resolve();

async function withCleanupWriteLock<T>(operation: () => Promise<T>): Promise<T> {
  const previous = cleanupWriteTail;
  let release!: () => void;
  cleanupWriteTail = new Promise<void>((resolve) => {
    release = resolve;
  });
  await previous;
  try {
    return await operation();
  } finally {
    release();
  }
}

interface MutableSelection {
  paseo: Map<string, PaseoAgent>;
  cli: Map<string, CliSession>;
  skipped: Map<string, CleanupPreview["protectedSkipped"][number]>;
}

function cliKey(session: Pick<CliSession, "provider" | "id">): string {
  return `${session.provider}:${session.id}`;
}

function selectedSkipKey(
  kind: string,
  id: string,
  provider?: CliProviderId,
): string {
  return `${kind}:${provider ?? ""}:${id}`;
}

function mergePaths(paths: Partial<ScanPaths> | undefined): ScanPaths {
  return { ...defaultScanPaths(), ...(paths ?? {}) };
}

function runtimeFromDeps(
  deps: CleanupEngineDeps,
  sessions?: CliSession[],
): AdapterRuntime {
  return {
    runner: deps.runner ?? deps.commandRunner,
    paths: mergePaths(deps.paths),
    env: deps.callerEnv
      ? { ...process.env, ...deps.callerEnv }
      : process.env,
    timeout: deps.timeoutMs ?? deps.timeout,
    timeoutMs: deps.timeoutMs ?? deps.timeout,
    maxBuffer: deps.maxBuffer,
    sessions,
  };
}

async function readSnapshot(
  deps: CleanupEngineDeps,
  forceRefresh: boolean,
): Promise<SessionInventorySnapshot> {
  const options: ScanOptions = {
    forceRefresh,
    paths: deps.paths,
    callerEnv: deps.callerEnv,
  };
  const scanner = deps.scan ?? deps.scanSessions;
  if (scanner) {
    return scanner(options);
  }
  return scanSessions(options);
}

function addSkipped(
  selected: MutableSelection,
  id: string,
  kind: string,
  reason: string,
  provider: CliProviderId | undefined,
  protectionReasons: CleanupPreview["protectedSkipped"][number]["protectionReasons"],
): void {
  const key = selectedSkipKey(kind, id, provider);
  if (selected.skipped.has(key)) {
    return;
  }
  selected.skipped.set(key, {
    id,
    kind,
    provider,
    reason,
    protectionReasons,
  });
}

function addPaseo(
  selected: MutableSelection,
  agent: PaseoAgent,
  snapshot: SessionInventorySnapshot,
  protection: ProtectionEvaluator,
  includeLinkedCli: boolean,
): boolean {
  const result = protection.paseoAgent(agent);
  if (result.protected) {
    addSkipped(
      selected,
      agent.id,
      "paseo_agent",
      `已保护 Paseo 会话，原因是${result.reasonText}`,
      undefined,
      result.reasons,
    );
    if (includeLinkedCli) {
      addProtectedCliForAgent(selected, agent, snapshot, protection);
    }
    return false;
  }
  selected.paseo.set(agent.id, agent);
  return true;
}

function addProtectedCliForAgent(
  selected: MutableSelection,
  agent: PaseoAgent,
  snapshot: SessionInventorySnapshot,
  protection: ProtectionEvaluator,
): void {
  for (const session of cliSessionsForAgent(agent, snapshot)) {
    const cliProtection = protection.cliSession(session);
    if (cliProtection.protected) {
      addSkipped(
        selected,
        session.id,
        "cli_session",
        `已保护 CLI 会话，原因是${cliProtection.reasonText}`,
        session.provider,
        cliProtection.reasons,
      );
    }
  }
}

function addCli(
  selected: MutableSelection,
  session: CliSession,
  snapshot: SessionInventorySnapshot,
  protection: ProtectionEvaluator,
): boolean {
  const result = protection.cliSession(session);
  if (result.protected) {
    addSkipped(
      selected,
      session.id,
      "cli_session",
      `已保护 CLI 会话，原因是${result.reasonText}`,
      session.provider,
      result.reasons,
    );
    return false;
  }
  selected.cli.set(cliKey(session), session);
  return true;
}

function cliSessionsForAgent(
  agent: PaseoAgent,
  snapshot: SessionInventorySnapshot,
): CliSession[] {
  return snapshot.cliSessions.filter(
    (session) =>
      session.paseoAgentId === agent.id ||
      (agent.provider === session.provider && agent.cliSessionId === session.id),
  );
}

function nativeDescendants(
  roots: CliSession[],
  snapshot: SessionInventorySnapshot,
): CliSession[] {
  const result: CliSession[] = [];
  const seen = new Set<string>();
  const pending = [...roots];
  while (pending.length > 0) {
    const parent = pending.shift();
    if (!parent) {
      continue;
    }
    for (const child of snapshot.cliSessions) {
      if (
        child.provider !== parent.provider ||
        child.parentCliSessionId !== parent.id ||
        child.category !== "native_subagent"
      ) {
        continue;
      }
      const key = cliKey(child);
      if (seen.has(key)) {
        continue;
      }
      seen.add(key);
      result.push(child);
      pending.push(child);
    }
  }
  return result;
}

function cascadeForAgents(
  selected: MutableSelection,
  agents: PaseoAgent[],
  snapshot: SessionInventorySnapshot,
  protection: ProtectionEvaluator,
  includeNativeSubagents: boolean,
): void {
  for (const agent of agents) {
    const direct = cliSessionsForAgent(agent, snapshot);
    for (const session of direct) {
      if (!includeNativeSubagents && session.category === "native_subagent") {
        continue;
      }
      addCli(selected, session, snapshot, protection);
    }
    if (includeNativeSubagents) {
      for (const child of nativeDescendants(direct, snapshot)) {
        addCli(selected, child, snapshot, protection);
      }
    }
  }
}

function pruneNativeSubagentsWithoutSelectedParents(
  selected: MutableSelection,
  snapshot: SessionInventorySnapshot,
): void {
  let changed = true;
  while (changed) {
    changed = false;
    for (const session of [...selected.cli.values()]) {
      if (session.category !== "native_subagent" || !session.parentCliSessionId) {
        continue;
      }
      const parent = snapshot.cliSessions.find(
        (candidate) =>
          candidate.provider === session.provider &&
          candidate.id === session.parentCliSessionId,
      );
      if (parent && !selected.cli.has(cliKey(parent))) {
        selected.cli.delete(cliKey(session));
        addSkipped(
          selected,
          session.id,
          "cli_session",
          "原生子会话的父 CLI 未纳入本次清理，已跳过删除",
          session.provider,
          [],
        );
        changed = true;
      }
    }
  }
}

function makeSelection(
  request: CleanupRequest,
  snapshot: SessionInventorySnapshot,
  deps: CleanupEngineDeps,
): { selected: MutableSelection; warnings: string[] } {
  const selected: MutableSelection = {
    paseo: new Map(),
    cli: new Map(),
    skipped: new Map(),
  };
  const warnings: string[] = [];
  const protection = createProtectionEvaluator(snapshot, {
    callerEnv: deps.callerEnv,
  });
  const archivedAgents = snapshot.paseoAgents.filter((agent) => Boolean(agent.archivedAt));
  const junk = snapshot.cliSessions.filter(
    (session) =>
      session.category === "empty_shell" ||
      session.category === "title_helper",
  );
  const ghostCount = snapshot.cliSessions.filter(
    (session) => session.category === "ghost_record",
  ).length;
  if (
    ghostCount > 0 &&
    (request.preset === "cli_junk" || request.preset === "all_cleanable")
  ) {
    warnings.push(
      `已跳过 ${ghostCount} 条仅剩索引记录、无本地文件的 Codex 历史条目（官方 CLI 暂不支持自动移除）`,
    );
  }

  if (request.preset === "archived_paseo") {
    const selectedAgents = archivedAgents.filter((agent) =>
      addPaseo(selected, agent, snapshot, protection, request.cascadeDeleteCli),
    );
    if (request.cascadeDeleteCli) {
      cascadeForAgents(
        selected,
        selectedAgents,
        snapshot,
        protection,
        request.includeNativeSubagents,
      );
    }
  } else if (request.preset === "cli_junk") {
    for (const session of junk) {
      addCli(selected, session, snapshot, protection);
    }
  } else if (request.preset === "all_cleanable") {
    const selectedAgents = archivedAgents.filter((agent) =>
      addPaseo(selected, agent, snapshot, protection, request.cascadeDeleteCli),
    );
    if (request.cascadeDeleteCli) {
      cascadeForAgents(
        selected,
        selectedAgents,
        snapshot,
        protection,
        request.includeNativeSubagents,
      );
    }
    if (deps.settings?.includeJunkInOneClick !== false) {
      for (const session of junk) {
        addCli(selected, session, snapshot, protection);
      }
    }
    if (request.includeNativeSubagents) {
      let changed = true;
      while (changed) {
        changed = false;
        for (const session of snapshot.cliSessions) {
          if (
            session.category !== "native_subagent" ||
            session.paseoAgentId ||
            selected.cli.has(cliKey(session))
          ) {
            continue;
          }
          const parent = session.parentCliSessionId
            ? snapshot.cliSessions.find(
                (candidate) =>
                  candidate.provider === session.provider &&
                  candidate.id === session.parentCliSessionId,
              )
            : undefined;
          if (!parent || selected.cli.has(cliKey(parent))) {
            const before = selected.cli.size;
            addCli(selected, session, snapshot, protection);
            changed ||= selected.cli.size !== before;
          }
        }
      }
    }
  } else if (request.preset === "paseo_tree") {
    const tree = snapshot.paseoRootTrees.find(
      (candidate) => candidate.rootAgentId === request.rootAgentId,
    );
    if (!tree) {
      warnings.push("未找到指定的 Paseo 根会话");
    } else {
      const selectedAgents: PaseoAgent[] = [];
      for (const agent of tree.agents) {
        if (!agent.archivedAt) {
          const result = protection.paseoAgent(agent);
          if (result.protected) {
            addSkipped(
              selected,
              agent.id,
              "paseo_agent",
              `已保护 Paseo 会话，原因是${result.reasonText}`,
              undefined,
              result.reasons,
            );
              if (request.cascadeDeleteCli) {
                addProtectedCliForAgent(selected, agent, snapshot, protection);
              }
          }
          continue;
        }
        if (addPaseo(selected, agent, snapshot, protection, request.cascadeDeleteCli)) {
          selectedAgents.push(agent);
        }
      }
      if (request.cascadeDeleteCli) {
        cascadeForAgents(
          selected,
          selectedAgents,
          snapshot,
          protection,
          request.includeNativeSubagents,
        );
      }
    }
  } else {
    const requestedAgentIds = new Set(request.paseoAgentIds ?? []);
    const selectedAgents: PaseoAgent[] = [];
    for (const agent of snapshot.paseoAgents) {
      if (!requestedAgentIds.has(agent.id)) {
        continue;
      }
      if (addPaseo(selected, agent, snapshot, protection, request.cascadeDeleteCli)) {
        selectedAgents.push(agent);
      }
    }
    for (const id of requestedAgentIds) {
      if (!snapshot.paseoAgents.some((agent) => agent.id === id)) {
        warnings.push(`未找到 Paseo 会话 ${id}`);
      }
    }
    for (const target of request.cliTargets ?? []) {
      const session = snapshot.cliSessions.find(
        (candidate) =>
          candidate.provider === target.provider && candidate.id === target.sessionId,
      );
      if (!session) {
        warnings.push(`未找到 ${target.provider} CLI 会话 ${target.sessionId}`);
        continue;
      }
      addCli(selected, session, snapshot, protection);
    }
    if (request.cascadeDeleteCli) {
      cascadeForAgents(
        selected,
        selectedAgents,
        snapshot,
        protection,
        request.includeNativeSubagents,
      );
    }
  }

  for (const session of [...selected.cli.values()]) {
    const references = snapshot.paseoAgents.filter(
      (agent) =>
        agent.id === session.paseoAgentId ||
        (agent.provider === session.provider && agent.cliSessionId === session.id),
    );
    if (
      references.some((agent) => !selected.paseo.has(agent.id))
    ) {
      selected.cli.delete(cliKey(session));
      addSkipped(
        selected,
        session.id,
        "cli_session",
        "该 CLI 会话仍被其他 Paseo 会话引用，已跳过联动删除",
        session.provider,
        [],
      );
    }
  }
  pruneNativeSubagentsWithoutSelectedParents(selected, snapshot);
  return { selected, warnings };
}

function summaryText(
  paseoCount: number,
  cliCount: number,
  bytes: number,
  protectedCount: number,
): string {
  return (
    `将彻底删除 ${paseoCount} 条 Paseo 归档会话和 ` +
    `${cliCount} 条底层 CLI 会话，预计释放 ${formatBytes(bytes)} ` +
    `（已自动保护 ${protectedCount} 条会话）`
  );
}

function toTargetItems(
  agents: PaseoAgent[],
): CleanupPreview["paseoTargets"] {
  return agents.map((agent) => ({
    id: agent.id,
    kind: "paseo_agent",
    bytes: agent.bytes,
    title: agent.title,
    protected: false,
    protectionReasons: [],
  }));
}

function toCliTargetItems(
  sessions: CliSession[],
): CleanupPreview["cliTargets"] {
  return sessions.map((session) => ({
    id: session.id,
    kind: "cli_session",
    provider: session.provider,
    bytes: session.bytes,
    title: session.title,
    category: session.category,
    protected: false,
    protectionReasons: [],
  }));
}

export async function previewCleanup(
  request: CleanupRequest,
  deps: CleanupEngineDeps = {},
): Promise<CleanupPreview> {
  const snapshot = await readSnapshot(deps, true);
  const { selected, warnings } = makeSelection(request, snapshot, deps);
  const paseoTargets = [...selected.paseo.values()];
  const cliTargets = [...selected.cli.values()];
  const estimatedReclaimBytes =
    paseoTargets.reduce((sum, agent) => sum + agent.bytes, 0) +
    cliTargets.reduce((sum, session) => sum + session.bytes, 0);
  const result = {
    preset: request.preset,
    cascadeDeleteCli: request.cascadeDeleteCli,
    summaryText: summaryText(
      paseoTargets.length,
      cliTargets.length,
      estimatedReclaimBytes,
      selected.skipped.size,
    ),
    paseoTargets: toTargetItems(paseoTargets),
    cliTargets: toCliTargetItems(cliTargets),
    protectedSkipped: [...selected.skipped.values()],
    totalTargetCount: paseoTargets.length + cliTargets.length,
    estimatedReclaimBytes,
    warnings,
  };
  return CleanupPreviewSchema.parse(result);
}

function pushFailure(
  failed: CleanupResult["failed"],
  id: string,
  kind: string,
  error: string,
  provider?: CliProviderId,
): void {
  failed.push({ id, kind, provider, error });
}

function pushSuccess(
  succeeded: CleanupResult["succeeded"],
  id: string,
  kind: string,
  bytes: number,
  provider?: CliProviderId,
  message?: string,
): void {
  succeeded.push({ id, kind, provider, bytes, message });
}

async function deletePaseoAgent(
  agent: PaseoAgent,
  deps: CleanupEngineDeps,
): Promise<void> {
  const id = assertSafeSessionId(agent.id, "Paseo Agent");
  await invokeCommand(
    runtimeFromDeps(deps).runner,
    resolvePaseoCli(runtimeFromDeps(deps).env),
    ["delete", id, "--json"],
    {
      timeout: deps.timeoutMs ?? deps.timeout,
      maxBuffer: deps.maxBuffer,
      env: runtimeFromDeps(deps).env,
    },
  );
}

function clearCache(deps: CleanupEngineDeps): void {
  if (deps.clearCache) {
    deps.clearCache();
    return;
  }
  invalidateScanCache();
}

function linkedToFailedPaseo(
  session: CliSession,
  snapshots: SessionInventorySnapshot | SessionInventorySnapshot[],
  failedPaseoIds: Set<string>,
): boolean {
  const snapshotList = Array.isArray(snapshots) ? snapshots : [snapshots];
  if (session.paseoAgentId && failedPaseoIds.has(session.paseoAgentId)) {
    return true;
  }
  const failedRoots = snapshotList.flatMap((snapshot) =>
    snapshot.paseoAgents.flatMap((agent) =>
      failedPaseoIds.has(agent.id) && agent.provider && agent.cliSessionId
        ? [{ provider: agent.provider as CliProviderId, id: agent.cliSessionId }]
        : [],
    ),
  );
  const pending = [...failedRoots];
  const visited = new Set<string>();
  const cliSessions = snapshotList.flatMap((snapshot) => snapshot.cliSessions);
  while (pending.length > 0) {
    const parent = pending.shift();
    if (!parent) {
      continue;
    }
    const key = cliKey(parent);
    if (visited.has(key)) {
      continue;
    }
    visited.add(key);
    if (parent.provider === session.provider && parent.id === session.id) {
      return true;
    }
    for (const child of cliSessions) {
      if (
        child.provider === parent.provider &&
        child.parentCliSessionId === parent.id
      ) {
        pending.push(child);
      }
    }
  }
  return false;
}

function paseoReferencesForCli(
  session: CliSession,
  snapshots: SessionInventorySnapshot[],
): PaseoAgent[] {
  const byId = new Map<string, PaseoAgent>();
  for (const snapshot of snapshots) {
    for (const agent of snapshot.paseoAgents) {
      if (
        agent.id === session.paseoAgentId ||
        (agent.provider === session.provider && agent.cliSessionId === session.id)
      ) {
        byId.set(agent.id, agent);
      }
    }
  }
  return [...byId.values()];
}

function hasUnresolvedPaseoReference(
  session: CliSession,
  snapshots: SessionInventorySnapshot[],
  successfulPaseoIds: Set<string>,
): boolean {
  const references = paseoReferencesForCli(session, snapshots);
  if (
    session.paseoAgentId &&
    !references.some((agent) => agent.id === session.paseoAgentId)
  ) {
    return !successfulPaseoIds.has(session.paseoAgentId);
  }
  return references.some((agent) => !successfulPaseoIds.has(agent.id));
}

async function executeCleanupUnlocked(
  request: CleanupRequest & { confirm?: boolean },
  deps: CleanupEngineDeps = {},
): Promise<CleanupResult> {
  if (request.confirm !== true) {
    throw new Error("必须明确确认后才会执行永久清理");
  }
  const snapshot = await readSnapshot(deps, true);
  const { selected, warnings } = makeSelection(request, snapshot, deps);
  const protection = createProtectionEvaluator(snapshot, {
    callerEnv: deps.callerEnv,
  });
  const succeeded: CleanupResult["succeeded"] = [];
  const failed: CleanupResult["failed"] = [];
  const skipped = [...selected.skipped.values()];
  const failedPaseoIds = new Set<string>();
  let paseoDeletedCount = 0;
  let cliDeletedCount = 0;
  let reclaimedBytes = 0;

  for (const agent of selected.paseo.values()) {
    const result = protection.paseoAgent(agent);
    if (result.protected) {
      failedPaseoIds.add(agent.id);
      addSkipped(
        selected,
        agent.id,
        "paseo_agent",
        `已保护 Paseo 会话，原因是${result.reasonText}`,
        undefined,
        result.reasons,
      );
      continue;
    }
    try {
      await deletePaseoAgent(agent, deps);
      paseoDeletedCount += 1;
      reclaimedBytes += agent.bytes;
      pushSuccess(succeeded, agent.id, "paseo_agent", agent.bytes);
    } catch (error) {
      failedPaseoIds.add(agent.id);
      pushFailure(failed, agent.id, "paseo_agent", String(error));
      warnings.push(`Paseo 会话 ${agent.id} 删除失败，已跳过其底层 CLI 会话`);
    }
  }

  const byProvider = new Map<CliProviderId, CliSession[]>();
  const initialCliSessions = [...selected.cli.values()];
  if (initialCliSessions.length > 0) {
    const refreshed = await readSnapshot(deps, true);
    const protectedSnapshot: SessionInventorySnapshot = {
      ...refreshed,
      paseoAgents: refreshed.paseoAgents.filter(
        (agent) => !succeeded.some(
          (item) => item.kind === "paseo_agent" && item.id === agent.id,
        ),
      ),
    };
    const refreshedProtection = createProtectionEvaluator(protectedSnapshot, {
      callerEnv: deps.callerEnv,
    });
    const successfulPaseoIds = new Set(
      succeeded
        .filter((item) => item.kind === "paseo_agent")
        .map((item) => item.id),
    );
    const refreshedCandidates: CliSession[] = [];
    for (const initialSession of initialCliSessions) {
      const session = refreshed.cliSessions.find(
        (candidate) =>
          candidate.provider === initialSession.provider &&
          candidate.id === initialSession.id,
      );
      if (!session) {
        pushFailure(
          failed,
          initialSession.id,
          "cli_session",
          "执行阶段找不到该 CLI 会话，已跳过删除",
          initialSession.provider,
        );
        continue;
      }
      const refreshedProtectionResult = refreshedProtection.cliSession(session);
      if (refreshedProtectionResult.protected) {
        selected.cli.delete(cliKey(initialSession));
        addSkipped(
          selected,
          session.id,
          "cli_session",
          `已保护 CLI 会话，原因是${refreshedProtectionResult.reasonText}`,
          session.provider,
          refreshedProtectionResult.reasons,
        );
        continue;
      }
      if (linkedToFailedPaseo(session, [snapshot, refreshed], failedPaseoIds)) {
        selected.cli.delete(cliKey(initialSession));
        pushFailure(
          failed,
          session.id,
          "cli_session",
          "关联 Paseo 删除失败，已跳过底层 CLI 删除",
          session.provider,
        );
        continue;
      }
      if (
        hasUnresolvedPaseoReference(
          session,
          [snapshot, refreshed],
          successfulPaseoIds,
        )
      ) {
        selected.cli.delete(cliKey(initialSession));
        addSkipped(
          selected,
          session.id,
          "cli_session",
          "该 CLI 会话仍被未成功删除的 Paseo 会话引用，已跳过联动删除",
          session.provider,
          [],
        );
        continue;
      }
      refreshedCandidates.push({ ...session, bytes: initialSession.bytes });
    }
    pruneNativeSubagentsWithoutSelectedParents(selected, refreshed);
    for (const session of refreshedCandidates) {
      if (!selected.cli.has(cliKey(session))) {
        continue;
      }
      const group = byProvider.get(session.provider) ?? [];
      group.push(session);
      byProvider.set(session.provider, group);
    }
  }

  for (const [provider, sessions] of byProvider) {
    const adapter = deps.adapters?.get(provider) ?? cliAdapterRegistry.get(provider);
    if (!adapter?.deleteSessions) {
      for (const session of sessions) {
        pushFailure(
          failed,
          session.id,
          "cli_session",
          `${provider} 没有可用的删除适配器`,
          provider,
        );
      }
      continue;
    }
    try {
      const operation = (await adapter.deleteSessions(
        sessions.map((session) => session.id),
        runtimeFromDeps(deps, sessions),
      )) ?? {};
      const failedIds = new Map(
        (operation.failedIds ?? []).map((item) => [item.id, item.error]),
      );
      const succeededIds = new Set(operation.succeededIds ?? []);
      if (operation.warnings) {
        warnings.push(...operation.warnings);
      }
      for (const session of sessions) {
        const error = failedIds.get(session.id);
        if (error) {
          pushFailure(failed, session.id, "cli_session", error, provider);
          warnings.push(`${provider} 会话 ${session.id} 删除失败: ${error}`);
          continue;
        }
        if (!succeededIds.has(session.id)) {
          pushFailure(failed, session.id, "cli_session", "适配器未确认删除", provider);
          warnings.push(`${provider} 会话 ${session.id} 未得到删除确认`);
          continue;
        }
        cliDeletedCount += 1;
        reclaimedBytes += session.bytes;
        pushSuccess(
          succeeded,
          session.id,
          "cli_session",
          session.bytes,
          provider,
        );
      }
    } catch (error) {
      warnings.push(`${provider} 批量删除失败: ${String(error)}`);
      for (const session of sessions) {
        pushFailure(failed, session.id, "cli_session", String(error), provider);
      }
    }
  }

  clearCache(deps);
  const result = {
    executedAt: new Date().toISOString(),
    paseoDeletedCount,
    cliDeletedCount,
    succeeded,
    failed,
    skipped: [...selected.skipped.values(), ...skipped].filter(
      (item, index, items) =>
        items.findIndex(
          (candidate) =>
            candidate.kind === item.kind &&
            candidate.id === item.id &&
            candidate.provider === item.provider,
        ) === index,
    ),
    reclaimedBytes,
    warnings,
  };
  return CleanupResultSchema.parse(result);
}

export function executeCleanup(
  request: CleanupRequest & { confirm?: boolean },
  deps: CleanupEngineDeps = {},
): Promise<CleanupResult> {
  return withCleanupWriteLock(() => executeCleanupUnlocked(request, deps));
}

export interface PaseoSessionActionInput {
  agentId: string;
  action: "stop" | "archive" | "delete";
  cascadeDeleteCli: boolean;
}

async function runPaseoSessionActionUnlocked(
  input: PaseoSessionActionInput,
  deps: CleanupEngineDeps = {},
): Promise<{
  ok: boolean;
  message: string;
  deletedCliCount: number;
  reclaimedBytes: number;
  error?: string;
}> {
  try {
    const id = assertSafeSessionId(input.agentId, "Paseo Agent");
    const snapshot = await readSnapshot(deps, true);
    const agent = snapshot.paseoAgents.find((candidate) => candidate.id === id);
    if (!agent) {
      return {
        ok: false,
        message: "找不到指定 Paseo 会话，未执行操作",
        deletedCliCount: 0,
        reclaimedBytes: 0,
        error: "Paseo 会话不存在",
      };
    }
    const protection = createProtectionEvaluator(snapshot, {
      callerEnv: deps.callerEnv,
    }).paseoAgent(agent);
    if (
      input.action !== "delete" &&
      protection.reasons.includes("current_caller_session")
    ) {
      return {
        ok: false,
        message: `已拒绝操作当前调用 Paseo 会话，原因是${protection.reasonText}`,
        deletedCliCount: 0,
        reclaimedBytes: 0,
        error: protection.reasonText,
      };
    }
    if (input.action === "delete") {
      const result = await executeCleanupUnlocked(
        {
          preset: "custom",
          paseoAgentIds: [id],
          cascadeDeleteCli: input.cascadeDeleteCli,
          includeNativeSubagents: true,
          confirm: true,
        },
        deps,
      );
      const skippedRequested = result.skipped.some(
        (item) => item.kind === "paseo_agent" && item.id === id,
      );
      if (result.failed.length > 0 || skippedRequested) {
        return {
          ok: false,
          message: "Paseo 会话删除未完成，受保护或失败项目均已保留",
          deletedCliCount: result.cliDeletedCount,
          reclaimedBytes: result.reclaimedBytes,
          error: result.failed.map((item) => item.error).join("；"),
        };
      }
      if (!result.succeeded.some((item) => item.kind === "paseo_agent" && item.id === id)) {
        return {
          ok: false,
          message: "找不到指定 Paseo 会话，未执行删除",
          deletedCliCount: result.cliDeletedCount,
          reclaimedBytes: result.reclaimedBytes,
          error: "Paseo 会话不存在",
        };
      }
      return {
        ok: true,
        message: "Paseo 会话及允许联动的 CLI 会话已删除",
        deletedCliCount: result.cliDeletedCount,
        reclaimedBytes: result.reclaimedBytes,
      };
    }

    if (input.action === "archive" && deps.paseo?.agents?.ref) {
      try {
        await deps.paseo.agents.ref(id).archive();
      } catch {
        await invokeCommand(
          runtimeFromDeps(deps).runner,
          resolvePaseoCli(runtimeFromDeps(deps).env),
          ["archive", id],
          {
            timeout: deps.timeoutMs ?? deps.timeout,
            maxBuffer: deps.maxBuffer,
            env: runtimeFromDeps(deps).env,
          },
        );
      }
    } else {
      await invokeCommand(
        runtimeFromDeps(deps).runner,
        resolvePaseoCli(runtimeFromDeps(deps).env),
        [input.action === "stop" ? "stop" : "archive", id],
        {
          timeout: deps.timeoutMs ?? deps.timeout,
          maxBuffer: deps.maxBuffer,
          env: runtimeFromDeps(deps).env,
        },
      );
    }
    clearCache(deps);
    return {
      ok: true,
      message: input.action === "stop" ? "Paseo 会话已停止" : "Paseo 会话已归档",
      deletedCliCount: 0,
      reclaimedBytes: 0,
    };
  } catch (error) {
    return {
      ok: false,
      message: "Paseo 会话操作失败",
      deletedCliCount: 0,
      reclaimedBytes: 0,
      error: String(error),
    };
  }
}

export function runPaseoSessionAction(
  input: PaseoSessionActionInput,
  deps: CleanupEngineDeps = {},
): Promise<{
  ok: boolean;
  message: string;
  deletedCliCount: number;
  reclaimedBytes: number;
  error?: string;
}> {
  return withCleanupWriteLock(() => runPaseoSessionActionUnlocked(input, deps));
}

export interface CliSessionActionInput {
  provider: CliProviderId;
  sessionId: string;
  action: "delete" | "archive" | "unarchive" | "compact";
}

async function runCliSessionActionUnlocked(
  input: CliSessionActionInput,
  deps: CleanupEngineDeps = {},
): Promise<{
  ok: boolean;
  message: string;
  reclaimedBytes: number;
  error?: string;
}> {
  try {
    const snapshot = await readSnapshot(deps, true);
    const session = snapshot.cliSessions.find(
      (candidate) =>
        candidate.provider === input.provider && candidate.id === input.sessionId,
    );
    if (!session) {
      return {
        ok: false,
        message: "找不到指定 CLI 会话",
        reclaimedBytes: 0,
        error: "会话不存在",
      };
    }
    const protection = createProtectionEvaluator(snapshot, {
      callerEnv: deps.callerEnv,
    }).cliSession(session);
    if (input.action === "delete" && protection.protected) {
      return {
        ok: false,
        message: `已拒绝删除受保护 CLI 会话，原因是${protection.reasonText}`,
        reclaimedBytes: 0,
        error: protection.reasonText,
      };
    }
    const adapter = deps.adapters?.get(input.provider) ?? cliAdapterRegistry.get(input.provider);
    if (!adapter) {
      return { ok: false, message: "没有对应 CLI 适配器", reclaimedBytes: 0 };
    }

    if (input.action === "delete") {
      const result = await executeCleanupUnlocked(
        {
          preset: "custom",
          cascadeDeleteCli: false,
          includeNativeSubagents: false,
          cliTargets: [{ provider: input.provider, sessionId: input.sessionId }],
          confirm: true,
        },
        deps,
      );
      const deletedTargetConfirmed =
        result.cliDeletedCount > 0 &&
        result.succeeded.some(
          (item) =>
            item.kind === "cli_session" &&
            item.provider === input.provider &&
            item.id === input.sessionId,
        );
      if (result.failed.length > 0 || !deletedTargetConfirmed) {
        return {
          ok: false,
          message: "CLI 会话删除未得到确认，目标已保留",
          reclaimedBytes: result.reclaimedBytes,
          error:
            result.failed.map((item) => item.error).join("；") ||
            "适配器未确认删除，或共享引用/保护锁拦截了目标",
        };
      }
      return {
        ok: true,
        message: "CLI 会话已删除",
        reclaimedBytes: result.reclaimedBytes,
      };
    }

    if (input.action === "archive" || input.action === "unarchive") {
      if (input.provider !== "codex") {
        return {
          ok: false,
          message: "只有 Codex 支持归档和取消归档",
          reclaimedBytes: 0,
          error: "此 CLI 不支持该操作",
        };
      }
      const operation =
        input.action === "archive"
          ? adapter.archiveSession
          : adapter.unarchiveSession;
      if (!operation) {
        return { ok: false, message: "Codex 适配器缺少归档操作", reclaimedBytes: 0 };
      }
      await operation(input.sessionId, runtimeFromDeps(deps));
      clearCache(deps);
      return {
        ok: true,
        message:
          input.action === "archive"
            ? "Codex 会话已归档"
            : "Codex 会话已取消归档",
        reclaimedBytes: 0,
      };
    }

    if (input.provider !== "antigravity") {
      return {
        ok: false,
        message: "只有 Antigravity 会话支持压缩",
        reclaimedBytes: 0,
        error: "当前会话不满足压缩条件",
      };
    }
    if (protection.protected) {
      return {
        ok: false,
        message: `已拒绝压缩受保护 CLI 会话，原因是${protection.reasonText}`,
        reclaimedBytes: 0,
        error: protection.reasonText,
      };
    }
    if (!adapter.compactSessions) {
      return { ok: false, message: "Antigravity 适配器缺少压缩操作", reclaimedBytes: 0 };
    }
    const operation = await adapter.compactSessions(
      [session.id],
      runtimeFromDeps(deps, [session]),
    );
    const compactFailure = operation?.failedIds?.find((item) => item.id === session.id);
    if (compactFailure) {
      return {
        ok: false,
        message: "Antigravity 会话压缩失败",
        reclaimedBytes: 0,
        error: compactFailure.error,
      };
    }
    const reclaimedBytes = operation?.reclaimedBytes ?? 0;
    clearCache(deps);
    return {
      ok: true,
      message: `Antigravity 会话已压缩，释放 ${formatBytes(reclaimedBytes)}`,
      reclaimedBytes,
    };
  } catch (error) {
    return {
      ok: false,
      message: "CLI 会话操作失败",
      reclaimedBytes: 0,
      error: String(error),
    };
  }
}

export function runCliSessionAction(
  input: CliSessionActionInput,
  deps: CleanupEngineDeps = {},
): Promise<{
  ok: boolean;
  message: string;
  reclaimedBytes: number;
  error?: string;
}> {
  return withCleanupWriteLock(() => runCliSessionActionUnlocked(input, deps));
}
