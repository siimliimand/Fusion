// Exit-code coverage for the inert-sync-lane ratchet: a RISE fails, and an unrecorded DROP fails too.
/*
FNXC:WorkflowResolvedColumns 2026-07-31-23:45:
A RATCHET THAT ONLY TIGHTENS ON REQUEST DOES NOT RATCHET, and nothing tested this one's exit codes.

The rise path was always an error. The DROP path only warned and exited 0, which leaves the
allowance stale-high and the gate slack by exactly the size of the drop.

Measured, and the example is mine: #3065 replaced three
`to === parked.complete || to === parked.archived` guards with `parked.terminal.has(to)` and took the
count 20 -> 18. I did not re-record, nothing failed, and `main` then carried a baseline of 20 against
a real count of 18 — two free slots in the gate whose whole purpose is to stop this class growing.
Two new inert conversions would have passed.

Its sibling `check-lane-wiring.mjs` already exits 1 on an unrecorded drop and says why. These two
gates guard the same program and must not disagree about how seriously they take their own ledger.

Driven by RUNNING the script against a temp baseline, not by importing a helper: the exit code IS the
contract — a version that printed the right warning and still exited 0 would satisfy any assertion
about its output.
*/
import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, copyFileSync, rmSync, readdirSync } from "node:fs";
import { join, resolve } from "node:path";

const REPO_ROOT = resolve(import.meta.dirname, "../..");
const SCRIPT = join(REPO_ROOT, "scripts/check-inert-sync-lane-conversions.mjs");

/*
FNXC:WorkflowResolvedColumns 2026-12-08-10:07:
SCRATCH FIXTURES LIVE OR DIE BY THE GIT STATUS THEY LEAVE BEHIND. This suite used to stage its
probes directly in the tracked packages/engine/src/ and swap the tracked baseline
(scripts/lib/inert-sync-lane-baseline.json) with restore-in-finally cleanup, so a SIGKILLed
verification run (the soft-cap watchdog kills long lanes mid-suite) left untracked probe files and a
modified tracked baseline behind — residue that git status consumers (the code-review gate's
uncommitted-source refusal, merger scope checks, content-hash caches) then read as dirt. That fired
twice during KB-038.

The fix is structural, not a cleanup patch: every case below runs a COPY of the gate script inside
its own per-test scratch tree under REPO_ROOT/.fusion/tmp/ (gitignored via the existing .fusion/
entry, and never scanned by the real gate, whose skip list only excludes node_modules/dist/.git/
__tests__ from a `packages` scan). The copied script's repository-root calculation —
resolve(dirname(import.meta.url), "..") — makes the copy scan the scratch tree instead of the real
one (the same mechanism the old "fails closed" case already proved). Probes are written to
<scratch>/packages/engine/src/, baselines to <scratch>/scripts/lib/, and the tracked baseline is
never read, written, or backed up again, so a kill at any instant leaves nothing git can see.
rmSync(force)-before-write was rejected: it narrows the window, but a kill between writeFileSync and
its finally still leaves residue, while the gitignored location removes the failure mode by
construction. Node's ESM resolver finds the gate's `typescript` import from scratch-tree depth by
walking ancestor node_modules up to the repository root (validated end to end).

The module-load sweep below removes legacy `__probe-inert-*.ts` / `.inert-sync-empty-*` leftovers
from pre-fix killed runs on any checkout that next runs this suite — bounded non-recursive
readdirSync passes over two known directories, never a directory walk.
*/

/** Gitignored in-repo scratch root every per-test tree lives under; sweep and staging both stay inside it. */
const SCRATCH_ROOT = join(REPO_ROOT, ".fusion", "tmp");

/* Sweep legacy residue from pre-fix killed runs. Idempotent, force-rm, and bounded to two known
   directory listings; a failure here must never stop the suite, only warn. */
