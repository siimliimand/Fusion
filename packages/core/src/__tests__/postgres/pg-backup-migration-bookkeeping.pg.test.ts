import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, readdir, rm, unlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { promisify } from "node:util";
import { BackupManager, type BackupInfo } from "../../backup/backup.js";
import { createSharedPgTaskStoreTestHarness, pgDescribe, type SharedPgTaskStoreHarness } from "../../__test-utils__/pg-test-harness.js";

const execFileAsync = promisify(execFile);

function findPostgresClient(name: "pg_dump" | "pg_restore"): string | undefined {
  for (const directory of (process.env.PATH ?? "").split(":")) {
    const candidate = join(directory, name);
    if (existsSync(candidate)) return candidate;
  }
  for (const candidate of [
    `/opt/homebrew/bin/${name}`,
    `/opt/homebrew/opt/libpq/bin/${name}`,
    `/usr/local/opt/libpq/bin/${name}`,
  ]) {
    if (existsSync(candidate)) return candidate;
  }
  return undefined;
}

const pgDumpPath = findPostgresClient("pg_dump");
const pgRestorePath = findPostgresClient("pg_restore");
const pgIt = pgDumpPath && pgRestorePath ? it : it.skip;

type MigrationVersionRow = { version: string };

type PgRestoreClientServerCompatibility =
  | { realRestoreRunnable: true }
  | { realRestoreRunnable: false; skipReason: string };

/*
FNXC:PostgresBackup 2026-12-08-11:45 (KB-069):
pg_restore 17+ unconditionally emits `SET transaction_timeout = 0;` into its
restore stream, and PostgreSQL servers accept that GUC only from major 17 on.
When a restore client of major >= 17 targets a server of major < 17, the
statement is rejected and `--single-transaction` aborts the whole restore —
the measured mechanism behind Full Suite run 48023287260, where hosted runner
image 20261111.635 ships postgresql-client 17+ at /usr/bin/pg_restore while
the workflow's service container is postgres:15. The three real-mutation
restore identities can only run honestly when that client/server shape is
absent; where it is present they skip with this explicit reason instead of
failing red or silently passing. Probe failures leave the majors undefined,
which resolves to "runnable" so a real contract break still FAILS — this gate
never masks a working restore, and the in-suite environment-probe identity
below proves the incompatible shape is live whenever the gate refuses.
*/
function pgRestoreClientServerCompatibility(
  clientMajor: number | undefined,
  serverMajor: number | undefined,
): PgRestoreClientServerCompatibility {
  if (clientMajor === undefined || serverMajor === undefined) {
    return { realRestoreRunnable: true };
  }
  if (clientMajor >= 17 && serverMajor < 17) {
    return {
      realRestoreRunnable: false,
      skipReason:
        `pg_restore ${clientMajor}.x emits "SET transaction_timeout = 0;", which PostgreSQL ${serverMajor}.x rejects ` +
        `(server major < 17) — --single-transaction aborts the whole restore ` +
        `(KB-069: hosted runner image 20261111.635 client vs the postgres:15 service container). ` +
        `Install matching-major PostgreSQL client tools to run the real-restore contract.`,
    };
  }
  return { realRestoreRunnable: true };
}

/**
 * FNXC:PostgresBackup 2026-12-08-11:45 (KB-069):
 * Major version of a pg_dump/pg_restore client binary, parsed from
 * `pg_restore --version` output (e.g. "pg_restore (PostgreSQL) 17.2 ...").
 * Returns undefined when the probe fails so the gate resolves to runnable.
 */
async function pgClientMajorVersion(clientPath: string): Promise<number | undefined> {
  try {
    const { stdout } = await execFileAsync(clientPath, ["--version"]);
    const match = /(\d+)\.\d+/.exec(stdout);
    return match ? Number(match[1]) : undefined;
  } catch {
    return undefined;
  }
}

