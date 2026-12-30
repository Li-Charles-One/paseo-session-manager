import { useEffect, useMemo, useState } from "react";
import { Pressable, Text, View } from "react-native";
import { z } from "zod";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useRpc } from "@getpaseo/plugin/client";
import { Icon, Modal, ScrollView, useToast } from "@getpaseo/plugin/client/ui";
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
import { ActionButton, HairlineDivider, SurfacePanel, TABULAR_NUMS, styles, withAlpha } from "./design";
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

export function CleanupModal({ open, onOpenChange, theme, hostId, request, inventory, onCompleted }: CleanupModalProps) {
  const preview = useRpc(previewCleanupRpc);
  const execute = useRpc(executeCleanupRpc);
  const queryClient = useQueryClient();
  const toast = useToast();
  const [cascadeOverride, setCascadeOverride] = useState<{ request: CleanupRequest; value: boolean } | null>(null);
  const [showDetails, setShowDetails] = useState(false);
  const [result, setResult] = useState<CleanupResult | null>(null);
  const [activeRequest, setActiveRequest] = useState<CleanupRequest>(request);
  const effectiveCascade = open && cascadeOverride?.request === activeRequest ? cascadeOverride.value : Boolean(activeRequest?.cascadeDeleteCli);
  const currentRequest = useMemo(() => ({ ...activeRequest, cascadeDeleteCli: effectiveCascade }), [activeRequest, effectiveCascade]);
  const previewQuery = useQuery<CleanupPreview>({ queryKey: ["session-manager", "preview", hostId, currentRequest], queryFn: () => preview(currentRequest), enabled: open && !result, refetchInterval: false, staleTime: 0, gcTime: 0 });
  const mutation = useMutation({
    mutationFn: () => execute({ ...currentRequest, confirm: true }),
    onSuccess: (value) => {
      setResult(value);
      queryClient.removeQueries({ queryKey: ["session-manager", "preview", hostId] });
      void queryClient.invalidateQueries({ queryKey: ["session-manager", "inventory", hostId] });
      onCompleted?.();
    },
    onError: (error) => toast.error(error instanceof Error ? error.message : "清理失败，请重试"),
  });
  const resetMutation = mutation.reset;
  useEffect(() => {
    if (!open) {
      setCascadeOverride(null);
      resetMutation();
      return;
    }
    setShowDetails(false);
    setActiveRequest(request);
    setResult(null);
    resetMutation();
  }, [open, request, resetMutation]);

  const previewValue = previewQuery.data;
  const targetItems = [...(previewValue?.paseoTargets ?? []), ...(previewValue?.cliTargets ?? [])];
  const hiddenCount = Math.max(0, targetItems.length - 30);
  const protectedReasons = [...new Set(previewValue?.protectedSkipped.flatMap((item) => item.protectionReasons.map(protectionReasonLabelZh)) ?? [])].slice(0, 5);
  const protectedCount = previewValue?.protectedSkipped.length ?? inventory?.summary.activePaseoCount ?? 0;
  const isCliOnly = request.preset === "cli_junk" || (request.preset === "custom" && (request.cliTargets?.length ?? 0) > 0 && (request.paseoAgentIds?.length ?? 0) === 0);

  return <Modal title={result ? "清理回执" : "确认彻底清理"} open={open} onOpenChange={(nextOpen) => { if (!nextOpen && result) onCompleted?.(); onOpenChange(nextOpen); }}>
    <Modal.Content>
      {result ? <ReceiptView theme={theme} result={result} cascadeDeleteCli={activeRequest.cascadeDeleteCli} onDone={() => onOpenChange(false)} onRetry={(retryRequest) => { setActiveRequest(retryRequest); setResult(null); resetMutation(); }} /> : <View style={{ gap: 12 }}>
        <SurfacePanel theme={theme} padding={16}>
          <Text style={{ color: theme.colors.foregroundMuted, fontSize: theme.fontSize?.sm ?? 12, fontWeight: "600" }}>预计释放</Text>
          {previewQuery.isLoading ? <Text style={{ color: theme.colors.foregroundMuted, fontSize: theme.fontSize?.base ?? 14, marginTop: 6 }}>正在计算安全清单…</Text> : previewQuery.isError ? <Text style={{ color: theme.colors.statusDanger, fontSize: theme.fontSize?.base ?? 14, marginTop: 6 }}>暂时无法生成清单，请关闭后重试。</Text> : <>
            <Text style={[TABULAR_NUMS, { color: theme.colors.statusWarning, fontSize: theme.fontSize?.["2xl"] ?? 26, fontWeight: "700", marginTop: 4 }]}>{formatBytes(previewValue?.estimatedReclaimBytes ?? 0)}</Text>
            <Text style={{ color: theme.colors.foreground, fontSize: theme.fontSize?.sm ?? 12, marginTop: 4 }}>Paseo {previewValue?.paseoTargets.length ?? 0} 条 · 底层 CLI {previewValue?.cliTargets.length ?? 0} 条</Text>
          </>}
          <View style={{ marginVertical: 10 }}><HairlineDivider theme={theme} inset={0} /></View>
          <View style={[styles.row, { marginTop: 12 }]}>
            <Icon name="Lock" size={16} color={theme.colors.statusSuccess} />
            <Text style={{ color: theme.colors.statusSuccess, flex: 1, fontSize: theme.fontSize?.sm ?? 12 }}>已自动保护 {protectedCount} 条（运行中、未归档与当前会话绝不触碰）{protectedReasons.length > 0 ? ` · ${protectedReasons.join("、")}` : ""}</Text>
          </View>
        </SurfacePanel>
        <SurfacePanel theme={theme} padding={16}>
          {!isCliOnly ? <>
            <Pressable accessibilityRole="switch" accessibilityState={{ checked: effectiveCascade }} disabled={mutation.isPending} onPress={() => setCascadeOverride({ request, value: !effectiveCascade })} style={styles.rowBetween}>
              <View style={styles.flex}><Text style={{ color: theme.colors.foreground, fontSize: theme.fontSize?.base ?? 14 }}>联动删除底层文件</Text><Text style={{ color: theme.colors.foregroundMuted, fontSize: theme.fontSize?.sm ?? 12, marginTop: 3 }}>同步清理对应 CLI 与原生子会话</Text></View>
              <View style={{ backgroundColor: withAlpha(effectiveCascade ? theme.colors.accent : theme.colors.foregroundMuted, 0.12), borderRadius: 999, paddingHorizontal: 10, paddingVertical: 5 }}><Text style={{ color: effectiveCascade ? theme.colors.accent : theme.colors.foregroundMuted, fontSize: theme.fontSize?.sm ?? 12, fontWeight: "600" }}>{effectiveCascade ? "已开启" : "已关闭"}</Text></View>
            </Pressable>
            <View style={{ marginVertical: 10 }}><HairlineDivider theme={theme} inset={0} /></View>
          </> : null}
          <Pressable accessibilityRole="button" onPress={() => setShowDetails((value) => !value)} style={[styles.rowBetween, { paddingVertical: 4 }]}>
            <Text style={{ color: theme.colors.foreground, fontSize: theme.fontSize?.base ?? 14, fontWeight: "600" }}>待删明细</Text><View style={styles.row}><Text style={{ color: theme.colors.foregroundMuted, fontSize: theme.fontSize?.sm ?? 12 }}>{showDetails ? "收起" : "展开"}</Text><Icon name={showDetails ? "ChevronDown" : "ChevronRight"} size={15} color={theme.colors.foregroundMuted} /></View>
          </Pressable>
          {showDetails ? <View style={{ gap: 6, marginTop: 8 }}>{targetItems.slice(0, 30).map((item) => <Text key={`${item.kind}-${item.id}`} style={[TABULAR_NUMS, { color: theme.colors.foregroundMuted, fontSize: theme.fontSize?.sm ?? 12 }]}>{item.title ?? item.id} · {formatBytes(item.bytes)}</Text>)}{hiddenCount > 0 ? <Text style={{ color: theme.colors.foregroundMuted, fontSize: theme.fontSize?.sm ?? 12 }}>还有 {hiddenCount} 项</Text> : null}</View> : null}
        </SurfacePanel>
        {mutation.isError ? <Text style={{ color: theme.colors.statusDanger, fontSize: theme.fontSize?.sm ?? 12 }}>清理失败，请重试。原有会话不会因此被误删。</Text> : null}
        <View style={styles.rowBetween}><ActionButton theme={theme} label="取消" variant="ghost" onPress={() => onOpenChange(false)} /><ActionButton theme={theme} label={mutation.isPending ? "正在清理…" : "确认彻底清理"} variant="danger" disabled={mutation.isPending || previewQuery.isFetching || !previewValue || previewValue.totalTargetCount === 0} onPress={() => mutation.mutate()} /></View>
      </View>}
    </Modal.Content>
  </Modal>;
}

