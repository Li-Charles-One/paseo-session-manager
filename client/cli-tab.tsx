import { useEffect, useMemo, useState } from "react";
import { Pressable, Text, View } from "react-native";
import type { PluginHostProps } from "@getpaseo/plugin/client";
import { useRpc } from "@getpaseo/plugin/client";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import {
  copyText,
  ProviderIcon,
  TextInput,
  useToast,
} from "@getpaseo/plugin/client/ui";
import {
  cliSessionActionRpc,
  cliProviderLabel,
  formatRelativeTimeZh,
  type CliProviderId,
  type CliSession,
  type SessionInventorySnapshot,
  isCleanableJunkCliCategory,
} from "../shared/session-contracts";
import {
  ActionButton,
  EmptyBanner,
  FilterChip,
  plainCategoryLabel,
  ProtectedBadge,
  SectionCard,
  shortPath,
  styles,
  ToneBadge,
  formatBytes,
  protectionReasonSummary,
} from "./design";
import { presetRequest, type CleanupModalProps } from "./cleanup-modal";
import type { DesignTheme } from "./design";
import {
  canSelectProtectedItem,
  cliSelectionKey,
  filterSelectionKeys,
} from "./ui-logic";

interface CliTabProps extends Pick<PluginHostProps, "theme" | "layout"> {
  inventory: SessionInventorySnapshot;
  hostId: string;
  selectionResetToken?: number;
  onCleanup(request: CleanupModalProps["request"]): void;
  initialProvider?: CliProviderId;
}

const providers: CliProviderId[] = [
  "antigravity",
  "codex",
  "opencode",
  "claude",
];

