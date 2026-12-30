import { Pressable, Text, View } from "react-native";
import type { PluginHostProps } from "@getpaseo/plugin/client";
import { Icon, ProviderIcon } from "@getpaseo/plugin/client/ui";
import type {
  CleanupRequest,
  CliProviderId,
  SessionInventorySnapshot,
} from "../shared/session-contracts";
import { cliProviderLabel, formatBytes } from "../shared/session-contracts";
import {
  ActionButton,
  HairlineDivider,
  ProgressBar,
  SectionEyebrow,
  StorageBreakdownBar,
  SurfacePanel,
  ToneBadge,
  TABULAR_NUMS,
  styles,
} from "./design";
import type { DesignTheme } from "./design";
import { oneClickCleanupPreset } from "./ui-logic";
import type { CliKindFilter } from "./cli-tab";

interface OverviewTabProps extends Pick<PluginHostProps, "theme" | "layout"> {
  inventory: SessionInventorySnapshot;
  includeJunkInOneClick: boolean;
  onCleanupRequest(request: CleanupRequest): void;
  onOpenCli(provider?: CliProviderId, kind?: CliKindFilter): void;
}

export function OverviewTab({
  theme,
  layout,
  inventory,
  includeJunkInOneClick,
  onCleanupRequest,
  onOpenCli,
}: OverviewTabProps) {
  const summary = inventory.summary;
  const cleanableArchivedCount = summary.cleanableArchivedCount ?? inventory.paseoAgents.filter((agent) => Boolean(agent.archivedAt) && !agent.protected).length;
  const heroCount = includeJunkInOneClick ? summary.totalReclaimableCount : cleanableArchivedCount;
  const heroBytes = includeJunkInOneClick ? summary.totalReclaimableBytes : summary.cleanableArchivedBytes;
  const orphanTargets = inventory.cliSessions
    .filter((session) => session.category === "paseo_orphan" && !session.protected)
    .map((session) => ({ provider: session.provider, sessionId: session.id }));
  const missingCliAgentIds = inventory.paseoAgents
    .filter((agent) => agent.cliSessionMissing && !agent.protected)
    .map((agent) => agent.id);
  const providerBytes = inventory.providers.reduce((sum, provider) => sum + provider.totalBytes, 0);

  return (
    <View style={{ gap: layout.compact ? 16 : 20 }}>
      <SurfacePanel theme={theme} padding={layout.compact ? 16 : 20}>
        <View style={[layout.compact ? { gap: 16 } : styles.rowBetween, layout.compact ? null : { alignItems: "flex-start" }]}>
          <View style={styles.flex}>
            <Text style={{ color: theme.colors.foregroundMuted, fontSize: theme.fontSize?.sm ?? 12, fontWeight: "600", letterSpacing: 0.2 }}>
              {includeJunkInOneClick ? "可释放空间" : "可释放归档空间"}
            </Text>
            <Text style={[TABULAR_NUMS, { color: theme.colors.foreground, fontSize: theme.fontSize?.["3xl"] ?? 32, fontWeight: "700", letterSpacing: -0.8, marginTop: 4 }]}>
              {formatBytes(heroBytes)}
            </Text>
            <Text style={{ color: theme.colors.foregroundMuted, fontSize: theme.fontSize?.sm ?? 12, marginTop: 6 }}>
              已归档 {summary.archivedPaseoCount} 条 · 可清理归档 {cleanableArchivedCount} 条 · 无用残留 {summary.cliJunkCount} 条 · 未归档已锁定 {summary.activePaseoCount} 条
            </Text>
          </View>
          {heroCount > 0 ? (
            <ActionButton
              theme={theme}
              label={`一键清理（${heroCount} 条）`}
              icon="Trash2"
              variant="primary"
              onPress={() => onCleanupRequest({ preset: oneClickCleanupPreset(includeJunkInOneClick), includeNativeSubagents: true, cascadeDeleteCli: true })}
            />
          ) : (
            <ToneBadge
              theme={theme}
              tone={includeJunkInOneClick || summary.cliJunkCount === 0 ? "success" : "neutral"}
              icon="CheckCircle2"
            >
              {includeJunkInOneClick || summary.cliJunkCount === 0 ? "空间整洁" : "归档已清空"}
            </ToneBadge>
          )}
        </View>
        <View style={{ marginTop: 20 }}>
          <StorageBreakdownBar
            theme={theme}
            segments={[
              { label: "已归档历史", bytes: summary.cleanableArchivedBytes, tone: "warning" },
              { label: "无用残留", bytes: summary.cliJunkBytes, tone: "accent" },
              { label: "独立会话", bytes: summary.standaloneCliBytes, tone: "success" },
            ]}
          />
        </View>
      </SurfacePanel>

      <View>
        <SectionEyebrow theme={theme} title="按类型清理" />
        <SurfacePanel theme={theme}>
          <CleanupRow
            theme={theme}
            title="已归档历史"
            subtitle="Paseo 已归档及对应底层文件"
            count={cleanableArchivedCount}
            bytes={summary.cleanableArchivedBytes}
            actionLabel={cleanableArchivedCount > 0 ? "清理" : "已清空"}
            disabled={cleanableArchivedCount === 0}
            onPress={() => onCleanupRequest({ preset: "archived_paseo", includeNativeSubagents: true, cascadeDeleteCli: true })}
            compact={layout.compact}
          />
          <HairlineDivider theme={theme} />
          <CleanupRow
            theme={theme}
            title="底层无用残留"
            subtitle="空会话壳、命名助手与无索引磁盘目录"
            count={summary.cliJunkCount}
            bytes={summary.cliJunkBytes}
            actionLabel={summary.cliJunkCount > 0 ? "清理" : "已清空"}
            disabled={summary.cliJunkCount === 0}
            onPress={() => onCleanupRequest({ preset: "cli_junk", includeNativeSubagents: true, cascadeDeleteCli: true })}
            compact={layout.compact}
          />
          {summary.paseoOrphanCount > 0 ? (
            <>
              <HairlineDivider theme={theme} />
              <CleanupRow
                theme={theme}
                title="Paseo 已删残留"
                subtitle="Paseo 已删除但底层 CLI 仍在（需单独确认）"
                count={summary.paseoOrphanCount}
                bytes={summary.paseoOrphanBytes}
                actionLabel="清理"
                disabled={orphanTargets.length === 0}
                onPress={() => onCleanupRequest({ preset: "custom", includeNativeSubagents: false, cascadeDeleteCli: true, cliTargets: orphanTargets })}
                compact={layout.compact}
              />
            </>
          ) : null}
          {missingCliAgentIds.length > 0 ? (
            <>
              <HairlineDivider theme={theme} />
              <CleanupRow
                theme={theme}
                title="Paseo 悬空记录"
                subtitle="底层 CLI 已不存在，只清理 Paseo 数据库记录"
                count={missingCliAgentIds.length}
                bytes={0}
                actionLabel="清理"
                disabled={false}
                onPress={() => onCleanupRequest({ preset: "custom", includeNativeSubagents: false, cascadeDeleteCli: false, paseoAgentIds: missingCliAgentIds })}
                compact={layout.compact}
              />
            </>
          ) : null}
          {summary.standaloneCliCount > 0 ? (
            <>
              <HairlineDivider theme={theme} />
              <View style={{ alignItems: layout.compact ? "stretch" : "center", flexDirection: layout.compact ? "column" : "row", gap: 12, padding: 16 }}>
                <View style={styles.flex}>
                  <Text style={{ color: theme.colors.foreground, fontSize: theme.fontSize?.base ?? 14, fontWeight: "600" }}>其他客户端会话</Text>
                  <Text style={{ color: theme.colors.foregroundMuted, fontSize: theme.fontSize?.sm ?? 12, marginTop: 3 }}>桌面端 / IDE / 独立 CLI · 自动避开</Text>
                </View>
                <View style={layout.compact ? styles.rowBetween : styles.row}>
                  <Text style={[TABULAR_NUMS, { color: theme.colors.foregroundMuted, fontSize: theme.fontSize?.sm ?? 12 }]}>{summary.standaloneCliCount} 条 · {formatBytes(summary.standaloneCliBytes)}</Text>
                  <ActionButton theme={theme} label="查看" trailingIcon="ChevronRight" variant="ghost" size="sm" onPress={() => onOpenCli(undefined, "standalone")} />
                </View>
              </View>
            </>
          ) : null}
        </SurfacePanel>
      </View>

      <View>
        <SectionEyebrow theme={theme} title="各 CLI 空间占用" />
        <SurfacePanel theme={theme}>
          {inventory.providers.length === 0 ? (
            <Text style={{ color: theme.colors.foregroundMuted, fontSize: theme.fontSize?.sm ?? 12, padding: 16 }}>还没有扫描到 CLI 会话</Text>
          ) : inventory.providers.map((provider, index) => {
            const share = providerBytes === 0 ? 0 : (provider.totalBytes / providerBytes) * 100;
            return (
              <View key={provider.provider}>
                {index > 0 ? <HairlineDivider theme={theme} /> : null}
                <Pressable accessibilityRole="button" onPress={() => onOpenCli(provider.provider)} style={{ gap: 8, padding: 16 }}>
                  <View style={styles.rowBetween}>
                    <View style={[styles.row, styles.flex]}>
                      <ProviderIcon provider={provider.provider} size={20} color={theme.colors.foreground} />
                      <View style={styles.flex}>
                        <Text style={{ color: theme.colors.foreground, fontSize: theme.fontSize?.base ?? 14, fontWeight: "600" }}>{cliProviderLabel(provider.provider)}</Text>
                        <Text style={{ color: theme.colors.foregroundMuted, fontSize: theme.fontSize?.sm ?? 12, marginTop: 2 }}>{provider.installed ? `${provider.activeCount} 运行中 · ${provider.cleanableCount} 可清理` : "未安装"}</Text>
                      </View>
                    </View>
                    <View style={styles.row}>
                      <Text style={[TABULAR_NUMS, { color: theme.colors.foreground, fontSize: theme.fontSize?.sm ?? 12 }]}>{formatBytes(provider.totalBytes)}</Text>
                      <Icon name="ChevronRight" size={14} color={theme.colors.foregroundMuted} />
                    </View>
                  </View>
                  <ProgressBar theme={theme} share={share} />
                </Pressable>
              </View>
            );
          })}
        </SurfacePanel>
      </View>

      {inventory.runningProcesses.length > 0 ? (
        <View>
          <SectionEyebrow theme={theme} title="运行中进程 · 已自动锁定" />
          <SurfacePanel theme={theme}>
            {inventory.runningProcesses.map((process, index) => (
              <View key={process.pid}>
                {index > 0 ? <HairlineDivider theme={theme} /> : null}
                {layout.compact ? (
                  <View style={{ gap: 4, padding: 12 }}>
                    <View style={styles.rowBetween}>
                      <ToneBadge theme={theme} tone="success">{cliProviderLabel(process.provider)}</ToneBadge>
                      <Text style={[TABULAR_NUMS, { color: theme.colors.foregroundMuted, flexShrink: 0, fontSize: theme.fontSize?.sm ?? 12 }]}>{formatBytes(process.rssBytes)} · {process.elapsed}</Text>
                    </View>
                    <Text numberOfLines={1} style={{ color: theme.colors.foreground, fontSize: theme.fontSize?.sm ?? 12 }}>{process.command}</Text>
                  </View>
                ) : (
                  <View style={[styles.rowBetween, { padding: 12 }]}>
                    <View style={[styles.row, styles.flex]}>
                      <ToneBadge theme={theme} tone="success">{cliProviderLabel(process.provider)}</ToneBadge>
                      <Text numberOfLines={1} style={[styles.flex, { color: theme.colors.foreground, fontSize: theme.fontSize?.sm ?? 12 }]}>{process.command}</Text>
                    </View>
                    <Text style={[TABULAR_NUMS, { color: theme.colors.foregroundMuted, flexShrink: 0, fontSize: theme.fontSize?.sm ?? 12 }]}>{formatBytes(process.rssBytes)} · {process.elapsed}</Text>
                  </View>
                )}
              </View>
            ))}
          </SurfacePanel>
        </View>
      ) : null}
    </View>
  );
}