function ReceiptView({ theme, result, cascadeDeleteCli, onDone, onRetry }: { theme: DesignTheme; result: CleanupResult; cascadeDeleteCli: boolean; onDone(): void; onRetry(retryRequest: CleanupRequest): void }) {
  const failedPaseoAgentIds = result.failed.filter((item) => item.kind === "paseo_agent").map((item) => item.id);
  const failedCliTargets = result.failed.flatMap((item) => item.kind === "cli_session" && item.provider ? [{ provider: item.provider, sessionId: item.id }] : []);
  const retryable = failedPaseoAgentIds.length > 0 || failedCliTargets.length > 0;
  return <View style={{ gap: 12 }}><SurfacePanel theme={theme} padding={16}>
    <Text style={{ color: result.failed.length > 0 ? theme.colors.statusWarning : theme.colors.statusSuccess, fontSize: theme.fontSize?.lg ?? 16, fontWeight: "700" }}>{result.failed.length > 0 ? "清理部分完成" : "清理已完成"}</Text>
    <Text style={[TABULAR_NUMS, { color: theme.colors.statusSuccess, fontSize: theme.fontSize?.["2xl"] ?? 24, fontWeight: "700", marginTop: 6 }]}>{formatBytes(result.reclaimedBytes)}</Text>
    <Text style={{ color: theme.colors.foregroundMuted, fontSize: theme.fontSize?.sm ?? 12, marginTop: 4 }}>成功清理 Paseo {result.paseoDeletedCount} 条、底层 CLI {result.cliDeletedCount} 条</Text>
  </SurfacePanel>
  {result.failed.length > 0 ? <SurfacePanel theme={theme} padding={16}><Text style={{ color: theme.colors.statusDanger, fontSize: theme.fontSize?.base ?? 14, fontWeight: "600" }}>有几项没有清理</Text><ScrollView style={{ maxHeight: 180, marginTop: 8 }}>{result.failed.map((failure) => <Text key={`${failure.kind}-${failure.id}`} style={{ color: theme.colors.statusDanger, fontSize: theme.fontSize?.sm ?? 12, marginBottom: 6 }}>{failure.id}：{failure.error}</Text>)}</ScrollView></SurfacePanel> : null}
  <View style={styles.rowBetween}>
    <ActionButton theme={theme} label={result.failed.length > 0 ? "关闭" : "完成"} onPress={onDone} />
    {retryable ? <ActionButton theme={theme} label="重试失败项" variant="tinted" tone="danger" onPress={() => onRetry({ preset: "custom", cascadeDeleteCli, includeNativeSubagents: true, paseoAgentIds: failedPaseoAgentIds.length > 0 ? failedPaseoAgentIds : undefined, cliTargets: failedCliTargets.length > 0 ? failedCliTargets : undefined })} /> : null}
  </View></View>;
}

export function presetRequest(preset: CleanupPreset, cascadeDeleteCli = true): CleanupRequest {
  return { preset, cascadeDeleteCli, includeNativeSubagents: true };
}
