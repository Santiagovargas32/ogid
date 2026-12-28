"""Apply one bounded text proposal in a fresh, disposable Git checkout."""
import argparse
import hashlib
import json
import os
from pathlib import Path
import re
import secrets
import selectors
import shutil
import signal
import stat
import subprocess
import sys
import tempfile
import time

MAX_JSON = 16 * 1024
MAX_TEXT = 8 * 1024
SHA1 = re.compile(r"[0-9a-f]{40}\Z")
SHA256 = re.compile(r"[0-9a-f]{64}\Z")
COMPONENT = re.compile(r"[A-Za-z0-9_][A-Za-z0-9_.-]{0,95}\Z")
DATA_FIELDS = {"schema_version", "path", "before_sha256", "new_text"}
GIT = "/usr/bin/git"

class Rejected(ValueError):
    pass

def bounded_regular(file, limit, *, dir_fd=None):
    try:
        fd = os.open(file, os.O_RDONLY | os.O_NONBLOCK | os.O_NOFOLLOW, dir_fd=dir_fd)
    except OSError as exc:
        raise Rejected("input_not_regular") from exc
    with os.fdopen(fd, "rb") as stream:
        metadata = os.fstat(stream.fileno())
        if not stat.S_ISREG(metadata.st_mode) or metadata.st_size > limit:
            raise Rejected("input_type_or_size")
        data = stream.read(limit + 1)
    if len(data) > limit:
        raise Rejected("input_type_or_size")
    return data, metadata

def unusual_constant(_):
    raise Rejected("malformed_proposal")

def unique_keys(items):
    output = {}
    for key, value in items:
        if key in output:
            raise Rejected("malformed_proposal")
        output[key] = value
    return output

def sha256(data):
    return hashlib.sha256(data).hexdigest()

def allowed_parts(path):
    if not isinstance(path, str) or not path or len(path) > 256:
        raise Rejected("invalid_trusted_path")
    segments = path.split("/")
    if not all(COMPONENT.fullmatch(segment) for segment in segments):
        raise Rejected("invalid_trusted_path")
    if any(re.search(r"\.(?:pem|key|db|sqlite[0-9a-z_-]*)$", p, re.I) for p in segments):
        raise Rejected("invalid_trusted_path")
    return segments

def require_text(data):
    try:
        decoded = data.decode("utf-8")
    except UnicodeError as exc:
        raise Rejected("non_text_content") from exc
    if len(data) > MAX_TEXT or any((ord(c) < 32 and c not in "\t\n") or ord(c) == 127 for c in decoded):
        raise Rejected("non_text_content")

def parse_proposal(file, path, old_hash):
    content, _ = bounded_regular(file, MAX_JSON)
    try:
        value = json.loads(content.decode("utf-8"), object_pairs_hook=unique_keys,
                           parse_constant=unusual_constant)
    except (ValueError, RecursionError) as exc:
        raise Rejected("malformed_proposal") from exc
    if not isinstance(value, dict) or set(value) != DATA_FIELDS:
        raise Rejected("wrong_schema")
    if type(value["schema_version"]) is not int or value["schema_version"] != 1:
        raise Rejected("wrong_schema")
    if value["path"] != path:
        raise Rejected("out_of_scope_path")
    if value["before_sha256"] != old_hash:
        raise Rejected("wrong_base_hash")
    if not isinstance(value["new_text"], str):
        raise Rejected("wrong_schema")
    try:
        replacement = value["new_text"].encode("utf-8")
    except UnicodeError as exc:
        raise Rejected("non_text_content") from exc
    require_text(replacement)
    if sha256(replacement) == old_hash:
        raise Rejected("unchanged_proposal")
    return replacement

def git(repo, *args, timeout=30):
    # No inherited Git/config/credential environment; file-only fetch, no
    # submodules, hooks or trusted-source execution in the disposable clone.
    env = {"PATH": "/usr/bin:/bin", "LANG": "C.UTF-8", "GIT_CONFIG_GLOBAL": "/dev/null",
           "GIT_CONFIG_NOSYSTEM": "1", "GIT_ATTR_NOSYSTEM": "1", "GIT_TERMINAL_PROMPT": "0",
           "GIT_OPTIONAL_LOCKS": "0", "GIT_ALLOW_PROTOCOL": "file"}
    argv = ["/usr/bin/prlimit", "--fsize=67108864", "--nofile=256", "--",
            GIT, "-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false",
            "-C", str(repo), *args]
    with subprocess.Popen(argv, env=env, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE,
                          stderr=subprocess.DEVNULL, start_new_session=True) as proc:
        try:
            result = bytearray()
            deadline = time.monotonic() + timeout
            with selectors.DefaultSelector() as selector:
                selector.register(proc.stdout, selectors.EVENT_READ)
                while True:
                    remain = deadline - time.monotonic()
                    if remain <= 0 or not selector.select(remain):
                        raise Rejected("git_timeout")
                    chunk = os.read(proc.stdout.fileno(), 8192)
                    if not chunk:
                        break
                    result.extend(chunk)
                    if len(result) > 32 * 1024:
                        raise Rejected("git_output_limit")
            try:
                code = proc.wait(max(0, deadline - time.monotonic()))
            except subprocess.TimeoutExpired as exc:
                raise Rejected("git_timeout") from exc
        except BaseException:
            try:
                os.killpg(proc.pid, signal.SIGKILL)
            except ProcessLookupError:
                pass
            proc.wait()
            raise
    if code:
        raise Rejected("git_failed_" + args[0])
    return bytes(result)

