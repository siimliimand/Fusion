# Sandbox Backends

## Linux `bubblewrap` backend

Fusion supports an opt-in Linux sandbox backend using `bubblewrap` (`bwrap`).

- Enable with `sandbox.backend = "bubblewrap"`
- Default remains `native`
- If unavailable, behavior follows `failureMode` (`fail-hard` or `fallback-native`)

### Install

- Debian/Ubuntu: `sudo apt install bubblewrap`
- Fedora: `sudo dnf install bubblewrap`

### Policy mapping

`policyToBwrapArgs()` translates sandbox policy into bwrap args:

- Writable binds (`--bind`): worktree path, pnpm store path, plus configured `allowedWritePaths`
- Read-only binds (`--ro-bind`): repo root (when distinct), system runtime paths (`/usr`, `/bin`, `/lib`, `/lib64`), TLS/DNS paths, and node binary directory

<!--
FNXC:WorkspaceSandbox 2026-12-08-11:55:
KB-068: bind sources that do not exist on disk are omitted from the argv instead of failing the
run. The backend wires an on-disk existence check through `policyToBwrapArgs()`'s `pathExists`
seam at every call site, so an absent pnpm store path or an optional system directory on a
minimal image is skipped rather than aborting `bwrap` with `Can't find source path`. Binds for
paths that do exist are unchanged.
-->

Bind sources that do not exist on disk are omitted from the generated argv (existence-filtered), so an absent package-store path or optional system directory no longer aborts the run with `bwrap: Can't find source path …`.

- Temporary filesystem: `--tmpfs /tmp`
- Working directory: `--chdir <worktreePath>`
- Network isolation: `allowNetwork=false` adds `--unshare-net`
- Environment isolation: `--clearenv` plus allowlisted passthrough (`PATH`, `HOME`, `USER`, `LANG`, `LC_*`, `NODE_*`, `npm_*`, `PNPM_*`, `CI`, `FUSION_*`)

### Port 4040 guard

Port 4040 is reserved for the production dashboard. Sandbox policy rejects `allowedPorts` containing `4040` unless `allowPort4040Override=true` is explicitly set.

### Fusion task sessions

Task sessions resolve the backend with prompt override, project setting, then the native default. When an isolating backend is selected, the declared task boundary is its writable root; workspace tasks use their one task directory, and linked repository worktrees additionally receive the Git administration paths required for commits. The agent `bash` tool and streaming verification both run through that backend. The JavaScript boundary remains active underneath as portable defense in depth when the backend is native or falls back to native.

Defaults remain unchanged: sandboxing is experimental, `backend` defaults to `native`, and `failureMode` defaults to `fail-hard` because host namespace capability is not universal.

Use `fusionWorktreePreset(ctx)` to get the standard Fusion-friendly defaults:

- Worktree writable
- pnpm store writable
- `.fusion/` compatibility metadata and task artifacts are not added to writable mounts

### Integration test

The engine's real-bubblewrap integration test (`BubblewrapBackend > runs real bubblewrap hello integration`) executes real detection and the real backend with no module mocks. It is gated on a functional environment probe — a raw minimal sandbox invocation that answers whether the host can create a bubblewrap sandbox at all — never on binary presence alone and never on the backend's own argv, so sandbox-code regressions still fail loudly. On capable Linux hosts it must run (not skip) and pass; on hosts without bubblewrap, without usable user namespaces, or on non-Linux platforms it skips with a recorded reason.

### Troubleshooting

If you see `bwrap: setting up uid map: Permission denied`, unprivileged user namespaces may be disabled by host policy/kernel settings. Enable user namespaces or use `sandbox.backend = "native"` as a fallback.

Optional bind sources (the resolved package-store path, `/lib64`, `/etc/ca-certificates`, `/etc/ssl` on minimal images) that are absent on the host are omitted from the argv automatically; if a **required** input is missing, expand `allowedReadPaths`/`allowedWritePaths`.

### Related settings

See `docs/settings-reference.md` for full sandbox settings schema and precedence.

## macOS `sandbox-exec` backend

Fusion supports an opt-in macOS sandbox backend using Apple's `sandbox-exec` (Seatbelt).

- Enable with `sandbox.backend = "sandbox-exec"`
- Default remains `native`
- If unavailable, behavior follows `failureMode` (`fail-hard` or `fallback-native`)

### Install / availability

`/usr/bin/sandbox-exec` ships with macOS. If detection fails, install Xcode Command Line Tools and retry.

### Policy mapping

`policyToSbplProfile()` translates policy into an SBPL profile:

- Base deny policy with additive allows
- Writable paths: worktree, pnpm store, `/private/tmp`, and user temp (`/private/var/folders/.../T/`)
- Read paths: repo root (when needed), Node binary directory, and curated system/runtime paths (`/usr`, `/bin`, `/sbin`, `/System`, `/Library`, resolver/cert/hosts/services/timezone paths)
- Network: `allowNetwork=true` enables outbound and local bind, `allowNetwork=false` denies network

### Port 4040 guard

Port 4040 is always blocked in the emitted SBPL profile (`(deny network-bind (local ip "*:4040"))`), and policy rejects explicit 4040 allowance unless `allowPort4040Override=true` is set.

### `.fusion/` write guard

Writable paths under `.fusion/` (including `.fusion/project.json`, retained migration inputs, and `.fusion/tasks/**`) are rejected by policy validation.

### Troubleshooting

If commands fail with `sandbox-exec: ...: Operation not permitted`, expand `allowedReadPaths`/`allowedWritePaths` for required inputs/outputs.

### Deprecation note

Apple marks `sandbox-exec` as deprecated. It remains functional for many workflows, but `failureMode = "fallback-native"` is the recommended hedge when host support varies.
