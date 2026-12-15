"""One allowlisted, localhost-only Jira cycle state machine. Shadow receipts only."""
import argparse
import fcntl
import hashlib
import json
import os
from pathlib import Path
import re
import secrets
import stat
import subprocess
import sys
import tempfile
import time

import supervised_proposal as sp

REPO = "Santiagovargas32/ogid"
ROLES = ("propose", "write", "check", "review", "ci", "report")
WORKFLOWS = (".github/workflows/ci.yml", ".github/workflows/ogid-cycle-fixtures.yml")
POLICY = {"version", "mode", "repo", "jira", "base", "path", "task_sha256",
          "old_sha256", "lock_sha256", "source_blobs", "max_corrections", "issuers"}
ENVELOPE = {"version", "mode", "jira", "base", "attempt", "phase", "request_id", "issuer", "body"}
STATE = {"version", "key", "policy_sha256", "phase", "request_id", "attempt", "candidate", "started_at",
         "proposal", "diff", "feedback", "used_candidates", "used_proposals",
         "used_after_contents", "used_diffs", "consumed", "result"}
STATE_VERSION = 2
MAX_RECEIPT = 16 * 1024
MAX_CYCLE_SECONDS = 3600
ISSUER = re.compile(r"[a-z0-9][a-z0-9_.-]{0,47}\Z")
TOKEN = re.compile(r"[a-f0-9]{32}\Z")

class Closed(ValueError):
    pass

def require(claim, why):
    if not claim:
        raise Closed(why)

def object_keys(value, keys, why):
    require(type(value) is dict and set(value) == keys, why)

def exact_int(value, lo, hi):
    return type(value) is int and lo <= value <= hi

def hashed(value, pattern=sp.SHA256):
    return type(value) is str and bool(pattern.fullmatch(value))

def canonical(value):
    return (json.dumps(value, sort_keys=True, separators=(",", ":"), ensure_ascii=True) + "\n").encode()

def sha(value):
    return hashlib.sha256(value).hexdigest()

def shared(value, left, keys):
    return all(value.get(k) == left[k] for k in keys)

def bounded_text(value, maxlen):
    return type(value) is str and bool(value.strip()) and len(value.encode("utf-8")) <= maxlen

def get_json(gate, source, limit=MAX_RECEIPT):
    workspace(source.parent)
    raw, meta = gate.bounded_regular(source, limit)
    require(meta.st_uid == os.getuid() and meta.st_nlink == 1
            and stat.S_IMODE(meta.st_mode) in (0o400, 0o600),
            "source_must_be_operator_private")
    value = json.loads(raw.decode("utf-8"), object_pairs_hook=gate.unique_keys,
                       parse_constant=gate.unusual_constant)
    return value, raw

def policy(gate, source):
    v, raw = get_json(gate, source)
    object_keys(v, POLICY, "invalid_allowlist_schema")
    require(type(v["version"]) is int and v["version"] == 1 and v["mode"] == "shadow"
            and v["repo"] == REPO and hashed(v["jira"], sp.JIRA) and hashed(v["base"], sp.SHA)
            and all(hashed(v[k]) for k in ("task_sha256", "old_sha256", "lock_sha256"))
            and exact_int(v["source_blobs"], 1, 2000) and exact_int(v["max_corrections"], 0, 2),
            "invalid_allowlist_pins")
    parts = gate.allowed_parts(v["path"])
    require(parts[-1].endswith((".md", ".txt")) and
            (parts[0] == "docs" or v["path"] == "README.md" or
             parts[:2] == ["scripts", "ogid-cycle"] and parts[-1] == "README.md"),
            "path_outside_documentation_scope")
    object_keys(v["issuers"], set(ROLES), "invalid_issuer_policy")
    require(all(hashed(i, ISSUER) for i in v["issuers"].values())
            and len(set(v["issuers"].values())) == len(ROLES), "issuers_must_be_distinct")
    return v, sha(raw)

def task(gate, source, p):
    value, raw = get_json(gate, source, 12000)
    object_keys(value, {"key", "title", "acceptance"}, "invalid_task_schema")
    require(value["key"] == p["jira"] and sha(raw) == p["task_sha256"]
            and bounded_text(value["title"], 1024) and type(value["acceptance"]) is list
            and 1 <= len(value["acceptance"]) <= 16
            and all(bounded_text(x, 2048) for x in value["acceptance"]), "task_not_explicitly_allowlisted")

