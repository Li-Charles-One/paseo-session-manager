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
import { uniqueProtectionLabels } from "./ui-logic";

export type DesignTheme = PluginTheme;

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
    <View
      style={[
        styles.metricCard,
        compact ? { flex: 0, width: "100%" } : null,
        {
          backgroundColor: theme.colors.surface1,
          borderColor: theme.colors.border,
        },
      ]}
    >
      <View style={styles.rowBetween}>
        <Text
          style={[
            styles.label,
            {
              color: theme.colors.foregroundMuted,
              fontSize: theme.fontSize?.sm ?? 12,
            },
          ]}
        >
          {label}
        </Text>
        {icon ? <Icon name={icon} size={18} color={color} /> : null}
      </View>
      <Text
        style={[
          styles.metricValue,
          { color, fontSize: theme.fontSize?.["2xl"] ?? 24 },
        ]}
      >
        {value}
      </Text>
      <Text
        style={[
          styles.detail,
          {
            color: theme.colors.foregroundMuted,
            fontSize: theme.fontSize?.sm ?? 12,
          },
        ]}
      >
        {detail}
      </Text>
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
    <View
      style={[
        styles.badge,
        { borderColor: color, backgroundColor: theme.colors.surface2 },
      ]}
    >
      {icon ? <Icon name={icon} size={12} color={color} /> : null}
      <Text style={{ color, fontSize: theme.fontSize?.sm ?? 12 }}>{children}</Text>
    </View>
  );
}

export function ProtectedBadge({
  theme,
  reason = "使用中 · 已保护",
}: {
  theme: DesignTheme;
  reason?: string;
}) {
  return (
    <ToneBadge theme={theme} tone="success" icon="Lock">
      {reason}
    </ToneBadge>
  );
}

export function ActionButton({
  theme,
  label,
  onPress,
  tone = "accent",
  disabled = false,
  icon,
}: {
  theme: DesignTheme;
  label: string;
  onPress(): void;
  tone?: "accent" | "danger" | "neutral";
  disabled?: boolean;
  icon?: string;
}) {
  const color =
    tone === "danger"
      ? theme.colors.statusDanger
      : tone === "neutral"
        ? theme.colors.surface2
        : theme.colors.accent;
  const foreground =
    tone === "neutral"
      ? theme.colors.foreground
      : theme.colors.accentForeground;
  return (
    <Pressable
      accessibilityRole="button"
      disabled={disabled}
      onPress={onPress}
      style={({ pressed }) => [
        styles.actionButton,
        {
          backgroundColor: color,
          borderColor: theme.colors.border,
          opacity: disabled ? 0.5 : pressed ? 0.7 : 1,
        },
      ]}
    >
      {icon ? <Icon name={icon} size={15} color={foreground} /> : null}
      <Text
        style={{
          color: foreground,
          fontSize: theme.fontSize?.sm ?? 12,
          fontWeight: "600",
        }}
      >
        {label}
      </Text>
    </Pressable>
  );
}

export function FilterChip({
  theme,
  label,
  active,
  onPress,
}: {
  theme: DesignTheme;
  label: string;
  active: boolean;
  onPress(): void;
}) {
  return (
    <Pressable
      accessibilityRole="button"
      onPress={onPress}
      style={[
        styles.chip,
        {
          borderColor: active ? theme.colors.accent : theme.colors.border,
          backgroundColor: active ? theme.colors.accent : theme.colors.surface1,
        },
      ]}
    >
      <Text
        style={{
          color: active
            ? theme.colors.accentForeground
            : theme.colors.foreground,
          fontSize: theme.fontSize?.sm ?? 12,
        }}
      >
        {label}
      </Text>
    </Pressable>
  );
}

export function EmptyBanner({
  theme,
  children,
}: {
  theme: DesignTheme;
  children: ReactNode;
}) {
  return (
    <View
      style={[
        styles.empty,
        {
          borderColor: theme.colors.border,
          backgroundColor: theme.colors.surface1,
        },
      ]}
    >
      <Text
        style={{
          color: theme.colors.foregroundMuted,
          fontSize: theme.fontSize?.base ?? 14,
        }}
      >
        {children}
      </Text>
    </View>
  );
}

export function SectionCard({
  theme,
  title,
  subtitle,
  children,
  trailing,
}: {
  theme: DesignTheme;
  title: string;
  subtitle?: string;
  children: ReactNode;
  trailing?: ReactNode;
}) {
  return (
    <View
      style={[
        styles.section,
        {
          borderColor: theme.colors.border,
          backgroundColor: theme.colors.surface1,
        },
      ]}
    >
      <View style={styles.rowBetween}>
        <View style={styles.flex}>
          <Text
            style={{
              color: theme.colors.foreground,
              fontSize: theme.fontSize?.lg ?? 16,
              fontWeight: "700",
            }}
          >
            {title}
          </Text>
          {subtitle ? (
            <Text
              style={{
                color: theme.colors.foregroundMuted,
                fontSize: theme.fontSize?.sm ?? 12,
                marginTop: 4,
              }}
            >
              {subtitle}
            </Text>
          ) : null}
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
  return protectionSummary(
    uniqueProtectionLabels(reasons.map(protectionReasonLabelZh)),
  );
}
export { formatBytes };

export const styles = StyleSheet.create({
  page: { flex: 1, padding: 20 },
  compactPage: { padding: 12 },
  row: { flexDirection: "row", alignItems: "center", gap: 8 },
  rowBetween: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 8,
  },
  flex: { flex: 1 },
  metricGrid: { flexDirection: "row", gap: 12, flexWrap: "wrap" },
  metricCard: {
    minWidth: 180,
    flex: 1,
    borderWidth: 1,
    borderRadius: 12,
    padding: 14,
    gap: 8,
  },
  metricValue: { fontWeight: "800" },
  label: { fontWeight: "600" },
  detail: { lineHeight: 18 },
  section: { borderWidth: 1, borderRadius: 12, padding: 16, marginBottom: 12 },
  sectionBody: { marginTop: 14, gap: 10 },
  actionButton: {
    minHeight: 34,
    borderWidth: 1,
    borderRadius: 8,
    paddingHorizontal: 12,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
    gap: 6,
  },
  chip: {
    borderWidth: 1,
    borderRadius: 18,
    paddingHorizontal: 12,
    paddingVertical: 7,
  },
  badge: {
    alignSelf: "flex-start",
    borderWidth: 1,
    borderRadius: 12,
    paddingHorizontal: 8,
    paddingVertical: 4,
    flexDirection: "row",
    alignItems: "center",
  },
  empty: {
    borderWidth: 1,
    borderRadius: 10,
    padding: 18,
    alignItems: "center",
  },
});
