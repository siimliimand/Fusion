import { access, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  classifyVerificationScope,
  defaultVerificationTimeoutMs,
  detectMissingWorkspaceEntry,
  execWithProcessGroup,
  runVerificationCommand,
  VERIFICATION_TIMEOUT_PACKAGE_MS,
  VERIFICATION_TIMEOUT_WORKSPACE_MS,
} from "../execution/verification-utils.js";
import { __resetSandboxBackendForTests, __setSandboxBackendForTests, type SandboxBackend } from "../sandbox/index.js";
import { withTestFileStagger } from "../concurrency/verification-file-stagger.js";

function makeStub(overrides: Partial<SandboxBackend> = {}): SandboxBackend {
  return {
    capabilities: () => ({ id: "native", supportsNetworkPolicy: false, supportsFilesystemPolicy: false, supportsStreaming: true, platform: "any" }),
    prepare: async () => {},
    run: vi.fn(),
    runStreaming: vi.fn(),
    dispose: async () => {},
    ...overrides,
  };
}

/*
FNXC:VerificationFileStagger 2026-11-12-22:13:
Wiring-mock for the stagger insertion in the shared runner (mirrors
run-verification-command.test.ts): withTestFileStagger becomes a spy that keeps
extractStaggerTestFileKeys real. The runner passes every command through the stagger seam;
the LOCK path is only entered when classification finds test-file keys, and
staggerLockPathCalls counts exactly that, so a zero-key command is observable as
seam-called-but-lock-path-never-entered. A stub sandbox backend pins the run result
deterministically (no dependence on the host's resolved backend), and the wiring command
uses the cheap `false && vitest run ...` short-circuit shape — no slow real vitest spawn.
*/
let staggerLockPathCalls = 0;
vi.mock("../concurrency/verification-file-stagger.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../concurrency/verification-file-stagger.js")>();
  return {
    ...actual,
    withTestFileStagger: vi.fn(
      (params: { command: string; cwd?: string; signal?: AbortSignal; taskId?: string; run: () => Promise<unknown> }) => {
        const keys = actual.extractStaggerTestFileKeys(params.command, params.cwd);
        if (keys.length === 0) return params.run();
        staggerLockPathCalls++;
        return actual.withTestFileStagger(params);
      },
    ),
  };
});

const onPosix = process.platform !== "win32";
const itPosix = onPosix ? it : it.skip;

describe("scope-aware verification default timeout", () => {
  it("classifies pnpm --filter / -F commands as package-scoped", () => {
    expect(classifyVerificationScope("pnpm --filter @fusion/dashboard test")).toBe("package");
    expect(classifyVerificationScope("pnpm -w --filter @fusion/core exec vitest run src/a.test.ts")).toBe("package");
    expect(classifyVerificationScope("pnpm -F @runfusion/fusion test")).toBe("package");
  });

  it("classifies root-level commands as workspace-scoped", () => {
    expect(classifyVerificationScope("pnpm test")).toBe("workspace");
    expect(classifyVerificationScope("pnpm test:full")).toBe("workspace");
    expect(classifyVerificationScope("npm run verify")).toBe("workspace");
  });

  it("derives the default budget from scope (package 300s, workspace 900s)", () => {
    expect(defaultVerificationTimeoutMs("pnpm --filter @fusion/dashboard test")).toBe(VERIFICATION_TIMEOUT_PACKAGE_MS);
    expect(VERIFICATION_TIMEOUT_PACKAGE_MS).toBe(300_000);
    expect(defaultVerificationTimeoutMs("pnpm test")).toBe(VERIFICATION_TIMEOUT_WORKSPACE_MS);
    expect(VERIFICATION_TIMEOUT_WORKSPACE_MS).toBe(900_000);
  });
});

