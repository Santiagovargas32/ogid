"""Integration tests for the entry point, using temporary synthetic Git repos."""
import hashlib
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest

CONTROLLER = Path(__file__).with_name("controller.py")
OLD = b"initial\n"
NEW = "initial\nREADY\n"
PATH = "docs/notes.txt"

class FixtureTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name)
        self.source = self.root / "source repo"
        self.scratch = self.root / "private"
        self.source.mkdir()
        self.scratch.mkdir(mode=0o700)
        self.git(self.source, "init", "-q", "--template=")
        (self.source / "docs").mkdir()
        (self.source / PATH).write_bytes(OLD)
        self.commit()
        self.pin = self.git(self.source, "rev-parse", "HEAD").decode().strip()
        self.old = hashlib.sha256(OLD).hexdigest()
        self.proposal = self.root / "proposal.json"

    def git(self, repo, *argv):
        env = {"PATH": "/usr/bin:/bin", "GIT_CONFIG_GLOBAL": "/dev/null", "GIT_CONFIG_NOSYSTEM": "1",
               "GIT_OPTIONAL_LOCKS": "0", "LANG": "C.UTF-8"}
        return subprocess.check_output(["/usr/bin/git", "-c", "core.hooksPath=/dev/null", "-C", str(repo), *argv],
                                       env=env, text=False, timeout=15)

    def commit(self):
        self.git(self.source, "add", "--all")
        self.git(self.source, "-c", "user.name=Test fixture", "-c", "user.email=fixture@example.invalid",
                 "-c", "commit.gpgsign=false", "commit", "-qm", "Synthetic fixture")

    def payload(self, **args):
        return json.dumps({"schema_version": 1, "path": PATH, "before_sha256": self.old,
                           "new_text": NEW, **args}).encode()

    def launch(self, data=None, *, apply=True, pin=None, old=None, path=None, scratch=None):
        if data is not None:
            self.proposal.write_bytes(data)
        command = [sys.executable, str(CONTROLLER), "--source", str(self.source),
                   "--scratch-root", str(scratch or self.scratch), "--base-commit", pin or self.pin,
                   "--allow-path", path or PATH, "--expected-old-sha256", old or self.old,
                   "--proposal", str(self.proposal)]
        if apply:
            command.append("--apply-to-new-checkout")
        p = subprocess.run(command, capture_output=True, text=True, timeout=45, check=False)
        self.assertIn(p.returncode, (0, 78), p.stderr)
        return p.returncode, json.loads(p.stdout)

    def assert_rejected(self, reason, data=None, **options):
        before = self.git(self.source, "status", "--porcelain")
        self.assertEqual(self.launch(data, **options), (78, {"status": "rejected", "reason": reason}))
        self.assertEqual(self.git(self.source, "status", "--porcelain"), before)
        self.assertEqual(list(self.scratch.iterdir()), [])

    def assert_success(self, outcome):
        code, result = outcome
        self.assertEqual(code, 0, result)
        self.assertEqual(result["status"], "written_in_disposable_checkout")
        path = Path(result["checkout"])
        self.assertEqual(path.parent, self.scratch)
        self.assertEqual(self.git(path, "rev-parse", "HEAD").decode().strip(), self.pin)
        self.assertEqual(self.git(path, "diff", "--name-only", "-z"), PATH.encode() + b"\0")
        self.assertEqual((path / PATH).read_bytes(), NEW.encode())
        self.assertEqual(self.git(path, "remote", "-v"), b"")
        self.assertEqual(result["after_sha256"], hashlib.sha256(NEW.encode()).hexdigest())

    def test_operator_flag_required_before_reading_proposal(self):
        self.assert_rejected("explicit_operator_apply_required", apply=False)

    def test_success_only_selected_path_and_no_source_changes(self):
        self.assert_success(self.launch(self.payload()))
        self.assertEqual((self.source / PATH).read_bytes(), OLD)
        self.assertEqual(self.git(self.source, "status", "--porcelain"), b"")

    def test_ignores_uncommitted_source_and_uses_pinned_objects(self):
        different = b"other unsaved bytes\n"
        (self.source / PATH).write_bytes(different)
        self.assert_success(self.launch(self.payload()))
        self.assertEqual((self.source / PATH).read_bytes(), different)

    def test_rejects_wrong_proposal_hash(self):
        self.assert_rejected("wrong_base_hash", self.payload(before_sha256="0" * 64))

    def test_rejects_old_content_not_matching_operator_pin(self):
        other_digest = "0" * 64
        self.assert_rejected("trusted_old_content_mismatch", self.payload(before_sha256=other_digest), old=other_digest)

    def test_rejects_path_outside_exact_scope(self):
        self.assert_rejected("out_of_scope_path", self.payload(path="docs/other.txt"))

    def test_rejects_traversal_in_operator_path(self):
        self.assert_rejected("invalid_trusted_path", self.payload(path="../outside.txt"), path="../outside.txt")

    def test_rejects_malformed_and_duplicate_keys(self):
        self.assert_rejected("malformed_proposal", b"{")
        dup = self.payload().rstrip(b"}") + b', "path":"docs/notes.txt"}'
        self.assert_rejected("malformed_proposal", dup)

    def test_rejects_wrong_schema_and_model_supplied_options(self):
        self.assert_rejected("wrong_schema", self.payload(schema_version=True))
        self.assert_rejected("wrong_schema", self.payload(destination="anything"))

    def test_rejects_bounds_nul_and_noop(self):
        self.assert_rejected("input_type_or_size", self.payload(new_text="x" * (17 * 1024)))
        self.assert_rejected("non_text_content", self.payload(new_text="x" * (9 * 1024)))
        self.assert_rejected("non_text_content", self.payload(new_text="no\x00"))
        self.assert_rejected("unchanged_proposal", self.payload(new_text=OLD.decode()))

    def test_rejects_symlink_proposal_without_opening_target(self):
        alternate = self.root / "other.json"
        alternate.write_bytes(self.payload())
        self.proposal.symlink_to(alternate)
        self.assert_rejected("input_not_regular")
        self.assertEqual(alternate.read_bytes(), self.payload())

    def test_rejects_symlink_target_and_holds_canary_unchanged(self):
        target = self.source / PATH
        outside = self.root / "outside.txt"
        outside.write_bytes(OLD)
        target.unlink()
        target.symlink_to(outside)
        self.commit()
        pin = self.git(self.source, "rev-parse", "HEAD").decode().strip()
        self.assert_rejected("not_one_regular_non_executable_file", self.payload(), pin=pin)
        self.assertEqual(outside.read_bytes(), OLD)

    def test_rejects_scratch_alias_or_open_mode(self):
        alias = self.root / "alias"
        alias.symlink_to(self.scratch)
        self.assert_rejected("scratch_root_not_private", self.payload(), scratch=alias)
        self.scratch.chmod(0o755)
        self.assert_rejected("scratch_root_not_private", self.payload())

    def test_discards_checkout_if_git_materializes_other_bytes(self):
        (self.source / ".gitattributes").write_text(f"{PATH} text eol=crlf\n")
        self.commit()
        self.pin = self.git(self.source, "rev-parse", "HEAD").decode().strip()
        self.assert_rejected("unexpected_checkout_file", self.payload())
        self.assertEqual((self.source / PATH).read_bytes(), OLD)

    def test_ignores_candidate_attributes_without_source_filter_config(self):
        attr = self.source / ".gitattributes"
        attr.write_text(f"{PATH} filter=synthetic-fixture\n")
        self.commit()
        source_canary = self.root / "filter-ran"
        self.git(self.source, "config", "filter.synthetic-fixture.smudge",
                 "touch " + str(source_canary) + "; cat")
        self.pin = self.git(self.source, "rev-parse", "HEAD").decode().strip()
        self.assert_success(self.launch(self.payload()))
        self.assertFalse(source_canary.exists())

if __name__ == "__main__":
    unittest.main()