def require_exact_file(repo, pin, path):
    descriptor = git(repo, "ls-tree", "-z", pin, "--", path)
    match = re.fullmatch(rb"100644 blob ([0-9a-f]{40})\t" + re.escape(path.encode()) + rb"\0",
                         descriptor)
    if match is None:
        raise Rejected("not_one_regular_non_executable_file")
    # Verify size before reading the committed blob; never run it.
    blob = match.group(1).decode("ascii")
    size = int(git(repo, "cat-file", "-s", blob))
    if size > MAX_TEXT:
        raise Rejected("input_type_or_size")
    return git(repo, "cat-file", "blob", blob)

def open_parent(repo, parts):
    fd = os.open(repo, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    try:
        for directory in parts[:-1]:
            child = os.open(directory, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW, dir_fd=fd)
            os.close(fd)
            fd = child
        return fd
    except Exception:
        os.close(fd)
        raise

def replace_once(repo, parts, old_hash, replacement):
    fd = open_parent(repo, parts)
    target = parts[-1]
    tmp = None
    try:
        original, info = bounded_regular(target, MAX_TEXT, dir_fd=fd)
        if sha256(original) != old_hash or info.st_nlink != 1 or info.st_mode & 0o111:
            raise Rejected("unexpected_checkout_file")
        tmp = ".proposal-tmp-" + secrets.token_hex(8)
        out = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600, dir_fd=fd)
        with os.fdopen(out, "wb") as stream:
            stream.write(replacement)
            os.fchmod(stream.fileno(), stat.S_IMODE(info.st_mode))
            stream.flush()
            os.fsync(stream.fileno())
        again, version = bounded_regular(target, MAX_TEXT, dir_fd=fd)
        if sha256(again) != old_hash or (info.st_ino, info.st_dev) != (version.st_ino, version.st_dev):
            raise Rejected("checkout_file_changed")
        os.replace(tmp, target, src_dir_fd=fd, dst_dir_fd=fd)
        tmp = None
        os.fsync(fd)
        check, _ = bounded_regular(target, MAX_TEXT, dir_fd=fd)
        if check != replacement:
            raise Rejected("post_write_check_failed")
    finally:
        if tmp is not None:
            os.unlink(tmp, dir_fd=fd)
        os.close(fd)

def apply(*, source, scratch_root, pin, path, old_hash, proposal):
    if not SHA1.fullmatch(pin) or not SHA256.fullmatch(old_hash):
        raise Rejected("invalid_trusted_pin")
    parts = allowed_parts(path)
    replacement = parse_proposal(proposal, path, old_hash)
    scratch_abs = Path(os.path.abspath(scratch_root))
    scratch = scratch_abs.resolve(strict=True)
    metadata = scratch.stat()
    if scratch != scratch_abs or not stat.S_ISDIR(metadata.st_mode) or metadata.st_uid != os.getuid() or stat.S_IMODE(metadata.st_mode) != 0o700:
        raise Rejected("scratch_root_not_private")
    origin = source.resolve(strict=True)
    if scratch == origin or origin in scratch.parents or scratch in origin.parents:
        raise Rejected("source_and_scratch_must_be_separate")
    if git(origin, "cat-file", "-t", pin).strip() != b"commit":
        raise Rejected("pin_not_commit")
    baseline = require_exact_file(origin, pin, path)
    require_text(baseline)
    if sha256(baseline) != old_hash:
        raise Rejected("trusted_old_content_mismatch")

    repo = Path(tempfile.mkdtemp(prefix="proposal-", dir=scratch))
    try:
        git(repo, "init", "--quiet", "--template=")
        git(repo, "fetch", "--quiet", "--depth=1", "--no-tags", "--no-recurse-submodules",
            "--no-write-fetch-head", "--", origin.as_uri(), pin + ":refs/ogid/pinned")
        git(repo, "checkout", "--quiet", "--detach", pin)
        if git(repo, "rev-parse", "HEAD").decode("ascii").strip() != pin:
            raise Rejected("checkout_pin_mismatch")
        status = ("status", "--porcelain", "--untracked-files=all", "--ignored=traditional", "-z")
        if git(repo, *status):
            raise Rejected("checkout_not_clean")
        replace_once(repo, parts, old_hash, replacement)
        if git(repo, "diff", "--name-only", "-z") != path.encode() + b"\0":
            raise Rejected("unexpected_diff")
        if git(repo, *status) != b" M " + path.encode() + b"\0":
            raise Rejected("unexpected_checkout_state")
        return {"status": "written_in_disposable_checkout", "checkout": str(repo),
                "base_commit": pin, "path": path, "before_sha256": old_hash,
                "after_sha256": sha256(replacement)}
    except BaseException:
        shutil.rmtree(repo)
        raise

def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--apply-to-new-checkout", action="store_true")
    parser.add_argument("--source", type=Path, required=True)
    parser.add_argument("--scratch-root", type=Path, required=True)
    parser.add_argument("--base-commit", required=True)
    parser.add_argument("--allow-path", required=True)
    parser.add_argument("--expected-old-sha256", required=True)
    parser.add_argument("--proposal", type=Path, required=True)
    args = parser.parse_args()
    if not args.apply_to_new_checkout:
        print(json.dumps({"status": "rejected", "reason": "explicit_operator_apply_required"}))
        return 78
    os.umask(0o077)
    try:
        result = apply(source=args.source, scratch_root=args.scratch_root, pin=args.base_commit,
                       path=args.allow_path, old_hash=args.expected_old_sha256, proposal=args.proposal)
    except (Rejected, OSError, ValueError) as exc:
        why = str(exc) if isinstance(exc, Rejected) else "controller_io_error"
        print(json.dumps({"status": "rejected", "reason": why}))
        return 78
    print(json.dumps(result))
    return 0

if __name__ == "__main__":
    sys.exit(main())
