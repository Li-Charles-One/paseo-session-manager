import fs from "node:fs";
import path from "node:path";
import type { SQLOutputValue } from "node:sqlite";
import {
  getTableColumns,
  hasTable,
  readRows,
  sqliteFileBytes,
  withSqliteReadOnly,
} from "./sqlite-ro";
import {
  inspectProcesses,
  type ListProcesses,
  type ProcessInfo,
} from "./process-inspector";
import type { ScanPaths } from "./adapters/types";
import {
  normalizeTimestampToIso,
} from "./adapters/types";
import { mapWithConcurrency } from "./concurrency";
import type { PaseoAgent } from "../shared/session-contracts";

export interface PaseoRootTreeScan {
  rootAgentId: string;
  title?: string;
  updatedAt?: string;
  agentIds: string[];
  archivedChildCount: number;
  activeChildCount: number;
  cliBytes: number;
}

export interface PaseoScanResult {
  agents: PaseoAgent[];
  rootTrees: PaseoRootTreeScan[];
  dbBytes: number;
  warnings: string[];
  processes: ProcessInfo[];
  agentByProviderSession?: Map<string, PaseoAgent>;
  rootAgentIdByAgentId?: Map<string, string>;
  rootAgentById?: Map<string, string>;
}

type JsonRecord = Record<string, unknown>;

interface WorkspaceContext {
  id?: string;
  name?: string;
  branch?: string;
  path?: string;
  projectId?: string;
}

interface ProjectContext {
  id?: string;
  name?: string;
  path?: string;
}

interface ContextIndexes<T extends { id?: string; path?: string }> {
  byId: Map<string, T>;
  byPath: T[];
}

type WorkspaceIndexes = ContextIndexes<WorkspaceContext>;
type ProjectIndexes = ContextIndexes<ProjectContext>;

interface PaseoDbRow extends Record<string, SQLOutputValue> {}
interface SubscriptionRow extends PaseoDbRow {}

function asRecord(value: unknown): JsonRecord | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? value as JsonRecord
    : undefined;
}

function asString(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function numberValue(value: unknown): number {
  const numeric = typeof value === "bigint" ? Number(value) : value;
  return typeof numeric === "number" && Number.isFinite(numeric) ? numeric : 0;
}

function readField(record: JsonRecord, ...names: string[]): unknown {
  for (const name of names) {
    if (record[name] !== undefined && record[name] !== null) {
      return record[name];
    }
  }
  return undefined;
}

async function readJson(file: string): Promise<{ value: unknown; bytes: number } | undefined> {
  try {
    const buffer = await fs.promises.readFile(file);
    return { value: JSON.parse(buffer.toString("utf8")) as unknown, bytes: buffer.byteLength };
  } catch {
    return undefined;
  }
}

async function walkJson(dir: string, output: string[] = []): Promise<string[]> {
  let entries: fs.Dirent[];
  try {
    entries = await fs.promises.readdir(dir, { withFileTypes: true });
  } catch {
    return output;
  }

  const nested = await Promise.all(
    entries.map(async (entry) => {
      const file = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        return walkJson(file);
      }
      return entry.isFile() && entry.name.endsWith(".json") ? [file] : [];
    }),
  );
  for (const files of nested) {
    output.push(...files);
  }
  return output;
}

function collectRecords(value: unknown, output: JsonRecord[] = []): JsonRecord[] {
  if (Array.isArray(value)) {
    for (const item of value) {
      collectRecords(item, output);
    }
    return output;
  }

  const record = asRecord(value);
  if (!record) {
    return output;
  }
  output.push(record);
  for (const nested of Object.values(record)) {
    if (nested && typeof nested === "object") {
      collectRecords(nested, output);
    }
  }
  return output;
}

function contextFromRecord(record: JsonRecord): WorkspaceContext | undefined {
  const id = asString(readField(record, "id", "workspaceId", "workspace_id"));
  const pathValue = asString(
    readField(
      record,
      "path",
      "rootPath",
      "root_path",
      "directory",
      "cwd",
      "worktree",
      "worktreeRoot",
    ),
  );
  const name = asString(
    readField(record, "name", "workspaceName", "workspace_name", "displayName"),
  );
  const branch = asString(readField(record, "branch", "branchName", "branch_name"));
  const projectId = asString(readField(record, "projectId", "project_id"));
  if (!id && !pathValue && !name && !branch) {
    return undefined;
  }
  return { id, name, branch, path: pathValue, projectId };
}

