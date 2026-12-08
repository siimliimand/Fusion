---
"@runfusion/fusion": patch
---

summary: Sandboxed commands no longer abort when an optional bind source (such as the pnpm store path) is missing.
category: fix
dev: Bubblewrap argv construction now routes through an on-disk existence filter (`policyToBwrapArgs`' `pathExists` seam) at every call site, so an absent package-store path or optional system directory is omitted from the binds instead of failing `bwrap` with "Can't find source path".
