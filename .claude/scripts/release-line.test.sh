#!/usr/bin/env bash
# release-line.test.sh — tests for release-line.sh (which line a branch
# belongs to, where that line is integrated, its write lock and its drift
# from main) and for the line-aware tables status.sh prints from it.
#
# Builds a throwaway repository with a main worktree, a dev-2.1 integration
# worktree and feature worktrees on each line; never touches the real
# repository. Run directly, or through `pnpm test:scripts:sh`:
#   bash .claude/scripts/release-line.test.sh
set -u

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=.claude/scripts/git-test-env.sh
source "$HERE/git-test-env.sh"
HELPER="$HERE/release-line.sh"
STATUS="$HERE/status.sh"

for c in git jq awk sed mktemp; do
  command -v "$c" >/dev/null 2>&1 || { echo "SKIP: required tool not found: $c"; exit 0; }
done

PASS=0
FAIL=0
ok() { PASS=$((PASS + 1)); echo "  ok   - $1"; }
fail() { FAIL=$((FAIL + 1)); echo "  FAIL - $1"; }
section() { echo; echo "== $1 =="; }

# expect <description> <expected> <actual>
expect() {
  if [ "$2" = "$3" ]; then ok "$1"; else fail "$1 (expected '$2', got '$3')"; fi
}

WORK="$(mktemp -d)"
WORK="$(cd "$WORK" && pwd -P)" # macOS /var -> /private/var
cleanup() { rm -rf "$WORK"; }
trap cleanup EXIT

ROOT="$WORK/crowi"
commit() {
  git -C "$1" -c user.email="test@example.invalid" -c user.name="release-line test" \
    commit -q --allow-empty -m "$2"
}

mkdir -p "$ROOT/.feature-state/tasks" "$ROOT/.feature-state/specs"
git -C "$ROOT" init -q -b main
commit "$ROOT" "init"

rl() { bash "$HELPER" -C "$ROOT" "$@"; }

# ---------------------------------------------------------------------------
section "before the dev-2.1 branch exists"
expect "a branch without crowiLine belongs to main" "main" "$(rl line some/impl)"
rl held some/impl; expect "a branch without crowiHold is not held" "1" "$?"
git -C "$ROOT" config branch.parked/impl.crowiHold true
rl held parked/impl; expect "a branch with crowiHold=true is held" "0" "$?"
expect "the current branch is the default" "main" "$(rl line)"
expect "main's checkout is the main worktree" "$ROOT" "$(rl checkout main)"
expect "main's lock is main-write.lock" "$ROOT/.feature-state/main-write.lock" "$(rl lock main)"
expect "dev-2.1's lock lives in the main worktree's .feature-state" "$ROOT/.feature-state/dev-2.1-write.lock" "$(rl lock dev-2.1)"
expect "dev-2.1 is expected next to the main worktree" "$WORK/crowi-dev-2.1" "$(rl expected-checkout dev-2.1)"
expect "the known lines are main and dev-2.1 to dev-2.6" "main dev-2.1 dev-2.2 dev-2.3 dev-2.4 dev-2.5 dev-2.6" "$(rl lines | tr '\n' ' ' | sed 's/ $//')"
expect "dev-2.3's lock lives in the main worktree's .feature-state" "$ROOT/.feature-state/dev-2.3-write.lock" "$(rl lock dev-2.3)"
out="$(rl checkout dev-2.1 2>/dev/null)"; st=$?
expect "a missing dev-2.1 checkout exits 3" "3" "$st"
expect "a missing dev-2.1 checkout prints nothing on stdout" "" "$out"
rl drift dev-2.1 >/dev/null 2>&1; st=$?
expect "drift of a branch that does not exist exits 3" "3" "$st"
rl lock 2.2 >/dev/null 2>&1; st=$?
expect "an unknown line is rejected" "2" "$st"
rl is-line dev-2.1 && ok "dev-2.1 is a line" || fail "dev-2.1 should be a line"
rl is-line main && ok "main is a line" || fail "main should be a line"
rl is-line feature-x/impl && fail "a feature branch should not be a line" || ok "a feature branch is not a line"

# ---------------------------------------------------------------------------
section "spec front matter"
SPEC="$ROOT/.feature-state/specs/feature-x.md"
printf -- '---\nid: feature-x\nrelease_line: dev-2.1\n---\nrelease_line: main\n' >"$SPEC"
expect "release_line in the front matter is read" "dev-2.1" "$(rl spec "$SPEC")"
printf -- '---\nid: feature-x\nrelease_line: "main"\n---\n' >"$SPEC"
expect "a quoted value is read" "main" "$(rl spec "$SPEC")"
printf -- '---\nid: feature-x\n---\nrelease_line: dev-2.1\n' >"$SPEC"
expect "release_line outside the front matter is ignored (default main)" "main" "$(rl spec "$SPEC")"
printf -- '---\nrelease_line: dev-3\n---\n' >"$SPEC"
rl spec "$SPEC" >/dev/null 2>&1; st=$?
expect "an unknown release_line is rejected" "2" "$st"
rm -f "$SPEC"

