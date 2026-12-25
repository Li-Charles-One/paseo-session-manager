import fs from "node:fs";
import path from "node:path";
import type { SQLOutputValue } from "node:sqlite";
import {
  readRowsIfTable,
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
  sanitizeMetadata,
} from "./adapters/types";
import type { PaseoAgent } from "../shared/session-contracts";

export interface PaseoRootTreeScan {
  rootAgentId: string;
  title?: string;
  updatedAt?: string;
  agents: PaseoAgent[];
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

function readField(record: JsonRecord, ...names: string[]): unknown {
  for (const name of names) {
    if (record[name] !== undefined && record[name] !== null) {
      return record[name];
    }
  }
  return undefined;
}

function readJson(file: string): Promise<unknown> {
  return fs.promises
    .readFile(file, "utf8")
    .then((contents) => JSON.parse(contents) as unknown)
    .catch(() => undefined);
}

async function walkJson(dir: string, output: string[] = []): Promise<string[]> {
  let entries: fs.Dirent[];
  try {
    entries = await fs.promises.readdir(dir, { withFileTypes: true });
  } catch {
    return output;
  }

  for (const entry of entries) {
    const file = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      await walkJson(file, output);
    } else if (entry.isFile() && entry.name.endsWith(".json")) {
      output.push(file);
    }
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
  const projectsJson = await readJson(path.join(paseoHome, "projects", "projects.json"));
  const workspacesJson = await readJson(
    path.join(paseoHome, "projects", "workspaces.v2.json"),
  );
  const workspaces = collectRecords(workspacesJson)
    .map(contextFromRecord)
    .filter((value): value is WorkspaceContext => Boolean(value));
  const projects = collectRecords(projectsJson)
    .map(projectFromRecord)
    .filter((value): value is ProjectContext => Boolean(value));
  return { workspaces, projects };
}

function chooseWorkspace(
  agent: JsonRecord,
  contexts: WorkspaceContext[],
): WorkspaceContext | undefined {
  const workspaceId = asString(readField(agent, "workspaceId", "workspace_id"));
  const cwd = asString(readField(agent, "cwd", "directory", "worktree"));
  return (
    contexts.find((context) => context.id && context.id === workspaceId) ??
    contexts
      .filter((context) => context.path && cwd)
      .sort((left, right) => (right.path?.length ?? 0) - (left.path?.length ?? 0))
      .find((context) => cwd?.startsWith(context.path ?? ""))
  );
}

function chooseProject(
  agent: JsonRecord,
  workspace: WorkspaceContext | undefined,
  projects: ProjectContext[],
): ProjectContext | undefined {
  const projectId =
    asString(readField(agent, "projectId", "project_id")) ?? workspace?.projectId;
  const cwd = asString(readField(agent, "cwd", "directory", "worktree"));
  return (
    projects.find((project) => project.id && project.id === projectId) ??
    projects
      .filter((project) => project.path && cwd)
      .sort((left, right) => (right.path?.length ?? 0) - (left.path?.length ?? 0))
      .find((project) => cwd?.startsWith(project.path ?? ""))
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
    agent.lastStatus === "idle" ||
    agent.lastStatus === "initializing"
  );
}

function subscriptionMatchesAgent(row: SubscriptionRow, agentId: string): boolean {
  const subscriber = asString(
    readField(row, "subscriber_agent_id", "subscriberAgentId", "agent_id"),
  );
  if (subscriber) {
    return subscriber === agentId;
  }
  return (
    asString(
      readField(row, "target_agent_id", "targetAgentId", "waiting_on_agent_id"),
    ) === agentId
  );
}

export async function scanPaseo(
  paths: ScanPaths,
  listProcesses?: ListProcesses,
): Promise<PaseoScanResult> {
  const warnings: string[] = [];
  const agents: PaseoAgent[] = [];
  const contexts = await loadWorkspaceContext(paths.paseoHome);
  const agentDir = path.join(paths.paseoHome, "agents");

  for (const file of await walkJson(agentDir)) {
    const rawValue = await readJson(file);
    const raw = asRecord(rawValue);
    if (!raw || typeof raw.id !== "string") {
      warnings.push(`无法读取 Agent 文件 ${file}`);
      continue;
    }

    const workspace = chooseWorkspace(raw, contexts.workspaces);
    const project = chooseProject(raw, workspace, contexts.projects);
    const cwd = asString(readField(raw, "cwd", "directory", "worktree"));
    const provider = asString(readField(raw, "provider", "cliProvider", "cli_provider"));
    const stat = await fs.promises.stat(file).catch(() => undefined);
    const workspaceId =
      asString(readField(raw, "workspaceId", "workspace_id")) ?? workspace?.id;
    agents.push({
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
      bytes: stat?.size ?? 0,
      raw: sanitizeMetadata(raw),
    });
  }

  const dbFile = path.join(paths.paseoHome, "paseo.db");
  const dbBytes = await sqliteFileBytes(dbFile);
  const waitingByAgent = new Map<string, number>();
  const nativeByAgent = new Map<string, number>();
  if (await fs.promises.stat(dbFile).catch(() => undefined)) {
    try {
      await withSqliteReadOnly(dbFile, (db) => {
        const timelineRows = readRowsIfTable<PaseoDbRow>(
          db,
          "timeline_scopes",
          "SELECT agent_id, subagent_id FROM timeline_scopes WHERE subagent_id IS NOT NULL",
        );
        for (const row of timelineRows) {
          const agentId = asString(row.agent_id);
          if (agentId) {
            nativeByAgent.set(agentId, (nativeByAgent.get(agentId) ?? 0) + 1);
          }
        }

        const subscriptionRows = readRowsIfTable<SubscriptionRow>(
          db,
          "agent_subscriptions",
          "SELECT * FROM agent_subscriptions",
        );
        for (const agent of agents) {
          const count = subscriptionRows.filter((row) =>
            subscriptionMatchesAgent(row, agent.id),
          ).length;
          if (count > 0) {
            waitingByAgent.set(agent.id, count);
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
      agents: list,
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

  const processes = await inspectProcesses(listProcesses, warnings);
  return { agents, rootTrees, dbBytes, warnings, processes };
}

export { cliId as extractCliSessionId };
export { isActiveAgent };
export { normalizeTimestampToIso } from "./adapters/types";
