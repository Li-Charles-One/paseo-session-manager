import fs from "node:fs";
import path from "node:path";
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
import { mapWithConcurrency } from "./concurrency";
import type {
  AdapterRuntime,
  CliSessionAdapter,
  ScanPaths,
} from "./adapters/types";
import {
  addSkipped,
  cliKey,
  makeSelection,
  pruneNativeSubagentsWithoutSelectedParents,
  summaryText,
  toCliTargetItems,
  toTargetItems,
} from "./cleanup-selection";

export type CleanupPreview = z.output<typeof CleanupPreviewSchema>;
export type CleanupResult = z.output<typeof CleanupResultSchema>;

type SessionManagerAuditEvent = {
  at: string;
  operation: "cleanup" | "paseo_action" | "cli_action";
  preset?: CleanupRequest["preset"];
  action?: string;
  provider?: CliProviderId;
  sessionId?: string;
  agentId?: string;
  requestedPaseoAgentIds?: string[];
  requestedCliTargets?: Array<{ provider: CliProviderId; sessionId: string }>;
  succeeded: number;
  failed: number;
  skipped: number;
  reclaimedBytes: number;
  warnings: string[];
};

async function appendAuditEvent(
  deps: CleanupEngineDeps,
  event: SessionManagerAuditEvent,
): Promise<void> {
  // Injected scanners are used by unit fixtures. They must not write to the user's home.
  const auditHome = deps.paths?.paseoHome ?? (
    deps.scan || deps.scanSessions ? undefined : defaultScanPaths().paseoHome
  );
  if (!auditHome) {
    return;
  }
  try {
    await fs.promises.mkdir(auditHome, { recursive: true });
    await fs.promises.appendFile(
      path.join(auditHome, "session-manager-audit.jsonl"),
      `${JSON.stringify(event)}\n`,
      { encoding: "utf8" },
    );
  } catch {
    // Audit persistence must never turn a completed provider operation into a failure.
  }
}

function cleanupAuditEvent(
  request: CleanupRequest,
  result: CleanupResult,
): SessionManagerAuditEvent {
  return {
    at: result.executedAt,
    operation: "cleanup",
    preset: request.preset,
    requestedPaseoAgentIds: request.paseoAgentIds,
    requestedCliTargets: request.cliTargets,
    succeeded: result.succeeded.length,
    failed: result.failed.length,
    skipped: result.skipped.length,
    reclaimedBytes: result.reclaimedBytes,
    warnings: result.warnings,
  };
}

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
  forceRefresh?: boolean;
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

