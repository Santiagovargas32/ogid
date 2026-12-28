#!/bin/bash
# Called only by the trusted outer launcher, before running candidate code.
set -euo pipefail
fail() { printf '%s\n' "$*" >&2; exit 78; }
rel=$(sed -n 's/^0:://p' /proc/self/cgroup)
[[ "$rel" == /*.scope ]] || fail "No delegated cgroup v2 scope"
group="/sys/fs/cgroup$rel"
read -r memory < "$group/memory.max" || fail "No memory controller"
read -r pids < "$group/pids.max" || fail "No process controller"
read -r quota period < "$group/cpu.max" || fail "No CPU controller"
[[ "$memory" =~ ^[0-9]+$ && "$pids" =~ ^[0-9]+$ &&
   "$quota" =~ ^[0-9]+$ && "$period" =~ ^[0-9]+$ ]] || fail "Scope limits are not active"
(( memory > 0 && memory <= 805306368 && pids > 0 && pids <= 64 &&
   quota > 0 && period > 0 && quota <= period )) || fail "Scope exceeds check budget"
printf 'Verified cgroup limits: memory.max=%s pids.max=%s cpu.max=%s/%s\n' \
  "$memory" "$pids" "$quota" "$period"
exec "$@"
