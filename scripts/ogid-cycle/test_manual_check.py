import argparse
import hashlib
import json
from pathlib import Path
import subprocess
import tempfile
import unittest

from manual_check import plan


class ManualCheckFixtures(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        repo = self.root / "repo"
        repo.mkdir()
        self.git = lambda *argv: subprocess.check_output(
            ["/usr/bin/git", "-C", str(repo), *argv], stderr=subprocess.DEVNULL
        )
        self.git("init", "--quiet")
        self.git("config", "user.name", "Fixture")
        self.git("config", "user.email", "fixture@localhost")
        backend = repo / "backend"
        backend.mkdir()
        frontend = repo / "frontend/js"
        frontend.mkdir(parents=True)
        for path, data in [
            (backend / "package.json", "{}"), (backend / "package-lock.json", "{}"),
            (backend / ".env.example", "must not stage"), (frontend / "marketWatchlistModel.js", "old"),
        ]:
            path.write_text(data)
        self.git("add", ".")
        self.git("commit", "-qm", "base")
        base = self.git("rev-parse", "HEAD").decode().strip()
        (frontend / "marketWatchlistModel.js").write_text("new")
        self.git("commit", "-qam", "candidate")
        candidate = self.git("rev-parse", "HEAD").decode().strip()
        stage = self.root / "stage"
        stage.mkdir(mode=0o700)
        (stage / "src/backend/node_modules").mkdir(parents=True)
        (stage / "src/frontend/js").mkdir(parents=True)
        (stage / "src/backend/package.json").write_text("{}")
        (stage / "src/backend/package-lock.json").write_text("{}")
        (stage / "src/frontend/js/marketWatchlistModel.js").write_text("new")
        task = self.root / "ticket.json"
        task.write_text(json.dumps({"key": "KAN-29", "title": "Proof", "acceptance": ["Verify exact fixture"]}))
        self.a = argparse.Namespace(repo=repo, task=task, stage=stage, jira="KAN-29", base=base, candidate=candidate)

    def test_exact_candidate_produces_fixed_manual_plan_not_test_success(self):
        evidence, argv = plan(self.a)
        self.assertEqual(evidence["candidate"], self.a.candidate)
        self.assertEqual(evidence["source_blobs"], 3)
        self.assertEqual(evidence["status"], "source_matched_test_not_run")
        self.assertEqual(argv[0], "/bin/bash")
        self.assertTrue(argv[1].endswith("/isolation/run-isolated-check.sh"))
        self.assertEqual(argv[2], str(self.a.stage))
        self.assertEqual(argv[3], hashlib.sha256(b"{}").hexdigest())

    def test_stage_from_different_candidate_fails_even_with_same_lockfile(self):
        (self.a.stage / "src/frontend/js/marketWatchlistModel.js").write_text("old")
        with self.assertRaisesRegex(ValueError, "content differs"):
            plan(self.a)

    def test_stage_denies_extra_source_and_symlink(self):
        extra = self.a.stage / "src/backend/.env.example"
        extra.write_text("must not stage")
        with self.assertRaisesRegex(ValueError, "unexpected"):
            plan(self.a)
        extra.unlink()
        source = self.a.stage / "src/backend/package.json"
        source.unlink()
        source.symlink_to(self.a.repo / "backend/package.json")
        with self.assertRaisesRegex(ValueError, "non-regular"):
            plan(self.a)

    def test_ticket_identity_and_commands_are_not_inferred(self):
        self.a.jira = "KAN-19"
        with self.assertRaisesRegex(ValueError, "identity"):
            plan(self.a)
        self.a.jira = "KAN-29"
        self.a.task.write_text(json.dumps({"key": "KAN-29", "title": "Proof", "acceptance": ["Check"], "argv": ["ignored"]}))
        with self.assertRaisesRegex(ValueError, "only runner task data"):
            plan(self.a)

    def test_wrong_base_or_missing_stage_stops(self):
        self.a.base, self.a.candidate = self.a.candidate, self.a.base
        with self.assertRaisesRegex(ValueError, "does not descend"):
            plan(self.a)
        self.a.base, self.a.candidate = self.a.candidate, self.a.base
        (self.a.stage / "src/frontend/js/marketWatchlistModel.js").unlink()
        with self.assertRaisesRegex(ValueError, "incomplete"):
            plan(self.a)

    def test_stage_must_be_private_and_mountpoint_empty(self):
        self.a.stage.chmod(0o755)
        with self.assertRaisesRegex(ValueError, "private"):
            plan(self.a)
        self.a.stage.chmod(0o700)
        (self.a.stage / "src/backend/node_modules/hide").mkdir()
        with self.assertRaisesRegex(ValueError, "unexpected"):
            plan(self.a)

    def test_cli_will_not_run_checks_without_opt_in_or_fall_back_without_runtime(self):
        script = Path(__file__).with_name("manual_check.py")
        args = ["/usr/bin/python3", str(script)]
        for field in ("repo", "task", "stage", "jira", "base", "candidate"):
            args.extend(["--" + field, str(getattr(self.a, field))])
        dry = subprocess.run(args, capture_output=True, check=True, timeout=5)
        self.assertEqual(json.loads(dry.stdout)["status"], "source_matched_test_not_run")
        explicit = subprocess.run([*args, "--operator-check"], capture_output=True, timeout=10)
        self.assertEqual(explicit.returncode, 2)
        self.assertEqual(json.loads(explicit.stdout)["status"], "fixed_smoke_not_verified")
