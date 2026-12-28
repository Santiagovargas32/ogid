#!/usr/bin/env python3
"""Verify a staged Git snapshot and optionally run the fixed, operator-only smoke."""

import argparse
import fnmatch
import hashlib
import json
import os
from pathlib import Path
import re
import stat
import subprocess
import sys

ROOTS = ("backend", "frontend/js/marketWatchlistModel.js")
EXCLUDED = (".env*", "*.sqlite*", "*.db", "*.pem", "*.key")
CHECK = Path(__file__).resolve().parent / "isolation" / "run-isolated-check.sh"
LOCK = "backend/package-lock.json"


def git(repo, *args):
    return subprocess.run(
        ["/usr/bin/git", "--no-replace-objects", "-C", str(repo), *args],
        env={"PATH": "/usr/bin:/bin", "GIT_CONFIG_NOSYSTEM": "1", "GIT_CONFIG_GLOBAL": os.devnull},
        stdin=subprocess.DEVNULL, capture_output=True, check=True, timeout=30
    ).stdout


def identity(path, jira):
    with path.open("rb") as f:
        raw = f.read(12001)
    if len(raw) > 12000:
        raise ValueError("task data exceeds 12,000 bytes")
    task = json.loads(raw)
    if not isinstance(task, dict) or set(task) != {"key", "title", "acceptance"}:
        raise ValueError("only runner task data fields key, title, acceptance are allowed")
    if task["key"] != jira or not isinstance(task["title"], str) or not task["title"].strip():
        raise ValueError("task identity or title invalid")
    acceptance = task["acceptance"]
    if not isinstance(acceptance, list) or not acceptance or not all(isinstance(s, str) and s.strip() for s in acceptance):
        raise ValueError("task needs explicit acceptance criteria")
    return hashlib.sha256(raw).hexdigest()


def expected_files(repo, candidate):
    wanted = {}
    total = 0
    for entry in git(repo, "ls-tree", "-r", "-l", "-z", "--full-tree", candidate, "--", *ROOTS).split(b"\0"):
        if not entry:
            continue
        metadata, name = entry.split(b"\t", 1)
        mode, kind, oid, size = metadata.decode("ascii").split()
        path = name.decode("utf-8")
        if any(fnmatch.fnmatchcase(part, pat) for part in Path(path).parts for pat in EXCLUDED):
            continue
        if mode not in ("100644", "100755") or kind != "blob":
            raise ValueError(f"source is not a regular Git blob: {path}")
        size = int(size)
        total += size
        if size > 8 * 1024**2 or total > 64 * 1024**2 or len(wanted) >= 2000:
            raise ValueError("fixed smoke source exceeds the local verification budget")
        wanted[path] = (mode, oid, size)
    if not {LOCK, "backend/package.json", ROOTS[1]} <= wanted.keys():
        raise ValueError("candidate is missing fixed smoke inputs")
    return wanted


def observe(src, wanted):
    if not src.is_dir() or src.is_symlink():
        raise ValueError("stage requires a real src directory")
    permitted_dirs = {Path(p) for name in wanted for p in Path(name).parents}
    mountpoint = Path("backend/node_modules")
    seen = set()
    for current, dirs, names in os.walk(src, followlinks=False):
        for name in dirs + names:
            p = Path(current) / name
            rel = p.relative_to(src)
            observed = p.lstat()
            if stat.S_ISDIR(observed.st_mode):
                if rel not in permitted_dirs and rel != mountpoint:
                    raise ValueError(f"unexpected stage directory: {rel}")
                continue
            path = rel.as_posix()
            if path not in wanted or not stat.S_ISREG(observed.st_mode):
                raise ValueError(f"unexpected or non-regular stage input: {rel}")
            mode, oid, size = wanted[path]
            if observed.st_size != size:
                raise ValueError(f"stage content differs from candidate: {rel}")
            if bool(observed.st_mode & stat.S_IXUSR) != (mode == "100755"):
                raise ValueError(f"stage executable bit differs from candidate: {rel}")
            blob = hashlib.sha1(f"blob {observed.st_size}\0".encode(), usedforsecurity=False)
            fd = os.open(p, os.O_RDONLY | os.O_NONBLOCK | os.O_NOFOLLOW)
            with os.fdopen(fd, "rb") as stream:
                info = os.fstat(stream.fileno())
                if (info.st_dev, info.st_ino, info.st_mode, info.st_size) != (
                    observed.st_dev, observed.st_ino, observed.st_mode, size
                ):
                    raise ValueError(f"stage changed during verification: {rel}")
                remaining = size
                while remaining:
                    data = stream.read(min(remaining, 1024 * 1024))
                    if not data:
                        break
                    blob.update(data)
                    remaining -= len(data)
                if remaining or stream.read(1):
                    raise ValueError(f"stage changed during verification: {rel}")
            if blob.hexdigest() != oid:
                raise ValueError(f"stage content differs from candidate: {rel}")
            seen.add(path)
    if seen != wanted.keys() or not (src / mountpoint).is_dir():
        raise ValueError("stage source or empty mountpoint is incomplete")
    return len(seen)


