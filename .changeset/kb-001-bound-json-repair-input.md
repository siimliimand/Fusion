---
"@runfusion/fusion": patch
---

summary: Prevents dashboard freezes from oversized agent tool-call streams.
category: fix
dev: pnpm patches bound @earendil-works/pi-ai and @earendil-works/pi-coding-agent repair inputs at 2 MiB in pnpm-managed installs (source checkouts, workspace deployments, Docker images). npm-installed @runfusion/fusion consumers resolve unpatched pi packages from the registry — reaching them needs the cap upstream (github.com/earendil-works/pi) to ride a future pi package version bump; recorded here as operator-visible context, not a task step.
