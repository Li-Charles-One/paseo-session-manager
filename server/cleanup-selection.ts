import {
  formatBytes,
  type CleanupRequest,
  type CliProviderId,
  type CliSession,
  type PaseoAgent,
  type SessionInventorySnapshot,
  isCleanableJunkCliCategory,
} from "../shared/session-contracts";
import { createProtectionEvaluator, type ProtectionEvaluator } from "./protection";
import type { CleanupEngineDeps, CleanupPreview } from "./cleanup-engine";

export interface MutableSelection {
  paseo: Map<string, PaseoAgent>;
  cli: Map<string, CliSession>;
  skipped: Map<string, CleanupPreview["protectedSkipped"][number]>;
}

interface SelectionIndexes {
  agentsById: Map<string, PaseoAgent>;
  byKey: Map<string, CliSession>;
  byAgent: Map<string, CliSession[]>;
  children: Map<string, CliSession[]>;
  paseoReferences: Map<string, PaseoAgent[]>;
}

export function cliKey(session: Pick<CliSession, "provider" | "id">): string {
  return `${session.provider}:${session.id}`;
}

function selectedSkipKey(
  kind: string,
  id: string,
  provider?: CliProviderId,
): string {
  return `${kind}:${provider ?? ""}:${id}`;
}

function buildIndexes(snapshot: SessionInventorySnapshot): SelectionIndexes {
  const byKey = new Map<string, CliSession>();
  const agentsById = new Map(snapshot.paseoAgents.map((agent) => [agent.id, agent]));
  const byAgent = new Map<string, CliSession[]>();
  const children = new Map<string, CliSession[]>();
  const paseoReferences = new Map<string, PaseoAgent[]>();
  for (const session of snapshot.cliSessions) {
    const key = cliKey(session);
    byKey.set(key, session);
    if (session.paseoAgentId) {
      const linked = byAgent.get(session.paseoAgentId) ?? [];
      linked.push(session);
      byAgent.set(session.paseoAgentId, linked);
    }
    if (session.parentCliSessionId) {
      const parentKey = cliKey({
        provider: session.provider,
        id: session.parentCliSessionId,
      });
      const descendants = children.get(parentKey) ?? [];
      descendants.push(session);
      children.set(parentKey, descendants);
    }
  }
  for (const agent of snapshot.paseoAgents) {
    if (!agent.provider || !agent.cliSessionId) {
      continue;
    }
    const key = cliKey({
      provider: agent.provider as CliSession["provider"],
      id: agent.cliSessionId,
    });
    const references = paseoReferences.get(key) ?? [];
    references.push(agent);
    paseoReferences.set(key, references);
  }
  return { agentsById, byKey, byAgent, children, paseoReferences };
}

