import type { ReactNode } from "react";
import { Pressable, StyleSheet, Text, View } from "react-native";
import type { PluginTheme } from "@getpaseo/plugin";
import { Icon } from "@getpaseo/plugin/client/ui";
import {
  cliCategoryLabelZh,
  formatBytes,
  protectionReasonLabelZh,
  type CliSessionCategory,
  type ProtectionReason,
} from "../shared/session-contracts";
import { normalizeStorageSegments, uniqueProtectionLabels, withAlpha } from "./ui-logic";
export { withAlpha } from "./ui-logic";

export type DesignTheme = PluginTheme;

export const UI_SPACE = { xs: 4, sm: 8, md: 12, lg: 16, xl: 20, xxl: 24 } as const;
export const UI_RADIUS = { sm: 8, md: 10, lg: 14, xl: 16, pill: 999 } as const;
export const TABULAR_NUMS = { fontVariant: ["tabular-nums"] as ("tabular-nums")[] };

export function semanticColor(
  theme: DesignTheme,
  tone: "neutral" | "success" | "warning" | "danger" | "accent",
) {
  if (tone === "success") return theme.colors.statusSuccess;
  if (tone === "warning") return theme.colors.statusWarning;
  if (tone === "danger") return theme.colors.statusDanger;
  if (tone === "accent") return theme.colors.accent;
  return theme.colors.foregroundMuted;
}

export function plainCategoryLabel(category: CliSessionCategory): string {
  const labels: Record<string, string> = {
    empty_shell: "空会话壳",
    title_helper: "自动命名助手",
    ghost_record: "无文件残余",
    standalone_cli: "独立命令行",
    auto_review: "自动审核",
    native_subagent: "原生子会话",
    paseo_orphan: "Paseo 已删残留",
    orphan_files: "无索引磁盘残留",
  };
  return labels[category] ?? cliCategoryLabelZh(category);
}

export function SectionEyebrow({
  theme,
  title,
  trailing,
}: {
  theme: DesignTheme;
  title: string;
  trailing?: ReactNode;
}) {
  return (
    <View style={[styles.rowBetween, { marginBottom: UI_SPACE.sm }]}>
      <Text
        style={{
          color: theme.colors.foregroundMuted,
          fontSize: theme.fontSize?.sm ?? 12,
          fontWeight: "600",
          letterSpacing: 0.2,
        }}
      >
        {title}
      </Text>
      {trailing}
    </View>
  );
}

export function SurfacePanel({
  theme,
  children,
  padding = 0,
}: {
  theme: DesignTheme;
  children: ReactNode;
  padding?: number;
}) {
  return (
    <View
      style={{
        backgroundColor: theme.colors.surface1,
        borderColor: withAlpha(theme.colors.border, 0.7),
        borderRadius: UI_RADIUS.lg,
        borderWidth: 1,
        overflow: "hidden",
        padding,
      }}
    >
      {children}
    </View>
  );
}

export function HairlineDivider({ theme, inset = UI_SPACE.lg }: { theme: DesignTheme; inset?: number }) {
  return <View style={{ height: 1, backgroundColor: withAlpha(theme.colors.border, 0.55), marginLeft: inset }} />;
}