export function CliTab({
  theme,
  layout,
  inventory,
  hostId,
  selectionResetToken = 0,
  onCleanup,
  initialProvider,
}: CliTabProps) {
  const [provider, setProvider] = useState<CliProviderId | "all">(
    initialProvider ?? "all",
  );
  const [kind, setKind] = useState<
    "all" | "cleanable" | "junk" | "standalone" | "protected"
  >("all");
  const [search, setSearch] = useState("");
  const [selected, setSelected] = useState<string[]>([]);
  const action = useRpc(cliSessionActionRpc);
  const queryClient = useQueryClient();
  const toast = useToast();
  const sessions = useMemo(
    () =>
      inventory.cliSessions.filter((session) => {
        const matchesProvider =
          provider === "all" || session.provider === provider;
        const matchesKind =
          kind === "all" ||
          (kind === "protected"
            ? session.protected
            : kind === "cleanable"
              ? !session.protected &&
                (session.category === "paseo_archived" ||
                  isCleanableJunkCliCategory(session.category))
              : kind === "junk"
                ? !session.protected && isCleanableJunkCliCategory(session.category)
                : session.category === "standalone_cli" ||
                  session.category === "auto_review" ||
                  session.category === "paseo_orphan");
        const haystack =
          `${session.title ?? ""} ${session.id} ${session.cwd ?? ""}`.toLowerCase();
        return (
          matchesProvider &&
          matchesKind &&
          haystack.includes(search.toLowerCase())
        );
      }),
    [inventory.cliSessions, provider, kind, search],
  );
  const actionMutation = useMutation({
    mutationFn: ({
      session,
      actionName,
    }: {
      session: CliSession;
      actionName: "delete" | "archive" | "unarchive" | "compact";
    }) =>
      action({
        provider: session.provider,
        sessionId: session.id,
        action: actionName,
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
  const visibleSelectionKeys = useMemo(
    () =>
      new Set(
        sessions
          .filter((session) => canSelectProtectedItem(session.protected))
          .map((session) => cliSelectionKey(session.provider, session.id)),
      ),
    [sessions],
  );
  useEffect(() => {
    setSelected((current) => filterSelectionKeys(current, visibleSelectionKeys));
  }, [visibleSelectionKeys]);
  useEffect(() => {
    if (selectionResetToken > 0) setSelected([]);
  }, [selectionResetToken]);
  const runAction = (
    session: CliSession,
    actionName: "delete" | "archive" | "unarchive" | "compact",
  ) => {
    actionMutation.mutate({ session, actionName });
  };
  const selectedSessions = sessions.filter((session) =>
    selected.includes(cliSelectionKey(session.provider, session.id)),
  );
  return (
    <View style={[{ gap: 12 }, layout.compact ? { gap: 8 } : null]}>
      <View style={[styles.row, { flexWrap: "wrap" }]}>
        <FilterChip
          theme={theme}
          label="全部"
          active={provider === "all"}
          onPress={() => setProvider("all")}
        />
        {providers.map((item) => {
          const summary = inventory.providers.find(
            (value) => value.provider === item,
          );
          return (
            <FilterChip
              key={item}
              theme={theme}
              label={`${cliProviderLabel(item)} · ${summary?.totalCount ?? 0} · ${formatBytes(summary?.totalBytes ?? 0)}`}
              active={provider === item}
              onPress={() => setProvider(item)}
            />
          );
        })}
      </View>
      <View style={[styles.row, { flexWrap: "wrap" }]}>
        {(["all", "cleanable", "junk", "standalone", "protected"] as const).map(
          (item) => (
            <FilterChip
              key={item}
              theme={theme}
              label={
                {
                  all: "全部",
                  cleanable: "可安全清理",
                  junk: "无用残留",
                  standalone: "独立会话",
                  protected: "已保护",
                }[item]
              }
              active={kind === item}
              onPress={() => setKind(item)}
            />
          ),
        )}
      </View>
      <TextInput
        value={search}
        onChangeText={setSearch}
        placeholder="搜索标题、ID 或目录"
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
      {selectedSessions.length > 0 ? (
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
          <Text style={{ color: theme.colors.foreground }}>
            已选 {selectedSessions.length} 项
          </Text>
          <ActionButton
            theme={theme}
            label="批量彻底删除"
            tone="danger"
            disabled={selectedSessions.length === 0}
            onPress={() => {
              if (selectedSessions.length === 0) return;
              onCleanup({
                ...presetRequest("custom"),
                cliTargets: selectedSessions.map((item) => ({
                  provider: item.provider,
                  sessionId: item.id,
                })),
              });
            }}
          />
        </View>
      ) : null}
      {sessions.length === 0 ? (
        <EmptyBanner theme={theme}>没有符合条件的底层 CLI 会话</EmptyBanner>
      ) : (
        <SectionCard
          theme={theme}
          title={`${sessions.length} 个底层 CLI 会话`}
          subtitle="受保护项目会显示原因，并且不会出现删除按钮。"
        >
          <View style={{ gap: 8 }}>
            {sessions.map((session) => (
              <CliRow
                key={`${session.provider}-${session.id}`}
                theme={theme}
                session={session}
                selected={selected.includes(
                  cliSelectionKey(session.provider, session.id),
                )}
                protectedItem={session.protected}
                onSelect={() =>
                  canSelectProtectedItem(session.protected) &&
                  setSelected((value) => {
                    const key = cliSelectionKey(session.provider, session.id);
                    return value.includes(key)
                      ? value.filter((id) => id !== key)
                      : [...value, key];
                  })
                }
                onDelete={() =>
                  onCleanup({
                    ...presetRequest("custom"),
                    cliTargets: [
                      { provider: session.provider, sessionId: session.id },
                    ],
                  })
                }
                onAction={(name) => runAction(session, name)}
                actionPending={
                  actionMutation.isPending
                }
              />
            ))}
          </View>
        </SectionCard>
      )}
    </View>
  );
}

function CliRow({
  theme,
  session,
  selected,
  protectedItem,
  onSelect,
  onDelete,
  onAction,
  actionPending,
}: {
  theme: DesignTheme;
  session: CliSession;
  selected: boolean;
  protectedItem: boolean;
  onSelect(): void;
  onDelete(): void;
  onAction(name: "delete" | "archive" | "unarchive" | "compact"): void;
  actionPending: boolean;
}) {
  const toast = useToast();
  const relation = plainCategoryLabel(session.category);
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
          <Text style={{ color: theme.colors.accent, fontSize: theme.fontSize?.base ?? 14 }}>
              {selected ? "☑" : "☐"}
            </Text>
          </Pressable>
          <ProviderIcon
            provider={session.provider}
            size={20}
            color={theme.colors.foreground}
          />
          <View style={styles.flex}>
            <Text style={{ color: theme.colors.foreground, fontSize: theme.fontSize?.base ?? 14, fontWeight: "600" }}>
              {session.title ?? session.id.slice(0, 12)}
            </Text>
            <View style={[styles.row, { flexWrap: "wrap" }]}>
              {protectedItem ? (
                <ProtectedBadge
                  theme={theme}
                  reason={protectionReasonSummary(session.protectionReasons)}
                />
              ) : (
                <ToneBadge
                  theme={theme}
                  tone={
                    session.category === "standalone_cli" ? "neutral" : "accent"
                  }
                >
                  {relation}
                </ToneBadge>
              )}
              <Text
                style={{
                  color: theme.colors.foregroundMuted,
                  fontSize: theme.fontSize?.sm ?? 12,
                }}
              >
                {formatBytes(session.bytes)} ·{" "}
                {formatRelativeTimeZh(session.updatedAt ?? "")} ·{" "}
                {shortPath(session.cwd)}
              </Text>
            </View>
          </View>
        </View>
        <Pressable
          accessibilityRole="button"
          onPress={() =>
            void copyText(session.id)
              .then(() => toast.show("已复制会话 ID"))
              .catch(() => toast.error("复制失败"))
          }
        >
          <Text
            style={{
              color: theme.colors.accent,
              fontSize: theme.fontSize?.sm ?? 12,
            }}
          >
            复制 ID
          </Text>
        </Pressable>
      </View>
      <View style={[styles.row, { marginTop: 8, flexWrap: "wrap" }]}>
        {protectedItem ? null : (
          <ActionButton
            theme={theme}
            label="彻底删除"
            tone="danger"
            disabled={actionPending}
            onPress={onDelete}
          />
        )}
        {session.provider === "antigravity" &&
        session.bytes >= 5 * 1024 * 1024 &&
        session.category !== "orphan_files" &&
        session.metadata?.diskOnly !== true &&
        !protectedItem ? (
          <ActionButton
            theme={theme}
            label="瘦身"
            tone="neutral"
            disabled={actionPending}
            onPress={() => onAction("compact")}
          />
        ) : null}
        {session.provider === "codex" &&
        session.category === "standalone_cli" &&
        !protectedItem ? (
          <ActionButton
            theme={theme}
            label={session.archived ? "取消归档" : "归档"}
            tone="neutral"
            disabled={actionPending}
            onPress={() => onAction(session.archived ? "unarchive" : "archive")}
          />
        ) : null}
      </View>
    </View>
  );
}