export function addSkipped(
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
  indexes: SelectionIndexes,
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
      addProtectedCliForAgent(selected, agent, snapshot, protection, indexes);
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
  indexes: SelectionIndexes,
): void {
  for (const session of cliSessionsForAgent(agent, snapshot, indexes)) {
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
  indexes?: SelectionIndexes,
): CliSession[] {
  if (!indexes) {
    return snapshot.cliSessions.filter(
      (session) =>
        session.paseoAgentId === agent.id ||
        (agent.provider === session.provider && agent.cliSessionId === session.id),
    );
  }
  const sessions = [...(indexes.byAgent.get(agent.id) ?? [])];
  if (agent.provider && agent.cliSessionId) {
    const linked = indexes.byKey.get(
      cliKey({ provider: agent.provider as CliSession["provider"], id: agent.cliSessionId }),
    );
    if (linked && !sessions.some((session) => cliKey(session) === cliKey(linked))) {
      sessions.push(linked);
    }
  }
  return sessions;
}

function nativeDescendants(
  roots: CliSession[],
  indexes: SelectionIndexes,
): CliSession[] {
  const result: CliSession[] = [];
  const seen = new Set<string>();
  const pending = [...roots];
  let pendingIndex = 0;
  while (pendingIndex < pending.length) {
    const parent = pending[pendingIndex++];
    if (!parent) {
      continue;
    }
    for (const child of indexes.children.get(cliKey(parent)) ?? []) {
      if (child.category !== "native_subagent") {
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
  indexes: SelectionIndexes,
): void {
  for (const agent of agents) {
    const direct = cliSessionsForAgent(agent, snapshot, indexes);
    for (const session of direct) {
      if (!includeNativeSubagents && session.category === "native_subagent") {
        continue;
      }
      addCli(selected, session, snapshot, protection);
    }
    if (includeNativeSubagents) {
      for (const child of nativeDescendants(direct, indexes)) {
        addCli(selected, child, snapshot, protection);
      }
    }
  }
}

export function pruneNativeSubagentsWithoutSelectedParents(
  selected: MutableSelection,
  snapshot: SessionInventorySnapshot,
  indexes: SelectionIndexes = buildIndexes(snapshot),
): void {
  const pending = [...selected.cli.values()].filter(
    (session) => {
      if (session.category !== "native_subagent" || !session.parentCliSessionId) {
        return false;
      }
      const parentKey = cliKey({
        provider: session.provider,
        id: session.parentCliSessionId,
      });
      return indexes.byKey.has(parentKey) && !selected.cli.has(parentKey);
    },
  );
  const visited = new Set<string>();
  let pendingIndex = 0;
  while (pendingIndex < pending.length) {
    const session = pending[pendingIndex++];
    if (!session) {
      continue;
    }
    const key = cliKey(session);
    if (visited.has(key) || !selected.cli.has(key)) {
      continue;
    }
    visited.add(key);
    selected.cli.delete(key);
    addSkipped(
      selected,
      session.id,
      "cli_session",
      "原生子会话的父 CLI 未纳入本次清理，已跳过删除",
      session.provider,
      [],
    );
    for (const child of indexes.children.get(key) ?? []) {
      if (selected.cli.has(cliKey(child)) && child.category === "native_subagent") {
        pending.push(child);
      }
    }
  }
}

export function makeSelection(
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
  const indexes = buildIndexes(snapshot);
  const protection = createProtectionEvaluator(snapshot, {
    callerEnv: deps.callerEnv,
  });
  const archivedAgents = snapshot.paseoAgents.filter((agent) => Boolean(agent.archivedAt));
  const junk = snapshot.cliSessions.filter(
    (session) => isCleanableJunkCliCategory(session.category),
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

  if (request.preset === "all_cli_sessions") {
    for (const session of snapshot.cliSessions) {
      addCli(selected, session, snapshot, protection);
    }
  } else if (request.preset === "archived_cli_sessions") {
    for (const session of snapshot.cliSessions) {
      if (session.archived || session.providerState === "archived") {
        addCli(selected, session, snapshot, protection);
      }
    }
  } else if (request.preset === "provider_orphans") {
    for (const session of snapshot.cliSessions) {
      if (
        session.category === "orphan_files" ||
        session.category === "paseo_orphan" ||
        session.providerState === "disk_only" ||
        session.providerState === "missing"
      ) {
        addCli(selected, session, snapshot, protection);
      }
    }
  } else if (request.preset === "missing_payloads") {
    for (const session of snapshot.cliSessions) {
      if (
        session.storageState?.payloadPresent === false ||
        session.integrity?.issues.includes("payload_missing") ||
        session.providerState === "missing"
      ) {
        addCli(selected, session, snapshot, protection);
      }
    }
  } else if (request.preset === "archived_paseo") {
    const selectedAgents = archivedAgents.filter((agent) =>
      addPaseo(selected, agent, snapshot, protection, request.cascadeDeleteCli, indexes),
    );
    if (request.cascadeDeleteCli) {
      cascadeForAgents(
        selected,
        selectedAgents,
        snapshot,
        protection,
        request.includeNativeSubagents,
        indexes,
      );
    }
  } else if (request.preset === "cli_junk") {
    for (const session of junk) {
      addCli(selected, session, snapshot, protection);
    }
  } else if (request.preset === "all_cleanable") {
    const selectedAgents = archivedAgents.filter((agent) =>
      addPaseo(selected, agent, snapshot, protection, request.cascadeDeleteCli, indexes),
    );
    if (request.cascadeDeleteCli) {
      cascadeForAgents(
        selected,
        selectedAgents,
        snapshot,
        protection,
        request.includeNativeSubagents,
        indexes,
      );
    }
    if (deps.settings?.includeJunkInOneClick !== false) {
      for (const session of junk) {
        addCli(selected, session, snapshot, protection);
      }
    }
    if (request.includeNativeSubagents) {
      const pending = snapshot.cliSessions.filter(
        (session) => {
          if (session.category !== "native_subagent" || session.paseoAgentId) {
            return false;
          }
          const parentKey = session.parentCliSessionId
            ? cliKey({ provider: session.provider, id: session.parentCliSessionId })
            : undefined;
          return parentKey ? selected.cli.has(parentKey) : session.sourceClient === "Paseo";
        },
      );
      let pendingIndex = 0;
      while (pendingIndex < pending.length) {
        const session = pending[pendingIndex++];
        if (!session || !addCli(selected, session, snapshot, protection)) {
          continue;
        }
        for (const child of indexes.children.get(cliKey(session)) ?? []) {
          if (
            child.category === "native_subagent" &&
            !child.paseoAgentId &&
            !selected.cli.has(cliKey(child))
          ) {
            pending.push(child);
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
      const treeAgentIds = new Set(tree.agentIds);
      for (const agent of snapshot.paseoAgents.filter((candidate) => treeAgentIds.has(candidate.id))) {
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
              addProtectedCliForAgent(selected, agent, snapshot, protection, indexes);
              }
          }
          continue;
        }
        if (addPaseo(selected, agent, snapshot, protection, request.cascadeDeleteCli, indexes)) {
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
          indexes,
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
      if (addPaseo(selected, agent, snapshot, protection, request.cascadeDeleteCli, indexes)) {
        selectedAgents.push(agent);
      }
    }
    for (const id of requestedAgentIds) {
      if (!indexes.agentsById.has(id)) {
        warnings.push(`未找到 Paseo 会话 ${id}`);
      }
    }
    for (const target of request.cliTargets ?? []) {
      const session = indexes.byKey.get(
        cliKey({ provider: target.provider, id: target.sessionId }),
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
        indexes,
      );
    }
  }

  for (const session of [...selected.cli.values()]) {
    const references = indexes.paseoReferences.get(cliKey(session)) ?? [];
    if (session.paseoAgentId) {
      const directAgent = indexes.agentsById.get(session.paseoAgentId);
      if (directAgent && !references.some((agent) => agent.id === directAgent.id)) {
        references.push(directAgent);
      }
    }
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
  pruneNativeSubagentsWithoutSelectedParents(selected, snapshot, indexes);
  return { selected, warnings };
}

export function summaryText(
  paseoCount: number,
  cliCount: number,
  bytes: number,
  protectedCount: number,
): string {
  return (
    `将彻底删除 ${paseoCount} 条 Paseo 记录和 ` +
    `${cliCount} 条底层 CLI 会话，预计释放 ${formatBytes(bytes)} ` +
    `（已自动保护 ${protectedCount} 条会话）`
  );
}

export function toTargetItems(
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

export function toCliTargetItems(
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