export function SegmentedTabs({
  theme,
  items,
  value,
  onChange,
  compact = false,
}: {
  theme: DesignTheme;
  items: Array<{ id: string; label: string; count?: number }>;
  value: string;
  onChange(value: string): void;
  compact?: boolean;
}) {
  return (
    <View
      style={{
        backgroundColor: theme.colors.surface1,
        borderColor: withAlpha(theme.colors.border, 0.7),
        borderRadius: 12,
        borderWidth: 1,
        flexDirection: "row",
        gap: 4,
        padding: 4,
      }}
    >
      {items.map((item) => {
        const active = item.id === value;
        return (
          <Pressable
            key={item.id}
            accessibilityRole="tab"
            accessibilityState={{ selected: active }}
            onPress={() => onChange(item.id)}
            style={{
              alignItems: "center",
              backgroundColor: active ? theme.colors.surface2 : withAlpha(theme.colors.surface1, 0),
              borderRadius: 8,
              flex: 1,
              flexDirection: "row",
              gap: compact ? 2 : 4,
              justifyContent: "center",
              minHeight: compact ? 30 : 34,
              paddingHorizontal: compact ? 6 : 8,
            }}
          >
            <Text
              style={{
                color: active ? theme.colors.foreground : theme.colors.foregroundMuted,
                fontSize: theme.fontSize?.sm ?? 12,
                fontWeight: active ? "700" : "500",
                flexShrink: 1,
              }}
              numberOfLines={1}
            >
              {item.label}
            </Text>
            {typeof item.count === "number" ? (
              <Text style={[TABULAR_NUMS, { color: active ? theme.colors.foreground : theme.colors.foregroundMuted, fontSize: theme.fontSize?.sm ?? 12, marginLeft: compact ? -2 : 0 }]}>
                {item.count}
              </Text>
            ) : null}
          </Pressable>
        );
      })}
    </View>
  );
}

export function ProgressBar({
  theme,
  share,
  tone = "accent",
  height = 4,
}: {
  theme: DesignTheme;
  share: number;
  tone?: "accent" | "success" | "warning" | "danger";
  height?: number;
}) {
  return (
    <View style={{ backgroundColor: withAlpha(theme.colors.border, 0.35), borderRadius: height / 2, height, overflow: "hidden" }}>
      <View style={{ backgroundColor: semanticColor(theme, tone), borderRadius: height / 2, height, width: `${Number.isFinite(share) ? Math.min(100, Math.max(0, share)) : 0}%` }} />
    </View>
  );
}

export function StorageBreakdownBar({
  theme,
  segments,
}: {
  theme: DesignTheme;
  segments: Array<{ label: string; bytes: number; color?: string; tone?: "accent" | "success" | "warning" | "danger" }>;
}) {
  const normalizedSegments = normalizeStorageSegments(segments);
  const total = normalizedSegments.reduce((sum, segment) => sum + segment.bytes, 0);
  return (
    <View style={{ gap: UI_SPACE.sm }}>
      <View style={{ backgroundColor: total === 0 ? theme.colors.surface2 : withAlpha(theme.colors.border, 0.35), borderRadius: UI_RADIUS.pill, flexDirection: "row", gap: 2, height: 8, overflow: "hidden" }}>
        {normalizedSegments.map((segment) => (
          <View
            key={segment.label}
            style={{ backgroundColor: segment.color ?? semanticColor(theme, segment.tone ?? "accent"), flex: segment.bytes / total, minWidth: 3 }}
          />
        ))}
      </View>
      <View style={{ flexDirection: "row", flexWrap: "wrap", gap: UI_SPACE.md }}>
        {normalizedSegments.map((segment) => (
          <View key={segment.label} style={styles.row}>
            <View style={{ backgroundColor: segment.color ?? semanticColor(theme, segment.tone ?? "accent"), borderRadius: UI_RADIUS.pill, height: 7, width: 7 }} />
            <Text style={{ color: theme.colors.foregroundMuted, fontSize: theme.fontSize?.sm ?? 12 }}>{segment.label}</Text>
            <Text style={[TABULAR_NUMS, { color: theme.colors.foreground, fontSize: theme.fontSize?.sm ?? 12 }]}>{formatBytes(segment.bytes)}</Text>
          </View>
        ))}
      </View>
    </View>
  );
}

export function CheckboxButton({
  theme,
  checked,
  disabled = false,
  onPress,
  label,
}: {
  theme: DesignTheme;
  checked: boolean;
  disabled?: boolean;
  onPress(): void;
  label?: string;
}) {
  return (
    <Pressable accessibilityRole="checkbox" accessibilityState={{ checked, disabled }} disabled={disabled} onPress={onPress} style={[styles.row, { opacity: disabled ? 0.5 : 1 }]}>
      <Icon name={checked ? "CheckSquare" : "Square"} size={16} color={checked ? theme.colors.accent : theme.colors.foregroundMuted} />
      {label ? <Text style={{ color: theme.colors.foreground, fontSize: theme.fontSize?.sm ?? 12 }}>{label}</Text> : null}
    </Pressable>
  );
}

