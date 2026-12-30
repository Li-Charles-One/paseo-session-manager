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
  type CleanupRequest,
  type CleanupPreset,
  type SessionInventorySnapshot,
} from "../shared/session-contracts";
import { ActionButton, HairlineDivider, SurfacePanel, TABULAR_NUMS, styles, withAlpha } from "./design";
import type { DesignTheme } from "./design";
import { useSessionTranslator } from "./messages";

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
  const { t } = useSessionTranslator();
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
    onError: (error) => toast.error(error instanceof Error ? error.message : t("cleanupFailed")),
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
  const protectedReasonLabel = (reason: string) => ({
    active_paseo_agent: t("reasonActivePaseo"),
    running_cli_session: t("reasonRunningCli"),
    current_caller_session: t("reasonCurrentCaller"),
    linked_to_active_paseo: t("reasonLinkedActive"),
    has_active_child_agent: t("reasonActiveChild"),
    active_process_detected: t("reasonActiveProcess"),
  }[reason] ?? reason);
  const protectedReasons = [...new Set(previewValue?.protectedSkipped.flatMap((item) => item.protectionReasons.map(protectedReasonLabel)) ?? [])].slice(0, 5);
  const protectedCount = previewValue?.protectedSkipped.length ?? inventory?.summary.activePaseoCount ?? 0;
  const isCliOnly = request.preset === "cli_junk" || (request.preset === "custom" && (request.cliTargets?.length ?? 0) > 0 && (request.paseoAgentIds?.length ?? 0) === 0);

  return <Modal title={result ? t("cleanupReceipt") : t("cleanupConfirm")} open={open} onOpenChange={(nextOpen) => { if (!nextOpen && result) onCompleted?.(); onOpenChange(nextOpen); }}>
    <Modal.Content>
      {result ? <ReceiptView theme={theme} result={result} cascadeDeleteCli={activeRequest.cascadeDeleteCli} onDone={() => onOpenChange(false)} onRetry={(retryRequest) => { setActiveRequest(retryRequest); setResult(null); resetMutation(); }} /> : <View style={{ gap: 12 }}>
        <SurfacePanel theme={theme} padding={16}>
          <Text style={{ color: theme.colors.foregroundMuted, fontSize: theme.fontSize?.sm ?? 12, fontWeight: "600" }}>{t("releaseSpace")}</Text>
          {previewQuery.isLoading ? <Text style={{ color: theme.colors.foregroundMuted, fontSize: theme.fontSize?.base ?? 14, marginTop: 6 }}>{t("calculating")}</Text> : previewQuery.isError ? <Text style={{ color: theme.colors.statusDanger, fontSize: theme.fontSize?.base ?? 14, marginTop: 6 }}>{t("previewFailed")}</Text> : <>
            <Text style={[TABULAR_NUMS, { color: theme.colors.statusWarning, fontSize: theme.fontSize?.["2xl"] ?? 26, fontWeight: "700", marginTop: 4 }]}>{formatBytes(previewValue?.estimatedReclaimBytes ?? 0)}</Text>
            <Text style={{ color: theme.colors.foreground, fontSize: theme.fontSize?.sm ?? 12, marginTop: 4 }}>{t("previewCounts", { paseo: previewValue?.paseoTargets.length ?? 0, cli: previewValue?.cliTargets.length ?? 0 })}</Text>
          </>}
          <View style={{ marginVertical: 10 }}><HairlineDivider theme={theme} inset={0} /></View>
          <View style={[styles.row, { marginTop: 12 }]}>
            <Icon name="Lock" size={16} color={theme.colors.statusSuccess} />
            <Text style={{ color: theme.colors.statusSuccess, flex: 1, fontSize: theme.fontSize?.sm ?? 12 }}>{t("protectedAuto", { count: protectedCount })}{protectedReasons.length > 0 ? ` · ${protectedReasons.join(", ")}` : ""}</Text>
          </View>
        </SurfacePanel>
        <SurfacePanel theme={theme} padding={16}>
          {!isCliOnly ? <>
            <Pressable accessibilityRole="switch" accessibilityState={{ checked: effectiveCascade }} disabled={mutation.isPending} onPress={() => setCascadeOverride({ request, value: !effectiveCascade })} style={styles.rowBetween}>
              <View style={styles.flex}><Text style={{ color: theme.colors.foreground, fontSize: theme.fontSize?.base ?? 14 }}>{t("cascadeFiles")}</Text><Text style={{ color: theme.colors.foregroundMuted, fontSize: theme.fontSize?.sm ?? 12, marginTop: 3 }}>{t("cascadeFilesHint")}</Text></View>
              <View style={{ backgroundColor: withAlpha(effectiveCascade ? theme.colors.accent : theme.colors.foregroundMuted, 0.12), borderRadius: 999, paddingHorizontal: 10, paddingVertical: 5 }}><Text style={{ color: effectiveCascade ? theme.colors.accent : theme.colors.foregroundMuted, fontSize: theme.fontSize?.sm ?? 12, fontWeight: "600" }}>{effectiveCascade ? t("enabled") : t("disabled")}</Text></View>
            </Pressable>
            <View style={{ marginVertical: 10 }}><HairlineDivider theme={theme} inset={0} /></View>
          </> : null}
          <Pressable accessibilityRole="button" onPress={() => setShowDetails((value) => !value)} style={[styles.rowBetween, { paddingVertical: 4 }]}>
            <Text style={{ color: theme.colors.foreground, fontSize: theme.fontSize?.base ?? 14, fontWeight: "600" }}>{t("details")}</Text><View style={styles.row}><Text style={{ color: theme.colors.foregroundMuted, fontSize: theme.fontSize?.sm ?? 12 }}>{showDetails ? t("collapse") : t("expand")}</Text><Icon name={showDetails ? "ChevronDown" : "ChevronRight"} size={15} color={theme.colors.foregroundMuted} /></View>
          </Pressable>
          {showDetails ? <View style={{ gap: 6, marginTop: 8 }}>{targetItems.slice(0, 30).map((item) => <Text key={`${item.kind}-${item.id}`} style={[TABULAR_NUMS, { color: theme.colors.foregroundMuted, fontSize: theme.fontSize?.sm ?? 12 }]}>{item.title ?? item.id} · {formatBytes(item.bytes)}</Text>)}{hiddenCount > 0 ? <Text style={{ color: theme.colors.foregroundMuted, fontSize: theme.fontSize?.sm ?? 12 }}>{t("moreItems", { count: hiddenCount })}</Text> : null}</View> : null}
        </SurfacePanel>
        {mutation.isError ? <Text style={{ color: theme.colors.statusDanger, fontSize: theme.fontSize?.sm ?? 12 }}>{t("cleanupFailed")}</Text> : null}
        <View style={styles.rowBetween}><ActionButton theme={theme} label={t("cancel")} variant="ghost" onPress={() => onOpenChange(false)} /><ActionButton theme={theme} label={mutation.isPending ? t("cleaning") : t("confirmCleanup")} variant="danger" disabled={mutation.isPending || previewQuery.isFetching || !previewValue || previewValue.totalTargetCount === 0} onPress={() => mutation.mutate()} /></View>
      </View>}
    </Modal.Content>
  </Modal>;
}

