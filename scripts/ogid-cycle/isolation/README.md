# Isolated OGID test smoke (Linux, operator-run)

This is a fixed-suite **test process** launcher. It is not the Codex implementer
sandbox and does not change the manual-only KAN-29 controller. It does not
publish, schedule tests from Jira, run deployment acceptance, mount live
volumes, or pass host credentials to the test process. Use a known, operator-
controlled copy of this launcher, never the copy from the candidate under test.

## Prepare three separate inputs

Use a fresh private directory (operator-owned, mode 0700) outside production:

- `src/`: use `git archive` of an exact trusted base or reviewed candidate SHA
  to copy `backend/` and `frontend/js/marketWatchlistModel.js`. Exclude `.env*`,
  database files (`*.sqlite*`, `*.db`), and keys (`*.pem`, `*.key`). Do not copy
  a working directory, its `.git`, private files or symlinks. Create the empty
  `src/backend/node_modules/` mountpoint.
- `runtime/bin/node`: stage the pinned, trusted Linux Node **26.13.1**
  executable. Do not mount the user's local toolchain directory.
- `provision/`: copy only `src/backend/package.json` and `package-lock.json`
  there and install into a fresh `node_modules/` from that lockfile. In
  provisioning, use a fresh HOME/cache, distinct empty user/global npm config
  files and `npm ci --ignore-scripts --no-audit --no-fund`. Verify registry
  entries and integrity in the pinned lockfile before fetching; do not copy
  an existing production install. The pinned **better-sqlite3 13.2.0** package
  includes a Linux x64 N-API prebuild, so no install hook is needed on the
  verified Fedora x64 setup. Provisioning is a separate, operator-controlled
  fetch step; the launcher never installs packages or uses network access.

Obtain the expected SHA-256 from the exact Git object, independently of the
staging directory:

```bash
expected=$(git -C "$clean_repo" show "$sha:backend/package-lock.json" | sha256sum | cut -d' ' -f1)
bash /trusted/path/run-isolated-check.sh "$private_stage" "$expected"
```

The launcher rejects missing and invalid inputs, checks the source lockfile
digest and compares the provisioning copy to it. This is a staging sanity
check, not a package-tree attestation; use a clean, trusted install.

## Boundary and evidence

Requires Bubblewrap with unprivileged user namespaces and a delegated cgroup v2
systemd user manager. There is no host-test fallback. The transient scope must
show live limits (768 MiB memory, at most 64 tasks and one CPU); the launcher
also enforces a 75 s timeout, per-process CPU/file/fd limits and bounded tmpfs.
Use a capped output collector or write to a regular log file. The test process
sees an isolated PID/network/mount namespace, no external interface or route,
an empty temporary HOME and cleared environment. Source, staged dependency
tree, Node executable and required system files are read-only; only private,
bounded scratch mounts are writable. No production mount or runtime credentials
are supplied. Loopback inside the namespace is allowed for fixture HTTP tests.

The launcher first verifies isolation and loads the native SQLite dependency.
The fixed suite exercises fixture WAL backup/migration, dashboard HTTP/304,
the external-volume refusal guard and watchlist behavior. It never uses a real
database or external provider. Missing kernel/controller support, a failed
probe or a failed test returns nonzero. A green run proves only this fixed
test suite and the boundary observed on that run. It does **not** certify the
full backend suite, independent review, KAN-13 operational validation or any
unattended Codex write/implement/repair flow.
