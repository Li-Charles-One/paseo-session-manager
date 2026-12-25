import { useState } from "react";
import { Pressable, Text, View } from "react-native";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import {
  useRpc,
  useSettings,
  type PluginScreenProps,
} from "@getpaseo/plugin/client";
import { Icon, Loading, ScrollView } from "@getpaseo/plugin/client/ui";
import {
  scanSessionsRpc,
  sessionManagerSettings,
  formatBytes,
  type CleanupRequest,
  type CliProviderId,
} from "../shared/session-contracts";
import { ActionButton, MetricCard, SectionCard, styles } from "./design";
import { CleanupModal, presetRequest } from "./cleanup-modal";
import { OverviewTab } from "./overview-tab";
import { PaseoTab } from "./paseo-tab";
import { CliTab } from "./cli-tab";

export function SessionManagerScreen({
  theme,
  layout,
  host,
  navigation,
}: PluginScreenProps) {
  const scan = useRpc(scanSessionsRpc);
  const queryClient = useQueryClient();
  const settings = useSettings(sessionManagerSettings);
  const [tab, setTab] = useState<"overview" | "paseo" | "cli">("overview");
  const [cliProvider, setCliProvider] = useState<CliProviderId | undefined>();
  const [cleanupRequest, setCleanupRequest] = useState<CleanupRequest | null>(
    null,
  );
  const [selectionResetToken, setSelectionResetToken] = useState(0);
  const inventoryQuery = useQuery({
    queryKey: ["session-manager", "inventory", host.id],
    queryFn: () => scan({ forceRefresh: false }),
    staleTime: 60_000,
    refetchInterval: false,
  });
  const refresh = () => {
    void queryClient.fetchQuery({
      queryKey: ["session-manager", "inventory", host.id],
      queryFn: () => scan({ forceRefresh: true }),
      staleTime: 0,
    });
  };
  const inventory = inventoryQuery.data;
  if (inventoryQuery.isLoading)
    return (
      <View style={[styles.page, { backgroundColor: theme.colors.surface0 }]}>
        <Loading />
      </View>
    );
  if (inventoryQuery.isError || !inventory)
    return (
      <View style={[styles.page, { backgroundColor: theme.colors.surface0 }]}>
        <SectionCard theme={theme} title="暂时读不到会话">
          <Text style={{ color: theme.colors.foregroundMuted, fontSize: theme.fontSize?.base ?? 14 }}>
            扫描没有完成，可以稍后重试。原有数据不会被改动。
          </Text>
          <ActionButton theme={theme} label="重新扫描" onPress={refresh} />
        </SectionCard>
      </View>
    );
  const values =
    settings.status === "ready"
      ? settings.values
      : {
          cascadeDeleteCli: true,
          showSidebarBadge: true,
          includeJunkInOneClick: true,
        };
  return (
    <View
      style={[
        styles.page,
        layout.compact ? styles.compactPage : null,
        { backgroundColor: theme.colors.surface0 },
      ]}
    >
      <View style={styles.rowBetween}>
        <View style={styles.flex}>
          <Text
            style={{
              color: theme.colors.foreground,
              fontSize: theme.fontSize?.["2xl"] ?? 24,
              fontWeight: "800",
            }}
          >
            会话清理与管理
          </Text>
          <Text
            style={{
              color: theme.colors.foregroundMuted,
              fontSize: theme.fontSize?.sm ?? 12,
              marginTop: 4,
            }}
          >
            最近扫描 {new Date(inventory.generatedAt).toLocaleString("zh-CN")}
          </Text>
        </View>
        <ActionButton
          theme={theme}
          label="刷新"
          icon="RefreshCw"
          onPress={refresh}
        />
      </View>
      <ScrollView
        style={{ flex: 1 }}
        contentContainerStyle={{ paddingTop: 12, paddingBottom: 24 }}
      >
        <View
          style={[
            styles.metricGrid,
            layout.compact
              ? { flexDirection: "column" }
              : null,
          ]}
        >
          <MetricCard
            theme={theme}
            label="正在使用 · 已上锁"
            value={`${inventory.summary.activePaseoCount} 条`}
            detail="运行中的会话永远保留"
            tone="success"
            icon="Lock"
            compact={layout.compact}
          />
          <MetricCard
            theme={theme}
            label="已归档 · 可清理"
            value={`${inventory.summary.archivedPaseoCount} 条`}
            detail={formatBytes(inventory.summary.cleanableArchivedBytes)}
            tone="warning"
            icon="Archive"
            compact={layout.compact}
          />
          <MetricCard
            theme={theme}
            label="底层无用残留"
            value={`${inventory.summary.cliJunkCount} 条`}
            detail={formatBytes(inventory.summary.cliJunkBytes)}
            tone="accent"
            icon="Sparkles"
            compact={layout.compact}
          />
          <ActionButton
            theme={theme}
            label="一键清理全部归档"
            icon="Trash2"
            onPress={() =>
              setCleanupRequest(
                presetRequest("archived_paseo", values.cascadeDeleteCli),
              )
            }
          />
        </View>
        {inventory.warnings.length > 0 ? (
          <SectionCard
            theme={theme}
            title="扫描提示"
            subtitle="以下信息可能不完整，但不会影响安全保护。"
          >
            <View style={{ gap: 4 }}>
              {inventory.warnings.map((warning) => (
                <Text key={warning} style={{ color: theme.colors.statusWarning, fontSize: theme.fontSize?.base ?? 14 }}>
                  • {warning}
                </Text>
              ))}
            </View>
          </SectionCard>
        ) : null}
        <View
          style={[
            styles.row,
            { borderBottomWidth: 1, borderBottomColor: theme.colors.border },
          ]}
        >
          {[
            ["overview", "一键清理"],
            ["paseo", "Paseo 会话"],
            ["cli", "底层 CLI 会话"],
          ].map(([id, label]) => (
            <Pressable
              key={id}
              accessibilityRole="tab"
              onPress={() => setTab(id as typeof tab)}
              style={{
                paddingHorizontal: 12,
                paddingVertical: 10,
                borderBottomWidth: tab === id ? 2 : 0,
                borderBottomColor: theme.colors.accent,
              }}
            >
              <Text
                style={{
                  color:
                    tab === id
                      ? theme.colors.accent
                      : theme.colors.foregroundMuted,
                  fontWeight: tab === id ? "700" : "400",
                  fontSize: theme.fontSize?.base ?? 14,
                }}
              >
                {label}
              </Text>
            </Pressable>
          ))}
        </View>
        {tab === "overview" ? (
          <OverviewTab
            theme={theme}
            layout={layout}
            inventory={inventory}
            includeJunkInOneClick={values.includeJunkInOneClick}
            onCleanup={(preset) =>
              setCleanupRequest(presetRequest(preset, values.cascadeDeleteCli))
            }
            onOpenCli={(provider) => {
              setCliProvider(provider as CliProviderId);
              setTab("cli");
            }}
          />
        ) : tab === "paseo" ? (
          <PaseoTab
            theme={theme}
            layout={layout}
            navigation={navigation}
            inventory={inventory}
            hostId={host.id}
            defaultCascadeDeleteCli={values.cascadeDeleteCli}
            selectionResetToken={selectionResetToken}
            onCleanup={setCleanupRequest}
          />
        ) : (
          <CliTab
            theme={theme}
            layout={layout}
            inventory={inventory}
            hostId={host.id}
            selectionResetToken={selectionResetToken}
            onCleanup={setCleanupRequest}
            initialProvider={cliProvider}
          />
        )}
      </ScrollView>
      {cleanupRequest ? (
        <CleanupModal
          open={true}
          onOpenChange={(open) => {
            if (!open) setCleanupRequest(null);
          }}
          onCompleted={() => setSelectionResetToken((value) => value + 1)}
          theme={theme}
          hostId={host.id}
          request={cleanupRequest}
          inventory={inventory}
        />
      ) : null}
    </View>
  );
}
