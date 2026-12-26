#!/usr/bin/env bash
# codex-run.sh — the single entry point for every `codex exec` call made from
# crowi skills (crowi-design / crowi-review / crowi-feature / orchestrate C).
# Called by thin glue agents (haiku/low) from Workflow scripts, or directly
# from a skill's Bash step.
#
# Usage (exec mode — the normal path; structured output):
#   codex-run.sh --prompt-file <path> --out <path>
#                [--schema-file <path>]   # NOTE: OpenAI strict mode — every object
#                                         # in the schema MUST set
#                                         # "additionalProperties": false and list
#                                         # every property in "required" (optional
#                                         # fields use anyOf [T, null]),
#                                         # or codex rejects it with a 400.
#                [--sandbox read-only|workspace-write]   # default: read-only
#                [--network]              # workspace-write only. Without it the
#                                         # sandbox blocks every socket: connect()
#                                         # and listen() fail with EPERM and DNS
#                                         # with ENOTFOUND (measured 2026-08-13),
#                                         # so codex cannot reach the test mongo
#                                         # (127.0.0.1:27018) and jest cannot even
#                                         # start its workers. Pass it whenever
#                                         # codex must run the suite itself.
#                [--tier astra|sol|terra|luna]           # semantic model tier:
#                                         # astra=frontier (gpt-6.3-astra, high) —
#                                         #   the most expensive model; never a
#                                         #   default. Only after a sol run failed
#                                         #   to resolve the problem (crowi-design
#                                         #   SKILL "escalation")
#                                         # sol=hardest (gpt-6.2-sol, effort high)
#                                         # terra=general (gpt-6.2-sol, medium)
#                                         # luna=simple (gpt-6-luna, low).
#                                         # Model ids live only here; callers pass
#                                         # the tier. Omit → codex config default.
#                [--model <m>] [--effort <e>]            # override tier defaults
#                [--label <s>]                           # log prefix only
#
# Usage (review mode — codex's stock reviewer; free-form text output):
#   codex-run.sh --mode review --review-target "--uncommitted"|"--base <b>"|"--commit <sha>"
#                --out <path> [--model/--effort/--label]
#   Measured on codex-cli 0.142.5: `codex exec review` REJECTS a custom PROMPT
#   when a target flag is given, and silently IGNORES --output-schema (the
#   final message stays free-form). So review mode takes NO --prompt-file and
#   NO --schema-file — any reviewer that needs custom instructions (embedded
#   AC, adversarial framing) or structured findings must use exec mode with a
#   read-only sandbox and ask codex to run `git diff`/`git status` itself.
#
# Exit code contract (the glue agent branches on this):
#   0 — success; <out> holds the result (valid JSON when --schema-file given)
#   2 — codex unavailable (not installed / auth / quota / rate-limit — fall back to Claude)
#   3 — codex ran but the output is invalid (empty out / invalid JSON), or bad usage
#
# stderr of codex is always appended to <out>.stderr, stdout to <out>.log,
# so a failed run can be debugged after the fact.
#
# No built-in timeout (macOS has no GNU timeout): the caller's Bash timeout
# (600000ms) bounds the run; the glue treats a Bash-level kill as codex_unavailable.
#
# Nexus route (opt-in per machine): when ~/.config/offload-run/nexus-allow lists
# a path prefix covering the current checkout, exec mode runs with
# CODEX_HOME=~/.codex-nexus, a Codex home that goes through a model router. The
# tier then sets only the reasoning effort and the router picks the model. An
# explicit --model, review mode, or a missing file keeps the direct route. When
# the router is unavailable, the call goes on over the direct route. The route
# taken is written to <out>.stderr. When the router reports its usage limit,
# ~/.config/offload-run/nexus-limited is touched and calls skip the router for
# an hour before one tries it again.
#
# Direct guard (opt-in per machine): when ~/.config/offload-run/direct-guard is
# executable and fails, the direct route counts as unavailable (exit 2; its last
# line says why). It lets a machine stop codex at a limit of its own.
#
# Test hook: CODEX_RUN_FORCE_UNAVAILABLE=1 exits 2 immediately (E2E check of
# the Claude-fallback path without uninstalling codex).
set -u

