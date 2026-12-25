import { useEffect, useMemo, useState } from "react";
import { Pressable, Text, View } from "react-native";
import type { PluginSurfaceProps } from "@getpaseo/plugin/client";
import { useRpc } from "@getpaseo/plugin/client";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import {
  Icon,
  ProviderIcon,
  TextInput,
  useToast,
} from "@getpaseo/plugin/client/ui";
import {
  formatRelativeTimeZh,
  paseoSessionActionRpc,
  type PaseoAgent,
  type SessionInventorySnapshot,
} from "../shared/session-contracts";
import {
  formatBytes,
  ProtectedBadge,
  ActionButton,
  EmptyBanner,
  FilterChip,
  SectionCard,
  styles,
  protectionReasonSummary,
} from "./design";
import { presetRequest, type CleanupModalProps } from "./cleanup-modal";
import type { DesignTheme } from "./design";
import { canSelectProtectedItem } from "./ui-logic";

interface PaseoTabProps
  extends Pick<PluginSurfaceProps, "theme" | "layout" | "navigation"> {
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
  const action = useRpc(paseoSessionActionRpc);
  const queryClient = useQueryClient();
  const toast = useToast();
  const agents = useMemo(
    () =>
      inventory.paseoAgents.filter((agent) => {
        const matchesFilter =
          filter === "all" ||
          (filter === "active"
            ? agent.protected && !agent.archivedAt
            : Boolean(agent.archivedAt));
        const haystack =
          `${agent.title ?? ""} ${agent.projectName ?? ""} ${agent.branch ?? ""}`.toLowerCase();
        return matchesFilter && haystack.includes(search.toLowerCase());
      }),
    [inventory.paseoAgents, filter, search],
  );
  const actionMutation = useMutation({
    mutationFn: ({
      agent,
      actionName,
    }: {
      agent: PaseoAgent;
      actionName: "stop" | "archive" | "delete";
    }) =>
      action({
        agentId: agent.id,
        action: actionName,
        cascadeDeleteCli: defaultCascadeDeleteCli,
      }),
    onSuccess: (result) => {
      if (result.ok) {
        toast.show(result.message, { variant: "success" });
        void queryClient.invalidateQueries({
          queryKey: ["session-manager", "inventory", hostId],
        });
      } else {
        toast.error(result.error ?? result.message);
      }
    },
    onError: (error) =>
      toast.error(error instanceof Error ? error.message : "操作失败，请重试"),
  });
  useEffect(() => {
    setSelected((current) =>
      current.filter((id) =>
        agents.some(
          (agent) => agent.id === id && canSelectProtectedItem(agent.protected),
        ),
      ),
    );
  }, [agents]);
  useEffect(() => {
    if (selectionResetToken > 0) setSelected([]);
  }, [selectionResetToken]);
  const selectedAgents = agents.filter(
    (agent) => selected.includes(agent.id) && canSelectProtectedItem(agent.protected),
  );
  const runAction = (agent: PaseoAgent, actionName: "stop" | "archive") => {
    actionMutation.mutate({ agent, actionName });
  };
  return (
    <View style={{ gap: 12 }}>
      <View style={[styles.row, layout.compact ? { flexWrap: "wrap" } : null]}>
        {
          <FilterChip
            theme={theme}
            label={`已归档 (${inventory.summary.archivedPaseoCount})`}
            active={filter === "archived"}
            onPress={() => setFilter("archived")}
          />
        }
        <FilterChip
          theme={theme}
          label={`正在使用 (${inventory.summary.activePaseoCount})`}
          active={filter === "active"}
          onPress={() => setFilter("active")}
        />
        <FilterChip
          theme={theme}
          label="全部"
          active={filter === "all"}
          onPress={() => setFilter("all")}
        />
        <FilterChip
          theme={theme}
          label={grouped ? "按主控树分组" : "平铺列表"}
          active={grouped}
          onPress={() => setGrouped((value) => !value)}
        />
      </View>
      <TextInput
        value={search}
        onChangeText={setSearch}
        placeholder="搜索标题、项目或分支"
        placeholderTextColor={theme.colors.foregroundMuted}
        style={{
          color: theme.colors.foreground,
          fontSize: theme.fontSize?.base ?? 14,
          backgroundColor: theme.colors.surface1,
          borderColor: theme.colors.border,
          borderWidth: 1,
          borderRadius: 8,
          paddingHorizontal: 10,
          minHeight: 38,
        }}
      />
      {selectedAgents.length > 0 ? (
        <View
          style={[
            styles.rowBetween,
            {
              padding: 10,
              borderRadius: 8,
              backgroundColor: theme.colors.surface2,
            },
          ]}
        >
          <Text style={{ color: theme.colors.foreground, fontSize: theme.fontSize?.base ?? 14 }}>
            已选 {selectedAgents.length} 项
          </Text>
          <ActionButton
            theme={theme}
            label="批量彻底删除"
            tone="danger"
            disabled={selectedAgents.length === 0}
            onPress={() =>
              selectedAgents.length > 0 &&
              onCleanup({
                ...presetRequest("custom", defaultCascadeDeleteCli),
                paseoAgentIds: selectedAgents.map((agent) => agent.id),
              })
            }
          />
        </View>
      ) : null}
      {agents.length === 0 ? (
        <EmptyBanner theme={theme}>没有符合条件的 Paseo 会话</EmptyBanner>
      ) : grouped ? (
        inventory.paseoRootTrees.map((tree) => {
          const treeAgents = agents.filter((agent) =>
            tree.agents.some((item) => item.id === agent.id),
          );
          return treeAgents.length > 0 ? (
            <SectionCard
              key={tree.rootAgentId}
              theme={theme}
              title={tree.title ?? "未命名主控会话"}
              subtitle={`共 ${tree.agents.length} 个子会话 · ${tree.archivedChildCount} 个已归档 · 底层 ${formatBytes(tree.cliBytes)}`}
              trailing={
                <ActionButton
                  theme={theme}
                  label="清理此树已归档"
                  onPress={() =>
                    onCleanup({
                      ...presetRequest("paseo_tree", defaultCascadeDeleteCli),
                      rootAgentId: tree.rootAgentId,
                    })
                  }
                />
              }
            >
              <View style={{ gap: 8 }}>
                {treeAgents.map((agent) => (
                  <AgentRow
                    key={agent.id}
                    theme={theme}
                    agent={agent}
                    selected={selected.includes(agent.id)}
                    protectedItem={agent.protected}
                    onSelect={() =>
                      canSelectProtectedItem(agent.protected) &&
                      setSelected((value) =>
                        value.includes(agent.id)
                          ? value.filter((id) => id !== agent.id)
                          : [...value, agent.id],
                      )
                    }
                    onOpen={
                      typeof navigation?.openAgent === "function"
                        ? () => navigation.openAgent({ agentId: agent.id })
                        : undefined
                    }
                    onAction={(name) => runAction(agent, name)}
                    actionPending={
                      actionMutation.isPending
                    }
                    onDelete={() =>
                      onCleanup({
                        ...presetRequest("custom", defaultCascadeDeleteCli),
                        paseoAgentIds: [agent.id],
                      })
                    }
                  />
                ))}
              </View>
            </SectionCard>
          ) : null;
        })
      ) : (
        agents.map((agent) => (
          <AgentRow
            key={agent.id}
            theme={theme}
            agent={agent}
            selected={selected.includes(agent.id)}
            protectedItem={agent.protected}
            onSelect={() =>
              canSelectProtectedItem(agent.protected) &&
              setSelected((value) =>
                value.includes(agent.id)
                  ? value.filter((id) => id !== agent.id)
                  : [...value, agent.id],
              )
            }
            onOpen={
              typeof navigation?.openAgent === "function"
                ? () => navigation.openAgent({ agentId: agent.id })
                : undefined
            }
            onAction={(name) => runAction(agent, name)}
            actionPending={
              actionMutation.isPending
            }
            onDelete={() =>
              onCleanup({
                ...presetRequest("custom", defaultCascadeDeleteCli),
                paseoAgentIds: [agent.id],
              })
            }
          />
        ))
      )}
    </View>
  );
}

