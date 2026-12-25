import { execFile } from "node:child_process";
import { execCommand } from "@getpaseo/plugin/server";

export const DEFAULT_COMMAND_TIMEOUT_MS = 30_000;
export const DEFAULT_COMMAND_MAX_BUFFER = 4 * 1024 * 1024;

export interface CommandRunnerOptions {
  timeout?: number;
  timeoutMs?: number;
  maxBuffer?: number;
  env?: Record<string, string | undefined>;
  cwd?: string;
}

export interface CommandResult {
  stdout: string;
  stderr: string;
}

export type CommandRunnerFunction = (
  command: string,
  args: string[],
  options?: CommandRunnerOptions,
) => Promise<CommandResult | void>;

export type CommandRunner =
  | CommandRunnerFunction
  | {
      run: CommandRunnerFunction;
    };

function effectiveCommandOptions(options: CommandRunnerOptions = {}): CommandRunnerOptions {
  return {
    ...options,
    timeout: options.timeoutMs ?? options.timeout ?? DEFAULT_COMMAND_TIMEOUT_MS,
    timeoutMs: options.timeoutMs ?? options.timeout ?? DEFAULT_COMMAND_TIMEOUT_MS,
    maxBuffer: options.maxBuffer ?? DEFAULT_COMMAND_MAX_BUFFER,
  };
}

function isTimeoutError(error: unknown): boolean {
  if (!error || typeof error !== "object") {
    return false;
  }
  const value = error as { code?: unknown; killed?: unknown; signal?: unknown };
  if (value.code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER") {
    return false;
  }
  const signalTimeout =
    (value.signal === "SIGKILL" || value.signal === "SIGTERM") &&
    (value.killed === true || value.code === "ETIMEDOUT");
  return (
    value.code === "ETIMEDOUT" ||
    value.killed === true ||
    signalTimeout
  );
}

function timeoutError(command: string, timeout: number): Error {
  return new Error(`命令执行超时（${timeout} 毫秒）：${command}`);
}

function isMaxBufferError(error: unknown): boolean {
  return (
    Boolean(error) &&
    typeof error === "object" &&
    (error as { code?: unknown }).code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER"
  );
}

function maxBufferError(command: string, maxBuffer: number): Error {
  return new Error(`命令输出超限（${maxBuffer} 字节）：${command}`);
}

function runWithExecFile(
  command: string,
  args: string[],
  options: CommandRunnerOptions,
): Promise<CommandResult> {
  return new Promise((resolve, reject) => {
    execFile(
      command,
      args,
      {
        cwd: options.cwd,
        env: options.env,
        timeout: options.timeout,
        maxBuffer: options.maxBuffer,
        killSignal: "SIGKILL",
        encoding: "utf8",
        shell: false,
      },
      (error, stdout, stderr) => {
        if (error) {
          if (isMaxBufferError(error)) {
            reject(maxBufferError(command, options.maxBuffer ?? DEFAULT_COMMAND_MAX_BUFFER));
          } else if (isTimeoutError(error)) {
            reject(timeoutError(command, options.timeout ?? DEFAULT_COMMAND_TIMEOUT_MS));
          } else {
            reject(error);
          }
          return;
        }
        resolve({
          stdout: String(stdout ?? ""),
          stderr: String(stderr ?? ""),
        });
      },
    );
  });
}

export const defaultCommandRunner: CommandRunnerFunction = async (
  command,
  args,
  options = {},
): Promise<CommandResult> => {
  const normalized = effectiveCommandOptions(options);
  try {
    if (typeof execCommand === "function") {
      const result = await execCommand(command, args, {
        timeout: normalized.timeout,
        maxBuffer: normalized.maxBuffer,
        killSignal: "SIGKILL",
        env: normalized.env,
        cwd: normalized.cwd,
        shell: false,
        encoding: "utf8",
      });
      return {
        stdout: result.stdout,
        stderr: result.stderr,
      };
    }
    return await runWithExecFile(command, args, normalized);
  } catch (error) {
    if (isMaxBufferError(error)) {
      throw maxBufferError(command, normalized.maxBuffer ?? DEFAULT_COMMAND_MAX_BUFFER);
    }
    if (isTimeoutError(error)) {
      throw timeoutError(command, normalized.timeout ?? DEFAULT_COMMAND_TIMEOUT_MS);
    }
    throw error;
  }
};

export async function invokeCommand(
  runner: CommandRunner | undefined,
  command: string,
  args: string[],
  options: CommandRunnerOptions = {},
): Promise<CommandResult> {
  const selected = runner ?? defaultCommandRunner;
  const normalized = effectiveCommandOptions(options);
  let result: CommandResult | void;
  if (typeof selected === "function") {
    result = await selected(command, args, normalized);
  } else {
    result = await selected.run(command, args, normalized);
  }
  return result ?? { stdout: "", stderr: "" };
}

export function resolvePaseoCli(
  envOverride: Record<string, string | undefined> = process.env,
): string {
  return envOverride.PASEO_CLI || "paseo";
}

export function resolveBinary(
  name: string,
  envOverride: Record<string, string | undefined> = process.env,
): string {
  const normalizedName = name.toLowerCase();
  const upperNames: Record<string, string[]> = {
    agy: ["AGY"],
    antigravity: ["AGY", "ANTIGRAVITY"],
    codex: ["CODEX"],
    opencode: ["OPENCODE"],
    claude: ["CLAUDE"],
  };
  for (const upperName of upperNames[normalizedName] ?? [normalizedName.toUpperCase()]) {
    for (const key of [
      `PASEO_${upperName}_BIN`,
      `${upperName}_BIN`,
      `${upperName}_CLI`,
    ]) {
      if (envOverride[key]) {
        return envOverride[key] as string;
      }
    }
  }
  if (normalizedName === "antigravity") {
    return "agy";
  }
  return name;
}

const SAFE_SESSION_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const CODEX_UUID =
  /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;

export function assertSafeSessionId(id: string, kind: string): string {
  if (
    typeof id !== "string" ||
    id.length === 0 ||
    id.length > 128 ||
    id.startsWith("-") ||
    id.includes("/") ||
    id.includes("\\") ||
    id.includes("..") ||
    /\u0000/.test(id) ||
    /\s/.test(id) ||
    !SAFE_SESSION_ID.test(id)
  ) {
    throw new Error(`拒绝不安全的 ${kind} 会话 ID`);
  }
  if (kind.toLowerCase().includes("codex") && !CODEX_UUID.test(id)) {
    throw new Error("拒绝非 UUID 的 Codex 会话 ID");
  }
  return id;
}

export function assertCodexSessionId(id: string): string {
  if (!CODEX_UUID.test(id)) {
    throw new Error("拒绝非 UUID 的 Codex 会话 ID");
  }
  return assertSafeSessionId(id, "codex");
}
