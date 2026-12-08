#!/usr/bin/env bash
# Every worktree's e2e run uses the same ports (4290 / 4291) and the same
# database (crowi_e2e), and Playwright reuses a server that is already
# listening on those ports. Two runs at once therefore test against each
# other's servers and wipe each other's data. Serialize them across the
# whole machine: wait for the lock, run the command, release on exit.
set -euo pipefail

if [ "${CI:-}" = "true" ]; then
  exec "$@"
fi

LOCK_DIR="${CROWI_E2E_LOCK_DIR:-${TMPDIR:-/tmp}/crowi-e2e.lock}"
LOCK_DIR="${LOCK_DIR%/}"
waited=0

while ! mkdir "$LOCK_DIR" 2>/dev/null; do
  holder=$(cat "$LOCK_DIR/pid" 2>/dev/null || true)
  if [ -n "$holder" ] && ! kill -0 "$holder" 2>/dev/null; then
    echo "[e2e-lock] removing a lock left by process $holder, which is gone" >&2
    rm -rf "$LOCK_DIR"
    continue
  fi
  if [ $((waited % 60)) -eq 0 ]; then
    echo "[e2e-lock] another e2e run holds the lock (process ${holder:-?}, $(cat "$LOCK_DIR/where" 2>/dev/null || echo unknown)); waiting" >&2
  fi
  sleep 5
  waited=$((waited + 5))
done

echo "$$" > "$LOCK_DIR/pid"
pwd > "$LOCK_DIR/where"
trap 'rm -rf "$LOCK_DIR"' EXIT
trap 'exit 130' INT TERM

"$@"
