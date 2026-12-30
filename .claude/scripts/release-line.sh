#!/usr/bin/env bash
# release-line.sh — the one place that knows which release line a branch
# belongs to and where that line is integrated. Every skill and script that
# would otherwise hard-code `main` (ranges, the integration checkout, the
# write lock) asks this helper instead.
#
# A line is a long-lived integration branch: `main` (the current release),
# `dev-2.1` (the next minor), `dev-2.2` (Discord sign-in, role sync and data
# import), `dev-2.3` (the iOS app's minor), `dev-2.4` (two-factor
# authentication and passkeys), `dev-2.5` (feeds) or `dev-2.6` (a local
# reference kept from building data import). A worktree branch records its
# line in
# `branch.<branch>.crowiLine` (set by crowi-kickoff from the spec's
# `release_line:` front matter); a branch without it belongs to `main`.
#
# The repository is the one containing the current directory, or the one
# given with `-C <dir>`; never the one this script happens to live in, so
# fixture repositories in tests are queried, not the real one.
#
# Usage: release-line.sh [-C <dir>] <command> [args]
#   lines                 known lines, one per line
#   is-line <branch>      exit 0 when <branch> is a line branch itself
#   line [<branch>]       the line of <branch> (default: the current branch)
#   spec <spec.md>        the `release_line:` of a spec (default: main)
#   checkout <line>       absolute path of the worktree that has <line>
#                         checked out (main: the main worktree). Exit 3 and
#                         print nothing when no worktree has it; the
#                         expected path is named on stderr.
#   expected-checkout <line>
#                         where that worktree is expected to live
#   lock <line>           absolute path of the line's write lock (always in
#                         the main worktree's .feature-state)
#   held <branch>         exit 0 when <branch> is parked on purpose
#                         (`branch.<branch>.crowiHold` is true): finished
#                         work that waits for a release before it is merged,
#                         so the watcher does not report it as stalled
#   drift <line>          `unpushed=<N> behind_main=<M>`: commits on <line>
#                         that no origin ref contains, and main commits not
#                         yet merged into <line>. Exit 3 when the branch is
#                         absent.
#   rc-line               the one line that publishes release candidates
#                         (`RC_LINE`), or an empty line while main itself is
#                         still in pre mode before its first stable release
#   base <line>           the first version of <line> (`dev-2.1` -> `2.1.0`).
#                         Exit 2 for main, an unknown line or a line whose
#                         name is not `dev-<major>.<minor>`
#   of-version <version|tag>
#                         the branch that publishes <version>: main for a
#                         stable version and for the 2.0.0 prereleases, else
#                         the `dev-<major>.<minor>` line (exit 2 when that
#                         line is not known)
#
# Exit: 0 ok, 2 usage or unknown line, 3 the line's branch or checkout is
# absent.
set -u

KNOWN_LINES="main dev-2.1 dev-2.2 dev-2.3 dev-2.4 dev-2.5 dev-2.6"

# The line that publishes release candidates. Empty means main is still in
# pre mode before its first stable release. Once non-empty it is never emptied
# again; the next minor's stable release moves it to the following line (that
# line must be in KNOWN_LINES first). Release and CI read this value from
# origin/main, so a stale copy on a line never decides what is published.
RC_LINE="dev-2.1"

usage() {
  awk '/^# Usage:/ { on = 1 } /^# Exit:/ { on = 0 } on { sub(/^# ?/, ""); print }' "${BASH_SOURCE[0]}" >&2
  exit 2
}

REPO="."
if [ "${1:-}" = "-C" ]; then
  [ "$#" -ge 2 ] || usage
  REPO="$2"
  shift 2
fi
[ "$#" -ge 1 ] || usage
cmd="$1"
shift

g() { git -C "$REPO" "$@"; }

main_root() {
  g worktree list --porcelain 2>/dev/null | sed -n '1s/^worktree //p'
}

expected_checkout() {
  local root
  root="$(main_root)"
  [ -n "$root" ] || { echo "release-line.sh: not inside a git repository" >&2; exit 2; }
  if [ "$1" = "main" ]; then
    echo "$root"
  else
    echo "$(dirname "$root")/$(basename "$root")-$1"
  fi
}

known() {
  case " $KNOWN_LINES " in *" $1 "*) return 0 ;; *) return 1 ;; esac
}

require_known() {
  known "$1" && return 0
  echo "release-line.sh: unknown release line: '$1' (known: $KNOWN_LINES)" >&2
  exit 2
}

# The worktree whose checked-out branch is refs/heads/<branch>.
worktree_of_branch() {
  g worktree list --porcelain 2>/dev/null | awk -v ref="refs/heads/$1" '
    /^worktree / { wt = substr($0, 10) }
    $0 == "branch " ref { print wt; exit }'
}