function projectFromRecord(record: JsonRecord): ProjectContext | undefined {
  const id = asString(readField(record, "id", "projectId", "project_id"));
  const name = asString(
    readField(record, "name", "projectName", "project_name", "displayName", "title"),
  );
  const pathValue = asString(readField(record, "path", "rootPath", "root_path", "directory"));
  if (!id && !name && !pathValue) {
    return undefined;
  }
  return { id, name, path: pathValue };
}

async function loadWorkspaceContext(
  paseoHome: string,
): Promise<{
  workspaces: WorkspaceContext[];
  projects: ProjectContext[];
}> {
  const [projectsJson, workspacesJson] = await Promise.all([
    readJson(path.join(paseoHome, "projects", "projects.json")),
    readJson(path.join(paseoHome, "projects", "workspaces.v2.json")),
  ]);
  const workspaces = collectRecords(workspacesJson?.value)
    .map(contextFromRecord)
    .filter((value): value is WorkspaceContext => Boolean(value));
  const projects = collectRecords(projectsJson?.value)
    .map(projectFromRecord)
    .filter((value): value is ProjectContext => Boolean(value));
  return { workspaces, projects };
}

function contextIndexes<T extends { id?: string; path?: string }>(
  contexts: T[],
): ContextIndexes<T> {
  const byId = new Map<string, T>();
  for (const context of contexts) {
    if (context.id && !byId.has(context.id)) {
      byId.set(context.id, context);
    }
  }
  return {
    byId,
    byPath: [...contexts]
      .filter((context) => context.path)
      .sort((left, right) => (right.path?.length ?? 0) - (left.path?.length ?? 0)),
  };
}

function chooseWorkspace(
  agent: JsonRecord,
  contexts: WorkspaceIndexes,
): WorkspaceContext | undefined {
  const workspaceId = asString(readField(agent, "workspaceId", "workspace_id"));
  const cwd = asString(readField(agent, "cwd", "directory", "worktree"));
  return (
    (workspaceId ? contexts.byId.get(workspaceId) : undefined) ??
    contexts.byPath.find((context) => cwd?.startsWith(context.path ?? ""))
  );
}

function chooseProject(
  agent: JsonRecord,
  workspace: WorkspaceContext | undefined,
  projects: ProjectIndexes,
): ProjectContext | undefined {
  const projectId =
    asString(readField(agent, "projectId", "project_id")) ?? workspace?.projectId;
  const cwd = asString(readField(agent, "cwd", "directory", "worktree"));
  return (
    (projectId ? projects.byId.get(projectId) : undefined) ??
    projects.byPath.find((project) => cwd?.startsWith(project.path ?? ""))
  );
}

function extractParentAgentId(raw: JsonRecord): string | undefined {
  const labels = asRecord(raw.labels);
  return (
    asString(readField(raw, "parentAgentId", "parent_agent_id")) ??
    asString(labels?.["paseo.parent-agent-id"])
  );
}

function cliId(raw: JsonRecord): string | undefined {
  const persistence = asRecord(raw.persistence);
  const runtimeInfo = asRecord(raw.runtimeInfo);
  const metadata = asRecord(persistence?.metadata);
  const pluginPersistence = asRecord(metadata?.pluginProviderPersistence);
  const pluginData = asRecord(pluginPersistence?.data);
  const candidates = [
    runtimeInfo?.sessionId,
    persistence?.sessionId,
    persistence?.nativeHandle,
    pluginData?.sessionId,
    metadata?.threadId,
  ];

  for (const value of candidates) {
    if (typeof value !== "string" || !value) {
      continue;
    }
    if (value.startsWith("plugin:")) {
      try {
        const parsed = JSON.parse(value.slice("plugin:".length)) as JsonRecord;
        const data = asRecord(parsed.data);
        const sessionId = asString(data?.sessionId);
        if (sessionId) {
          return sessionId;
        }
      } catch {
        // Continue with the other persistence fields.
      }
    } else {
      return value;
    }
  }
  return undefined;
}

