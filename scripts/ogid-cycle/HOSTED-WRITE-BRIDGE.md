# Exact hosted write receipt (operator-run, one README only)

This is the narrow GitHub-connector alternative described in
[SHADOW-BRIDGE.md](SHADOW-BRIDGE.md). The hosted connector can reconstruct a
commit with the exact parent and tree but give it a **new commit SHA**. Use
this bridge after a verified local #27 writer receipt and during #29's
`waiting_write` phase, **before candidate-bound check, review or CI
assessment**. It emits a normal #29 write envelope for the hosted SHA and a
local audit record. No new state-machine transition or live switch is needed.
It does not publish a branch, call GitHub/Jira, sign attestations, use model
credentials, or authorize merge. It only supports
`scripts/ogid-cycle/README.md` in the approved OGID feature branch flow.

## Plan from private approved inputs

A trusted operator has already opted in to one actual Jira task and pinned
one base, path and old content digest under the same #29 allowlist. The
read-only proposer produces bounded data; the supervised writer prepares
a clean detached disposable commit. The provider cannot see the policy,
scratch roots, this tool, observer credentials, or GitHub/Jira connectors.

Use the current `waiting_write` output of `shadow_cycle.py` (not a fabricated
view) and extract `.receipt` from the real
`runner.py supervised-proposal --operator prepare` output into
`local-prepared.json`. All files/parents must satisfy the shadow private file
rules. Both Git repositories passed to this bridge must be distinct,
canonical, operator-owned 0700 directories.

```bash
umask 077
python3 -B scripts/ogid-cycle/hosted_write_receipt.py --operator-hosted-pin \
  --allowlist "$inputs/policy.json" --request "$inputs/waiting-write.json" \
  --local-repo "$local_disposable_repo" \
  --local-prepared "$inputs/local-prepared.json" plan > "$inputs/hosted-plan.json"
```

The plan does not authorize publication. A separate, already-authorized
publisher may reserve only the returned `reserved_head_ref` (derived from
Jira, pinned base and current request ID), using one exact new Markdown blob,
its verified tree and original single parent. Re-read the active
`feat/agentic-intelligence` ref and approved task first. Do not force-push,
reuse a branch from another request, publish changes from a candidate worktree,
or overwrite an existing unrelated branch. Make only an open draft and mark
it unverified. A retry of uncertain GitHub delivery must reconcile the
reserved ref/PR first. This tool cannot supply that authorization.

## Observe and verify the hosted object

Through a trusted authenticated connector, read the exact draft PR, its new
commit and both current refs. Use GitHub's full PR response (including
`base.repo.full_name` and `head.repo.full_name`), the exact Git commit response
(with tree and one parent), and current refs. Stop unless the observed base
and head refs still point to those exact SHAs. Save these fields from the
actual observations in a private `observed.json`:

```json
{
  "source": "github_authenticated_connector",
  "observed_at": "<fresh UTC instant ending Z>",
  "repo": "Santiagovargas32/ogid",
  "number": 123,
  "draft": true,
  "state": "open",
  "base_repo": "Santiagovargas32/ogid",
  "head_repo": "Santiagovargas32/ogid",
  "base_ref": "feat/agentic-intelligence",
  "head_ref": "<reserved_head_ref>",
  "base_sha": "<exact approved base SHA>",
  "head_sha": "<new observed hosted SHA>",
  "parent_sha": "<sole parent of hosted commit>",
  "tree_sha": "<actual hosted commit tree SHA>",
  "changed_files": 1
}
```

The source string is **not authentication**. `--operator-hosted-pin` is an
explicit assertion by an operator who obtained those observations from the
trusted connector and checked current refs. The script independently checks
these assertions against the fetched Git objects, but it does not trust a
webhook, Jira text, model output or self-declared issuer to authenticate them.
Keep the source responses private for audit; a changed ref needs a new review,
not a new assertion copied from a stale draft.

In a fresh private hosted checkout, fetch only the approved public repo and
exact observed hosted object plus its approved parent. Check out the hosted
SHA detached and clean; no repository scripts are run. Then:

```bash
python3 -B scripts/ogid-cycle/hosted_write_receipt.py --operator-hosted-pin \
  --allowlist "$inputs/policy.json" --request "$inputs/waiting-write.json" \
  --local-repo "$local_disposable_repo" --local-prepared "$inputs/local-prepared.json" \
  verify --observation "$inputs/observed.json" --hosted-repo "$hosted_disposable_repo" \
  > "$inputs/hosted-write-and-audit.json"
jq -e '.receipt' "$inputs/hosted-write-and-audit.json" > "$inputs/hosted-write.json"
python3 -B scripts/ogid-cycle/shadow_cycle.py --operator-shadow \
  --allowlist "$inputs/policy.json" --state-root "$state" \
  advance --receipt "$inputs/hosted-write.json"
```

Verify the resulting request is `waiting_check` on the **hosted** SHA. The old
writer's content hashes are provenance only; there are no transferred check,
review or CI assertions. Use a fresh exact hosted archive for #27's isolated
fixed check, a new independent review on that SHA, and authenticated latest
push CI for that exact SHA. Re-reading current refs remains the bridge's
responsibility immediately before running each phase or posting anything.
The `local_candidate_prepared` label is the existing writer-envelope schema:
it does not assert that the writer itself created the hosted commit. The
audit contains the real connector receipt digest, both verified Git snapshots,
and `candidate_check_review_ci_transferred:false`.

Exit 78 means rejected; no code or state mutation occurs in this bridge.
If the state is no longer `waiting_write` for this request, the observations
are stale, the draft scope differs, the hosted checkout is dirty, or any
parent/tree/blob/diff check disagrees, stop. Do not edit #29 state in place or
transfer evidence from the prior local SHA.

## Local verification

`cd scripts/ogid-cycle && python3 -B -m unittest -v test_hosted_write_receipt.py`

These tests use the real #27 writer and #29 CLI on synthetic repos. A separate
synthetic Git commit reconstructs a new SHA on the same parent/tree. The old
SHA's fixture check is rejected; only fresh hosted SHA evidence can progress
the coordinator. No live connector, provider, publication, Jira comment,
or unattended operation is tested or enabled here.