PROMPT_FILE="" OUT="" SCHEMA_FILE="" SANDBOX="read-only" MODE="exec"
REVIEW_TARGET="" MODEL="" EFFORT="" TIER="" LABEL="codex-run" NETWORK=0

while [ $# -gt 0 ]; do
  case "$1" in
    --prompt-file)   PROMPT_FILE="$2"; shift 2 ;;
    --out)           OUT="$2"; shift 2 ;;
    --schema-file)   SCHEMA_FILE="$2"; shift 2 ;;
    --sandbox)       SANDBOX="$2"; shift 2 ;;
    --network)       NETWORK=1; shift ;;
    --mode)          MODE="$2"; shift 2 ;;
    --review-target) REVIEW_TARGET="$2"; shift 2 ;;
    --model)         MODEL="$2"; shift 2 ;;
    --effort)        EFFORT="$2"; shift 2 ;;
    --tier)          TIER="$2"; shift 2 ;;
    --label)         LABEL="$2"; shift 2 ;;
    *) echo "[$LABEL] unknown option: $1" >&2; exit 3 ;;
  esac
done

# ---- tier → (model, effort) --------------------------------------------
# Callers pass a SEMANTIC tier (astra=frontier / sol=hardest default /
# terra=general / luna=simple)
# instead of hard-coding a model id, so the actual model names live in ONE
# place — swap them here when a new codex generation ships. Each tier also
# carries a default reasoning effort (astra and sol run hard, luna runs cheap).
# Explicit --model / --effort still win over the tier defaults (escape hatch),
# and passing no --tier keeps the legacy behavior (codex config default).
# The tier names are difficulty labels, not model names: codex renames and
# re-ranks its models between generations (gpt-6.1-terra is a visual /
# computer-use model, not a general one, and the gpt-6.2 workhorse is named
# sol). Map a new generation by what each model is
# for and what it costs, as `description` in ~/.codex/models_cache.json states
# it — not by matching names, and not by `priority`, which orders the picker
# (the frontier gpt-6.3-astra is 1, the gpt-6.2 workhorse is 2). Matching names
# makes terra fail with a 400 or sol silently drop a rank.
if [ -n "$TIER" ]; then
  case "$TIER" in
    astra) TIER_MODEL="gpt-6.3-astra"; TIER_EFFORT="high" ;;
    sol)   TIER_MODEL="gpt-6.2-sol"; TIER_EFFORT="high" ;;
    terra) TIER_MODEL="gpt-6.2-sol"; TIER_EFFORT="medium" ;;
    luna)  TIER_MODEL="gpt-6-luna";  TIER_EFFORT="low" ;;
    *) echo "[$LABEL] invalid --tier: $TIER (want astra|sol|terra|luna)" >&2; exit 3 ;;
  esac
  [ -z "$MODEL" ] && MODEL="$TIER_MODEL"
  [ -z "$EFFORT" ] && EFFORT="$TIER_EFFORT"
fi

# ---- route: Nexus (the router picks the model) or direct ---------------------
ROUTE="direct"
NEXUS_HOME="${OFFLOAD_NEXUS_HOME:-$HOME/.codex-nexus}"
NEXUS_ALLOW="${OFFLOAD_NEXUS_ALLOW_FILE:-$HOME/.config/offload-run/nexus-allow}"
if [ "$MODE" = "exec" ] && [ -f "$NEXUS_ALLOW" ] && [ -f "$NEXUS_HOME/config.toml" ] && { [ -z "$MODEL" ] || [ "$MODEL" = "${TIER_MODEL:-}" ]; }; then
  here="$(pwd -P)"
  while IFS= read -r prefix || [ -n "$prefix" ]; do
    case "$prefix" in ''|'#'*) continue ;; esac
    case "$here/" in "${prefix%/}/"*) ROUTE="nexus"; break ;; esac
  done < "$NEXUS_ALLOW"
