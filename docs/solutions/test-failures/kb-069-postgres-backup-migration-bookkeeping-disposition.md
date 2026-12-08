---
category: test-failures
module: ci
status: resolved-investigation
tags:
  - full-suite
  - github-actions
  - postgresql
  - pg-backup
  - kb-069
---

# KB-069: Full Suite run 48023287260 — shard-3 PostgreSQL backup migration bookkeeping disposition

## Scope and evidence boundary

This record dispositions the three red shard-3 identities of the post-merge Full Suite run 48023287260 on `main` @ `b7184d5f95db583017131237526c23b9ddce76a1` (2026-12-08, non-blocking). It does not cover the same run's shard-2 engine bubblewrap identity (KB-068 owns that disposition; no scope overlap, no dependency edge).

- Source run: [48023287260](https://github.com/siimliimand/Fusion/actions/runs/48023287260); workflow `Full Suite (non-blocking)`, event `push` on `main`, attempt 1.
- Red lane: [Test shard 3/4](https://github.com/siimliimand/Fusion/actions/runs/48023287260/job/147329508159), step `Test (deterministic shard)` failed; timing upload succeeded.
- Observation time: `2026-12-08T08:49:39Z` created; job-log terminal evidence extracted `2026-12-08`.
- Run conclusion: `failure`. Post-merge, non-blocking signal; not a merge-gate result.

## Verbatim failure evidence

All three failing identities failed with one identical mechanism (reporter artifact `test-timings-shard-3`, entry `packages/core/.timings/timings-shard3-1.json`, 339 tests / 3 failed; artifact [16151452472](https://api.github.com/repos/siimliimand/Fusion/actions/artifacts/16151452472/zip), unexpired at observation, 275,291 bytes):

```
Error: pg_restore failed: Command failed: /usr/bin/pg_restore --format=custom --no-owner --no-privileges --clean --if-exists --dbname fusion_backup_migrations_16088_1_poacmn --single-transaction /tmp/fusion-test-workers-ZhQKFk/redir-16088/fusion-backup-migrations-GoYrZL/.fusion/backups/fusion-pg-20261208-090025.dump
pg_restore: error: could not execute query: ERROR:  unrecognized configuration parameter "transaction_timeout"
Command was: SET transaction_timeout = 0;

    at PgBackupManager.runPgRestore (/home/runner/work/Fusion/Fusion/packages/core/src/postgres/pg-backup.ts:629:13)
    at PgBackupManager.restoreBackup (/home/runner/work/Fusion/Fusion/packages/core/src/postgres/pg-backup.ts:448:5)
    at BackupManager.restoreBackup (/home/runner/work/Fusion/Fusion/packages/core/src/backup/backup.ts:255:9)
```

The central-only identity failed identically with dump file `fusion-central-pg-20261208-090026.dump` and frames `backup.ts:259:29` / test line 138. Test line refs: 109 (`restores the exact migration version set captured with project data`), 124 (`reports unavailable and leaves bookkeeping untouched for a legacy pair`), 138 (`leaves bookkeeping untouched for a central-only restore`). Durations 973/486/826 ms prove real server round-trips and a real `pg_restore` execution — not a timeout, watchdog, or setup failure.

### Structural discriminator (the three that mutate are the three that fail)

The failing file runs five identities under a `pgDescribe` (PG reachable) + `pgIt` (client binaries present) double gate. Exactly the three identities whose `BackupManager.restoreBackup(...)` call executes a real mutation restore through `pg_restore` failed; the two siblings passed:

| Identity | Path | Outcome |
| --- | --- | --- |
| captures bookkeeping separately from project schemas | `createBackup` + non-destructive `pg_restore --list` | passed (1153 ms) |
| restores the exact migration version set captured with project data | real project restore, `--single-transaction` | **failed** |
| reports unavailable and leaves bookkeeping untouched for a legacy pair | real project restore after migrations artifact `unlink` | **failed** |
| leaves bookkeeping untouched for a central-only restore | real central restore, `--single-transaction` | **failed** |
| refuses bookkeeping restore without a pre-restore rollback stem before mutation | early throw before any mutation | passed (485 ms) |

`packages/core/src/__tests__/postgres/pg-backup.test.ts` is mock-based and is not a real-restore control. The green sibling core shard 4/4 (`timings-shard4-1.json`, 338 tests) is also not a control: `scripts/ci-test-shard.mjs` puts core `--shard=1/2` (which owns this file) in CI shard 3 and core `--shard=2/2` in CI shard 4, so each core file runs in exactly one slice (`node scripts/ci-test-shard.mjs --dry-run --total 4`, measured 2026-12-08).

## Corrected environment attribution (report guess vs measured topology)

The incident report guessed "embedded-PG provisioning/environment drift on hosted runners". Measured correction:

- `embedded-postgres` is the LOCAL harness path only; it ships `initdb`, `pg_ctl`, `postgres` and no dump/restore clients. CI never provisions embedded-postgres for these tests.
- `.github/workflows/full-suite.yml` provisions a `postgres:15` Docker **service container** (`FUSION_PG_TEST_URL_BASE=postgresql://postgres:postgres@localhost:5432`, `PGPASSWORD=postgres`) and the tests use the **runner image's** `pg_dump`/`pg_restore` client binaries, which the workflow never installs or pins.
- The failing binary is `/usr/bin/pg_restore` — the distro-packaged runner-image client. The error itself dates the client: `transaction_timeout` is a GUC introduced in PostgreSQL 17; only pg_restore 17+ emits `SET transaction_timeout = 0;` into the restore stream, and only servers ≥ 17 accept it. The job log's runner block shows Hosted Compute Agent image **20261111.635** (Commit `b8a594ea514ff44cadb5342986c68b1eac6e22ed`, Build Date `2026-11-11T01:49:01Z`).
- Mechanism: runner-image `postgresql-client` ≥ 17 against the workflow's `postgres:15` service container → the client's restore-stream setup statement is rejected → `--single-transaction` aborts the whole restore. The dump direction is unaffected: pg_dump ≥ 17 dumping a PG 15 server is backwards-compatible, which is exactly why `createBackup`-only and `--list` identities stayed green.

## Cross-run differential (attribution ladder, rungs 1 and 2)

**Rung 1 — flip case proven.** Eight terminal main-branch Full Suite runs exist; shard-3 conclusions and runner images (from per-run job logs):

| Run | SHA | Date | Runner image build | Shard 3 | Shard 4 |
| --- | --- | --- | --- | --- | --- |
| 11 | `b7184d5f95` | 2026-12-08 | 20261111.635 (2026-11-11) | **failure** (this incident) | success |
| 10 | `4050a753ef` | 2026-11-12 | 20261028.624 (2026-10-28) | success | failure |
| 9 | `77c2623694` | 2026-11-06 | 20261028.624 family | success | success |
| 5 | `e471728f8d` | 2026-11-06 | 20261028.624 family | success | success |
| 4 | `bff4de6f9a` | 2026-11-06 | 20261028.624 family | success | success |
| 3 | `73f5d603df` | 2026-11-06 | 20261028.624 family | success | success |
| 2 | `852487d0bc` | 2026-11-06 | 20261028.624 family | success | success |
| 1 | `eed0ab4450` | 2026-11-06 | 20261028.624 | failure — **unrelated** dashboard `PlanningModeModal` identity; 0 `transaction_timeout` mentions | success |

The file ran green under image 20261028.624 in runs 2–10 (2026-11-06 → 2026-11-12). Run 11 is the first run on image 20261111.635, and the first appearance of the `transaction_timeout` signature anywhere in retained history. The `transaction_timeout` substring count across the three downloaded shard-3 job logs: run 11 → 12 mentions (3 FAIL lines); run 10 → 0; run 1 → 0.

**Rung 2 — diff arithmetic.** `git diff --stat 4050a753ef b7184d5f95db -- packages/core/src/backup/backup.ts packages/core/src/postgres/pg-backup.ts packages/core/src/postgres/restore-migration-reconcile.ts packages/core/src/postgres/schema-applier.ts packages/core/src/__tests__/postgres/pg-backup-migration-bookkeeping.pg.test.ts packages/core/src/__tests__/postgres/pg-backup.test.ts` is EMPTY. The restore-internals file set was last touched 2026-09/2026-10 (04d65a25f FN-332 on 2026-09-17 and adjacent schema-applier commits), and the run-11 landing window (18 files: docs, pi patches, manifest identities, run-audit catalogue, CSS pins, shard scripts) touches none of them.

**Attribution verdict:** hosted-runner environment drift — the runner image's PostgreSQL client tools moved past the workflow's pinned server major between 2026-11-12 and 2026-12-08. Owner: environment (runner image 20261111.635 client binaries vs `postgres:15` service container). No product code is at fault; no landing window commit contributes.

## Class ruling

**Class B — environment capability gap (mismatched environment capability).** The failure is deterministic given the CI environment's client/server/tooling shape: the measured mechanism is a version skew between unpinned runner-image `pg_restore` (≥ 17) and the workflow's pinned `postgres:15` server, not a missing feature, a race, or a parallelism artifact. It is not Class A: the restore-internals product code is byte-identical across the green→red boundary, and the same code passed 3,515+ core shard-3 assertions for weeks under the older image. It is not Class C: the mechanism is architectural (missing server GUC), not an interleaving — every real-mutation restore attempt fails identically, alone or in-shard.

Local reproduction was honestly unavailable and is recorded, not assumed: no `pg_dump`/`pg_restore`/`psql` on this host (bounded existsSync sweep over PATH, Homebrew, Debian, and RHEL layouts), no PostgreSQL on localhost:5432, and the Docker daemon socket is permission-denied (one retry), so the container route would require operator-owned host changes. Per the task's Environment Constraints, a bounded CI `workflow_dispatch` is the binding reproduction path.

## Lane landed: honest capability gate (Class B)

A version-robust restore invocation is not possible — pg_restore 17+ emits the offending setup statement unconditionally and offers no flag to suppress it, so no invocation shape survives the skew. The evidence-demanded landing is the honest gate in `packages/core/src/__tests__/postgres/pg-backup-migration-bookkeeping.pg.test.ts` (test-only change; no product code, no changeset, no timeout/retry/assertion changes):

1. **Compatibility gate** (`pgRestoreClientServerCompatibility(clientMajor, serverMajor)`): the real-mutation restore identities skip with an explicit reason when the measured broken shape is present — restore client major ≥ 17 against server major < 17. The skip reason names both majors, the GUC, the abort mechanism, and the remediation (matching-major client tools). Probe failures resolve to runnable, so a real contract break still FAILS — the gate never masks.
2. **In-suite environment probe identity** (`environment probe: real-restore client/server shape matches the documented gate`): whenever the gate refuses, the probe drives the real product restore path and requires the documented `transaction_timeout` failure (non-destructive: `--single-transaction` rolls the failed restore back). If the environment ever becomes restorable while the gate still refuses, the probe fails loudly and forces re-evaluation — the skip cannot silently outlive the condition that justifies it.
3. **Pure unit tests** (plain `describe`, run in every environment without PostgreSQL): both sides of the gate pinned — 17/15 and newer-client pre-17-server shapes refuse; matching majors, pre-17 clients, and newer servers run; undefined majors never skip.

The three identities keep their exact names (they are pinned in the run's timing artifacts and evidence manifests); on CI they now report honestly skipped instead of failed. With matching-major clients the suite runs the real-restore contract unchanged — coverage is relocated behind an honest gate, never removed.

## Verification evidence

Local gates re-run fresh on the replayed task tree (2026-12-08, post-finalization):

- Focused run of the changed file (no PG locally): **4 passed | 6 skipped, exit 0** — the 4 gate unit tests run everywhere; the 6 pgDescribe-gated identities (5 original + probe) skip honestly. This is the capability baseline, never pass evidence.
- Mock-based siblings: `pnpm --filter @fusion/core exec vitest run src/__tests__/postgres/pg-backup.test.ts src/__tests__/backup.test.ts` exit 0.
- `pnpm lint` exit 0 (143 s); bounded workspace gate `pnpm test` exit 0 (103 s); `pnpm verify:fast` exit 0 (448 s).
- Stale-contract greps: `transaction_timeout`, `pgRestoreClientServerCompatibility`, and `fn-9255-drift-marker` appear in exactly one tracked file each — the changed test file; no fixture or guard elsewhere encodes the pre-gate behavior.

CI re-run on the fixed branch (`fusion/kb-069` @ the gate commit, runner image 20261111.635 — the same image family that broke the incident run): run [48042607406](https://github.com/siimliimand/Fusion/actions/runs/48042607406). Outcome recorded in the shard-3 core report and in the addendum below.

### CI re-run addendum (finalized 2026-12-08 from run 48042607406's retained artifacts)

Run [48042607406](https://github.com/siimliimand/Fusion/actions/runs/48042607406) (number 12, `workflow_dispatch`) executed the fix branch `fusion/kb-069` @ `95031b34b` — the gate commit's content (test-file gate + this disposition record; zero product-code delta vs the incident tree) — and completed 2026-12-08T11:14:09Z.

**Environment:** shard 3 ran on the exact incident runner image — Hosted Compute Agent **20261111.635** (Commit `b8a594ea514ff44cadb5342986c68b1eac6e22ed`, Build Date `2026-11-11T01:49:01Z`, region eastus) with `Status: Downloaded newer image for postgres:15` for the service container. The gate therefore refuses under precisely the client/server shape that caused the incident.

**Lane map:** shard 1/4 success, **shard 2/4 failure (1 identity — KB-068's engine `BubblewrapBackend runs real bubblewrap hello integration`, pre-existing and out of this record's scope; see cross-reference below)**, **shard 3/4 success**, shard 4/4 success; all non-test lanes (pipeline smoke, dashboard curated-gate guard, engine slow tier, line-count audit, ratchet, warm cache build) success.

**Shard-3 core report** (`packages/core/.timings/timings-shard3-1.json`, artifact `test-timings-shard-3` id 16161251109): 339 test files / 3,584 assertions — **0 failed, 4 pending**. The gated file's 10 assertions, per identity (manifest v3 `failedFullNames` empty for this report):

| Identity | Status | Duration |
| --- | --- | --- |
| captures bookkeeping separately from project schemas | passed | 610 ms |
| restores the exact migration version set captured with project data | **skipped (gate)** | 60 ms |
| reports unavailable and leaves bookkeeping untouched for a legacy pair | **skipped (gate)** | 86 ms |
| leaves bookkeeping untouched for a central-only restore | **skipped (gate)** | 45 ms |
| refuses bookkeeping restore without a pre-restore rollback stem before mutation | passed | 470 ms |
| environment probe: real-restore client/server shape matches the documented gate | passed | 1,012 ms |
| pg restore client/server compatibility gate (4 unit tests) | passed ×4 | < 1 ms each |

The probe's pass is the live-mechanism proof: the shard-3 job log records the PG 15 server rejecting the restore stream at `2026-12-08T10:53:50Z` — `ERROR:  unrecognized configuration parameter "transaction_timeout"` / `STATEMENT:  SET transaction_timeout = 0;` — exactly the mechanism the probe asserts and the gate skips on. Gate refusal and probe success agree on the same measured environment; the three incident identities are **honestly skipped, never failed**.

**Symptom acceptance (Class B):** the original failure condition — the three named identities failing under the as-run shard shape on image 20261111.635 — was re-evaluated on that same image family in run 12 and no longer occurs: the identities report skipped with the documented reason, the probe proves the skip's justification is live, and the shard is green. Post-fix re-run of the affected shard carries the identities as honestly skipped, never failed — the Class B acceptance rule is met.

**Out-of-scope cross-reference (run 12's only red lane):** `Test shard 2/4` failed on `BubblewrapBackend runs real bubblewrap hello integration` — `TypeError: Cannot read properties of undefined (reading 'available')` at `packages/engine/src/sandbox/bubblewrap-backend.ts:53:16` (`timings-shard2-1.json`: 7,164 assertions, 1 failed). This is the same identity Full Suite run 48023287260's shard 2 turned red on; KB-068 owns that disposition and this re-observation is a second same-image-family datapoint for it, not a KB-069 finding — this record's change is a packages/core test file, and deterministic sharding keeps engine files in shard 2, so the delta cannot be attributable here.

## Honest limitations

- No local real-PG environment exists on this host (no clients, no server, no docker access), so the with-capability side of the gate is exercised by the unchanged identities on CI only when the runner image provides matching-major clients; until then the real-restore execution coverage on hosted CI is honestly skipped rather than green. The matched-major execution evidence in retained history: runs 2–10 (2026-11-06 → 2026-11-12) under image 20261028.624.
- The exact postgresql-client version on image 20261111.635 is inferred from the failure mechanism (only pg_restore ≥ 17 emits `SET transaction_timeout = 0;`) and the binary path; the job log does not print `pg_restore --version`. The mechanism, not the minor version, is what the gate pins.
- `docs/testing.md` guidance is unchanged: a skipped `pgDescribe` block remains non-evidence (the gate's skip reason and probe identity exist precisely so the skip is explicit and self-verifying), and the core-PG escalation rule was not touched — this landing is a gate, not a quarantine.
