import { defineRpc, defineSettings } from "@getpaseo/plugin";
import { z } from "zod";

export const CliProviderIdSchema = z.enum([
  "antigravity",
  "codex",
  "opencode",
  "claude",
]);
export type CliProviderId = z.infer<typeof CliProviderIdSchema>;

export const CliSessionCategorySchema = z.enum([
  "paseo_active",
  "paseo_archived",
  "native_subagent",
  "title_helper",
  "empty_shell",
  "standalone_cli",
  "auto_review",
  "ghost_record",
  "paseo_orphan",
  "orphan_files",
]);
export type CliSessionCategory = z.infer<typeof CliSessionCategorySchema>;

export const ProtectionReasonSchema = z.enum([
  "active_paseo_agent",
  "running_cli_session",
  "current_caller_session",
  "linked_to_active_paseo",
  "has_active_child_agent",
  "active_process_detected",
]);
export type ProtectionReason = z.infer<typeof ProtectionReasonSchema>;

export const ProviderSessionStateSchema = z.enum([
  "active",
  "idle",
  "archived",
  "missing",
  "disk_only",
  "unknown",
]);
export type ProviderSessionState = z.infer<typeof ProviderSessionStateSchema>;

export const SessionStorageStateSchema = z.object({
  indexPresent: z.boolean(),
  payloadPresent: z.boolean(),
  diskOnly: z.boolean().default(false),
  backupCount: z.number().int().nonnegative().default(0),
});
export type SessionStorageState = z.infer<typeof SessionStorageStateSchema>;

export const SessionIntegritySchema = z.object({
  indexPayloadMatch: z.boolean(),
  issues: z.array(z.string()).default([]),
});
export type SessionIntegrity = z.infer<typeof SessionIntegritySchema>;

export const SessionCapabilitiesSchema = z.object({
  delete: z.boolean(),
  archive: z.boolean(),
  unarchive: z.boolean(),
  compact: z.boolean(),
  stop: z.boolean(),
});
export type SessionCapabilities = z.infer<typeof SessionCapabilitiesSchema>;

export const SessionProjectSchema = z.object({
  id: z.string(),
  name: z.string().optional(),
  cwd: z.string().optional(),
  workspaceId: z.string().optional(),
  workspaceName: z.string().optional(),
  branch: z.string().optional(),
  sources: z.array(z.string()).default([]),
});
export type SessionProject = z.infer<typeof SessionProjectSchema>;

export const CleanupPresetSchema = z.enum([
  "archived_paseo",
  "archived_cli_sessions",
  "cli_junk",
  "provider_orphans",
  "missing_payloads",
  "all_cli_sessions",
  "all_cleanable",
  "paseo_tree",
  "custom",
]);
export type CleanupPreset = z.infer<typeof CleanupPresetSchema>;

const IsoDate = z.string();

export const CliSessionSchema = z.object({
  id: z.string(),
  provider: CliProviderIdSchema,
  sourceClient: z.string().optional(),
  title: z.string().optional(),
  category: CliSessionCategorySchema,
  subCategory: z.string().optional(),
  parentCliSessionId: z.string().optional(),
  paseoAgentId: z.string().optional(),
  paseoRootAgentId: z.string().optional(),
  cwd: z.string().optional(),
  model: z.string().optional(),
  stepCount: z.number().int().nonnegative().optional(),
  tokensUsed: z.number().nonnegative().optional(),
  archived: z.boolean().optional(),
  bytes: z.number().nonnegative().default(0),
  rolloutMissing: z.boolean().optional(),
  createdAt: IsoDate.optional(),
  updatedAt: IsoDate.optional(),
  archivedAt: IsoDate.optional(),
  providerState: ProviderSessionStateSchema.optional(),
  storageState: SessionStorageStateSchema.optional(),
  integrity: SessionIntegritySchema.optional(),
  capabilities: SessionCapabilitiesSchema.optional(),
  project: SessionProjectSchema.optional(),
  installed: z.boolean().default(true),
  protected: z.boolean().default(false),
  protectionReasons: z.array(ProtectionReasonSchema).default([]),
  metadata: z.record(z.string(), z.unknown()).optional(),
});
export type CliSession = z.infer<typeof CliSessionSchema>;

