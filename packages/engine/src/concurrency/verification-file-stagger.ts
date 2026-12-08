/*
FNXC:VerificationFileStagger 2026-11-12-22:13:
Per-test-file verification stagger for one host. During KB-031, three registered-flake
sightings (suite-only-flakes register entries 26 and 27) landed in
PlanningModeModal.planning-flow.test.tsx across its first three solo full-file runs, exactly
while sibling tasks KB-028 and KB-029 ran their own full-file verification on the same host;
zero sightings in the three consecutive green runs after the overlap ended. Engine-mediated
verification is already serialized by the process-wide verification slot
(verification-concurrency.ts, default limit 1), but agent-session bash commands that invoke
vitest directly bypass that slot entirely — that unserialized surface is the gap this module
closes, and applying the same keyed lock to the engine-mediated runners future-proofs them for
operators who raise the verification slot cap above 1.

FNXC:VerificationFileStagger 2026-11-12-22:13:
Fail-open by construction: a waiter held behind a same-file sibling proceeds after
DEFAULT_TEST_FILE_STAGGER_WAIT_CAP_MS (5 minutes) whether or not the lock was ever granted —
a cap expiry is logged and the command runs unlocked, never failed. Cooperative scheduling
must not be able to turn a slow sibling into a verification error. The only hard failure path
is an explicit AbortSignal aborting while queued, which mirrors withVerificationSlot's
AbortError contract so cancelled sessions leave the queue immediately.

FNXC:VerificationFileStagger 2026-11-12-22:13:
Exclusions: watch-mode vitest (no `run` subcommand and no `--run` flag) never locks — an
interactive vitest session would hold a same-file lock indefinitely; directory-only arguments,
package-script-mediated runs without a literal `vitest` token, and non-vitest runners (jest,
node --test) are out of scope and pass through untouched.

FNXC:VerificationFileStagger 2026-11-12-22:13:
Honest limits: classification is cooperative scheduling built on string inspection of the final
command text, not security — the same framing as bash-containment. Shell expansion,
`cd`-prefixed relative paths, and variables carrying file names can under-key (less staggering;
the safe direction — verification still runs) or over-key (extra serialization; bounded by the
fail-open cap). Chained commands key on the union of their segments' files; multi-file commands
hold every named key for the whole command. Keys are normalized to repo-relative POSIX paths
when the file sits under the session cwd/worktree so sibling tasks in different worktrees of
one host share a key.
*/
import type { ToolDefinition } from "@earendil-works/pi-coding-agent";

/** Bounded wait before a queued same-file waiter proceeds fail-open (5 minutes). */
export const DEFAULT_TEST_FILE_STAGGER_WAIT_CAP_MS = 300_000;

/**
 * FNXC:VerificationFileStagger 2026-11-12-22:13:
 * Test-file token shape shared with run-verification-tool.ts's marathon detector:
 * `foo.test.ts`, `foo.spec.tsx`, `foo.test.mjs`, etc.
 */
const TEST_FILE_PATTERN = /\.(test|spec)\.[cm]?[tj]sx?$/;

/** Shell operator tokens that split a command line into independently classified segments. */
const SEGMENT_SEPARATORS = new Set(["&&", "||", ";", "|", "&"]);

interface StaggerChain {
  /** Live holders of this key (1 while held; direct handoff keeps it at 1). */
  held: number;
  /** FIFO queue of waiters; non-empty only while `held > 0`. */
  queue: StaggerWaiter[];
}

interface StaggerWaiter {
  resolve: (holds: boolean) => void;
  reject: (err: Error) => void;
  chain: StaggerChain;
  key: string;
  cancelTimer: () => void;
  removeAbortListener: () => void;
}

/** key -> chain. Module-global so every session on this host shares the same stagger. */
const chains = new Map<string, StaggerChain>();

/**
 * FNXC:VerificationFileStagger 2026-11-12-22:13:
 * Mirror of concurrency.ts createAbortError: the rejection shape callers already
 * handle for withVerificationSlot queue aborts.
 */
function createAbortError(): Error {
  if (typeof DOMException === "function") {
    try {
      return new DOMException("The operation was aborted", "AbortError");
    } catch {
      // fall through to the plain Error shape
    }
  }
  const err = new Error("The operation was aborted");
  err.name = "AbortError";
  return err;
}

/**
 * Port of run-verification-tool.ts shellSplit: whitespace tokenizer honoring
 * single/double quotes and backslash escapes. Returns null on unbalanced quotes
 * so a malformed command classifies to zero keys instead of mis-keying.
 */