function CleanupRow({
  theme,
  title,
  subtitle,
  count,
  bytes,
  actionLabel,
  disabled,
  onPress,
  compact,
}: {
  theme: DesignTheme;
  title: string;
  subtitle: string;
  count: number;
  bytes: number;
  actionLabel: string;
  disabled: boolean;
  onPress(): void;
  compact?: boolean;
}) {
  return (
    <View style={{ alignItems: compact ? "stretch" : "center", flexDirection: compact ? "column" : "row", gap: 12, padding: 16 }}>
      <View style={styles.flex}>
        <Text style={{ color: theme.colors.foreground, fontSize: theme.fontSize?.base ?? 14, fontWeight: "600" }}>{title}</Text>
        <Text style={{ color: theme.colors.foregroundMuted, fontSize: theme.fontSize?.sm ?? 12, marginTop: 3 }}>{subtitle}</Text>
      </View>
      <View style={compact ? styles.rowBetween : styles.row}>
        <Text style={[TABULAR_NUMS, { color: theme.colors.foregroundMuted, fontSize: theme.fontSize?.sm ?? 12 }]}>{count} 条 · {formatBytes(bytes)}</Text>
        <ActionButton theme={theme} label={actionLabel} variant="tinted" tone="accent" size="sm" disabled={disabled} onPress={onPress} />
      </View>
    </View>
  );
}