function ReceiptView({ theme, result, cascadeDeleteCli, onDone, onRetry }: { theme: DesignTheme; result: CleanupResult; cascadeDeleteCli: boolean; onDone(): void; onRetry(retryRequest: CleanupRequest): void }) {
  const { t } = useSessionTranslator();
  const failedPaseoAgentIds = result.failed.filter((item) => item.kind === "paseo_agent").map((item) => item.id);
  const failedCliTargets = result.failed.flatMap((item) => item.kind === "cli_session" && item.provider ? [{ provider: item.provider, sessionId: item.id }] : []);
  const retryable = failedPaseoAgentIds.length > 0 || failedCliTargets.length > 0;
  return <View style={{ gap: 12 }}><SurfacePanel theme={theme} padding={16}>
    <Text style={{ color: result.failed.length > 0 ? theme.colors.statusWarning : theme.colors.statusSuccess, fontSize: theme.fontSize?.lg ?? 16, fontWeight: "700" }}>{result.failed.length > 0 ? t("cleanupPartial") : t("cleanupComplete")}</Text>
    <Text style={[TABULAR_NUMS, { color: theme.colors.statusSuccess, fontSize: theme.fontSize?.["2xl"] ?? 24, fontWeight: "700", marginTop: 6 }]}>{formatBytes(result.reclaimedBytes)}</Text>
    <Text style={{ color: theme.colors.foregroundMuted, fontSize: theme.fontSize?.sm ?? 12, marginTop: 4 }}>{t("cleanupCounts", { paseo: result.paseoDeletedCount, cli: result.cliDeletedCount })}</Text>
  </SurfacePanel>
  {result.failed.length > 0 ? <SurfacePanel theme={theme} padding={16}><Text style={{ color: theme.colors.statusDanger, fontSize: theme.fontSize?.base ?? 14, fontWeight: "600" }}>{t("failedItems")}</Text><ScrollView style={{ maxHeight: 180, marginTop: 8 }}>{result.failed.map((failure) => <Text key={`${failure.kind}-${failure.id}`} style={{ color: theme.colors.statusDanger, fontSize: theme.fontSize?.sm ?? 12, marginBottom: 6 }}>{failure.id}: {failure.error}</Text>)}</ScrollView></SurfacePanel> : null}
  <View style={styles.rowBetween}>
    <ActionButton theme={theme} label={result.failed.length > 0 ? t("cancel") : t("done")} onPress={onDone} />
    {retryable ? <ActionButton theme={theme} label={t("retryFailed")} variant="tinted" tone="danger" onPress={() => onRetry({ preset: "custom", cascadeDeleteCli, includeNativeSubagents: true, paseoAgentIds: failedPaseoAgentIds.length > 0 ? failedPaseoAgentIds : undefined, cliTargets: failedCliTargets.length > 0 ? failedCliTargets : undefined })} /> : null}
  </View></View>;
}

export function presetRequest(preset: CleanupPreset, cascadeDeleteCli = true): CleanupRequest {
  return { preset, cascadeDeleteCli, includeNativeSubagents: true };
}
