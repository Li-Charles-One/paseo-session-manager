import type { PluginServerContext } from "@getpaseo/plugin/server";
import {
  cliSessionActionRpc,
  executeCleanupRpc,
  paseoSessionActionRpc,
  previewCleanupRpc,
  scanSessionsRpc,
  sessionManagerSettings,
} from "./shared/session-contracts";
import {
  executeCleanup,
  previewCleanup,
  runCliSessionAction,
  runPaseoSessionAction,
} from "./server/cleanup-engine";
import { invalidateScanCache, scanSessions } from "./server/scanner";

type SessionManagerSettings = {
  cascadeDeleteCli: boolean;
  showSidebarBadge: boolean;
  includeJunkInOneClick: boolean;
};

const defaultSettings: SessionManagerSettings = {
  cascadeDeleteCli: true,
  showSidebarBadge: true,
  includeJunkInOneClick: true,
};

export default function contribute(server: PluginServerContext): () => void {
  const settingsHandle = server.registerSettings(sessionManagerSettings);
  let settings = { ...defaultSettings };
  let unsubscribeSettings: (() => void) | undefined;

  if (typeof settingsHandle.read === "function") {
    void settingsHandle.read().then((state) => {
      if (state.status === "ready") {
        settings = { ...defaultSettings, ...state.values };
      }
    }).catch(() => undefined);
  }
  if (typeof settingsHandle.subscribe === "function") {
    unsubscribeSettings = settingsHandle.subscribe((state) => {
      if (state.status === "ready") {
        settings = { ...defaultSettings, ...state.values };
      }
    });
  }

  const readSettings = async (): Promise<SessionManagerSettings> => {
    if (typeof settingsHandle.read === "function") {
      try {
        const state = await settingsHandle.read();
        if (state.status === "ready") {
          settings = { ...defaultSettings, ...state.values };
        }
      } catch {
        // Keep the last valid settings when the host is temporarily unavailable.
      }
    }
    return settings;
  };

  server.handle(scanSessionsRpc, (input) =>
    scanSessions({ forceRefresh: input.forceRefresh }),
  );
  server.handle(previewCleanupRpc, async (input, context) =>
    previewCleanup(input, {
      paseo: context.paseo,
      settings: await readSettings(),
    }),
  );
  server.handle(executeCleanupRpc, async (input, context) =>
    executeCleanup(input, {
      paseo: context.paseo,
      settings: await readSettings(),
    }),
  );
  server.handle(paseoSessionActionRpc, async (input, context) =>
    runPaseoSessionAction(input, {
      paseo: context.paseo,
      settings: await readSettings(),
    }),
  );
  server.handle(cliSessionActionRpc, async (input, context) =>
    runCliSessionAction(input, {
      paseo: context.paseo,
      settings: await readSettings(),
    }),
  );

  const removeHooks = [
    server.addHook("agent.create.after", async () => {
      invalidateScanCache();
    }),
    server.addHook("agent.close.after", async () => {
      invalidateScanCache();
    }),
    server.addHook("agent.archive.after", async () => {
      invalidateScanCache();
    }),
    server.addHook("workspace.archive.after", async () => {
      invalidateScanCache();
    }),
    server.addHook("agent.turn.before", async () => {
      invalidateScanCache();
    }),
    server.addHook("agent.turn.after", async () => {
      invalidateScanCache();
    }),
  ];
  let cleaned = false;

  return () => {
    if (cleaned) {
      return;
    }
    cleaned = true;
    unsubscribeSettings?.();
    const disposable = settingsHandle as unknown as { dispose?: () => void };
    disposable.dispose?.();
    for (const removeHook of removeHooks) {
      removeHook();
    }
    invalidateScanCache();
  };
}
