import { useEffect, useMemo, useState } from "react";
import { Pressable, Text, View } from "react-native";
import { z } from "zod";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useRpc } from "@getpaseo/plugin/client";
import { Modal, ScrollView, useToast } from "@getpaseo/plugin/client/ui";
import {
  CleanupPreviewSchema,
  CleanupResultSchema,
  executeCleanupRpc,
  formatBytes,
  previewCleanupRpc,
  protectionReasonLabelZh,
  type CleanupRequest,
  type CleanupPreset,
  type SessionInventorySnapshot,
} from "../shared/session-contracts";
import { ActionButton, SectionCard, ToneBadge, styles } from "./design";
import type { DesignTheme } from "./design";

type CleanupPreview = z.infer<typeof CleanupPreviewSchema>;
type CleanupResult = z.infer<typeof CleanupResultSchema>;

export interface CleanupModalProps {
  open: boolean;
  onOpenChange(open: boolean): void;
  onCompleted?: () => void;
  theme: DesignTheme;
  hostId: string;
  request: CleanupRequest;
  inventory?: SessionInventorySnapshot;
}

export function CleanupModal({
  open,
  onOpenChange,
  theme,
  hostId,
  request,
  inventory,
  onCompleted,
}: CleanupModalProps) {
  const preview = useRpc(previewCleanupRpc);
  const execute = useRpc(executeCleanupRpc);
  const queryClient = useQueryClient();
  const toast = useToast();
  const [cascadeOverride, setCascadeOverride] = useState<{
    request: CleanupRequest;
    value: boolean;
  } | null>(null);
  const effectiveCascade =
    open && request && cascadeOverride?.request === request
      ? cascadeOverride.value
      : Boolean(request?.cascadeDeleteCli);
  const [showDetails, setShowDetails] = useState(false);
  const [result, setResult] = useState<CleanupResult | null>(null);
  const currentRequest = useMemo(
    () => ({
      ...request,
      cascadeDeleteCli: effectiveCascade,
    }),
    [request, effectiveCascade],
  );

  const previewQuery = useQuery<CleanupPreview>({
    queryKey: ["session-manager", "preview", hostId, currentRequest],
    queryFn: () => preview(currentRequest),
    enabled: open && !result,
    refetchInterval: false,
    staleTime: 0,
    gcTime: 0,
  });

  const mutation = useMutation({
    mutationFn: () => execute({ ...currentRequest, confirm: true }),
    onSuccess: (value) => {
      setResult(value);
      queryClient.removeQueries({
        queryKey: ["session-manager", "preview", hostId],
      });
      queryClient.invalidateQueries({
        queryKey: ["session-manager", "inventory", hostId],
      });
      onCompleted?.();
    },
    onError: (error) =>
      toast.error(error instanceof Error ? error.message : "清理失败，请重试"),
  });
  const resetMutation = mutation.reset;

  useEffect(() => {
    if (!open) {
      setCascadeOverride(null);
      resetMutation();
      return;
    }

    setShowDetails(false);
    setResult(null);
    resetMutation();
  }, [open, request, resetMutation]);

  const previewValue = previewQuery.data;
  const targetItems = [
    ...(previewValue?.paseoTargets ?? []),
    ...(previewValue?.cliTargets ?? []),
  ];
  const hiddenCount = Math.max(0, targetItems.length - 30);
  const protectedReasons = [
    ...new Set(
      previewValue?.protectedSkipped
        .flatMap((item) => item.protectionReasons.map(protectionReasonLabelZh)) ??
        [],
    ),
  ].slice(0, 5);
  const isCliOnly =
    request.preset === "cli_junk" ||
    (request.preset === "custom" &&
      (request.cliTargets?.length ?? 0) > 0 &&
      (request.paseoAgentIds?.length ?? 0) === 0);

  return (
    <Modal
      title={result ? "清理回执" : "确认彻底清理"}
      open={open}
      onOpenChange={(nextOpen) => {
        if (!nextOpen && result) onCompleted?.();
        onOpenChange(nextOpen);
      }}
    >
      <Modal.Content>
        {result ? (
          <ReceiptView
            theme={theme}
            result={result}
            onDone={() => onOpenChange(false)}
          />
        ) : (
          <>
            <SectionCard
              theme={theme}
              title="本次将彻底删除"
              subtitle="运行中和未归档会话会自动跳过，删除后不能恢复。"
            >
              {previewQuery.isLoading ? (
                <Text style={{ color: theme.colors.foregroundMuted, fontSize: theme.fontSize?.base ?? 14 }}>
                  正在计算安全清单…
                </Text>
              ) : previewQuery.isError ? (
                <Text style={{ color: theme.colors.statusDanger, fontSize: theme.fontSize?.base ?? 14 }}>
                  暂时无法生成清单，请关闭后重试。
                </Text>
              ) : (
                <>
                  <Text
                    style={{
                      color: theme.colors.statusWarning,
                      fontSize: theme.fontSize?.["2xl"] ?? 24,
                      fontWeight: "800",
                    }}
                  >
                    预计释放{" "}
                    {formatBytes(previewValue?.estimatedReclaimBytes ?? 0)}
                  </Text>
                  <Text style={{ color: theme.colors.foreground, fontSize: theme.fontSize?.base ?? 14 }}>
                    Paseo 会话 {previewValue?.paseoTargets.length ?? 0} 条 ·
                    底层 CLI {previewValue?.cliTargets.length ?? 0} 条
                  </Text>
                </>
              )}
            </SectionCard>
            <SectionCard
              theme={theme}
              title="已自动上锁保护（绝不触碰）"
              subtitle={`${previewValue?.protectedSkipped.length ?? inventory?.summary.activePaseoCount ?? 0} 条受到保护。`}
            >
              <ToneBadge theme={theme} tone="success">
                运行中、未归档和当前调用会话始终保留
              </ToneBadge>
              {protectedReasons.length > 0 ? (
                <Text style={{ color: theme.colors.foregroundMuted, fontSize: theme.fontSize?.base ?? 14 }}>
                  {protectedReasons.join("、")}
                </Text>
              ) : null}
            </SectionCard>
            {!isCliOnly ? (
              <SectionCard
                theme={theme}
                title="联动删除底层文件"
                subtitle="打开后会连同对应 CLI 会话与原生子会话一起清理。"
              >
                <Pressable
                  accessibilityRole="switch"
                  accessibilityState={{ checked: effectiveCascade }}
                  disabled={mutation.isPending}
                  onPress={() =>
                    setCascadeOverride({
                      request,
                      value: !effectiveCascade,
                    })
                  }
                  style={[styles.rowBetween, { paddingVertical: 4 }]}
                >
                  <Text style={{ color: theme.colors.foreground, fontSize: theme.fontSize?.base ?? 14 }}>
                    {effectiveCascade ? "已开启同步删除" : "仅清理 Paseo 记录"}
                  </Text>
                  <ToneBadge
                    theme={theme}
                    tone={effectiveCascade ? "accent" : "neutral"}
                  >
                    {effectiveCascade ? "开" : "关"}
                  </ToneBadge>
                </Pressable>
              </SectionCard>
            ) : null}
            <SectionCard
              theme={theme}
              title="待删明细"
              subtitle="确认前可展开核对将要删除的项目。"
            >
              <Pressable
                accessibilityRole="button"
                onPress={() => setShowDetails((value) => !value)}
              >
                <Text style={{ color: theme.colors.accent, fontSize: theme.fontSize?.base ?? 14 }}>
                  {showDetails ? "收起待删明细" : "展开待删明细"}
                </Text>
              </Pressable>
              {showDetails ? (
                <View style={{ gap: 6 }}>
                  {targetItems.slice(0, 30).map((item) => (
                    <Text
                      key={`${item.kind}-${item.id}`}
                      style={{ color: theme.colors.foregroundMuted }}
                    >
                      • {item.title ?? item.id} · {formatBytes(item.bytes)}
                    </Text>
                  ))}
                  {hiddenCount > 0 ? (
                    <Text style={{ color: theme.colors.foregroundMuted, fontSize: theme.fontSize?.base ?? 14 }}>
                      还有 {hiddenCount} 项
                    </Text>
                  ) : null}
                </View>
              ) : null}
            </SectionCard>
            {mutation.isError ? (
              <Text style={{ color: theme.colors.statusDanger, fontSize: theme.fontSize?.base ?? 14 }}>
                清理失败，请重试。原有会话不会因此被误删。
              </Text>
            ) : null}
            <View style={styles.rowBetween}>
              <ActionButton
                theme={theme}
                label="取消"
                tone="neutral"
                onPress={() => onOpenChange(false)}
              />
              <ActionButton
                theme={theme}
                label={mutation.isPending ? "正在清理…" : "确认彻底清理"}
                tone="danger"
                disabled={
                  mutation.isPending ||
                  previewQuery.isFetching ||
                  !previewValue ||
                  previewValue.totalTargetCount === 0
                }
                onPress={() => mutation.mutate()}
              />
            </View>
          </>
        )}
      </Modal.Content>
    </Modal>
  );
}

