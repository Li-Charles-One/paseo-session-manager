import { useQuery } from "@tanstack/react-query";
import type { PluginSidebarItemProps } from "@getpaseo/plugin/client";
import { useRpc, useSettings } from "@getpaseo/plugin/client";
import { SidebarRow } from "@getpaseo/plugin/client/ui";
import {
  scanSessionsRpc,
  sessionManagerSettings,
} from "../shared/session-contracts";
import { formatBytes, ToneBadge } from "./design";
import { useSessionTranslator } from "./messages";

export function SessionSidebarEntry({
  currentScreen,
  openScreen,
  theme,
  host,
}: PluginSidebarItemProps) {
  const { t } = useSessionTranslator();
  const scan = useRpc(scanSessionsRpc);
  const settings = useSettings(sessionManagerSettings);
  const inventory = useQuery({
    queryKey: ["session-manager", "inventory", host.id],
    queryFn: () => scan({ forceRefresh: false }),
    staleTime: 5_000,
    refetchInterval: 30_000,
  });
  const showBadge =
    settings.status === "ready" ? settings.values.showSidebarBadge : true;
  const summary = inventory.data?.summary;
  const badge =
    showBadge && summary && summary.totalReclaimableCount > 0 ? (
      <ToneBadge theme={theme} tone="warning">
        {summary.totalReclaimableCount > 99
          ? formatBytes(summary.totalReclaimableBytes)
          : t("countAndBytes", { count: summary.totalReclaimableCount, bytes: formatBytes(summary.totalReclaimableBytes) })}
      </ToneBadge>
    ) : undefined;
  return (
    <SidebarRow
      icon="Trash2"
      label={t("cleanup")}
      active={currentScreen?.screenId === "sessions"}
      onPress={() => openScreen({ screenId: "sessions" })}
      trailing={badge}
    />
  );
}