fi
NEXUS_LIMITED="${OFFLOAD_NEXUS_LIMITED_FILE:-$HOME/.config/offload-run/nexus-limited}"
if [ "$ROUTE" = "nexus" ] && [ -n "$(find "$NEXUS_LIMITED" -mmin -60 2>/dev/null)" ]; then ROUTE="direct"; fi
DIRECT_MODEL="$MODEL"
if [ "$ROUTE" = "nexus" ]; then MODEL=""; fi

case "$MODE" in exec|review) ;; *) echo "[$LABEL] invalid --mode: $MODE" >&2; exit 3 ;; esac
case "$SANDBOX" in read-only|workspace-write) ;; *) echo "[$LABEL] invalid --sandbox: $SANDBOX" >&2; exit 3 ;; esac
# The knob only exists for the workspace-write sandbox; silently accepting it
# elsewhere would hand the caller a false sense of connectivity.
if [ "$NETWORK" -eq 1 ] && [ "$SANDBOX" != "workspace-write" ]; then
  echo "[$LABEL] --network requires --sandbox workspace-write (got: $SANDBOX)" >&2
  exit 3
fi
if [ -z "$OUT" ]; then
  echo "[$LABEL] --out is required" >&2
  exit 3
fi
if [ "$MODE" = "exec" ]; then
  if [ -z "$PROMPT_FILE" ]; then
    echo "[$LABEL] --prompt-file is required in exec mode" >&2
    exit 3
  fi
  if [ ! -s "$PROMPT_FILE" ]; then
    echo "[$LABEL] prompt file missing or empty: $PROMPT_FILE" >&2
    exit 3
  fi
else
  # review mode: codex-cli rejects PROMPT alongside a target flag and ignores
  # --output-schema (measured 0.142.5) — refuse both so callers don't silently
  # lose their instructions/schema. Use exec mode instead when you need them.
  if [ -z "$REVIEW_TARGET" ]; then
    echo "[$LABEL] --review-target is required in review mode" >&2
    exit 3
  fi
  if [ -n "$PROMPT_FILE" ] || [ -n "$SCHEMA_FILE" ]; then
    echo "[$LABEL] review mode takes no --prompt-file/--schema-file (codex rejects/ignores them); use --mode exec" >&2
    exit 3
  fi
fi

# ---- preflight -------------------------------------------------------------
if [ "${CODEX_RUN_FORCE_UNAVAILABLE:-0}" = "1" ]; then
  echo "[$LABEL] forced unavailable (CODEX_RUN_FORCE_UNAVAILABLE=1)" >&2
  exit 2
fi
if ! command -v codex >/dev/null 2>&1; then
  echo "[$LABEL] codex CLI not found on PATH" >&2
  exit 2
fi

# ---- tracing labels --------------------------------------------------------
# When Codex traces to Langfuse (the tracing plugin's Stop hook reads these),
# label each call with what made it, so the weekly budget can be broken down
# by skill stage (the label), tier and caller. project/branch/agmsg use the
# same tag names as the Claude Code session traces so the two can be joined.
# Ignored when tracing is off; a value the caller already set is kept.
if [ -z "${LANGFUSE_CODEX_TAGS:-}" ]; then
  CR_TAGS="codex,codex-run,label:${LABEL//,/_}"
  [ -n "$TIER" ] && CR_TAGS="$CR_TAGS,tier:$TIER"
  [ "$ROUTE" = "nexus" ] && CR_TAGS="$CR_TAGS,route:nexus"
  # A worktree's own directory name says little; the main checkout names the repo.
  CR_COMMON="$(git rev-parse --path-format=absolute --git-common-dir 2>/dev/null)"
  if [ -n "$CR_COMMON" ]; then
    CR_TAGS="$CR_TAGS,project:$(basename "$(dirname "$CR_COMMON")")"
    CR_BRANCH="$(git branch --show-current 2>/dev/null)"
    [ -n "$CR_BRANCH" ] && CR_TAGS="$CR_TAGS,branch:${CR_BRANCH//,/_}"
  fi
  if [ -n "${CLAUDE_CODE_SESSION_ID:-}" ]; then
    CR_LOCK="$(grep -l "^${CLAUDE_CODE_SESSION_ID}\." "$HOME"/.agents/skills/agmsg/run/actas.*.session 2>/dev/null | head -1)"
    if [ -n "$CR_LOCK" ]; then
      CR_ROLE="$(basename "$CR_LOCK" .session)"; CR_ROLE="${CR_ROLE#actas.}"
      CR_TAGS="$CR_TAGS,agmsg:${CR_ROLE/__//}"
    fi
  fi
  export LANGFUSE_CODEX_TAGS="$CR_TAGS"
