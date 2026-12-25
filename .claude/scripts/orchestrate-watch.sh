#!/usr/bin/env bash
# orchestrate-watch.sh — event emitter for crowi-orchestrate's watch mode.
#
# Runs the WATCHER half of the orchestrate lanes in plain bash, so the model
# spends zero tokens while nothing happens and wakes only on an actionable
# event (the anti-/loop: /loop burns a tick's tokens even when idle and sleeps
# through events). Agents run it with `--until-event` as a background Bash
# command, which notifies once when it exits: a Monitor watch is capped at 30
# minutes and every expiry wakes the model with nothing to act on.
#
# One line per event:
#   READY_TO_INTEGRATE: <id>                          (lane A — act: verify + /integrate-worktree)
#   STALLED: <id> (<n> ahead, last commit <d>d ago)   (lane E — act: report only;
#                                                      <n> counts against the worktree's release line)
#   REVIEW_THRESHOLD: <n> impl commits since <sha>    (lane C — act: /crowi-review <sha>..main)
#   NEW_DEPENDABOT: #<num> <severity> <package>       (lane D — act: report; /crowi-deps is the fixer)
#   NEW_DEPENDABOT_PR: #<num> <title>                 (lane D — act: /crowi-deps, which redoes the update on main)
#   NEW_FLAKY_ISSUE: #<num> <title>                   (lane F — act: report only; fix is /crowi-fix)
#   UPDATED_FLAKY_ISSUE: #<num> <title>               (lane F — act: report only; fix is /crowi-fix)
#   MAIN_INFRA_CHANGED: <sha> [<areas>] -> <ids>      (lane G — act: ask those worktree roles to merge their line;
#                                                      an id on a line other than main is written <id>@<line>)
#   BACKLOG_REVIEW_DUE: daily <YYYY-MM-DD>            (lane H — act: review the team wiki backlog)
#   BACKLOG_REVIEW_DUE: slot-free (<n>/<limit> active)      (lane H — same; an implementation slot is free and
#                                                      kickoff-chain.json is gone)
#
# The lane state files (.feature-state/orchestrate-state.json) are only READ
# here; the model updates them when it acts on an event (keeps the existing
# lane contracts unchanged). The only file this script writes is its own dedup
# record (ORCH_SEEN_FILE): every emitted event is appended there, so a
# restarted watcher does not report the same facts again — with --until-event
# the watcher restarts after every event, and re-emitting known facts would
# wake the model again at once.
#
# Usage: orchestrate-watch.sh [--once | --until-event]
#          --once:        single pass (tests)
#          --until-event: exit after the first pass that emitted anything
# Env:   ORCH_ROOT (override the repo root; test-only, see
#        orchestrate-watch.test.sh — unset in normal agent use),
#        ORCH_SEEN_FILE (default .feature-state/orchestrate-watch.seen),
#        ORCH_WATCH_INTERVAL (default 60s), ORCH_STALL_DAYS (default 3),
#        ORCH_STALL_DAYS_LONG (default 14 — used instead of ORCH_STALL_DAYS
#        for worktrees whose task.json has "longLived": true, e.g. multi-phase
#        umbrella features that legitimately span longer than the normal
#        stall threshold),
#        ORCH_DEP_EVERY (dependabot check every Nth pass, default 30),
#        ORCH_FLAKE_EVERY (flaky-test issue check every Nth pass, default 30),
#        ORCH_TODAY (override today's local date for lane H; test-only)
set -u

# Resolves to the real repo root (two dirs up from this script) unless
# ORCH_ROOT overrides it — see the "Env:" block above for what sets it.
ROOT="${ORCH_ROOT:-$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)}"
LINE_HELPER=(bash "$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/release-line.sh" -C "$ROOT")
TASK_STATE=(bash "$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/task-state.sh")
TASKS="$ROOT/.feature-state/tasks"
STATE="$ROOT/.feature-state/orchestrate-state.json"
INTERVAL="${ORCH_WATCH_INTERVAL:-60}"
STALL_DAYS="${ORCH_STALL_DAYS:-3}"
STALL_DAYS_LONG="${ORCH_STALL_DAYS_LONG:-14}"
DEP_EVERY="${ORCH_DEP_EVERY:-30}"
FLAKE_EVERY="${ORCH_FLAKE_EVERY:-30}"
SEEN_FILE="${ORCH_SEEN_FILE:-$ROOT/.feature-state/orchestrate-watch.seen}"
ONCE=0 UNTIL_EVENT=0
case "${1:-}" in
  --once) ONCE=1 ;;
  --until-event) UNTIL_EVENT=1 ;;
