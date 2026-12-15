"""One operator-supervised text proposal and SHA-pinned local evidence."""
import argparse
import hashlib
import importlib.util
import json
import os
from pathlib import Path
import re
import subprocess
import sys

HERE = Path(__file__).resolve().parent
LIMIT = 16 * 1024
JIRA = re.compile(r"KAN-[1-9][0-9]*\Z")
SHA = re.compile(r"[a-f0-9]{40}\Z")
SHA256 = re.compile(r"[a-f0-9]{64}\Z")
PREPARED = {"schema_version", "jira", "base", "candidate", "path", "before_sha256",
            "after_sha256", "task_sha256", "proposal_sha256", "status"}
REVIEW = {"jira", "base", "candidate", "path", "verdict", "reason"}
CI = {"jira", "base", "candidate", "conclusion"}
CHECK = {"jira", "base", "candidate", "task_sha256", "source_blobs", "lock_sha256",
         "status", "coverage", "check_returncode"}
COVERAGE = "fixed smoke only; not Codex isolation, GitHub CI, independent review or operational acceptance"
LOCK_LIMIT = 1024 * 1024


def gate_module():
    location = HERE / "proposal-gate/controller.py"
    spec = importlib.util.spec_from_file_location("trusted_proposal_gate", location)
    if not spec or not spec.loader:
        raise ValueError("trusted_controller_unavailable")
    gate = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(gate)
    return gate

def load(gate, file):
    raw, _ = gate.bounded_regular(file, LIMIT)
    return json.loads(raw.decode("utf-8"), object_pairs_hook=gate.unique_keys,
                      parse_constant=gate.unusual_constant), raw

def sha(raw):
    return hashlib.sha256(raw).hexdigest()

def task_identity(gate, file):
    task, raw = load(gate, file)
    if not isinstance(task, dict) or set(task) != {"key", "title", "acceptance"}:
        raise ValueError("invalid_task")
    if (not isinstance(task["key"], str) or not JIRA.fullmatch(task["key"])
            or not isinstance(task["title"], str) or not task["title"].strip()
            or not isinstance(task["acceptance"], list) or not task["acceptance"]
            or not all(isinstance(item, str) and item.strip() for item in task["acceptance"])):
        raise ValueError("invalid_task")
    if len(raw) > 12000:
        raise ValueError("invalid_task")
    return task["key"], sha(raw)

def prepared(gate, file):
    value, _ = load(gate, file)
    if not isinstance(value, dict) or set(value) != PREPARED:
        raise ValueError("invalid_prepared_receipt")
    if (type(value["schema_version"]) is not int or value["schema_version"] != 1
            or value["status"] != "local_candidate_prepared"
            or not isinstance(value["jira"], str) or not JIRA.fullmatch(value["jira"])
            or any(not isinstance(value[k], str) or not SHA.fullmatch(value[k])
                   for k in ("base", "candidate"))
            or any(not isinstance(value[k], str) or not SHA256.fullmatch(value[k])
                   for k in ("before_sha256", "after_sha256", "task_sha256", "proposal_sha256"))):
        raise ValueError("invalid_prepared_receipt")
    gate.allowed_parts(value["path"])
    return value

def matches(observation, pin, keys=("jira", "base", "candidate")):
    return type(observation) is dict and all(observation.get(k) == pin[k] for k in keys)

def smoke_inputs(repo, pin):
    # Derive the envelope's pin from trusted Git objects, not from either receipt.
    import manual_check
    files = manual_check.expected_files(repo, pin["candidate"])
    _, lock_blob, size = files[manual_check.LOCK]
    if not 0 < size <= LOCK_LIMIT:
        raise ValueError("lockfile_outside_receipt_budget")
    lock_content = manual_check.git(repo, "cat-file", "blob", lock_blob)
    if len(lock_content) != size:
        raise ValueError("lockfile_size_mismatch")
    return {"source_blobs": len(files), "lock_sha256": sha(lock_content)}

