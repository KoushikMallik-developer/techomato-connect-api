#!/usr/bin/env bash
# Prepares the test Garage once: node layout, a fixed test key and the bucket. Safe to run again.
set -euo pipefail
export MSYS_NO_PATHCONV=1 # Git Bash on Windows would rewrite /garage into a Windows path
C=$(docker ps --format '{{.Names}}' | grep -m1 garage)
g() { docker exec "$C" /garage "$@" 2>/dev/null; } # its log noise goes to stderr
until g status >/dev/null 2>&1; do sleep 1; done
if ! g layout show 2>/dev/null | grep -q dc1; then
  node=$(g node id -q | cut -d@ -f1)
  g layout assign -z dc1 -c 1G "$node" >/dev/null
  g layout apply --version 1 >/dev/null
fi
g key info GK0123456789abcdef01234567 >/dev/null 2>&1 || g key import --yes -n connect-test GK0123456789abcdef01234567 0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef >/dev/null
g bucket info connect-test >/dev/null 2>&1 || g bucket create connect-test >/dev/null
g bucket allow --read --write --owner connect-test --key GK0123456789abcdef01234567 >/dev/null