def plan(a):
    if not re.fullmatch(r"KAN-[1-9][0-9]*", a.jira):
        raise ValueError("expected one explicit KAN issue")
    if any(not re.fullmatch(r"[a-f0-9]{40}", sha) for sha in (a.base, a.candidate)):
        raise ValueError("base and candidate must be full commit SHAs")
    task_digest = identity(a.task, a.jira)
    for sha in (a.base, a.candidate):
        if git(a.repo, "cat-file", "-t", sha).strip() != b"commit":
            raise ValueError("base and candidate must name commits, not just objects")
    if git(a.repo, "merge-base", a.base, a.candidate).decode().strip() != a.base:
        raise ValueError("candidate does not descend from pinned base")
    stage = a.stage.resolve(strict=True)
    s = stage.stat()
    if not stat.S_ISDIR(s.st_mode) or stat.S_IMODE(s.st_mode) != 0o700 or s.st_uid != os.getuid():
        raise ValueError("stage must be a private mode-0700 directory owned by the operator")
    count = observe(stage / "src", expected_files(a.repo, a.candidate))
    lock_sha = hashlib.sha256(git(a.repo, "show", f"{a.candidate}:{LOCK}")).hexdigest()
    outcome = {"jira": a.jira, "base": a.base, "candidate": a.candidate, "task_sha256": task_digest,
               "source_blobs": count, "lock_sha256": lock_sha,
               "status": "source_matched_test_not_run",
               "coverage": "fixed smoke only; not Codex isolation, GitHub CI, independent review or operational acceptance"}
    return outcome, ["/bin/bash", str(CHECK), str(stage), lock_sha]


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    for name in ("repo", "task", "stage"):
        parser.add_argument("--" + name, type=Path, required=True)
    for name in ("jira", "base", "candidate"):
        parser.add_argument("--" + name, required=True)
    parser.add_argument("--operator-check", action="store_true", help="explicitly run the trusted fixed smoke")
    a = parser.parse_args()
    try:
        outcome, argv = plan(a)
        if a.operator_check:
            env = {k: os.environ[k] for k in ("XDG_RUNTIME_DIR", "DBUS_SESSION_BUS_ADDRESS") if k in os.environ}
            env.update(PATH="/usr/bin:/bin", LANG="C.UTF-8")
            finished = subprocess.run(argv, stdin=subprocess.DEVNULL, stdout=sys.stderr, timeout=85, env=env)
            outcome["status"] = "fixed_smoke_passed" if finished.returncode == 0 else "fixed_smoke_not_verified"
            outcome["check_returncode"] = finished.returncode
        print(json.dumps(outcome, sort_keys=True))
        return 2 if outcome["status"] == "fixed_smoke_not_verified" else 0
    except (OSError, ValueError, UnicodeError, subprocess.SubprocessError) as error:
        print(f"Manual smoke stopped: {error}", file=sys.stderr)
        return 2


if __name__ == "__main__":
    sys.exit(main())
