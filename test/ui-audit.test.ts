import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { formatBytes } from "../shared/session-contracts";
import {
  canSelectProtectedItem,
  cliSelectionKey,
  filterSelectionKeys,
  oneClickCleanupPreset,
  resolveEffectiveCascade,
  normalizeStorageSegments,
  sourceClientLabel,
  uniqueProtectionLabels,
  withAlpha,
} from "../client/ui-logic";

const root = path.resolve(process.cwd());
const clientRoot = path.join(root, "client");

function collectClientSources(directory: string): string[] {
  return fs.readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const entryPath = path.join(directory, entry.name);
    if (entry.isDirectory()) return collectClientSources(entryPath);
    return /\.tsx?$/.test(entry.name) ? [entryPath] : [];
  });
}

test("client surface stays native, isolated, and jargon-free", () => {
  const forbidden = [
    /document\.|window\.|localStorage|navigator\./,
    /<(div|span|p|a|button|input|textarea|select|option|form|label|img|svg|path|canvas|video|audio|ul|ol|li|h[1-6]|table|thead|tbody|tr|td|th|section|article|header|footer|main|nav|aside|pre|code|strong|em|br|hr)[ />]|<\/[a-z]+>|className=|onClick=/,
    /node:|server\/|@getpaseo\/server|@getpaseo\/plugin\/server|@getpaseo\/plugin\/client\/host/,
    /timeline_scopes|rollout|thread_spawn|SQLite/i,
  ];
  const sourceFiles = [path.join(root, "index.client.tsx"), ...collectClientSources(clientRoot)];
  for (const file of sourceFiles) {
    const source = fs.readFileSync(file, "utf8");
    for (const pattern of forbidden) {
      assert.equal(pattern.test(source), false, `${file} matched ${pattern}`);
    }
  }
});

test("manifest and overview avoid install commands", () => {
  const manifest = JSON.parse(
    fs.readFileSync(path.join(root, "paseo-plugin.json"), "utf8"),
  ) as Record<string, unknown>;
  assert.equal(manifest.id, "paseo-session-manager");
  assert.equal(manifest.name, "CLI Session Manager");
  assert.deepEqual((manifest.translations as Record<string, unknown>)?.["zh-CN"], {
    name: "全量 CLI 会话管理",
    description: "查看并安全清理本机 Paseo 与受支持 CLI 的会话。",
  });
  assert.equal(
    (manifest.requirements as Record<string, string>).paseo,
    ">=0.22.4",
  );
  const overview = fs.readFileSync(path.join(root, "OVERVIEW.md"), "utf8");
  assert.equal(
    /paseo plugin add|npm install|npm i|badge/i.test(overview),
    false,
  );
});

test("design mappings and byte formatting are stable", () => {
  const design = fs.readFileSync(path.join(clientRoot, "design.tsx"), "utf8");
  const messages = fs.readFileSync(path.join(clientRoot, "messages.ts"), "utf8");
  for (const label of ["CLI Session Manager", "全量 CLI 会话管理", "Archived history", "已归档历史"]) {
    assert.equal(messages.includes(label), true);
  }
  assert.equal(design.includes("UI_SPACE ="), true);
  assert.equal(design.includes("UI_RADIUS ="), true);
  assert.equal(design.includes("TABULAR_NUMS"), true);
  assert.equal(design.includes("withAlpha"), true);
  assert.equal(design.includes("function SegmentedTabs"), true);
  assert.equal(design.includes("function StorageBreakdownBar"), true);
  assert.equal(formatBytes(0), "0 B");
  assert.equal(formatBytes(1024 * 1024), "1.0 MB");
  assert.equal(formatBytes(Number.NaN), "0 B");
});

