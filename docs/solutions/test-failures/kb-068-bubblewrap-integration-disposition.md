---
category: test-failures
module: sandbox
status: resolved-fixed
tags:
  - full-suite
  - github-actions
  - vi-mock
  - bubblewrap
  - kb-068
---

# KB-068: Full Suite run 48023287260 shard-2 disposition — bubblewrap hello integration

<!--
FNXC:WorkspaceSandbox 2026-12-08-11:52:
KB-068 disposition record. The incident report guessed a hosted-runner provisioning loss; the
measurement disproved that in three independent ways and found a deterministic test-harness defect
(broken vi.doUnmock unmasking) plus a latent production argv gap (bind of a nonexistent package
-store path). The durable lessons: a presence-only `command -v` gate is NOT an environment gate —
it decides run-vs-skip, not run-vs-real; and a "same suite green in the other shard" comparison is
meaningless when deterministic sharding splits a package across slices. The fix moved the
integration to a mock-free file under its exact identity, gated it on a FUNCTIONAL probe (can the
host create a sandbox at all — never the backend's own argv), and existence-filtered bubblewrap
bind sources.
-->

## Scope and evidence boundary

This record dispositions the single failing identity reported for Full Suite run 48023287260 and lands the fix the evidence demands. It follows the [full-suite red-lane attribution ladder](full-suite-red-lane-attribution.md); the mock-defect mechanism is the class recorded in [dead-vi-mock-specifiers-fail-silently.md](dead-vi-mock-specifiers-fail-silently.md).

- Source run: [48023287260](https://github.com/siimliimand/Fusion/actions/runs/48023287260)
- Workflow: `Full Suite (non-blocking)`; event `push` on `main`; run number `11`
- Head revision: `b7184d5f95db583017131237526c23b9ddce76a1` (KB-067); landing window: KB-012 docs, KB-065 inventory fixture regeneration, KB-001 pi JSON patches, KB-042 manifest identities, KB-064 catalogue fix, KB-067 CSS pins — none touch the sandbox path.
- Created: `2026-12-08T08:49:39Z`; completed: `2026-12-08T09:17:37Z`; conclusion `failure` (post-merge, non-blocking signal; not a merge-gate result).
- Pipeline smoke: success (41 invocations, 134,572 ms of a 175,000 ms budget).
- Artifacts inspected token-authenticated (token via `git credential fill`; `gh` CLI absent; 8 API requests; artifact downloads fetched through the 302 with clean headers per the ladder's recorded trap): `post-merge-full-suite-evidence` (id `16153940178`) and `test-timings-shard-2` (id `16150869824`). All six run artifacts were present and unexpired at inspection time (2026-12-08); **retention caveat**: artifacts expire after 14 days (≈2026-12-22), after which this record's verbatim quotes become the only payload-grade evidence.

### Raw artifact findings beyond the original report

The original description cited exactly one failing identity. The manifest v3 shows **two** red shards in this run:

| Lane | Evidence | Failed identities | Owner |
| --- | --- | --- | --- |
| Test shard 2/4 | `test-timings-shard-2/packages/engine/.timings/timings-shard2-1.json` | exactly `BubblewrapBackend runs real bubblewrap hello integration` | this record |
| Test shard 3/4 | `test-timings-shard-3/packages/core/.timings/timings-shard3-1.json` | 3 PostgreSQL identities: `PostgreSQL backup migration bookkeeping leaves bookkeeping untouched for a central-only restore`, `…reports unavailable and leaves bookkeeping untouched for a legacy pair`, `…restores the exact migration version set captured with project data` | **outside this task** — surfaced for separate disposition, not repaired here |

Shards 1 and 4 succeeded. The engine slice in shard 2 reports `numTotalTests 7139`, `numFailedTests 1`, `numPendingTests 1` (the skip), `numTodoTests 1`; the failing suite is verbatim `/home/runner/work/Fusion/Fusion/packages/engine/src/__tests__/sandbox/bubblewrap-backend.test.ts` with a failure stack identical to M1 below and a per-test duration of **6.34 ms**. The companion `timings-shard2-diagnostic.json` (`stage: test-command`, `exitCode 1`, empty `testResults`) is a diagnostic-only record, not a pre-Vitest death — the assertion-bearing report is present.

## Measured causal findings (M1–M5)

All measurements were re-run in the kb-068 worktree at the source revision before the fix; verbatim outputs are preserved in the task's `evidence` document.

### M1 — deterministic single-file reproduction (the failure is a test-harness defect)

On any host with `bwrap` on PATH (this host qualifies):

```
pnpm --filter @fusion/engine exec vitest run src/__tests__/sandbox/bubblewrap-backend.test.ts --reporter=dot
→ Test Files  1 failed (1)
  Tests  1 failed | 4 passed (5)
  FAIL … > BubblewrapBackend > runs real bubblewrap hello integration
  TypeError: Cannot read properties of undefined (reading 'available')
  ❯ BubblewrapBackend.prepare src/sandbox/bubblewrap-backend.ts:53:16
  ❯ src/__tests__/sandbox/bubblewrap-backend.test.ts:101:5
```

Mechanism: the file carries a module-level `vi.mock("../../sandbox/bubblewrap-detect.js")`. The "real" integration case called `vi.doUnmock(...)` and dynamically re-imported the backend, but `vi.doUnmock` does not evict an already-registered file-level module mock, so the re-imported backend resolved `detectBwrap` from the mocked registry; `beforeEach`'s `mockReset` left it returning `undefined`, and `detect.available` threw. The test never touched real bubblewrap. Reproducible on every invocation.

### M2 — the only environment dependence is the run-vs-skip gate

The old gate was `it.skipIf(process.platform !== "linux" || !hasBwrap)` where `hasBwrap` is a presence-only `command -v bwrap` probe. Bubblewrap absent → the case skips and the file is green; bubblewrap present → the case runs and deterministically fails per M1. "Environment-dependent" in the incident report therefore means skip-gating only — the test has no green-on-capable-hosts mode at all.

### M3 — the shard plan splits the engine suite; shard 1 never runs the failing file

`node scripts/ci-test-shard.mjs --dry-run --total 4` (verbatim, 2026-12-08T09:59:21Z):

- shard 1/4 → `pnpm --filter @fusion/engine test --shard=1/2` (among other invocations)
- shard 2/4 → `pnpm --filter @fusion/engine test --shard=2/2`
- shard 3/4 → `@fusion/core test --shard=1/2`; shard 4/4 → `@fusion/core test --shard=2/2`

Discriminating topology check against the retained reports: shard 1's engine report (`timings-shard1-1.json`) does **not** contain `bubblewrap-backend.test.ts` in `testResults[].name`; shard 2's does (failed). Both engine slices report `testResultCount 572` — that is the per-slice **test-file** count under vitest size-balanced sharding, not test cases (shard 2's engine slice holds 7,139 test cases). The incident report's "572 tests, 1 failed" phrasing and its "same suite green in shard 1/4" comparison both dissolve under this check: shard 1's green engine half never executes the failing file.

### M4 — latent production gap: binding a nonexistent package-store path aborts the run

`BubblewrapBackend` never passed the `pathExists` predicate to `policyToBwrapArgs`, which defaults to "all paths exist". A nonexistent `resolvePnpmStorePath` result therefore became a `--bind` of a missing source. Measured on this host, whose reported store path `/home/fusion/.local/share/pnpm/store/v11` does not exist on disk:

```
backend-shaped argv (default predicate)  → bwrap exit 1
  stderr: bwrap: Can't find source path /home/fusion/.local/share/pnpm/store/v11: No such file or directory
same argv filtered to existing paths     → bwrap exit 0, stdout: hello
```

This is why the unmasked integration would have failed on many machines even after M1 was fixed — the argv fix (commit `7a5563658`) is a prerequisite of the real integration (commit `8c914df93`), exactly as the task sequenced them.

### M5 — real bubblewrap is functional on this host

`bwrap 0.11.1` at `/usr/bin/bwrap`; a raw minimal sandbox invocation (`--ro-bind / / --proc /proc --dev /dev --clearenv --tmpfs /tmp … -- /bin/sh -lc "echo hello"`) exits 0 printing `hello`.

### The runner had bubblewrap — the provisioning guess is disproven by the failure itself

The integration case **ran** on the hosted runner: it executed and failed in 6.34 ms with the M1 mock-leak TypeError. Had bubblewrap been absent, M2's presence-only gate would have skipped it green. A 6.34 ms duration also proves no real `bwrap` attempt occurred. So the hosted runner had bubblewrap **and** the test never used it — the incident report's "runner lost bubblewrap tooling/privileges" premise is false in both halves.

## Attribution corrections to the incident report

| # | Incident report claimed | Measured truth |
| --- | --- | --- |
| 1 | "environment-dependent … requires the bubblewrap binary/privileges on the hosted runner" | Deterministic test-harness defect (M1): broken `vi.doUnmock` unmasking left the file-level detect mock active; the integration ran against the reset mock and failed identically wherever its gate let it run (CI runner and this host alike). |
| 2 | Failure is environment-dependent (implying flaky) | The only environment axis is run-vs-skip gating (M2): skip green where bubblewrap is absent, deterministic fail where present. No pass/fail variance exists. |
| 3 | "the same engine suite passed fully green in shard 1/4" | Misattribution (M3): deterministic sharding splits `@fusion/engine` across slices; shard 1 ran `--shard=1/2`, which does not contain the failing file. The comparison never executed the same suite. |

## Disposition decision table (the three offered options)

| Option | Verdict | Reason |
| --- | --- | --- |
| Restore runner sandbox tooling / provisioning | **Rejected** | The measurement disproves the premise: the runner had bubblewrap (M5-class functional check + the failure's own 6.34 ms execution), and the test never invoked it (M1). Nothing was lost to restore. Independently, runner/host/CI configuration is operator-owned infra blast radius and out of a task's scope. |
| Quarantine / flake-register entry | **Rejected** | The flake protocol's own applicability clause requires a test that "fails under full-suite parallelism but passes when run alone". This one fails deterministically when run alone (M1) — the repro is a single file, no parallelism, every time. Recording it as a flake or quarantining it would misclassify a deterministic defect and delete real coverage. Accordingly: no `scripts/lib/test-quarantine.json` entry, no vitest exclude, no `suite-only-flakes-observed-register.md` entry. |
| Gate the test on bubblewrap presence | **Insufficient alone** | The presence-only gate is precisely what let the defect run on capable hosts while hiding it everywhere else. Implemented instead as a **functional** environment probe — a raw minimal sandbox invocation answering "can this host create a bubblewrap sandbox at all", never consulting the backend's own argv, so sandbox-code regressions still fail loudly — plus the two real fixes below. |

## The fix

- Commit `7a5563658` — production: `buildBwrapRunArgs(policy, ctx)` wires `existsSync` through `policyToBwrapArgs`' already-designed `pathExists` seam and all three call sites (`wrapCommand`, `run`, `runStreaming`) route through it, so missing optional bind sources are omitted while binds for existing paths stay byte-identical. Regression tests pin the missing-store-path, missing-optional-read-paths, all-present, and port-4040 `SandboxPolicyError` behaviors.
- Commit `8c914df93` — test harness: the integration case moves to a mock-free `bubblewrap-backend.integration.test.ts` under its exact identity `BubblewrapBackend > runs real bubblewrap hello integration` (kept verbatim so future evidence manifests stay traceable). It uses static real imports, a cached single-shot bounded probe, and a pure gate decision function (`decideBwrapIntegrationGate`) unit-tested with injected inputs for capable / binary-missing / sandbox-unusable / probe-error / non-Linux. The unit file keeps its four unit cases plus the argv-builder tests; the `hasBwrap` helper, the `execSync` import, and the unpaired `vi.doUnmock` are gone. The macOS `sandbox-exec` surface and the `NativeSandboxBackend` fallback path are untouched.

## Local verification (post-fix tree `8c914df93`)

- Exact M1 reproduction re-run: unit file `Test Files 1 passed (1)`, `Tests 6 passed (6)` — fully green.
- Acceptance evidence (reporter output, mandatory): `src/__tests__/sandbox/bubblewrap-backend.integration.test.ts > BubblewrapBackend > runs real bubblewrap hello integration` reported **✓ passed in 256 ms** — run, not skipped — with all 6 tests in the file passing against real bubblewrap, **while this host's reported package-store path does not exist** (the M4 condition), proving the missing-bind-source fix end-to-end.
- `pnpm --filter @fusion/engine exec vitest run src/__tests__/sandbox/ --silent=passed-only --reporter=dot`: passed.
- `pnpm --filter @fusion/engine exec vitest run src/__tests__/user-configured-command-no-execsync.test.ts --silent=passed-only --reporter=dot`: passed (named slices `BubblewrapBackend.run` / `BubblewrapBackend.runBwrapSpawn` still match; `timeoutMs`/`maxBuffer` bounds intact).
- `pnpm lint`: passed. `pnpm test` (merge gate + changed-only affected lane): passed. `pnpm verify:fast` (scoped typecheck + build + CLI build + boot smoke): passed.

## Delivery

- `docs/sandbox.md` documents the bind-source existence filter and the functional-probe gating of the real integration.
- `.changeset/kb-068-sandbox-missing-bind-paths.md` carries the patch changeset for the sandbox robustness fix.
- The shard-3 PostgreSQL identities from this run are recorded above as an out-of-scope finding for separate disposition; the full measured evidence (M1–M5 verbatim outputs, artifact census, API-request budget) is preserved in the task's `evidence` document.
