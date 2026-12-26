import { Text, View } from "react-native";
import type { PluginSurfaceProps } from "@getpaseo/plugin/client";
import { useSettings } from "@getpaseo/plugin/client";
import {
  SettingsCard,
  SettingsSection,
  SettingsSwitch,
} from "@getpaseo/plugin/client/ui";
import { sessionManagerSettings } from "../shared/session-contracts";

export function SessionManagerSettingsScreen({ theme }: PluginSurfaceProps) {
  const settings = useSettings(sessionManagerSettings);
  if (settings.status !== "ready")
    return (
      <View style={{ padding: 20 }}>
        <Text style={{ color: theme.colors.foregroundMuted, fontSize: theme.fontSize?.base ?? 14 }}>
          {settings.status === "error" || settings.status === "invalid"
            ? settings.error
            : "正在读取设置…"}
        </Text>
      </View>
    );
  const save = (key: keyof typeof settings.values, value: boolean) => {
    void settings.save({ ...settings.values, [key]: value }, settings.revision);
  };
  return (
    <View style={{ maxWidth: 720, width: "100%", alignSelf: "center", padding: 20, gap: 16 }}>
      <SettingsSection
        title="清理安全设置"
        info="所有运行中和未归档会话永远受到保护。"
      >
        <SettingsCard>
          <SettingsSwitch
            label="删除已归档 Paseo 会话时，同步删除底层 CLI 会话与子会话"
            hint="默认开启，清理更彻底。"
            value={settings.values.cascadeDeleteCli}
            onValueChange={(value) => save("cascadeDeleteCli", value)}
            disabled={settings.saving}
          />
          <SettingsSwitch
            label="侧边栏显示可清理条数与空间占用"
            hint="关闭后只隐藏提示，不影响清理功能。"
            value={settings.values.showSidebarBadge}
            onValueChange={(value) => save("showSidebarBadge", value)}
            disabled={settings.saving}
          />
          <SettingsSwitch
            label="一键清理包含空会话壳、命名助手与无索引磁盘残留"
            hint="默认开启。"
            value={settings.values.includeJunkInOneClick}
            onValueChange={(value) => save("includeJunkInOneClick", value)}
            disabled={settings.saving}
          />
        </SettingsCard>
      </SettingsSection>
      <SettingsSection title="安全说明">
        <SettingsCard>
          <Text style={{ color: theme.colors.foregroundMuted, fontSize: theme.fontSize?.base ?? 14, lineHeight: 20 }}>
            清理前会先展示完整清单。正在运行、未归档、当前调用会话以及有活跃子会话的项目会自动上锁，永远不会被删除。
          </Text>
        </SettingsCard>
      </SettingsSection>
      {settings.saveError ? (
        <Text style={{ color: theme.colors.statusDanger, fontSize: theme.fontSize?.base ?? 14 }}>
          {settings.saveError}
        </Text>
      ) : null}
    </View>
  );
}