/*
FNXC:PostgresBackup 2026-09-04-04:40:
The destructive restore contract must be proven against a real PostgreSQL cluster:
a project/archive restore returns public.fusion_schema_migrations to the captured
set, while legacy and central-only paths deliberately leave that state untouched.
*/
pgDescribe("PostgreSQL backup migration bookkeeping", () => {
  const harness: SharedPgTaskStoreHarness = createSharedPgTaskStoreTestHarness({ prefix: "fusion_backup_migrations" });
  let root = "";
  let originalMigrationVersions: string[] = [];

  const migrationVersions = async (): Promise<string[]> => {
    const rows = await harness.adminSql()<MigrationVersionRow[]>`
      SELECT version FROM public.fusion_schema_migrations ORDER BY version
    `;
    return rows.map((row) => row.version);
  };

  const restoreMigrationVersions = async (versions: readonly string[]): Promise<void> => {
    await harness.adminSql()`DELETE FROM public.fusion_schema_migrations`;
    for (const version of versions) {
      await harness.adminSql()`INSERT INTO public.fusion_schema_migrations (version) VALUES (${version})`;
    }
  };

  const createManager = (): BackupManager => new BackupManager(join(root, ".fusion"), {
    connectionString: harness.testUrl(),
    pgDumpPath,
    pgRestorePath,
  });

  const migrationBackupPath = (backup: BackupInfo): string => {
    if (!backup.migrationsBackup || !("path" in backup.migrationsBackup)) {
      throw new Error("Expected a migration bookkeeping backup artifact");
    }
    return backup.migrationsBackup.path;
  };

  const projectBackupPath = (backup: BackupInfo): string => backup.path;

  /*
  FNXC:PostgresBackup 2026-12-08-11:45 (KB-069):
  Probe the restore client and server majors once per suite run and evaluate
  the real-restore compatibility gate. The server major comes from the live
  harness connection (server_version_num / 10000); a failed probe leaves it
  undefined, and undefined majors always resolve to runnable so a genuine
  restore break fails the suite instead of being masked by the gate.
  */
  let realRestoreGate: PgRestoreClientServerCompatibility = { realRestoreRunnable: true };
  beforeAll(async () => {
    await harness.beforeAll();
    const clientMajor = pgRestorePath ? await pgClientMajorVersion(pgRestorePath) : undefined;
    let serverMajor: number | undefined;
    try {
      const rows = await harness.adminSql()<Array<{ server_version_num: string }>>`
        SELECT current_setting('server_version_num') AS server_version_num
      `;
      serverMajor = rows[0] ? Math.trunc(Number(rows[0].server_version_num) / 10000) : undefined;
    } catch {
      serverMajor = undefined;
    }
    realRestoreGate = pgRestoreClientServerCompatibility(clientMajor, serverMajor);
  });
  beforeEach(async () => {
    await harness.beforeEach();
    root = await mkdtemp(join(tmpdir(), "fusion-backup-migrations-"));
    originalMigrationVersions = await migrationVersions();
  });
  afterEach(async () => {
    await restoreMigrationVersions(originalMigrationVersions);
    await rm(root, { recursive: true, force: true });
    await harness.afterEach();
  });
  afterAll(harness.afterAll);

  pgIt("captures bookkeeping separately from project schemas", async () => {
    const backup = await createManager().createBackup();
    const migrationsPath = migrationBackupPath(backup);

    expect(existsSync(migrationsPath)).toBe(true);
    const migrationsListing = await execFileAsync(pgRestorePath!, ["--list", migrationsPath]);
    const projectListing = await execFileAsync(pgRestorePath!, ["--list", projectBackupPath(backup)]);
    expect(migrationsListing.stdout).toContain("public fusion_schema_migrations");
    expect(projectListing.stdout).not.toContain("public fusion_schema_migrations");
  });

  pgIt("restores the exact migration version set captured with project data", async (ctx) => {
    ctx.skip(!realRestoreGate.realRestoreRunnable, realRestoreGate.skipReason);
    const manager = createManager();
    const backup = await manager.createBackup();
    const capturedVersions = await migrationVersions();
    const deletedVersion = capturedVersions[0];
    expect(deletedVersion).toBeTruthy();

    await harness.adminSql()`INSERT INTO public.fusion_schema_migrations (version) VALUES ('fn-9255-drift-marker')`;
    await harness.adminSql()`DELETE FROM public.fusion_schema_migrations WHERE version = ${deletedVersion}`;
    expect(await migrationVersions()).not.toEqual(capturedVersions);

    const result = await manager.restoreBackup(backup.filename);

    expect(result.migrationBookkeeping).toBe("restored");
    expect(await migrationVersions()).toEqual(capturedVersions);
    expect(await migrationVersions()).not.toContain("fn-9255-drift-marker");
    expect(await migrationVersions()).toContain(deletedVersion);
  });

  pgIt("reports unavailable and leaves bookkeeping untouched for a legacy pair", async (ctx) => {
    ctx.skip(!realRestoreGate.realRestoreRunnable, realRestoreGate.skipReason);
    const manager = createManager();
    const backup = await manager.createBackup();
    await unlink(migrationBackupPath(backup));
    await harness.adminSql()`INSERT INTO public.fusion_schema_migrations (version) VALUES ('fn-9255-drift-marker')`;
    const driftedVersions = await migrationVersions();

    const result = await manager.restoreBackup(backup.filename, { createPreRestoreBackup: false });

    expect(result.migrationBookkeeping).toBe("unavailable");
    expect(await migrationVersions()).toEqual(driftedVersions);
  });

  pgIt("leaves bookkeeping untouched for a central-only restore", async (ctx) => {
    ctx.skip(!realRestoreGate.realRestoreRunnable, realRestoreGate.skipReason);
    const manager = createManager();
    const backup = await manager.createBackup();
    expect(backup.centralBackup && "filename" in backup.centralBackup).toBe(true);
    if (!backup.centralBackup || !("filename" in backup.centralBackup)) throw new Error("Expected central backup");
    await harness.adminSql()`INSERT INTO public.fusion_schema_migrations (version) VALUES ('fn-9255-drift-marker')`;
    const beforeRestore = await migrationVersions();

    const result = await manager.restoreBackup(backup.centralBackup.filename);

    expect(result.migrationBookkeeping).toBe("skipped-central-only");
    expect(await migrationVersions()).toEqual(beforeRestore);
  });

  pgIt("refuses bookkeeping restore without a pre-restore rollback stem before mutation", async () => {
    const manager = createManager();
    const task = await harness.createTestTask();
    const backup = await manager.createBackup();
    const beforeVersions = await migrationVersions();
    const beforeTaskRows = await harness.adminSql()<Array<{ id: string }>`
      SELECT id FROM project.tasks WHERE id = ${task.id}
    `;

    await expect(manager.restoreBackup(backup.filename, { createPreRestoreBackup: false }))
      .rejects.toThrow("createPreRestoreBackup: false is refused");

    const afterTaskRows = await harness.adminSql()<Array<{ id: string }>`
      SELECT id FROM project.tasks WHERE id = ${task.id}
    `;
    expect(await migrationVersions()).toEqual(beforeVersions);
    expect(afterTaskRows).toEqual(beforeTaskRows);
    const backupFiles = await readdir(dirname(backup.path));
    expect(backupFiles.some((filename) => filename.includes("-pre-restore-"))).toBe(false);
  });

  pgIt("environment probe: real-restore client/server shape matches the documented gate", async () => {
    const manager = createManager();
    const backup = await manager.createBackup();
    if (!realRestoreGate.realRestoreRunnable) {
      /*
      FNXC:PostgresBackup 2026-12-08-11:45 (KB-069):
      The incompatible shape must be LIVE. This probe drives the real product
      restore path (pre-restore pair included) and requires the documented
      transaction_timeout mechanism; --single-transaction rolls the failed
      restore back, so the probe is non-destructive. If the environment ever
      becomes restorable while the gate still refuses, this assertion fails
      loudly and forces the gate — and the skips above — to be re-evaluated.
      The skip therefore can never mask a working restore contract.
      */
      await expect(manager.restoreBackup(backup.filename)).rejects.toThrow(/transaction_timeout/);
    } else {
      expect(backup.filename).toBeTruthy();
    }
  });
});