function ReceiptView({
  theme,
  result,
  onDone,
}: {
  theme: DesignTheme;
  result: CleanupResult;
  onDone(): void;
}) {
  return (
    <View style={{ gap: 12 }}>
      <SectionCard
        theme={theme}
        title="清理已完成"
        subtitle={`实际释放 ${formatBytes(result.reclaimedBytes)}`}
      >
        <Text
          style={{
            color: theme.colors.statusSuccess,
            fontSize: theme.fontSize?.lg ?? 16,
          }}
        >
          成功清理 Paseo {result.paseoDeletedCount} 条、底层 CLI{" "}
          {result.cliDeletedCount} 条
        </Text>
      </SectionCard>
      {result.failed.length > 0 ? (
        <SectionCard
          theme={theme}
          title="有几项没有清理"
          subtitle="这些项目仍然保留，方便你稍后处理。"
        >
          <ScrollView style={{ maxHeight: 180 }}>
            {result.failed.map((failure) => (
              <Text
                key={`${failure.kind}-${failure.id}`}
                style={{ color: theme.colors.statusDanger, fontSize: theme.fontSize?.base ?? 14, marginBottom: 6 }}
              >
                • {failure.id}：{failure.error}
              </Text>
            ))}
          </ScrollView>
        </SectionCard>
      ) : null}
      <ActionButton theme={theme} label="完成" onPress={onDone} />
    </View>
  );
}

export function presetRequest(
  preset: CleanupPreset,
  cascadeDeleteCli = true,
): CleanupRequest {
  return { preset, cascadeDeleteCli, includeNativeSubagents: true };
}
