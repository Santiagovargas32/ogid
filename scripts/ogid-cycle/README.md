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

## Supervised one-file proposal (separate manual entry)

This entry does not run an implementer, feed a command to Codex, or change the
older manual cycle. A separately isolated read-only proposer may supply only
the [bounded one-file JSON](proposal-gate/README.md). A trusted operator
selects one Jira task, the source SHA, exact file and old hash independently.
No proposal, Jira text, or reviewer decision chooses a command. There is one
explicit proposal per invocation and no automatic correction or publish loop.

From an operator-controlled copy of the runner, not the candidate, run:

```bash
python3 -B scripts/ogid-cycle/runner.py supervised-proposal --operator prepare \
  --repo "$trusted_local_repo" --base "$base_sha" --task "$task_json" \
  --runs "$private_scratch" --proposal "$bounded_proposal" \
  --allow-path "$one_tracked_text_file" --old-sha256 "$pinned_old_digest" > prepare.json
jq '.receipt' prepare.json > prepared.json
```

The proposed revision is one new local commit in a clean detached disposable
checkout. Use the printed checkout path and make the private runtime stage
from that candidate's exact Git objects, following the fixed smoke procedure
above. Do not mount or read any production directories or credentials.

```bash
python3 -B scripts/ogid-cycle/runner.py supervised-proposal --operator check \
  --repo "$disposable_checkout" --task "$task_json" --prepared prepared.json \
  --stage "$private_candidate_stage" > check.json
python3 -B scripts/ogid-cycle/runner.py supervised-proposal --operator assess \
  --repo "$disposable_checkout" --prepared prepared.json --check check.json \
  --review "$independent_local_review_json"
```

The check invokes only the trusted fixed smoke. Assessment requires its exact
producer receipt, a genuine integer zero for `check_returncode` when marked
passed, and the source blob count and lockfile SHA-256 derived from the exact
candidate Git objects. Keep private receipts and raw logs apart. Review the exact base/candidate diff independently and supply a
review JSON with exactly `jira`, `base`, `candidate`, `path`, `reason` and
`verdict` (`approved`, `changes_requested`, or `not_verified`). A local approval
applies to the diff, not to CI, merge or deployment. Optionally add an
operator-supplied `--ci` observation with exactly `jira`, `base`, `candidate` and
`conclusion`. This runner does not authenticate remote CI or a reviewer. Even
matching positive receipts produce only `ready_for_operator_review`, never an
approval. Missing or stale evidence is `not_verified`; matching failed CI or
changes requested is blocked. Run a fresh handoff if any pinned SHA changes.

Synthetic tests: `cd scripts/ogid-cycle && python3 -B -m unittest -v test_supervised_proposal.py`.
