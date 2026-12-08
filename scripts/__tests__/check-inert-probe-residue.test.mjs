// Kill-path acceptance for the inert-sync-lane suite's residue hardening: a mid-suite SIGKILL leaves zero git-visible residue.
/*
FNXC:WorkflowResolvedColumns 2026-12-08-11:14:
THIS FILE IS THE AUTOMATED SYMPTOM ACCEPTANCE FOR THE KB-038 INCIDENT CLASS. Twice during KB-038, a
verification run that was SIGKILLed mid-suite (the soft-cap watchdog kills long lanes) left an
untracked `packages/engine/src/__probe-inert-*.ts` behind — residue the code-review gate's
uncommitted-source refusal then read as dirt and the card was refused twice. The invariant this file
pins: runs of the gate-contract suite (scripts/__tests__/check-inert-sync-lane-conversions.test.mjs)
— clean or killed at ANY instant — leave zero git-status-visible residue in tracked paths. The fix
that makes that true is structural: the suite stages every scratch fixture inside gitignored
per-test trees under .fusion/tmp/ (never in tracked paths, tracked baseline never touched), so
cleanup no longer depends on a finally block that a kill never runs.

The first test reproduces the original failure condition for real: it spawns the suite as a child,
polls the tracked residue locations on a 250 ms interval, and on a first sighting records the
evidence, SIGKILLs the child, and fails citing the sighted residue — the regression path. The
expected post-fix path is the child exiting on its own, after which the assertions prove no probe
files under packages/engine/src, no `.inert-sync-empty-*` directory at the repository root, and a
git status that lists none of those paths with the tracked baseline unmodified. Assertions are
filtered to the residue patterns on purpose: pre-existing unrelated dirt in the worktree must not
false-fail, and whole-repo cleanliness is a different program's contract.

The second test pins the root-cause property the first depends on: the scratch root
(.fusion/tmp/) is actually gitignored. If `.fusion/` is ever un-ignored, the suite's
by-construction safety claim fails loudly here instead of silently regressing into the incident
class above. No .gitignore entries are added for the residue names themselves — masking residue is
not hardening.

Spawn contract: node --test injects NODE_TEST_CONTEXT into its test-file subprocesses, so this
test — itself such a subprocess — must NOT forward process.env verbatim to the grandchild suite.
A forwarded NODE_TEST_CONTEXT flips the grandchild into child-protocol mode (results over the v8
channel, empty stdout, altered exit semantics), which would break the exit-code-0 assertion. The
grandchild is spawned with that variable stripped so it behaves exactly like a shell invocation.

FNXC:WorkflowResolvedColumns 2026-12-08-11:52:
Pre-existing residue IS NOT run-created residue. A checkout carrying legacy leftovers from a
pre-fix killed run (which is itself the incident state) would have the poll sight them before the
child's module-load sweep can clear them, kill the child mid-sweep, and then fail every re-run of
a correct suite with the wrong attribution — the test could never self-heal such a checkout. The
regression path therefore sights only residue NEW relative to a pre-spawn snapshot; the post-exit
cleanliness assertions stay absolute, so a killed run that never cleans up still fails there even
if its residue names collide with the legacy set.

Kill contract: the spawned child is a `node --test` RUNNER whose test file runs as its own
subprocess, with gate grandchildren below that. Killing only the direct child orphans the rest —
observed live during validation: after the runner died, the orphaned test-file subprocess kept
running the suite for another minute, writing more probes and swapping the tracked baseline. The
suite is therefore spawned detached (POSIX process-group leader) and every kill goes through
killSuiteTree(), which takes down the whole group; the plain child.kill() fallback covers Windows.
The abort path above uses the same helper, so the 120 s bound also tears down the entire tree.

The 90 s poll cap is a safety ceiling only — the relocated suite completes in roughly 12 s; the
120 s bound is passed to test()'s options.timeout (Node 22's TestContext has no .timeout() method)
and its abort signal SIGKILLs the spawned suite so the bound also tears down the child. No retries,
no skip conditions: a residue sighting is a failure, not an observation.
*/
import test from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { readdirSync } from "node:fs";
import { join, resolve } from "node:path";

