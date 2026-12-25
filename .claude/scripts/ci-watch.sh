#!/usr/bin/env bash
# ci-watch.sh — wait for every GitHub Actions run of one pushed commit and
# report how each ended. Meant to run as a background Bash command right after
# a push, so the session is woken once, when CI has an answer.
#
# Runs are looked up by the FULL commit SHA: the API matches only the
# 40-character form and returns nothing for an abbreviated one, which a
# hand-written poll loop then waits on forever. Finding no run at all within
# CI_WATCH_APPEAR_TIMEOUT is therefore an error, never a reason to keep waiting.
#
# Each poll is one API request that covers every run of the commit. Many
# sessions watch at once and share one account's 5,000 requests an hour, so do
# not go back to `gh run watch`, which polls every run on its own.
#
# Output: one line per run the push led to, `<workflow> <conclusion> <run id>`.
# Exit:   0 every run succeeded (or was skipped)
#         1 at least one run failed / was cancelled
#         2 no answer about CI: no run appeared, the ref does not resolve, or
#           GitHub could not be read (reason on stderr). Not a CI failure.
#
# At the API rate limit it waits for the reset and goes on.
#
# A run chained by workflow_run carries the head of the default branch, not the
# watched commit. After a push to a release line, look for its Docker run with
# `gh run list --workflow Docker`; it is never listed here.
#
# Usage: ci-watch.sh [<ref>]          (default HEAD)
# Env:   CI_WATCH_APPEAR_TIMEOUT (seconds to wait for runs to appear, default 600)
#        CI_WATCH_SETTLE (seconds the finished runs must stay the same before
#        reporting, so a workflow that starts late — e.g. one chained by
#        workflow_run — is not missed; default 90)
#        CI_WATCH_INTERVAL (poll interval in seconds, default 60)
#        CI_WATCH_MAX_ERRORS (failed reads in a row before giving up, default 10)
set -u

ref="${1:-HEAD}"
sha="$(git rev-parse --verify --quiet "${ref}^{commit}")" || {
  echo "ci-watch: cannot resolve ${ref} to a commit" >&2
  exit 2
}
appear_timeout="${CI_WATCH_APPEAR_TIMEOUT:-600}"
settle="${CI_WATCH_SETTLE:-90}"
interval="${CI_WATCH_INTERVAL:-60}"
max_errors="${CI_WATCH_MAX_ERRORS:-10}"

err="$(mktemp)"
trap 'rm -f "$err"' EXIT

# Left out: runs a comment, a review or a timer started on this commit, and a
# cancelled run that a newer run of the same workflow replaced (concurrency).
runs_filter='[.workflow_runs[] | select(.event | IN("issues", "issue_comment", "pull_request_review",
    "pull_request_review_comment", "schedule") | not)] as $all
  | $all[] | . as $run
  | select(($run.conclusion == "cancelled"
      and any($all[]; .path == $run.path and .event == $run.event and .id > $run.id)) | not)
  | "\(.id) \(.status) \(.conclusion // "-") \(.name)"'

# Prints `<id> <status> <conclusion> <workflow>` per run, sorted. Returns only
# after a successful read; exits 2 when GitHub cannot be read.
read_runs() {
  local out errors=0 reset wait
  while :; do
    # -i puts the response headers, then an empty line, before the body.
    if out="$(gh api -i "repos/{owner}/{repo}/actions/runs?head_sha=${sha}&per_page=100" \
      --jq "$runs_filter" 2>"$err")"; then
      printf '%s\n' "$out" | tr -d '\r' | awk 'body && NF { print } /^$/ { body = 1 }' | sort -n
      return 0
    fi
    if grep -qi 'rate limit' "$err"; then
      wait=120 # a secondary limit names no reset
      # Taken from the refused response: `gh api rate_limit` was seen reporting
      # thousands of requests left while every other call was refused.
      reset="$(printf '%s\n' "$out" | tr -d '\r' | awk 'tolower($1) == "x-ratelimit-remaining:" { left = $2 }
        tolower($1) == "x-ratelimit-reset:" { at = $2 } END { if (left == "0") print at }')"
      case "$reset" in
        '' | *[!0-9]*) ;;
        *) wait=$((reset - $(date +%s))); [ "$wait" -lt 0 ] && wait=0
           wait=$((wait + 5 + RANDOM % 60)) ;; # not every watcher at the same second
      esac
      echo "ci-watch: GitHub API rate limit, reading again in ${wait}s" >&2
      sleep "$wait"
      continue
    fi
    errors=$((errors + 1))
    if [ "$errors" -ge "$max_errors" ]; then
      echo "ci-watch: cannot read the runs of ${sha}, CI result unknown: $(tr '\n' ' ' <"$err" | cut -c1-300)" >&2
      return 2
    fi
    sleep "$interval"
  done
}

waited=0
stable=0
last=""
while :; do
  runs="$(read_runs)" || exit 2
  if [ -z "$runs" ]; then
    if [ "$waited" -ge "$appear_timeout" ]; then
      echo "ci-watch: no workflow run appeared for ${sha} within ${appear_timeout}s" >&2
      exit 2
    fi
    waited=$((waited + interval))
  elif printf '%s\n' "$runs" | awk '$2 != "completed" { found = 1 } END { exit !found }'; then
    stable=0
  elif [ "$runs" != "$last" ]; then
    stable=0
  else
    stable=$((stable + interval))
    [ "$stable" -ge "$settle" ] && break
  fi
  last="$runs"
  sleep "$interval"
done

status=0
while read -r id _ conclusion name; do
  echo "$name $conclusion $id"
  case "$conclusion" in
    success | skipped | neutral) ;;
    *) status=1 ;;
  esac
done <<EOF
$runs
EOF
exit "$status"