esac

seen_ready="" seen_stall="" seen_review="" seen_dep="" seen_dep_pr="" seen_flake="" seen_backlog="" infra_base=""
flake_baseline_seeded=0
has() { case " $2 " in *" $1 "*) return 0 ;; *) return 1 ;; esac; }

# One "<lane> <key>" per line; `flake-seeded` marks lane F's silent baseline.
if [ -f "$SEEN_FILE" ]; then
  while read -r lane key; do
    case "$lane" in
      ready) seen_ready="$seen_ready $key" ;;
      stall) seen_stall="$seen_stall $key" ;;
      review) seen_review="$seen_review $key" ;;
      dep) seen_dep="$seen_dep $key" ;;
      dep-pr) seen_dep_pr="$seen_dep_pr $key" ;;
      flake) seen_flake="$seen_flake $key" ;;
      backlog) seen_backlog="$seen_backlog $key" ;;
      flake-seeded) flake_baseline_seeded=1 ;;
      infra-base) infra_base="$key" ;;
    esac
  done <"$SEEN_FILE"
fi
remember() { mkdir -p "$(dirname "$SEEN_FILE")" && echo "$1 $2" >>"$SEEN_FILE"; }
emitted=0
# Changed paths on stdin -> comma-separated areas a worktree must merge main
# for. A new `.changeset/*.md` is a release note, not infrastructure.
infra_areas() {
  sed -n \
    -e 's|^\.claude/.*|skills|p' \
    -e 's|^\.github/workflows/.*|workflows|p' \
    -e 's|^lefthook\.yml$|hooks|p' \
    -e 's|^\.changeset/config\.json$|changesets|p' \
    -e 's|^\(.*/\)\{0,1\}package\.json$|deps|p' \
    -e 's|^pnpm-lock\.yaml$|deps|p' \
    -e 's|^pnpm-workspace\.yaml$|deps|p' | sort -u | paste -sd, -
}
emit() { echo "$1"; emitted=1; }

