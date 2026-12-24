#!/usr/bin/env bash
# run-shell-tests.sh — runs the repository's shell test suites side by side
# (`pnpm test:scripts:sh`). Each suite's output is printed whole, in list
# order, and the run fails if any suite fails.
#
# A suite listed here runs at the same time as all the others (and as a second
# copy of itself, under git-test-env-isolation.test.sh), so it may write only
# below a `mktemp` directory of its own.
set -u

cd "$(dirname "${BASH_SOURCE[0]}")/../.." || exit 1

SUITES=(
  .claude/scripts/git-test-env-isolation.test.sh
  .claude/scripts/orchestrate-watch.test.sh
  .claude/scripts/release-line.test.sh
  .claude/scripts/task-state.test.sh
  .claude/skills/crowi-feature/tests/pipeline-contract-v2-review.test.sh
  .claude/skills/_shared/tests/validate-implementation-spec.test.sh
  .claude/skills/_shared/tests/e2e-gate.test.sh
)

LOGS="$(mktemp -d)" || exit 1
PIDS=()
trap 'rm -rf "$LOGS"' EXIT
trap 'kill "${PIDS[@]}" 2>/dev/null; exit 130' INT TERM

for i in "${!SUITES[@]}"; do
  bash "${SUITES[$i]}" >"$LOGS/$i.log" 2>&1 </dev/null &
  PIDS[i]=$!
done

FAILED=()
for i in "${!SUITES[@]}"; do
  wait "${PIDS[$i]}"
  status=$?
  echo "--- ${SUITES[$i]} ---"
  cat "$LOGS/$i.log"
  [ "$status" -eq 0 ] || FAILED+=("${SUITES[$i]} (exit $status)")
done

if [ "${#FAILED[@]}" -gt 0 ]; then
  echo
  echo "failed suites:"
  printf '  %s\n' "${FAILED[@]}"
  exit 1
fi
