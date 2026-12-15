"""Process-level fixtures for the receipt coordinator; no model, GitHub or Jira."""
from copy import deepcopy
import fcntl
import hashlib
import json
from pathlib import Path
import subprocess
import sys
import tempfile
import time
import unittest

CLI=Path(__file__).with_name("shadow_cycle.py")
WORKFLOWS=(".github/workflows/ci.yml",".github/workflows/ogid-cycle-fixtures.yml")
PHASES=("propose","write","check","review","ci","report")

class ShadowFixtures(unittest.TestCase):
    def setUp(self):
        temp=tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root=Path(temp.name)
        self.state=self.root/"state"
        self.state.mkdir(mode=0o700)
        self.repo=self.root/"repo"
        self.repo.mkdir(mode=0o700)
        self.git("init","-q","--template=")
        fixtures={"backend/package.json":"{}\n","backend/package-lock.json":"{}\n",
                  "frontend/js/marketWatchlistModel.js":"export {};\n",
                  "backend/.env.example":"SYNTHETIC=true\n","docs/sample.md":"Fixture.\n"}
        for path, text in fixtures.items():
            dest=self.repo/path
            dest.parent.mkdir(parents=True,exist_ok=True)
            dest.write_text(text)
        self.git("add","--all")
        self.git("commit","-qm","Synthetic approved base")
        self.base=self.git("rev-parse","HEAD").decode().strip()
        self.lock=hashlib.sha256((self.repo/"backend/package-lock.json").read_bytes()).hexdigest()
        self.task=self.file("task",{"key":"KAN-999","title":"Synthetic documentation",
                                    "acceptance":["One pinned text file"]})
        self.rules={"version":1,"mode":"shadow","repo":"Santiagovargas32/ogid",
                    "jira":"KAN-999","base":self.base,"path":"docs/sample.md",
                    "task_sha256":hashlib.sha256(self.task.read_bytes()).hexdigest(),
                    "old_sha256":"b"*64,"lock_sha256":self.lock,"source_blobs":3,"max_corrections":2,
                    "issuers":{k:"fixture-"+k for k in PHASES}}
        self.allow=self.file("allow",self.rules)
        self.snapshot=self.state/(self.rules["jira"]+"-"+self.rules["base"]+".json")
        self.request=None
        self.last_receipt=None

    def git(self,*args):
        return subprocess.check_output(["/usr/bin/git","-c","core.hooksPath=/dev/null",
                    "-c","user.name=Fixture","-c","user.email=fixture@example.invalid",
                    "-c","commit.gpgsign=false","-C",str(self.repo),*args],
                    env={"PATH":"/usr/bin:/bin","GIT_CONFIG_GLOBAL":"/dev/null","GIT_CONFIG_NOSYSTEM":"1"},
                    timeout=10)

    def file(self,name,body):
        p=self.root/(name+".json")
        p.write_text(json.dumps(body))
        p.chmod(0o600)
        return p

    def call(self,*args,operator=True):
        cmd=[sys.executable,"-B",str(CLI),"--allowlist",str(self.allow),
             "--state-root",str(self.state)]
        if operator:
            cmd.append("--operator-shadow")
        if args[0]=="start":
            args=(*args,"--pinned-repo",self.repo)
        p=subprocess.run(cmd+[str(a) for a in args],capture_output=True,text=True,timeout=10)
        value=json.loads(p.stdout)
        self.assertIn(p.returncode,(0,78),p.stderr)
        self.assertIs(value["approved"], False)
        if p.returncode==0:
            self.request=value["request"]
        return p.returncode,value

    def start(self):
        rc,value=self.call("start","--task",self.task)
        self.assertEqual((rc,value["status"]),(0,"waiting_propose"))

    def envelope(self, body):
        return {"version":1,**{k:self.request[k] for k in (
                "mode","jira","base","attempt","phase","request_id","issuer")},
                "body":body}

    def submit(self,body=None,changes=None):
        data=self.envelope(body if body is not None else self.body())
        data.update(changes or {})
        self.last_receipt=self.file("receipt",data)
        return self.call("advance","--receipt",self.last_receipt)

    def advance(self,body=None):
        rc,state=self.submit(body)
        self.assertEqual(rc,0,state)
        return state

    def assert_rejected(self, reason, body=None, changes=None):
        before=self.snapshot.read_bytes()
        rc,state=self.submit(body,changes)
        self.assertEqual((rc,state["reason"]),(78,reason))
        self.assertEqual(self.snapshot.read_bytes(),before)

    def identity(self):
        return {k:self.request[k] for k in ("jira","base","candidate")}

    def body(self):
        r=self.request;phase=r["phase"];p=self.rules
        if phase=="propose":
            return {"path":p["path"],"before_sha256":p["old_sha256"],"proposal_sha256":str(1+r["attempt"])*64,
                    "isolation":"read_only_data_only","trace_sha256":"d"*64,"tool_calls":0}
        if phase=="write":
            return {"prepared":{"schema_version":1,"jira":p["jira"],"base":p["base"],
                     "candidate":str(1+r["attempt"])*40,"path":p["path"],"before_sha256":p["old_sha256"],
                     "after_sha256":hashlib.sha256(f"fixture-after-{r['attempt']}".encode()).hexdigest(),
                     "task_sha256":p["task_sha256"],"proposal_sha256":r["proposal_sha256"],
                     "status":"local_candidate_prepared"},"diff_sha256":str(4+r["attempt"])*64}
        if phase=="check":
            return {"check":{**self.identity(),"task_sha256":p["task_sha256"],
                     "source_blobs":p["source_blobs"],"lock_sha256":p["lock_sha256"],
                     "check_returncode":0,"status":"fixed_smoke_passed",
                     "coverage":"fixed smoke only; not Codex isolation, GitHub CI, independent review or operational acceptance"},
                    "isolation_receipt_sha256":"f"*64}
        if phase=="review":
            return {"review":{**self.identity(),"path":p["path"],"verdict":"approved","reason":"Synthetic fixture"},
                    "diff_sha256":r["diff_sha256"],"isolation":"read_only_data_only",
                    "trace_sha256":"7"*64,"tool_calls":0,"findings":[]}
        if phase=="ci":
            return {"pr":{"repo":p["repo"],"number":1,"draft":True,"state":"open","base":p["base"],
                           "head":r["candidate"]},
                    "runs":[{"run_id":i+1,"workflow":w,"head_sha":r["candidate"],"event":"push",
                             "status":"completed","conclusion":"success"} for i,w in enumerate(WORKFLOWS)]}
        if phase=="report":
            return {"delivery":"dry_run","report_sha256":r["report_sha256"],
                    "idempotency_key":r["idempotency_key"]}
        self.fail(phase)

    def through(self,phase):
        while self.request["phase"] != phase:
            self.advance()

    def request_changes(self):
        body=self.body()
        body["review"]["verdict"]="changes_requested"
        body["findings"]=[{"path":self.rules["path"],"line":1,"reason":"Clarify wording."}]
        return self.advance(body)

    def test_preflight_refuses_raw_git_count_and_wrong_lock_before_proposal(self):
        raw=len(self.git("ls-tree","-r","HEAD","--","backend",
                         "frontend/js/marketWatchlistModel.js").splitlines())
        self.assertGreater(raw,self.rules["source_blobs"])
        baseline=self.rules.copy()
        for change, reason in (
            ({"source_blobs":raw},"allowlist_smoke_source_count_mismatch"),
            ({"lock_sha256":"a"*64},"allowlist_smoke_lock_digest_mismatch"),
            ({"base":"0"*40},"pinned_smoke_source_unavailable"),
        ):
            self.allow=self.file("allow",{**baseline,**change})
            rc,result=self.call("start","--task",self.task)
            self.assertEqual((rc,result["reason"]),(78,reason))
            self.assertFalse(list(self.state.glob("*.json")))
        self.allow=self.file("allow",baseline)
        self.start()

    def test_explicit_opt_in_and_allowlisted_task_required(self):
        rc,result=self.call("start","--task",self.task,operator=False)
        self.assertEqual((rc,result["reason"]),(78,"explicit_operator_shadow_required"))
        self.assertFalse(list(self.state.iterdir()))
        other=self.file("other",{"key":"KAN-999","title":"Edited after approval","acceptance":["old"]})
        rc,result=self.call("start","--task",other)
        self.assertEqual((rc,result["reason"]),(78,"task_not_explicitly_allowlisted"))
        self.assertFalse(self.snapshot.exists())

    def test_rejects_non_documentation_and_same_reviewer(self):
        self.allow=self.file("allow", {**self.rules,"path":"backend/service.js"})
        rc,result=self.call("start","--task",self.task)
        self.assertEqual((rc,result["reason"]),(78,"path_outside_documentation_scope"))
        roles={**self.rules["issuers"],"review":self.rules["issuers"]["propose"]}
        self.allow=self.file("allow", {**self.rules,"issuers":roles})
        rc,result=self.call("start","--task",self.task)
        self.assertEqual((rc,result["reason"]),(78,"issuers_must_be_distinct"))

    def test_ticket_base_lease_and_stable_start_or_receipt_replay(self):
        lock=self.snapshot.with_suffix(".lock")
        lock.touch(mode=0o600)
        with lock.open("r+") as f:
            fcntl.flock(f,fcntl.LOCK_EX | fcntl.LOCK_NB)
            rc,result=self.call("start","--task",self.task)
            self.assertEqual((rc,result["reason"]),(78,"lease_busy"))
        self.start()
        initial=deepcopy(self.request)
        self.start()
        self.assertEqual(self.request,initial)
        result=self.advance()
        receipt=self.last_receipt
        before=self.snapshot.read_bytes()
        rc,again=self.call("advance","--receipt",receipt)
        self.assertEqual((rc,again),(0,result))
        self.assertEqual(self.snapshot.read_bytes(),before)

    def test_changed_authority_and_payload_commands_fail_closed(self):
        self.start()
        self.assert_rejected("invalid_proposal_receipt", {**self.body(),"command":"not executed"})
        self.allow=self.file("allow",{**self.rules,"max_corrections":1})
        rc,result=self.call("show")
        self.assertEqual((rc,result["reason"]),(78,"invalid_or_changed_state_policy"))

    def test_proposer_must_be_isolated_and_not_use_tools(self):
        self.start()
        for change in ({"tool_calls":1},{"tool_calls":False},{"isolation":"workspace_write"},{"path":"docs/other.md"}):
            self.assert_rejected("proposal_not_isolated_or_pinned",{**self.body(),**change})

    def test_input_symlink_and_wrong_issuer_refused(self):
        self.start()
        body=self.envelope(self.body())
        valid=self.file("actual",body)
        link=self.root/"link.json"
        link.symlink_to(valid)
        rc,result=self.call("advance","--receipt",link)
        self.assertEqual((rc,result["status"]),(78,"rejected"))
        self.assert_rejected("wrong_receipt_scope_or_issuer",changes={"issuer":"fixture-review"})

    def test_exact_pins_gate_prepare_check_and_review(self):
        self.start()
        self.through("write")
        b=self.body();b["prepared"]["proposal_sha256"]="0"*64
        self.assert_rejected("writer_candidate_not_fresh_or_pinned",b)
        self.through("check")
        b=self.body();b["check"]["check_returncode"]=1
        self.assert_rejected("inconsistent_local_check_receipt",b)
        b=self.body();b["check"]["lock_sha256"]="0"*64
        self.assert_rejected("local_check_source_pin_mismatch",b)
        self.through("review")
        b=self.body();b["review"]["candidate"]="0"*40
        self.assert_rejected("review_not_independent_or_pin_mismatch",b)
        self.assert_rejected("wrong_receipt_scope_or_issuer",changes={"issuer":"fixture-propose"})

    def test_two_corrections_cap_and_never_reuse_candidate(self):
        self.start()
        for i in range(3):
            self.through("review")
            self.assertEqual(self.request["attempt"],i)
            old_candidate=self.request["candidate"]
            result=self.request_changes()
            if i<2:
                self.assertEqual(result["status"],"waiting_propose")
                self.assertIsNotNone(self.request["feedback_sha256"])
                self.through("write")
                stale=self.body();stale["prepared"]["candidate"]=old_candidate
                self.assert_rejected("writer_candidate_not_fresh_or_pinned",stale)
            else:
                self.assertEqual(result["status"],"blocked")
                self.assertEqual(self.request["report"]["reason"],"correction_budget_exhausted")

    def test_correction_rejects_reuse_of_proposal_bytes_with_fresh_request(self):
        self.start()
        initial_proposal=self.body()
        self.through("review")
        self.request_changes()
        self.assertEqual(self.request["attempt"],1)
        self.assert_rejected("proposal_content_already_attempted",initial_proposal)
        self.assertEqual(self.advance()["status"],"waiting_write")

    def test_correction_rejects_unchanged_content_or_diff_under_new_commit(self):
        self.start()
        self.through("write")
        first_writer=self.body()
        self.through("review")
        self.request_changes()
        self.through("write")
        self.assertNotEqual(self.body()["prepared"]["candidate"],first_writer["prepared"]["candidate"])
        same_text=self.body()
        same_text["prepared"]["after_sha256"]=first_writer["prepared"]["after_sha256"]
        self.assert_rejected("writer_content_or_diff_already_attempted",same_text)
        same_diff=self.body()
        same_diff["diff_sha256"]=first_writer["diff_sha256"]
        self.assert_rejected("writer_content_or_diff_already_attempted",same_diff)
        self.assertEqual(self.advance()["status"],"waiting_check")

    def test_unknown_legacy_state_fails_closed_instead_of_resetting_history(self):
        self.start()
        previous=json.loads(self.snapshot.read_text())
        previous["version"]=1
        for key in ("used_proposals","used_after_contents","used_diffs"):
            previous.pop(key)
        self.snapshot.write_text(json.dumps(previous))
        before=self.snapshot.read_bytes()
        rc,value=self.call("start","--task",self.task)
        self.assertEqual((rc,value["reason"]),(78,"unknown_state"))
        self.assertEqual(self.snapshot.read_bytes(),before)

    def test_local_smoke_failure_does_not_invoke_reviewer(self):
        self.start();self.through("check")
        b=self.body();b["check"].update(check_returncode=2,status="fixed_smoke_not_verified")
        state=self.advance(b)
        self.assertEqual((state["status"],self.request["phase"]),("blocked","report"))

    def test_pending_ci_stale_refs_and_failed_ci_never_pass(self):
        self.start();self.through("ci")
        pending=self.body();pending["runs"][0].update(status="in_progress",conclusion=None)
        before=self.snapshot.read_bytes()
        self.assertEqual(self.advance(pending)["status"],"waiting_ci")
        self.assertEqual(self.snapshot.read_bytes(),before)
        invalid=self.body();invalid["runs"][1]["head_sha"]="0"*40
        self.assert_rejected("invalid_or_stale_ci_run",invalid)
        invalid=self.body();invalid["runs"].pop()
        self.assert_rejected("incomplete_ci_runs",invalid)
        failed=self.body();failed["runs"][0]["conclusion"]="failure"
        state=self.advance(failed)
        self.assertEqual((state["status"],self.request["report"]["reason"]),
                         ("blocked","exact_candidate_ci_failed"))

    def test_synthetic_success_reports_only_ready_for_operator(self):
        self.start();self.through("ci");self.advance()
        self.assertEqual(self.request["report"]["status"],"ready_for_operator_review")
        self.assertIs(self.request["report"]["approved"],False)
        self.assert_rejected("report_ack_not_shadow_or_wrong_digest",{**self.body(),"delivery":"jira"})
        done=self.advance()
        self.assertIsNone(done["request"])
        self.assertTrue(done["shadow_report_acknowledged"])
        self.assertEqual(done["status"],"ready_for_operator_review")

    def test_actual_supervised_writer_bridge_uses_disposable_candidate(self):
        source=self.repo
        runs=self.root/"runs";runs.mkdir(mode=0o700)
        selected=source/self.rules["path"]
        original=selected.read_bytes()
        self.rules.update(old_sha256=hashlib.sha256(original).hexdigest())
        self.allow=self.file("allow",self.rules)
        self.start()
        proposed=self.file("proposal",{"schema_version":1,"path":self.rules["path"],
                            "before_sha256":self.rules["old_sha256"],"new_text":"Reviewed fixture.\n"})
        proposal={**self.body(),"proposal_sha256":hashlib.sha256(proposed.read_bytes()).hexdigest()}
        self.advance(proposal)
        prep=subprocess.run([sys.executable,"-B",str(CLI.with_name("runner.py")),"supervised-proposal",
            "--operator","prepare","--repo",str(source),"--base",self.rules["base"],
            "--task",str(self.task),"--runs",str(runs),"--proposal",str(proposed),
            "--allow-path",self.rules["path"],"--old-sha256",self.rules["old_sha256"]],
            capture_output=True,text=True,timeout=25,check=True)
        o=json.loads(prep.stdout);receipt=o["receipt"];checkout=Path(o["checkout"])
        diff=subprocess.check_output(["/usr/bin/git","-C",str(checkout),"diff",
            self.rules["base"],receipt["candidate"],"--",self.rules["path"]],timeout=10)
        state=self.advance({"prepared":receipt,"diff_sha256":hashlib.sha256(diff).hexdigest()})
        self.assertEqual((state["status"],self.request["candidate"]),("waiting_check",receipt["candidate"]))
        self.assertEqual(selected.read_bytes(),original)
        self.assertEqual((checkout/self.rules["path"]).read_text(),"Reviewed fixture.\n")

    def test_expiry_never_dispatches_a_late_write(self):
        self.start();self.through("write")
        s=json.loads(self.snapshot.read_text())
        s["started_at"]=int(time.time())-3601
        self.snapshot.write_text(json.dumps(s))
        state=self.advance()
        self.assertEqual((state["status"],self.request["report"]["reason"]),
                         ("not_verified","cycle_deadline_elapsed_or_clock_invalid"))

if __name__=="__main__":
    unittest.main()
