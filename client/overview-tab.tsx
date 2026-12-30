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
import { useSessionTranslator } from "./messages";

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
  const { t } = useSessionTranslator();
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
              {includeJunkInOneClick ? t("releaseSpace") : t("releaseArchivedSpace")}
            </Text>
            <Text style={[TABULAR_NUMS, { color: theme.colors.foreground, fontSize: theme.fontSize?.["3xl"] ?? 32, fontWeight: "700", letterSpacing: -0.8, marginTop: 4 }]}>
              {formatBytes(heroBytes)}
            </Text>
            <Text style={{ color: theme.colors.foregroundMuted, fontSize: theme.fontSize?.sm ?? 12, marginTop: 6 }}>
              {t("summary", { archived: summary.archivedPaseoCount, cleanable: cleanableArchivedCount, junk: summary.cliJunkCount, active: summary.activePaseoCount })}
            </Text>
          </View>
          {heroCount > 0 ? (
            <ActionButton
              theme={theme}
              label={t("oneClick", { count: heroCount })}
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
              {includeJunkInOneClick || summary.cliJunkCount === 0 ? t("spaceClean") : t("archiveEmpty")}
            </ToneBadge>
          )}
        </View>
        <View style={{ marginTop: 20 }}>
          <StorageBreakdownBar
            theme={theme}
            segments={[
              { label: t("archivedHistory"), bytes: summary.cleanableArchivedBytes, tone: "warning" },
              { label: t("junkLeftovers"), bytes: summary.cliJunkBytes, tone: "accent" },
              { label: t("standaloneSessions"), bytes: summary.standaloneCliBytes, tone: "success" },
            ]}
          />
        </View>
      </SurfacePanel>

      <View>
        <SectionEyebrow theme={theme} title={t("byType")} />
        <SurfacePanel theme={theme}>
          <CleanupRow
            theme={theme}
            title={t("archivedHistory")}
            subtitle={t("archivedSubtitle")}
            count={cleanableArchivedCount}
            bytes={summary.cleanableArchivedBytes}
            actionLabel={cleanableArchivedCount > 0 ? t("cleanable") : t("archiveEmpty")}
            disabled={cleanableArchivedCount === 0}
            onPress={() => onCleanupRequest({ preset: "archived_paseo", includeNativeSubagents: true, cascadeDeleteCli: true })}
            compact={layout.compact}
          />
          <HairlineDivider theme={theme} />
          <CleanupRow
            theme={theme}
            title={t("junkLeftovers")}
            subtitle={t("junkSubtitle")}
            count={summary.cliJunkCount}
            bytes={summary.cliJunkBytes}
            actionLabel={summary.cliJunkCount > 0 ? t("cleanable") : t("archiveEmpty")}
            disabled={summary.cliJunkCount === 0}
            onPress={() => onCleanupRequest({ preset: "cli_junk", includeNativeSubagents: true, cascadeDeleteCli: true })}
            compact={layout.compact}
          />
          {summary.paseoOrphanCount > 0 ? (
            <>
              <HairlineDivider theme={theme} />
              <CleanupRow
                theme={theme}
                title={t("paseoOrphan")}
                subtitle={t("paseoOrphanSubtitle")}
                count={summary.paseoOrphanCount}
                bytes={summary.paseoOrphanBytes}
                actionLabel={t("cleanable")}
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
                title={t("missingRecord")}
                subtitle={t("missingRecordSubtitle")}
                count={missingCliAgentIds.length}
                bytes={0}
                actionLabel={t("cleanable")}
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
                  <Text style={{ color: theme.colors.foreground, fontSize: theme.fontSize?.base ?? 14, fontWeight: "600" }}>{t("otherClients")}</Text>
                  <Text style={{ color: theme.colors.foregroundMuted, fontSize: theme.fontSize?.sm ?? 12, marginTop: 3 }}>{t("otherClientsHint")}</Text>
                </View>
                <View style={layout.compact ? styles.rowBetween : styles.row}>
                  <Text style={[TABULAR_NUMS, { color: theme.colors.foregroundMuted, fontSize: theme.fontSize?.sm ?? 12 }]}>{t("countAndBytes", { count: summary.standaloneCliCount, bytes: formatBytes(summary.standaloneCliBytes) })}</Text>
                  <ActionButton theme={theme} label={t("view")} trailingIcon="ChevronRight" variant="ghost" size="sm" onPress={() => onOpenCli(undefined, "standalone")} />
                </View>
              </View>
            </>
          ) : null}
        </SurfacePanel>
      </View>

      <View>
        <SectionEyebrow theme={theme} title={t("cliStorage")} />
        <SurfacePanel theme={theme}>
          {inventory.providers.length === 0 ? (
            <Text style={{ color: theme.colors.foregroundMuted, fontSize: theme.fontSize?.sm ?? 12, padding: 16 }}>{t("noCliSessions")}</Text>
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
                        <Text style={{ color: theme.colors.foregroundMuted, fontSize: theme.fontSize?.sm ?? 12, marginTop: 2 }}>{provider.installed ? t("activeCleanable", { active: provider.activeCount, cleanable: provider.cleanableCount }) : t("notInstalled")}</Text>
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
          <SectionEyebrow theme={theme} title={t("runningLocked")} />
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
  const { t } = useSessionTranslator();
  return (
    <View style={{ alignItems: compact ? "stretch" : "center", flexDirection: compact ? "column" : "row", gap: 12, padding: 16 }}>
      <View style={styles.flex}>
        <Text style={{ color: theme.colors.foreground, fontSize: theme.fontSize?.base ?? 14, fontWeight: "600" }}>{title}</Text>
        <Text style={{ color: theme.colors.foregroundMuted, fontSize: theme.fontSize?.sm ?? 12, marginTop: 3 }}>{subtitle}</Text>
      </View>
      <View style={compact ? styles.rowBetween : styles.row}>
        <Text style={[TABULAR_NUMS, { color: theme.colors.foregroundMuted, fontSize: theme.fontSize?.sm ?? 12 }]}>{t("countAndBytes", { count, bytes: formatBytes(bytes) })}</Text>
        <ActionButton theme={theme} label={actionLabel} variant="tinted" tone="accent" size="sm" disabled={disabled} onPress={onPress} />
      </View>
    </View>
  );
}
