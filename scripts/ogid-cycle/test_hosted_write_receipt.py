"""Git and CLI fixture integration only; no model, GitHub, Jira or secrets."""
from datetime import datetime, timedelta, timezone
import hashlib
import json
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest

HERE=Path(__file__).parent
PATH="scripts/ogid-cycle/README.md"
REPO="Santiagovargas32/ogid"
ROLES=("propose","write","check","review","ci","report")

class BridgeFixtures(unittest.TestCase):
    def setUp(self):
        temp=tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root=Path(temp.name)
        self.source=self.root/"source"
        self.hosted=self.root/"hosted"
        self.runs=self.root/"runs"
        self.state=self.root/"state"
        for p in (self.source,self.hosted,self.runs,self.state):
            p.mkdir(mode=0o700)
        self.git(self.source,"init","-q","--template=")
        (self.source/PATH).parent.mkdir(parents=True)
        self.old_text=b"Initial fixture.\n"
        (self.source/PATH).write_bytes(self.old_text)
        for path in ("backend/package.json","backend/package-lock.json",
                     "frontend/js/marketWatchlistModel.js"):
            target=self.source/path
            target.parent.mkdir(parents=True,exist_ok=True)
            target.write_bytes(b"fixture\n")
        self.git(self.source,"add","--all")
        self.git(self.source,"commit","-qm","Synthetic approved base")
        self.base=self.git(self.source,"rev-parse","HEAD").decode().strip()
        self.old=self.sha(self.old_text)
        self.task=self.save("task",{"key":"KAN-999","title":"Synthetic README edit",
                       "acceptance":["One Markdown document only"]})
        self.rules={"version":1,"mode":"shadow","repo":REPO,"jira":"KAN-999","base":self.base,
                    "path":PATH,"task_sha256":self.sha(self.task.read_bytes()),
                    "old_sha256":self.old,"lock_sha256":self.sha(b"fixture\n"),"source_blobs":3,"max_corrections":2,
                    "issuers":{k:"fixture-"+k for k in ROLES}}
        self.allow=self.save("policy",self.rules)
        self.proposal=self.save("proposal",{"schema_version":1,"path":PATH,"before_sha256":self.old,
                             "new_text":"Reviewed fixture.\n"})
        start=self.shadow("start","--task",self.task,"--pinned-repo",self.source)
        self.assertEqual(start["status"],"waiting_propose")
        req=start["request"]
        envelope=self.envelope(req,{"path":PATH,"before_sha256":self.old,
                                     "proposal_sha256":self.sha(self.proposal.read_bytes()),
                                     "isolation":"read_only_data_only","trace_sha256":"c"*64,"tool_calls":0})
        self.request=self.shadow("advance","--receipt",self.save("proposed",envelope))
        self.assertEqual(self.request["status"],"waiting_write")
        self.view=self.save("write_request",self.request)
        _,result=self.cli("runner.py","supervised-proposal","--operator","prepare",
                          "--repo",self.source,"--runs",self.runs,"--base",self.base,
                          "--task",self.task,"--proposal",self.proposal,"--allow-path",PATH,
                          "--old-sha256",self.old)
        self.writer=result["receipt"]
        self.local=Path(result["checkout"])
        self.prepared=self.save("prepared",self.writer)
        self.git(self.hosted,"init","-q","--template=")
        self.git(self.hosted,"fetch","--quiet",str(self.local),"HEAD:refs/pins/local")
        self.tree=self.git(self.hosted,"show","-s","--format=%T",self.writer["candidate"]).decode().strip()
        self.hosted_sha=self.git(self.hosted,"commit-tree",self.tree,"-p",self.base,
                                 "-m","Synthetic connector reconstruction").decode().strip()
        self.git(self.hosted,"checkout","-q","--detach",self.hosted_sha)
        _,plan=self.bridge("plan")
        self.assertEqual(plan["status"],"operator_publication_plan_only")
        self.obs={"source":"github_authenticated_connector",
                  "observed_at":datetime.now(timezone.utc).isoformat().replace("+00:00","Z"),
                  "repo":REPO,"number":123,"draft":True,"state":"open","base_repo":REPO,"head_repo":REPO,
                  "base_ref":"feat/agentic-intelligence","head_ref":plan["reserved_head_ref"],
                  "base_sha":self.base,"head_sha":self.hosted_sha,"parent_sha":self.base,
                  "tree_sha":self.tree,"changed_files":1}
        self.observation=self.save("observation",self.obs)

    @staticmethod
    def sha(data):
        return hashlib.sha256(data).hexdigest()

    def save(self,name,body):
        p=self.root/(name+".json")
        p.write_text(json.dumps(body))
        p.chmod(0o600)
        return p

    def git(self,repo,*argv):
        env={"PATH":"/usr/bin:/bin","GIT_CONFIG_GLOBAL":"/dev/null","GIT_CONFIG_NOSYSTEM":"1"}
        return subprocess.check_output(["/usr/bin/git","-c","core.hooksPath=/dev/null",
                  "-c","user.name=Fixture","-c","user.email=fixture@example.invalid",
                  "-c","commit.gpgsign=false","-C",str(repo),*argv],
                  env=env,stderr=subprocess.DEVNULL,timeout=15)

    def cli(self,program,*args):
        p=subprocess.run([sys.executable,"-B",str(HERE/program),*[str(x) for x in args]],
                         capture_output=True,text=True,timeout=25)
        self.assertIn(p.returncode,(0,78),p.stderr)
        return p.returncode,json.loads(p.stdout)

    def shadow(self,*args,ok=True):
        rc,res=self.cli("shadow_cycle.py","--operator-shadow","--allowlist",self.allow,
                        "--state-root",self.state,*args)
        self.assertEqual(rc,0 if ok else 78,res)
        return res

    def bridge(self,action="verify",operator=True,repo=None):
        optional=["--operator-hosted-pin"] if operator else []
        extra=["--observation",self.observation,"--hosted-repo",repo or self.hosted] if action=="verify" else []
        rc,res=self.cli("hosted_write_receipt.py",*optional,"--allowlist",self.allow,
                        "--request",self.view,"--local-repo",self.local,
                        "--local-prepared",self.prepared,action,*extra)
        self.assertIs(res["approved"],False)
        return rc,res

    def envelope(self,req,body):
        return {"version":1,**{k:req[k] for k in ("mode","jira","base","attempt","phase","request_id","issuer")},
                "body":body}

    def reject(self,reason):
        before=self.shadow("show")
        rc,result=self.bridge()
        self.assertEqual((rc,result["reason"]),(78,reason))
        self.assertEqual(self.shadow("show"),before)

    def test_exact_hosted_reconstruction_opens_check_on_new_sha_only(self):
        rc,result=self.bridge()
        self.assertEqual((rc,result["status"]),(0,"hosted_write_receipt_only"))
        self.assertNotEqual(self.hosted_sha,self.writer["candidate"])
        self.assertFalse(result["audit"]["candidate_check_review_ci_transferred"])
        receipt=result["receipt"]
        self.assertEqual(receipt["body"]["prepared"]["candidate"],self.hosted_sha)
        status=self.shadow("advance","--receipt",self.save("repinned",receipt))
        req=status["request"]
        self.assertEqual((status["status"],req["candidate"]),("waiting_check",self.hosted_sha))
        check={"jira":"KAN-999","base":self.base,"candidate":self.writer["candidate"],
               "task_sha256":self.rules["task_sha256"],"status":"fixed_smoke_passed",
               "coverage":"fixed smoke only; not Codex isolation, GitHub CI, independent review or operational acceptance",
               "source_blobs":3,"lock_sha256":self.rules["lock_sha256"],"check_returncode":0}
        def submit(check):
            return self.save("check",self.envelope(req,{"check":check,"isolation_receipt_sha256":"d"*64}))
        reject=self.shadow("advance","--receipt",submit(check),ok=False)
        self.assertEqual(reject["reason"],"missing_or_stale_local_check")
        # Synthetic hosted check only, to prove protocol progression. No real smoke is claimed.
        accepted=self.shadow("advance","--receipt",submit({**check,"candidate":self.hosted_sha}))
        self.assertEqual((accepted["status"],accepted["request"]["candidate"]),("waiting_review",self.hosted_sha))
        review={"review":{"jira":"KAN-999","base":self.base,"candidate":self.writer["candidate"],
                          "path":PATH,"verdict":"approved","reason":"Synthetic fixture"},
                "diff_sha256":receipt["body"]["diff_sha256"],"isolation":"read_only_data_only",
                "trace_sha256":"e"*64,"tool_calls":0,"findings":[]}
        req=accepted["request"]
        bad=self.shadow("advance","--receipt",self.save("review",self.envelope(req,review)),ok=False)
        self.assertEqual(bad["reason"],"review_not_independent_or_pin_mismatch")
        review["review"]["candidate"]=self.hosted_sha
        ready=self.shadow("advance","--receipt",self.save("review",self.envelope(req,review)))
        self.assertEqual(ready["status"],"waiting_ci")
        stale_head={"pr":{"repo":REPO,"number":123,"draft":True,"state":"open","base":self.base,
                          "head":self.writer["candidate"]},"runs":[]}
        bad=self.shadow("advance","--receipt",
                        self.save("ci",self.envelope(ready["request"],stale_head)),ok=False)
        self.assertEqual(bad["reason"],"wrong_draft_pr_pin")
        self.assertEqual((self.source/PATH).read_bytes(),self.old_text)
        self.assertFalse(self.git(self.hosted,"status","--porcelain"))
        self.assertFalse(self.git(self.local,"status","--porcelain"))

    def test_operator_required_and_phase_not_rewritable(self):
        rc,result=self.bridge("plan",operator=False)
        self.assertEqual((rc,result["reason"]),(78,"explicit_operator_hosted_pin_required"))
        self.view=self.save("write_request",{**self.request,
                        "request":{**self.request["request"],"phase":"review"}})
        self.reject("stale_or_wrong_shadow_write_request")

    def test_connector_scope_and_stale_observation_refused(self):
        wrong=({"head_ref":"jarvis/other"}, {"base_ref":"main"}, {"draft":False},
               {"head_repo":"other/ogid"}, {"base_sha":"a"*40}, {"number":True},
               {"changed_files":True}, {"parent_sha":"b"*40})
        for change in wrong:
            with self.subTest(change=change):
                self.observation=self.save("observation",{**self.obs,**change})
                self.reject("connector_draft_scope_or_ref_mismatch")
        stamp=(datetime.now(timezone.utc)-timedelta(seconds=601)).isoformat().replace("+00:00","Z")
        self.observation=self.save("observation",{**self.obs,"observed_at":stamp})
        self.reject("stale_connector_observation")

    def test_pin_to_different_committed_tree_refused_even_when_one_file(self):
        self.git(self.hosted,"checkout","-q","--detach",self.base)
        (self.hosted/PATH).write_bytes(b"Different proposed text.\n")
        self.git(self.hosted,"add","--",PATH)
        self.git(self.hosted,"commit","-qm","Alternate tree")
        sha=self.git(self.hosted,"rev-parse","HEAD").decode().strip()
        tree=self.git(self.hosted,"show","-s","--format=%T",sha).decode().strip()
        self.observation=self.save("observation",{**self.obs,"head_sha":sha,"tree_sha":tree})
        self.reject("hosted_parent_tree_readme_diff_or_hash_mismatch")

    def test_wrong_git_parent_refused_when_claimed_direct_parent(self):
        sha=self.git(self.hosted,"commit-tree",self.tree,"-p",self.writer["candidate"],
                     "-m","Wrong parent").decode().strip()
        self.git(self.hosted,"checkout","-q","--detach",sha)
        self.observation=self.save("observation",{**self.obs,"head_sha":sha})
        self.reject("candidate_must_have_exact_direct_parent")

    def test_dirty_source_or_hosted_checkout_refused(self):
        (self.hosted/"stray").write_text("Fixture change")
        self.reject("git_checkout_is_not_clean_at_candidate")
        (self.hosted/"stray").unlink()
        (self.local/"stray").write_text("Fixture change")
        self.reject("git_checkout_is_not_clean_at_candidate")

    def test_full_git_diff_must_contain_no_other_file_even_if_connector_claims_one(self):
        self.git(self.hosted,"checkout","-q","--detach",self.base)
        (self.hosted/PATH).write_text("Reviewed fixture.\n")
        (self.hosted/"extra.txt").write_text("Extra fixture file.\n")
        self.git(self.hosted,"add","--all")
        self.git(self.hosted,"commit","-qm","Extra tracked change")
        sha=self.git(self.hosted,"rev-parse","HEAD").decode().strip()
        tree=self.git(self.hosted,"show","-s","--format=%T",sha).decode().strip()
        self.observation=self.save("observation",{**self.obs,"head_sha":sha,"tree_sha":tree})
        self.reject("not_exact_single_readme_diff")

    def test_writer_and_request_expiry_are_fail_closed(self):
        self.prepared=self.save("prepared",{**self.writer,"proposal_sha256":"0"*64})
        self.reject("local_writer_does_not_match_exact_request")
        self.prepared=self.save("prepared",self.writer)
        self.view=self.save("write_request",{**self.request,
                        "request":{**self.request["request"],"cycle_deadline":1}})
        self.reject("stale_or_wrong_shadow_write_request")

    def test_connector_tree_field_and_path_request_must_match(self):
        self.observation=self.save("observation",{**self.obs,"tree_sha":"a"*40})
        self.reject("hosted_parent_tree_readme_diff_or_hash_mismatch")
        self.view=self.save("write_request",{**self.request,
                        "request":{**self.request["request"],"path":"docs/other.md"}})
        self.reject("stale_or_wrong_shadow_write_request")

if __name__=="__main__":
    unittest.main()
