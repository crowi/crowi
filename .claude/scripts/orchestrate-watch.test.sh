#!/usr/bin/env bash
# orchestrate-watch.test.sh — smoke tests for orchestrate-watch.sh: lane E's
# "longLived" stall threshold, the dedup record that keeps a restarted
# watcher from re-emitting known events, and --until-event.
#
# Wired into CI (`pnpm test:scripts:sh`) and the pre-push claude-scripts
# lefthook job. Run it manually after touching orchestrate-watch.sh's lane E:
#   bash .claude/scripts/orchestrate-watch.test.sh
#
# Builds a throwaway git repo (a "main" plus several worktrees, each with one
# backdated commit) under a temp dir and points orchestrate-watch.sh at it via
# ORCH_ROOT (a test-only override — see the script's header) — never touches
# the real repo's worktrees or .feature-state/.
set -u
# The machine running the tests may set its own implementation limit; lane H
# cases below pin the default unless they set it themselves.
unset DEV_MAX_PARALLEL

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=.claude/scripts/git-test-env.sh
source "$HERE/git-test-env.sh"
SCRIPT="$HERE/orchestrate-watch.sh"

REQUIRED_TOOLS="git jq date sed grep basename dirname sleep sort paste awk"

for c in $REQUIRED_TOOLS bash; do
  command -v "$c" >/dev/null 2>&1 || { echo "SKIP: required tool not found: $c"; exit 0; }
done
BASH_BIN="$(command -v bash)"

# A minimal PATH that resolves $REQUIRED_TOOLS but deliberately excludes `gh`
# even if it is on the real PATH: lanes D (dependabot) and F (flaky-test
# issues) both fire unconditionally on pass 0 (0 % N == 0 for any N) whenever
# `gh` is reachable, which would make this lane-E-only test hit the real
# GitHub API. `bash` itself is invoked via its resolved full path (BASH_BIN,
# captured above) so it does not need to be reachable through this
# restricted PATH.
SAFE_PATH=""
for c in $REQUIRED_TOOLS; do
  d="$(dirname "$(command -v "$c")")"
  case ":$SAFE_PATH:" in *":$d:"*) ;; *) SAFE_PATH="$SAFE_PATH:$d" ;; esac
done
SAFE_PATH="${SAFE_PATH#:}"

WORK="$(mktemp -d)"
WORK="$(cd "$WORK" && pwd -P)" # resolve symlinks (macOS /var -> /private/var)
cleanup() { rm -rf "$WORK"; }
trap cleanup EXIT

PASS=0
FAIL=0
ok() { PASS=$((PASS + 1)); echo "  ok   - $1"; }
fail() { FAIL=$((FAIL + 1)); echo "  FAIL - $1"; }
section() { echo; echo "== $1 =="; }

ROOT="$WORK/main"
mkdir -p "$ROOT/.feature-state/tasks"
git -C "$ROOT" init -q -b main
git -C "$ROOT" config user.email "test@example.invalid"
git -C "$ROOT" config user.name "orchestrate-watch test"
echo init >"$ROOT/seed.txt"
git -C "$ROOT" add seed.txt
git -C "$ROOT" commit -q -m "init"

# backdated_ts <days-ago> — ISO8601 UTC timestamp N days before now, portable
# across BSD date (macOS) and GNU date (Linux).
backdated_ts() {
  date -u -v-"$1"d +%Y-%m-%dT%H:%M:%SZ 2>/dev/null || date -u -d "$1 days ago" +%Y-%m-%dT%H:%M:%SZ
}

# make_worktree <id> <days-ago> [<base> [<branch>]]
# Adds a worktree at $WORK/<id> on <branch> (default <id>/impl) branched off
# <base> (default main), with one commit backdated <days-ago> days —
# simulates a worktree whose last commit is that old.
make_worktree() {
  local id="$1" days="$2" base="${3:-main}" branch="${4:-$1/impl}" wt="$WORK/$1" ts
  git -C "$ROOT" worktree add -q -b "$branch" "$wt" "$base" >/dev/null 2>&1
  echo "wip on $id" >"$wt/wip.txt"
  git -C "$wt" add wip.txt
  ts="$(backdated_ts "$days")"
  GIT_AUTHOR_DATE="$ts" GIT_COMMITTER_DATE="$ts" \
    git -C "$wt" -c user.email="test@example.invalid" -c user.name="orchestrate-watch test" \
    commit -q -m "wip on $id"
}