function sweepLegacyResidue() {
  const legacyTargets = [];
  try {
    const engineSrc = join(REPO_ROOT, "packages", "engine", "src");
    for (const entry of readdirSync(engineSrc)) {
      if (/^__probe-inert-.*\.ts$/.test(entry)) legacyTargets.push(join(engineSrc, entry));
    }
  } catch {
    /* packages/engine/src unreadable or absent — nothing to sweep there. */
  }
  try {
    for (const entry of readdirSync(REPO_ROOT)) {
      if (/^\.inert-sync-empty-/.test(entry)) legacyTargets.push(join(REPO_ROOT, entry));
    }
  } catch {
    /* Repository root unreadable — nothing to sweep there. */
  }
  for (const target of legacyTargets) {
    try {
      rmSync(target, { recursive: true, force: true });
    } catch (error) {
      console.warn(`inert-sync-lane-tests: could not sweep legacy residue ${target}: ${error?.message ?? error}`);
    }
  }
  return legacyTargets.length;
}
sweepLegacyResidue();

/**
 * Per-test scratch tree hosting a COPY of the gate script, so the copy's own repository-root
 * calculation scans the tree (and only the tree) this test staged — never the real packages/.
 */
function createGateScratchTree(label) {
  mkdirSync(SCRATCH_ROOT, { recursive: true });
  const root = mkdtempSync(join(SCRATCH_ROOT, `inert-gate-${label}-`));
  mkdirSync(join(root, "scripts", "lib"), { recursive: true });
  mkdirSync(join(root, "packages", "engine", "src"), { recursive: true });
  const tree = {
    root,
    script: join(root, "scripts", "check-inert-sync-lane-conversions.mjs"),
    baseline: join(root, "scripts", "lib", "inert-sync-lane-baseline.json"),
    /** Same name and path the probe would have had in the real tree, so byFile keys are unchanged. */
    probePath: (name) => join(root, "packages", "engine", "src", `__probe-inert-${name}.ts`),
    runGate: (args = []) => spawnSync(process.execPath, [tree.script, ...args], { cwd: root, encoding: "utf8" }),
    /** The gate's own view of this scratch tree, so cases start from reality rather than a constant. */
    updateBaseline: () => {
      const result = tree.runGate(["--update-baseline"]);
      assert.equal(result.status, 0, `--update-baseline should succeed in the scratch tree:\n${result.stdout}${result.stderr}`);
      return JSON.parse(readFileSync(tree.baseline, "utf8"));
    },
    writeBaseline: (baseline) => {
      writeFileSync(tree.baseline, `${JSON.stringify(baseline, null, 2)}\n`);
    },
    dispose: () => rmSync(root, { recursive: true, force: true }),
  };
  copyFileSync(SCRIPT, tree.script);
  tree.writeBaseline({ total: 0, byFile: {} });
  return tree;
}

/** One counted guard for the baseline-behaviour cases, reusing the probe content shape. */
const SYNTHETIC_SOURCE_LINES = [
  `import { resolveTaskWorkflowIrSync } from "@fusion/core";`,
  `function localSync(store: unknown, id: string) { return resolveTaskWorkflowIrSync(store as never, id); }`,
  `export function syntheticSource(store: unknown, id: string, column: string) { const lanes = localSync(store, id); return column === lanes.hold; }`,
  "",
];

/*
FNXC:WorkflowResolvedColumns 2026-07-31-23:50:
DELIBERATELY NOT "the committed baseline matches the tree". That asserts a property of the REPO at a
moment, not of this gate, so it goes red whenever someone else lands an unrecorded change — which is
exactly what happened here: #3114 took `triage.ts` 7 -> 8 and my first version of this file failed for
a reason that has nothing to do with the code under test.

CI already runs the gate itself; a unit test that duplicates that check only adds a second, more
confusing way to learn the same thing. Every case below drives the gate against a baseline it
constructs, so they pass or fail on the gate's behaviour alone.
*/
test("a baseline that matches the tree exactly passes", () => {
  const tree = createGateScratchTree("matches");
  try {
    writeFileSync(join(tree.root, "packages/engine/src/synthetic-source.ts"), SYNTHETIC_SOURCE_LINES.join("\n"));
    const counts = tree.updateBaseline();
    tree.writeBaseline(counts);
    const result = tree.runGate();
    /* Constructed from the live counts of the scanned tree rather than a constant, so an unrelated
       unrecorded change elsewhere in the repo cannot turn this red. */
    assert.equal(result.status, 0, `gate should pass on a matching baseline:\n${result.stdout}${result.stderr}`);
  } finally { tree.dispose(); }
});

