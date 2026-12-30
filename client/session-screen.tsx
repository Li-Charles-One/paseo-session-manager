import { useState } from "react";
import { Text, View } from "react-native";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import {
  useRpc,
  useSettings,
  type PluginScreenProps,
} from "@getpaseo/plugin/client";
import { ActionButton, SurfacePanel, SegmentedTabs, ToneBadge, styles, withAlpha } from "./design";
import { Icon, Loading, ScrollView, useToast } from "@getpaseo/plugin/client/ui";
import {
  scanSessionsRpc,
  sessionManagerSettings,
  type CleanupRequest,
  type CliProviderId,
} from "../shared/session-contracts";
import { CleanupModal } from "./cleanup-modal";
import { OverviewTab } from "./overview-tab";
import { PaseoTab } from "./paseo-tab";
import { CliTab, type CliKindFilter } from "./cli-tab";
import { useSessionTranslator } from "./messages";

export function SessionManagerScreen({ theme, layout, host, navigation }: PluginScreenProps) {
  const { t } = useSessionTranslator();
  const scan = useRpc(scanSessionsRpc);
  const queryClient = useQueryClient();
  const toast = useToast();
  const settings = useSettings(sessionManagerSettings);
  const [tab, setTab] = useState<"overview" | "paseo" | "cli">("cli");
  const [cliProvider, setCliProvider] = useState<CliProviderId | undefined>();
  const [cliKind, setCliKind] = useState<CliKindFilter>("all");
  const [cliNavToken, setCliNavToken] = useState(0);
  const [cleanupRequest, setCleanupRequest] = useState<CleanupRequest | null>(null);
  const [selectionResetToken, setSelectionResetToken] = useState(0);
  const formatRelativeTime = (value: string | number | Date, now = Date.now()): string => {
    const time = value instanceof Date ? value.getTime() : typeof value === "number" ? value : Date.parse(value);
    if (!Number.isFinite(time)) return t("timeUnknown");
    const seconds = Math.max(0, Math.floor((now - time) / 1000));
    if (seconds < 60) return t("justNow");
    if (seconds < 3600) return t("minutesAgo", { count: Math.floor(seconds / 60) });
    if (seconds < 86400) return t("hoursAgo", { count: Math.floor(seconds / 3600) });
    return t("daysAgo", { count: Math.floor(seconds / 86400) });
  };
  const inventoryQuery = useQuery({
    queryKey: ["session-manager", "inventory", host.id],
    queryFn: () => scan({ forceRefresh: false }),
    staleTime: 5_000,
    refetchInterval: 30_000,
  });
  const refresh = () => {
    if (inventoryQuery.isFetching) return;
    void queryClient.fetchQuery({
      queryKey: ["session-manager", "inventory", host.id],
      queryFn: () => scan({ forceRefresh: true }),
      staleTime: 0,
    }).catch((err) => toast.error(err instanceof Error ? err.message : t("operationFailed")));
  };
  const inventory = inventoryQuery.data;
  if (!inventory) {
    if (!inventoryQuery.isError) {
      return <View style={[styles.page, { backgroundColor: theme.colors.surface0 }]}><Loading /></View>;
    }
    return (
      <View style={[styles.page, { backgroundColor: theme.colors.surface0 }]}>
        <SurfacePanel theme={theme} padding={16}>
          <Text style={{ color: theme.colors.foregroundMuted, fontSize: theme.fontSize?.base ?? 14 }}>{t("scanFailed")}</Text>
          <ActionButton theme={theme} label={inventoryQuery.isFetching ? t("rescanning") : t("rescan")} variant="tinted" disabled={inventoryQuery.isFetching} onPress={refresh} />
        </SurfacePanel>
      </View>
    );
  }
  const activeCliCount = inventory.cliSessions.filter((session) => {
    const metadata = session.metadata ?? {};
    return session.providerState === "active"
      || session.category === "paseo_active"
      || metadata.status === "CASCADE_RUN_STATUS_RUNNING"
      || metadata.not_fully_idle === true
      || metadata.not_fully_idle === 1
      || metadata.not_fully_idle === "1"
      || metadata.activeTurn === true
      || metadata.busy === true;
  }).length;
  const values = settings.status === "ready" ? settings.values : { cascadeDeleteCli: true, showSidebarBadge: true, includeJunkInOneClick: true };
  const openCli = (provider?: CliProviderId, kind?: CliKindFilter) => {
    setCliProvider(provider);
    setCliKind(kind ?? "all");
    setCliNavToken((value) => value + 1);
    setTab("cli");
  };
  return (
    <View style={{ backgroundColor: theme.colors.surface0, flex: 1 }}>
      <ScrollView style={{ flex: 1 }} contentContainerStyle={{ paddingBottom: 24 }}>
        <View style={{ alignSelf: "center", maxWidth: 960, paddingHorizontal: layout.compact ? 14 : 24, paddingTop: layout.compact ? 16 : 24, width: "100%" }}>
          <View style={[styles.rowBetween, layout.compact ? { alignItems: "flex-start" } : null]}>
            <View style={styles.flex}>
              <Text style={{ color: theme.colors.foreground, fontSize: theme.fontSize?.["2xl"] ?? 22, fontWeight: "700", letterSpacing: -0.4 }}>{t("cleanup")}</Text>
              <View style={[styles.row, { flexWrap: "wrap", marginTop: 6 }]}>
                <Text style={{ color: theme.colors.foregroundMuted, fontSize: theme.fontSize?.sm ?? 12 }}>{formatRelativeTime(inventory.generatedAt)}</Text>
                <ToneBadge theme={theme} tone="success" icon="Lock">{t("activeProtected", { count: activeCliCount })}</ToneBadge>
              </View>
            </View>
            <ActionButton theme={theme} label={inventoryQuery.isFetching ? t("refreshing") : t("refresh")} icon="RefreshCw" variant="ghost" disabled={inventoryQuery.isFetching} onPress={refresh} />
          </View>
          <View style={{ marginTop: 16 }}>
            <SegmentedTabs
              theme={theme}
              compact={layout.compact}
              value={tab}
              onChange={(value) => {
                const nextTab = value as typeof tab;
                if (nextTab === "cli") {
                  setCliProvider(undefined);
                  setCliKind("all");
                  setCliNavToken((current) => current + 1);
                }
                setTab(nextTab);
              }}
              items={[
                { id: "cli", label: t("allCliSessions"), count: inventory.cliSessions.length },
                { id: "overview", label: t("overview") },
                { id: "paseo", label: t("paseoLinked"), count: inventory.paseoAgents.length },
              ]}
            />
          </View>
          {inventory.warnings.length > 0 ? (
            <View style={{ backgroundColor: withAlpha(theme.colors.statusWarning, 0.1), borderColor: withAlpha(theme.colors.statusWarning, 0.25), borderRadius: 10, borderWidth: 1, marginTop: 12, padding: 10 }}>
              <View style={styles.row}>
                <Icon name="AlertTriangle" size={15} color={theme.colors.statusWarning} />
                <Text style={{ color: theme.colors.statusWarning, flex: 1, fontSize: theme.fontSize?.sm ?? 12 }}>{inventory.warnings.join(" · ")}</Text>
              </View>
            </View>
          ) : null}
          <View style={{ marginTop: 16 }}>
            {tab === "overview" ? (
              <OverviewTab
                theme={theme}
                layout={layout}
                inventory={inventory}
                includeJunkInOneClick={values.includeJunkInOneClick}
                onCleanupRequest={(request) => setCleanupRequest({ ...request, cascadeDeleteCli: values.cascadeDeleteCli })}
                onOpenCli={openCli}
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
                initialKind={cliKind}
                navigationToken={cliNavToken}
              />
            )}
          </View>
        </View>
      </ScrollView>
      {cleanupRequest ? (
        <CleanupModal
          open={true}
          onOpenChange={(open) => { if (!open) setCleanupRequest(null); }}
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
