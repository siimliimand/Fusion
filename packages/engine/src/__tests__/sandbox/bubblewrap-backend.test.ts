import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { cwd } from "node:process";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { detectMock, execMock } = vi.hoisted(() => ({ detectMock: vi.fn(), execMock: vi.fn() }));

vi.mock("../../sandbox/bubblewrap-detect.js", () => ({
  detectBwrap: detectMock,
}));

// resolvePnpmStorePath shells out through node:child_process exec; pin a
// deterministic (missing) store path so run-path argv tests never depend on the
// host's real pnpm configuration. Only `exec` is replaced — spawn stays real.
vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:child_process")>();
  return { ...actual, exec: execMock };
});

import {
  BubblewrapBackend,
  SandboxUnavailableError,
  buildBwrapRunArgs,
} from "../../sandbox/bubblewrap-backend.js";
import { SandboxPolicyError, policyToBwrapArgs } from "../../sandbox/bubblewrap-policy.js";
import type { SandboxBackend, SandboxRunResult } from "../../sandbox/types.js";

// Default: exec resolves to a store path that does not exist on disk. Every
// implementation must invoke the callback — a silent callback would hang the
// promisified await inside resolvePnpmStorePath.
execMock.mockImplementation(
  (_command: string, _options: unknown, callback: (error: null, out: { stdout: string; stderr: string }) => void) => {
    callback(null, { stdout: "/kb068-deterministic-missing-store/v11\n", stderr: "" });
    return undefined;
  },
);

/** Collects the source path of every --bind/--ro-bind occurrence in an argv list. */
function bindsOf(args: readonly string[]): string[] {
  const targets: string[] = [];
  for (let index = 0; index < args.length; index += 1) {
    if (args[index] === "--bind" || args[index] === "--ro-bind") {
      targets.push(args[index + 1]);
    }
  }
  return targets;
}

describe("BubblewrapBackend", () => {
  beforeEach(() => {
    detectMock.mockReset();
  });

  it("reports bubblewrap capabilities", () => {
    const backend = new BubblewrapBackend();
    expect(backend.capabilities().id).toBe("bubblewrap");
    expect(backend.capabilities().supportsFilesystemPolicy).toBe(true);
  });

  it("throws on prepare when bwrap unavailable and fail-hard", async () => {
    detectMock.mockResolvedValue({ available: false, reason: "not-installed" });
    const backend = new BubblewrapBackend();

    await expect(backend.prepare({ allowNetwork: true })).rejects.toBeInstanceOf(SandboxUnavailableError);
  });

  it("falls back to native when requested", async () => {
    detectMock.mockResolvedValue({ available: false, reason: "not-installed" });
    const runResult: SandboxRunResult = {
      stdout: "native",
      stderr: "",
      exitCode: 0,
      signal: null,
      timedOut: false,
      bufferExceeded: false,
    };

    const nativeStub: SandboxBackend = {
      capabilities: () => ({ id: "native", supportsNetworkPolicy: false, supportsFilesystemPolicy: false, supportsStreaming: true, platform: "any" }),
      prepare: vi.fn(async () => undefined),
      run: vi.fn(async () => runResult),
      runStreaming: vi.fn(async () => ({ outcome: "success" as const, stdout: "", stderr: "", bufferOverflow: false })),
      dispose: vi.fn(async () => undefined),
    };

    const backend = new BubblewrapBackend(nativeStub);
    await backend.prepare({ allowNetwork: true, env: {}, allowedReadPaths: [], allowedWritePaths: [], failureMode: "fallback-native" } as any);

    const result = await backend.run("echo hi", { cwd: cwd(), timeoutMs: 1_000, maxBuffer: 1024, encoding: "utf-8" });
    expect(result.stdout).toBe("native");
    expect(nativeStub.run).toHaveBeenCalled();
  });

  it("attempts bwrap execution when available", async () => {
    detectMock.mockResolvedValue({ available: true, path: "/usr/bin/test-bwrap" });
    const runBwrap = vi.fn(async (): Promise<SandboxRunResult> => ({
      stdout: "hello\n",
      stderr: "",
      exitCode: 0,
      signal: null,
      timedOut: false,
      bufferExceeded: false,
    }));
    const backend = new BubblewrapBackend(undefined, runBwrap);
    await backend.prepare({ allowNetwork: true });

    const result = await backend.run("echo hello", {
      cwd: cwd(),
      timeoutMs: 5_000,
      maxBuffer: 1024 * 1024,
      encoding: "utf-8",
    });

    expect(result.stdout).toBe("hello\n");
    expect(runBwrap).toHaveBeenCalledOnce();
    const [command, args] = runBwrap.mock.calls[0];
    expect(command).toBe("/usr/bin/test-bwrap");
    expect(args.at(-3)).toBe("/bin/sh");
    expect(args.at(-2)).toBe("-lc");
    expect(args.at(-1)).toBe("echo hello");
  });

  it("binds the existing worktree when running through the shared argv builder", async () => {
    detectMock.mockResolvedValue({ available: true, path: "/usr/bin/test-bwrap" });
    const runBwrap = vi.fn(async (): Promise<SandboxRunResult> => ({
      stdout: "hello\n",
      stderr: "",
      exitCode: 0,
      signal: null,
      timedOut: false,
      bufferExceeded: false,
    }));
    const backend = new BubblewrapBackend(undefined, runBwrap);
    await backend.prepare({ allowNetwork: true });

    await backend.run("echo hello", {
      cwd: cwd(),
      timeoutMs: 5_000,
      maxBuffer: 1024 * 1024,
      encoding: "utf-8",
    });

    const [, args] = runBwrap.mock.calls[0];
    const bindIndex = args.indexOf("--bind");
    expect(bindIndex).toBeGreaterThan(-1);
    expect(args[bindIndex + 1]).toBe(cwd());
    expect(args[bindIndex + 2]).toBe(cwd());
    expect(args.at(-3)).toBe("/bin/sh");
    expect(args.at(-2)).toBe("-lc");
    expect(args.at(-1)).toBe("echo hello");
  });

  it("omits the resolved package-store bind when the resolved path does not exist on disk", async () => {
    detectMock.mockResolvedValue({ available: true, path: "/usr/bin/test-bwrap" });
    const runBwrap = vi.fn(async (): Promise<SandboxRunResult> => ({
      stdout: "hello\n",
      stderr: "",
      exitCode: 0,
      signal: null,
      timedOut: false,
      bufferExceeded: false,
    }));
    const backend = new BubblewrapBackend(undefined, runBwrap);
    await backend.prepare({ allowNetwork: true });

    await backend.run("echo hello", {
      cwd: cwd(),
      timeoutMs: 5_000,
      maxBuffer: 1024 * 1024,
      encoding: "utf-8",
    });

    const [, args] = runBwrap.mock.calls[0];
    expect(args.join("\u0000")).not.toContain("/kb068-deterministic-missing-store/v11");
    const bindIndex = args.indexOf("--bind");
    expect(bindIndex).toBeGreaterThan(-1);
    expect(args[bindIndex + 1]).toBe(cwd());
  });
});

