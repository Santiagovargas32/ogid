"""Read-only operator bridge: verify hosted Git identity before shadow checks."""
import argparse
from datetime import datetime, timezone
import json
import os
from pathlib import Path
import re
import sys
import time

import shadow_cycle as sc
import supervised_proposal as sp

PATH = "scripts/ogid-cycle/README.md"
TARGET = "feat/agentic-intelligence"
REQUEST = {"mode", "jira", "base", "candidate", "path", "task_sha256", "attempt", "phase",
           "request_id", "issuer", "cycle_deadline", "proposal_sha256", "operation"}
OBS = {"source", "observed_at", "repo", "number", "draft", "state", "base_repo", "head_repo",
       "base_ref", "head_ref", "base_sha", "head_sha", "parent_sha", "tree_sha", "changed_files"}
LIMIT = 16 * 1024
MAX_AGE = 600

def require(test, reason):
    if not test:
        raise sc.Closed(reason)

def git(gate, repo, *argv):
    return gate.git(repo, "--no-replace-objects", *argv)

def scoped_repo(repo):
    raw=Path(os.path.abspath(repo))
    canonical=sc.workspace(raw)
    require(canonical==raw,"repository_must_be_private_and_canonical")
    return canonical

def actual_request(gate, file, p):
    value, raw = sc.get_json(gate, file, LIMIT)
    sc.object_keys(value,{"status","approved","request"},"invalid_shadow_write_view")
    r=value["request"]
    sc.object_keys(r,REQUEST,"invalid_shadow_write_request")
    now=int(time.time())
    require(value["status"]=="waiting_write" and value["approved"] is False
            and r["mode"]=="shadow" and r["phase"]=="write"
            and r["operation"]=="supervised_proposal_prepare" and r["candidate"] is None
            and r["issuer"]==p["issuers"]["write"]
            and sc.shared(r,p,("jira","base","path","task_sha256"))
            and r["path"]==PATH and sc.exact_int(r["attempt"],0,p["max_corrections"])
            and sc.exact_int(r["cycle_deadline"],now+1,now+sc.MAX_CYCLE_SECONDS)
            and sc.hashed(r["request_id"],sc.TOKEN) and sc.hashed(r["proposal_sha256"]),
            "stale_or_wrong_shadow_write_request")
    return r,sc.sha(raw)

def reserve(r):
    return f"jarvis/{r['jira'].lower()}/hosted-{r['base'][:8]}-{r['request_id']}"

def blob(gate,repo,rev):
    ls=git(gate,repo,"ls-tree","-z",rev,"--",PATH)
    m=re.fullmatch(rb"100644 blob ([0-9a-f]{40})\t"+re.escape(PATH.encode())+rb"\0",ls)
    require(m is not None,"readme_blob_must_be_tracked_regular_non_executable")
    oid=m.group(1).decode("ascii")
    size=int(git(gate,repo,"cat-file","-s",oid))
    require(0<size<=gate.MAX_TEXT,"readme_exceeds_bound")
    data=git(gate,repo,"cat-file","blob",oid)
    require(len(data)==size,"git_blob_size_mismatch")
    gate.require_text(data)
    return oid,sc.sha(data)

def snapshot(gate,repo,sha,base):
    require(sc.hashed(sha,sp.SHA) and sc.hashed(base,sp.SHA) and sha!=base,
            "invalid_candidate_or_base")
    require(git(gate,repo,"cat-file","-t",sha).strip()==b"commit"
            and git(gate,repo,"cat-file","-t",base).strip()==b"commit"
            and Path(os.fsdecode(git(gate,repo,"rev-parse","--show-toplevel").rstrip(b"\n")))==repo
            and git(gate,repo,"rev-parse","--abbrev-ref","HEAD").strip()==b"HEAD"
            and git(gate,repo,"rev-parse","HEAD").decode("ascii").strip()==sha
            and not git(gate,repo,"status","--porcelain","--untracked-files=all","--ignored=traditional","-z"),
            "git_checkout_is_not_clean_at_candidate")
    parents=git(gate,repo,"show","-s","--format=%P",sha).decode("ascii").strip()
    require(parents==base,"candidate_must_have_exact_direct_parent")
    history=git(gate,repo,"diff","--name-status","--no-renames","-z",base,sha,"--")
    require(history==b"M\0"+PATH.encode()+b"\0","not_exact_single_readme_diff")
    tree=git(gate,repo,"show","-s","--format=%T",sha).decode("ascii").strip()
    require(sc.hashed(tree,sp.SHA),"invalid_git_tree")
    before_oid,before=blob(gate,repo,base)
    after_oid,after=blob(gate,repo,sha)
    require(before!=after and before_oid!=after_oid,"no_readme_content_change")
    data=git(gate,repo,"-c","diff.algorithm=myers","diff","--no-renames","--no-ext-diff",
             "--no-textconv","--no-color","--full-index","--src-prefix=a/","--dst-prefix=b/",
             "--no-indent-heuristic","--unified=3",base,sha,"--",PATH)
    require(bool(data),"empty_readme_diff")
    return {"candidate":sha,"base":base,"tree_sha":tree,"path":PATH,
            "old_blob":before_oid,"new_blob":after_oid,"before_sha256":before,
            "after_sha256":after,"diff_sha256":sc.sha(data)}

