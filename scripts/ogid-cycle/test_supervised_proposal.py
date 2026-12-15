"""Synthetic real-CLI checks; no Codex, external CI or test commands."""
import hashlib
import json
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest

RUNNER = Path(__file__).with_name("runner.py")

class ReceiptTests(unittest.TestCase):
    def setUp(self):
        tree = tempfile.TemporaryDirectory()
        self.addCleanup(tree.cleanup)
        self.root = Path(tree.name)
        self.repo = self.root / "source"
        self.runs = self.root / "runs"
        self.repo.mkdir()
        self.runs.mkdir(mode=0o700)
        self.git(self.repo, "init", "-q", "--template=")
        (self.repo / "note.txt").write_text("old\n")
        (self.repo / "backend").mkdir()
        (self.repo / "backend/package.json").write_text('{"name":"synthetic-fixture"}\n')
        lock = b"{}\n"
        (self.repo / "backend/package-lock.json").write_bytes(lock)
        self.lock_hash = hashlib.sha256(lock).hexdigest()
        (self.repo / "frontend/js").mkdir(parents=True)
        (self.repo / "frontend/js/marketWatchlistModel.js").write_text("// Synthetic fixture.\n")
        self.git(self.repo, "add", "--all")
        self.git(self.repo, "-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid",
                 "-c", "commit.gpgsign=false", "commit", "-qm", "Fixture")
        self.base = self.git(self.repo, "rev-parse", "HEAD").strip()
        self.old = hashlib.sha256(b"old\n").hexdigest()
        self.task = self.save("task", {"key":"KAN-99999","title":"Synthetic fixture","acceptance":["One file only"]})
        self.proposal = self.save("proposal", {"schema_version":1,"path":"note.txt",
                                               "before_sha256":self.old,"new_text":"new\n"})

    def git(self, repo, *argv):
        return subprocess.check_output(["/usr/bin/git", "-c", "core.hooksPath=/dev/null", "-C", str(repo), *argv],
                                       env={"PATH":"/usr/bin:/bin","GIT_CONFIG_GLOBAL":"/dev/null","GIT_CONFIG_NOSYSTEM":"1"},
                                       text=True, timeout=15)

    def save(self, name, data):
        file = self.root / (name + ".json")
        file.write_text(json.dumps(data))
        return file

    def cli(self, *argv, operator=True):
        cmd = [sys.executable, "-B", str(RUNNER), "supervised-proposal"]
        if operator:
            cmd += ["--operator"]
        p = subprocess.run(cmd + [str(a) for a in argv], capture_output=True, text=True, timeout=25)
        self.assertIn(p.returncode, (0, 2), p.stderr)
        return p.returncode, json.loads(p.stdout)

    def prepare(self, operator=True):
        return self.cli("prepare","--repo", self.repo, "--base", self.base, "--runs", self.runs,
                        "--task", self.task, "--proposal", self.proposal, "--allow-path", "note.txt",
                        "--old-sha256", self.old, operator=operator)

    def set_pin(self):
        rc, result = self.prepare()
        self.assertEqual(rc, 0)
        self.checkout = Path(result["checkout"])
        self.pin = result["receipt"]
        self.prepared = self.save("prepared", self.pin)
        self.identity = {k:self.pin[k] for k in ("jira","base","candidate")}
        self.passing_check = {**self.identity, "task_sha256": self.pin["task_sha256"],
                              "status": "fixed_smoke_passed", "source_blobs": 3,
                              "lock_sha256": self.lock_hash, "check_returncode": 0,
                              "coverage": "fixed smoke only; not Codex isolation, GitHub CI, independent review or operational acceptance"}
        self.check = self.save("check", self.passing_check)
        self.review = self.save("review", {**self.identity,"path":"note.txt",
                                           "verdict":"approved","reason":"Synthetic receipt"})
        self.assertEqual((self.repo / "note.txt").read_text(), "old\n")
        self.assertEqual((self.checkout / "note.txt").read_text(), "new\n")
        self.assertEqual(self.git(self.checkout, "rev-parse", "HEAD").strip(), self.pin["candidate"])

    def assessment(self, *extra):
        rc, result = self.cli("assess","--repo",self.checkout,"--prepared",self.prepared,
                              "--check",self.check,"--review",self.review,*extra)
        self.assertIs(result["approved"], False)
        return rc, result

    def test_operator_required_and_default_creates_nothing(self):
        rc, result = self.prepare(operator=False)
        self.assertEqual((rc, result["status"]), (2,"not_verified"))
        self.assertEqual(list(self.runs.iterdir()), [])

    def test_missing_ci_never_approves(self):
        self.set_pin()
        rc, result = self.assessment()
        self.assertEqual((rc,result["status"],result["reason"]),
                         (2,"not_verified","candidate_ci_missing_or_not_green"))

    def test_matching_ci_failure_blocks(self):
        self.set_pin()
        ci = self.save("ci", {**self.identity,"conclusion":"failure"})
        rc, result = self.assessment("--ci",ci)
        self.assertEqual((rc,result["status"],result["reason"]),(2,"blocked","candidate_ci_failed"))
        self.check = self.save("check", {})
        rc, result = self.assessment("--ci",ci)
        self.assertEqual((rc,result["status"]),(2,"blocked"))

    def test_either_ci_sha_mismatch_stops(self):
        self.set_pin()
        for key in ("base","candidate"):
            with self.subTest(key=key):
                ci = self.save("ci", {**self.identity,key:"1"*40,"conclusion":"success"})
                rc, result = self.assessment("--ci",ci)
                self.assertEqual((rc,result["status"],result["reason"]),(2,"not_verified","invalid_or_stale_ci"))

    def test_invalid_or_stale_review_stops(self):
        self.set_pin()
        ci = self.save("ci", {**self.identity,"conclusion":"success"})
        for key, value in (("candidate","1"*40),("base","1"*40),("reason",""),
                           ("path","other.txt"),("verdict","unexpected")):
            with self.subTest(key=key):
                self.review = self.save("review",{**self.identity,"path":"note.txt","reason":"worked",
                                                  "verdict":"approved",key:value})
                rc, result = self.assessment("--ci",ci)
                self.assertEqual((rc,result["status"]),(2,"not_verified"))

    def test_local_receipt_requires_complete_exact_producer_envelope(self):
        self.set_pin()
        ci = self.save("ci", {**self.identity,"conclusion":"success"})
        for key in ("source_blobs", "lock_sha256", "coverage", "check_returncode"):
            with self.subTest(missing=key):
                self.check = self.save("check", {k:v for k,v in self.passing_check.items() if k != key})
                rc, result = self.assessment("--ci",ci)
                self.assertEqual((rc,result["reason"]),(2,"invalid_local_check_receipt"))
        self.check = self.save("check",{**self.passing_check,"unsupported_extra":True})
        rc, result = self.assessment("--ci",ci)
        self.assertEqual((rc,result["reason"]),(2,"invalid_local_check_receipt"))

    def test_local_smoke_requires_native_integer_zero_and_consistent_status(self):
        self.set_pin()
        ci = self.save("ci", {**self.identity,"conclusion":"success"})
        variants = [({"check_returncode": False}, "invalid_local_check_receipt"),
                    ({"check_returncode": "0"}, "invalid_local_check_receipt"),
                    ({"check_returncode": 3}, "inconsistent_local_check_receipt"),
                    ({"status": "fixed_smoke_not_verified"}, "inconsistent_local_check_receipt"),
                    ({"check_returncode": 3, "status": "fixed_smoke_not_verified"}, "local_smoke_not_passed"),
                    ({"coverage": "operational approval"}, "invalid_local_check_receipt")]
        for changes, reason in variants:
            with self.subTest(changes=changes):
                self.check = self.save("check", {**self.passing_check, **changes})
                rc, result = self.assessment("--ci",ci)
                self.assertEqual((rc,result["reason"]),(2,reason))

    def test_local_lock_and_source_count_are_bound_to_candidate_git_objects(self):
        self.set_pin()
        ci = self.save("ci", {**self.identity,"conclusion":"success"})
        for changes in ({"lock_sha256": "0"*64}, {"source_blobs": 2}):
            with self.subTest(changes=changes):
                self.check = self.save("check", {**self.passing_check, **changes})
                rc, result = self.assessment("--ci",ci)
                self.assertEqual((rc,result["reason"]),(2,"local_check_source_pin_mismatch"))

    def test_matching_operator_evidence_only_prepares_operator_review(self):
        self.set_pin()
        ci = self.save("ci", {**self.identity,"conclusion":"success"})
        rc, result = self.assessment("--ci",ci)
        self.assertEqual((rc,result["status"]),(0,"ready_for_operator_review"))

    def test_actual_checkout_state_reverified_on_assess(self):
        self.set_pin()
        ci = self.save("ci", {**self.identity,"conclusion":"success"})
        self.git(self.checkout, "checkout", "--detach", self.base)
        rc, result = self.assessment("--ci",ci)
        self.assertEqual((rc,result["status"]),(2,"not_verified"))
        self.assertEqual(result["reason"],"checkout_is_not_exact_clean_single_file_candidate")

    def test_stale_local_check_and_wrong_task_pin_stop(self):
        self.set_pin()
        ci = self.save("ci", {**self.identity,"conclusion":"success"})
        self.check = self.save("check",{**self.identity,"task_sha256":"0"*64,
                                       "status":"fixed_smoke_passed"})
        rc, result = self.assessment("--ci",ci)
        self.assertEqual((rc,result["reason"]),(2,"missing_or_stale_local_check"))
        changed = self.save("changed_task",{"key":"KAN-99999","title":"Different",
                                            "acceptance":["Distinct"]})
        rc, result = self.cli("check","--repo",self.checkout,"--prepared",self.prepared,
                              "--stage",self.root/"not_used","--task",changed)
        self.assertEqual((rc,result["reason"]),(2,"task_pin_mismatch"))

if __name__ == "__main__":
    unittest.main()