# ---------------------------------------------------------------------------
section "with a dev-2.1 integration worktree and feature worktrees"
git -C "$ROOT" worktree add -q -b dev-2.1 "$WORK/crowi-dev-2.1" main
commit "$WORK/crowi-dev-2.1" "2.1 work"
git -C "$ROOT" worktree add -q -b feat-next/impl "$WORK/crowi-feat-next" dev-2.1
git -C "$ROOT" config branch.feat-next/impl.crowiLine dev-2.1
commit "$WORK/crowi-feat-next" "next feature"
git -C "$ROOT" worktree add -q -b fix-now/impl "$WORK/crowi-fix-now" main
commit "$WORK/crowi-fix-now" "a fix"
commit "$ROOT" "main fix 1"
commit "$ROOT" "main fix 2"

expect "dev-2.1's checkout is found by its branch" "$WORK/crowi-dev-2.1" "$(rl checkout dev-2.1)"
expect "a branch recorded on dev-2.1 belongs to dev-2.1" "dev-2.1" "$(rl line feat-next/impl)"
expect "the line is read from inside the feature worktree too" "dev-2.1" "$(bash "$HELPER" -C "$WORK/crowi-feat-next" line)"
expect "a fix branch belongs to main" "main" "$(rl line fix-now/impl)"
expect "the main checkout is still the main worktree from a linked one" "$ROOT" "$(bash "$HELPER" -C "$WORK/crowi-feat-next" checkout main)"
expect "drift counts dev-2.1's unpushed commits and main's unmerged ones" "unpushed=2 behind_main=2" "$(rl drift dev-2.1)"
git -C "$ROOT" config branch.bad/impl.crowiLine dev-9
rl line bad/impl >/dev/null 2>&1; st=$?
expect "an unknown crowiLine value is rejected" "2" "$st"
git -C "$ROOT" config --unset branch.bad/impl.crowiLine

git -C "$WORK/crowi-dev-2.1" -c user.email="test@example.invalid" -c user.name="release-line test" \
  merge -q --no-edit main >/dev/null
expect "after merging main into dev-2.1 nothing is behind" "unpushed=5 behind_main=0" "$(rl drift dev-2.1)"

# ---------------------------------------------------------------------------
section "status.sh"
OUT="$(STATUS_ROOT="$ROOT" bash "$STATUS" --no-remote 2>&1)"
echo "$OUT" | grep -q '^| dev-2.1 | [0-9a-f]* | 5 | 0 | '"$WORK"'/crowi-dev-2.1 |$' \
  && ok "the release lines table shows dev-2.1's drift and checkout" \
  || fail "release lines row for dev-2.1 missing or wrong: $OUT"
echo "$OUT" | grep -q '^| feat-next | feat-next/impl | dev-2.1 | 1 | 3 | - | no | ' \
  && ok "a dev-2.1 feature is measured against dev-2.1" \
  || fail "feat-next row should read line dev-2.1, 1 ahead, 3 behind (main took in through the merge commit): $OUT"
echo "$OUT" | grep -q '^| fix-now | fix-now/impl | main | 1 | 2 | - | no | ' \
  && ok "a main feature is measured against main as before" \
  || fail "fix-now row should read line main, 1 ahead, 2 behind: $OUT"
echo "$OUT" | grep -q '^| dev-2.1 | dev-2.1 |' \
  && fail "the dev-2.1 integration checkout was listed as a feature worktree" \
  || ok "the dev-2.1 integration checkout is not listed as a feature worktree"

# ---------------------------------------------------------------------------
section "rc-line, base and of-version"
rc="$(rl rc-line)"; st=$?
expect "rc-line succeeds" "0" "$st"
case " $(rl lines | tr '\n' ' ')" in
  *" $rc "*) [ "$rc" != "main" ] && ok "RC_LINE is a known line other than main" || fail "RC_LINE must not be main" ;;
  *) [ -z "$rc" ] && ok "RC_LINE is empty (main is still in pre mode)" || fail "RC_LINE '$rc' is not a known line" ;;
esac
expect "base dev-2.1 is 2.1.0" "2.1.0" "$(rl base dev-2.1)"
expect "base dev-2.3 is 2.3.0" "2.3.0" "$(rl base dev-2.3)"
expect "base dev-2.5 is 2.5.0" "2.5.0" "$(rl base dev-2.5)"
expect "base dev-2.6 is 2.6.0" "2.6.0" "$(rl base dev-2.6)"
rl base main >/dev/null 2>&1; expect "base main exits 2" "2" "$?"
rl base dev-9.9 >/dev/null 2>&1; expect "base of an unknown line exits 2" "2" "$?"
rl base >/dev/null 2>&1; expect "base without a line exits 2" "2" "$?"
of() { rl of-version "$1" 2>/dev/null; }
expect "of-version v2.0.0-alpha.32 is main" "main" "$(of v2.0.0-alpha.32)"
expect "of-version 2.0.0-rc.36 is main" "main" "$(of 2.0.0-rc.36)"
expect "of-version v2.0.1 is main" "main" "$(of v2.0.1)"
expect "of-version v2.1.0-rc.0 is dev-2.1" "dev-2.1" "$(of v2.1.0-rc.0)"
expect "of-version 2.2.0-rc.3 is dev-2.2" "dev-2.2" "$(of 2.2.0-rc.3)"
rl of-version v2.9.0-rc.1 >/dev/null 2>&1; expect "of-version of an unknown minor exits 2" "2" "$?"
rl of-version nonsense >/dev/null 2>&1; expect "of-version of a non-version exits 2" "2" "$?"

echo
echo "release-line: $PASS passed, $FAIL failed"
[ "$FAIL" -eq 0 ]
