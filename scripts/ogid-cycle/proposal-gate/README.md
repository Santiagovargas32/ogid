# One-file proposal gate (operator-run prototype)

The proposer returns data, not commands. This standalone trusted writer is
for one approved text-file replacement at an exact Git base. The caller must
be a trusted operator; run this controller outside the proposer's workspace.
A proposer should see only a separately enforced read-only source snapshot. It
must not have access to the private scratch root or writer. This artifact does
not launch or configure Codex, attest that editing tools are disabled, schedule
Jira or CI, publish a branch, or enable unattended automation.

## Inputs

The operator selects a trusted local Git repository, a full SHA-1 commit, one
exact tracked relative file path, and the SHA-256 of that file at the commit.
These pins are not taken from the proposal. Use a private, symlink-free mode
0700 scratch directory elsewhere on the host. A fresh detached checkout is
created by the controller from the selected commit, not the input worktree; it never edits the input repository or an existing
checkout. Use a small trusted local repo, since a shallow checkout still
materializes its pinned tree. Linux, Python 3, Git and `prlimit` are required.

The proposal is a UTF-8 JSON object, with exactly these four keys:

```json
{
  "schema_version": 1,
  "path": "docs/notes.txt",
  "before_sha256": "<the pinned file's 64-character lowercase SHA-256>",
  "new_text": "The complete replacement text.\n"
}
```

The prototype supports one tracked, non-executable regular text file only. It
rejects symlinks, hardlinked destination files, control bytes except tab and LF,
dot-prefixed path components,
select sensitive file types, absolute paths and traversal. Each text is capped
at 8 KiB, JSON at 16 KiB. No model-supplied command, base selection, destination
directory or extra field is accepted.

```bash
python3 scripts/ogid-cycle/proposal-gate/controller.py \
  --apply-to-new-checkout \
  --source "$trusted_local_repo" --scratch-root "$private_scratch" \
  --base-commit "$pinned_sha" --allow-path docs/notes.txt \
  --expected-old-sha256 "$pinned_old_digest" --proposal "$bounded_json_file"
```

Without the explicit apply flag, the controller returns exit 78 before
reading the proposal. It verifies the old committed bytes, creates a new
unpushed detached checkout with clean Git state and no configured remote, and
rechecks the old file before atomic replacement. It preserves the file mode
and verifies the exact one-file diff afterward. Validation errors are
machine-readable and no successful checkout is returned; failed checkouts
created by the controller are discarded. The output is a local checkout for
review, not an instruction to merge. This is not a generic patch parser or a
complete security boundary for hostile Git repositories or other processes
under the same OS identity.

## Tests

`cd scripts/ogid-cycle/proposal-gate && python3 -B -m unittest -v test_controller.py`

These make disposable synthetic repos and test the actual CLI. No model,
credentials, services, publication, candidate-defined tests or Internet
access are used. Git commands run from a fixed argv with file-only transport,
timeouts, bounded output and a per-file size limit; no Git hooks or cloned
source configuration are used.

## Interpreting supervised evidence

In this manual-only trial, mark the candidate blocked if its CI has failed.
Otherwise, mark it not verified if candidate CI evidence or review is missing,
or if the review is invalid. A review tied to a different base or candidate SHA
is stale and leaves the candidate not verified unless CI has failed. Any change
to the base or candidate SHA requires fresh evidence.

Record the ticket, exact base and candidate SHAs, and bounded pointers to
checks, review, and CI. Record separately validated local tests as local
evidence. Passing the fixed local smoke cannot establish GitHub CI success or
operational approval, including approval to deploy.