function AgentRow({
  theme,
  agent,
  selected,
  protectedItem,
  onSelect,
  onOpen,
  onAction,
  onDelete,
  actionPending,
}: {
  theme: DesignTheme;
  agent: PaseoAgent;
  selected: boolean;
  protectedItem: boolean;
  onSelect(): void;
  onOpen?: () => void;
  onAction(name: "stop" | "archive"): void;
  onDelete(): void;
  actionPending: boolean;
}) {
  const active = agent.protected && !agent.archivedAt;
  return (
    <View
      style={[
        styles.section,
        {
          padding: 10,
          marginBottom: 0,
          backgroundColor: theme.colors.surface0,
        },
      ]}
    >
      <View style={styles.rowBetween}>
        <View style={[styles.row, styles.flex]}>
          <Pressable
            accessibilityRole="checkbox"
            accessibilityState={{ checked: selected }}
            disabled={protectedItem}
            onPress={onSelect}
          >
            <Icon
              name={selected ? "CheckSquare" : "Square"}
              size={18}
              color={theme.colors.accent}
            />
          </Pressable>
          <ProviderIcon
            provider={agent.provider ?? ""}
            size={20}
            color={theme.colors.foreground}
          />
          <View style={styles.flex}>
            <Text style={{ color: theme.colors.foreground, fontSize: theme.fontSize?.base ?? 14, fontWeight: "600" }}>
              {agent.title ?? "未命名会话"}
            </Text>
            <Text
              style={{
                color: theme.colors.foregroundMuted,
                fontSize: theme.fontSize?.sm ?? 12,
              }}
            >
              {agent.projectName ?? "未命名项目"}
              {agent.branch ? ` · ${agent.branch}` : ""} ·{" "}
              {formatRelativeTimeZh(
                agent.updatedAt ?? agent.lastActivityAt ?? "",
              )}
            </Text>
          </View>
        </View>
        {protectedItem ? (
          <ProtectedBadge
            theme={theme}
            reason={protectionReasonSummary(agent.protectionReasons)}
          />
        ) : (
          <Text style={{ color: theme.colors.foregroundMuted, fontSize: theme.fontSize?.base ?? 14 }}>
            {formatBytes(agent.bytes)}
          </Text>
        )}
      </View>
      <View style={[styles.row, { marginTop: 8, flexWrap: "wrap" }]}>
        {onOpen ? (
          <ActionButton
            theme={theme}
            label="打开"
            icon="ExternalLink"
            onPress={onOpen}
          />
        ) : null}
        {active ? (
          <>
            <ActionButton
              theme={theme}
              label="停止"
              tone="neutral"
              disabled={actionPending}
              onPress={() => onAction("stop")}
            />
            <ActionButton
              theme={theme}
              label="归档"
              tone="neutral"
              disabled={actionPending}
              onPress={() => onAction("archive")}
            />
          </>
        ) : protectedItem ? null : (
          <ActionButton
            theme={theme}
            label="彻底删除"
            tone="danger"
            disabled={actionPending}
            onPress={onDelete}
          />
        )}
      </View>
    </View>
  );
}