/*
FNXC:WorkspaceSandbox 2026-12-08-10:03:
KB-068 regression coverage for the shared argv builder: a sandbox run must not abort because an
optional bind source (resolved package-store path, optional system dirs) is absent on the host,
while binds for existing paths stay byte-identical to the previous unfiltered behavior.
*/
describe("buildBwrapRunArgs", () => {
  const createdDirs: string[] = [];

  const tempDir = (): string => {
    const dir = mkdtempSync(join(tmpdir(), "kb068-argv-"));
    createdDirs.push(dir);
    return dir;
  };

  const missingDir = (name: string): string => {
    const path = join(tmpdir(), name);
    rmSync(path, { force: true, recursive: true });
    return path;
  };

  afterEach(() => {
    while (createdDirs.length) {
      rmSync(createdDirs.pop()!, { force: true, recursive: true });
    }
  });

  it("omits binds for a nonexistent package-store path but keeps the existing worktree bind", () => {
    const worktree = tempDir();
    const missingStore = missingDir("kb068-missing-store-v11");

    const args = buildBwrapRunArgs({ allowNetwork: true }, { cwd: worktree, pnpmStorePath: missingStore });

    expect(bindsOf(args)).toContain(worktree);
    expect(bindsOf(args)).not.toContain(missingStore);
    expect(args.join("\u0000")).not.toContain(missingStore);
  });

  it("omits missing optional read paths from the readonly binds", () => {
    const worktree = tempDir();
    const missingRead = missingDir("kb068-missing-optional-read");

    const args = buildBwrapRunArgs(
      { allowNetwork: true, allowedReadPaths: [missingRead] },
      { cwd: worktree, pnpmStorePath: worktree },
    );

    expect(bindsOf(args)).not.toContain(missingRead);
  });

  it("keeps argv identical to the default existence predicate when every path exists", () => {
    const worktree = tempDir();
    const store = tempDir();
    const optionalRead = tempDir();
    const policy = { allowNetwork: true, allowedReadPaths: [optionalRead] };
    const ctx = { cwd: worktree, pnpmStorePath: store };

    const filtered = buildBwrapRunArgs(policy, ctx);
    const unfiltered = policyToBwrapArgs(policy, {
      worktreePath: ctx.cwd,
      repoRootPath: ctx.cwd,
      pnpmStorePath: ctx.pnpmStorePath,
      nodeBinPath: process.execPath,
      homeDir: process.env.HOME ?? "",
      envSource: process.env,
    });

    expect(filtered).toEqual(unfiltered);
    const targets = bindsOf(filtered);
    expect(targets).toContain(worktree);
    expect(targets).toContain(store);
    expect(targets).toContain(optionalRead);
  });

  it("still refuses reserved port 4040 policies", () => {
    const worktree = tempDir();

    expect(() =>
      buildBwrapRunArgs(
        { allowNetwork: true, allowedPorts: [4040] },
        { cwd: worktree, pnpmStorePath: worktree },
      ),
    ).toThrow(SandboxPolicyError);
  });
});