export function MetricCard({
  theme,
  label,
  value,
  detail,
  tone = "neutral",
  icon,
  compact = false,
}: {
  theme: DesignTheme;
  label: string;
  value: string;
  detail: string;
  tone?: "neutral" | "success" | "warning" | "danger" | "accent";
  icon?: string;
  compact?: boolean;
}) {
  const color = semanticColor(theme, tone);
  return (
    <View style={[styles.metricCard, compact ? { flex: 0, width: "100%" } : null, { backgroundColor: theme.colors.surface1, borderColor: theme.colors.border }]}>
      <View style={styles.rowBetween}>
        <Text style={[styles.label, { color: theme.colors.foregroundMuted, fontSize: theme.fontSize?.sm ?? 12 }]}>{label}</Text>
        {icon ? <Icon name={icon} size={18} color={color} /> : null}
      </View>
      <Text style={[styles.metricValue, TABULAR_NUMS, { color, fontSize: theme.fontSize?.["2xl"] ?? 24 }]}>{value}</Text>
      <Text style={[styles.detail, { color: theme.colors.foregroundMuted, fontSize: theme.fontSize?.sm ?? 12 }]}>{detail}</Text>
    </View>
  );
}

export function ToneBadge({
  theme,
  children,
  tone = "neutral",
  icon,
}: {
  theme: DesignTheme;
  children: ReactNode;
  tone?: "neutral" | "success" | "warning" | "danger" | "accent";
  icon?: string;
}) {
  const color = semanticColor(theme, tone);
  return (
    <View style={[styles.badge, { borderColor: withAlpha(color, 0.25), backgroundColor: withAlpha(color, 0.12) }]}>
      {icon ? <Icon name={icon} size={12} color={color} /> : null}
      <Text style={{ color, fontSize: theme.fontSize?.sm ?? 12, fontWeight: "500" }}>{children}</Text>
    </View>
  );
}

export function ProtectedBadge({ theme, reason = "使用中 · 已保护" }: { theme: DesignTheme; reason?: string }) {
  return <ToneBadge theme={theme} tone="success" icon="Lock">{reason}</ToneBadge>;
}

export function ActionButton({
  theme,
  label,
  onPress,
  tone = "accent",
  variant,
  size = "md",
  disabled = false,
  icon,
  trailingIcon,
}: {
  theme: DesignTheme;
  label: string;
  onPress(): void;
  tone?: "accent" | "danger" | "neutral";
  variant?: "primary" | "tinted" | "ghost" | "danger";
  size?: "sm" | "md";
  disabled?: boolean;
  icon?: string;
  trailingIcon?: string;
}) {
  const semanticTone = variant === "danger" ? "danger" : tone;
  const color = semanticColor(theme, semanticTone);
  const resolvedVariant = variant ?? (tone === "danger" ? "danger" : tone === "neutral" ? "ghost" : "primary");
  const backgroundColor = resolvedVariant === "primary" || resolvedVariant === "danger"
    ? color
    : resolvedVariant === "tinted"
      ? withAlpha(color, 0.12)
      : withAlpha(theme.colors.surface1, 0);
  const foreground = resolvedVariant === "primary" || resolvedVariant === "danger"
    ? theme.colors.accentForeground
    : color;
  return (
    <Pressable
      accessibilityRole="button"
      disabled={disabled}
      onPress={onPress}
      style={({ pressed }) => [
        styles.actionButton,
        size === "sm" ? { minHeight: 30, paddingHorizontal: 10 } : null,
        { backgroundColor, borderColor: resolvedVariant === "ghost" ? withAlpha(theme.colors.surface1, 0) : withAlpha(color, resolvedVariant === "tinted" ? 0.26 : 0.7), opacity: disabled ? 0.45 : pressed ? 0.72 : 1 },
      ]}
    >
      {icon ? <Icon name={icon} size={size === "sm" ? 14 : 15} color={foreground} /> : null}
      <Text style={{ color: foreground, fontSize: theme.fontSize?.sm ?? 12, fontWeight: "600" }}>{label}</Text>
      {trailingIcon ? <Icon name={trailingIcon} size={size === "sm" ? 14 : 15} color={foreground} /> : null}
    </Pressable>
  );
}

