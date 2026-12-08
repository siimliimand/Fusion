import { exec, spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { promisify } from "node:util";

import { detectBwrap } from "./bubblewrap-detect.js";
import { policyToBwrapArgs, type BubblewrapPolicy } from "./bubblewrap-policy.js";
import { NativeSandboxBackend } from "./native.js";
import type {
  SandboxBackend,
  SandboxCapabilities,
  SandboxPolicy,
  SandboxRunOptions,
  SandboxRunResult,
  SandboxRunStreamingOptions,
  SandboxStreamingResult,
} from "./types.js";

const execAsync = promisify(exec);

type FailureMode = "fail-hard" | "fallback-native";
type BubblewrapRunner = (command: string, args: string[], options: SandboxRunOptions) => Promise<SandboxRunResult>;

export class SandboxUnavailableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SandboxUnavailableError";
  }
}

/*
FNXC:WorkspaceSandbox 2026-12-08-10:01:
KB-068: a sandbox run must not abort because an optional bind source is absent on the host.
resolvePnpmStorePath and the default policy name paths that legitimately may not exist (a
reported package-store directory that was never created, minimal images without /lib64 or
/etc/ca-certificates); bubblewrap exits 1 ("Can't find source path") when argv binds a missing
source, turning an optional convenience bind into a hard run failure. Measured live: Full Suite
run 48023287260 shard-2 host repro, backend-shaped argv → bwrap exit 1 against the missing
reported store path, identical argv filtered to existing paths → exit 0. policyToBwrapArgs
already owned the correct behavior behind its pathExists seam (default "all paths exist"); the
backend now wires existsSync through this shared builder at every call site so missing optional
sources are omitted while binds for existing paths stay byte-identical.
*/
export interface BwrapRunArgsContext {
  cwd: string;
  pnpmStorePath: string;
  env?: NodeJS.ProcessEnv;
}

export function buildBwrapRunArgs(policy: BubblewrapPolicy, ctx: BwrapRunArgsContext): string[] {
  return policyToBwrapArgs(policy, {
    worktreePath: ctx.cwd,
    repoRootPath: ctx.cwd,
    pnpmStorePath: ctx.pnpmStorePath,
    nodeBinPath: process.execPath,
    homeDir: process.env.HOME ?? "",
    envSource: ctx.env ?? process.env,
    pathExists: (path) => existsSync(path),
  });
}

function bwrapCommandArgs(policyArgs: string[], command: string): string[] {
  return [...policyArgs, "--", "/bin/sh", "-lc", command];
}

export class BubblewrapBackend implements SandboxBackend {
  private policy: BubblewrapPolicy = { allowNetwork: true };
  private useNativeFallback = false;
  private pnpmStorePathByCwd = new Map<string, string>();

  constructor(
    private readonly nativeBackend: SandboxBackend = new NativeSandboxBackend(),
    private readonly bwrapRunner?: BubblewrapRunner,
  ) {}

  capabilities(): SandboxCapabilities {
    return {
      id: "bubblewrap",
      supportsNetworkPolicy: true,
      supportsFilesystemPolicy: true,
      supportsStreaming: true,
      platform: ["linux"],
    };
  }

  async prepare(policy: SandboxPolicy): Promise<void> {
    this.policy = policy as BubblewrapPolicy;

    const detect = await detectBwrap();
    if (detect.available) return;

    const failureMode = (this.policy as BubblewrapPolicy & { failureMode?: FailureMode }).failureMode ?? "fail-hard";
    if (failureMode === "fallback-native") {
      this.useNativeFallback = true;
      await this.nativeBackend.prepare(policy);
      return;
    }

    throw new SandboxUnavailableError(
      `bubblewrap backend unavailable (${detect.reason ?? "unknown"}). Install bubblewrap and retry.`,
    );
  }

  wrapCommand(command: string, options: Pick<SandboxRunOptions, "cwd" | "env">) {
    if (this.useNativeFallback) return null;
    const pnpmStorePath = this.pnpmStorePathByCwd.get(options.cwd) ?? `${process.env.HOME ?? ""}/.local/share/pnpm`;
    const policyArgs = buildBwrapRunArgs(this.policy, {
      cwd: options.cwd,
      pnpmStorePath,
      env: options.env,
    });
    return { command: "bwrap", args: bwrapCommandArgs(policyArgs, command) };
  }