def local_check_error(check, pin, fixed):
    if not matches(check, pin) or check.get("task_sha256") != pin["task_sha256"]:
        return "missing_or_stale_local_check"
    if (set(check) != CHECK or check["coverage"] != COVERAGE
            or type(check["source_blobs"]) is not int
            or type(check["check_returncode"]) is not int
            or not -255 <= check["check_returncode"] <= 255
            or check["status"] not in ("fixed_smoke_passed", "fixed_smoke_not_verified")):
        return "invalid_local_check_receipt"
    if (check["status"] == "fixed_smoke_passed") != (check["check_returncode"] == 0):
        return "inconsistent_local_check_receipt"
    if check["lock_sha256"] != fixed["lock_sha256"] or check["source_blobs"] != fixed["source_blobs"]:
        return "local_check_source_pin_mismatch"
    return None

def classify(pin, check, review, ci, fixed):
    result = {"jira": pin["jira"], "base": pin["base"], "candidate": pin["candidate"],
              "status": "not_verified", "approved": False}
    if type(ci) is dict and (set(ci) != CI or not matches(ci, pin)):
        return {**result, "reason": "invalid_or_stale_ci"}
    if matches(ci, pin) and ci["conclusion"] in ("failure", "cancelled", "timed_out"):
        return {**result, "status": "blocked", "reason": "candidate_ci_failed"}
    error = local_check_error(check, pin, fixed)
    if error:
        return {**result, "reason": error}
    if check.get("status") != "fixed_smoke_passed":
        return {**result, "reason": "local_smoke_not_passed"}
    if (type(review) is not dict or set(review) != REVIEW
            or not matches(review, pin, ("jira", "base", "candidate", "path"))
            or not isinstance(review["reason"], str) or not review["reason"].strip()
            or len(review["reason"].encode("utf-8")) > 2048):
        return {**result, "reason": "missing_invalid_or_stale_review"}
    if review["verdict"] == "changes_requested":
        return {**result, "status": "blocked", "reason": "independent_review_requests_changes"}
    if review["verdict"] != "approved":
        return {**result, "reason": "review_not_verified"}
    if not matches(ci, pin) or ci["conclusion"] != "success":
        return {**result, "reason": "candidate_ci_missing_or_not_green",
                "local_smoke_and_review_match": True}
    return {**result, "status": "ready_for_operator_review",
            "reason": "matching_operator_evidence_not_authenticated_remote_ci"}

def verify_repo(gate, repo, pin):
    git = gate.git
    if (git(repo, "rev-parse", "HEAD").decode("ascii").strip() != pin["candidate"]
            or git(repo, "show", "-s", "--format=%P", pin["candidate"]).decode("ascii").strip() != pin["base"]
            or git(repo, "diff", "--name-only", "-z", pin["base"], pin["candidate"], "--")
               != pin["path"].encode("ascii") + b"\0"
            or git(repo, "status", "--porcelain", "--untracked-files=all", "--ignored=traditional", "-z")):
        raise ValueError("checkout_is_not_exact_clean_single_file_candidate")
    after = gate.require_exact_file(repo, pin["candidate"], pin["path"])
    before = gate.require_exact_file(repo, pin["base"], pin["path"])
    if sha(before) != pin["before_sha256"] or sha(after) != pin["after_sha256"]:
        raise ValueError("checkout_content_pin_mismatch")

