import type { CleanupRequest } from "../shared/session-contracts";

type StorageSegment = { bytes: number };

export function withAlpha(color: string, alpha: number): string {
  const safeAlpha = Number.isFinite(alpha) ? Math.max(0, Math.min(1, alpha)) : 0;
  if (safeAlpha <= 0) return "transparent";

  const value = color.trim();
  const hexMatch = value.match(/^#([\da-f]{3,4}|[\da-f]{6}|[\da-f]{8})$/i);
  if (hexMatch) {
    const hex = hexMatch[1];
    const expanded = hex.length <= 4
      ? hex.split("").map((part) => part + part).join("")
      : hex;
    const channels = [0, 2, 4].map((offset) => Number.parseInt(expanded.slice(offset, offset + 2), 16));
    const originalAlpha = expanded.length === 8 ? Number.parseInt(expanded.slice(6, 8), 16) / 255 : 1;
    return `rgba(${channels.join(", ")}, ${originalAlpha * safeAlpha})`;
  }

  const rgbMatch = value.match(/^rgba?\(\s*([\d.]+)\s*,\s*([\d.]+)\s*,\s*([\d.]+)(?:\s*,\s*([\d.]+))?\s*\)$/i);
  if (rgbMatch) {
    const channels = rgbMatch.slice(1, 4).map(Number);
    const originalAlpha = rgbMatch[4] === undefined ? 1 : Number(rgbMatch[4]);
    if (channels.every((channel) => Number.isFinite(channel)) && Number.isFinite(originalAlpha)) {
      return `rgba(${channels.join(", ")}, ${Math.max(0, Math.min(1, originalAlpha)) * safeAlpha})`;
    }
  }

  return safeAlpha < 0.5 ? "transparent" : value;
}

export function normalizeStorageSegments<T extends StorageSegment>(segments: T[]): Array<T & { bytes: number }> {
  return segments
    .map((segment) => ({ ...segment, bytes: Number.isFinite(segment.bytes) ? Math.max(0, segment.bytes) : 0 }))
    .filter((segment) => segment.bytes > 0);
}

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

export function sourceClientLabel(sourceClient?: string): string | undefined {
  if (sourceClient === undefined) return undefined;
  const value = sourceClient.trim();
  if (/paseo.*(?:已删|orphan)/i.test(value)) return "Paseo 已删";
  if (/codex.*(?:desktop|桌面)/i.test(value)) return "Codex 桌面端";
  if (/vscode|ide|cursor|windsurf/i.test(value)) return "VS Code / IDE";
  if (/disk|孤儿|无索引/i.test(value)) return "磁盘孤儿残留";
  return value;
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