function shellSplit(input: string): string[] | null {
  const tokens: string[] = [];
  let current = "";
  let quote: "'" | "\"" | null = null;
  let escaped = false;

  for (const char of input) {
    if (escaped) {
      current += char;
      escaped = false;
      continue;
    }
    if (char === "\\" && quote !== "'") {
      escaped = true;
      continue;
    }
    if (quote) {
      if (char === quote) {
        quote = null;
      } else {
        current += char;
      }
      continue;
    }
    if (char === "'" || char === "\"") {
      quote = char;
      continue;
    }
    if (/\s/.test(char)) {
      if (current.length > 0) {
        tokens.push(current);
        current = "";
      }
      continue;
    }
    current += char;
  }

  if (escaped) current += "\\";
  if (quote !== null) return null;
  if (current.length > 0) tokens.push(current);
  return tokens;
}

function isVitestToken(token: string): boolean {
  return token === "vitest" || token.endsWith("/vitest");
}

/**
 * FNXC:VerificationFileStagger 2026-11-12-22:13:
 * Normalize one test-file token into a stable cross-worktree key: absolute paths under
 * the session cwd/worktree base become repo-relative; leading `./` is stripped;
 * Windows separators fold to `/`.
 */
function normalizeStaggerKey(token: string, cwdBase: string | undefined): string {
  let key = token.replaceAll("\\", "/");
  if (cwdBase) {
    const base = cwdBase.replaceAll("\\", "/").replace(/\/+$/, "");
    if (key.startsWith("/") && (key === base || key.startsWith(`${base}/`))) {
      key = key.slice(base.length).replace(/^\/+/, "");
    }
  }
  if (key.startsWith("./")) key = key.slice(2);
  return key;
}

/**
 * Classify a command string into the set of test-file stagger keys it names.
 * Returns a sorted, deduped list; empty when the command names no test file
 * (non-vitest runners, watch-mode vitest, directory-only filters, malformed quoting).
 */
export function extractStaggerTestFileKeys(command: string, cwdBase?: string): string[] {
  if (!command || !command.trim()) return [];
  const tokens = shellSplit(command);
  if (!tokens || tokens.length === 0) return [];

  // FNXC:VerificationFileStagger 2026-11-12-22:13: chained commands classify per
  // segment so `vitest a.test.ts && vitest b.test.ts` keys on the union, and a
  // watch-mode segment never legitimizes a run-mode sibling segment.
  const keys = new Set<string>();
  let segment: string[] = [];
  const flushSegment = () => {
    for (const key of extractKeysFromSegment(segment, cwdBase)) {
      keys.add(key);
    }
    segment = [];
  };
  for (const token of tokens) {
    if (SEGMENT_SEPARATORS.has(token)) {
      flushSegment();
      continue;
    }
    segment.push(token);
  }
  flushSegment();

  return [...keys].sort();
}

function extractKeysFromSegment(tokens: string[], cwdBase: string | undefined): string[] {
  const vitestIndex = tokens.findIndex(isVitestToken);
  if (vitestIndex < 0) return [];

  const after = tokens.slice(vitestIndex + 1);
  // FNXC:VerificationFileStagger 2026-11-12-22:13: watch-mode guard — vitest without
  // a `run` subcommand and without a `--run` flag is interactive; it must never hold
  // a same-file lock. Both markers must appear within this segment (the tokenizer
  // already split operator chains), so a `&&`-sibling's `run` cannot leak across.
  const hasRunSubcommand = after.includes("run");
  const hasRunFlag = after.includes("--run");
  if (!hasRunSubcommand && !hasRunFlag) return [];

  const keys: string[] = [];
  for (const token of after) {
    if (token.startsWith("-")) continue; // flags and their inline values never name files
    if (!TEST_FILE_PATTERN.test(token)) continue;
    const normalized = normalizeStaggerKey(token, cwdBase);
    if (normalized) keys.push(normalized);
  }
  return keys;
}

/** Remove a settled waiter from its chain and detach timer/abort wiring. */
function detachWaiter(waiter: StaggerWaiter): void {
  waiter.cancelTimer();
  waiter.removeAbortListener();
  const idx = waiter.chain.queue.indexOf(waiter);
  if (idx >= 0) waiter.chain.queue.splice(idx, 1);
}

/**
 * Acquire one key. Resolves immediately when the key is free; otherwise queues FIFO.
 * Resolves `holds: true` when the caller owns the key (must release), or
 * `holds: false` when the fail-open wait cap expired and the caller proceeds unlocked.
 * `queuedAt` stamps actual queue entry (null when the key was free on arrival) so wait
 * logging reflects real queuing, not event-loop scheduling noise.
 * Rejects with an AbortError when `signal` aborts while queued (waiter removed).
 */
