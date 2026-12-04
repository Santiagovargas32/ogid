# OGID cycle runner (first slice)

One manually supplied KAN ticket, one pinned Git base, one isolated development
worktree. No open-ended queue, Jira writes, pushes, workflow modifications, API
key use, merges, deployment, or live services. A passing local check and a
separate read-only, tool-less structured Codex review must both refer to the
same SHA; there can be up to two corrections. Base checkout is cloned without
a shared object store and the clone's origin is removed.

Run the fixture suite: `python3 -m unittest -v test_runner.py`.

Inputs: explicit `--manual-checks` is required; without it the runner stops before
it creates a checkout or launches Codex. There is deliberately no unattended
mode. Subprocesses have wall-clock limits and a 4 MiB combined output ceiling.
`--repo` a local clone holding the base; `--base` full SHA; `--task`
UTF-8 JSON with exactly `key`, `title`, and list of `acceptance` strings;
`--check-json` operator-selected command as a JSON argv array, never taken from
Jira instructions; `--runs` private artifacts directory; `--corrections` 0–2.

Run only for ordinary repo tasks. The check is an operator-supplied process, not
an OS sandbox on its own: choose an isolated test configuration with no
production access, avoid live services, and run in an externally enforced boundary
without production mounts, network, active environment files or credentials;
give tests only an isolated HOME, a worktree and pre-provisioned test dependencies.
The first slice has not implemented or attested that boundary and must not be used
as an unattended cron, CI workflow or Jira-triggered job. This tool deliberately
does not install dependencies or copy an active .env. The controller commits
locally, requires a clean worktree before and after each check (including ignored
files), and verifies HEAD after the check. Direct caches to an isolated temp
directory or remove them before the check exits. If a check leaves artifacts,
the runner stops as not verified rather than passing them to a correction round.
The reviewer receives the bounded patch/task/check tail as untrusted data, has
no tools or repository access, and returns strict JSON in a regular file, limited
to 64 KiB before decoding. Its findings require
a path in the diff and a positive line number; neither the model's output nor
test success alone acknowledges an acceptance criterion not proven by the
provided inputs. The result remains local, not proof of GitHub CI, browser,
15+60, 32+4 or restoration.

Every run leaves a private result.json, per-attempt logs/reviews and a worktree
for reproduction. Exit 0 means local review passed; 2 means blocked or not
verified. Failed checks suppress review and trigger correction only within the
budget; malformed, mismatched and uncertain review stops the run. Review logs
and test output can be sensitive; do not attach them wholesale to Jira.

## Manual handoff: one Jira and one immutable candidate

`runner.py` remains manual-only. This handoff is an **operator-run test check**,
not the runner's implementer sandbox, not an unattended workflow, and not a
replacement for CI or a separate review. Do not pass it as the runner's
`--check-json`: the fresh implementation SHA is unknown until after the
implementation attempt, and reusing a fixed preprovisioned stage would test
the wrong commit. Do not copy a production database, toolchain or environment.

1. Select one task, explicit acceptance criteria, trusted base and candidate
   (full commit IDs). Reuse the runner task JSON containing exactly `key`,
   `title` and `acceptance`; prose is never used to pick or run commands. For a
   manual candidate from the runner, compare both SHAs and the ticket against
   its result before handing off; this tool does not attest a runner report.
2. Use a fresh private operator-owned stage. Follow the [fixed isolation
   procedure](isolation/README.md) to provision Node and dependencies. Prepare
   `stage/src` from the exact candidate's Git archive, not the worktree.
   Include only `backend/` and `frontend/js/marketWatchlistModel.js`; exclude
   `.env*`, `*.sqlite*`, `*.db`, `*.pem`, and `*.key`; create the empty
   `stage/src/backend/node_modules/` mountpoint. Keep the stage operator-owned
   and untouched by other processes between verification and execution.
3. From an independently trusted checkout of these scripts, run:

```bash
python3 scripts/ogid-cycle/manual_check.py \
  --repo "$clean_repo" --task "$operator_task_json" --jira "$jira_key" \
  --base "$base_sha" --candidate "$candidate_sha" --stage "$private_stage"
```

This checks ancestry and hashes **every staged source file** against its
candidate Git blob; missing files, extra files, symlinks, changed content,
wrong mode and over-budget inputs stop the handoff. A matching stage without
the test flag produces `source_matched_test_not_run`, **not** a passed test.
Append `--operator-check` to invoke only the trusted fixed launcher with
the expected lockfile SHA-256 from the candidate's Git object. The launcher
enforces the existing test process boundary and checks the provisioning
lockfile; the adapter does not independently attest the preprovisioned package
tree or executable. There is no host-test fallback.

Keep the bounded smoke evidence with the candidate SHA, then require external
CI and separate review of that same SHA before proposing integration. Any
different candidate needs a new exact source stage. None of these checks
closes KAN-13, validates a deployment or permits automated merges.

Local synthetic fixtures: from `scripts/ogid-cycle`, run
`python3 -m unittest -v test_manual_check.py`.
