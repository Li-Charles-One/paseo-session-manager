import { memo, useCallback, useEffect, useMemo, useState } from "react";
import { Pressable, Text, View } from "react-native";
import type { PluginSurfaceProps } from "@getpaseo/plugin/client";
import { useRpc } from "@getpaseo/plugin/client";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { Icon, ProviderIcon, TextInput, useToast } from "@getpaseo/plugin/client/ui";
import {
  formatRelativeTimeZh,
  paseoSessionActionRpc,
  type PaseoAgent,
  type SessionInventorySnapshot,
} from "../shared/session-contracts";
import {
  ActionButton,
  CheckboxButton,
  EmptyBanner,
  FilterChip,
  HairlineDivider,
  ProtectedBadge,
  SectionEyebrow,
  SurfacePanel,
  TABULAR_NUMS,
  ToneBadge,
  formatBytes,
  protectionReasonSummary,
  styles,
  withAlpha,
} from "./design";
import { presetRequest, type CleanupModalProps } from "./cleanup-modal";
import type { DesignTheme } from "./design";
import { canSelectProtectedItem } from "./ui-logic";

interface PaseoTabProps extends Pick<PluginSurfaceProps, "theme" | "layout" | "navigation"> {
  inventory: SessionInventorySnapshot;
  hostId: string;
  defaultCascadeDeleteCli: boolean;
  selectionResetToken?: number;
  onCleanup(request: CleanupModalProps["request"]): void;
}