pass=0
while true; do
  # ---- lane A: READY_TO_INTEGRATE signals (status via jq, not grep — history
  # entries also contain the literal string) --------------------------------
  for f in "$TASKS"/*.json; do
    [ -f "$f" ] || continue
    [ "$(jq -r '.status // empty' "$f" 2>/dev/null)" = "READY_TO_INTEGRATE" ] || continue
    id="$(basename "$f" .json)"
    # Keyed on the signalled head, so a worktree that is reworked and signals
    # again at a new head is reported again.
    key="$id:$(jq -r '.readyForMerge.headSha // ""' "$f" 2>/dev/null)"
    has "$key" "$seen_ready" || { emit "READY_TO_INTEGRATE: $id"; seen_ready="$seen_ready $key"; remember ready "$key"; }
  done

  # ---- lane E: stalled worktrees (commits ahead, no/stale signal, old) -----
  # NOTE: heredoc (not a pipe) so the loop runs in THIS shell — a piped
  # `while read` is a subshell and would lose the seen_* dedup updates.
  while read -r wt; do
    [ -n "$wt" ] || continue
    [ "$wt" = "$ROOT" ] && continue
    id="$(basename "$wt")"; id="${id#crowi-}"
    head="$(git -C "$wt" rev-parse HEAD 2>/dev/null)" || continue
    # Detached HEAD or an unreadable line falls back to main, as before lines existed.
    branch="$(git -C "$wt" symbolic-ref --quiet --short HEAD 2>/dev/null || true)"
    # A line's own integration checkout is never a stalled feature.
    [ -n "$branch" ] && "${LINE_HELPER[@]}" is-line "$branch" && continue
    # Parked work (crowiHold) waits for a release on purpose; it is not stalled.
    [ -n "$branch" ] && "${LINE_HELPER[@]}" held "$branch" && continue
    line="main"
    [ -n "$branch" ] && line="$("${LINE_HELPER[@]}" line "$branch" 2>/dev/null || echo main)"
    n="$(git -C "$wt" rev-list --count "$line..HEAD" 2>/dev/null || echo 0)"
    [ "$n" -gt 0 ] || continue
    IFS=$'\t' read -r long sig <<<"$(jq -r '[(.longLived // false), (.readyForMerge.headSha // "")] | @tsv' "$TASKS/$id.json" 2>/dev/null)"
    [ "$sig" = "$head" ] && continue                       # fresh signal → lane A's job
    # longLived task.json marker → use the extended threshold (default 14d)
    # instead of the normal one (default 3d). Absent/false/missing task file
    # all fall through to the normal threshold — fully backward compatible.
    threshold="$STALL_DAYS"
    [ "$long" = "true" ] && threshold="$STALL_DAYS_LONG"
    last=$(git -C "$wt" log -1 --format=%ct 2>/dev/null || echo 0)
    age_d=$(( ($(date +%s) - last) / 86400 ))
    [ "$age_d" -ge "$threshold" ] || continue
    key="$id:$head"
    has "$key" "$seen_stall" || { emit "STALLED: $id ($n ahead, last commit ${age_d}d ago, no fresh signal)"; seen_stall="$seen_stall $key"; remember stall "$key"; }
  done <<EOF
$(git -C "$ROOT" worktree list --porcelain 2>/dev/null | sed -n 's/^worktree //p')
EOF

  # ---- lane C: main direct-work review threshold ---------------------------
  # Dedup on BASE (lastReviewedMainSha), not main head: main advances with every
  # commit and would re-emit each time; base only moves when the model acts on
  # the review (updates lastReviewedMainSha), which is exactly when a fresh
  # threshold event becomes meaningful again.
  base="$(jq -r '.lastReviewedMainSha // empty' "$STATE" 2>/dev/null)"
  if [ -n "$base" ] && git -C "$ROOT" rev-parse -q --verify "$base" >/dev/null 2>&1; then
    mainhead="$(git -C "$ROOT" rev-parse main 2>/dev/null)"
    if [ "$mainhead" != "$base" ] && ! has "$base" "$seen_review"; then
      # impl commits = first-parent non-merge commits touching packages/** source
      cnt=0
      while read -r sha; do
        [ -n "$sha" ] || continue
        if git -C "$ROOT" show --name-only --format= "$sha" 2>/dev/null | grep -q '^packages/'; then
          cnt=$((cnt + 1))
        fi
      done <<EOF
$(git -C "$ROOT" log --first-parent --no-merges --format=%H "$base..main" 2>/dev/null)
EOF
      if [ "$cnt" -ge 2 ]; then
        emit "REVIEW_THRESHOLD: $cnt impl commits on main since ${base:0:8}"
        seen_review="$seen_review $base"
        remember review "$base"
      fi
    fi
  fi

  # ---- lane D: new dependabot alerts and PRs (every DEP_EVERY passes) ------
  if [ $((pass % DEP_EVERY)) -eq 0 ] && command -v gh >/dev/null 2>&1; then
    known="$(jq -r '(.knownDependabotAlerts // []) | join(" ")' "$STATE" 2>/dev/null)"
    alerts="$(gh api repos/crowi/crowi/dependabot/alerts --paginate -X GET -f state=open \
      --jq '.[] | "\(.number)\t\(.security_advisory.severity)\t\(.dependency.package.name)"' 2>/dev/null)"
    while IFS=$'\t' read -r num sev pkg; do
      [ -n "$num" ] || continue
      has "$num" "$known" && continue
      has "$num" "$seen_dep" || { emit "NEW_DEPENDABOT: #$num $sev $pkg"; seen_dep="$seen_dep $num"; remember dep "$num"; }
    done <<EOF
$alerts
EOF
    dep_prs="$(gh pr list --repo crowi/crowi --author app/dependabot --state open --json number,title \
      --jq '.[] | "\(.number)\t\(.title)"' 2>/dev/null)"
    while IFS=$'\t' read -r num title; do
      [ -n "$num" ] || continue
      has "$num" "$seen_dep_pr" || { emit "NEW_DEPENDABOT_PR: #$num $title"; seen_dep_pr="$seen_dep_pr $num"; remember dep-pr "$num"; }
    done <<EOF
$dep_prs
EOF
  fi

  # ---- lane F: new/updated flaky-test issues (every FLAKE_EVERY passes) ----
  # `flaky-test`-labeled issues are filed/updated by
  # scripts/test-flake-report-issue.mjs (CI `flake-report` job) — this lane
  # only detects and reports (new issue, or an existing one's updatedAt moved
  # forward = a fresh occurrence comment). It never files/fixes/closes
  # anything; the fixer is a human/manager decision (`/crowi-fix`).
  if [ $((pass % FLAKE_EVERY)) -eq 0 ] && command -v gh >/dev/null 2>&1; then
    if flaky_issues="$(gh issue list --repo crowi/crowi --label flaky-test --state open --json number,title,updatedAt --limit 200 \
      --jq '.[] | "\(.number)\t\(.updatedAt)\t\(.title)"' 2>/dev/null)"; then
      # Seeding pass: no on-disk baseline yet (`knownFlakyTestIssues` key
      # absent — state is only ever written by the model, after it acts on a
      # report, never by this script). Absorb the CURRENT open set into the
      # dedup set silently instead of reporting every pre-existing flaky-test
      # issue as NEW (AC-7/AC-8). Only once, recorded in the seen file
      # (`flake_baseline_seeded`) so a restarted watcher does not seed again
      # and swallow issues opened in between — later passes compare normally
      # even while the on-disk key is still unset (it becomes accurate as soon
      # as the model acts on any reported event and writes the known set).
      seeding=0
      if [ "$flake_baseline_seeded" -eq 0 ] && ! jq -e 'has("knownFlakyTestIssues")' "$STATE" >/dev/null 2>&1; then
        seeding=1
      fi
      # Two jq-built sets for the `has` idiom the other lanes use: a number set
      # (is this issue known at all → NEW) and a number:updatedAt set (known at
      # THIS updatedAt → nothing; known at an older one → UPDATED).
      known_nums="$(jq -r '(.knownFlakyTestIssues // []) | map(.number) | join(" ")' "$STATE" 2>/dev/null)"
      known_keys="$(jq -r '(.knownFlakyTestIssues // []) | map("\(.number):\(.updatedAt)") | join(" ")' "$STATE" 2>/dev/null)"
      while IFS=$'\t' read -r num updated title; do
        [ -n "$num" ] || continue
        key="$num:$updated"
        has "$key" "$seen_flake" && continue
        seen_flake="$seen_flake $key"
        remember flake "$key"
        [ "$seeding" -eq 1 ] && continue
        if ! has "$num" "$known_nums"; then
          emit "NEW_FLAKY_ISSUE: #$num $title"
        elif ! has "$key" "$known_keys"; then
          emit "UPDATED_FLAKY_ISSUE: #$num $title"
        fi
      done <<EOF
$flaky_issues
EOF
      if [ "$seeding" -eq 1 ]; then
        flake_baseline_seeded=1
        remember flake-seeded 1
      fi
    fi
    # else: `gh issue list` itself failed this pass (rate limit/network/auth
    # blip) — skip lane F ENTIRELY for this pass, do not touch
    # flake_baseline_seeded/seen_flake. A failure must never be silently
    # coerced into "zero open issues": doing so before the baseline is seeded
    # would mark it seeded with an empty set, so a LATER successful pass would
    # see every pre-existing open issue as unseen and misreport it as
    # NEW_FLAKY_ISSUE (the exact recovery-path false positive this guard
    # exists to prevent).
  fi

  # ---- lane G: main commits that change shared infrastructure -------------
  # Worktree sessions run the skills, hooks, workflows, changeset config and
  # lockfile of their own checkout, so such a change on main does not reach a
  # running worktree until it merges main. Report each such commit with the
  # worktrees that do not contain it yet. The cursor (`infra-base`, last line
  # wins) starts at the current main head, so history before the first pass is
  # never reported; a main that no longer contains the cursor (reset)
  # re-baselines silently.
  mainhead="$(git -C "$ROOT" rev-parse main 2>/dev/null)"
  if [ -n "$mainhead" ]; then
    if [ -z "$infra_base" ] || ! git -C "$ROOT" merge-base --is-ancestor "$infra_base" "$mainhead" 2>/dev/null; then
      infra_base="$mainhead"; remember infra-base "$mainhead"
    elif [ "$infra_base" != "$mainhead" ]; then
      while read -r sha; do
        [ -n "$sha" ] || continue
        areas="$(git -C "$ROOT" show --name-only --format= "$sha" 2>/dev/null | infra_areas)"
        [ -n "$areas" ] || continue
        behind=""
        while read -r wt; do
          [ -n "$wt" ] && [ "$wt" != "$ROOT" ] || continue
          git -C "$wt" merge-base --is-ancestor "$sha" HEAD 2>/dev/null && continue
          branch="$(git -C "$wt" symbolic-ref --quiet --short HEAD 2>/dev/null || true)"
          # A line's integration checkout takes main in through integrate-worktree's forward merge, not a role.
          [ -n "$branch" ] && "${LINE_HELPER[@]}" is-line "$branch" && continue
          line="main"
          [ -n "$branch" ] && line="$("${LINE_HELPER[@]}" line "$branch" 2>/dev/null || echo main)"
          id="$(basename "$wt")"; id="${id#crowi-}"
          [ "$line" = "main" ] || id="$id@$line"
          behind="$behind $id"
        done <<WORKTREES
$(git -C "$ROOT" worktree list --porcelain 2>/dev/null | sed -n 's/^worktree //p')
WORKTREES
        [ -n "$behind" ] && emit "MAIN_INFRA_CHANGED: ${sha:0:9} [$areas] ->$behind"
      done <<COMMITS
$(git -C "$ROOT" rev-list --reverse "$infra_base..$mainhead" 2>/dev/null)
COMMITS
      infra_base="$mainhead"; remember infra-base "$mainhead"
    fi
  fi

  # ---- lane H: time to look at the team wiki backlog ----------------------
  # Once a day, and whenever the set of active implementation worktrees drops
  # below the implementation limit (task-state.sh slots) with no kickoff chain queued. The slot key is
  # the sorted set of active task ids, so the same free state is reported
  # once, not on every pass. Which backlog pages are new or changed is the
  # model's job (.feature-state/backlog-reviewed.json); this only says when.
  today="${ORCH_TODAY:-$(date +%F)}"
  key="daily:$today"
  has "$key" "$seen_backlog" || { emit "BACKLOG_REVIEW_DUE: daily $today"; seen_backlog="$seen_backlog $key"; remember backlog "$key"; }
  if [ ! -f "$ROOT/.feature-state/kickoff-chain.json" ]; then
    # task-state.sh slots is the one count of running implementation
    # worktrees (the same one crowi-kickoff checks before starting another).
    # Its first line is "FREE <n>/<limit>" or "FULL <n>/<limit>", then the
    # active ids.
    # Any other exit is a failure to count, and says nothing about slots.
    slots_out="$("${TASK_STATE[@]}" slots -C "$ROOT" 2>/dev/null)"
    case "$?" in
      0 | 3)
        n="$(printf '%s\n' "$slots_out" | sed -n '1s#^[A-Z]* \([0-9]*\)/.*#\1#p')"
        limit="$(printf '%s\n' "$slots_out" | sed -n '1s#^[A-Z]* [0-9]*/\([0-9]*\)$#\1#p')"
        active="$(printf '%s\n' "$slots_out" | sed 1d | tr '\n' ' ')"
        ;;
      *) n="" limit="" ;;
    esac
    if [ -n "$n" ] && [ -n "$limit" ] && [ "$n" -lt "$limit" ]; then
      key="slot:$(echo $active | tr ' ' '\n' | sort | paste -sd, -)"
      has "$key" "$seen_backlog" || { emit "BACKLOG_REVIEW_DUE: slot-free ($n/$limit active)"; seen_backlog="$seen_backlog $key"; remember backlog "$key"; }
    fi
  fi

  [ "$ONCE" = 1 ] && exit 0
  [ "$UNTIL_EVENT" = 1 ] && [ "$emitted" = 1 ] && exit 0
  pass=$((pass + 1))
  sleep "$INTERVAL"
done