def workspace(path):
    raw = Path(os.path.abspath(path))
    actual = raw.resolve(strict=True)
    s = actual.stat()
    require(raw == actual and stat.S_ISDIR(s.st_mode) and s.st_uid == os.getuid() and
            stat.S_IMODE(s.st_mode) == 0o700, "state_root_must_be_private_and_not_symlinked")
    return actual

def preflight_smoke(repo, p):
    import manual_check
    repo = workspace(repo)
    try:
        require(manual_check.git(repo, "cat-file", "-t", p["base"]).strip() == b"commit",
                "pinned_smoke_base_is_not_a_commit")
        fixed = sp.smoke_inputs(repo, {"candidate": p["base"]})
    except (subprocess.SubprocessError, OSError) as exc:
        raise Closed("pinned_smoke_source_unavailable") from exc
    require(fixed["source_blobs"] == p["source_blobs"], "allowlist_smoke_source_count_mismatch")
    require(fixed["lock_sha256"] == p["lock_sha256"], "allowlist_smoke_lock_digest_mismatch")

def state_key(p):
    return p["jira"] + "-" + p["base"]

def new_token():
    return secrets.token_hex(16)

def step(s, phase):
    s["phase"] = phase
    s["request_id"] = new_token()

def initial(key, authority):
    return {"version":STATE_VERSION,"key":key,"policy_sha256":authority,"phase":"propose","request_id":new_token(),
            "attempt":0,"candidate":None,"proposal":None,"diff":None,"feedback":None,
            "used_candidates":[],"used_proposals":[],"used_after_contents":[],"used_diffs":[],
            "consumed":[],"result":None,"started_at":int(time.time())}

def no_symlink_lock(root, key):
    fd = os.open(root / (key + ".lock"), os.O_CREAT | os.O_RDWR | os.O_NOFOLLOW | os.O_NONBLOCK, 0o600)
    try:
        s = os.fstat(fd)
        require(stat.S_ISREG(s.st_mode) and s.st_uid==os.getuid() and s.st_nlink==1 and
                stat.S_IMODE(s.st_mode)==0o600, "state_lease_not_private")
        try:
            fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError as exc:
            raise Closed("lease_busy") from exc
    except BaseException:
        os.close(fd)
        raise
    return fd

def save(path, s):
    with tempfile.NamedTemporaryFile(dir=path.parent, prefix=".shadow-", delete=False) as f:
        temp = Path(f.name)
        try:
            f.write(canonical(s))
            f.flush()
            os.fsync(f.fileno())
            os.replace(temp, path)
            fd = os.open(path.parent, os.O_DIRECTORY | os.O_RDONLY)
            try:
                os.fsync(fd)
            finally:
                os.close(fd)
        finally:
            temp.unlink(missing_ok=True)

def validate_state(s, key, authority, p):
    object_keys(s, STATE, "unknown_state")
    require(type(s["version"]) is int and s["version"] == STATE_VERSION and s["key"] == key and s["policy_sha256"] == authority
            and exact_int(s["started_at"],1,10**11)
            and s["phase"] in (*ROLES, "done") and hashed(s["request_id"], TOKEN)
            and exact_int(s["attempt"], 0, p["max_corrections"])
            and type(s["used_candidates"]) is list and len(s["used_candidates"]) <= 3
            and all(hashed(v, sp.SHA) for v in s["used_candidates"])
            and type(s["consumed"]) is list and len(s["consumed"]) <= 16
            and all(hashed(v) for v in s["consumed"]), "invalid_or_changed_state_policy")
    require(all(s[k] is None or hashed(s[k]) for k in ("proposal", "diff", "feedback"))
            and (s["candidate"] is None or s["candidate"] in s["used_candidates"])
            and len(s["used_candidates"])==len(set(s["used_candidates"]))
            and len(s["consumed"])==len(set(s["consumed"])), "invalid_state_receipt_pins")
    for name in ("used_proposals", "used_after_contents", "used_diffs"):
        digests=s[name]
        require(type(digests) is list and len(digests) <= p["max_corrections"]+1
                and all(hashed(v) for v in digests) and len(digests)==len(set(digests)),
                "invalid_state_novelty_history")
    writes=len(s["used_candidates"])
    require(writes==len(s["used_after_contents"])==len(s["used_diffs"])
            and 0 <= len(s["used_proposals"])-writes <= 1
            and (s["proposal"] is None or [s["proposal"]]==s["used_proposals"][-1:])
            and (s["diff"] is None or [s["diff"]]==s["used_diffs"][-1:]),
            "invalid_state_novelty_history")
    phase=s["phase"]
    require((phase not in ("check","review","ci") or (s["candidate"] is not None and
            s["proposal"] is not None and s["diff"] is not None))
            and (phase != "write" or s["proposal"] is not None), "invalid_state_phase_pins")
    outcome=s["result"]
    if phase in ("report","done"):
        require(type(outcome) is dict and
                set(outcome) in ({"status","reason"},{"status","reason","pr","ci_run_ids"})
                and outcome.get("status") in ("blocked","not_verified","ready_for_operator_review")
                and bounded_text(outcome.get("reason"),128), "invalid_state_outcome")
        if outcome["status"]=="ready_for_operator_review":
            require(set(outcome)=={"status","reason","pr","ci_run_ids"}
                    and exact_int(outcome["pr"],1,10**9)
                    and type(outcome["ci_run_ids"]) is list and len(outcome["ci_run_ids"])==2
                    and all(exact_int(x,1,10**15) for x in outcome["ci_run_ids"])
                    and outcome["ci_run_ids"][0]!=outcome["ci_run_ids"][1]
                    and s["candidate"] is not None, "invalid_ready_state")
    else:
        require(outcome is None,"unexpected_state_outcome")