export const PaseoAgentSchema = z.object({
  id: z.string(),
  provider: z.string().optional(),
  cwd: z.string().optional(),
  workspaceId: z.string().optional(),
  workspaceName: z.string().optional(),
  branch: z.string().optional(),
  projectName: z.string().optional(),
  projectId: z.string().optional(),
  title: z.string().optional(),
  createdAt: IsoDate.optional(),
  updatedAt: IsoDate.optional(),
  lastActivityAt: IsoDate.optional(),
  archivedAt: IsoDate.optional(),
  lastStatus: z.string().optional(),
  parentAgentId: z.string().optional(),
  cliSessionId: z.string().optional(),
  cliSessionMissing: z.boolean().optional(),
  waitingOnCount: z.number().int().nonnegative().default(0),
  nativeSubagentCount: z.number().int().nonnegative().default(0),
  children: z.array(z.string()).default([]),
  protected: z.boolean().default(false),
  protectionReasons: z.array(ProtectionReasonSchema).default([]),
  bytes: z.number().nonnegative().default(0),
});
export type PaseoAgent = z.infer<typeof PaseoAgentSchema>;

export const PaseoRootTreeSchema = z.object({
  rootAgentId: z.string(),
  title: z.string().optional(),
  updatedAt: IsoDate.optional(),
  agentIds: z.array(z.string()),
  archivedChildCount: z.number().int().nonnegative(),
  activeChildCount: z.number().int().nonnegative(),
  cliBytes: z.number().nonnegative(),
});
export type PaseoRootTree = z.infer<typeof PaseoRootTreeSchema>;

export const RunningProcessSchema = z.object({
  pid: z.number().int().nonnegative(),
  provider: CliProviderIdSchema,
  agentId: z.string().optional(),
  rssBytes: z.number().nonnegative(),
  elapsed: z.string(),
  command: z.string(),
});
export type RunningProcess = z.infer<typeof RunningProcessSchema>;

export const ProviderSummarySchema = z.object({
  provider: CliProviderIdSchema,
  label: z.string(),
  installed: z.boolean(),
  totalCount: z.number().int().nonnegative(),
  activeCount: z.number().int().nonnegative(),
  cleanableCount: z.number().int().nonnegative(),
  junkCount: z.number().int().nonnegative(),
  totalBytes: z.number().nonnegative(),
  reclaimableBytes: z.number().nonnegative(),
  projectCount: z.number().int().nonnegative().optional(),
  worktreeCount: z.number().int().nonnegative().optional(),
});
export type ProviderSummary = z.infer<typeof ProviderSummarySchema>;

export const SessionInventorySnapshotSchema = z.object({
  generatedAt: IsoDate,
  paseoAgents: z.array(PaseoAgentSchema),
  paseoRootTrees: z.array(PaseoRootTreeSchema),
  cliSessions: z.array(CliSessionSchema),
  projects: z.array(SessionProjectSchema).default([]),
  runningProcesses: z.array(RunningProcessSchema).default([]),
  providers: z.array(ProviderSummarySchema).default([]),
  summary: z.object({
    activePaseoCount: z.number().int(),
    archivedPaseoCount: z.number().int(),
    cleanableArchivedCount: z.number().int().nonnegative().optional(),
    paseoRootTreeCount: z.number().int(),
    cleanableArchivedBytes: z.number().nonnegative(),
    cliJunkCount: z.number().int(),
    cliJunkBytes: z.number().nonnegative(),
    standaloneCliCount: z.number().int(),
    standaloneCliBytes: z.number().nonnegative(),
    totalReclaimableCount: z.number().int(),
    totalReclaimableBytes: z.number().nonnegative(),
    paseoDbBytes: z.number().nonnegative(),
    totalCliDiskBytes: z.number().nonnegative(),
    paseoOrphanCount: z.number().int().default(0),
    paseoOrphanBytes: z.number().nonnegative().default(0),
    paseoMissingCliCount: z.number().int().nonnegative().default(0),
    orphanFilesCount: z.number().int().default(0),
    orphanFilesBytes: z.number().nonnegative().default(0),
  }),
  warnings: z.array(z.string()).default([]),
  installed: z
    .record(CliProviderIdSchema, z.boolean())
    .default({
      antigravity: false,
      codex: false,
      opencode: false,
      claude: false,
    }),
});
export type SessionInventorySnapshot = z.infer<
  typeof SessionInventorySnapshotSchema
