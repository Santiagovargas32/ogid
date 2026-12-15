#!/usr/bin/env python3
"""Exercise the actual CLI with stub implementer/reviewer, fixture repo and check."""
import json
import pathlib
import subprocess
import sys
import tempfile
import unittest

Path = pathlib.Path
RUNNER = Path(__file__).with_name("runner.py")
STUB='''#!/usr/bin/env python3
import json,pathlib,sys
argv=sys.argv
data=json.loads(sys.stdin.read().split("\\nDATA\\n",1)[1])
mode=pathlib.Path(__file__).name
if "--output-last-message" in argv:
    assert "read-only" in argv and "shell_tool" in argv and "--ignore-user-config" in argv
    assert "--ephemeral" in argv
    candidate=data['sha'] if mode != 'mismatch' else '0'*40
    if mode=='malformed':
        pathlib.Path(argv[argv.index("--output-last-message")+1]).write_text('not json')
        sys.exit(0)
    verdict='change_requested' if mode=='alwaysfind' or mode=='findonce' and '+run-1' in data['diff'] and '+run-2' not in data['diff'] else 'approved'
    pathlib.Path(argv[argv.index("--output-last-message")+1]).write_text(json.dumps({
        "sha":candidate,"verdict":verdict,"reason":"x" * 65536 if mode=="oversized" else "stub",
        "findings":[{"path":"sample.txt","line":2,"reason":"fix"}] if verdict=="change_requested" else []}))
else:
    assert "workspace-write" in argv and "--ignore-user-config" in argv
    p=pathlib.Path('sample.txt')
    n=len(p.read_text().splitlines())
    p.write_text(p.read_text()+f"run-{n}\\n")
    if mode=="forbidden": pathlib.Path('.env.test').write_text('fixture')
    if mode=="ignored_before": pathlib.Path('cache.local').write_text('stale fixture')
'''

class RunTests(unittest.TestCase):
    def setUp(self):
        self.ctx=tempfile.TemporaryDirectory()
        self.root=Path(self.ctx.name)
        self.repo=self.root/"source";self.repo.mkdir()
        self.git("init","-q")
        (self.repo/"sample.txt").write_text("base\n")
        (self.repo/".gitignore").write_text("cache.local\n")
        self.git("add","sample.txt",".gitignore")
        self.git("-c","user.name=Fixture","-c","user.email=fixture@example.invalid","-c","commit.gpgsign=false","commit","-qm","fixture")
        self.base=self.git("rev-parse","HEAD").strip()
        self.task=self.root/"task.json"
        self.task.write_text(json.dumps({"key":"KAN-999","title":"Fixture","acceptance":["file updated"]}))
    def tearDown(self):
        self.ctx.cleanup()
    def git(self,*args):
        return subprocess.check_output(["git",*args],cwd=self.repo,text=True)
    def run_cli(self,mode,check=None, corrections="2",manual=True):
        stub=self.root/mode;stub.write_text(STUB);stub.chmod(0o700)
        proc=subprocess.run([sys.executable,str(RUNNER),"--repo",str(self.repo),"--base",self.base,
              "--task",str(self.task),"--runs",str(self.root/"runs"),"--check-json",
              json.dumps(check or [sys.executable,"-c","assert 'run-' in open('sample.txt').read()"]),
              "--corrections",corrections,"--codex",str(stub)] + (["--manual-checks"] if manual else []),
              capture_output=True,text=True,timeout=30)
        self.assertIn(proc.returncode,[0,2],proc.stderr)
        if not manual:
            self.assertEqual(proc.returncode,2)
            self.assertIn("Unattended checks are disabled",proc.stderr)
            self.assertFalse((self.root/"runs").exists())
            return
        summary=json.loads(proc.stdout)
        result=json.loads((Path(summary["run_dir"])/"result.json").read_text())
        self.assertEqual(self.git("rev-parse","HEAD").strip(),self.base)
        self.assertEqual(self.git("status","--short"),"")
        return proc.returncode,result
    def test_green(self):
        rc,r=self.run_cli("ok")
        self.assertEqual((rc,r["status"],len(r["attempts"])),(0,"local_review_passed",1))
        self.assertEqual(r["attempts"][0]["sha"],r["attempts"][0]["review"]["sha"])
    def test_check_failure_cannot_pass(self):
        rc,r=self.run_cli("ok",[sys.executable,"-c","raise SystemExit(4)"])
        self.assertEqual((rc,r["status"],len(r["attempts"])),(2,"blocked",3))
        self.assertTrue(all("review" not in a for a in r["attempts"]))
    def test_findings_corrected(self):
        rc,r=self.run_cli("findonce")
        self.assertEqual((rc,r["status"],len(r["attempts"])),(0,"local_review_passed",2))
        self.assertNotEqual(r["attempts"][0]["sha"],r["attempts"][1]["sha"])
    def test_review_budget(self):
        rc,r=self.run_cli("alwaysfind")
        self.assertEqual((rc,r["status"],len(r["attempts"])),(2,"blocked",3))
    def test_mismatch_and_malformed(self):
        for mode in ("mismatch","malformed"):
            with self.subTest(mode=mode):
                rc,r=self.run_cli(mode)
                self.assertEqual((rc,r["status"],len(r["attempts"])),(2,"not_verified",1))
    def test_oversized_review_artifact_cannot_approve(self):
        rc,r=self.run_cli("oversized")
        self.assertEqual((rc,r["status"],len(r["attempts"])),(2,"not_verified",1))
        self.assertIn("64 KiB limit",r["reason"])
        self.assertNotIn("review",r["attempts"][0])
    def test_ignored_artifact_before_check_prevents_execution(self):
        rc,r=self.run_cli("ignored_before")
        self.assertEqual((rc,r["status"],len(r["attempts"])),(2,"not_verified",1))
        self.assertIn("before check",r["reason"])
        self.assertNotIn("check_rc",r["attempts"][0])
    def test_ignored_artifact_after_check_prevents_review_and_correction(self):
        for exit_code in (0,4):
            with self.subTest(exit_code=exit_code):
                check=[sys.executable,"-c",f"open('cache.local','w').close(); raise SystemExit({exit_code})"]
                rc,r=self.run_cli("ok",check)
                self.assertEqual((rc,r["status"],len(r["attempts"])),(2,"not_verified",1))
                self.assertEqual(r["attempts"][0]["check_rc"],exit_code)
                self.assertIn("including ignored artifacts",r["reason"])
                self.assertNotIn("review",r["attempts"][0])
    def test_unattended_fails_before_creating_checkout(self):
        self.run_cli("ok",manual=False)
    def test_output_budget_fails_closed(self):
        rc,r=self.run_cli("ok",[sys.executable,"-c","print('x' * 5000000)"])
        self.assertEqual((rc,r["status"]),(2,"not_verified"))
        self.assertIn("output budget",r["reason"])
    def test_rejects_env(self):
        rc,r=self.run_cli("forbidden")
        self.assertEqual((rc,r["status"]),(2,"not_verified"))
        self.assertIn("Prohibited",r["reason"])

if __name__=="__main__":
    unittest.main()
