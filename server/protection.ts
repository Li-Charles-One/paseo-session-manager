import {
  protectionReasonLabelZh,
  type CliSession,
  type PaseoAgent,
  type ProtectionReason,
  type SessionInventorySnapshot,
} from "../shared/session-contracts";

export interface ProtectionEvaluation {
  protected: boolean;
  reasons: ProtectionReason[];
  reasonText: string;
}

export interface ProtectionContext {
  callerEnv?: Record<string, string | undefined>;
}

export interface ProtectionEvaluator {
  paseoAgent(agent: PaseoAgent): ProtectionEvaluation;
  cliSession(session: CliSession): ProtectionEvaluation;
}

export const UNPROTECTED_EVALUATION: ProtectionEvaluation = Object.freeze({
  protected: false,
  reasons: Object.freeze([]) as unknown as ProtectionReason[],
  reasonText: "未命中保护锁",
});

function uniqueReasons(reasons: ProtectionReason[]): ProtectionReason[] {
  return [...new Set(reasons)];
}

function reasonText(reasons: ProtectionReason[]): string {
  if (reasons.length === 0) {
    return "未命中保护锁";
  }
  return uniqueReasons(reasons)
    .map((reason) => protectionReasonLabelZh(reason))
    .join("、");
}

function evaluation(reasons: ProtectionReason[]): ProtectionEvaluation {
  const normalized = uniqueReasons(reasons);
  return {
    protected: normalized.length > 0,
    reasons: normalized,
    reasonText: reasonText(normalized),
  };
}

function activeAgent(agent: PaseoAgent): boolean {
  return (
    !agent.archivedAt ||
    agent.lastStatus === "running" ||
    agent.lastStatus === "initializing"
  );
}

function cliKey(session: Pick<CliSession, "provider" | "id">): string {
  return `${session.provider}:${session.id}`;
}