>;

export const CliTargetRefSchema = z.object({
  provider: CliProviderIdSchema,
  sessionId: z.string(),
});
export type CliTargetRef = z.infer<typeof CliTargetRefSchema>;

export const CleanupRequestSchema = z.object({
  preset: CleanupPresetSchema,
  cascadeDeleteCli: z.boolean().default(true),
  includeNativeSubagents: z.boolean().default(true),
  paseoAgentIds: z.array(z.string()).optional(),
  rootAgentId: z.string().optional(),
  cliTargets: z.array(CliTargetRefSchema).optional(),
});
export type CleanupRequest = z.infer<typeof CleanupRequestSchema>;

export const CleanupTargetItemSchema = z.object({
  id: z.string(),
  kind: z.string(),
  provider: CliProviderIdSchema.optional(),
  bytes: z.number().nonnegative(),
  title: z.string().optional(),
  category: CliSessionCategorySchema.optional(),
  protected: z.boolean(),
  protectionReasons: z.array(ProtectionReasonSchema).default([]),
});
export type CleanupTargetItem = z.infer<typeof CleanupTargetItemSchema>;

export const ProtectedSkipItemSchema = z.object({
  id: z.string(),
  kind: z.string(),
  provider: CliProviderIdSchema.optional(),
  reason: z.string(),
  protectionReasons: z.array(ProtectionReasonSchema).default([]),
});
export type ProtectedSkipItem = z.infer<typeof ProtectedSkipItemSchema>;

export const CleanupOutcomeItemSchema = z.object({
  id: z.string(),
  kind: z.string(),
  provider: CliProviderIdSchema.optional(),
  bytes: z.number().nonnegative().default(0),
  message: z.string().optional(),
});
export type CleanupOutcomeItem = z.infer<typeof CleanupOutcomeItemSchema>;

export const CleanupFailureItemSchema = z.object({
  id: z.string(),
  kind: z.string(),
  provider: CliProviderIdSchema.optional(),
  error: z.string(),
});
export type CleanupFailureItem = z.infer<typeof CleanupFailureItemSchema>;

export const CleanupPreviewSchema = z.object({
  preset: CleanupPresetSchema,
  cascadeDeleteCli: z.boolean(),
  summaryText: z.string(),
  paseoTargets: z.array(CleanupTargetItemSchema),
  cliTargets: z.array(CleanupTargetItemSchema),
  protectedSkipped: z.array(ProtectedSkipItemSchema),
  totalTargetCount: z.number().int().nonnegative(),
  estimatedReclaimBytes: z.number().nonnegative(),
  warnings: z.array(z.string()),
});

export const CleanupResultSchema = z.object({
  executedAt: IsoDate,
  paseoDeletedCount: z.number().int().nonnegative(),
  cliDeletedCount: z.number().int().nonnegative(),
  succeeded: z.array(CleanupOutcomeItemSchema),
  failed: z.array(CleanupFailureItemSchema),
  skipped: z.array(ProtectedSkipItemSchema),
  reclaimedBytes: z.number().nonnegative(),
  warnings: z.array(z.string()),
});

export const SessionManagerSettingsSchema = z.object({
  cascadeDeleteCli: z.boolean().default(true),
  showSidebarBadge: z.boolean().default(true),
  includeJunkInOneClick: z.boolean().default(true),
});

export const sessionManagerSettings = defineSettings({
  id: "session-manager",
  scope: "host",
  version: 1,
  schema: SessionManagerSettingsSchema,
});