fi
if [ -z "${LANGFUSE_CODEX_METADATA:-}" ]; then
  LANGFUSE_CODEX_METADATA="$(CR_LABEL="$LABEL" CR_TIER="$TIER" CR_MODEL="$([ "$ROUTE" = "nexus" ] && echo nexus/auto || echo "$MODEL")" CR_EFFORT="$EFFORT" CR_MODE="$MODE" CR_ROUTE="$ROUTE" node -e '
    const e = process.env
    const m = { codex_run_label: e.CR_LABEL, tier: e.CR_TIER, model: e.CR_MODEL, effort: e.CR_EFFORT, mode: e.CR_MODE, route: e.CR_ROUTE === "nexus" ? "nexus" : undefined,
      caller_cwd: process.cwd(), claude_session_id: e.CLAUDE_CODE_SESSION_ID,
      claude_account: (e.CLAUDE_CONFIG_DIR || "").replace(/\/+$/, "").split("/").pop() || ".claude" }
    for (const k of Object.keys(m)) if (!m[k]) delete m[k]
    process.stdout.write(JSON.stringify(m))' 2>/dev/null)" && export LANGFUSE_CODEX_METADATA || unset LANGFUSE_CODEX_METADATA
fi

mkdir -p "$(dirname "$OUT")"
STDERR_FILE="$OUT.stderr"
LOG_FILE="$OUT.log"
: > "$STDERR_FILE"
: > "$LOG_FILE"
rm -f "$STDERR_FILE.nexus" "$LOG_FILE.nexus"

# ---- git inside the sandbox ------------------------------------------------
# macOS's /usr/bin/git is a shim that looks up the real binary and caches where
# it is under $TMPDIR. The read-only sandbox blocks that write, so every git
# call would start xcodebuild and take seconds. Put the real one right before
# /usr/bin, not first: the same directory holds a python3 that must not win over
# the caller's. Login shells are turned off in build_cmd, because they would
# move /usr/bin back ahead (and read the user's shell setup on every command).
DEVELOPER_ROOT="$(xcode-select -p 2>/dev/null)"
DEVELOPER_BIN="$DEVELOPER_ROOT/usr/bin"
if [ -n "$DEVELOPER_ROOT" ] && [ -x "$DEVELOPER_BIN/git" ]; then
  PATH=":$PATH:"
  PATH="${PATH/:\/usr\/bin:/:$DEVELOPER_BIN:/usr/bin:}"
  PATH="${PATH#:}"
  export PATH="${PATH%:}"
fi

# ---- command assembly ------------------------------------------------------
# review mode: `codex exec review` is sandboxed by codex itself (no -s flag),
# takes no PROMPT with a target flag, and ignores --output-schema (see header) —
# the preflight above already rejected --prompt-file/--schema-file for it.
build_cmd() {
  CMD=(codex exec)
  if [ "$MODE" = "review" ]; then
    CMD+=(review)
    # intentionally word-split: the target is a flag group like "--base main"
    # shellcheck disable=SC2206
    CMD+=($REVIEW_TARGET)
  else
    CMD+=(-s "$SANDBOX")
    [ "$NETWORK" -eq 1 ] && CMD+=(-c 'sandbox_workspace_write.network_access=true')
  fi
  CMD+=(-c allow_login_shell=false)
  [ -n "$MODEL" ] && CMD+=(-m "$MODEL")
  [ -n "$EFFORT" ] && CMD+=(-c "model_reasoning_effort=\"$EFFORT\"")
  [ -n "$SCHEMA_FILE" ] && CMD+=(--output-schema "$SCHEMA_FILE")
  CMD+=(-o "$OUT")
  if [ "$MODE" = "exec" ]; then CMD+=(-); fi
}