# task_json <id> <true|false>
# Writes a fixture task.json with the given longLived value. Only
# `longLived` (and `readyForMerge.headSha`, absent here) are read by lane E
# — no other fields are included since orchestrate-watch.sh never looks at
# them.
task_json() {
  local id="$1" long="$2"
  printf '{"longLived": %s}\n' "$long" >"$ROOT/.feature-state/tasks/$id.json"
}

# ---------------------------------------------------------------------------
section "fixtures"
make_worktree "legacy-stale" 5 # no task file at all (backward-compat baseline)
task_json "longlived-not-yet" true
make_worktree "longlived-not-yet" 5 # 5d < ORCH_STALL_DAYS_LONG(14)
task_json "longlived-stalled" true
make_worktree "longlived-stalled" 20 # 20d >= ORCH_STALL_DAYS_LONG(14)
task_json "longlived-false-stale" false
make_worktree "longlived-false-stale" 5 # explicit false -> normal threshold(3)
# The dev-2.1 release line: its integration checkout (one backdated commit
# ahead of main, so it would read as stalled if it were treated as a
# feature) and a feature worktree branched from it and recorded on it.
make_worktree "dev-2.1" 6 main dev-2.1
make_worktree "line-feat" 5 dev-2.1
git -C "$ROOT" config branch.line-feat/impl.crowiLine dev-2.1
# A detached HEAD and a branch with an unreadable line both count against main.
make_worktree "detached-stale" 5
git -C "$WORK/detached-stale" checkout -q --detach
make_worktree "badline-stale" 5
git -C "$ROOT" config branch.badline-stale/impl.crowiLine no-such-line
make_worktree "held-stale" 30 # parked on purpose until a release
git -C "$ROOT" config branch.held-stale/impl.crowiHold true
ok "fixture worktrees + task files created"

# ---------------------------------------------------------------------------
section "lane E: single --once pass"
OUT="$(PATH="$SAFE_PATH" ORCH_ROOT="$ROOT" ORCH_STALL_DAYS=3 ORCH_STALL_DAYS_LONG=14 \
  "$BASH_BIN" "$SCRIPT" --once 2>&1)"
echo "$OUT" | sed 's/^/  /'

# assert_stalled <id> <yes|no> <ok-message> <fail-message>
# Asserts whether `<id>` was (yes) or was not (no) reported STALLED in $OUT.
assert_stalled() {
  local id="$1" expect="$2" ok_msg="$3" fail_msg="$4" found=no
  echo "$OUT" | grep -q "^STALLED: $id (" && found=yes
  [ "$found" = "$expect" ] && ok "$ok_msg" || fail "$fail_msg"
}

assert_stalled legacy-stale yes \
  "no task file (legacy) still uses ORCH_STALL_DAYS (5d >= 3d -> STALLED)" \
  "legacy-stale should have been reported STALLED"

assert_stalled longlived-not-yet no \
  "longLived task under the long threshold is not reported yet" \
  "longlived-not-yet should NOT be reported (5d < ORCH_STALL_DAYS_LONG 14d)"

assert_stalled longlived-stalled yes \
  "longLived task past ORCH_STALL_DAYS_LONG (20d >= 14d) is reported STALLED" \
  "longlived-stalled should have been reported STALLED"

assert_stalled longlived-false-stale yes \
  "longLived: false explicitly still uses the normal ORCH_STALL_DAYS threshold" \
  "longlived-false-stale should have been reported STALLED (normal threshold)"

assert_stalled held-stale no \
  "a worktree whose branch is held (crowiHold) is never reported as stalled" \
  "held-stale should not have been reported STALLED"

assert_stalled detached-stale yes \
  "a detached-HEAD worktree is still measured against main" \
  "detached-stale should have been reported STALLED (counted against main)"

assert_stalled badline-stale yes \
  "a worktree with an unreadable crowiLine is still measured against main" \
  "badline-stale should have been reported STALLED (counted against main)"

assert_stalled dev-2.1 no \
  "the dev-2.1 integration checkout is not reported as a stalled feature" \
  "dev-2.1 is a release line's checkout and should never be reported STALLED"