test("an unrecorded DROP fails, so the allowance cannot stay stale-high", () => {
  const tree = createGateScratchTree("drop");
  try {
    writeFileSync(join(tree.root, "packages/engine/src/synthetic-source.ts"), SYNTHETIC_SOURCE_LINES.join("\n"));
    const counts = tree.updateBaseline();
    tree.writeBaseline({
      total: counts.total + 2,
      byFile: Object.fromEntries(Object.entries(counts.byFile).map(([f, n]) => [f, n + 2])),
    });
    const result = tree.runGate();
    assert.equal(result.status, 1, "a baseline higher than the real count must fail, not warn");
    /* The message has to name the fix, or the failure is just noise to whoever hits it. */
    assert.match(`${result.stdout}${result.stderr}`, /--update-baseline/);
  } finally { tree.dispose(); }
});

test("a RISE still fails, and names the staged file", () => {
  const tree = createGateScratchTree("rise");
  const probe = tree.probePath("rise");
  writeFileSync(probe, [
    `import { resolveTaskWorkflowIrSync } from "@fusion/core";`,
    `function localSync(store: unknown, id: string) { return resolveTaskWorkflowIrSync(store as never, id); }`,
    `export function probe(store: unknown, id: string, column: string) { const lanes = localSync(store, id); return column === lanes.hold; }`,
    "",
  ].join("\n"));
  try {
    const result = tree.runGate();
    assert.equal(result.status, 1, "more inert conversions than the baseline must fail");
    assert.match(`${result.stdout}${result.stderr}`, /__probe-inert-rise\.ts/);
  } finally { tree.dispose(); }
});

/*
ANTI-VACUITY. The two cases above mutate the baseline, so they would both keep passing if the gate
stopped scanning any source at all and simply compared a number to itself. This asserts the scan
still finds the guards it is supposed to be counting.
*/
test("the gate scans a staged source even with a zero baseline", () => {
  const tree = createGateScratchTree("scan");
  writeFileSync(tree.probePath("scan"), [
    `import { resolveTaskWorkflowIrSync } from "@fusion/core";`,
    `function localSync(store: unknown, id: string) { return resolveTaskWorkflowIrSync(store as never, id); }`,
    `export function probe(store: unknown, id: string, column: string) { return column === localSync(store, id).hold; }`,
    "",
  ].join("\n"));
  try { assert.equal(tree.updateBaseline().byFile["packages/engine/src/__probe-inert-scan.ts"], 1); }
  finally { tree.dispose(); }
});

/*
FNXC:WorkflowResolvedColumns 2026-07-31-23:59:
THE INITIALIZER IS NOT ALWAYS THE CALL — the shape that evaded this gate, now pinned.

`syncLaneLocals` registered a local only when its initializer WAS a call expression, so the
payload-first/sync-fallback form slipped past entirely:

    const sync = payload ? undefined : localSync(store, id);
    return column === sync?.hold;          // inert, and counted as nothing

That matters more than the inline spelling the header already covers, because this shape is the one
authors are STEERED toward: falling back to the sync resolver is better than falling back to legacy
literals (it is best-effort under legacy SQLite; a literal can never be right on a renamed board), so
writing the guard well is what made it invisible. A ratchet that goes quiet exactly when the code
improves is worse than none.

Driven through a real file in the scanned tree rather than a unit call, because the bug was in which
nodes the scan VISITS — a helper-level assertion would have been written against the same wrong
mental model that produced the gap.

The two-hop form this case originally listed as an open gap — sync local -> object literal ->
comparison — is covered by the chained case below; the gap was closed in the same branch.
*/
test("counts a sync lane reached through a CONDITIONAL initializer, not just a direct call", () => {
  const tree = createGateScratchTree("conditional");
  writeFileSync(tree.probePath("conditional"), [
    `import { resolveTaskWorkflowIrSync } from "@fusion/core";`,
    `function localSync(store: unknown, id: string) { return resolveTaskWorkflowIrSync(store as never, id); }`,
    `export function probe(store: unknown, id: string, column: string, payload: { hold?: string } | undefined): boolean {`,
    `  const sync = payload ? undefined : localSync(store, id);`,
    `  return column === sync?.hold;`,
    `}`,
    "",
  ].join("\n"));
  try {
    const counts = tree.updateBaseline();
    assert.equal(
      counts.byFile["packages/engine/src/__probe-inert-conditional.ts"],
      1,
      "the conditional-initializer shape must be counted; before this fix the scan reported nothing for it",
    );
  } finally {
    tree.dispose();
  }
});

