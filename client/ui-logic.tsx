import type { CleanupRequest } from "../shared/session-contracts";

export function oneClickCleanupPreset(
  includeJunkInOneClick: boolean,
): "archived_paseo" | "all_cleanable" {
  return includeJunkInOneClick ? "all_cleanable" : "archived_paseo";
}

export function cliSelectionKey(provider: string, sessionId: string): string {
  return `${provider}:${sessionId}`;
}

export function filterSelectionKeys(
  selected: string[],
  visibleKeys: Set<string>,
): string[] {
  return selected.filter((key) => visibleKeys.has(key));
}

export function uniqueProtectionLabels(labels: string[]): string[] {
  return [...new Set(labels)];
}

export function canSelectProtectedItem(protectedItem: boolean): boolean {
  return !protectedItem;
}

export function resolveEffectiveCascade(
  open: boolean,
  request: CleanupRequest | null | undefined,
  cascadeOverride: { request: CleanupRequest; value: boolean } | null,
): boolean {
  return open && request && cascadeOverride?.request === request
    ? cascadeOverride.value
    : Boolean(request?.cascadeDeleteCli);
}