const REPO_ROOT = resolve(import.meta.dirname, "../..");
const SUITE = resolve(import.meta.dirname, "check-inert-sync-lane-conversions.test.mjs");

const PROBE_NAME_PATTERN = /^__probe-inert-.*\.ts$/;
const EMPTY_DIR_NAME_PATTERN = /^\.inert-sync-empty-/;
const BASELINE_REL = "scripts/lib/inert-sync-lane-baseline.json";
const ENGINE_SRC = join(REPO_ROOT, "packages", "engine", "src");
const POLL_INTERVAL_MS = 250;
/* Safety ceiling only — the suite's expected wall time is well under this; a cap hit is a failure. */
const POLL_CAP_MS = 90_000;
const TEST_TIMEOUT_MS = 120_000;

const sleep = (ms) => new Promise((resolveSleep) => setTimeout(resolveSleep, ms));

/** Untracked probe fixtures under the REAL tracked source tree — the original KB-038 residue. */
function probeResidueNames() {
  try {
    return readdirSync(ENGINE_SRC).filter((name) => PROBE_NAME_PATTERN.test(name));
  } catch {
    return []; /* packages/engine/src unreadable or absent — nothing to see there. */
  }
}

/** Legacy pre-fix scratch trees at the repository root. */
function emptyDirResidueNames() {
  try {
    return readdirSync(REPO_ROOT).filter((name) => EMPTY_DIR_NAME_PATTERN.test(name));
  } catch {
    return [];
  }
}

/* Porcelain lines naming one of the residue paths. Filtered, not whole-repo-clean: unrelated dirt
   elsewhere in the worktree is not this invariant's business. */
function gitResidueLines(args) {
  const result = spawnSync("git", ["status", "--porcelain", "-uall", ...args], { cwd: REPO_ROOT, encoding: "utf8" });
  if (result.status !== 0) return [`git status failed (exit ${result.status}): ${result.stderr}`];
  return result.stdout.split("\n").filter((line) =>
    /__probe-inert-[^/]*\.ts/.test(line) || /\.inert-sync-empty-/.test(line) || line.includes(BASELINE_REL)
  );
}

/** Every residue signal in one pass, as human-readable findings for the failure evidence. */
function detectResidue() {
  const findings = [];
  for (const name of probeResidueNames()) findings.push(`untracked probe file packages/engine/src/${name}`);
  for (const name of emptyDirResidueNames()) findings.push(`untracked scratch dir ${name}`);
  for (const line of gitResidueLines(["--", "packages/engine/src", BASELINE_REL])) findings.push(`git status: ${line}`);
  return findings;
}

function childEnv() {
  const env = { ...process.env };
  /* A grandchild `node --test` must run like a shell invocation, not a nested test-file protocol. */
  delete env.NODE_TEST_CONTEXT;
  return env;
}

/* Kill the suite's WHOLE process group (runner -> test-file subprocess -> gate grandchildren), not
   just the direct child; the direct-kill fallback covers platforms without POSIX process groups. */
function killSuiteTree(child) {
  try {
    if (process.platform !== "win32" && child.pid) process.kill(-child.pid, "SIGKILL");
  } catch { /* group already dead */ }
  try { child.kill("SIGKILL"); } catch { /* already dead */ }
}

/** Bounded wait for a child we just SIGKILLed; the test timeout is the outer bound. */
function waitForExit(child) {
  if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve();
  return new Promise((resolveExit) => {
    const timer = setTimeout(resolveExit, 10_000);
    child.once("exit", () => { clearTimeout(timer); resolveExit(); });
  });
}

