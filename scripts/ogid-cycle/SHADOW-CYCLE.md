# One allowlisted Jira documentation cycle (shadow only)

`shadow_cycle.py` is a local receipt coordinator for the supervised
[one-file proposal runner](README.md). It advances a finite state machine
automatically when it receives valid observations. The command itself does not
read Jira, invoke a model, select or run candidate commands, start a test
process, create a branch, observe GitHub, post, merge, or deploy. It does not
install a schedule or an unattended worker. A successful shadow run is **not**
proof that any external action occurred.

## Enable one exact ticket in a private shadow spool

Use separate operator-controlled, canonical directories (mode 0700) for
inputs and state. Each input must be an operator-owned regular private file
(mode 0600 or 0400). A trusted operator reviews the ticket's exact UTF-8 bytes
before pinning their SHA-256. A changed Jira description/acceptance is a new
approval decision, not a way to acquire capabilities. The policy approves
one path and one pinned base, rather than a Jira queue, label or recursive set.
For this pilot paths must be an allowed Markdown/text file under `docs/`,
the root `README.md`, or a `README.md` under `scripts/ogid-cycle/`.

Allowlist schema (replace the digest placeholders with actual lowercase
hexadecimal SHA-1/SHA-256 from the approved snapshot):

```json
{
  "version": 1,
  "mode": "shadow",
  "repo": "Santiagovargas32/ogid",
  "jira": "KAN-999",
  "base": "<40 hex characters>",
  "path": "docs/sample.md",
  "task_sha256": "<64 hex characters>",
  "old_sha256": "<64 hex characters>",
  "lock_sha256": "<64 hex characters>",
  "source_blobs": 647,
  "max_corrections": 2,
  "issuers": {
    "propose": "trusted-proposer", "write": "trusted-writer",
    "check": "trusted-checker", "review": "different-readonly-reviewer",
    "ci": "trusted-ci-observer", "report": "trusted-shadow-reporter"
  }
}
```

Derive `old_sha256` from the exact selected Git blob. Derive
`lock_sha256` and `source_blobs` from the approved base's actual fixed-smoke
source manifest; since only documentation is allowed, these may not change.
The example blob count is illustrative. A raw `git ls-tree` count is not
the smoke manifest count: the fixed suite excludes environment examples and
other ineligible objects. `start --pinned-repo` requires a private,
operator-owned mode-0700 local Git directory containing the exact base
commit. It recomputes both pins with the same trusted manifest as the fixed
smoke producer and rejects a mismatch before recording a proposal request.
The Git check reads objects only; it does not run code or read excluded blobs.
Issuer names must be distinct.
**Issuer strings are not authentication**; an operator must import receipts
through a trusted, isolated boundary. Treat all proposer/reviewer/Jira text
as data, never shell commands or changes to policy. Use exactly one state
root per pilot; its lease is local `flock`, not a distributed lock.

```bash
python3 -B scripts/ogid-cycle/shadow_cycle.py --operator-shadow \
  --allowlist "$private_inputs/policy.json" --state-root "$private_state" \
  start --task "$private_inputs/approved-task.json" --pinned-repo "$trusted_private_git_repo"
python3 -B scripts/ogid-cycle/shadow_cycle.py --operator-shadow \
  --allowlist "$private_inputs/policy.json" --state-root "$private_state" \
  advance --receipt "$private_inputs/next-receipt.json"
python3 -B scripts/ogid-cycle/shadow_cycle.py --operator-shadow \
  --allowlist "$private_inputs/policy.json" --state-root "$private_state" show
```

Every response carries `approved:false`. A returned `request` is data for the
next trusted component, not a command or permission to act in another
system. A replay of an already accepted receipt leaves state unchanged. A
different request ID/issuer, invalid input, or busy lease is rejected. State is
written atomically and persists across invocations; selection/dedup is by
ticket + base with the exact policy bytes pinned. Deadline: one hour from
`start`, including time awaiting CI. An invocation after expiry records
`not_verified`, not a new job. Review-requested wording corrections are at most
two and always require a fresh proposal and candidate on the same base. The
state retains accepted proposal, after-content and diff digests across attempts:
a different commit SHA cannot make identical text or diff a valid correction.
The internal v2 state fails closed on legacy v1 state rather than resetting
retry history; preserve old state for operator review.

## Receipt interfaces

A receipt has exactly `version:1`, `mode:"shadow"`, `jira`, `base`, `attempt`,
`phase`, `request_id`, `issuer`, and `body`. Copy the identity fields from
the outstanding request, with no extras. Body fields by phase:

| Phase | Exact body keys | Trusted work/evidence expected |
|---|---|---|
| `propose` | `path,before_sha256,proposal_sha256,isolation,trace_sha256,tool_calls` | Audit a bounded read-only proposal with no tools. `isolation=read_only_data_only`; integer zero tool calls. The proposal bytes stay outside this coordinator. |
| `write` | `prepared,diff_sha256` | Use `runner.py supervised-proposal --operator prepare` outside the model. `prepared` is the exact receipt from #27; it pins the Jira task, proposal and content to one new no-remote checkout. Hash the resulting candidate diff. |
| `check` | `check,isolation_receipt_sha256` | Prepare a fresh archive of the exact candidate and invoke only the supervised pinned fixed check. Supply the complete #27 smoke receipt, and hash the trusted test isolation evidence. |
| `review` | `review,diff_sha256,isolation,trace_sha256,tool_calls,findings` | A distinct, read-only reviewer checks that exact diff, not CI or merge. `review` uses #27's six-field schema. A change request requires concrete findings of exact `path,line,reason`; an approval must have none. |
| `ci` | `pr,runs` | Observe already-authorized real draft publication outside this tool. `pr` contains `repo,number,draft,state,base,head` and must be open/draft on the exact pair. Exactly two distinct push runs, `ci.yml` and `ogid-cycle-fixtures.yml` under `.github/workflows/`, each contain `run_id,workflow,head_sha,event,status,conclusion`. Pending is not success; any stale ref/duplicate is refused. |
| `report` | `delivery,report_sha256,idempotency_key` | Acknowledge the supplied report digest/key only with `delivery:"dry_run"`. Do not send it to Jira/GitHub. |

A proposer/reviewer trace digest accompanies the operator's isolation proof;
the coordinator does not authenticate that trace. Review findings must be
checked against the supplied diff before importing. When a reviewer requests
changes, the next request references the previous receipt as an advisory
digest. It is not a command channel. A failed fixed test or failed/missing CI
does not approve a PR. Matching positive evidence only yields
`ready_for_operator_review`, never authorization to merge or deploy.

## Verified and still needed before enabling live automation

- Run `cd scripts/ogid-cycle && python3 -B -m unittest -v test_shadow_cycle.py`.
  Synthetic process-level fixtures exercise leases, replay, all transitions,
  correction cap, late/stale/refused receipts, simulated CI and dry-run
  reporting. A fixture uses the real #27 supervised writer against a new
  synthetic repository; no external model, PR or Jira side effects occur.
- A live controller still needs independently verified trusted transports:
  Jira read-only intake plus revocation, per-job read-only model environment
  and bounded provider use, isolated staged test dependency provenance,
  distinct trusted reviewer, authorized draft publication, fresh authenticated
  GitHub run/PR observation, and idempotent limited Jira report delivery.
  Validate those bindings and negative cases in a separate review before
  wiring any event or timer. Do not mount production or expose credentials or
  console tools to the model. Do not add production, merge or deployment
  permissions to this path.

See the [least-privilege connector bridge contract](SHADOW-BRIDGE.md).
