import { Text, View } from "react-native";
import type { PluginSurfaceProps } from "@getpaseo/plugin/client";
import { useSettings } from "@getpaseo/plugin/client";
import {
  SettingsCard,
  SettingsSection,
  SettingsSwitch,
} from "@getpaseo/plugin/client/ui";
import { sessionManagerSettings } from "../shared/session-contracts";
import { useSessionTranslator } from "./messages";

export function SessionManagerSettingsScreen({ theme }: PluginSurfaceProps) {
  const { t } = useSessionTranslator();
  const settings = useSettings(sessionManagerSettings);
  if (settings.status !== "ready")
    return (
      <View style={{ padding: 20 }}>
        <Text style={{ color: theme.colors.foregroundMuted, fontSize: theme.fontSize?.base ?? 14 }}>
          {settings.status === "error" || settings.status === "invalid"
            ? settings.error
            : t("readingSettings")}
        </Text>
      </View>
    );
  const save = (key: keyof typeof settings.values, value: boolean) => {
    void settings.save({ ...settings.values, [key]: value }, settings.revision);
  };
  return (
    <View style={{ maxWidth: 720, width: "100%", alignSelf: "center", padding: 20, gap: 16 }}>
      <SettingsSection
        title={t("settingsSection")}
        info={t("safetyInfo")}
      >
        <SettingsCard>
          <SettingsSwitch
            label={t("cascadeLabel")}
            hint={t("cascadeHint")}
            value={settings.values.cascadeDeleteCli}
            onValueChange={(value) => save("cascadeDeleteCli", value)}
            disabled={settings.saving}
          />
          <SettingsSwitch
            label={t("badgeLabel")}
            hint={t("badgeHint")}
            value={settings.values.showSidebarBadge}
            onValueChange={(value) => save("showSidebarBadge", value)}
            disabled={settings.saving}
          />
          <SettingsSwitch
            label={t("junkLabel")}
            hint={t("junkHint")}
            value={settings.values.includeJunkInOneClick}
            onValueChange={(value) => save("includeJunkInOneClick", value)}
            disabled={settings.saving}
          />
        </SettingsCard>
      </SettingsSection>
      <SettingsSection title={t("safetySection")}>
        <SettingsCard>
          <Text style={{ color: theme.colors.foregroundMuted, fontSize: theme.fontSize?.base ?? 14, lineHeight: 20 }}>
            {t("safetyBody")}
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
