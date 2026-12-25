import type { CliProviderId, CliSession, PaseoAgent } from "../../shared/session-contracts";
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
  paseo: PaseoScanResult;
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

export interface CliSessionAdapter {
  id: CliProviderId;
  label: string;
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

export function toJsonValue(value: unknown): unknown {
  if (value === null || typeof value === "string" || typeof value === "boolean") {
    return value;
  }
  if (typeof value === "number") {
    return Number.isFinite(value) ? value : undefined;
  }
  if (typeof value === "bigint") {
    const numeric = Number(value);
    return Number.isSafeInteger(numeric) ? numeric : value.toString();
  }
  if (value instanceof Uint8Array) {
    return Buffer.from(value).toString("base64");
  }
  if (Array.isArray(value)) {
    return value.map(toJsonValue).filter((item) => item !== undefined);
  }
  if (typeof value === "object") {
    const output: Record<string, unknown> = {};
    for (const [key, nested] of Object.entries(value)) {
      const converted = toJsonValue(nested);
      if (converted !== undefined) {
        output[key] = converted;
      }
    }
    return output;
  }
  return undefined;
}

export function sanitizeMetadata(values: Record<string, unknown>): Record<string, unknown> {
  const converted = toJsonValue(values);
  return converted && typeof converted === "object" && !Array.isArray(converted)
    ? converted as Record<string, unknown>
    : {};
}

export function findPaseoAgent(
  agents: PaseoAgent[],
  provider: CliProviderId,
  sessionId: string,
): PaseoAgent | undefined {
  const isActive = (agent: PaseoAgent): boolean =>
    !agent.archivedAt ||
    agent.lastStatus === "running" ||
    agent.lastStatus === "initializing";
  return agents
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
  return paseo.rootTrees.find((tree) =>
    tree.agents.some((agent) => agent.id === agentId),
  )?.rootAgentId;
}