test("an interrupted run of the gate-contract suite leaves no git-visible residue", { timeout: TEST_TIMEOUT_MS }, async (t) => {
  /* Residue present BEFORE the child spawns is legacy, not run-created; the child's sweep clears
     it moments after boot. Sighting is differential against this snapshot so a stale checkout
     fails only on residue its own run created. */
  const preSpawnResidue = detectResidue();
  const child = spawn(process.execPath, ["--test", SUITE], {
    cwd: REPO_ROOT,
    stdio: ["ignore", "pipe", "pipe"],
    env: childEnv(),
    /* Process-group leader so killSuiteTree() can reach the runner's whole subtree. */
    detached: process.platform !== "win32",
  });
  /* The 120 s bound above aborts t.signal — make it also SIGKILL the spawned suite's whole tree
     so the bound tears everything down instead of leaving orphans past a failed test. */
  t.signal.addEventListener("abort", () => killSuiteTree(child));
  let output = "";
  const collect = (chunk) => {
    output += chunk;
    if (output.length > 16_000) output = output.slice(-8_000);
  };
  child.stdout.setEncoding("utf8");
  child.stderr.setEncoding("utf8");
  child.stdout.on("data", collect);
  child.stderr.on("data", collect);
  let exit = null;
  child.on("exit", (code, signal) => { exit = { code, signal }; });

  const outputTail = () => (output.trim() ? `\n--- suite output (tail) ---\n${output.trim()}` : "");
  const deadline = Date.now() + POLL_CAP_MS;
  let sighted = null;
  while (!exit && !sighted && !t.signal.aborted && Date.now() < deadline) {
    /* Only findings absent from the pre-spawn snapshot are run-created. detectResidue() returns an
       array — a filtered empty array still means "no NEW sighting", keeping the truthiness check honest. */
    const found = detectResidue().filter((finding) => !preSpawnResidue.includes(finding));
    if (found.length > 0) sighted = found;
    else await sleep(POLL_INTERVAL_MS);
  }

  /* Regression path: the suite wrote residue into a tracked location — record it, kill the whole
     tree (a plain child kill orphans the test-file subprocess, which keeps writing), fail. */
  if (sighted) {
    killSuiteTree(child);
    await waitForExit(child);
    assert.fail(
      `the gate-contract suite left git-visible residue while running (KB-038 incident class regressed); sighted:\n` +
      `${sighted.map((finding) => `  - ${finding}`).join("\n")}${outputTail()}`
    );
  }

  /* Safety ceiling, not a wait: no exit and no sighting within the cap is itself a failure. */
  if (!exit) {
    killSuiteTree(child);
    await waitForExit(child);
    assert.fail(
      `${t.signal.aborted ? "the 120s test bound" : `the poll cap of ${POLL_CAP_MS}ms`} elapsed without suite exit or residue sighting; the suite must complete well inside it${outputTail()}`
    );
  }

  /* Expected post-fix path: the suite finished on its own; prove it clean. */
  assert.equal(exit.code, 0, `relocated gate-contract suite should pass (signal: ${exit.signal}):${outputTail()}`);
  assert.deepEqual(probeResidueNames(), [], "no __probe-inert-*.ts under packages/engine/src");
  assert.deepEqual(emptyDirResidueNames(), [], "no .inert-sync-empty-* directories at the repository root");
  const residueLines = gitResidueLines([]);
  assert.deepEqual(
    residueLines,
    [],
    `git status --porcelain -uall must list none of the residue paths:\n${residueLines.map((line) => `  ${line}`).join("\n")}`
  );
  const baselineStatus = spawnSync("git", ["status", "--porcelain", BASELINE_REL], { cwd: REPO_ROOT, encoding: "utf8" });
  assert.equal(baselineStatus.stdout.trim(), "", "tracked baseline scripts/lib/inert-sync-lane-baseline.json must be unmodified");
});

/*
FNXC:WorkflowResolvedColumns 2026-12-08-11:14:
The scratch root's gitignored status IS the hardening's load-bearing property, so it gets its own
red/green wire rather than being assumed. `check-ignore` exits 0 when the path is ignored, so a
future .gitignore edit that un-ignores `.fusion/` turns this red before any residue can hide again.
*/
test("the scratch root the suite relies on is gitignored", () => {
  const result = spawnSync("git", ["check-ignore", "-q", join(".fusion", "tmp", "inert-gate-canary")], { cwd: REPO_ROOT });
  assert.equal(
    result.status, 0,
    ".fusion/tmp/ must be gitignored: the gate-contract suite stages every scratch fixture there, " +
    "so un-ignoring .fusion/ would put that staging directly in git status and defeat the residue hardening"
  );
});
