# Connector bridge contract (not installed)

Use this with the [local shadow entry point](SHADOW-CYCLE.md). The bridge is a
trusted operator or an independently reviewed, separately provisioned caller.
It is **not** the model, not candidate code, and not a new process running with
broad repository or server permissions. This document describes the smallest
live integration to review, not switches to enable it. Run the entire sequence
once with private fixtures first; the current coordinator accepts only
`mode:"shadow"` and dry-run report acknowledgments.

## Dispatch and receipts

1. **Intake, read only.** Given the one authorized issue key, fetch that exact
   Jira record (no project-wide query or follow-on ticket selection). Validate
   scope is a benign one-file docs edit. An operator pins the exact bounded
   task bytes, repo, target base as resolved from GitHub, old blob digest, exact
   path and fixed-smoke manifest. Record the approval and check revocation
   before any new work or publication. Supply the immutable task JSON and
   approved policy to `shadow_cycle.py ... start --task ...`. Do not parse the
   ticket into commands or infer paths to edit from it.
2. **Propose.** For the `propose` request, provide only the pinned public or
   explicitly approved source text and bounded task/feedback to the
   provisioned read-only proposer. Kernel-verify a read-only source mount;
   disable shell, edit and connector use and keep provider transport on the
   trusted controller side. Check transcript events contain no tool calls;
   accept only the existing proposal-gate JSON as data. The bridge keeps the
   proposal and trace by digest and builds the `propose` receipt; the model
   cannot emit an authenticated receipt. Do not copy credentials, launcher
   state or log contents to model-visible directories.
3. **Write, check.** Use the exact static `runner.py supervised-proposal
   --operator prepare` and `check` invocations from the
   [supervised runner](README.md), from a trusted checkout outside the
   candidate, with operator pins and the received data file. Hash the exact
   candidate diff for the writer receipt. For the check, archive the fresh
   pinned candidate, compare all allowed blobs and the lock hash, and launch
   only the reviewed fixed isolated suite on approved dependencies. The check
   receipt is the real runner output (not a success flag inferred from text).
   An isolation/budget/test failure blocks; tests never borrow production data.
4. **Review independently.** Another isolated read-only process receives the
   exact diff/base/candidate and fixed-check result, not a writable checkout
   or inherited proposer thread. Verify its transcript and strict #27 review
   JSON. Validate findings actually refer to the allowed file/diff. A new
   request after changes are needed must not reuse a candidate or receipt.
   Carry review feedback as bounded advisory data only; the fixed correction
   ceiling is two. Supply genuinely different proposal, resulting text and diff,
   not another commit around the same bytes. Confirm active base and ticket approval again before
   publishing anything.
5. **Authorize one exact draft separately.** After a positive check and
   independent diff review, only a least-privilege publisher separate from
   proposer/reviewer may publish. Re-read target base and approval. Create
   a new uniquely reserved branch in the OGID repo only, at the exact
   reviewed Git object ID; no force, no overwriting any other branch, no
   workflow dispatch or repository settings changes. Create at most one
   draft PR with the approved base branch, verified base SHA and exact head;
   before retrying an uncertain create, read back the reserved branch and PR.
   If a connector can reproduce the tree but changes the SHA, **stop**; do
   not transfer check/review receipts. This prototype does not authorize a
   GitHub write or implement the publisher.

   **Future alternative for the connected API:** if raw Git object push is
   unavailable, a separately authorized publisher may rebuild the exact
   parent/tree on a new draft and verify the full one-file diff and blob
   digests against the local writer output. The new hosted SHA must become
   the candidate **before** any candidate-bound check or review. Preserve the
   local write/proposal only as provenance; re-run fixed smoke, independent
   review and CI on the newly hosted SHA. In that design a draft can exist
   while unverified only under separate explicitly approved authority; never
   mark it ready automatically. The current coordinator deliberately orders
   check/review before CI, has no hosted-repin transition, and refuses a SHA
   change. Implement and review that alternative separately, not by weakening
   an existing receipt or editing state in place.
6. **Observe CI read only.** Re-read the exact open draft PR and both refs.
   Read only the two required GitHub push runs, via authorized API connector
   or equivalent authenticated reader. Verify repo, exact candidate SHA,
   event, approved workflow path/blob, current attempt and required job
   results. Both runs must be completed success for a positive CI receipt;
   wrong branch/SHA, missing or pending jobs and failed runs never substitute.
   Do not reuse CI from the base or merely matching trees.
7. **Report once, only after separate authorization.** In shadow mode,
   stage the report and acknowledge `dry_run`; no remote action. A future
   least-privilege Jira commenter is scoped to the one already allowlisted
   key and a fixed template of ticket, base/candidate SHAs, check/review
   verdicts and verified links only. It must not transition or close the
   issue. Record the coordinator's idempotency key in a durable sender ledger
   and as an unobtrusive dedup marker in the comment. Reconcile against
   readable comments before another attempt. If delivery is uncertain and
   cannot be verified, stop rather than post a possible duplicate. Do not
   grant merge, deploy, migration, production use or other-issue permissions.

Each step uses its separately named trusted issuer, and records the pending
request ID **before** dispatching any external job. The bridge needs its own
durable external-action ledger: the coordinator's `flock`, atomic state and
receipt replay guard protect local transitions, not model calls or connector
side effects. On restart do not re-trigger an external action that may have
occurred; recover or reconcile the original receipt.

After obtaining a genuinely verified phase-specific body JSON with a trusted
component, this forms the envelope and advances the actual shadow CLI (all
files are private and separate from the model):

```bash
umask 077
jq -n --slurpfile state "$private_inputs/request.json" \
      --slurpfile body "$private_inputs/verified-body.json" '
    $state[0].request as $r |
    {version:1,mode:$r.mode,jira:$r.jira,base:$r.base,
     attempt:$r.attempt,phase:$r.phase,request_id:$r.request_id,issuer:$r.issuer,
     body:$body[0]}
' > "$private_inputs/next-receipt.json"
python3 -B scripts/ogid-cycle/shadow_cycle.py --operator-shadow \
  --allowlist "$private_inputs/policy.json" --state-root "$private_state" \
  advance --receipt "$private_inputs/next-receipt.json" > "$private_inputs/next-state.json"
```

Retain immutable source evidence separately; this wrapping step does not
authenticate or create evidence. The first missing integration step is a
narrow, operator-run bridge rehearsal for **one** approved documentation
ticket: capture real isolated propose/write/check/review receipts; establish
a no-force exact-object publisher or stop if unavailable; read real exact CI;
verify a report replay finds at most one separately authorized Jira comment.
Independently review those live boundaries, including expiry/revocation and
uncertain connector delivery, before installing a scheduler. The dry-run and
synthetic tests alone do not enable unattended development.