  async run(command: string, options: SandboxRunOptions): Promise<SandboxRunResult> {
    if (this.useNativeFallback) {
      return this.nativeBackend.run(command, options);
    }

    const detect = await detectBwrap();
    if (!detect.available) {
      const failureMode = (this.policy as BubblewrapPolicy & { failureMode?: FailureMode }).failureMode ?? "fail-hard";
      if (failureMode === "fallback-native") {
        return this.nativeBackend.run(command, options);
      }
      throw new SandboxUnavailableError(
        `bubblewrap backend unavailable (${detect.reason ?? "unknown"}). Install bubblewrap and retry.`,
      );
    }

    const pnpmStorePath = await this.resolvePnpmStorePath(options.cwd);
    const policyArgs = buildBwrapRunArgs(this.policy, {
      cwd: options.cwd,
      pnpmStorePath,
      env: options.env,
    });

    const bwrapPath = detect.path ?? "bwrap";
    return (this.bwrapRunner ?? this.runBwrapSpawn.bind(this))(bwrapPath, bwrapCommandArgs(policyArgs, command), options);
  }

  async runStreaming(command: string, options: SandboxRunStreamingOptions): Promise<SandboxStreamingResult> {
    if (this.useNativeFallback) return this.nativeBackend.runStreaming(command, options);

    const detect = await detectBwrap();
    if (!detect.available) {
      const failureMode = (this.policy as BubblewrapPolicy & { failureMode?: FailureMode }).failureMode ?? "fail-hard";
      if (failureMode === "fallback-native") return this.nativeBackend.runStreaming(command, options);
      throw new SandboxUnavailableError(
        `bubblewrap backend unavailable (${detect.reason ?? "unknown"}). Install bubblewrap and retry.`,
      );
    }

    const pnpmStorePath = await this.resolvePnpmStorePath(options.cwd);
    const policyArgs = buildBwrapRunArgs(this.policy, {
      cwd: options.cwd,
      pnpmStorePath,
      env: options.env,
    });
    /*
    FNXC:WorkspaceSandbox 2026-08-22-21:44:
    FN-158 must execute streaming verification through bubblewrap as well as
    ordinary commands. The native runner remains the sole process-group owner,
    but its shell launches bwrap as the group leader instead of an uncontained
    inner command.
    */
    return this.nativeBackend.runStreaming(shellCommand(detect.path ?? "bwrap", bwrapCommandArgs(policyArgs, command)), options);
  }

  async dispose(): Promise<void> {
    this.useNativeFallback = false;
    this.pnpmStorePathByCwd.clear();
  }

  private async resolvePnpmStorePath(cwd: string): Promise<string> {
    const cached = this.pnpmStorePathByCwd.get(cwd);
    if (cached) return cached;
    let resolved = `${process.env.HOME ?? ""}/.local/share/pnpm`;
    try {
      const { stdout } = await execAsync("pnpm store path --silent", {
        cwd,
        timeout: 10_000,
        maxBuffer: 256 * 1024,
        encoding: "utf-8",
      });
      resolved = stdout.trim() || resolved;
    } catch {
      // fallback path above
    }
    this.pnpmStorePathByCwd.set(cwd, resolved);
    return resolved;
  }

  private runBwrapSpawn(command: string, args: string[], options: SandboxRunOptions): Promise<SandboxRunResult> {
    return new Promise((resolve) => {
      const child = spawn(command, args, {
        cwd: options.cwd,
        stdio: ["ignore", "pipe", "pipe"],
      });

      const stdoutChunks: Buffer[] = [];
      const stderrChunks: Buffer[] = [];
      let stdoutBytes = 0;
      let stderrBytes = 0;
      let timedOut = false;
      let bufferExceeded = false;
      let spawnError: Error | undefined;

      const timeoutHandle = setTimeout(() => {
        timedOut = true;
        child.kill("SIGTERM");
      }, options.timeoutMs);

      const maxBuffer = options.maxBuffer;
      const onChunk = (target: Buffer[], chunk: Buffer, isStdout: boolean): void => {
        if (bufferExceeded) return;
        if (isStdout) {
          stdoutBytes += chunk.length;
        } else {
          stderrBytes += chunk.length;
        }
        if (stdoutBytes + stderrBytes > maxBuffer) {
          bufferExceeded = true;
          child.kill("SIGTERM");
          return;
        }
        target.push(chunk);
      };

      child.stdout?.on("data", (chunk: Buffer | string) => {
        onChunk(stdoutChunks, Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk), true);
      });
      child.stderr?.on("data", (chunk: Buffer | string) => {
        onChunk(stderrChunks, Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk), false);
      });

      child.on("error", (error) => {
        spawnError = error;
      });

      child.on("close", (code, signal) => {
        clearTimeout(timeoutHandle);
        resolve({
          stdout: Buffer.concat(stdoutChunks).toString(options.encoding ?? "utf-8"),
          stderr: Buffer.concat(stderrChunks).toString(options.encoding ?? "utf-8"),
          exitCode: code,
          signal,
          timedOut,
          bufferExceeded,
          spawnError,
        });
      });
    });
  }
}

function shellCommand(command: string, args: readonly string[]): string {
  return [command, ...args].map((part) => `'${part.replace(/'/g, `'\\''`)}'`).join(" ");
}