echo "$OUT" | grep -q '^STALLED: line-feat (1 ahead,' \
  && ok "a dev-2.1 feature counts its commits against dev-2.1, not main" \
  || fail "line-feat should be STALLED with 1 commit ahead of dev-2.1 (2 ahead of main): $OUT"

# run_once — one --once pass against the fixture repo, output on stdout.
run_once() {
  PATH="$SAFE_PATH" ORCH_ROOT="$ROOT" ORCH_STALL_DAYS=3 ORCH_STALL_DAYS_LONG=14 \
    "$BASH_BIN" "$SCRIPT" --once 2>&1
}

# ---------------------------------------------------------------------------
section "restart: events already emitted are not emitted again"
OUT="$(run_once)"
if echo "$OUT" | grep -q '^STALLED: '; then
  fail "a restarted watcher re-emitted STALLED events it had already emitted: $(echo "$OUT" | grep '^STALLED: ' | tr '\n' ' ')"
else
  ok "a restarted watcher stays quiet about STALLED events it already emitted"
fi

# ---------------------------------------------------------------------------
section "lane A: READY_TO_INTEGRATE is emitted once per signalled head"
ready_json() {
  printf '{"status": "READY_TO_INTEGRATE", "readyForMerge": {"headSha": "%s"}}\n' "$2" >"$ROOT/.feature-state/tasks/$1.json"
}
ready_json ready-feature aaaa
OUT="$(run_once)"
echo "$OUT" | grep -q '^READY_TO_INTEGRATE: ready-feature$' \
  && ok "a new READY_TO_INTEGRATE signal is emitted" \
  || fail "READY_TO_INTEGRATE: ready-feature should have been emitted"
OUT="$(run_once)"
echo "$OUT" | grep -q '^READY_TO_INTEGRATE: ready-feature$' \
  && fail "the same READY_TO_INTEGRATE signal was emitted again after a restart" \
  || ok "the same READY_TO_INTEGRATE signal is not emitted again after a restart"
ready_json ready-feature bbbb
OUT="$(run_once)"
echo "$OUT" | grep -q '^READY_TO_INTEGRATE: ready-feature$' \
  && ok "a re-signal at a new head is emitted again" \
  || fail "a re-signal at a new headSha should have been emitted"

# ---------------------------------------------------------------------------
section "--until-event: exits on a new event, keeps watching otherwise"
ready_json until-feature cccc
UNTIL_OUT="$WORK/until.out"
PATH="$SAFE_PATH" ORCH_ROOT="$ROOT" ORCH_WATCH_INTERVAL=1 \
  "$BASH_BIN" "$SCRIPT" --until-event >"$UNTIL_OUT" 2>&1 &
UNTIL_PID=$!
for _ in 1 2 3 4 5 6 7 8 9 10; do
  kill -0 "$UNTIL_PID" 2>/dev/null || break
  sleep 1
done
if kill -0 "$UNTIL_PID" 2>/dev/null; then
  kill "$UNTIL_PID" 2>/dev/null
  fail "--until-event did not exit after emitting a new event"
else
  grep -q '^READY_TO_INTEGRATE: until-feature$' "$UNTIL_OUT" \
    && ok "--until-event exits after emitting a new event" \
    || fail "--until-event exited without emitting the new event: $(cat "$UNTIL_OUT")"
fi

PATH="$SAFE_PATH" ORCH_ROOT="$ROOT" ORCH_WATCH_INTERVAL=1 \
  "$BASH_BIN" "$SCRIPT" --until-event >"$UNTIL_OUT" 2>&1 &
UNTIL_PID=$!
sleep 4
if kill -0 "$UNTIL_PID" 2>/dev/null; then
  kill "$UNTIL_PID" 2>/dev/null
  ok "--until-event keeps watching while nothing new happens"
else
  fail "--until-event exited with nothing new to report: $(cat "$UNTIL_OUT")"
fi

