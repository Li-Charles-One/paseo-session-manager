import fs from "node:fs";
import path from "node:path";
import type { CliSession } from "../../shared/session-contracts";
import {
  findPaseoAgent,
  rootAgentIdFor,
  type CliSessionAdapter,
} from "./types";

async function files(dir: string, output: string[] = []): Promise<string[]> {
  let entries: fs.Dirent[];
  try {
    entries = await fs.promises.readdir(dir, { withFileTypes: true });
  } catch {
    return output;
  }

  for (const entry of entries) {
    if (entry.isSymbolicLink()) {
      continue;
    }
    const file = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      await files(file, output);
    } else if (entry.isFile() && entry.name.endsWith(".jsonl")) {
      output.push(file);
    }
  }
  return output;
}

export { normalizeTimestampToIso } from "./types";

export const claudeAdapter: CliSessionAdapter = {
  id: "claude",
  label: "Claude Code",
  async scan(ctx) {
    const root = path.join(ctx.paths.claudeHome, "projects");
    const rootStat = await fs.promises.stat(root).catch(() => undefined);
    const installed = Boolean(rootStat?.isDirectory());
    const result: CliSession[] = [];

    if (!installed) {
      return result;
    }

    for (const file of await files(root)) {
      const id = path.basename(file, ".jsonl");
      const paseo = findPaseoAgent(ctx.paseo.agents, "claude", id);
      const stat = await fs.promises.stat(file).catch(() => undefined);
      result.push({
        id,
        provider: "claude",
        category: paseo
          ? paseo.archivedAt
            ? "paseo_archived"
            : "paseo_active"
          : "standalone_cli",
        paseoAgentId: paseo?.id,
        paseoRootAgentId: rootAgentIdFor(ctx.paseo, paseo?.id),
        bytes: stat?.size ?? 0,
        updatedAt: stat ? new Date(stat.mtimeMs).toISOString() : undefined,
        installed,
        protected: false,
        protectionReasons: [],
        metadata: { file },
      });
    }
    return result;
  },
};