def prepare(gate, args):
    jira, task_hash = task_identity(gate, args.task)
    proposal_bytes, _ = gate.bounded_regular(args.proposal, LIMIT)
    # Copy the data before applying so its receipt cannot refer to different bytes.
    import tempfile
    with tempfile.TemporaryDirectory(prefix="proposal-data-") as tmp:
        proposal = Path(tmp) / "proposal.json"
        proposal.write_bytes(proposal_bytes)
        applied = gate.apply(source=args.repo, scratch_root=args.runs, pin=args.base,
                             path=args.allow_path, old_hash=args.old_sha256, proposal=proposal)
    repo = Path(applied["checkout"])
    try:
        gate.git(repo, "add", "--", args.allow_path)
        gate.git(repo, "-c", "user.name=OGID supervised pilot",
                 "-c", "user.email=ogid-pilot@example.invalid", "-c", "commit.gpgsign=false",
                 "commit", "-qm", jira + ": supervised one-file proposal")
        candidate = gate.git(repo, "rev-parse", "HEAD").decode("ascii").strip()
        pin = {"schema_version": 1, "jira": jira, "base": args.base, "candidate": candidate,
               "path": args.allow_path, "before_sha256": args.old_sha256,
               "after_sha256": applied["after_sha256"], "task_sha256": task_hash,
               "proposal_sha256": sha(proposal_bytes), "status": "local_candidate_prepared"}
        verify_repo(gate, repo, pin)
    except BaseException:
        import shutil
        shutil.rmtree(repo)
        raise
    return {"receipt": pin, "checkout": str(repo)}

def fixed_check(gate, args, pin):
    verify_repo(gate, args.repo, pin)
    if task_identity(gate, args.task) != (pin["jira"], pin["task_sha256"]):
        raise ValueError("task_pin_mismatch")
    command = [sys.executable, "-B", str(HERE / "manual_check.py"), "--operator-check",
               "--repo", str(args.repo), "--task", str(args.task), "--stage", str(args.stage),
               "--jira", pin["jira"], "--base", pin["base"], "--candidate", pin["candidate"]]
    result = subprocess.run(command, stdout=subprocess.PIPE, timeout=110, check=False)
    if len(result.stdout) > 256 * 1024:
        raise ValueError("fixed_check_output_limit")
    # The known launcher is the only selected executable; the bounded output is evidence, not instructions.
    try:
        record = json.loads(result.stdout)
    except ValueError as exc:
        raise ValueError("fixed_check_receipt_missing") from exc
    error = local_check_error(record, pin, smoke_inputs(args.repo, pin))
    if error:
        raise ValueError(error)
    if (result.returncode == 0) != (record["check_returncode"] == 0):
        raise ValueError("fixed_check_process_receipt_disagrees")
    verify_repo(gate, args.repo, pin)
    return record

def make_parser():
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument("--operator", action="store_true", help="explicitly authorize this manual phase")
    actions = p.add_subparsers(dest="action", required=True)
    setup = actions.add_parser("prepare")
    for f in ("repo", "runs", "task", "proposal"):
        setup.add_argument("--" + f, type=Path, required=True)
    for f in ("base", "allow-path", "old-sha256"):
        setup.add_argument("--" + f, required=True)
    check = actions.add_parser("check")
    for f in ("repo", "task", "stage", "prepared"):
        check.add_argument("--" + f, type=Path, required=True)
    assess = actions.add_parser("assess")
    for f in ("repo", "prepared", "check", "review", "ci"):
        assess.add_argument("--" + f, type=Path, required=f in ("repo", "prepared", "check"))
    return p

def main(argv=None):
    args = make_parser().parse_args(argv)
    if not args.operator:
        print(json.dumps({"status": "not_verified", "approved": False, "reason": "explicit_operator_required"}))
        return 2
    os.umask(0o077)
    try:
        gate = gate_module()
        if args.action == "prepare":
            result = prepare(gate, args)
        else:
            pin = prepared(gate, args.prepared)
            if args.action == "check":
                result = fixed_check(gate, args, pin)
            else:
                verify_repo(gate, args.repo, pin)
                def evidence(file):
                    if file is None:
                        return None
                    return load(gate, file)[0]
                result = classify(pin, evidence(args.check), evidence(args.review), evidence(args.ci),
                                  smoke_inputs(args.repo, pin))
    except (ValueError, OSError, subprocess.SubprocessError, RecursionError, UnicodeError) as exc:
        reason = str(exc) if type(exc).__name__ in ("Rejected", "ValueError") else "verification_error"
        print(json.dumps({"status": "not_verified", "approved": False, "reason": reason[:256]}))
        return 2
    print(json.dumps(result, indent=2))
    if args.action == "prepare" or result["status"] in ("fixed_smoke_passed", "ready_for_operator_review"):
        return 0
    return 2
