---
"@runfusion/fusion": patch
---

summary: Stagger concurrent full-file test runs of the same file so busy hosts stop multiplying flaky results.
category: fix
dev: Adds packages/engine/src/concurrency/verification-file-stagger.ts — a per-test-file keyed FIFO lock (fail-open after a 5-minute cap) applied in the pi session bash wrapper chain (between the rtk rewrite and bash containment) and inside the global verification slot in both engine-mediated verification runners (run-verification-tool.ts, verification-utils.ts). Waits log `[verification-stagger]` session-log lines; watch-mode vitest, non-vitest runners, and commands naming no test file pass through untouched.