test("ui logic parses alpha colors and normalizes storage segments", () => {
  assert.equal(withAlpha("#abc", 1), "rgba(170, 187, 204, 1)");
  assert.equal(withAlpha("#abcd", 0.5), "rgba(170, 187, 204, 0.43333333333333335)");
  assert.equal(withAlpha("#aabbcc", 0.25), "rgba(170, 187, 204, 0.25)");
  assert.equal(withAlpha("#aabbcc80", 0.5), "rgba(170, 187, 204, 0.25098039215686274)");
  assert.equal(withAlpha("rgb(1, 2, 3)", 0.5), "rgba(1, 2, 3, 0.5)");
  assert.equal(withAlpha("rgba(1, 2, 3, 0.5)", 0.5), "rgba(1, 2, 3, 0.25)");
  assert.equal(withAlpha("#fff", 0), "transparent");
  assert.equal(withAlpha("#fff", Number.NaN), "transparent");
  assert.equal(withAlpha("not-a-color", 0.25), "transparent");
  assert.equal(withAlpha("not-a-color", 0.75), "not-a-color");

  assert.deepEqual(normalizeStorageSegments([{ label: "empty", bytes: 0 }, { label: "negative", bytes: -1 }]), []);
  assert.deepEqual(
    normalizeStorageSegments([
      { label: "zero", bytes: 0 },
      { label: "tiny", bytes: Number.MIN_VALUE },
      { label: "nan", bytes: Number.NaN },
      { label: "valid", bytes: 4 },
    ]),
    [
      { label: "tiny", bytes: Number.MIN_VALUE },
      { label: "valid", bytes: 4 },
    ],
  );
});