line_of() {
  local branch="$1" value
  value="$(g config --get "branch.$branch.crowiLine" 2>/dev/null || true)"
  [ -n "$value" ] || value="main"
  require_known "$value"
  echo "$value"
}

case "$cmd" in
  held)
    [ $# -eq 1 ] || usage
    [ "$(g config --get --type=bool "branch.$1.crowiHold" 2>/dev/null || true)" = "true" ]
    exit $?
    ;;
  lines)
    for l in $KNOWN_LINES; do echo "$l"; done
    ;;
  is-line)
    [ "$#" -eq 1 ] || usage
    known "$1"
    ;;
  line)
    [ "$#" -le 1 ] || usage
    branch="${1:-}"
    if [ -z "$branch" ]; then
      branch="$(g symbolic-ref --quiet --short HEAD 2>/dev/null)" || {
        echo "release-line.sh: HEAD is detached; name the branch" >&2
        exit 2
      }
    fi
    line_of "$branch"
    ;;
  spec)
    [ "$#" -eq 1 ] || usage
    [ -f "$1" ] || { echo "release-line.sh: no such spec: $1" >&2; exit 2; }
    value="$(awk 'NR == 1 && $0 != "---" { exit } NR > 1 && $0 == "---" { exit }
      NR > 1 { i = index($0, ":"); if (i && substr($0, 1, i - 1) == "release_line") { v = substr($0, i + 1); sub(/^[ \t]+/, "", v); sub(/[ \t]+$/, "", v); gsub(/^["'\'']|["'\'']$/, "", v); print v; exit } }' "$1")"
    [ -n "$value" ] || value="main"
    require_known "$value"
    echo "$value"
    ;;
  checkout)
    [ "$#" -eq 1 ] || usage
    require_known "$1"
    if [ "$1" = "main" ]; then
      root="$(main_root)"
      [ -n "$root" ] || { echo "release-line.sh: not inside a git repository" >&2; exit 2; }
      echo "$root"
      exit 0
    fi
    wt="$(worktree_of_branch "$1")"
    if [ -z "$wt" ]; then
      echo "release-line.sh: no worktree has $1 checked out (expected at $(expected_checkout "$1"))" >&2
      exit 3
    fi
    echo "$wt"
    ;;
  expected-checkout)
    [ "$#" -eq 1 ] || usage
    require_known "$1"
    expected_checkout "$1"
    ;;
  lock)
    [ "$#" -eq 1 ] || usage
    require_known "$1"
    root="$(main_root)"
    [ -n "$root" ] || { echo "release-line.sh: not inside a git repository" >&2; exit 2; }
    echo "$root/.feature-state/$1-write.lock"
    ;;
  drift)
    [ "$#" -eq 1 ] || usage
    require_known "$1"
    g rev-parse -q --verify "refs/heads/$1" >/dev/null 2>&1 || {
      echo "release-line.sh: branch $1 does not exist" >&2
      exit 3
    }
    unpushed="$(g rev-list --count "refs/heads/$1" --not --remotes=origin 2>/dev/null || echo '?')"
    behind="$(g rev-list --count "refs/heads/$1..refs/heads/main" 2>/dev/null || echo '?')"
    echo "unpushed=$unpushed behind_main=$behind"
    ;;
  rc-line)
    [ "$#" -eq 0 ] || usage
    if [ -n "$RC_LINE" ]; then
      require_known "$RC_LINE"
      if [ "$RC_LINE" = "main" ]; then
        echo "release-line.sh: RC_LINE must not be main" >&2
        exit 2
      fi
    fi
    echo "$RC_LINE"
    ;;
  base)
    [ "$#" -eq 1 ] || usage
    require_known "$1"
    if ! printf '%s' "$1" | grep -Eq '^dev-[0-9]+\.[0-9]+$'; then
      echo "release-line.sh: '$1' has no base version (not dev-<major>.<minor>)" >&2
      exit 2
    fi
    echo "${1#dev-}.0"
    ;;
  of-version)
    [ "$#" -eq 1 ] || usage
    version="${1#v}"
    if ! printf '%s' "$version" | grep -Eq '^[0-9]+\.[0-9]+\.[0-9]+(-[0-9A-Za-z.-]+)?$'; then
      echo "release-line.sh: not a version: '$1'" >&2
      exit 2
    fi
    case "$version" in
      *-*)
        core="${version%%-*}"
        if [ "$core" = "2.0.0" ]; then
          echo main
        else
          line="dev-${core%.*}"
          require_known "$line"
          echo "$line"
        fi
        ;;
      *) echo main ;;
    esac
    ;;
  *)
    usage
    ;;
esac
