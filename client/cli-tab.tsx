import { memo, useCallback, useDeferredValue, useEffect, useMemo, useState } from "react";
import { Pressable, Text, View } from "react-native";
import type { PluginHostProps } from "@getpaseo/plugin/client";
import { useRpc } from "@getpaseo/plugin/client";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { copyText, Icon, ProviderIcon, TextInput, useToast } from "@getpaseo/plugin/client/ui";
import {
  cliSessionActionRpc,
  cliProviderLabel,
  type CliProviderId,
  type CliSession,
  type SessionInventorySnapshot,
  isCleanableJunkCliCategory,
} from "../shared/session-contracts";
import {
  ActionButton,
  CheckboxButton,
  EmptyBanner,
  FilterChip,
  HairlineDivider,
  SectionEyebrow,
  SurfacePanel,
  TABULAR_NUMS,
  ToneBadge,
  formatBytes,
  shortPath,
  styles,
  withAlpha,
} from "./design";
import { presetRequest, type CleanupModalProps } from "./cleanup-modal";
import type { DesignTheme } from "./design";
import { canSelectProtectedItem, cliSelectionKey, filterSelectionKeys, sourceClientLabel } from "./ui-logic";
import { protectionReasonMessageKeys, useSessionTranslator } from "./messages";

export type CliKindFilter = "all" | "cleanable" | "junk" | "paseo_orphan" | "standalone" | "protected" | "archived";

interface CliTabProps extends Pick<PluginHostProps, "theme" | "layout"> {
  inventory: SessionInventorySnapshot;
  hostId: string;
  selectionResetToken?: number;
  onCleanup(request: CleanupModalProps["request"]): void;
  initialProvider?: CliProviderId;
  initialKind?: CliKindFilter;
  navigationToken?: number;
}

const providers: CliProviderId[] = ["antigravity", "codex", "opencode", "claude"];