def report(p, s):
    return {"jira":p["jira"],"base":p["base"],"candidate":s["candidate"],"path":p["path"],
            "corrections":s["attempt"],"approved":False,**s["result"]}

def report_key(p,s):
    return ":".join((s["key"], s["candidate"] or "no-candidate", s["result"]["status"]))

def view(p, s):
    if s["phase"] == "done":
        return {**report(p,s),"shadow_report_acknowledged":True,"request":None}
    req={"mode":"shadow","jira":p["jira"],"base":p["base"],"candidate":s["candidate"],"path":p["path"],
         "task_sha256":p["task_sha256"],"attempt":s["attempt"],"phase":s["phase"],"request_id":s["request_id"],
         "issuer":p["issuers"][s["phase"]],"cycle_deadline":s["started_at"]+MAX_CYCLE_SECONDS}
    if s["phase"] == "propose":
        req.update(old_sha256=p["old_sha256"], feedback_sha256=s["feedback"], operation="read_only_data_only")
    elif s["phase"] == "write":
        req.update(proposal_sha256=s["proposal"], operation="supervised_proposal_prepare")
    elif s["phase"] == "check":
        req.update(lock_sha256=p["lock_sha256"], source_blobs=p["source_blobs"], operation="supervised_proposal_fixed_check")
    elif s["phase"] == "review":
        req.update(diff_sha256=s["diff"], operation="independent_read_only_diff_review")
    elif s["phase"] == "ci":
        req.update(expected_workflows=list(WORKFLOWS), operation="observe_exact_push_ci_no_publish")
    else:
        body=report(p,s)
        req.update(report=body, report_sha256=sha(canonical(body)),
                   idempotency_key=report_key(p,s), operation="dry_run_report_no_external_write")
    return {"status":s["result"]["status"] if s["result"] is not None else "waiting_" + s["phase"],
            "approved":False,"request":req}

def terminal(s, status, reason, **safe):
    s["result"]={"status":status,"reason":reason,**safe}
    step(s,"report")

def clean_model_receipt(b):
    return (b["isolation"] == "read_only_data_only" and exact_int(b["tool_calls"],0,0)
            and hashed(b["trace_sha256"]))

def candidate_pin(p,s,path=True):
    pins={k:p[k] for k in ("jira","base","task_sha256")}
    pins["candidate"]=s["candidate"]
    if path:
        pins["path"]=p["path"]
    return pins