# Patterns that mean "codex itself is unavailable" (quota / auth / rate-limit),
# not "codex produced a bad answer". Measured against real codex-cli stderr;
# extend as new failure shapes are observed (spec §15 OQ-2). Unclassifiable
# failures fall through to exit 3 — the glue falls back to Claude either way.
# MCP-server connection noise (rmcp::transport lines carrying a third-party
# server's "invalid_token") is excluded first — it appears on every run and
# says nothing about codex's own auth/quota state (measured 2026-07-02).
# The wrapper's own attempt/route lines are excluded too: they carry paths, and
# a path may contain any of these words.
UNAVAILABLE_RE='quota|rate.?limit|429|too many requests|usage_limit|usage limit|401|unauthorized|not logged in|login required|codex login|billing'

is_unavailable() {
  grep -hviE 'rmcp::transport|^--- \[.*\] (attempt [0-9]+|route): ' "$STDERR_FILE" "$LOG_FILE" 2>/dev/null | grep -qiE "$UNAVAILABLE_RE"
}

json_valid() {
  if command -v jq >/dev/null 2>&1; then
    jq -e . "$OUT" >/dev/null 2>&1
  elif command -v node >/dev/null 2>&1; then
    node -e "JSON.parse(require('fs').readFileSync(process.argv[1],'utf8'))" "$OUT" >/dev/null 2>&1
  else
    return 0 # no validator available — accept non-empty output as-is
  fi
}

run_once() {
  local attempt=$1
  # Truncate the output BEFORE every attempt, including the first. `succeeded`
  # only checks that `$OUT` is non-empty and parses, so a file left behind by a
  # PREVIOUS invocation is indistinguishable from a fresh result whenever codex
  # exits 0 without writing one — the caller then reads a stale verdict and
  # reports it as this run's. Callers key `--out` on a stable path (the design
  # workflow uses `.reviews/codex-runs/<slug>/<lens>/out.json`), so that
  # leftover is the normal case, not an exotic one.
  : > "$OUT"
  {
    echo "--- [$LABEL] attempt $attempt: $(printf '%q ' "${CMD[@]}")"
  } >> "$STDERR_FILE"
  if [ "$MODE" = "exec" ]; then
    "${CMD[@]}" < "$PROMPT_FILE" >> "$LOG_FILE" 2>> "$STDERR_FILE"
  else
    "${CMD[@]}" < /dev/null >> "$LOG_FILE" 2>> "$STDERR_FILE"
  fi
}

# Codex sometimes answers a review at once with an empty list, without opening a
# file. That reads exactly like a clean review, so an empty top-level `findings`
# counts only when a command of this attempt succeeded, as codex logs it. A
# `verdict` with `blocking` judges documents the prompt only names, so it needs a
# command whatever it says: "could not check" is as unread as "OK".
# Exit 1 counts as read: `diff` answers a difference with it.
unread_review() {
  [ "$MODE" = "exec" ] && [ "$RC" -eq 0 ] && [ -s "$OUT" ] || return 1
  node -e 'const r = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8"))
    const noFindings = Array.isArray(r?.findings) && r.findings.length === 0
    const judgedDocument = typeof r?.verdict === "string" && Array.isArray(r?.blocking)
    process.exit(noFindings || judgedDocument ? 0 : 1)' "$OUT" 2>/dev/null || return 1
  ! awk '/^--- \[.*\] attempt /{ ran = 0 } /^ (succeeded|exited 1) in [0-9]+m?s/{ ran = 1 } END { exit !ran }' "$STDERR_FILE"
}

