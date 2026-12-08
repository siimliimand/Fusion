import { describe, expect, it, beforeEach } from "vitest";
import { setTimeout as delay } from "node:timers/promises";
import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import {
  resetTestFileStaggerForTests,
  wrapToolsWithVerificationStagger,
} from "../concurrency/verification-file-stagger.js";

/*
 * FNXC:VerificationFileStagger 2026-11-12-22:13:
 * Wrapper-composition acceptance for the session bash path (KB-052). Follows the
 * bash-containment wrapper-test pattern: a fake bash ToolDefinition records start/end
 * events; wrapped concurrent executions of two same-key commands must serialize (no
 * overlap in recorded intervals), different-key commands must overlap freely, non-vitest
 * commands must execute immediately without touching the lock, and params/results must
 * pass through unchanged. Registry state is module-global — reset in beforeEach.
 */

interface RecordedEvent {
  name: string;
  phase: "start" | "end";
  at: number;
}

describe("wrapToolsWithVerificationStagger", () => {
  beforeEach(() => {
    resetTestFileStaggerForTests();
  });

  const makeBashTool = (execute: (...args: unknown[]) => Promise<unknown>): ToolDefinition =>
    ({
      name: "bash",
      label: "bash",
      description: "",
      parameters: {},
      execute,
    }) as ToolDefinition;

  const recordingRun =
    (events: RecordedEvent[], name: string, delayMs: number) =>
    async (): Promise<unknown> => {
      events.push({ name, phase: "start", at: Date.now() });
      await delay(delayMs);
      events.push({ name, phase: "end", at: Date.now() });
      return { ok: true, command: name };
    };

  const execute = (tool: ToolDefinition, callId: string, params: Record<string, unknown>): Promise<unknown> =>
    (tool.execute as (...args: unknown[]) => Promise<unknown>)(callId, params, undefined);

  it("serializes two same-key bash commands (no overlap in recorded intervals)", async () => {
    const events: RecordedEvent[] = [];
    const infoLines: string[] = [];
    const warnLines: string[] = [];
    const [wrapped] = wrapToolsWithVerificationStagger(
      [
        makeBashTool(async (_callId: unknown, params: { command: string }) =>
          recordingRun(events, params.command, 50)(),
        ),
      ],
      { taskId: "KB-052", log: { info: (m) => infoLines.push(m), warn: (m) => warnLines.push(m) } },
    );

    const command = "vitest run src/same.test.ts";
    // Same-key serialization forces the recorded order start1, end1, start2, end2.
    await Promise.all([execute(wrapped, "call-1", { command }), execute(wrapped, "call-2", { command })]);

    const intervals = [0, 1].map((i) => {
      const starts = events.filter((e) => e.phase === "start");
      const ends = events.filter((e) => e.phase === "end");
      return { start: starts[i].at, end: ends[i].at };
    });
    // Same file, two concurrent bash commands: the intervals must not overlap.
    expect(intervals[0].start < intervals[1].end && intervals[1].start < intervals[0].end).toBe(false);
    // The waiter started only after the holder finished.
    const holder = intervals[0].start <= intervals[1].start ? intervals[0] : intervals[1];
    const waiter = holder === intervals[0] ? intervals[1] : intervals[0];
    expect(waiter.start).toBeGreaterThanOrEqual(holder.end);

    // Only the waiter (the second acquisition) logged a stagger line.
    const staggerLines = infoLines.filter((line) => line.includes("[verification-stagger]"));
    expect(staggerLines).toHaveLength(1);
    expect(staggerLines[0]).toContain("task=KB-052");
    expect(staggerLines[0]).toContain("keys=1");
    expect(staggerLines[0]).toContain("outcome=staggered");
    expect(warnLines).toHaveLength(0);
  });

  it("runs different-key bash commands in parallel", async () => {
    const events: RecordedEvent[] = [];
    const [wrapped] = wrapToolsWithVerificationStagger(
      [
        makeBashTool(async (_callId: unknown, params: { command: string }) =>
          recordingRun(events, params.command, 80)(),
        ),
      ],
      {},
    );

    await Promise.all([
      execute(wrapped, "call-1", { command: "vitest run src/a.test.ts" }),
      execute(wrapped, "call-2", { command: "vitest run src/b.test.ts" }),
    ]);

    const starts = events.filter((e) => e.phase === "start").map((e) => e.at);
    const ends = events.filter((e) => e.phase === "end").map((e) => e.at);
    // Both started before either finished — different files never serialize.
    expect(Math.max(...starts)).toBeLessThan(Math.min(...ends));
  });

  it("executes a non-vitest command immediately while a same-file holder runs", async () => {
    const events: RecordedEvent[] = [];
    const [wrapped] = wrapToolsWithVerificationStagger(
      [
        makeBashTool(async (_callId: unknown, params: { command: string }) => {
          if (params.command === "vitest run src/hold.test.ts") {
            return recordingRun(events, params.command, 120)();
          }
          return recordingRun(events, params.command, 5)();
        }),
      ],
      {},
    );

    // Hold the file lock through the wrapped tool itself.
    const holder = execute(wrapped, "hold", { command: "vitest run src/hold.test.ts" });
    await delay(10);
    // A non-vitest command must not queue behind the holder.
    await execute(wrapped, "noop", { command: "git status" });
    await holder;

    const noopEnd = events.filter((e) => e.name === "git status" && e.phase === "end")[0];
    const holderEnd = events.filter((e) => e.name === "vitest run src/hold.test.ts" && e.phase === "end")[0];
    expect(noopEnd.at).toBeLessThan(holderEnd.at);
  });

  it("passes params through unchanged and returns the underlying result", async () => {
    const underlyingResult = { ok: true, ran: true, stdout: "out" };
    let capturedArgs: unknown[] | null = null;
    const [wrapped] = wrapToolsWithVerificationStagger(
      [
        makeBashTool(async (...args: unknown[]) => {
          capturedArgs = args;
          return underlyingResult;
        }),
      ],
      {},
    );

    const params = { command: "vitest run src/passthrough.test.ts" };
    const result = await execute(wrapped, "call-id-9", params);

    expect(result).toBe(underlyingResult);
    expect(capturedArgs).not.toBeNull();
    expect((capturedArgs as unknown[])[0]).toBe("call-id-9");
    expect((capturedArgs as unknown[])[1]).toBe(params);
  });

  it("does not wrap non-bash tools", () => {
    const readTool = { name: "read", label: "read", description: "", parameters: {}, execute: async () => ({}) };
    const [unwrapped] = wrapToolsWithVerificationStagger([readTool as ToolDefinition], {});
    expect(unwrapped).toBe(readTool);
  });
});