export function CliTab({ theme, layout, inventory, hostId, selectionResetToken = 0, onCleanup, initialProvider, initialKind = "all", navigationToken = 0 }: CliTabProps) {
  const { t } = useSessionTranslator();
  const [provider, setProvider] = useState<CliProviderId | "all">(initialProvider ?? "all");
  const [kind, setKind] = useState<CliKindFilter>(initialKind);
  const [search, setSearch] = useState("");
  const deferredSearch = useDeferredValue(search);
  const [selected, setSelected] = useState<string[]>([]);
  const [page, setPage] = useState(1);
  const action = useRpc(cliSessionActionRpc);
  const queryClient = useQueryClient();
  const toast = useToast();
  useEffect(() => {
    setProvider(initialProvider ?? "all");
    setKind(initialKind);
  }, [initialProvider, initialKind, navigationToken]);
  useEffect(() => { setPage(1); }, [provider, kind, deferredSearch]);

  const searchNeedle = deferredSearch.trim().toLowerCase();
  const sessions = useMemo(() => inventory.cliSessions.filter((session) => {
    const matchesProvider = provider === "all" || session.provider === provider;
    const matchesKind = kind === "all"
      || (kind === "protected" ? session.protected
        : kind === "archived" ? session.providerState === "archived" || Boolean(session.archived)
        : kind === "cleanable" ? !session.protected && (session.category === "paseo_archived" || isCleanableJunkCliCategory(session.category))
          : kind === "junk" ? !session.protected && isCleanableJunkCliCategory(session.category)
            : kind === "paseo_orphan" ? session.category === "paseo_orphan"
              : session.category === "standalone_cli" || session.category === "auto_review");
    const project = projectLabel(session);
    const haystack = `${session.title ?? ""} ${session.id} ${session.cwd ?? ""} ${session.sourceClient ?? ""} ${project}`.toLowerCase();
    return matchesProvider && matchesKind && haystack.includes(searchNeedle);
  }), [inventory.cliSessions, provider, kind, searchNeedle]);
  const actionMutation = useMutation({
    mutationFn: ({ session, actionName }: { session: CliSession; actionName: "delete" | "archive" | "unarchive" | "compact" }) => action({ provider: session.provider, sessionId: session.id, action: actionName }),
    onSuccess: (result) => {
      void queryClient.invalidateQueries({ queryKey: ["session-manager", "inventory", hostId] });
      if (result.ok) {
        toast.show(result.message, { variant: "success" });
      } else toast.error(result.error ?? result.message);
    },
    onError: (error) => toast.error(error instanceof Error ? error.message : t("operationFailed")),
  });
  const visibleSelectionKeys = useMemo(() => new Set(sessions.filter((session) => canSelectProtectedItem(session.protected) && session.category !== "paseo_active").map((session) => cliSelectionKey(session.provider, session.id))), [sessions]);
  useEffect(() => { setSelected((current) => filterSelectionKeys(current, visibleSelectionKeys)); }, [visibleSelectionKeys]);
  useEffect(() => { if (selectionResetToken > 0) setSelected([]); }, [selectionResetToken]);
  const selectableCount = visibleSelectionKeys.size;
  const allSelectableSelected = selectableCount > 0 && [...visibleSelectionKeys].every((key) => selected.includes(key));
  const selectedSessions = sessions.filter((session) => canSelectProtectedItem(session.protected) && session.category !== "paseo_active" && selected.includes(cliSelectionKey(session.provider, session.id)));
  const selectedPaseoAgentIds = [...new Set(selectedSessions
    .filter((session) => session.category === "paseo_archived" && session.paseoAgentId)
    .map((session) => session.paseoAgentId as string))];
  const selectedCliTargets = selectedSessions
    .filter((session) => !(session.category === "paseo_archived" && session.paseoAgentId))
    .map((session) => ({ provider: session.provider, sessionId: session.id }));
  const visibleSessions = sessions.slice(0, page * 60);
  const remaining = Math.max(0, sessions.length - visibleSessions.length);
  const handleSelect = useCallback((key: string) => {
    setSelected((value) => value.includes(key) ? value.filter((id) => id !== key) : [...value, key]);
  }, []);
  const handleDelete = useCallback((session: CliSession) => {
    if (session.category === "paseo_archived" && session.paseoAgentId) {
      onCleanup({
        ...presetRequest("custom", true),
        paseoAgentIds: [session.paseoAgentId],
      });
      return;
    }
    onCleanup({ ...presetRequest("custom"), cliTargets: [{ provider: session.provider, sessionId: session.id }] });
  }, [onCleanup]);
  const handleAction = useCallback((session: CliSession, actionName: "delete" | "archive" | "unarchive" | "compact") => {
    actionMutation.mutate({ session, actionName });
  }, [actionMutation.mutate]);

  return (
    <View style={[{ gap: 12 }, layout.compact ? { gap: 8 } : null]}>
      <View style={[styles.row, { flexWrap: "wrap" }]}>
        <FilterChip theme={theme} label={t("all")} active={provider === "all"} onPress={() => setProvider("all")} />
        {providers.map((item) => {
          const summary = inventory.providers.find((value) => value.provider === item);
          return <FilterChip key={item} theme={theme} label={`${cliProviderLabel(item)} · ${summary?.totalCount ?? 0}`} active={provider === item} onPress={() => setProvider(item)} />;
        })}
      </View>
      <View style={[styles.row, { flexWrap: "wrap" }]}>
        {(["all", "cleanable", "protected", "archived"] as CliKindFilter[]).map((item) => {
          const labels: Record<CliKindFilter, string> = { all: t("all"), cleanable: t("cleanable"), protected: t("protectedFilter"), archived: t("archivedFilter"), junk: t("junk"), paseo_orphan: t("paseoOrphan"), standalone: t("otherClients") };
          return <FilterChip key={item} theme={theme} label={labels[item]} active={kind === item} onPress={() => setKind(item)} />;
        })}
      </View>
      <View style={{ minHeight: 38, position: "relative" }}>
        <TextInput value={search} onChangeText={setSearch} placeholder={t("searchCli")} placeholderTextColor={theme.colors.foregroundMuted} style={{ color: theme.colors.foreground, fontSize: theme.fontSize?.base ?? 14, backgroundColor: theme.colors.surface1, borderColor: theme.colors.border, borderRadius: 10, borderWidth: 1, minHeight: 38, paddingLeft: 34, paddingRight: search ? 38 : 10, width: "100%" }} />
        <View style={{ left: 12, position: "absolute", top: 11 }}><Icon name="Search" size={16} color={theme.colors.foregroundMuted} /></View>
        {search ? <Pressable accessibilityRole="button" onPress={() => setSearch("")} style={{ position: "absolute", right: 10, top: 11 }}><Icon name="X" size={15} color={theme.colors.foregroundMuted} /></Pressable> : null}
      </View>
      {selectableCount > 0 ? <View style={[styles.row, { flexWrap: "wrap" }]}><ActionButton theme={theme} label={allSelectableSelected ? t("cancelAll") : t("allUnlocked", { count: selectableCount })} variant="ghost" size="sm" onPress={() => setSelected(allSelectableSelected ? [] : [...visibleSelectionKeys])} /></View> : null}
      {selectedSessions.length > 0 ? <SurfacePanel theme={theme} padding={10} backgroundColor={withAlpha(theme.colors.accent, 0.08)}><View style={styles.rowBetween}><Text style={[TABULAR_NUMS, { color: theme.colors.foreground, fontSize: theme.fontSize?.base ?? 14 }]}>{t("selectedItems", { count: selectedSessions.length })}</Text><View style={styles.row}><ActionButton theme={theme} label={t("cancelSelection")} variant="ghost" size="sm" onPress={() => setSelected([])} /><ActionButton theme={theme} label={t("deleteSelected")} variant="tinted" tone="danger" size="sm" onPress={() => onCleanup({ ...presetRequest("custom"), paseoAgentIds: selectedPaseoAgentIds.length > 0 ? selectedPaseoAgentIds : undefined, cliTargets: selectedCliTargets.length > 0 ? selectedCliTargets : undefined })} /></View></View></SurfacePanel> : null}
      {sessions.length === 0 ? <EmptyBanner theme={theme}>{t("noCliMatches")}</EmptyBanner> : <View><SectionEyebrow theme={theme} title={`${sessions.length} · ${t("allCliSessions")}`} /><SurfacePanel theme={theme}>{visibleSessions.map((session, index) => <View key={`${session.provider}-${session.id}`}>{index > 0 ? <HairlineDivider theme={theme} /> : null}<CliRow theme={theme} session={session} selected={selected.includes(cliSelectionKey(session.provider, session.id))} protectedItem={session.protected} onSelect={handleSelect} onDelete={handleDelete} onAction={handleAction} actionPending={actionMutation.isPending} /></View>)}</SurfacePanel>{remaining > 0 ? <ActionButton theme={theme} label={t("showMore", { count: remaining })} variant="ghost" onPress={() => setPage((value) => value + 1)} /> : null}</View>}
    </View>
  );
}

