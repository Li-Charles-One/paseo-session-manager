import type { PluginServerContext } from "@getpaseo/plugin/server";
import {
  cliSessionActionRpc,
  executeCleanupRpc,
  paseoSessionActionRpc,
  previewCleanupRpc,
  scanSessionsRpc,
  sessionManagerSettings,
} from "./shared/session-contracts";

type ScannerModule = typeof import("./server/scanner");
type CleanupModule = typeof import("./server/cleanup-engine");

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

let scannerModulePromise: Promise<ScannerModule> | undefined;
let cleanupModulePromise: Promise<CleanupModule> | undefined;
let scannerModule: ScannerModule | undefined;

function loadScannerModule(): Promise<ScannerModule> {
  if (!scannerModulePromise) {
    scannerModulePromise = import("./server/scanner")
      .then((module) => {
        scannerModule = module;
        return module;
      })
      .catch((error) => {
        scannerModulePromise = undefined;
        scannerModule = undefined;
        throw error;
      });
  }
  return scannerModulePromise;
}

function loadCleanupModule(): Promise<CleanupModule> {
  if (!cleanupModulePromise) {
    cleanupModulePromise = Promise.all([
      import("./server/cleanup-engine"),
      loadScannerModule(),
    ])
      .then(([cleanup]) => cleanup)
      .catch((error) => {
        cleanupModulePromise = undefined;
        throw error;
      });
  }
  return cleanupModulePromise;
}

function invalidateLoadedScanner(): void {
  if (scannerModule) {
    scannerModule.invalidateScanCache();
    return;
  }
  if (!scannerModulePromise) {
    return;
  }
  void scannerModulePromise
    .then((scanner) => scanner.invalidateScanCache())
    .catch(() => undefined);
}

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

  server.handle(scanSessionsRpc, async (input) =>
    (await loadScannerModule()).scanSessions({ forceRefresh: input.forceRefresh }),
  );
  server.handle(previewCleanupRpc, async (input, context) =>
    (await loadCleanupModule()).previewCleanup(input, {
      paseo: context.paseo,
      settings: await readSettings(),
    }),
  );
  server.handle(executeCleanupRpc, async (input, context) =>
    (await loadCleanupModule()).executeCleanup(input, {
      paseo: context.paseo,
      settings: await readSettings(),
    }),
  );
  server.handle(paseoSessionActionRpc, async (input, context) =>
    (await loadCleanupModule()).runPaseoSessionAction(input, {
      paseo: context.paseo,
      settings: await readSettings(),
    }),
  );
  server.handle(cliSessionActionRpc, async (input, context) =>
    (await loadCleanupModule()).runCliSessionAction(input, {
      paseo: context.paseo,
      settings: await readSettings(),
    }),
  );

  const removeHooks = [
    server.addHook("agent.create.after", async () => {
      invalidateLoadedScanner();
    }),
    server.addHook("agent.close.after", async () => {
      invalidateLoadedScanner();
    }),
    server.addHook("agent.archive.after", async () => {
      invalidateLoadedScanner();
    }),
    server.addHook("workspace.archive.after", async () => {
      invalidateLoadedScanner();
    }),
    server.addHook("agent.turn.before", async () => {
      invalidateLoadedScanner();
    }),
    server.addHook("agent.turn.after", async () => {
      invalidateLoadedScanner();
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
    invalidateLoadedScanner();
  };
}