export function PaseoTab({
  theme,
  layout,
  navigation,
  inventory,
  hostId,
  defaultCascadeDeleteCli,
  selectionResetToken = 0,
  onCleanup,
}: PaseoTabProps) {
  const [filter, setFilter] = useState<"all" | "active" | "archived">("all");
  const [grouped, setGrouped] = useState(true);
  const [search, setSearch] = useState("");
  const [selected, setSelected] = useState<string[]>([]);
  const [page, setPage] = useState(1);
  const action = useRpc(paseoSessionActionRpc);
  const queryClient = useQueryClient();
  const toast = useToast();
  const agents = useMemo(
    () => inventory.paseoAgents.filter((agent) => {
      const matchesFilter = filter === "all" || (
        filter === "active"
          ? !agent.archivedAt
          : Boolean(agent.archivedAt)
      );
      const haystack = `${agent.title ?? ""} ${agent.projectName ?? ""} ${agent.branch ?? ""}`.toLowerCase();
      return matchesFilter && haystack.includes(search.toLowerCase());
    }),
    [inventory.paseoAgents, filter, search],
  );
  const actionMutation = useMutation({
    mutationFn: ({ agent, actionName }: { agent: PaseoAgent; actionName: "stop" | "archive" | "delete" }) =>
      action({ agentId: agent.id, action: actionName, cascadeDeleteCli: defaultCascadeDeleteCli }),
    onSuccess: (result) => {
      void queryClient.invalidateQueries({ queryKey: ["session-manager", "inventory", hostId] });
      if (result.ok) {
        toast.show(result.message, { variant: "success" });
      } else toast.error(result.error ?? result.message);
    },
    onError: (error) => toast.error(error instanceof Error ? error.message : "操作失败，请重试"),
  });
  useEffect(() => {
    setSelected((current) => current.filter((id) => agents.some((agent) => agent.id === id && canSelectProtectedItem(agent.protected))));
  }, [agents]);
  useEffect(() => { if (selectionResetToken > 0) setSelected([]); }, [selectionResetToken]);
  useEffect(() => { setPage(1); }, [filter, search, grouped]);

  const selectedAgents = agents.filter((agent) => selected.includes(agent.id) && canSelectProtectedItem(agent.protected));
  const missingCliAgents = inventory.paseoAgents.filter((agent) => agent.cliSessionMissing && !agent.protected);
  const flatVisible = agents.slice(0, page * 60);
  const remaining = Math.max(0, agents.length - flatVisible.length);
  const handleSelect = useCallback((agentId: string) => {
    const agent = inventory.paseoAgents.find((item) => item.id === agentId);
    if (!agent || !canSelectProtectedItem(agent.protected)) return;
    setSelected((value) => value.includes(agentId) ? value.filter((id) => id !== agentId) : [...value, agentId]);
  }, [inventory.paseoAgents]);
  const handleOpen = useCallback((agentId: string) => {
    navigation?.openAgent?.({ agentId });
  }, [navigation]);
  const handleAction = useCallback((agent: PaseoAgent, actionName: "stop" | "archive") => {
    actionMutation.mutate({ agent, actionName });
  }, [actionMutation.mutate]);
  const handleDelete = useCallback((agentId: string) => {
    onCleanup({ ...presetRequest("custom", defaultCascadeDeleteCli), paseoAgentIds: [agentId] });
  }, [defaultCascadeDeleteCli, onCleanup]);
  const visibleCount = page * 60;
  const groupedTrees = useMemo(() => {
    let remainingVisible = visibleCount;
    return inventory.paseoRootTrees.flatMap((tree) => {
      const treeIds = new Set(tree.agentIds);
      const allTreeAgents = inventory.paseoAgents.filter((agent) => treeIds.has(agent.id));
      const treeAgents = agents.filter((agent) => treeIds.has(agent.id));
      if (treeAgents.length === 0) return [];
      const visibleAgents = treeAgents.slice(0, Math.max(0, remainingVisible));
      remainingVisible -= visibleAgents.length;
      if (visibleAgents.length === 0) return [];
      return [{ tree, allTreeAgents, treeAgents, visibleAgents }];
    });
  }, [agents, inventory.paseoAgents, inventory.paseoRootTrees, visibleCount]);
  const groupedRemaining = Math.max(0, agents.length - groupedTrees.reduce((count, item) => count + item.visibleAgents.length, 0));
  const searchField = (
    <View style={{ minHeight: 38, position: "relative" }}>
      <TextInput
        value={search}
        onChangeText={setSearch}
        placeholder="搜索标题、项目或分支"
        placeholderTextColor={theme.colors.foregroundMuted}
        style={{ color: theme.colors.foreground, fontSize: theme.fontSize?.base ?? 14, backgroundColor: theme.colors.surface1, borderColor: theme.colors.border, borderRadius: 10, borderWidth: 1, minHeight: 38, paddingLeft: 34, paddingRight: search ? 38 : 10, width: "100%" }}
      />
      <View style={{ left: 12, position: "absolute", top: 11 }}><Icon name="Search" size={16} color={theme.colors.foregroundMuted} /></View>
      {search ? <Pressable accessibilityRole="button" onPress={() => setSearch("")} style={{ position: "absolute", right: 10, top: 11 }}><Icon name="X" size={15} color={theme.colors.foregroundMuted} /></Pressable> : null}
    </View>
  );

  return (
    <View style={{ gap: 12 }}>
      <View style={[styles.rowBetween, layout.compact ? { alignItems: "flex-start", flexWrap: "wrap" } : null]}>
        <View style={[styles.row, { flexWrap: "wrap" }]}>
          <FilterChip theme={theme} label="全部" active={filter === "all"} onPress={() => setFilter("all")} />
          <FilterChip theme={theme} label={`已归档 (${inventory.summary.archivedPaseoCount})`} active={filter === "archived"} onPress={() => setFilter("archived")} />
          <FilterChip theme={theme} label={`未归档 (${inventory.summary.activePaseoCount})`} active={filter === "active"} onPress={() => setFilter("active")} />
        </View>
        <View style={[styles.row, { flexShrink: 0 }]}>
          <FilterChip theme={theme} label="主控树" active={grouped} onPress={() => setGrouped(true)} />
          <FilterChip theme={theme} label="平铺" active={!grouped} onPress={() => setGrouped(false)} />
        </View>
      </View>
      {searchField}
      {missingCliAgents.length > 0 ? (
        <SurfacePanel theme={theme} padding={12} backgroundColor={withAlpha(theme.colors.statusWarning, 0.08)}>
          <View style={styles.rowBetween}>
            <View style={styles.flex}>
              <Text style={{ color: theme.colors.foreground, fontSize: theme.fontSize?.sm ?? 12, fontWeight: "600" }}>有 {missingCliAgents.length} 条 Paseo 会话缺少底层 CLI 记录</Text>
              <Text style={{ color: theme.colors.foregroundMuted, fontSize: theme.fontSize?.sm ?? 12, marginTop: 3 }}>这些是历史残留，可以安全删除 Paseo 记录</Text>
            </View>
            <ActionButton theme={theme} label="清理残留" variant="tinted" tone="danger" size="sm" onPress={() => onCleanup({ ...presetRequest("custom", false), paseoAgentIds: missingCliAgents.map((agent) => agent.id) })} />
          </View>
        </SurfacePanel>
      ) : null}
      {selectedAgents.length > 0 ? (
        <SurfacePanel theme={theme} padding={10} backgroundColor={withAlpha(theme.colors.accent, 0.08)}>
          <View style={styles.rowBetween}>
            <Text style={[TABULAR_NUMS, { color: theme.colors.foreground, fontSize: theme.fontSize?.base ?? 14 }]}>已选 {selectedAgents.length} 项</Text>
            <View style={styles.row}>
              <ActionButton theme={theme} label="取消选择" variant="ghost" size="sm" onPress={() => setSelected([])} />
              <ActionButton theme={theme} label="批量彻底删除" variant="tinted" tone="danger" size="sm" onPress={() => onCleanup({ ...presetRequest("custom", defaultCascadeDeleteCli), paseoAgentIds: selectedAgents.map((agent) => agent.id) })} />
            </View>
          </View>
        </SurfacePanel>
      ) : null}
      {agents.length === 0 ? <EmptyBanner theme={theme}>没有符合条件的 Paseo 会话</EmptyBanner> : grouped ? (
        <View>
          {groupedTrees.map(({ tree, allTreeAgents, treeAgents, visibleAgents }) => {
          const treeCleanableArchivedCount = allTreeAgents.filter((agent) => Boolean(agent.archivedAt) && !agent.protected).length;
          const canCleanTree = treeCleanableArchivedCount > 0;
          const treeIsPartiallyHidden = treeAgents.length < allTreeAgents.length;
          return (
            <View key={tree.rootAgentId}>
              <SectionEyebrow
                theme={theme}
                title={`${tree.title ?? "未命名主控会话"} · 共 ${tree.agentIds.length} 个 · ${treeCleanableArchivedCount} 个可清理归档 · ${formatBytes(tree.cliBytes)}`}
                trailing={<ActionButton theme={theme} label={treeIsPartiallyHidden ? `清理整树已归档 (${treeCleanableArchivedCount})` : "清理此树已归档"} variant="tinted" size="sm" disabled={!canCleanTree} onPress={() => onCleanup({ ...presetRequest("paseo_tree", defaultCascadeDeleteCli), rootAgentId: tree.rootAgentId })} />}
              />
              <SurfacePanel theme={theme}>
                {visibleAgents.map((agent, index) => <View key={agent.id}>{index > 0 ? <HairlineDivider theme={theme} /> : null}<AgentRow theme={theme} agent={agent} selected={selected.includes(agent.id)} protectedItem={agent.protected} onSelect={handleSelect} onOpen={navigation?.openAgent ? handleOpen : undefined} onAction={handleAction} actionPending={actionMutation.isPending} onDelete={handleDelete} /></View>)}
              </SurfacePanel>
            </View>
          );
          })}
          {groupedRemaining > 0 ? <ActionButton theme={theme} label={`显示更多（剩余 ${groupedRemaining} 条）`} variant="ghost" onPress={() => setPage((value) => value + 1)} /> : null}
        </View>
      ) : (
        <View>
          <SurfacePanel theme={theme}>
            {flatVisible.map((agent, index) => <View key={agent.id}>{index > 0 ? <HairlineDivider theme={theme} /> : null}<AgentRow theme={theme} agent={agent} selected={selected.includes(agent.id)} protectedItem={agent.protected} onSelect={handleSelect} onOpen={navigation?.openAgent ? handleOpen : undefined} onAction={handleAction} actionPending={actionMutation.isPending} onDelete={handleDelete} /></View>)}
          </SurfacePanel>
          {remaining > 0 ? <ActionButton theme={theme} label={`显示更多（剩余 ${remaining} 条）`} variant="ghost" onPress={() => setPage((value) => value + 1)} /> : null}
        </View>
      )}
    </View>
  );
}