function acquireKey(
  key: string,
  options: { signal?: AbortSignal; waitCapMs?: number },
): Promise<{ key: string; holds: boolean; queuedAt: number | null }> {
  if (options.signal?.aborted) {
    return Promise.reject(createAbortError());
  }

  let chain = chains.get(key);
  if (!chain) {
    chain = { held: 0, queue: [] };
    chains.set(key, chain);
  }

  if (chain.held === 0) {
    chain.held = 1;
    return Promise.resolve({ key, holds: true, queuedAt: null });
  }

  const queuedAt = Date.now();
  return new Promise<{ key: string; holds: boolean; queuedAt: number | null }>((resolve, reject) => {
    let settled = false;
    const waiter: StaggerWaiter = {
      chain,
      key,
      resolve: (holds) => {
        if (settled) return;
        settled = true;
        detachWaiter(waiter);
        resolve({ key, holds, queuedAt });
      },
      reject: (err) => {
        if (settled) return;
        settled = true;
        detachWaiter(waiter);
        reject(err);
      },
      cancelTimer: () => {},
      removeAbortListener: () => {},
    };

    const capMs = options.waitCapMs ?? DEFAULT_TEST_FILE_STAGGER_WAIT_CAP_MS;
    const timer = setTimeout(() => {
      // FNXC:VerificationFileStagger 2026-11-12-22:13: fail-open — a cap expiry
      // removes the waiter from the queue and PROCEEDS unlocked; it never fails
      // the caller's command because a sibling held the lock.
      waiter.resolve(false);
    }, capMs);
    if (typeof timer.unref === "function") timer.unref();
    waiter.cancelTimer = () => clearTimeout(timer);

    if (options.signal) {
      const signal = options.signal;
      const onAbort = () => waiter.reject(createAbortError());
      signal.addEventListener("abort", onAbort, { once: true });
      waiter.removeAbortListener = () => signal.removeEventListener("abort", onAbort);
    }

    chain.queue.push(waiter);
  });
}

/** Release one key and hand it to the next FIFO waiter (direct transfer, no re-acquire). */
function releaseKey(key: string): void {
  const chain = chains.get(key);
  if (!chain) return;
  chain.held = Math.max(0, chain.held - 1);
  if (chain.held > 0) return;
  const next = chain.queue.shift();
  if (next) {
    chain.held = 1;
    next.resolve(true);
    return;
  }
  // Nothing held and nobody queued — drop the chain so the registry never grows unboundedly.
  chains.delete(key);
}

export interface AcquiredTestFileKeys {
  /** True when at least one key was granted fail-open after the wait cap expired. */
  proceededOpen: boolean;
  /**
   * FNXC:VerificationFileStagger 2026-11-12-22:13:
   * Milliseconds spent actually QUEUED for a key (0 when every key was free on
   * arrival). Deliberately not wall-clock acquire time: a free acquisition must
   * never log a stagger wait just because the event loop lagged a millisecond.
   */
  waitedMs: number;
  release: () => void;
}

/**
 * Acquire every key in sorted order (cycle-free by construction: a caller waits on
 * the next key only while holding earlier ones, and every caller holds ALL its keys
 * before running, so no two commands can hold each other's keys). Returns the
 * release function (frees in reverse order; fail-open keys are skipped) plus
 * whether any key was granted fail-open.
 */
export async function acquireAllTestFileKeys(
  keys: string[],
  options: { signal?: AbortSignal; waitCapMs?: number } = {},
): Promise<AcquiredTestFileKeys> {
  const sorted = [...new Set(keys)].sort();
  const leases: { key: string; holds: boolean; queuedAt: number | null }[] = [];
  try {
    for (const key of sorted) {
      leases.push(await acquireKey(key, options));
    }
  } catch (err) {
    for (const lease of leases.reverse()) {
      if (lease.holds) releaseKey(lease.key);
    }
    throw err;
  }
  const proceededOpen = leases.some((lease) => !lease.holds);
  const firstQueueEntry = leases.find((lease) => lease.queuedAt !== null)?.queuedAt ?? null;
  const waitedMs = firstQueueEntry !== null ? Math.max(0, Date.now() - firstQueueEntry) : 0;
  return {
    proceededOpen,
    waitedMs,
    release: () => {
      for (const lease of leases.reverse()) {
        if (lease.holds) releaseKey(lease.key);
      }
    },
  };
}

export interface TestFileStaggerParams<T> {
  command: string;
  cwd?: string;
  signal?: AbortSignal;
  taskId?: string;
  /** Test override for DEFAULT_TEST_FILE_STAGGER_WAIT_CAP_MS. */
  waitCapMs?: number;
  run: () => Promise<T>;
  log?: { info: (message: string) => void; warn: (message: string) => void };
}