def local_inputs(gate,args,p,r):
    local_receipt,raw=sc.get_json(gate,args.local_prepared,LIMIT)
    sc.object_keys(local_receipt,sp.PREPARED,"invalid_local_writer_receipt")
    require(type(local_receipt["schema_version"]) is int and local_receipt["schema_version"]==1
            and local_receipt["status"]=="local_candidate_prepared"
            and sc.shared(local_receipt,r,("jira","base","path","task_sha256","proposal_sha256"))
            and local_receipt["before_sha256"]==p["old_sha256"]
            and sc.hashed(local_receipt["after_sha256"]) and sc.hashed(local_receipt["candidate"],sp.SHA),
            "local_writer_does_not_match_exact_request")
    repo=scoped_repo(args.local_repo)
    observed=snapshot(gate,repo,local_receipt["candidate"],r["base"])
    require(sc.shared(observed,local_receipt,("path","before_sha256","after_sha256")),
            "local_readme_hashes_do_not_match_writer")
    return repo,local_receipt,observed,sc.sha(raw)

def connector_observation(gate,source,r):
    o,raw=sc.get_json(gate,source,LIMIT)
    sc.object_keys(o,OBS,"invalid_connector_observation")
    require(o["source"]=="github_authenticated_connector" and o["repo"]==sc.REPO
            and o["base_repo"]==sc.REPO and o["head_repo"]==sc.REPO
            and o["base_ref"]==TARGET and o["head_ref"]==reserve(r)
            and o["state"]=="open" and o["draft"] is True and sc.exact_int(o["number"],1,10**9)
            and sc.exact_int(o["changed_files"],1,1) and o["base_sha"]==r["base"]
            and o["parent_sha"]==r["base"] and sc.hashed(o["head_sha"],sp.SHA)
            and sc.hashed(o["tree_sha"],sp.SHA),
            "connector_draft_scope_or_ref_mismatch")
    require(type(o["observed_at"]) is str and bool(re.fullmatch(
         r"\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,6})?Z",o["observed_at"])),
         "invalid_connector_timestamp")
    stamp=datetime.fromisoformat(o["observed_at"].replace("Z","+00:00"))
    require(0<=(datetime.now(timezone.utc)-stamp).total_seconds()<=MAX_AGE,
            "stale_connector_observation")
    return o,sc.sha(raw)

def main(argv=None):
    cli=argparse.ArgumentParser(description=__doc__)
    cli.add_argument("--operator-hosted-pin",action="store_true")
    for name in ("allowlist","request","local-repo","local-prepared"):
        cli.add_argument("--"+name,type=Path,required=True)
    modes=cli.add_subparsers(dest="action",required=True)
    modes.add_parser("plan")
    verify=modes.add_parser("verify")
    verify.add_argument("--observation",type=Path,required=True)
    verify.add_argument("--hosted-repo",type=Path,required=True)
    args=cli.parse_args(argv)
    os.umask(0o077)
    try:
        require(args.operator_hosted_pin,"explicit_operator_hosted_pin_required")
        gate=sp.gate_module()
        p,policy_hash=sc.policy(gate,args.allowlist)
        r,request_hash=actual_request(gate,args.request,p)
        repo,prepared,local,receipt_hash=local_inputs(gate,args,p,r)
        common={"jira":r["jira"],"base":r["base"],"base_ref":TARGET,"reserved_head_ref":reserve(r),
                "request_id":r["request_id"],"attempt":r["attempt"],"scope":"one_readme_file_only",
                "policy_sha256":policy_hash,"shadow_write_view_sha256":request_hash,
                "local_prepared_sha256":receipt_hash,"local":local,"approved":False}
        if args.action=="plan":
            output={**common,"status":"operator_publication_plan_only"}
        else:
            o,observer_hash=connector_observation(gate,args.observation,r)
            clone=scoped_repo(args.hosted_repo)
            require(clone!=repo and repo not in clone.parents and clone not in repo.parents,
                    "hosted_checkout_must_be_separate")
            hosted=snapshot(gate,clone,o["head_sha"],r["base"])
            require(hosted["candidate"]!=local["candidate"],"this_bridge_requires_a_reconstructed_commit")
            require(hosted["tree_sha"]==o["tree_sha"] and sc.shared(hosted,local,
                    ("base","tree_sha","path","old_blob","new_blob","before_sha256","after_sha256","diff_sha256")),
                    "hosted_parent_tree_readme_diff_or_hash_mismatch")
            receipt={k:r[k] for k in ("mode","jira","base","attempt","phase","request_id","issuer")}
            receipt.update(version=1,body={"prepared":{**prepared,"candidate":hosted["candidate"]},
                           "diff_sha256":hosted["diff_sha256"]})
            output={**common,"status":"hosted_write_receipt_only","receipt":receipt,
                  "audit":{"hosted":hosted,"connector_observation_sha256":observer_hash,
                           "pr":o["number"],"observed_at":o["observed_at"],
                           "operator_attests_connector_provenance":True,
                           "candidate_check_review_ci_transferred":False,
                           "next_permitted_phase":"check"}}
        print(json.dumps(output,indent=2,sort_keys=True))
        return 0
    except (ValueError,OSError,RecursionError,UnicodeError) as err:
        known=isinstance(err,sc.Closed) or type(err).__name__=="Rejected"
        print(json.dumps({"status":"rejected","reason":str(err) if known else "malformed_or_unreadable_input",
                          "approved":False}))
        return 78

if __name__=="__main__":
    sys.exit(main())