def check_ci(p,s,b):
    object_keys(b,{"pr","runs"},"invalid_ci_body")
    pr=b["pr"]
    object_keys(pr,{"repo","number","draft","state","base","head"},"invalid_pr_receipt")
    require(pr["repo"]==REPO and exact_int(pr["number"],1,10**9) and pr["draft"] is True
            and pr["state"]=="open" and pr["base"]==p["base"] and pr["head"]==s["candidate"],
            "wrong_draft_pr_pin")
    require(type(b["runs"]) is list and len(b["runs"])==len(WORKFLOWS), "incomplete_ci_runs")
    valid={}
    for run in b["runs"]:
        object_keys(run,{"run_id","workflow","head_sha","event","status","conclusion"},"invalid_ci_run")
        require(run["workflow"] in WORKFLOWS and run["workflow"] not in valid
                and exact_int(run["run_id"],1,10**15) and run["head_sha"]==s["candidate"]
                and run["event"]=="push" and run["status"] in ("queued","in_progress","completed")
                and (run["conclusion"] in ("success","failure","cancelled","timed_out","skipped","neutral")
                     if run["status"]=="completed" else run["conclusion"] is None), "invalid_or_stale_ci_run")
        valid[run["workflow"]]=run
    require(len({x["run_id"] for x in valid.values()})==len(WORKFLOWS),"duplicate_ci_run_id")
    if any(x["conclusion"] in ("failure","cancelled","timed_out") for x in valid.values()):
        terminal(s,"blocked","exact_candidate_ci_failed")
    elif not all(x["status"]=="completed" for x in valid.values()):
        return False
    elif not all(x["conclusion"]=="success" for x in valid.values()):
        terminal(s,"not_verified","exact_candidate_ci_not_green")
    else:
        terminal(s,"ready_for_operator_review","shadow_receipts_match_no_merge_approval",
                 pr=pr["number"],ci_run_ids=sorted(x["run_id"] for x in valid.values()))
    return True

def move(p, s, received, raw):
    digest=sha(raw)
    if digest in s["consumed"]:
        return False
    object_keys(received,ENVELOPE,"invalid_receipt_envelope")
    require(s["phase"] in ROLES and type(received["version"]) is int and received["version"]==1
            and received["mode"]=="shadow" and shared(received,p,("jira","base"))
            and type(received["attempt"]) is int and received["attempt"]==s["attempt"]
            and received["phase"]==s["phase"] and received["request_id"]==s["request_id"]
            and received["issuer"]==p["issuers"][s["phase"]],"wrong_receipt_scope_or_issuer")
    b=received["body"]
    phase=s["phase"]
    if phase=="propose":
        object_keys(b,{"path","before_sha256","proposal_sha256","isolation","trace_sha256","tool_calls"},
                    "invalid_proposal_receipt")
        require(b["path"]==p["path"] and b["before_sha256"]==p["old_sha256"]
                and hashed(b["proposal_sha256"]) and clean_model_receipt(b),"proposal_not_isolated_or_pinned")
        require(b["proposal_sha256"] not in s["used_proposals"], "proposal_content_already_attempted")
        s["proposal"]=b["proposal_sha256"]
        s["used_proposals"].append(s["proposal"])
        step(s,"write")
    elif phase=="write":
        object_keys(b,{"prepared","diff_sha256"},"invalid_writer_receipt")
        o=b["prepared"]
        object_keys(o,sp.PREPARED,"invalid_prepared_receipt")
        require(type(o["schema_version"]) is int and o["schema_version"]==1 and
                shared(o,p,("jira","base","path","task_sha256")) and
                o["status"]=="local_candidate_prepared" and o["before_sha256"]==p["old_sha256"]
                and o["proposal_sha256"]==s["proposal"] and hashed(o["after_sha256"])
                and o["after_sha256"]!=p["old_sha256"] and hashed(o["candidate"],sp.SHA)
                and o["candidate"]!=p["base"] and o["candidate"] not in s["used_candidates"]
                and hashed(b["diff_sha256"]), "writer_candidate_not_fresh_or_pinned")
        require(o["after_sha256"] not in s["used_after_contents"]
                and b["diff_sha256"] not in s["used_diffs"], "writer_content_or_diff_already_attempted")
        s["candidate"]=o["candidate"]
        s["used_candidates"].append(o["candidate"])
        s["used_after_contents"].append(o["after_sha256"])
        s["diff"]=b["diff_sha256"]
        s["used_diffs"].append(s["diff"])
        step(s,"check")
    elif phase=="check":
        object_keys(b,{"check","isolation_receipt_sha256"},"invalid_check_body")
        require(hashed(b["isolation_receipt_sha256"]),"missing_test_isolation_receipt")
        err=sp.local_check_error(b["check"],candidate_pin(p,s),p)
        require(not err,err)
        if b["check"]["status"]=="fixed_smoke_passed":
            step(s,"review")
        else:
            terminal(s,"blocked","fixed_isolated_smoke_failed")
    elif phase=="review":
        object_keys(b,{"review","diff_sha256","isolation","trace_sha256","tool_calls","findings"},
                    "invalid_review_body")
        o=b["review"]
        object_keys(o,sp.REVIEW,"invalid_review_receipt")
        require(shared(o,candidate_pin(p,s),("jira","base","candidate","path"))
                and clean_model_receipt(b) and b["diff_sha256"]==s["diff"]
                and o["verdict"] in ("approved","changes_requested","not_verified")
                and bounded_text(o["reason"],2048)
                and type(b["findings"]) is list and len(b["findings"])<=8,
                "review_not_independent_or_pin_mismatch")
        for finding in b["findings"]:
            object_keys(finding,{"path","line","reason"},"invalid_review_finding")
            require(finding["path"]==p["path"] and exact_int(finding["line"],1,10**6)
                    and bounded_text(finding["reason"],512),"review_finding_outside_scope")
        if o["verdict"]=="changes_requested":
            require(bool(b["findings"]),"changes_requested_requires_findings")
            if s["attempt"]==p["max_corrections"]:
                terminal(s,"blocked","correction_budget_exhausted")
            else:
                s.update(attempt=s["attempt"]+1, candidate=None, proposal=None, diff=None, feedback=digest)
                step(s,"propose")
        elif o["verdict"]=="not_verified":
            terminal(s,"not_verified","independent_review_not_verified")
        else:
            require(not b["findings"],"approval_contradicts_findings")
            step(s,"ci")
    elif phase=="ci":
        if not check_ci(p,s,b):
            return False
    else:
        object_keys(b,{"delivery","report_sha256","idempotency_key"},"invalid_report_receipt")
        require(b["delivery"]=="dry_run" and b["report_sha256"]==sha(canonical(report(p,s)))
                and b["idempotency_key"]==report_key(p,s),"report_ack_not_shadow_or_wrong_digest")
        step(s,"done")
    s["consumed"].append(digest)
    return True