function formatStaggerLine(
  taskId: string | undefined,
  keyCount: number,
  waitedMs: number,
  outcome: "staggered" | "proceeded-open",
): string {
  return `[verification-stagger] task=${taskId ?? "unknown"} keys=${keyCount} waitedMs=${waitedMs} outcome=${outcome}`;
}

/** Log a `[verification-stagger]` wait line: info when staggered, warn when fail-open. */
function logStaggerWait(
  log: TestFileStaggerParams<unknown>["log"],
  taskId: string | undefined,
  keyCount: number,
  waitedMs: number,
  proceededOpen: boolean,
): void {
  if (!log || waitedMs <= 0) return;
  if (proceededOpen) {
    log.warn(formatStaggerLine(taskId, keyCount, waitedMs, "proceeded-open"));
  } else {
    log.info(formatStaggerLine(taskId, keyCount, waitedMs, "staggered"));
  }
}

/**
 * Run `params.run` while holding every test-file stagger key the command names.
 * Zero keys → `run()` directly with zero locking. Waits are FIFO per key, bounded
 * by the fail-open cap, and logged as `[verification-stagger]` lines when a wait
 * actually occurred.
 */
export async function withTestFileStagger<T>(params: TestFileStaggerParams<T>): Promise<T> {
  const keys = extractStaggerTestFileKeys(params.command, params.cwd);
  if (keys.length === 0) {
    return params.run();
  }
  const acquired = await acquireAllTestFileKeys(keys, {
    signal: params.signal,
    waitCapMs: params.waitCapMs,
  });
  try {
    logStaggerWait(params.log, params.taskId, keys.length, acquired.waitedMs, acquired.proceededOpen);
    return await params.run();
  } finally {
    acquired.release();
  }
}

/** Test helper: clear every lock chain so tests never leak keys across cases. */
export function resetTestFileStaggerForTests(): void {
  chains.clear();
}

/** Diagnostic: current chain snapshot (held counts + queued waiter counts). */
export function getTestFileStaggerSnapshotForTests(): Record<string, { held: number; waiting: number }> {
  const snapshot: Record<string, { held: number; waiting: number }> = {};
  for (const [key, chain] of chains) {
    snapshot[key] = { held: chain.held, waiting: chain.queue.length };
  }
  return snapshot;
}

export interface VerificationStaggerWrapperOptions {
  taskId?: string;
  worktreePath?: string;
  log?: { info: (message: string) => void; warn: (message: string) => void };
}

/**
 * FNXC:VerificationFileStagger 2026-11-12-22:13:
 * Session-bash wrapper: hold the per-file stagger lock around the whole bash
 * execute for commands that name test files. Sits between the rtk rewrite and
 * bash-containment in the pi.ts chain so it classifies the FINAL post-rewrite
 * command string (the rewrite forwards its rewritten command to inner layers),
 * matching the containment contract documented at the wrapToolsWithBashContainment
 * call site. Non-bash tools pass through unwrapped; classification misses take the
 * zero-lock fast path.
 */
export function wrapToolsWithVerificationStagger(
  tools: ToolDefinition[],
  options: VerificationStaggerWrapperOptions = {},
): ToolDefinition[] {
  return tools.map((tool) => {
    if (tool.name !== "bash") {
      return tool;
    }
    const originalExecute = tool.execute as unknown as (...args: unknown[]) => Promise<unknown>;
    return {
      ...tool,
      execute: (async (...args: unknown[]) => {
        const params = (args[1] ?? {}) as Record<string, unknown>;
        const command = typeof params.command === "string" ? params.command : "";
        const signal = args[2] as AbortSignal | undefined;
        // FNXC:VerificationFileStagger 2026-11-12-22:13: prefer the tool-call cwd,
        // fall back to the session worktree so keys normalize to the shared
        // repo-relative space sibling tasks on this host key on.
        const normalizationBase =
          typeof params.cwd === "string" && params.cwd.trim() ? params.cwd : options.worktreePath;
        const keys = extractStaggerTestFileKeys(command, normalizationBase);
        if (keys.length === 0) {
          return originalExecute(...args);
        }
        const acquired = await acquireAllTestFileKeys(keys, { signal });
        try {
          logStaggerWait(options.log, options.taskId, keys.length, acquired.waitedMs, acquired.proceededOpen);
          return await originalExecute(...args);
        } finally {
          acquired.release();
        }
      }) as unknown as ToolDefinition["execute"],
    };
  });
}
