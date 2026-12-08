import { describe, expect, it, beforeEach } from "vitest";
import { setTimeout as delay } from "node:timers/promises";
import {
  DEFAULT_TEST_FILE_STAGGER_WAIT_CAP_MS,
  acquireAllTestFileKeys,
  extractStaggerTestFileKeys,
  getTestFileStaggerSnapshotForTests,
  resetTestFileStaggerForTests,
  withTestFileStagger,
} from "../concurrency/verification-file-stagger.js";

/*
 * FNXC:VerificationFileStagger 2026-11-12-22:13:
 * Acceptance for the per-test-file verification stagger. The serialization
 * assertions (same-key commands never overlap; different-key commands run in
 * parallel; a held lock delays a same-key waiter by at least the holder's
 * duration) are the KB-052 symptom contract — two concurrent full-file vitest
 * runs of the same test file must not overlap on one host. Registry state is
 * module-global, so every test resets it in beforeEach.
 */

describe("verification file stagger", () => {
  beforeEach(() => {
    resetTestFileStaggerForTests();
  });

  describe("extractStaggerTestFileKeys — classifier shapes", () => {
    it("keys the sanctioned dashboard deep shape on its named test file", () => {
      const command =
        "FUSION_DASHBOARD_DEEP=1 pnpm --filter @fusion/dashboard exec vitest run --project dashboard-app " +
        "src/x.test.ts --silent=passed-only --reporter=dot";
      expect(extractStaggerTestFileKeys(command)).toEqual(["src/x.test.ts"]);
    });

    it("keys direct, pnpm-exec, and npx vitest run shapes", () => {
      expect(extractStaggerTestFileKeys("vitest run src/a.test.ts")).toEqual(["src/a.test.ts"]);
      expect(extractStaggerTestFileKeys("pnpm exec vitest run src/a.test.ts --silent=passed-only")).toEqual([
        "src/a.test.ts",
      ]);
      expect(extractStaggerTestFileKeys("npx vitest run src/a.spec.ts")).toEqual(["src/a.spec.ts"]);
      expect(extractStaggerTestFileKeys("./node_modules/.bin/vitest run src/a.test.mts")).toEqual([
        "src/a.test.mts",
      ]);
    });

    it("keys env-prefixed commands", () => {
      expect(extractStaggerTestFileKeys("CI=1 FOO=bar vitest run src/a.test.ts")).toEqual(["src/a.test.ts"]);
    });

    it("keys multiple files from one command, sorted", () => {
      expect(extractStaggerTestFileKeys("vitest run src/b.test.ts src/a.spec.tsx")).toEqual([
        "src/a.spec.tsx",
        "src/b.test.ts",
      ]);
    });

    it("keys the union of a chained command's segments", () => {
      const keys = extractStaggerTestFileKeys("vitest run src/a.test.ts && pnpm exec vitest run src/b.test.ts");
      expect(keys).toEqual(["src/a.test.ts", "src/b.test.ts"]);
    });

    it("strips a leading ./ and normalizes absolute paths under cwdBase", () => {
      expect(extractStaggerTestFileKeys("vitest run ./src/a.test.ts")).toEqual(["src/a.test.ts"]);
      expect(extractStaggerTestFileKeys("vitest run /host/wt/src/a.test.ts", "/host/wt")).toEqual([
        "src/a.test.ts",
      ]);
      expect(extractStaggerTestFileKeys("vitest run /host/wt/src/a.test.ts", "/host/wt/")).toEqual([
        "src/a.test.ts",
      ]);
      // Absolute path outside cwdBase keys on its full path (never silently remapped).
      expect(extractStaggerTestFileKeys("vitest run /other/wt/src/a.test.ts", "/host/wt")).toEqual([
        "/other/wt/src/a.test.ts",
      ]);
    });

    it("folds Windows separators into POSIX keys for tokens the tokenizer preserves", () => {
      // FNXC:VerificationFileStagger 2026-11-12-22:13: single quotes preserve the
      // backslashes through the POSIX-faithful tokenizer; an UNQUOTED win32 path
      // (packages\engine\...) is consumed as POSIX escapes and under-keys — the
      // documented safe direction, not a mis-key.
      expect(extractStaggerTestFileKeys("vitest run 'packages\\engine\\src\\a.test.ts'")).toEqual([
        "packages/engine/src/a.test.ts",
      ]);
    });

    it("dedupes repeated file tokens across spellings", () => {
      const keys = extractStaggerTestFileKeys("vitest run src/a.test.ts && vitest run ./src/a.test.ts");
      expect(keys).toEqual(["src/a.test.ts"]);
    });

    it("keys the --run forwarded shape", () => {
      expect(extractStaggerTestFileKeys("vitest --run src/a.test.ts")).toEqual(["src/a.test.ts"]);
    });

    it("returns empty for watch-mode vitest", () => {
      expect(extractStaggerTestFileKeys("vitest src/a.test.ts")).toEqual([]);
      expect(extractStaggerTestFileKeys("vitest watch src/a.test.ts")).toEqual([]);
      expect(extractStaggerTestFileKeys("npx vitest")).toEqual([]);
      expect(extractStaggerTestFileKeys("vitest related src/a.test.ts")).toEqual([]);
      // A sibling segment's `run` must not legitimize a watch segment.
      expect(extractStaggerTestFileKeys("vitest watch src/a.test.ts && true")).toEqual([]);
    });

    it("returns empty for commands that name no test file", () => {
      expect(extractStaggerTestFileKeys("pnpm --filter @fusion/engine test")).toEqual([]);
      expect(extractStaggerTestFileKeys("pnpm test -- --run src/a.test.ts")).toEqual([]);
      expect(extractStaggerTestFileKeys("node --test src/a.test.ts")).toEqual([]);
      expect(extractStaggerTestFileKeys("jest src/a.test.ts")).toEqual([]);
      expect(extractStaggerTestFileKeys("vitest run src/utils")).toEqual([]);
      expect(extractStaggerTestFileKeys("vitest run")).toEqual([]);
      expect(extractStaggerTestFileKeys("vitest run --project dashboard-app --silent=passed-only")).toEqual([]);
      expect(extractStaggerTestFileKeys("git status")).toEqual([]);
      expect(extractStaggerTestFileKeys("")).toEqual([]);
      expect(extractStaggerTestFileKeys("   ")).toEqual([]);
    });

    it("returns empty on unbalanced quotes instead of mis-keying", () => {
      expect(extractStaggerTestFileKeys('vitest run "src/a.test.ts')).toEqual([]);
    });
  });

  describe("keyed lock — serialization invariants", () => {
    interface RunRecord {
      name: string;
      start: number;
      end: number;
    }

    const intervalsOverlap = (a: RunRecord, b: RunRecord): boolean => a.start < b.end && b.start < a.end;

    it("serializes concurrent same-key commands (no overlap; waiter delayed by holder)", async () => {
      const records: RunRecord[] = [];
      const makeRun =
        (name: string) =>
        async () => {
          const start = Date.now();
          await delay(40);
          const end = Date.now();
          records.push({ name, start, end });
          return name;
        };

      const command = "vitest run src/same.test.ts";
      const [first, second] = await Promise.all([
        withTestFileStagger({ command, run: makeRun("first") }),
        withTestFileStagger({ command, run: makeRun("second") }),
      ]);
      expect([first, second].sort()).toEqual(["first", "second"]);

      expect(records).toHaveLength(2);
      const [a, b] = records;
      // Same file, two processes: the intervals must not overlap on one host.
      expect(intervalsOverlap(a, b)).toBe(false);
      // The waiter started only after the holder finished.
      const holder = a.start <= b.start ? a : b;
      const waiter = holder === a ? b : a;
      expect(waiter.start).toBeGreaterThanOrEqual(holder.end);
      expect(getTestFileStaggerSnapshotForTests()).toEqual({});
    });

    it("runs different-key commands in parallel (parallelism preserved)", async () => {
      const records: RunRecord[] = [];
      const makeRun =
        (name: string) =>
        async () => {
          const start = Date.now();
          await delay(50);
          records.push({ name, start, end: Date.now() });
        };

      await Promise.all([
        withTestFileStagger({ command: "vitest run src/a.test.ts", run: makeRun("a") }),
        withTestFileStagger({ command: "vitest run src/b.test.ts", run: makeRun("b") }),
      ]);

      expect(records).toHaveLength(2);
      const [x, y] = records;
      // Both started before either finished — different files never serialize.
      // (Under serialization the second start would be >= the first end.)
      expect(Math.max(x.start, y.start)).toBeLessThan(Math.min(x.end, y.end));
    });

    it("serves same-key waiters in FIFO arrival order", async () => {
      const order: string[] = [];
      const makeRun =
        (name: string) =>
        async () => {
          order.push(name);
          await delay(10);
        };

      const holder = withTestFileStagger({ command: "vitest run src/fifo.test.ts", run: makeRun("holder") });
      await delay(5);
      const w1 = withTestFileStagger({ command: "vitest run src/fifo.test.ts", run: makeRun("w1") });
      await delay(15);
      const w2 = withTestFileStagger({ command: "vitest run src/fifo.test.ts", run: makeRun("w2") });
      await delay(15);
      const w3 = withTestFileStagger({ command: "vitest run src/fifo.test.ts", run: makeRun("w3") });

      await Promise.all([holder, w1, w2, w3]);
      expect(order).toEqual(["holder", "w1", "w2", "w3"]);
    });

    it("releases the key when the holder throws and the waiter proceeds", async () => {
      const holder = withTestFileStagger({
        command: "vitest run src/throw.test.ts",
        run: async () => {
          await delay(10);
          throw new Error("holder exploded");
        },
      });
      await delay(5);
      // The holder's throw must still release the key so the queued waiter runs.
      await expect(
        withTestFileStagger({
          command: "vitest run src/throw.test.ts",
          run: async () => "waiter ran",
        }),
      ).resolves.toBe("waiter ran");
      await expect(holder).rejects.toThrow("holder exploded");
      expect(getTestFileStaggerSnapshotForTests()).toEqual({});
    });

    it("proceeds fail-open when the wait cap expires and removes the waiter from the queue", async () => {
      let holderDone = false;
      const holder = withTestFileStagger({
        command: "vitest run src/cap.test.ts",
        run: async () => {
          await delay(200);
          holderDone = true;
        },
      });
      await delay(5);

      const started = Date.now();
      const acquired = await acquireAllTestFileKeys(["src/cap.test.ts"], { waitCapMs: 30 });
      const waitedMs = Date.now() - started;
      // Fail-open: the waiter proceeded while the holder was still running.
      expect(holderDone).toBe(false);
      expect(waitedMs).toBeGreaterThanOrEqual(25);
      expect(waitedMs).toBeLessThan(200);
      expect(acquired.proceededOpen).toBe(true);

      // The expired waiter was removed from the queue, not left behind.
      expect(getTestFileStaggerSnapshotForTests()["src/cap.test.ts"]).toEqual({ held: 1, waiting: 0 });
      acquired.release(); // no-op for the fail-open lease
      await holder;
      expect(getTestFileStaggerSnapshotForTests()).toEqual({});
    });

    it("hands the lock to the next real waiter after a fail-open expiry, not to the expired one", async () => {
      const order: string[] = [];
      const holder = withTestFileStagger({
        command: "vitest run src/handoff.test.ts",
        run: async () => {
          await delay(80);
        },
      });
      await delay(5);
      // Expires fail-open while the holder runs.
      const expired = await acquireAllTestFileKeys(["src/handoff.test.ts"], { waitCapMs: 20 });
      expect(expired.proceededOpen).toBe(true);
      // Queues behind the holder after the expiry.
      const next = withTestFileStagger({
        command: "vitest run src/handoff.test.ts",
        run: async () => {
          order.push("next");
        },
      });
      expect(getTestFileStaggerSnapshotForTests()["src/handoff.test.ts"].waiting).toBe(1);

      await holder;
      await next;
      expired.release();
      expect(order).toEqual(["next"]);
      expect(getTestFileStaggerSnapshotForTests()).toEqual({});
    });

    it("rejects with AbortError while queued and never runs", async () => {
      let ran = false;
      const holder = withTestFileStagger({
        command: "vitest run src/abort.test.ts",
        run: async () => {
          await delay(150);
        },
      });
      await delay(5);
      const controller = new AbortController();
      const queued = withTestFileStagger({
        command: "vitest run src/abort.test.ts",
        signal: controller.signal,
        run: async () => {
          ran = true;
        },
      });
      await delay(10);
      controller.abort();
      await expect(queued).rejects.toMatchObject({ name: "AbortError" });

      // The aborted waiter left the queue; the chain stays healthy for later callers.
      expect(getTestFileStaggerSnapshotForTests()["src/abort.test.ts"]).toEqual({ held: 1, waiting: 0 });
      await holder;
      await withTestFileStagger({
        command: "vitest run src/abort.test.ts",
        run: async () => {
          ran = true;
        },
      });
      expect(ran).toBe(true);
      expect(getTestFileStaggerSnapshotForTests()).toEqual({});
    });

    it("rejects immediately when the signal is already aborted", async () => {
      const controller = new AbortController();
      controller.abort();
      let ran = false;
      await expect(
        withTestFileStagger({
          command: "vitest run src/preabort.test.ts",
          signal: controller.signal,
          run: async () => {
            ran = true;
          },
        }),
      ).rejects.toMatchObject({ name: "AbortError" });
      expect(ran).toBe(false);
    });

    it("releases every key of a multi-file command only after the run settles", async () => {
      const keys: string[] = [];
      await withTestFileStagger({
        command: "vitest run src/m1.test.ts src/m2.test.ts",
        run: async () => {
          keys.push(...Object.keys(getTestFileStaggerSnapshotForTests()));
        },
      });
      expect(keys.sort()).toEqual(["src/m1.test.ts", "src/m2.test.ts"]);
      expect(getTestFileStaggerSnapshotForTests()).toEqual({});
    });

    it("exports the documented fail-open default cap", () => {
      expect(DEFAULT_TEST_FILE_STAGGER_WAIT_CAP_MS).toBe(300_000);
    });
  });
});