def main(argv=None):
    a=argparse.ArgumentParser(description=__doc__)
    a.add_argument("--operator-shadow", action="store_true")
    a.add_argument("--allowlist",type=Path,required=True)
    a.add_argument("--state-root",type=Path,required=True)
    cmd=a.add_subparsers(dest="action",required=True)
    start=cmd.add_parser("start")
    start.add_argument("--task",type=Path,required=True)
    start.add_argument("--pinned-repo",type=Path,required=True)
    cmd.add_parser("advance").add_argument("--receipt",type=Path,required=True)
    cmd.add_parser("show")
    x=a.parse_args(argv)
    os.umask(0o077)
    try:
        require(x.operator_shadow,"explicit_operator_shadow_required")
        gate=sp.gate_module()
        p, authority=policy(gate,x.allowlist)
        root=workspace(x.state_root)
        key=state_key(p)
        fd=no_symlink_lock(root,key)
        try:
            path=root/(key+".json")
            if x.action=="start":
                task(gate,x.task,p)
                preflight_smoke(x.pinned_repo,p)
            if path.exists() or path.is_symlink():
                s,_=get_json(gate,path)
                validate_state(s,key,authority,p)
            elif x.action=="start":
                s=initial(key,authority)
                save(path,s)
            else:
                raise Closed("cycle_not_started")
            if (s["phase"] not in ("report","done")
                    and not s["started_at"] <= int(time.time()) < s["started_at"] + MAX_CYCLE_SECONDS):
                terminal(s,"not_verified","cycle_deadline_elapsed_or_clock_invalid")
                save(path,s)
            elif x.action=="advance":
                receipt,raw=get_json(gate,x.receipt)
                if move(p,s,receipt,raw):
                    save(path,s)
            print(json.dumps(view(p,s),sort_keys=True))
        finally:
            os.close(fd)
        return 0
    except (ValueError,OSError,RecursionError,UnicodeError) as exc:
        known=isinstance(exc,Closed) or type(exc).__name__=="Rejected"
        print(json.dumps({"status":"rejected","approved":False,
                          "reason":str(exc) if known else "malformed_or_unreadable_input"}))
        return 78

if __name__=="__main__":
    sys.exit(main())