/*
FNXC:WorkflowResolvedColumns 2026-07-31-23:59:
THE SECOND HOP, which the case above explicitly left open.

A sync local laundered through an object literal reached the guards while the scan saw nothing:

    const sync  = payload ? undefined : localSync(store, id);
    const lanes = { hold: payload?.hold ?? sync?.hold ?? "todo" };
    if (from !== lanes.hold) …            // inert, counted as nothing

`executor.ts` is written exactly this way, and MEASURED it reported ZERO counted guards while the
sync resolver was still present and still answering with the default board whenever the payload is
absent. With the fix that file reports 2 — the two guards that genuinely remain after its dead
helper is deleted.

The chained case is in the probe on purpose: laundering can go `a -> b -> c`, and a single pass
would catch only the first link. That is the same one-pass mistake this file's earlier cases record,
made twice already in this scanner.
*/
test("counts a sync lane laundered through an object literal, including a chain", () => {
  const tree = createGateScratchTree("twohop");
  writeFileSync(tree.probePath("twohop"), [
    `import { resolveTaskWorkflowIrSync } from "@fusion/core";`,
    `function localSync(store: unknown, id: string) { return resolveTaskWorkflowIrSync(store as never, id); }`,
    `export function probe(store: unknown, id: string, from: string, payload: { hold?: string } | undefined): boolean {`,
    `  const sync = payload ? undefined : localSync(store, id);`,
    `  const lanes = { hold: payload?.hold ?? sync?.hold ?? "todo" };`,
    `  const relayed = { hold: lanes.hold };`,
    `  return from !== relayed.hold;`,
    `}`,
    "",
  ].join("\n"));
  try {
    const counts = tree.updateBaseline();
    assert.equal(
      counts.byFile["packages/engine/src/__probe-inert-twohop.ts"],
      1,
      "a sync lane rebuilt into an object (and relayed again) must still be counted",
    );
  } finally {
    tree.dispose();
  }
});

/*
FNXC:LifecycleColumnCensus 2026-07-31-23:59 (review finding on #3169):
A local named `$sync` could not be matched at all. The propagation step built `\b${name}\b` from raw
source text, so `$` was read as an ANCHOR and the pattern never fired — a laundered guard silently
uncounted, which is the exact failure this scanner exists to prevent. `_sync` is wrong for the
related reason that `\b` does not assert an identifier boundary next to `_`.

`$` is a legal and common identifier character, so this is a shape the codebase can produce today.
*/
test("matches a laundered sync local whose name contains regex metacharacters", () => {
  const tree = createGateScratchTree("dollar");
  writeFileSync(tree.probePath("dollar"), [
    `import { resolveTaskWorkflowIrSync } from "@fusion/core";`,
    `function localSync(store: unknown, id: string) { return resolveTaskWorkflowIrSync(store as never, id); }`,
    `export function probe(store: unknown, id: string, from: string, payload: { hold?: string } | undefined): boolean {`,
    `  const $sync = payload ? undefined : localSync(store, id);`,
    `  const lanes = { hold: payload?.hold ?? $sync?.hold ?? "todo" };`,
    `  return from !== lanes.hold;`,
    `}`,
    "",
  ].join("\n"));
  try {
    const counts = tree.updateBaseline();
    assert.equal(
      counts.byFile["packages/engine/src/__probe-inert-dollar.ts"],
      1,
      "a sync local named `$sync` must still be followed into the object it is laundered through",
    );
  } finally {
    tree.dispose();
  }
});