export async function previewCleanup(
  request: CleanupRequest,
  deps: CleanupEngineDeps = {},
): Promise<CleanupPreview> {
  const snapshot = await readSnapshot(deps, deps.forceRefresh === true);
  const { selected, warnings } = makeSelection(request, snapshot, deps);
  const paseoTargets = [...selected.paseo.values()];
  const cliTargets = [...selected.cli.values()];
  const estimatedReclaimBytes =
    paseoTargets.reduce((sum, agent) => sum + agent.bytes, 0) +
    cliTargets.reduce((sum, session) => sum + session.bytes, 0);
  return {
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
  runtime: AdapterRuntime,
  paseoCli: string,
): Promise<void> {
  const id = assertSafeSessionId(agent.id, "Paseo Agent");
  await invokeCommand(
    runtime.runner,
    paseoCli,
    ["delete", id, "--json"],
    {
      timeout: runtime.timeoutMs ?? runtime.timeout,
      maxBuffer: runtime.maxBuffer,
      env: runtime.env,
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
  failedCliKeys: Set<string>,
): boolean {
  return failedCliKeys.has(cliKey(session));
}

function adapterSupportsAction(
  adapter: CliSessionAdapter,
  action: "delete" | "archive" | "unarchive" | "compact",
): boolean {
  const declared = adapter.capabilities?.[action];
  if (declared !== undefined) {
    return declared;
  }
  if (action === "delete") return Boolean(adapter.deleteSessions);
  if (action === "archive") return Boolean(adapter.archiveSession);
  if (action === "unarchive") return Boolean(adapter.unarchiveSession);
  return Boolean(adapter.compactSessions);
}

function failedCliKeysForPaseo(
  snapshots: SessionInventorySnapshot[],
  failedPaseoIds: Set<string>,
): Set<string> {
  const failedCliKeys = new Set<string>();
  const roots: string[] = [];
  const children = new Map<string, CliSession[]>();
  for (const snapshot of snapshots) {
    for (const session of snapshot.cliSessions) {
      if (session.paseoAgentId && failedPaseoIds.has(session.paseoAgentId)) {
        roots.push(cliKey(session));
      }
      if (session.parentCliSessionId) {
        const parentKey = cliKey({ provider: session.provider, id: session.parentCliSessionId });
        const descendants = children.get(parentKey) ?? [];
        descendants.push(session);
        children.set(parentKey, descendants);
      }
    }
    for (const agent of snapshot.paseoAgents) {
      if (failedPaseoIds.has(agent.id) && agent.provider && agent.cliSessionId) {
        roots.push(
          cliKey({ provider: agent.provider as CliProviderId, id: agent.cliSessionId }),
        );
      }
    }
  }
  let index = 0;
  while (index < roots.length) {
    const key = roots[index++];
    if (failedCliKeys.has(key)) {
      continue;
    }
    failedCliKeys.add(key);
    roots.push(...(children.get(key) ?? []).map(cliKey));
  }
  return failedCliKeys;
}

function paseoReferenceIndex(
  snapshots: SessionInventorySnapshot[],
): {
  byCliKey: Map<string, PaseoAgent[]>;
  byAgentId: Map<string, PaseoAgent>;
} {
  const byCliKey = new Map<string, PaseoAgent[]>();
  const byAgentId = new Map<string, PaseoAgent>();
  for (const snapshot of snapshots) {
    for (const agent of snapshot.paseoAgents) {
      byAgentId.set(agent.id, agent);
      if (!agent.provider || !agent.cliSessionId) {
        continue;
      }
      const key = cliKey({ provider: agent.provider as CliProviderId, id: agent.cliSessionId });
      const references = byCliKey.get(key) ?? [];
      references.push(agent);
      byCliKey.set(key, references);
    }
  }
  return { byCliKey, byAgentId };
}

function hasUnresolvedPaseoReference(
  session: CliSession,
  successfulPaseoIds: Set<string>,
  referencesIndex: ReturnType<typeof paseoReferenceIndex>,
): boolean {
  const references = [
    ...(referencesIndex.byCliKey.get(cliKey(session)) ?? []),
    ...(session.paseoAgentId && referencesIndex.byAgentId.has(session.paseoAgentId)
      ? [referencesIndex.byAgentId.get(session.paseoAgentId) as PaseoAgent]
      : []),
  ].filter(
    (agent, index, agents) =>
      agents.findIndex((candidate) => candidate.id === agent.id) === index,
  );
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
  initialSnapshot?: SessionInventorySnapshot,
): Promise<CleanupResult> {
  if (request.confirm !== true) {
    throw new Error("必须明确确认后才会执行永久清理");
  }
  const snapshot = initialSnapshot ?? await readSnapshot(deps, true);
  const { selected, warnings } = makeSelection(request, snapshot, deps);
  const protection = createProtectionEvaluator(snapshot, {
    callerEnv: deps.callerEnv,
  });
  const baseRuntime = runtimeFromDeps(deps);
  const paseoCli = resolvePaseoCli(baseRuntime.env);
  const succeeded: CleanupResult["succeeded"] = [];
  const failed: CleanupResult["failed"] = [];
  const skipped = [...selected.skipped.values()];
  const failedPaseoIds = new Set<string>();
  let paseoDeletedCount = 0;
  let cliDeletedCount = 0;
  let reclaimedBytes = 0;

  const paseoToDelete: PaseoAgent[] = [];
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
    paseoToDelete.push(agent);
  }
  const paseoResults = await mapWithConcurrency(paseoToDelete, 8, async (agent) => {
    try {
      await deletePaseoAgent(agent, baseRuntime, paseoCli);
      return { agent, ok: true as const };
    } catch (error) {
      return { agent, ok: false as const, error: String(error) };
    }
  });
  for (const result of paseoResults) {
    if (result.ok) {
      paseoDeletedCount += 1;
      reclaimedBytes += result.agent.bytes;
      pushSuccess(succeeded, result.agent.id, "paseo_agent", result.agent.bytes);
    } else {
      failedPaseoIds.add(result.agent.id);
      pushFailure(failed, result.agent.id, "paseo_agent", result.error);
      warnings.push(`Paseo 会话 ${result.agent.id} 删除失败，已跳过其底层 CLI 会话`);
    }
  }

  const byProvider = new Map<CliProviderId, CliSession[]>();
  const initialCliSessions = [...selected.cli.values()];
  if (initialCliSessions.length > 0) {
    const refreshed = await readSnapshot(deps, true);
    const snapshotPair = [snapshot, refreshed];
    const successfulPaseoIds = new Set(
      succeeded
        .filter((item) => item.kind === "paseo_agent")
        .map((item) => item.id),
    );
    const protectedSnapshot: SessionInventorySnapshot = {
      ...refreshed,
      paseoAgents: refreshed.paseoAgents.filter(
        (agent) => !successfulPaseoIds.has(agent.id),
      ),
    };
    const refreshedProtection = createProtectionEvaluator(protectedSnapshot, {
      callerEnv: deps.callerEnv,
    });
    const refreshedByKey = new Map(
      refreshed.cliSessions.map((candidate) => [cliKey(candidate), candidate]),
    );
    const failedCliKeys = failedCliKeysForPaseo(snapshotPair, failedPaseoIds);
    const referencesIndex = paseoReferenceIndex(snapshotPair);
    for (const initialSession of initialCliSessions) {
      const key = cliKey(initialSession);
      const session = refreshedByKey.get(key);
      if (!session) {
        selected.cli.delete(key);
        pushFailure(
          failed,
          initialSession.id,
          "cli_session",
          "执行阶段找不到该 CLI 会话，已跳过删除",
          initialSession.provider,
        );
        continue;
      }
      selected.cli.set(key, session);
      const refreshedProtectionResult = refreshedProtection.cliSession(session);
      if (refreshedProtectionResult.protected) {
        selected.cli.delete(key);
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
      if (linkedToFailedPaseo(session, failedCliKeys)) {
        selected.cli.delete(key);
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
          successfulPaseoIds,
          referencesIndex,
        )
      ) {
        selected.cli.delete(key);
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
    }
    pruneNativeSubagentsWithoutSelectedParents(selected, refreshed);
    for (const session of selected.cli.values()) {
      const group = byProvider.get(session.provider) ?? [];
      group.push(session);
      byProvider.set(session.provider, group);
    }
  }

  const providerResults = await Promise.all([...byProvider].map(async ([provider, sessions]) => {
    const localSucceeded: CleanupResult["succeeded"] = [];
    const localFailed: CleanupResult["failed"] = [];
    const localWarnings: string[] = [];
    let localDeleted = 0;
    let localBytes = 0;
    const adapter = deps.adapters?.get(provider) ?? cliAdapterRegistry.get(provider);
    if (!adapter?.deleteSessions) {
      for (const session of sessions) localFailed.push({ id: session.id, kind: "cli_session", provider, error: `${provider} 没有可用的删除适配器` });
      return { localSucceeded, localFailed, localWarnings, localDeleted, localBytes };
    }
    try {
      const operation = (await adapter.deleteSessions(sessions.map((session) => session.id), { ...baseRuntime, sessions })) ?? {};
      const failedIds = new Map((operation.failedIds ?? []).map((item) => [item.id, item.error]));
      const succeededIds = new Set(operation.succeededIds ?? []);
      if (operation.warnings) localWarnings.push(...operation.warnings);
      for (const session of sessions) {
        const error = failedIds.get(session.id);
        if (error) {
          localFailed.push({ id: session.id, kind: "cli_session", provider, error });
          localWarnings.push(`${provider} 会话 ${session.id} 删除失败: ${error}`);
        } else if (!succeededIds.has(session.id)) {
          localFailed.push({ id: session.id, kind: "cli_session", provider, error: "适配器未确认删除" });
          localWarnings.push(`${provider} 会话 ${session.id} 未得到删除确认`);
        } else {
          localDeleted += 1;
          localBytes += session.bytes;
          localSucceeded.push({ id: session.id, kind: "cli_session", provider, bytes: session.bytes });
        }
      }
    } catch (error) {
      const message = String(error);
      localWarnings.push(`${provider} 批量删除失败: ${message}`);
      for (const session of sessions) localFailed.push({ id: session.id, kind: "cli_session", provider, error: message });
    }
    return { localSucceeded, localFailed, localWarnings, localDeleted, localBytes };
  }));
  for (const result of providerResults) {
    succeeded.push(...result.localSucceeded);
    failed.push(...result.localFailed);
    warnings.push(...result.localWarnings);
    cliDeletedCount += result.localDeleted;
    reclaimedBytes += result.localBytes;
  }

  const uniqueSkipped = new Map<string, CleanupResult["skipped"][number]>();
  for (const item of [...selected.skipped.values(), ...skipped]) {
    const key = `${item.kind}:${item.provider ?? ""}:${item.id}`;
    if (!uniqueSkipped.has(key)) {
      uniqueSkipped.set(key, item);
    }
  }
  const result = {
    executedAt: new Date().toISOString(),
    paseoDeletedCount,
    cliDeletedCount,
    succeeded,
    failed,
    skipped: [...uniqueSkipped.values()],
    reclaimedBytes,
    warnings,
  };
  return result;
}

export function executeCleanup(
  request: CleanupRequest & { confirm?: boolean },
  deps: CleanupEngineDeps = {},
): Promise<CleanupResult> {
  return withCleanupWriteLock(async () => {
    try {
      const result = await executeCleanupUnlocked(request, deps);
      await appendAuditEvent(deps, cleanupAuditEvent(request, result));
      return result;
    } finally {
      clearCache(deps);
    }
  });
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
        snapshot,
      );
      const skippedRequested = result.skipped.some(
        (item) => item.kind === "paseo_agent" && item.id === id,
      );
      const paseoDeleted = result.succeeded.some(
        (item) => item.kind === "paseo_agent" && item.id === id,
      );
      if (skippedRequested) {
        return {
          ok: false,
          message: "Paseo 会话删除未完成，受保护或失败项目均已保留",
          deletedCliCount: result.cliDeletedCount,
          reclaimedBytes: result.reclaimedBytes,
          error: result.failed.map((item) => item.error).join("；"),
        };
      }
      const skippedCli = result.skipped.some((item) => item.kind === "cli_session");
      if (skippedCli && paseoDeleted) {
        return {
          ok: false,
          message: "Paseo 会话已删除，但部分底层 CLI 受保护或被跳过，请到 CLI 页面检查",
          deletedCliCount: result.cliDeletedCount,
          reclaimedBytes: result.reclaimedBytes,
          error: result.skipped
            .filter((item) => item.kind === "cli_session")
            .map((item) => item.reason)
            .join("；"),
        };
      }
      if (result.failed.length > 0) {
        return {
          ok: false,
          message: paseoDeleted
            ? "Paseo 会话已删除，但部分底层 CLI 删除失败，请到 CLI 页面重试"
            : "Paseo 会话删除失败，底层 CLI 会话已保留",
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
  return withCleanupWriteLock(async () => {
    try {
      const result = await runPaseoSessionActionUnlocked(input, deps);
      await appendAuditEvent(deps, {
        at: new Date().toISOString(),
        operation: "paseo_action",
        action: input.action,
        agentId: input.agentId,
        succeeded: result.ok ? 1 : 0,
        failed: result.ok ? 0 : 1,
        skipped: 0,
        reclaimedBytes: result.reclaimedBytes,
        warnings: result.error ? [result.error] : [],
      });
      return result;
    } finally {
      clearCache(deps);
    }
  });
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
      if (!adapterSupportsAction(adapter, input.action)) {
        return {
          ok: false,
          message: `${adapter.label} 不支持删除会话`,
          reclaimedBytes: 0,
          error: "此 CLI 不支持该操作",
        };
      }
      const result = await executeCleanupUnlocked(
        {
          preset: "custom",
          cascadeDeleteCli: false,
          includeNativeSubagents: false,
          cliTargets: [{ provider: input.provider, sessionId: input.sessionId }],
          confirm: true,
        },
        deps,
        snapshot,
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
      if (
        session.category === "orphan_files" ||
        session.category === "ghost_record" ||
        session.metadata?.diskOnly === true ||
        session.metadata?.catalogOnly === true
      ) {
        return {
          ok: false,
          message: "磁盘孤儿或仅剩索引的会话不能归档或取消归档",
          reclaimedBytes: 0,
          error: "该会话没有可归档的标准 CLI 记录",
        };
      }
      if (
        input.action === "archive" &&
        protection.reasons.some((reason) =>
          reason === "current_caller_session" || reason === "running_cli_session",
        )
      ) {
        return {
          ok: false,
          message: `已拒绝归档受保护 CLI 会话，原因是${protection.reasonText}`,
          reclaimedBytes: 0,
          error: protection.reasonText,
        };
      }
      if (!adapterSupportsAction(adapter, input.action)) {
        return {
          ok: false,
          message: `${adapter.label} 不支持${input.action === "archive" ? "归档" : "取消归档"}`,
          reclaimedBytes: 0,
          error: "此 CLI 不支持该操作",
        };
      }
      const operation =
        input.action === "archive"
          ? adapter.archiveSession
          : adapter.unarchiveSession;
      if (!operation) {
        return { ok: false, message: `${adapter.label} 适配器缺少${input.action === "archive" ? "归档" : "取消归档"}操作`, reclaimedBytes: 0 };
      }
      await operation(input.sessionId, runtimeFromDeps(deps));
      return {
        ok: true,
        message:
          input.action === "archive"
            ? `${adapter.label} 会话已归档`
            : `${adapter.label} 会话已取消归档`,
        reclaimedBytes: 0,
      };
    }

    if (session.category === "orphan_files" || session.metadata?.diskOnly === true) {
      return {
        ok: false,
        message: "磁盘孤儿会话没有可压缩的 CLI 记录",
        reclaimedBytes: 0,
        error: "磁盘孤儿不支持压缩",
      };
    }
    if (!adapterSupportsAction(adapter, input.action)) {
      return {
        ok: false,
        message: `${adapter.label} 不支持压缩会话`,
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
      return { ok: false, message: `${adapter.label} 适配器缺少压缩操作`, reclaimedBytes: 0 };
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
  return withCleanupWriteLock(async () => {
    try {
      const result = await runCliSessionActionUnlocked(input, deps);
      await appendAuditEvent(deps, {
        at: new Date().toISOString(),
        operation: "cli_action",
        action: input.action,
        provider: input.provider,
        sessionId: input.sessionId,
        succeeded: result.ok ? 1 : 0,
        failed: result.ok ? 0 : 1,
        skipped: 0,
        reclaimedBytes: result.reclaimedBytes,
        warnings: result.error ? [result.error] : [],
      });
      return result;
    } finally {
      clearCache(deps);
    }
  });
}
