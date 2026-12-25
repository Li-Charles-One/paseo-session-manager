import type { CliSessionAdapter } from "./types";
import { antigravityAdapter } from "./antigravity";
import { codexAdapter } from "./codex";
import { opencodeAdapter } from "./opencode";
import { claudeAdapter } from "./claude";

export const cliAdapters: CliSessionAdapter[] = [
  antigravityAdapter,
  codexAdapter,
  opencodeAdapter,
  claudeAdapter,
];

export const cliAdapterRegistry = new Map(
  cliAdapters.map((adapter) => [adapter.id, adapter]),
);