function isActiveAgent(agent: PaseoAgent): boolean {
  return (
    !agent.archivedAt ||
    agent.lastStatus === "running" ||
    agent.lastStatus === "initializing"
  );
}

export async function scanPaseoCore(
  paths: ScanPaths,
): Promise<PaseoScanResult> {
  const warnings: string[] = [];
  const agents: PaseoAgent[] = [];
  const contexts = await loadWorkspaceContext(paths.paseoHome);
  const workspaceContext = contextIndexes(contexts.workspaces);
  const projectContext = contextIndexes(contexts.projects);
  const agentDir = path.join(paths.paseoHome, "agents");
  const agentFiles = await walkJson(agentDir);
  const scannedAgents = await mapWithConcurrency(agentFiles, 32, async (file) => {
    const loaded = await readJson(file);
    const raw = asRecord(loaded?.value);
    if (!raw || typeof raw.id !== "string") {
      return { file, agent: undefined };
    }

    const workspace = chooseWorkspace(raw, workspaceContext);
    const project = chooseProject(raw, workspace, projectContext);
    const cwd = asString(readField(raw, "cwd", "directory", "worktree"));
    const provider = asString(readField(raw, "provider", "cliProvider", "cli_provider"));
    const workspaceId =
      asString(readField(raw, "workspaceId", "workspace_id")) ?? workspace?.id;
    return {
      file,
      agent: {
        id: raw.id,
        provider,
        cwd,
        workspaceId,
        workspaceName:
          asString(readField(raw, "workspaceName", "workspace_name")) ?? workspace?.name,
        branch: asString(readField(raw, "branch", "branchName")) ?? workspace?.branch,
        projectName:
          asString(readField(raw, "projectName", "project_name")) ?? project?.name,
        projectId:
          asString(readField(raw, "projectId", "project_id")) ?? project?.id,
        title: asString(readField(raw, "title", "name")),
        createdAt: normalizeTimestampToIso(raw.createdAt ?? raw.created_at),
        updatedAt: normalizeTimestampToIso(raw.updatedAt ?? raw.updated_at),
        lastActivityAt: normalizeTimestampToIso(
          raw.lastActivityAt ?? raw.last_activity_at,
        ),
        archivedAt: normalizeTimestampToIso(raw.archivedAt ?? raw.archived_at),
        lastStatus: asString(readField(raw, "lastStatus", "last_status", "status")),
        parentAgentId: extractParentAgentId(raw),
        cliSessionId: cliId(raw),
        waitingOnCount: 0,
        nativeSubagentCount: 0,
        children: [],
        protected: false,
        protectionReasons: [],
        bytes: loaded?.bytes ?? 0,
      } satisfies PaseoAgent,
    };
  });
  for (const result of scannedAgents) {
    if (result.agent) {
      agents.push(result.agent);
    } else {
      warnings.push(`无法读取 Agent 文件 ${result.file}`);
    }
  }

  const dbFile = path.join(paths.paseoHome, "paseo.db");
  const [dbBytes, dbStat] = await Promise.all([
    sqliteFileBytes(dbFile),
    fs.promises.stat(dbFile).catch(() => undefined),
  ]);
  const waitingByAgent = new Map<string, number>();
  const nativeByAgent = new Map<string, number>();
  if (dbStat) {
    try {
      await withSqliteReadOnly(dbFile, (db) => {
        const timelineColumns = hasTable(db, "timeline_scopes")
          ? getTableColumns(db, "timeline_scopes")
          : undefined;
        if (timelineColumns?.has("agent_id") && timelineColumns.has("subagent_id")) {
          const timelineRows = readRows<PaseoDbRow>(db, `SELECT "agent_id" AS "agent_id", COUNT(*) AS "count" FROM "timeline_scopes" WHERE "subagent_id" IS NOT NULL AND typeof("agent_id") = 'text' AND "agent_id" != '' GROUP BY "agent_id"`);
          for (const row of timelineRows) {
            const agentId = asString(row.agent_id);
            if (agentId) {
              nativeByAgent.set(agentId, numberValue(row.count));
            }
          }
        }

        if (hasTable(db, "agent_subscriptions")) {
          const columns = getTableColumns(db, "agent_subscriptions");
          const candidates = ["subscriber_agent_id", "subscriberAgentId", "agent_id", "target_agent_id", "targetAgentId", "waiting_on_agent_id"].filter((column) => columns.has(column));
          if (candidates.length > 0) {
            const expression = candidates.length === 1
              ? `CASE WHEN typeof("${candidates[0]}") = 'text' AND "${candidates[0]}" != '' THEN "${candidates[0]}" END`
              : `COALESCE(${candidates.map((column) => `CASE WHEN typeof("${column}") = 'text' AND "${column}" != '' THEN "${column}" END`).join(", ")})`;
            const rows = readRows<SubscriptionRow>(db, `SELECT ${expression} AS "agent_id", COUNT(*) AS "count" FROM "agent_subscriptions" GROUP BY 1`);
            for (const row of rows) {
              const agentId = asString(row.agent_id);
              if (agentId) waitingByAgent.set(agentId, numberValue(row.count));
            }
          }
        }
      });
    } catch (error) {
      warnings.push(`Paseo 数据库读取失败: ${String(error)}`);
    }
  }

  for (const agent of agents) {
    agent.waitingOnCount = waitingByAgent.get(agent.id) ?? 0;
    agent.nativeSubagentCount = nativeByAgent.get(agent.id) ?? 0;
  }

  const byId = new Map(agents.map((agent) => [agent.id, agent]));
  for (const agent of agents) {
    if (agent.parentAgentId && byId.has(agent.parentAgentId)) {
      byId.get(agent.parentAgentId)?.children.push(agent.id);
    }
  }

  const roots = agents.filter(
    (agent) => !agent.parentAgentId || !byId.has(agent.parentAgentId),
  );
  const visited = new Set<string>();
  const rootTrees: PaseoRootTreeScan[] = [];

  const buildTree = (root: PaseoAgent): void => {
    if (visited.has(root.id)) {
      return;
    }
    const list: PaseoAgent[] = [];
    const visit = (agent: PaseoAgent): void => {
      if (visited.has(agent.id)) {
        return;
      }
      visited.add(agent.id);
      list.push(agent);
      for (const childId of agent.children) {
        const child = byId.get(childId);
        if (child) {
          visit(child);
        }
      }
    };
    visit(root);
    rootTrees.push({
      rootAgentId: root.id,
      title: root.title,
      updatedAt: root.updatedAt ?? root.lastActivityAt,
      agentIds: list.map((agent) => agent.id),
      archivedChildCount: list.slice(1).filter((agent) => Boolean(agent.archivedAt)).length,
      activeChildCount: list.slice(1).filter((agent) => isActiveAgent(agent)).length,
      cliBytes: 0,
    });
  };

  for (const root of roots) {
    buildTree(root);
  }
  for (const agent of agents) {
    buildTree(agent);
  }

  rootTrees.sort(
    (left, right) =>
      (Date.parse(right.updatedAt ?? "") || 0) -
      (Date.parse(left.updatedAt ?? "") || 0),
  );

  const agentByProviderSession = new Map<string, PaseoAgent>();
  const rootAgentIdByAgentId = new Map<string, string>();
  for (const tree of rootTrees) {
    for (const agentId of tree.agentIds) {
      rootAgentIdByAgentId.set(agentId, tree.rootAgentId);
    }
  }
  for (const agent of agents) {
    if (!agent.provider || !agent.cliSessionId) {
      continue;
    }
    const key = `${agent.provider}:${agent.cliSessionId}`;
    const current = agentByProviderSession.get(key);
    if (
      !current ||
      !isActiveAgent(current) && isActiveAgent(agent)
    ) {
      agentByProviderSession.set(key, agent);
    }
  }
  return {
    agents,
    rootTrees,
    dbBytes,
    warnings,
    processes: [],
    agentByProviderSession,
    rootAgentIdByAgentId,
    rootAgentById: rootAgentIdByAgentId,
  };
}

export async function scanPaseo(
  paths: ScanPaths,
  listProcesses?: ListProcesses,
): Promise<PaseoScanResult> {
  const warnings: string[] = [];
  const [result, processes] = await Promise.all([
    scanPaseoCore(paths),
    inspectProcesses(listProcesses, warnings),
  ]);
  result.warnings.push(...warnings);
  result.processes = processes;
  return result;
}

export { cliId as extractCliSessionId };
export { isActiveAgent };
export { normalizeTimestampToIso } from "./adapters/types";