/*
FNXC:LifecycleColumnCensus 2026-07-31-23:59 (review finding on #3169 — OVER-approximation):
Propagation is PER PROPERTY, and these are the negative cases that prove it.

Marking a whole object sync-derived because its text mentioned a local counted guards that read a
sibling LITERAL (`{ hold: sync?.hold, review: "todo" }` made `lanes.review` inert) and matched a
local's NAME appearing as a KEY (`{ sync: "todo" }`) without anything reading it.

Over-counting is not the safe direction for this gate. It inflates the baseline — so the allowance
absorbs real inert conversions later — and it trains readers to skip the report, which this
program's learnings record as exactly how the next genuine finding gets missed.
*/
test("does NOT count a sibling literal in an object that also carries a sync lane", () => {
  const tree = createGateScratchTree("mixed");
  writeFileSync(tree.probePath("mixed"), [
    `import { resolveTaskWorkflowIrSync } from "@fusion/core";`,
    `function localSync(store: unknown, id: string) { return resolveTaskWorkflowIrSync(store as never, id); }`,
    `export function probe(store: unknown, id: string, from: string, payload: { hold?: string } | undefined): boolean {`,
    `  const sync = payload ? undefined : localSync(store, id);`,
    `  const lanes = { hold: payload?.hold ?? sync?.hold ?? "todo", review: "in-review" };`,
    `  return from !== lanes.review;`,
    `}`,
    "",
  ].join("\n"));
  try {
    /* `lanes.hold` IS sync-derived, but nothing reads it here; the only guard reads `lanes.review`,
       which is a literal. So the file must contribute nothing. */
    assert.equal(tree.updateBaseline().byFile["packages/engine/src/__probe-inert-mixed.ts"] ?? 0, 0);
  } finally {
    tree.dispose();
  }
});

test("does NOT count an object whose KEY merely shares a sync local's name", () => {
  const tree = createGateScratchTree("keyname");
  writeFileSync(tree.probePath("keyname"), [
    `import { resolveTaskWorkflowIrSync } from "@fusion/core";`,
    `function localSync(store: unknown, id: string) { return resolveTaskWorkflowIrSync(store as never, id); }`,
    `export function probe(store: unknown, id: string, from: string, payload: { hold?: string } | undefined): boolean {`,
    `  const sync = payload ? undefined : localSync(store, id);`,
    `  void sync;`,
    `  const lanes = { sync: "todo", hold: "todo" };`,
    `  return from !== lanes.hold;`,
    `}`,
    "",
  ].join("\n"));
  try {
    assert.equal(tree.updateBaseline().byFile["packages/engine/src/__probe-inert-keyname.ts"] ?? 0, 0);
  } finally {
    tree.dispose();
  }
});

test("counts a tainted role inside an array/filter membership receiver once", () => {
  const tree = createGateScratchTree("membership");
  writeFileSync(tree.probePath("membership"), [
    `import { resolveTaskWorkflowIrSync } from "@fusion/core";`,
    `function localSync(store: unknown, id: string) { return resolveTaskWorkflowIrSync(store as never, id); }`,
    `export function probe(store: unknown, id: string, column: string) { const lanes = localSync(store, id); return ![lanes.wip, lanes.review].filter(Boolean).includes(column); }`,
    "",
  ].join("\n"));
  try { assert.equal(tree.updateBaseline().byFile["packages/engine/src/__probe-inert-membership.ts"], 1); }
  finally { tree.dispose(); }
});

/*
FNXC:WorkflowResolvedColumns 2026-08-22-00:30:
A zero baseline must not turn a renamed or moved reader into a permanent green. Run a copied checker
from an empty in-repository tree so its own repository-root calculation sees no source while Node can
still resolve TypeScript through this workspace's node_modules.
*/
test("fails closed when the scanned tree has no sync-lane source", () => {
  const tree = createGateScratchTree("fails-closed");
  try {
    const result = tree.runGate();
    assert.equal(result.status, 1);
    assert.match(`${result.stdout}${result.stderr}`, /no resolveTaskWorkflowIrSync source found under/);
  } finally {
    tree.dispose();
  }
});
