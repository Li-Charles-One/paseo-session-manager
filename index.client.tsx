import type { PluginClientContext } from "@getpaseo/plugin/client";
import { SessionManagerScreen } from "./client/session-screen";
import { SessionSidebarEntry } from "./client/sidebar-entry";
import { SessionManagerSettingsScreen } from "./client/settings-screen";

export default function contribute(client: PluginClientContext) {
  const cleanups = [
    client.addScreen({
      id: "sessions",
      title: "全量 CLI 会话管理",
      Component: SessionManagerScreen,
    }),
    client.addSidebarHeaderItem({
      id: "sessions",
      title: "全量 CLI 会话",
      Component: SessionSidebarEntry,
    }),
    client.addSettingsScreen({
      id: "session-manager-settings",
      title: "全量 CLI 会话管理",
      icon: "Trash2",
      Component: SessionManagerSettingsScreen,
    }),
    client.addCommandCenterItem({
      id: "open-session-manager",
      title: "全量 CLI 会话管理",
      icon: "Trash2",
      context: "global",
      keywords: ["session", "cli", "clean", "archive", "会话", "CLI", "清理", "归档"],
      onSelect: ({ openScreen }) => openScreen({ screenId: "sessions" }),
    }),
    client.addSlashCommand({
      name: "sessions",
      description: "打开全量 CLI 会话管理",
      argumentHint: "",
      context: "workspace",
      onSubmit: ({ openScreen }) => openScreen({ screenId: "sessions" }),
    }),
  ];
  return () => {
    for (const cleanup of cleanups) cleanup();
  };
}