# ---------------------------------------------------------------------------
section "lane G: main commits that change shared infrastructure"
# main_commit <path> — one commit on main that touches <path>.
main_commit() {
  mkdir -p "$ROOT/$(dirname "$1")"
  echo "$RANDOM" >>"$ROOT/$1"
  git -C "$ROOT" add "$1"
  git -C "$ROOT" commit -q -m "touch $1"
}
main_commit .claude/skills/demo/SKILL.md
OUT="$(run_once)"
echo "$OUT" | grep -q '^MAIN_INFRA_CHANGED: [0-9a-f]* \[skills\] ->.* legacy-stale' \
  && ok "a skill change on main names the worktrees that lack it" \
  || fail "MAIN_INFRA_CHANGED for the skill commit was not emitted: $OUT"
echo "$OUT" | grep '^MAIN_INFRA_CHANGED: ' | grep -q ' line-feat@dev-2.1' \
  && ok "a worktree on dev-2.1 is named with its line" \
  || fail "line-feat should be listed as line-feat@dev-2.1: $OUT"
echo "$OUT" | grep '^MAIN_INFRA_CHANGED: ' | grep -qE ' dev-2\.1( |$)' \
  && fail "the dev-2.1 integration checkout was listed as a worktree role: $OUT" \
  || ok "the dev-2.1 integration checkout is not listed as a worktree role"
OUT="$(run_once)"
echo "$OUT" | grep -q '^MAIN_INFRA_CHANGED: ' \
  && fail "a restarted watcher re-emitted MAIN_INFRA_CHANGED" \
  || ok "a restarted watcher does not report the same infrastructure commit again"
main_commit .changeset/some-fix.md
OUT="$(run_once)"
echo "$OUT" | grep -q '^MAIN_INFRA_CHANGED: ' \
  && fail "a new release note (.changeset/*.md) was reported as infrastructure" \
  || ok "a new release note is not reported as infrastructure"
git -C "$WORK/legacy-stale" merge -q --no-edit main >/dev/null 2>&1
main_commit packages/demo/package.json
OUT="$(run_once)"
if echo "$OUT" | grep -q '^MAIN_INFRA_CHANGED: [0-9a-f]* \[deps\] ->'; then
  echo "$OUT" | grep '^MAIN_INFRA_CHANGED: ' | grep -q ' legacy-stale' \
    && ok "deps change reported (legacy-stale lacks it again after the new commit)" \
    || fail "legacy-stale should be listed: it merged main before the deps commit"
else
  fail "a package.json change on main should be reported as deps: $OUT"
fi

# ---------------------------------------------------------------------------
section "lane H: backlog review is due once a day and when a slot frees up"
OUT="$(ORCH_TODAY=2099-01-01 run_once)"
echo "$OUT" | grep -q '^BACKLOG_REVIEW_DUE: daily 2099-01-01$' \
  && ok "the daily backlog review is due on a new day" \
  || fail "BACKLOG_REVIEW_DUE: daily 2099-01-01 should have been emitted: $OUT"
OUT="$(ORCH_TODAY=2099-01-01 run_once)"
echo "$OUT" | grep -q '^BACKLOG_REVIEW_DUE: daily' \
  && fail "the daily backlog review was emitted twice on the same day" \
  || ok "the daily backlog review is emitted once per day"
OUT="$(ORCH_TODAY=2099-01-02 run_once)"
echo "$OUT" | grep -q '^BACKLOG_REVIEW_DUE: daily 2099-01-02$' \
  && ok "the next day brings the daily review again" \
  || fail "BACKLOG_REVIEW_DUE: daily 2099-01-02 should have been emitted: $OUT"
status_json() { printf '{"status": "%s"}\n' "$2" >"$ROOT/.feature-state/tasks/$1.json"; }
# Implementation worktrees live at crowi-<id>; the worktrees made by the
# earlier lanes have other names and are not counted.
make_worktree crowi-busy-a 0
make_worktree crowi-busy-b 0
status_json busy-a IN_PROGRESS
status_json busy-b REVIEW
status_json gone-c IN_PROGRESS   # its worktree is gone (integrated): never counts
status_json held-stale IN_PROGRESS # held on purpose: never counts
OUT="$(ORCH_TODAY=2099-01-02 run_once)"
echo "$OUT" | grep -q '^BACKLOG_REVIEW_DUE: slot-free' \
  && fail "slot-free was emitted with two active worktrees: $OUT" \
  || ok "no slot-free while two implementation worktrees are active"