export const scanSessionsRpc = defineRpc({
  name: "session-manager.scan",
  input: z.object({
    forceRefresh: z.boolean().optional(),
  }).strict(),
  output: SessionInventorySnapshotSchema,
});

export const previewCleanupRpc = defineRpc({
  name: "session-manager.preview-cleanup",
  input: CleanupRequestSchema,
  output: CleanupPreviewSchema,
});

export const executeCleanupRpc = defineRpc({
  name: "session-manager.execute-cleanup",
  input: CleanupRequestSchema.extend({
    confirm: z.literal(true),
  }),
  output: CleanupResultSchema,
});

export const paseoSessionActionRpc = defineRpc({
  name: "session-manager.paseo-action",
  input: z.object({
    agentId: z.string(),
    action: z.enum(["stop", "archive", "delete"]),
    cascadeDeleteCli: z.boolean().default(true),
  }),
  output: z.object({
    ok: z.boolean(),
    message: z.string(),
    deletedCliCount: z.number().int().nonnegative().default(0),
    reclaimedBytes: z.number().nonnegative().default(0),
    error: z.string().optional(),
  }),
});

export const cliSessionActionRpc = defineRpc({
  name: "session-manager.cli-action",
  input: z.object({
    provider: CliProviderIdSchema,
    sessionId: z.string(),
    action: z.enum(["delete", "archive", "unarchive", "compact"]),
  }),
  output: z.object({
    ok: z.boolean(),
    message: z.string(),
    reclaimedBytes: z.number().nonnegative().default(0),
    error: z.string().optional(),
  }),
});

export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) {
    return "0 B";
  }

  const units = ["B", "KB", "MB", "GB", "TB"];
  const index = Math.min(
    Math.floor(Math.log(bytes) / Math.log(1024)),
    units.length - 1,
  );
  return `${(bytes / 1024 ** index).toFixed(index === 0 ? 0 : 1)} ${units[index]}`;
}

export function formatRelativeTimeZh(
  value: string | number | Date,
  now = Date.now(),
): string {
  const time =
    value instanceof Date
      ? value.getTime()
      : typeof value === "number"
        ? value
        : Date.parse(value);
  if (!Number.isFinite(time)) {
    return "时间未知";
  }

  const seconds = Math.max(0, Math.floor((now - time) / 1000));
  if (seconds < 60) {
    return "刚刚";
  }
  if (seconds < 3600) {
    return `${Math.floor(seconds / 60)} 分钟前`;
  }
  if (seconds < 86400) {
    return `${Math.floor(seconds / 3600)} 小时前`;
  }
  return `${Math.floor(seconds / 86400)} 天前`;
}

export function cliProviderLabel(id: CliProviderId): string {
  return {
    antigravity: "Antigravity",
    codex: "Codex",
    opencode: "OpenCode",
    claude: "Claude Code",
  }[id];
}

export function cliCategoryLabelZh(category: CliSessionCategory): string {
  return {
    paseo_active: "Paseo 活跃会话",
    paseo_archived: "Paseo 已归档会话",
    native_subagent: "原生子会话",
    title_helper: "标题助手",
    empty_shell: "空壳会话",
    standalone_cli: "独立 CLI 会话",
    auto_review: "自动审查会话",
    ghost_record: "缺失文件记录",
    paseo_orphan: "Paseo 已删残留",
    orphan_files: "无索引磁盘残留",
  }[category];
}

export function protectionReasonLabelZh(reason: ProtectionReason): string {
  return {
    active_paseo_agent: "Paseo 正在使用",
    running_cli_session: "CLI 仍在运行",
    current_caller_session: "当前调用会话",
    linked_to_active_paseo: "关联活跃 Paseo",
    has_active_child_agent: "有活跃子 Agent",
    active_process_detected: "检测到运行进程",
  }[reason];
}

export function isCleanableJunkCliCategory(category: CliSessionCategory): boolean {
  return (
    category === "empty_shell" ||
    category === "title_helper" ||
    category === "orphan_files"
  );
}

export function isJunkCliCategory(category: CliSessionCategory): boolean {
  return isCleanableJunkCliCategory(category);
}