const AgentRow = memo(function AgentRow({ theme, agent, selected, protectedItem, onSelect, onOpen, onAction, onDelete, actionPending }: {
  theme: DesignTheme;
  agent: PaseoAgent;
  selected: boolean;
  protectedItem: boolean;
  onSelect(agentId: string): void;
  onOpen?: (agentId: string) => void;
  onAction(agent: PaseoAgent, name: "stop" | "archive"): void;
  onDelete(agentId: string): void;
  actionPending: boolean;
}) {
  const active = !agent.archivedAt;
  return (
    <View style={{ gap: 8, padding: 12 }}>
      <View style={[styles.rowBetween, { alignItems: "flex-start" }]}>
        <View style={[styles.row, styles.flex, { alignItems: "flex-start" }]}>
          {protectedItem ? <Icon name="Lock" size={16} color={theme.colors.statusSuccess} /> : <CheckboxButton theme={theme} checked={selected} onPress={() => onSelect(agent.id)} />}
          <ProviderIcon provider={agent.provider ?? ""} size={18} color={theme.colors.foreground} />
          <View style={styles.flex}>
            <Text numberOfLines={2} style={{ color: theme.colors.foreground, fontSize: theme.fontSize?.base ?? 14, fontWeight: "600" }}>{agent.title ?? "未命名会话"}</Text>
            <Text style={{ color: theme.colors.foregroundMuted, fontSize: theme.fontSize?.sm ?? 12 }}>{agent.projectName ?? "未命名项目"}{agent.branch ? ` · ${agent.branch}` : ""} · {formatRelativeTimeZh(agent.updatedAt ?? agent.lastActivityAt ?? "")}</Text>
          </View>
        </View>
        <View style={{ alignItems: "flex-end", gap: 4, maxWidth: "48%" }}>
          <Text style={[TABULAR_NUMS, { color: theme.colors.foregroundMuted, fontSize: theme.fontSize?.sm ?? 12 }]}>{formatBytes(agent.bytes)}</Text>
          {protectedItem ? <ProtectedBadge theme={theme} reason={protectionReasonSummary(agent.protectionReasons)} /> : null}
        </View>
      </View>
      <View style={[styles.row, { flexWrap: "wrap", marginLeft: 24 }]}>
        {agent.cliSessionMissing ? <ToneBadge theme={theme} tone="warning">底层 CLI 已不存在</ToneBadge> : null}
        {onOpen ? <ActionButton theme={theme} label="打开" icon="ExternalLink" variant="ghost" size="sm" onPress={() => onOpen(agent.id)} /> : null}
        {active ? <><ActionButton theme={theme} label="停止" variant="ghost" size="sm" disabled={actionPending} onPress={() => onAction(agent, "stop")} /><ActionButton theme={theme} label="归档" variant="ghost" size="sm" disabled={actionPending} onPress={() => onAction(agent, "archive")} /></> : protectedItem ? null : <ActionButton theme={theme} label="彻底删除" variant="tinted" tone="danger" size="sm" disabled={actionPending} onPress={() => onDelete(agent.id)} />}
      </View>
    </View>
  );
});