export function FilterChip({ theme, label, active, onPress }: { theme: DesignTheme; label: string; active: boolean; onPress(): void }) {
  return (
    <Pressable accessibilityRole="button" onPress={onPress} style={[styles.chip, { borderColor: active ? theme.colors.accent : theme.colors.border, backgroundColor: active ? withAlpha(theme.colors.accent, 0.12) : theme.colors.surface1 }]}>
      <Text style={{ color: active ? theme.colors.accent : theme.colors.foreground, fontSize: theme.fontSize?.sm ?? 12 }}>{label}</Text>
    </Pressable>
  );
}

export function EmptyBanner({ theme, children }: { theme: DesignTheme; children: ReactNode }) {
  return <View style={[styles.empty, { borderColor: theme.colors.border, backgroundColor: theme.colors.surface1 }]}><Text style={{ color: theme.colors.foregroundMuted, fontSize: theme.fontSize?.base ?? 14 }}>{children}</Text></View>;
}

export function SectionCard({ theme, title, subtitle, children, trailing }: { theme: DesignTheme; title: string; subtitle?: string; children: ReactNode; trailing?: ReactNode }) {
  return (
    <View style={[styles.section, { borderColor: theme.colors.border, backgroundColor: theme.colors.surface1 }]}>
      <View style={styles.rowBetween}>
        <View style={styles.flex}>
          <Text style={{ color: theme.colors.foreground, fontSize: theme.fontSize?.lg ?? 16, fontWeight: "700" }}>{title}</Text>
          {subtitle ? <Text style={{ color: theme.colors.foregroundMuted, fontSize: theme.fontSize?.sm ?? 12, marginTop: 4 }}>{subtitle}</Text> : null}
        </View>
        {trailing}
      </View>
      <View style={styles.sectionBody}>{children}</View>
    </View>
  );
}

export function shortPath(value?: string): string {
  if (!value) return "目录未知";
  if (value.length <= 38) return value;
  return `…${value.slice(-35)}`;
}

export function protectionSummary(reasons: string[]): string {
  const unique = uniqueProtectionLabels(reasons);
  return unique.length > 0 ? unique.join("、") : "安全保护";
}
export function protectionReasonSummary(reasons: ProtectionReason[]): string {
  return protectionSummary(uniqueProtectionLabels(reasons.map(protectionReasonLabelZh)));
}
export { formatBytes };

export const styles = StyleSheet.create({
  page: { flex: 1, padding: 20 },
  compactPage: { padding: 12 },
  row: { flexDirection: "row", alignItems: "center", gap: 8 },
  rowBetween: { flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 8 },
  flex: { flex: 1 },
  metricGrid: { flexDirection: "row", gap: 12, flexWrap: "wrap" },
  metricCard: { minWidth: 180, flex: 1, borderWidth: 1, borderRadius: 12, padding: 14, gap: 8 },
  metricValue: { fontWeight: "800" },
  label: { fontWeight: "600" },
  detail: { lineHeight: 18 },
  section: { borderWidth: 1, borderRadius: 12, padding: 16, marginBottom: 12 },
  sectionBody: { marginTop: 14, gap: 10 },
  actionButton: { minHeight: 34, borderWidth: 1, borderRadius: 8, paddingHorizontal: 12, flexDirection: "row", alignItems: "center", justifyContent: "center", gap: 6 },
  chip: { borderWidth: 1, borderRadius: 18, paddingHorizontal: 12, paddingVertical: 7 },
  badge: { alignSelf: "flex-start", borderWidth: 1, borderRadius: UI_RADIUS.pill, paddingHorizontal: 8, paddingVertical: 3, flexDirection: "row", alignItems: "center", gap: 4 },
  empty: { borderWidth: 1, borderRadius: 10, padding: 18, alignItems: "center" },
});