test("client cleanup logic maps settings and protects selection state", () => {
  assert.equal(oneClickCleanupPreset(true), "all_cleanable");
  assert.equal(oneClickCleanupPreset(false), "archived_paseo");
  assert.equal(canSelectProtectedItem(true), false);
  assert.equal(canSelectProtectedItem(false), true);
  assert.equal(sourceClientLabel("Paseo"), "Paseo");
  assert.equal(sourceClientLabel("Paseo 已删"), "Paseo 已删");
  assert.equal(sourceClientLabel("Codex"), "Codex");
  assert.equal(sourceClientLabel("Codex 桌面端"), "Codex 桌面端");

  const first = cliSelectionKey("codex", "same-id");
  const second = cliSelectionKey("claude", "same-id");
  assert.equal(first, "codex:same-id");
  assert.equal(second, "claude:same-id");
  assert.deepEqual(
    filterSelectionKeys([first, second, "gone:id"], new Set([first, second])),
    [first, second],
  );
  assert.deepEqual(
    uniqueProtectionLabels(["当前调用会话", "当前调用会话", "CLI 仍在运行"]),
    ["当前调用会话", "CLI 仍在运行"],
  );
  const paseoSource = fs.readFileSync(path.join(clientRoot, "paseo-tab.tsx"), "utf8");
  assert.match(paseoSource, /cascadeDeleteCli:\s*defaultCascadeDeleteCli/);
  assert.match(paseoSource, /presetRequest\("paseo_tree",\s*defaultCascadeDeleteCli\)/);
  assert.match(paseoSource, /filter === "active"\s*\? !agent\.archivedAt/);
  assert.match(paseoSource, /const active = !agent\.archivedAt/);
  assert.equal(paseoSource.includes('t("showMore"'), true);
  assert.equal(paseoSource.includes("name=\"Lock\""), true);
  const cliSource = fs.readFileSync(path.join(clientRoot, "cli-tab.tsx"), "utf8");
  assert.equal(cliSource.includes("export type CliKindFilter"), true);
  assert.equal(cliSource.includes("initialKind"), true);
  assert.equal(cliSource.includes("sourceClient"), true);
  assert.equal(cliSource.includes('t("showMore"'), true);
  assert.equal(cliSource.includes("☐"), false);
  assert.equal(cliSource.includes("☑"), false);
  assert.match(cliSource, /selectedPaseoAgentIds/);
  assert.match(cliSource, /paseoAgentIds: selectedPaseoAgentIds/);
  assert.match(cliSource, /session\.category !== "paseo_active"/);
  assert.match(cliSource, /t\("allUnlocked"/);
  assert.match(cliSource, /allSelectableSelected/);
  assert.equal(cliSource.includes('placeholder={t("searchCli")}'), true);
  assert.equal(cliSource.includes("function sessionStatus"), true);
  assert.equal(cliSource.includes("const [detailsOpen, setDetailsOpen]"), true);
  assert.equal(cliSource.includes('activeLocked: t("activeLocked")'), true);
  assert.equal(cliSource.includes("已关联 Paseo"), false);
  assert.equal(cliSource.includes("未关联 Paseo"), false);
  assert.equal(cliSource.includes("按项目或工作目录筛选"), false);
  assert.equal(cliSource.includes("树关系全部"), false);
  assert.equal(cliSource.includes("全部状态"), false);
  const screenSource = fs.readFileSync(path.join(clientRoot, "session-screen.tsx"), "utf8");
  assert.equal(screenSource.includes('useState<"overview" | "paseo" | "cli">("cli")'), true);
  assert.equal(screenSource.includes('t("allCliSessions")'), true);
  assert.equal(screenSource.includes('t("paseoLinked")'), true);
  assert.match(paseoSource, /onSuccess: \(result\) => \{\s*void queryClient\.invalidateQueries/);
  assert.match(cliSource, /onSuccess: \(result\) => \{\s*void queryClient\.invalidateQueries/);
  const designSource = fs.readFileSync(path.join(clientRoot, "design.tsx"), "utf8");
  assert.equal(designSource.includes("MetricCard"), false);
  assert.equal(designSource.includes("SectionCard"), false);
});

test("cleanup preview keeps cascade state request-bound and exposes CLI details", () => {
  const firstRequest = {
    preset: "cli_junk" as const,
    cascadeDeleteCli: false,
    includeNativeSubagents: true,
  };
  const secondRequest = {
    preset: "custom" as const,
    cascadeDeleteCli: true,
    includeNativeSubagents: true,
  };
  assert.equal(
    resolveEffectiveCascade(true, firstRequest, {
      request: firstRequest,
      value: true,
    }),
    true,
  );
  assert.equal(
    resolveEffectiveCascade(true, secondRequest, {
      request: firstRequest,
      value: false,
    }),
    true,
  );
  assert.equal(resolveEffectiveCascade(false, firstRequest, null), false);

  const cleanupSource = fs.readFileSync(
    path.join(clientRoot, "cleanup-modal.tsx"),
    "utf8",
  );
  assert.match(cleanupSource, /t\("details"\)/);
  assert.match(cleanupSource, /SurfacePanel/);
  assert.match(cleanupSource, /t\("cascadeFiles"\)/);
  assert.match(cleanupSource, /targetItems\.slice\(0, 30\)/);
  assert.match(cleanupSource, /!isCliOnly[\s\S]*t\("cascadeFiles"\)/);
  assert.match(cleanupSource, /t\("cleanupPartial"\)/);
  assert.match(cleanupSource, /t\("retryFailed"\)/);
  assert.match(cleanupSource, /failedCliTargets/);
  assert.match(cleanupSource, /cascadeDeleteCli,\s*includeNativeSubagents/);
});

test("index client registers and releases every contribution", () => {
  const source = fs.readFileSync(path.join(root, "index.client.tsx"), "utf8");
  assert.equal(source.includes("client.addScreen"), true);
  assert.equal(source.includes("client.addSidebarHeaderItem"), true);
  assert.equal(source.includes("client.addSettingsScreen"), true);
  assert.equal(source.includes("client.addCommandCenterItem"), true);
  assert.equal(source.includes("client.addSlashCommand"), true);
  assert.equal(source.includes("for (const cleanup of cleanups) cleanup();"), true);
});