function isActiveSession(session: CliSession): boolean {
  const metadata = session.metadata ?? {};
  return session.providerState === "active"
    || session.category === "paseo_active"
    || metadata.status === "CASCADE_RUN_STATUS_RUNNING"
    || metadata.not_fully_idle === true
    || metadata.not_fully_idle === 1
    || metadata.not_fully_idle === "1"
    || metadata.activeTurn === true
    || metadata.busy === true;
}

function projectLabel(session: CliSession): string {
  const metadata = session.metadata ?? {};
  const explicitProject = session.project?.name ?? session.project?.id ?? session.project?.cwd ?? session.project?.workspaceName ?? session.project?.workspaceId;
  if (explicitProject) {
    return explicitProject;
  }
  const values = [metadata.projectName, metadata.projectId, metadata.workspaceName, metadata.workspaceId];
  const explicit = values.find((value): value is string => typeof value === "string" && value.trim().length > 0);
  return explicit ?? session.cwd ?? "";
}

function sessionStatus(session: CliSession, labels: { running: string; activeLocked: string; archivedLocked: string; archivedReady: string; locked: string; idleReady: string }): { label: string; tone: "neutral" | "success" | "accent" } {
  if (isActiveSession(session)) return { label: session.protected ? labels.activeLocked : labels.running, tone: "success" };
  if (session.providerState === "archived" || session.archived) return { label: session.protected ? labels.archivedLocked : labels.archivedReady, tone: "neutral" };
  if (session.protected) return { label: labels.locked, tone: "success" };
  return { label: labels.idleReady, tone: "accent" };
}

