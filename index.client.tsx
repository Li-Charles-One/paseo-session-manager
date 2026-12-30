import type { PluginClientContext } from "@getpaseo/plugin/client";
import { SessionManagerScreen } from "./client/session-screen";
import { SessionSidebarEntry } from "./client/sidebar-entry";
import { SessionManagerSettingsScreen } from "./client/settings-screen";
import { messages } from "./client/messages";

export default function contribute(client: PluginClientContext) {
  const cleanups = [
    client.addScreen({
      id: "sessions",
      title: messages.message("title"),
      Component: SessionManagerScreen,
    }),
    client.addSidebarHeaderItem({
      id: "sessions",
      title: messages.message("sidebarTitle"),
      Component: SessionSidebarEntry,
    }),
    client.addSettingsScreen({
      id: "session-manager-settings",
      title: messages.message("settingsTitle"),
      icon: "Trash2",
      Component: SessionManagerSettingsScreen,
    }),
    client.addCommandCenterItem({
      id: "open-session-manager",
      title: messages.message("title"),
      icon: "Trash2",
      context: "global",
      keywords: ["session", "cli", "clean", "archive", "会话", "CLI", "清理", "归档"],
      onSelect: ({ openScreen }) => openScreen({ screenId: "sessions" }),
    }),
    client.addSlashCommand({
      name: "sessions",
      description: messages.message("commandDescription"),
      argumentHint: "",
      context: "workspace",
      onSubmit: ({ openScreen }) => openScreen({ screenId: "sessions" }),
    }),
  ];
  return () => {
    for (const cleanup of cleanups) cleanup();
  };
}