succeeded() {
  [ "$RC" -eq 0 ] && [ -s "$OUT" ] || return 1
  if [ -n "$SCHEMA_FILE" ]; then json_valid || return 1; fi
  ! unread_review
}

# ---- run (with a single retry) ---------------------------------------------
# The router's own failure is not the result of this call: the direct route
# follows. Its message must not read like one, because callers act on the text.
report_unavailable() {
  if [ "$ROUTE" = "nexus" ]; then
    echo "[$LABEL] router unavailable; still running over the direct route, wait for the exit code" >&2
  else
    echo "[$LABEL] codex unavailable (quota/auth/rate-limit)" >&2
  fi
}

run_route() {
  build_cmd
  run_once 1
  RC=$?
  if ! succeeded; then
    # An unread review names no outage; its log quotes the prompt, which may.
    if ! unread_review && is_unavailable; then
      report_unavailable
      return 2
    fi
    echo "[$LABEL] attempt 1 failed on the $ROUTE route (exit=$RC), retrying once" >&2
    run_once 2
    RC=$?
  fi
  if succeeded; then return 0; fi
  if unread_review; then
    echo "[$LABEL] codex reviewed without reading anything on the $ROUTE route — not a review, see $STDERR_FILE" >&2
    return 3
  fi
  # An outage of the router (refused connection, 5xx) matches no quota or auth
  # pattern. Codex exiting non-zero there is reason enough to go direct.
  if is_unavailable || { [ "$ROUTE" = "nexus" ] && [ "$RC" -ne 0 ]; }; then
    report_unavailable
    return 2
  fi
  echo "[$LABEL] codex ran but output is invalid on the $ROUTE route (exit=$RC, out=$([ -s "$OUT" ] && echo 'non-empty/invalid-json' || echo 'empty')) — see $STDERR_FILE" >&2
  return 3
}

if [ "$ROUTE" = "nexus" ]; then
  echo "--- [$LABEL] route: nexus (CODEX_HOME=$NEXUS_HOME, effort=${EFFORT:-default})" >> "$STDERR_FILE"
  # A subshell keeps CODEX_HOME away from the direct route below, including a
  # value the caller had set.
  (export CODEX_HOME="$NEXUS_HOME"; run_route)
  status=$?
  [ "$status" -ne 2 ] && exit "$status"
  # Only codex's own error line: the files also hold the prompt and what it read.
  if grep -qiE '^error: .*usage limit' "$STDERR_FILE" "$LOG_FILE" 2>/dev/null; then touch "$NEXUS_LIMITED"; fi
  # Move the router's diagnostics aside, or its "unavailable" lines would be
  # read as the direct route's own.
  mv "$STDERR_FILE" "$STDERR_FILE.nexus"
  mv "$LOG_FILE" "$LOG_FILE.nexus"
  : > "$STDERR_FILE"
  : > "$LOG_FILE"
  echo "--- [$LABEL] route: nexus unavailable (see $STDERR_FILE.nexus), going on over the direct route" >> "$STDERR_FILE"
  ROUTE="direct"
  MODEL="$DIRECT_MODEL"
  export LANGFUSE_CODEX_TAGS="${LANGFUSE_CODEX_TAGS/,route:nexus/}"
  if [ -n "${LANGFUSE_CODEX_METADATA:-}" ]; then
    LANGFUSE_CODEX_METADATA="${LANGFUSE_CODEX_METADATA/nexus\/auto/$MODEL}"
    export LANGFUSE_CODEX_METADATA="${LANGFUSE_CODEX_METADATA/,\"route\":\"nexus\"/}"
  fi
fi
DIRECT_GUARD="${OFFLOAD_DIRECT_GUARD:-$HOME/.config/offload-run/direct-guard}"
if [ -x "$DIRECT_GUARD" ] && ! reason="$("$DIRECT_GUARD" 2>&1)"; then
  : > "$OUT" # a previous run's result must not be read as this one's
  echo "[$LABEL] codex unavailable on the direct route: ${reason##*$'\n'} — fall back to Claude" | tee -a "$STDERR_FILE" >&2
  exit 2
fi
run_route
exit $?