OUT="$(DEV_MAX_PARALLEL=abc ORCH_TODAY=2099-01-02 run_once)"
echo "$OUT" | grep -q '^BACKLOG_REVIEW_DUE: slot-free' \
  && fail "slot-free was emitted although the limit could not be read: $OUT" \
  || ok "an invalid DEV_MAX_PARALLEL fails the count and emits no slot-free"
OUT="$(DEV_MAX_PARALLEL=3 ORCH_TODAY=2099-01-02 run_once)"
echo "$OUT" | grep -q '^BACKLOG_REVIEW_DUE: slot-free (2/3 active)$' \
  && ok "DEV_MAX_PARALLEL raises the limit lane H compares against" \
  || fail "BACKLOG_REVIEW_DUE: slot-free (2/3 active) should have been emitted under DEV_MAX_PARALLEL=3: $OUT"
status_json busy-b READY_TO_INTEGRATE
echo '{"after": "busy-b", "then": ["next"]}' >"$ROOT/.feature-state/kickoff-chain.json"
OUT="$(ORCH_TODAY=2099-01-02 run_once)"
echo "$OUT" | grep -q '^BACKLOG_REVIEW_DUE: slot-free' \
  && fail "slot-free was emitted while a kickoff chain is queued: $OUT" \
  || ok "no slot-free while kickoff-chain.json is queued"
rm "$ROOT/.feature-state/kickoff-chain.json"
OUT="$(ORCH_TODAY=2099-01-02 run_once)"
echo "$OUT" | grep -q '^BACKLOG_REVIEW_DUE: slot-free (1/2 active)$' \
  && ok "slot-free is emitted when a slot frees up and no chain is queued" \
  || fail "BACKLOG_REVIEW_DUE: slot-free (1/2 active) should have been emitted: $OUT"
OUT="$(ORCH_TODAY=2099-01-02 run_once)"
echo "$OUT" | grep -q '^BACKLOG_REVIEW_DUE: slot-free' \
  && fail "the same free slot was reported again" \
  || ok "the same free slot is reported once"
status_json busy-a READY_TO_INTEGRATE
make_worktree crowi-fresh 0   # just kicked off: no task file yet
OUT="$(ORCH_TODAY=2099-01-02 run_once)"
echo "$OUT" | grep -q '^BACKLOG_REVIEW_DUE: slot-free (1/2 active)$' \
  && ok "a worktree without a task file takes a slot" \
  || fail "BACKLOG_REVIEW_DUE: slot-free (1/2 active) should count the worktree without a task file: $OUT"
rm "$ROOT/.feature-state/tasks/busy-a.json" "$ROOT/.feature-state/tasks/busy-b.json" "$ROOT/.feature-state/tasks/gone-c.json" "$ROOT/.feature-state/tasks/held-stale.json"

# ---------------------------------------------------------------------------
section "lane D: Dependabot PRs"
mkdir -p "$WORK/gh-bin"
cat >"$WORK/gh-bin/gh" <<'EOF'
#!/bin/sh
case "$*" in
  "pr list "*"--author app/dependabot --state open"*) cat "$GH_STUB_PRS" ;;
esac
EOF
chmod +x "$WORK/gh-bin/gh"
dep_prs_once() {
  PATH="$WORK/gh-bin:$SAFE_PATH" GH_STUB_PRS="$WORK/prs" ORCH_ROOT="$ROOT" ORCH_SEEN_FILE="$WORK/seen-dep-pr" \
    "$BASH_BIN" "$SCRIPT" --once 2>&1 | grep '^NEW_DEPENDABOT_PR'
}
printf '7\tbump some/action from 1 to 2\n' >"$WORK/prs"
[ "$(dep_prs_once)" = "NEW_DEPENDABOT_PR: #7 bump some/action from 1 to 2" ] \
  && ok "an open Dependabot PR is reported" \
  || fail "the open Dependabot PR was not reported"
printf '7\tbump some/action from 1 to 2\n8\tbump other/action\n' >"$WORK/prs"
[ "$(dep_prs_once)" = "NEW_DEPENDABOT_PR: #8 bump other/action" ] \
  && ok "a restarted watcher reports only the PR it has not reported" \
  || fail "a known Dependabot PR was reported again, or a new one was missed"

echo
echo "== $PASS passed, $FAIL failed =="
[ "$FAIL" -eq 0 ]
