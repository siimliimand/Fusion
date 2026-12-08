import { exec } from "node:child_process";
import { cwd } from "node:process";
import { promisify } from "node:util";

import { describe, expect, it } from "vitest";

import { BubblewrapBackend } from "../../sandbox/bubblewrap-backend.js";

/*
FNXC:WorkspaceSandbox 2026-12-08-10:07:
KB-068: the real-bubblewrap integration must execute REAL detection and the REAL backend — it
previously lived in bubblewrap-backend.test.ts behind that file's module-level vi.mock of
bubblewrap-detect.js; its vi.doUnmock + dynamic import left the mock registry active, so the
"real" integration ran against the reset mock and failed deterministically (TypeError reading
'available' at bubblewrap-backend.ts prepare) wherever its presence-only `command -v bwrap` gate
let it run — Full Suite run 48023287260 CI shard 2/4, engine slice timings-shard2-1.json. This
file carries NO module mocks: static real imports only. The environment gate is a FUNCTIONAL
probe — a raw minimal bubblewrap invocation binding only existing standard paths — so it tests
whether the host can create a sandbox at all, never the backend's own argv, meaning backend
regressions still fail loudly here. The test identity is kept verbatim
("BubblewrapBackend > runs real bubblewrap hello integration") so future evidence manifests stay
traceable to the pre-fix history.
*/

export interface BwrapEnvironmentProbe {
  outcome: "capable" | "bwrap-missing" | "sandbox-unusable" | "probe-error";
  detail?: string;
}

export interface BwrapIntegrationGateInput {
  platform: NodeJS.Platform;
  probe: BwrapEnvironmentProbe;
}

export interface BwrapIntegrationGate {
  run: boolean;
  reason?: string;
}

const execAsync = promisify(exec);

let probePromise: Promise<BwrapEnvironmentProbe> | null = null;

/**
 * Single-shot, cached-per-process, bounded environment capability probe.
 * Runs a raw minimal bubblewrap sandbox binding only existing standard paths —
 * it answers "can this host create a bubblewrap sandbox at all", never
 * "does the backend build correct argv".
 */
function probeBwrapEnvironmentOnce(): Promise<BwrapEnvironmentProbe> {
  probePromise ??= probeBwrapEnvironment();
  return probePromise;
}

async function probeBwrapEnvironment(): Promise<BwrapEnvironmentProbe> {
  if (process.platform !== "linux") {
    return { outcome: "bwrap-missing", detail: `bubblewrap sandbox is Linux-only (platform: ${process.platform})` };
  }

  try {
    await execAsync("command -v bwrap", { timeout: 5_000, maxBuffer: 256 * 1024, encoding: "utf-8", shell: "/bin/bash" });
  } catch {
    return { outcome: "bwrap-missing", detail: "bwrap binary not on PATH" };
  }

  try {
    const { stdout } = await execAsync(
      // Static argv: readonly root bind, proc/dev mounts, clearenv + private tmpfs,
      // namespaces on — the minimal sandbox shape. PATH is irrelevant: /bin/sh is
      // exec'd by absolute path and printf is a shell builtin.
      "bwrap --ro-bind / / --proc /proc --dev /dev --clearenv --tmpfs /tmp --die-with-parent --unshare-pid --unshare-uts --unshare-ipc --new-session -- /bin/sh -lc 'printf capable'",
      { timeout: 10_000, maxBuffer: 256 * 1024, encoding: "utf-8" },
    );
    if (stdout.trim() === "capable") {
      return { outcome: "capable" };
    }
    return { outcome: "sandbox-unusable", detail: `probe produced unexpected output: ${stdout.trim().slice(0, 200)}` };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return { outcome: "sandbox-unusable", detail: `bubblewrap could not create a sandbox: ${message.slice(0, 300)}` };
  }
}

/*
FNXC:WorkspaceSandbox 2026-12-08-10:08:
Pure gate decision so the skip policy is unit-testable with injected inputs: platform and probe
outcome in, run-or-skip-with-reason out. The probe stays environment-only; this function owns
policy — non-Linux never runs even if a probe result somehow claims capability.
*/
export function decideBwrapIntegrationGate(input: BwrapIntegrationGateInput): BwrapIntegrationGate {
  if (input.platform !== "linux") {
    return { run: false, reason: `bubblewrap sandbox is Linux-only (platform: ${input.platform})` };
  }
  switch (input.probe.outcome) {
    case "capable":
      return { run: true };
    case "bwrap-missing":
      return { run: false, reason: input.probe.detail ?? "bubblewrap binary not available" };
    case "sandbox-unusable":
      return { run: false, reason: input.probe.detail ?? "bubblewrap could not create a sandbox" };
    case "probe-error":
      return { run: false, reason: `environment probe failed: ${input.probe.detail ?? "unknown"}` };
  }
}

describe("BubblewrapBackend", () => {
  it("runs real bubblewrap hello integration", async (ctx) => {
    const gate = decideBwrapIntegrationGate({ platform: process.platform, probe: await probeBwrapEnvironmentOnce() });
    if (!gate.run) {
      // Runtime skip with the recorded reason — the gate never consults the
      // backend, so a sandbox-code defect still fails loudly on capable hosts.
      console.warn(`[bubblewrap-integration] skip: ${gate.reason}`);
      ctx.skip(gate.reason);
    }

    const backend = new BubblewrapBackend();
    await backend.prepare({ allowNetwork: true });

    const result = await backend.run("echo hello", {
      cwd: cwd(),
      timeoutMs: 5_000,
      maxBuffer: 1024 * 1024,
      encoding: "utf-8",
    });

    expect(result.exitCode).toBe(0);
    expect(result.stdout.trim()).toBe("hello");
  });
});

describe("decideBwrapIntegrationGate", () => {
  it("runs on linux when the probe proves sandbox capability", () => {
    const gate = decideBwrapIntegrationGate({ platform: "linux", probe: { outcome: "capable" } });
    expect(gate).toEqual({ run: true });
  });

  it("skips with a reason when the bwrap binary is missing", () => {
    const gate = decideBwrapIntegrationGate({
      platform: "linux",
      probe: { outcome: "bwrap-missing", detail: "bwrap binary not on PATH" },
    });
    expect(gate.run).toBe(false);
    expect(gate.reason).toBe("bwrap binary not on PATH");
  });

  it("skips with a reason when the sandbox cannot be created", () => {
    const gate = decideBwrapIntegrationGate({
      platform: "linux",
      probe: { outcome: "sandbox-unusable", detail: "bubblewrap could not create a sandbox: namespaces denied" },
    });
    expect(gate.run).toBe(false);
    expect(gate.reason).toContain("namespaces denied");
  });

  it("skips with a reason when the environment probe itself errors", () => {
    const gate = decideBwrapIntegrationGate({
      platform: "linux",
      probe: { outcome: "probe-error", detail: "probe timed out" },
    });
    expect(gate.run).toBe(false);
    expect(gate.reason).toBe("environment probe failed: probe timed out");
  });

  it("skips on non-linux platforms even when a probe result claims capability", () => {
    const gate = decideBwrapIntegrationGate({ platform: "darwin", probe: { outcome: "capable" } });
    expect(gate.run).toBe(false);
    expect(gate.reason).toContain("Linux-only");
    expect(gate.reason).toContain("darwin");
  });
});