describe("execWithProcessGroup", { timeout: 10_000 }, () => {
  let tempDir: string;

  beforeEach(async () => {
    tempDir = await mkdtemp(join(tmpdir(), "fn-verification-utils-"));
  });

  afterEach(async () => {
    await rm(tempDir, { recursive: true, force: true });
  });

  it("reports buffer overflow while preserving capped stdout", async () => {
    const result = await execWithProcessGroup(
      `${JSON.stringify(process.execPath)} -e "process.stdout.write('x'.repeat(128))"`,
      { cwd: tempDir, timeout: 1_000, maxBuffer: 12 },
    );

    expect(result).toEqual({
      stdout: "x".repeat(12),
      stderr: "",
      bufferOverflow: true,
    });
  });

  it("rejects and kills the command when the abort signal fires", async () => {
    const controller = new AbortController();
    const promise = execWithProcessGroup(
      `${JSON.stringify(process.execPath)} -e "setInterval(() => {}, 1000)"`,
      { cwd: tempDir, timeout: 5_000, maxBuffer: 1_024, signal: controller.signal },
    );

    setTimeout(() => controller.abort(), 50);

    await expect(promise).rejects.toMatchObject({
      code: "ABORT_ERR",
      aborted: true,
      killed: true,
    });
  });

  itPosix("times out and terminates child processes in the spawned process group", async () => {
    const markerPath = join(tempDir, "descendant-survived.txt");
    const parentScriptPath = join(tempDir, "spawn-descendant.cjs");
    await writeFile(
      parentScriptPath,
      `
const { spawn } = require("node:child_process");
spawn(process.execPath, [
  "-e",
  "setTimeout(() => require('node:fs').writeFileSync(process.env.MARKER, 'survived'), 450)",
], {
  env: { ...process.env, MARKER: process.argv[2] },
  stdio: "ignore",
}).unref();
setInterval(() => {}, 1000);
`,
      "utf-8",
    );

    await expect(execWithProcessGroup(
      `${JSON.stringify(process.execPath)} ${JSON.stringify(parentScriptPath)} ${JSON.stringify(markerPath)}`,
      { cwd: tempDir, timeout: 75, maxBuffer: 1_024 },
    )).rejects.toMatchObject({
      code: "ETIMEDOUT",
      killed: true,
    });

    await delay(700);
    await expect(access(markerPath)).rejects.toThrow();
  });
});

describe("detectMissingWorkspaceEntry", () => {
  it("matches @fusion package names from stderr", () => {
    expect(
      detectMissingWorkspaceEntry('Error: Failed to resolve entry for package "@fusion/dashboard" from vite'),
    ).toEqual({ packageName: "@fusion/dashboard" });
  });

  it("matches @fusion-plugin-examples package names from stderr", () => {
    expect(
      detectMissingWorkspaceEntry('Failed to resolve entry for package "@fusion-plugin-examples/hermes-runtime"'),
    ).toEqual({ packageName: "@fusion-plugin-examples/hermes-runtime" });
  });

  it("returns null for unrelated stderr", () => {
    expect(detectMissingWorkspaceEntry("Some different failure output")).toBeNull();
  });

  it("returns null for truncated messages without closing quote", () => {
    expect(detectMissingWorkspaceEntry('Failed to resolve entry for package "@fusion/da')).toBeNull();
  });

  it("finds matches in stdout when stderr does not contain one", () => {
    expect(
      detectMissingWorkspaceEntry("no error in stderr", 'Failed to resolve entry for package "@fusion/core" in stdout'),
    ).toEqual({ packageName: "@fusion/core" });
  });
});

describe("runVerificationCommand per-test-file stagger wiring", () => {
  const store = {
    logEntry: vi.fn().mockResolvedValue(undefined),
    appendAgentLog: vi.fn().mockResolvedValue(undefined),
  } as any;

  beforeEach(() => {
    vi.mocked(withTestFileStagger).mockClear();
    staggerLockPathCalls = 0;
  });

  afterEach(() => {
    __resetSandboxBackendForTests();
    vi.restoreAllMocks();
  });

  it("wraps a vitest-shaped test command with the expected command, cwd, and taskId", async () => {
    const command = "false && vitest run src/wired.test.ts";
    const runStreaming = vi.fn().mockResolvedValue({
      outcome: "non-zero-exit",
      stdout: "",
      stderr: "boom",
      exitCode: 1,
      signal: null,
    });
    __setSandboxBackendForTests(makeStub({ runStreaming }));

    const result = await runVerificationCommand(store, "/tmp/project", "FN-TEST", command, "test", undefined);

    // The stub pins the non-zero outcome; the stagger seam still wrapped the command.
    expect(result.exitCode).toBe(1);
    expect(vi.mocked(withTestFileStagger)).toHaveBeenCalledTimes(1);
    expect(vi.mocked(withTestFileStagger)).toHaveBeenCalledWith(
      expect.objectContaining({ command, cwd: "/tmp/project", taskId: "FN-TEST" }),
    );
    expect(staggerLockPathCalls).toBe(1);
  });

  it("skips the stagger lock for a command naming no test file", async () => {
    const runStreaming = vi.fn().mockResolvedValue({
      outcome: "success",
      stdout: "no-vitest-here",
      stderr: "",
      bufferOverflow: false,
    });
    __setSandboxBackendForTests(makeStub({ runStreaming }));

    const result = await runVerificationCommand(store, "/tmp/project", "FN-TEST", "echo no-vitest-here", "test", undefined);

    expect(result.exitCode).toBe(0);
    // The runner passes every command through the stagger seam; zero-key commands
    // take the pass-through without ever entering the lock path.
    expect(vi.mocked(withTestFileStagger)).toHaveBeenCalledTimes(1);
    expect(staggerLockPathCalls).toBe(0);
  });
});
