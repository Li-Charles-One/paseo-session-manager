import type {
  CliProviderId,
  CliSession,
  PaseoAgent,
  SessionCapabilities,
} from "../../shared/session-contracts";
import type { PaseoScanResult } from "../paseo-scanner";
import type { CommandRunner } from "../cli-runner";

export interface ScanPaths {
  paseoHome: string;
  antigravityHome: string;
  codexHome: string;
  opencodeHome: string;
  claudeHome: string;
}

export interface ProviderScanStats {
  databaseBytes?: number;
  projectCount?: number;
  worktreeCount?: number;
}

export interface ScannerContext {
  paths: ScanPaths;
  warnings: string[];
  listProcesses?: () => string | Promise<string>;
  providerStats?: Map<CliProviderId, ProviderScanStats>;
}

export interface AdapterRuntime {
  runner?: CommandRunner;
  commandRunner?: CommandRunner;
  paths?: Partial<ScanPaths>;
  antigravityHome?: string;
  claudeHome?: string;
  env?: Record<string, string | undefined>;
  timeout?: number;
  timeoutMs?: number;
  maxBuffer?: number;
  sessions?: CliSession[] | Map<string, CliSession>;
}

export function runtimeCommandRunner(runtime: AdapterRuntime): CommandRunner | undefined {
  return runtime.runner ?? runtime.commandRunner;
}

export interface AdapterOperationResult {
  reclaimedBytes?: number;
  warnings?: string[];
  succeededIds?: string[];
  failedIds?: Array<{ id: string; error: string }>;
}

export type CliSessionAction = "delete" | "archive" | "unarchive" | "compact";

export type CliSessionCapabilities = Partial<SessionCapabilities>;

export interface CliSessionAdapter {
  id: CliProviderId;
  label: string;
  capabilities?: CliSessionCapabilities;
  scan(ctx: ScannerContext): Promise<CliSession[]>;
  deleteSessions?: (
    ids: string[],
    runtime?: AdapterRuntime,
  ) => Promise<AdapterOperationResult | void>;
  archiveSession?: (
    id: string,
    runtime?: AdapterRuntime,
  ) => Promise<AdapterOperationResult | void>;
  unarchiveSession?: (
    id: string,
    runtime?: AdapterRuntime,
  ) => Promise<AdapterOperationResult | void>;
  compactSessions?: (
    ids: string[],
    runtime?: AdapterRuntime,
  ) => Promise<AdapterOperationResult | void>;
}

export function normalizeTimestampToIso(value: unknown): string | undefined {
  let milliseconds: number | undefined;

  if (typeof value === "bigint") {
    const numeric = Number(value);
    if (Number.isFinite(numeric)) {
      milliseconds = numeric < 1e12 ? numeric * 1000 : numeric;
    }
  } else if (typeof value === "number") {
    if (Number.isFinite(value) && value > 0) {
      milliseconds = value < 1e12 ? value * 1000 : value;
    }
  } else if (typeof value === "string") {
    const trimmed = value.trim();
    if (!trimmed) {
      return undefined;
    }

    const numeric = Number(trimmed);
    if (Number.isFinite(numeric) && numeric > 0) {
      milliseconds = numeric < 1e12 ? numeric * 1000 : numeric;
    } else {
      const parsed = Date.parse(trimmed);
      if (Number.isFinite(parsed) && parsed > 0) {
        milliseconds = parsed;
      }
    }
  }

  if (milliseconds === undefined || !Number.isFinite(milliseconds) || milliseconds <= 0) {
    return undefined;
  }

  const date = new Date(milliseconds);
  if (Number.isNaN(date.getTime()) || date.getUTCFullYear() <= 1) {
    return undefined;
  }

  return date.toISOString();
}

export function findPaseoAgent(
  paseo: PaseoScanResult | PaseoAgent[],
  provider: CliProviderId,
  sessionId: string,
): PaseoAgent | undefined {
  if (Array.isArray(paseo)) {
    const isActive = (agent: PaseoAgent): boolean =>
      !agent.archivedAt ||
      agent.lastStatus === "running" ||
      agent.lastStatus === "initializing";
    return paseo
      .filter(
        (agent) =>
          agent.provider === provider && agent.cliSessionId === sessionId,
      )
      .sort((left, right) => Number(isActive(right)) - Number(isActive(left)))[0];
  }
  if (paseo.agentByProviderSession) {
    return paseo.agentByProviderSession.get(`${provider}:${sessionId}`);
  }
  const isActive = (agent: PaseoAgent): boolean =>
    !agent.archivedAt ||
    agent.lastStatus === "running" ||
    agent.lastStatus === "initializing";
  return paseo.agents
    .filter(
      (agent) =>
        agent.provider === provider && agent.cliSessionId === sessionId,
    )
    .sort((left, right) => Number(isActive(right)) - Number(isActive(left)))[0];
}

export function rootAgentIdFor(
  paseo: PaseoScanResult,
  agentId: string | undefined,
): string | undefined {
  if (!agentId) {
    return undefined;
  }
  const indexed = paseo.rootAgentIdByAgentId ?? paseo.rootAgentById;
  if (indexed) {
    return indexed.get(agentId);
  }
  return paseo.rootTrees.find((tree) => tree.agentIds.includes(agentId))?.rootAgentId;
}