function runningCliStatus(session: CliSession): boolean {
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

function createProtectionState(
  snapshot: SessionInventorySnapshot,
  context: ProtectionContext,
): {
  agents: Map<string, ProtectionEvaluation>;
  sessions: Map<string, ProtectionEvaluation>;
} {
  const callerEnv = context.callerEnv ?? process.env;
  const agentById = new Map(snapshot.paseoAgents.map((agent) => [agent.id, agent]));
  const sessionByKey = new Map(
    snapshot.cliSessions.map((session) => [cliKey(session), session]),
  );
  const childrenBySession = new Map<string, CliSession[]>();
  const agentsBySession = new Map<string, PaseoAgent[]>();
  const sessionsByAgent = new Map<string, CliSession[]>();
  const processByAgent = new Map<string, Set<string>>();
  for (const process of snapshot.runningProcesses ?? []) {
    if (!process.agentId) {
      continue;
    }
    const providers = processByAgent.get(process.agentId) ?? new Set<string>();
    providers.add(process.provider);
    processByAgent.set(process.agentId, providers);
  }

  for (const agent of snapshot.paseoAgents) {
    if (agent.provider && agent.cliSessionId) {
      const key = cliKey({
        provider: agent.provider as CliSession["provider"],
        id: agent.cliSessionId,
      });
      const associated = agentsBySession.get(key) ?? [];
      associated.push(agent);
      agentsBySession.set(key, associated);
    }
  }
  for (const session of snapshot.cliSessions) {
    if (session.parentCliSessionId) {
      const parentKey = cliKey({
        provider: session.provider,
        id: session.parentCliSessionId,
      });
      const children = childrenBySession.get(parentKey) ?? [];
      children.push(session);
      childrenBySession.set(parentKey, children);
    }
    if (session.paseoAgentId) {
      const agent = agentById.get(session.paseoAgentId);
      if (agent) {
        const associatedSessions = sessionsByAgent.get(agent.id) ?? [];
        associatedSessions.push(session);
        sessionsByAgent.set(agent.id, associatedSessions);
      }
      if (agent) {
        const key = cliKey({
          provider: session.provider,
          id: session.id,
        });
        const associated = agentsBySession.get(key) ?? [];
        if (!associated.some((candidate) => candidate.id === agent.id)) {
          associated.push(agent);
          agentsBySession.set(key, associated);
        }
      }
    }
  }
  for (const agent of snapshot.paseoAgents) {
    if (!agent.provider || !agent.cliSessionId) {
      continue;
    }
    const associatedSessions = sessionsByAgent.get(agent.id) ?? [];
    const session = sessionByKey.get(
      cliKey({
        provider: agent.provider as CliSession["provider"],
        id: agent.cliSessionId,
      }),
    );
    if (
      session &&
      !associatedSessions.some((candidate) => cliKey(candidate) === cliKey(session))
    ) {
      associatedSessions.push(session);
    }
    if (associatedSessions.length > 0) {
      sessionsByAgent.set(agent.id, associatedSessions);
    }
  }

  const agentReasons = new Map<string, ProtectionReason[]>();
  const sessionReasons = new Map<string, ProtectionReason[]>();
  const queuedAgents = new Set<string>();
  const queuedSessions = new Set<string>();
  const queue: Array<{ kind: "agent" | "session"; key: string }> = [];
  const cliUpwardSignals = new Set<string>();
  const cliUpwardLinkedSignals = new Set<string>();
  const cliDownwardSignals = new Set<string>();
  const agentDownwardSignals = new Set<string>();

  const agentHasDownwardReason = (reason: ProtectionReason): boolean =>
    reason === "active_paseo_agent" ||
    reason === "current_caller_session" ||
    reason === "active_process_detected";

  const markAgent = (
    agent: PaseoAgent,
    reason: ProtectionReason,
    downward = agentHasDownwardReason(reason),
  ): void => {
    const reasons = agentReasons.get(agent.id) ?? [];
    let changed = false;
    if (!reasons.includes(reason)) {
      reasons.push(reason);
      agentReasons.set(agent.id, reasons);
      changed = true;
    }
    if (downward && !agentDownwardSignals.has(agent.id)) {
      agentDownwardSignals.add(agent.id);
      changed = true;
    }
    if (changed && !queuedAgents.has(agent.id)) {
      queuedAgents.add(agent.id);
      queue.push({ kind: "agent", key: agent.id });
    }
  };

  const markSession = (
    session: CliSession,
    reason: ProtectionReason,
    upward = false,
    downward = false,
  ): void => {
    const key = cliKey(session);
    const reasons = sessionReasons.get(key) ?? [];
    let changed = false;
    if (!reasons.includes(reason)) {
      reasons.push(reason);
      sessionReasons.set(key, reasons);
      changed = true;
    }
    if (upward && !cliUpwardSignals.has(key)) {
      cliUpwardSignals.add(key);
      changed = true;
    }
    if (
      upward &&
      reason === "linked_to_active_paseo" &&
      !cliUpwardLinkedSignals.has(key)
    ) {
      cliUpwardLinkedSignals.add(key);
      changed = true;
    }
    if (downward && !cliDownwardSignals.has(key)) {
      cliDownwardSignals.add(key);
      changed = true;
    }
    if (changed && !queuedSessions.has(key)) {
      queuedSessions.add(key);
      queue.push({ kind: "session", key });
    }
  };

  for (const agent of snapshot.paseoAgents) {
    if (agent.protected) {
      for (const reason of agent.protectionReasons) {
        markAgent(agent, reason);
      }
      if (agent.protectionReasons.length === 0) {
        markAgent(agent, "active_paseo_agent");
      }
    }
    if (activeAgent(agent)) {
      markAgent(agent, "active_paseo_agent");
    }
    if (callerEnv.PASEO_AGENT_ID && callerEnv.PASEO_AGENT_ID === agent.id) {
      markAgent(agent, "current_caller_session");
    }
    const processProviders = processByAgent.get(agent.id);
    if (
      processProviders &&
      (!agent.provider || processProviders.has(agent.provider))
    ) {
      markAgent(agent, "active_process_detected");
    }
    if (
      agent.cliSessionId &&
      callerEnv.ANTIGRAVITY_CONVERSATION_ID === agent.cliSessionId
    ) {
      markAgent(agent, "current_caller_session");
    }
  }

  for (const session of snapshot.cliSessions) {
    if (session.protected) {
      for (const reason of session.protectionReasons) {
        markSession(
          session,
          reason,
          reason === "running_cli_session" ||
            reason === "current_caller_session" ||
            reason === "active_process_detected",
          reason === "running_cli_session" ||
            reason === "current_caller_session" ||
            reason === "active_process_detected",
        );
      }
      if (session.protectionReasons.length === 0) {
        markSession(session, "linked_to_active_paseo");
      }
    }
    if (session.category === "paseo_active") {
      markSession(session, "linked_to_active_paseo", true, true);
    }
    if (runningCliStatus(session)) {
      markSession(session, "running_cli_session", true, true);
    }
    if (
      session.provider === "antigravity" &&
      callerEnv.ANTIGRAVITY_CONVERSATION_ID === session.id
    ) {
      markSession(session, "current_caller_session", true, true);
    }
    const hasProcessForAgent = (agentId: string | undefined): boolean =>
      Boolean(agentId && processByAgent.get(agentId)?.has(session.provider));
    if (
      hasProcessForAgent(session.paseoAgentId) ||
      (agentsBySession.get(cliKey(session)) ?? []).some((agent) =>
        agent.provider === session.provider && hasProcessForAgent(agent.id),
      )
    ) {
      markSession(session, "active_process_detected", true, true);
    }
  }

  let queueIndex = 0;
  while (queueIndex < queue.length) {
    const item = queue[queueIndex++];
    if (!item) {
      continue;
    }
    if (item.kind === "agent") {
      queuedAgents.delete(item.key);
    } else {
      queuedSessions.delete(item.key);
    }
    if (item.kind === "agent") {
      const agent = agentById.get(item.key);
      if (!agent) {
        continue;
      }
      if (agent.parentAgentId) {
        const parent = agentById.get(agent.parentAgentId);
        if (parent) {
          markAgent(parent, "has_active_child_agent");
        }
      }
      const callerAgent = agentReasons.get(agent.id)?.includes("current_caller_session") ?? false;
      const processAgent = agentReasons.get(agent.id)?.includes("active_process_detected") ?? false;
      const downwardAgent = agentDownwardSignals.has(agent.id);
      for (const session of sessionsByAgent.get(agent.id) ?? []) {
        markSession(
          session,
          callerAgent
            ? "current_caller_session"
            : processAgent
              ? "active_process_detected"
              : "linked_to_active_paseo",
          callerAgent || processAgent,
          downwardAgent,
        );
      }
      continue;
    }

    const session = sessionByKey.get(item.key);
    if (!session) {
      continue;
    }
    if (cliUpwardSignals.has(item.key)) {
      if (session.parentCliSessionId) {
        const parent = sessionByKey.get(
          cliKey({ provider: session.provider, id: session.parentCliSessionId }),
        );
        if (parent) {
          markSession(parent, "linked_to_active_paseo", true, false);
        }
      }
      for (const agent of agentsBySession.get(item.key) ?? []) {
        const directSignal = sessionReasons.get(item.key)?.find(
          (reason) =>
            reason === "current_caller_session" ||
            reason === "running_cli_session" ||
            reason === "active_process_detected",
        );
        const hasOtherUpwardSignal = cliUpwardLinkedSignals.has(item.key);
        if (
          directSignal === "active_process_detected" &&
          !processByAgent.get(agent.id)?.has(session.provider)
        ) {
          if (!hasOtherUpwardSignal) {
            continue;
          }
          markAgent(agent, "linked_to_active_paseo", false);
          continue;
        }
        markAgent(agent, directSignal ?? "linked_to_active_paseo");
      }
    }
    if (cliDownwardSignals.has(item.key)) {
      for (const child of childrenBySession.get(item.key) ?? []) {
        if (child.category === "native_subagent") {
          markSession(child, "linked_to_active_paseo", false, true);
        }
      }
    }
  }

  const agents = new Map<string, ProtectionEvaluation>();
  const sessions = new Map<string, ProtectionEvaluation>();
  for (const agent of snapshot.paseoAgents) {
    const reasons = agentReasons.get(agent.id);
    if (reasons?.length) agents.set(agent.id, evaluation(reasons));
  }
  for (const session of snapshot.cliSessions) {
    const reasons = sessionReasons.get(cliKey(session));
    if (reasons?.length) sessions.set(cliKey(session), evaluation(reasons));
  }
  return { agents, sessions };
}

export function createProtectionEvaluator(
  snapshot: SessionInventorySnapshot,
  context: ProtectionContext = {},
): ProtectionEvaluator {
  const state = createProtectionState(snapshot, context);
  return {
    paseoAgent(agent) {
      return state.agents.get(agent.id) ?? UNPROTECTED_EVALUATION;
    },
    cliSession(session) {
      return state.sessions.get(cliKey(session)) ?? UNPROTECTED_EVALUATION;
    },
  };
}

export function evaluatePaseoAgentProtection(
  agent: PaseoAgent,
  snapshot: SessionInventorySnapshot,
  context: ProtectionContext = {},
): ProtectionEvaluation {
  return createProtectionEvaluator(snapshot, context).paseoAgent(agent);
}

export function evaluateCliSessionProtection(
  session: CliSession,
  snapshot: SessionInventorySnapshot,
  context: ProtectionContext = {},
): ProtectionEvaluation {
  return createProtectionEvaluator(snapshot, context).cliSession(session);
}

export function protectionForPaseoAgent(
  agent: PaseoAgent,
  snapshot: SessionInventorySnapshot,
  context: ProtectionContext = {},
): ProtectionEvaluation {
  return evaluatePaseoAgentProtection(agent, snapshot, context);
}

export function protectionForCliSession(
  session: CliSession,
  snapshot: SessionInventorySnapshot,
  context: ProtectionContext = {},
): ProtectionEvaluation {
  return evaluateCliSessionProtection(session, snapshot, context);
}

export const isPaseoAgentProtected = evaluatePaseoAgentProtection;
export const isCliSessionProtected = evaluateCliSessionProtection;
