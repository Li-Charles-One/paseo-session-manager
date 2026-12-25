import { Pressable, Text, View } from "react-native";
import type { PluginHostProps } from "@getpaseo/plugin/client";
import { Icon, ProviderIcon } from "@getpaseo/plugin/client/ui";
import type {
  CleanupPreset,
  SessionInventorySnapshot,
} from "../shared/session-contracts";
import { cliProviderLabel, formatBytes } from "../shared/session-contracts";
import { ActionButton, EmptyBanner, SectionCard, styles } from "./design";
import type { DesignTheme } from "./design";
import { oneClickCleanupPreset } from "./ui-logic";

interface OverviewTabProps extends Pick<PluginHostProps, "theme" | "layout"> {
  inventory: SessionInventorySnapshot;
  includeJunkInOneClick: boolean;
  onCleanup(preset: CleanupPreset): void;
  onOpenCli(provider: string): void;
}

export function OverviewTab({
  theme,
  layout,
  inventory,
  includeJunkInOneClick,
  onCleanup,
  onOpenCli,
}: OverviewTabProps) {
  const summary = inventory.summary;
  const cards = [
    ...(includeJunkInOneClick
      ? [{
      preset: "archived_paseo" as const,
      title: "清理全部已归档会话",
      text: "清理已归档的 Paseo 历史和对应底层文件，正在使用的会话会保留。",
      count: summary.archivedPaseoCount,
      bytes: summary.cleanableArchivedBytes,
      icon: "Archive",
      tone: "warning" as const,
      }]
      : []),
    {
      preset: "cli_junk" as const,
      title: "清理底层无用残留",
      text: "清理空会话壳、自动命名助手和无文件残余，不影响正常历史对话。",
      count: summary.cliJunkCount,
      bytes: summary.cliJunkBytes,
      icon: "Sparkles",
      tone: "accent" as const,
    },
    {
      preset: oneClickCleanupPreset(includeJunkInOneClick),
      title: includeJunkInOneClick ? "一键全量大扫除" : "一键清理全部归档",
      text: includeJunkInOneClick
        ? "一起清理已归档会话和无用残留，自动避开活跃会话与独立命令行。"
        : "只清理已归档的 Paseo 历史和对应底层文件，底层无用残留会保留。",
      count: includeJunkInOneClick
        ? summary.totalReclaimableCount
        : summary.archivedPaseoCount,
      bytes: includeJunkInOneClick
        ? summary.totalReclaimableBytes
        : summary.cleanableArchivedBytes,
      icon: "Trash2",
      tone: "danger" as const,
    },
  ];
  return (
    <View style={{ gap: 12 }}>
      <View
        style={[
          styles.metricGrid,
          layout.compact ? { flexDirection: "column" } : null,
        ]}
      >
        {cards.map((card) => (
          <SectionCard
            key={card.preset}
            theme={theme}
            title={card.title}
            subtitle={card.text}
            trailing={
              <Icon
                name={card.icon}
                size={20}
                color={
                  theme.colors[
                    card.tone === "danger"
                      ? "statusDanger"
                      : card.tone === "warning"
                        ? "statusWarning"
                        : "accent"
                  ]
                }
              />
            }
          >
            <View style={styles.rowBetween}>
              <Text
                style={{
                  color: theme.colors.foreground,
                  fontSize: theme.fontSize?.lg ?? 16,
                  fontWeight: "700",
                }}
              >
                {card.count} 条 · {formatBytes(card.bytes)}
              </Text>
              <ActionButton
                theme={theme}
                label="开始清理"
                tone={card.tone === "danger" ? "danger" : "accent"}
                onPress={() => onCleanup(card.preset)}
              />
            </View>
          </SectionCard>
        ))}
      </View>
      <SectionCard
        theme={theme}
        title="各 CLI 磁盘占用总览"
        subtitle="点击某一项查看对应的底层会话。"
      >
        {inventory.providers.length === 0 ? (
          <EmptyBanner theme={theme}>还没有扫描到 CLI 会话</EmptyBanner>
        ) : (
          inventory.providers.map((provider) => {
            const share =
              summaryTotalBytes(inventory.providers) === 0
                ? 0
                : Math.round(
                    (provider.totalBytes /
                      summaryTotalBytes(inventory.providers)) *
                      100,
                  );
            return (
              <Pressable
                key={provider.provider}
                accessibilityRole="button"
                onPress={() => onOpenCli(provider.provider)}
                style={{ paddingVertical: 8, gap: 6 }}
              >
                <View style={styles.rowBetween}>
                  <View style={styles.row}>
                    <ProviderIcon
                      provider={provider.provider}
                      size={20}
                      color={theme.colors.foreground}
                    />
                    <View>
                      <Text
                        style={{
                          color: theme.colors.foreground,
                          fontSize: theme.fontSize?.base ?? 14,
                          fontWeight: "600",
                        }}
                      >
                        {cliProviderLabel(provider.provider)}
                      </Text>
                      <Text
                        style={{
                          color: theme.colors.foregroundMuted,
                          fontSize: theme.fontSize?.sm ?? 12,
                        }}
                      >
                        {provider.installed
                          ? `${provider.activeCount} 个运行中 · ${provider.cleanableCount} 个可清理`
                          : "未安装"}
                      </Text>
                    </View>
                  </View>
                  <Text style={{ color: theme.colors.foreground, fontSize: theme.fontSize?.base ?? 14 }}>
                    {formatBytes(provider.totalBytes)}
                  </Text>
                </View>
                <View
                  style={{
                    height: 6,
                    borderRadius: 3,
                    overflow: "hidden",
                    backgroundColor: theme.colors.surface2,
                  }}
                >
                  <View
                    style={{
                      width: `${share}%`,
                      height: 6,
                      backgroundColor: theme.colors.accent,
                    }}
                  />
                </View>
              </Pressable>
            );
          })
        )}
      </SectionCard>
      {inventory.runningProcesses.length > 0 ? (
        <SectionCard
          theme={theme}
          title={`当前运行中的 CLI 进程（${inventory.runningProcesses.length} 个）`}
          subtitle="这里只显示状态，不提供删除操作。"
        >
          <View style={{ gap: 8 }}>
            {inventory.runningProcesses.map((process) => (
              <View key={process.pid} style={styles.rowBetween}>
                <Text style={{ color: theme.colors.foreground, fontSize: theme.fontSize?.base ?? 14 }}>
                  {process.command}
                </Text>
                <Text style={{ color: theme.colors.foregroundMuted, fontSize: theme.fontSize?.base ?? 14 }}>
                  {formatBytes(process.rssBytes)} · {process.elapsed}
                </Text>
              </View>
            ))}
          </View>
        </SectionCard>
      ) : null}
    </View>
  );
}

function summaryTotalBytes(
  providers: SessionInventorySnapshot["providers"],
): number {
  return providers.reduce((total, provider) => total + provider.totalBytes, 0);
}
