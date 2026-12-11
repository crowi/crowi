#!/usr/bin/env bash
# status.sh — one read-only snapshot of where work stands, as markdown tables:
# main (unpushed commits), the release lines other than main (unpushed
# commits, main commits not merged in yet), each worktree (its line,
# ahead/behind that line, task status, whether its branch is already in its
# line), every spec's status, and the latest release with its team wiki
# record. Run it before answering "did we already do X?" instead of
# reconstructing the answer from memory.
#
# Usage: status.sh [--no-remote]
#          --no-remote: skip the gh / wiki lookups (offline, faster)
# Env:   STATUS_ROOT (override the repo root; test-only, see release-line.test.sh)
set -u

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# The main worktree is the first entry of `git worktree list`, whichever
# checkout this copy of the script runs from.
ROOT="${STATUS_ROOT:-$(git -C "$HERE" worktree list --porcelain | sed -n '1s/^worktree //p')}"
LINE_HELPER=(bash "$HERE/release-line.sh" -C "$ROOT")
TASKS="$ROOT/.feature-state/tasks"
SPECS="$ROOT/.feature-state/specs"
REMOTE=1
[ "${1:-}" = "--no-remote" ] && REMOTE=0

cd "$ROOT" || exit 1

# frontmatter_field <file> <key> — value of a top-level key in the leading
# `---` block, empty when absent.
frontmatter_field() {
  awk -v k="$2" 'NR == 1 && $0 != "---" { exit } NR > 1 && $0 == "---" { exit }
    NR > 1 { i = index($0, ":"); if (i && substr($0, 1, i - 1) == k) { v = substr($0, i + 1); sub(/^ +/, "", v); print v; exit } }' "$1"
}

echo "## main"
echo
head="$(git rev-parse --short main)"
unpushed="$(git rev-list --count origin/main..main 2>/dev/null || echo '?')"
dirty="clean"
[ -n "$(git status --porcelain 2>/dev/null)" ] && dirty="dirty"
echo "| head | unpushed | working tree |"
echo "|---|---|---|"
echo "| $head | $unpushed | $dirty |"
if [ "$unpushed" != "0" ] && [ "$unpushed" != "?" ]; then
  echo
  git log --oneline origin/main..main | sed 's/^/- /'
fi


# Lines other than main, only once their branch exists.
lines_shown=0
for line in $("${LINE_HELPER[@]}" lines); do
  [ "$line" = "main" ] && continue
  drift="$("${LINE_HELPER[@]}" drift "$line" 2>/dev/null)" || continue
  if [ "$lines_shown" = 0 ]; then
    echo
    echo "## release lines"
    echo
    echo "| line | head | unpushed | main not merged in | checkout |"
    echo "|---|---|---|---|---|"
    lines_shown=1
  fi
  unpushed="${drift#unpushed=}"; unpushed="${unpushed%% *}"
  behind="${drift##*behind_main=}"
  checkout="$("${LINE_HELPER[@]}" checkout "$line" 2>/dev/null || echo "none (expected $("${LINE_HELPER[@]}" expected-checkout "$line"))")"
  echo "| $line | $(git rev-parse --short "refs/heads/$line") | $unpushed | $behind | $checkout |"
done

echo
echo "## worktrees"
echo
echo "| id | branch | line | ahead | behind | task | in line | last commit |"
echo "|---|---|---|---|---|---|---|---|"
git worktree list --porcelain | sed -n 's/^worktree //p' | while read -r wt; do
  [ "$wt" = "$ROOT" ] && continue
  branch="$(git -C "$wt" rev-parse --abbrev-ref HEAD 2>/dev/null || echo '?')"
  # A line's own integration checkout is listed under "release lines".
  "${LINE_HELPER[@]}" is-line "$branch" && continue
  id="$(basename "$wt")"; id="${id#crowi-}"
  line="$("${LINE_HELPER[@]}" line "$branch" 2>/dev/null || echo '?')"
  ahead="$(git -C "$wt" rev-list --count "$line..HEAD" 2>/dev/null || echo '?')"
  behind="$(git -C "$wt" rev-list --count "HEAD..$line" 2>/dev/null || echo '?')"
  task="-"
  [ -f "$TASKS/$id.json" ] && task="$(jq -r '.status // "-"' "$TASKS/$id.json" 2>/dev/null)"
  merged="no"
  git merge-base --is-ancestor "$(git -C "$wt" rev-parse HEAD)" "$line" 2>/dev/null && merged="yes"
  last="$(git -C "$wt" log -1 --format=%cr 2>/dev/null)"
  echo "| $id | $branch | $line | $ahead | $behind | $task | $merged | $last |"
done

echo
echo "## specs"
echo
echo "| id | status | ready | task |"
echo "|---|---|---|---|"
for f in "$SPECS"/*.md; do
  [ -f "$f" ] || continue
  id="$(basename "$f" .md)"
  # Some specs append a note to the status; the table keeps the first word.
  status="$(frontmatter_field "$f" status | sed 's/[ （(].*//')"
  ready="$(frontmatter_field "$f" implementation_ready)"
  task="-"
  [ -f "$TASKS/$id.json" ] && task="$(jq -r '.status // "-"' "$TASKS/$id.json" 2>/dev/null)"
  echo "| $id | ${status:--} | ${ready:--} | $task |"
done

echo
echo "## release"
echo
tag="$(git describe --tags --abbrev=0 --match 'v*' main 2>/dev/null)"
if [ -z "$tag" ]; then
  echo "no v* tag"
  exit 0
fi
date="$(git log -1 --format=%cd --date=format-local:%Y-%m-%d "$tag")"
since="$(git rev-list --count "$tag..main")"
pr="-" wiki="-"
if [ "$REMOTE" = 1 ]; then
  pr="$(gh pr list --head changeset-release/main --state open --json number --jq '.[0].number // "none"' 2>/dev/null || echo '?')"
  ver="${tag#v}"
  case "$ver" in
    *-*) pre="${ver#*-}"; slug="${pre%%.*}-${pre##*.}" ;;  # 2.0.0-rc.2 -> rc-2
    *) slug="${ver//./-}" ;;                               # 2.0.1 -> 2-0-1
  esac
  page="/crowi/release/${date//-//}/$slug"
  # Only "Page not found" means the record is absent; any other failure
  # (network, expired login) is reported as unknown, never as missing.
  if err="$(crowi -p crowi-team-wiki get "$page" 2>&1 >/dev/null)"; then
    if index="$(crowi -p crowi-team-wiki get /crowi/release/ 2>/dev/null)"; then
      if printf '%s\n' "$index" | grep -q "^| \[$tag\]("; then
        wiki="page + index"
      else
        wiki="page only (index row missing)"
      fi
    else
      wiki="page + index unknown (lookup failed)"
    fi
  elif printf '%s' "$err" | grep -qi 'not found'; then
    wiki="missing ($page)"
  else
    wiki="unknown (lookup failed)"
  fi
fi
echo "| latest tag | date | commits since | open Version PR | wiki record |"
echo "|---|---|---|---|---|"
echo "| $tag | $date | $since | $pr | $wiki |"