const CliRow = memo(function CliRow({ theme, session, selected, protectedItem, onSelect, onDelete, onAction, actionPending }: {
  theme: DesignTheme;
  session: CliSession;
  selected: boolean;
  protectedItem: boolean;
  onSelect(key: string): void;
  onDelete(session: CliSession): void;
  onAction(session: CliSession, name: "delete" | "archive" | "unarchive" | "compact"): void;
  actionPending: boolean;
}) {
  const { t } = useSessionTranslator();
  const [detailsOpen, setDetailsOpen] = useState(false);
  const toast = useToast();
  const sourceLabel = sourceClientLabel(session.sourceClient);
  const linkedPaseoSession = session.category === "paseo_active" || session.category === "paseo_archived";
  const linkedActivePaseo = session.category === "paseo_active";
  const canCascadeDeleteLinked = session.category === "paseo_archived" && Boolean(session.paseoAgentId);
  const status = sessionStatus(session, {
    running: t("running"),
    activeLocked: t("activeLocked"),
    archivedLocked: t("archivedLocked"),
    archivedReady: t("archivedReady"),
    locked: t("locked"),
    idleReady: t("idleReady"),
  });
  const protectionReason = (reason: string) => {
    const key = protectionReasonMessageKeys[reason];
    return key ? t(key) : reason;
  };
  const formatRelative = (value: string | number | Date): string => {
    const time = value instanceof Date ? value.getTime() : typeof value === "number" ? value : Date.parse(value);
    if (!Number.isFinite(time)) return t("timeUnknown");
    const seconds = Math.max(0, Math.floor((Date.now() - time) / 1000));
    if (seconds < 60) return t("justNow");
    if (seconds < 3600) return t("minutesAgo", { count: Math.floor(seconds / 60) });
    if (seconds < 86400) return t("hoursAgo", { count: Math.floor(seconds / 3600) });
    return t("daysAgo", { count: Math.floor(seconds / 86400) });
  };
  return <View style={{ gap: 8, padding: 12 }}>
    <View style={[styles.rowBetween, { alignItems: "flex-start" }]}>
      <View style={[styles.row, styles.flex, { alignItems: "flex-start" }]}>
        {protectedItem || linkedActivePaseo ? <Icon name="Lock" size={16} color={theme.colors.statusSuccess} /> : <CheckboxButton theme={theme} checked={selected} onPress={() => onSelect(cliSelectionKey(session.provider, session.id))} />}
        <ProviderIcon provider={session.provider} size={18} color={theme.colors.foreground} />
        <View style={styles.flex}>
          <View style={styles.rowBetween}><Text numberOfLines={1} style={{ color: theme.colors.foreground, flex: 1, fontSize: theme.fontSize?.base ?? 14, fontWeight: "600" }}>{session.title ?? session.id.slice(0, 12)}</Text><Text style={[TABULAR_NUMS, { color: theme.colors.foregroundMuted, flexShrink: 0, fontSize: theme.fontSize?.sm ?? 12, marginLeft: 8 }]}>{formatBytes(session.bytes)}</Text></View>
          <View style={[styles.row, { marginTop: 4 }]}><ToneBadge theme={theme} tone={status.tone}>{status.label}</ToneBadge></View>
          <Text style={{ color: theme.colors.foregroundMuted, fontSize: theme.fontSize?.sm ?? 12, marginTop: 4 }}>{formatRelative(session.updatedAt ?? "")}{session.cwd ? ` · ${shortPath(session.cwd)}` : ""}</Text>
        </View>
      </View>
      <View style={styles.row}>
        <Pressable accessibilityRole="button" onPress={() => setDetailsOpen((value) => !value)} style={{ padding: 4 }}><Icon name={detailsOpen ? "ChevronUp" : "Info"} size={15} color={theme.colors.foregroundMuted} /></Pressable>
        <Pressable accessibilityRole="button" onPress={() => void copyText(session.id).then(() => toast.show(t("copiedId"))).catch(() => toast.error(t("copyFailed")))} style={{ padding: 4 }}><Icon name="Copy" size={15} color={theme.colors.foregroundMuted} /></Pressable>
      </View>
    </View>
    {detailsOpen ? <SurfacePanel theme={theme} padding={10} backgroundColor={theme.colors.surface1}>
      <View style={{ gap: 4 }}>
        <Text style={{ color: theme.colors.foregroundMuted, fontSize: theme.fontSize?.sm ?? 12 }}>
          {sourceLabel ? `${t("source")} · ${sourceLabel}` : `${t("source")} · ${cliProviderLabel(session.provider)}`}
          {session.paseoAgentId ? t("relationshipPaseo") : t("relationshipStandalone")}
          {session.parentCliSessionId ? t("treeChild") : t("treeRoot")}
        </Text>
        {session.protected ? <Text style={{ color: theme.colors.statusSuccess, fontSize: theme.fontSize?.sm ?? 12 }}>{t("protected", { reason: session.protectionReasons.map(protectionReason).filter(Boolean).join(", ") || t("locked") })}</Text> : null}
        <Text selectable style={{ color: theme.colors.foregroundMuted, fontSize: theme.fontSize?.sm ?? 12 }}>ID · {session.id}</Text>
      </View>
    </SurfacePanel> : null}
    <View style={[styles.row, { flexWrap: "wrap", marginLeft: 28 }]}>
      {linkedPaseoSession && !protectedItem && !canCascadeDeleteLinked ? <ToneBadge theme={theme} tone="neutral">{t("deleteFromPaseo")}</ToneBadge> : null}
      {canCascadeDeleteLinked && !protectedItem ? <ActionButton theme={theme} label={t("paseoAndUnderlying")} variant="tinted" tone="danger" size="sm" disabled={actionPending} onPress={() => onDelete(session)} /> : null}
      {!protectedItem && !linkedPaseoSession ? <ActionButton theme={theme} label={t("deletePermanently")} variant="tinted" tone="danger" size="sm" disabled={actionPending} onPress={() => onDelete(session)} /> : null}
      {session.capabilities?.compact && session.bytes >= 5 * 1024 * 1024 && session.category !== "orphan_files" && session.metadata?.diskOnly !== true && !protectedItem ? <ActionButton theme={theme} label={t("compact")} variant="ghost" size="sm" disabled={actionPending} onPress={() => onAction(session, "compact")} /> : null}
      {session.capabilities?.archive && !session.archived && !protectedItem && session.category !== "orphan_files" && session.category !== "ghost_record" && session.metadata?.diskOnly !== true && session.metadata?.catalogOnly !== true ? <ActionButton theme={theme} label={t("archive")} variant="ghost" size="sm" disabled={actionPending} onPress={() => onAction(session, "archive")} /> : null}
      {session.capabilities?.unarchive && session.archived && !protectedItem && session.category !== "orphan_files" && session.category !== "ghost_record" && session.metadata?.diskOnly !== true && session.metadata?.catalogOnly !== true ? <ActionButton theme={theme} label={t("unarchive")} variant="ghost" size="sm" disabled={actionPending} onPress={() => onAction(session, "unarchive")} /> : null}
    </View>
  </View>;
});
