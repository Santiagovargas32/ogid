#!/bin/bash
# Trust this launcher independently of the tree under test. No fallback to host execution.
set -euo pipefail
umask 077
fail() { printf '%s\n' "$*" >&2; exit 78; }
[[ $# == 2 && "$2" =~ ^[a-f0-9]{64}$ ]] ||
  fail "Usage: bash run-isolated-check.sh PRIVATE_STAGE EXPECTED_LOCK_SHA256"
stage=$(realpath -e -- "$1") || fail "Stage does not exist"
manifest=$2
trusted=$(cd -- "$(dirname -- "$0")" && pwd -P)
[[ -d "$stage" && $(stat -c '%u:%a' -- "$stage") == "$(id -u):700" ]] ||
  fail "Stage must be a private mode-0700 directory owned by the operator"
[[ -x /usr/bin/bwrap && -x /usr/bin/systemd-run && -x /usr/bin/prlimit && -x /usr/bin/timeout ]] ||
  fail "Required Linux boundary tooling unavailable"
for dirs in src src/backend src/backend/node_modules runtime runtime/bin provision provision/node_modules; do
  [[ -d "$stage/$dirs" && "$(realpath -e -- "$stage/$dirs")" == "$stage/$dirs" ]] ||
    fail "Stage input absent or symlinked: $dirs"
done
for files in   src/backend/package-lock.json provision/package-lock.json   provision/node_modules/better-sqlite3/package.json runtime/bin/node; do
  [[ -f "$stage/$files" && ! -L "$stage/$files" ]] || fail "Regular stage input required: $files"
done
[[ ! -e "$stage/src/.git" && ! -L "$stage/src/.git" ]] || fail "Use a source-only Git archive"
bad=$(find "$stage/src" \( -type l -o -name '.env*' -o -name '*.sqlite*' -o -name '*.db' \
  -o -name '*.pem' -o -name '*.key' \) -print -quit)
[[ -z "$bad" ]] || fail "Source archive contains a symlink, environment file, database or key"
actual=$(sha256sum -- "$stage/src/backend/package-lock.json")
[[ "${actual%% *}" == "$manifest" ]] || fail "Source lockfile digest differs from the expected snapshot"
cmp -s "$stage/src/backend/package-lock.json" "$stage/provision/package-lock.json" ||
  fail "Dependencies were not staged for this lockfile"
npath=$(readlink /proc/self/ns/net)
mpath=$(readlink /proc/self/ns/mnt)
ppath=$(readlink /proc/self/ns/pid)
export OGID_BOUNDARY_TEST_SECRET='synthetic-inheritance-canary'
exec /usr/bin/timeout -k 2s 75s /usr/bin/systemd-run --user --scope --quiet   -p MemoryMax=768M -p TasksMax=64 -p CPUQuota=100%   /usr/bin/bash "$trusted/require-cgroup.sh"   /usr/bin/prlimit --cpu=45 --fsize=67108864 --nofile=256 --   /usr/bin/bwrap --unshare-all --unshare-user --disable-userns --assert-userns-disabled   --die-with-parent --new-session --cap-drop ALL --hostname ogid-isolated-check   --size 16777216 --tmpfs / --ro-bind /usr /usr --size 1048576 --tmpfs /usr/local --remount-ro /usr/local   --symlink usr/bin /bin --symlink usr/lib /lib --symlink usr/lib64 /lib64   --proc /proc --dev /dev --size 100663296 --tmpfs /tmp   --size 16777216 --tmpfs /home/isolated   --ro-bind "$stage/src" /work --ro-bind "$stage/provision/node_modules" /work/backend/node_modules   --ro-bind "$stage/runtime" /runtime --ro-bind "$trusted" /probe   --remount-ro / --clearenv --setenv HOME /home/isolated --setenv PATH /runtime/bin:/usr/bin   --setenv TMPDIR /tmp --setenv LANG C.UTF-8 --setenv NODE_ENV test --chdir /work   -- /bin/bash /probe/inside-check.sh "$npath" "$mpath" "$ppath"
