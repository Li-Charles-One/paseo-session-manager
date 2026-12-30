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

const SETTINGS_READ_TTL_MS = 1_000;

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
  let settingsReadAt = 0;
  let settingsReadPromise: Promise<SessionManagerSettings> | undefined;
  let unsubscribeSettings: (() => void) | undefined;

  const applySettings = (state: { status: string; values?: Partial<SessionManagerSettings> }): void => {
    if (state.status === "ready") {
      settings = { ...defaultSettings, ...state.values };
      settingsReadAt = Date.now();
    }
  };

  if (typeof settingsHandle.subscribe === "function") {
    unsubscribeSettings = settingsHandle.subscribe((state) => {
      applySettings(state);
    });
  }

  const readSettings = async (): Promise<SessionManagerSettings> => {
    if (Date.now() - settingsReadAt < SETTINGS_READ_TTL_MS) {
      return settings;
    }
    if (typeof settingsHandle.read !== "function") {
      settingsReadAt = Date.now();
      return settings;
    }
    if (!settingsReadPromise) {
      settingsReadPromise = (async () => {
        try {
          applySettings(await settingsHandle.read());
        } catch {
          settingsReadAt = Date.now();
          // Keep the last valid settings when the host is temporarily unavailable.
        } finally {
          settingsReadPromise = undefined;
        }
        return settings;
      })();
    }
    return settingsReadPromise;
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