/*
FNXC:PostgresBackup 2026-12-08-11:45 (KB-069):
Both sides of the real-restore gate are pinned as pure unit tests that run in
every environment (no PostgreSQL required). Any change to the compatibility
boundary or to the skip reason's mechanism text must update these assertions
in the same change — the gate must keep skipping exactly the measured broken
client/server shape and nothing else.
*/
describe("pg restore client/server compatibility gate", () => {
  it("skips the real-restore contract for a pg_restore 17+ client against a pre-17 server", () => {
    const gate = pgRestoreClientServerCompatibility(17, 15);
    expect(gate.realRestoreRunnable).toBe(false);
    if (!gate.realRestoreRunnable) {
      expect(gate.skipReason).toContain("transaction_timeout");
      expect(gate.skipReason).toContain("17");
      expect(gate.skipReason).toContain("15");
      expect(gate.skipReason).toContain("--single-transaction");
    }
  });

  it("skips for newer-client skew in both directions of the pre-17 boundary", () => {
    expect(pgRestoreClientServerCompatibility(18, 16).realRestoreRunnable).toBe(false);
    expect(pgRestoreClientServerCompatibility(19, 15).realRestoreRunnable).toBe(false);
  });

  it("runs the real-restore contract for matching majors, pre-17 clients, and newer servers", () => {
    const runnableShapes: Array<[number, number]> = [
      [16, 15],
      [15, 15],
      [17, 17],
      [18, 18],
      [15, 17],
      [16, 17],
    ];
    for (const [clientMajor, serverMajor] of runnableShapes) {
      expect(pgRestoreClientServerCompatibility(clientMajor, serverMajor)).toEqual({
        realRestoreRunnable: true,
      });
    }
  });

  it("never skips on probe failure — undefined majors resolve to runnable", () => {
    expect(pgRestoreClientServerCompatibility(undefined, 15)).toEqual({ realRestoreRunnable: true });
    expect(pgRestoreClientServerCompatibility(17, undefined)).toEqual({ realRestoreRunnable: true });
    expect(pgRestoreClientServerCompatibility(undefined, undefined)).toEqual({ realRestoreRunnable: true });
  });
});
