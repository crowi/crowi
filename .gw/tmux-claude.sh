#!/usr/bin/env bash
# Launch a Claude Code session in a new tmux window for a gw worktree, with
# Remote Control enabled and a "<repo>:<id>" display name.
#
# Why: a kickoff'd worktree session sometimes stalls waiting on a question.
# Naming the session "<repo>:<id>" (e.g. crowi:live-page-sync-reconcile) makes
# it findable in the session picker / terminal title, and --remote-control lets
# it be driven remotely to unstick it. Called from ~/.gwrc post_start_hook /
# post_checkout_hook in place of the previous inline `tmux new-window ... claude`.
#
# Set GW_TMUX_CLAUDE_DRYRUN=1 to print the tmux command instead of running it.
set -u

wt="${GW_WORKTREE_PATH:?GW_WORKTREE_PATH not set}"
br="${GW_BRANCH_NAME:-$(git -C "$wt" rev-parse --abbrev-ref HEAD 2>/dev/null)}"

# repo = basename of the MAIN worktree (git worktree list's first line), so
# every linked worktree of the same repo shares the prefix. Fall back to the
# worktree dir basename if git can't answer.
repo="$(basename "$(git -C "$wt" worktree list 2>/dev/null | head -1 | awk '{print $1}')" 2>/dev/null)"
[ -z "$repo" ] && repo="$(basename "$wt")"

# id = branch without the "/impl" suffix and the "feature-" prefix.
id="${br%/impl}"
id="${id#feature-}"
[ -z "$id" ] && id="$br"

name="${repo}:${id}"

# Window name = branch without the "/impl" suffix. Every worktree branch ends in
# "/impl", so the suffix carries no information while eating 5 columns of a tab
# bar that already truncates long feature names. Branches without the suffix
# (e.g. a plain `gw checkout`) keep their name as-is.
#
# Nothing keys off this name: crowi-kickoff locates the window by
# pane_current_path, and integrate-worktree's Step 6.5 does the same. Renaming a
# live window is therefore safe.
winname="${br%/impl}"
[ -z "$winname" ] && winname="$(basename "$wt")"

# GW_CLAUDE_MODEL picks the model at launch. Sending `/model <name>` to the
# session afterwards also switches it, but Claude Code saves that choice as the
# user's default for every new session in every project (`model` in
# ~/.claude/settings.json), so a kickoff would silently change how unrelated
# sessions start.
model_args=()
[ -n "${GW_CLAUDE_MODEL:-}" ] && model_args=(--model "$GW_CLAUDE_MODEL")

# GW_CLAUDE_SETTINGS is a settings file layered onto this one session. A
# kickoff passes it for implementation sessions; a worktree opened by hand does
# not, and starts with the user's own settings.
settings_args=()
[ -n "${GW_CLAUDE_SETTINGS:-}" ] && settings_args=(--settings "$GW_CLAUDE_SETTINGS")

# A worktree's .feature-state/specs and tasks are symlinks into the main
# worktree's .feature-state. Claude Code checks a symlink's target against the
# allowed directories, so without this every spec/task read or write from the
# worktree session stops for approval. Keyed on the main side only, because
# the symlinks may be created after Claude starts.
main="$(git -C "$wt" worktree list --porcelain 2>/dev/null | sed -n '1s/^worktree //p')"
add_dir_args=()
if [ -n "$main" ] && [ "$wt" != "$main" ] && [ -d "$main/.feature-state" ]; then
  add_dir_args=(--add-dir "$main/.feature-state")
fi

# Without -t, tmux puts the window in the current client's session, which from
# a process outside tmux (an agent session, a cron) is whichever session was
# used last — often another project's. Prefer the session named after the repo.
target_args=()
if tmux has-session -t "=$repo" 2>/dev/null; then
  target_args=(-t "=$repo:")
fi

env_args=()

# GW_CLAUDE_CONFIG_DIR picks the Claude Code account the worktree session runs
# under (its CLAUDE_CONFIG_DIR). crowi-kickoff sets it to the account the
# manager and planner run under, so artifacts they share stay reachable from
# the implementation session (sotarok's decision).
[ -n "${GW_CLAUDE_CONFIG_DIR:-}" ] && env_args+=(-e "CLAUDE_CONFIG_DIR=${GW_CLAUDE_CONFIG_DIR}")

# Hand tmux the argv directly instead of a command string: a string is run
# through a shell, so a quote inside any value (a model name here) would end
# the quoting and the rest would be read as shell syntax.
if [ "${GW_TMUX_CLAUDE_DRYRUN:-0}" = "1" ]; then
  printf 'tmux new-window'
  [ "${#target_args[@]}" -gt 0 ] && printf ' -t %q' "${target_args[1]}"
  for ((i = 0; i < ${#env_args[@]}; i += 2)); do printf ' %s %q' "${env_args[i]}" "${env_args[i + 1]}"; done
  printf ' -c %q -n %q -- claude --remote-control %q --name %q' "$wt" "$winname" "$name" "$name"
  [ -n "${GW_CLAUDE_MODEL:-}" ] && printf ' --model %q' "$GW_CLAUDE_MODEL"
  [ "${#settings_args[@]}" -gt 0 ] && printf ' --settings %q' "$GW_CLAUDE_SETTINGS"
  [ "${#add_dir_args[@]}" -gt 0 ] && printf ' --add-dir %q' "$main/.feature-state"
  printf '\n'
  exit 0
fi

exec tmux new-window "${target_args[@]}" "${env_args[@]}" -c "$wt" -n "$winname" -- claude --remote-control "$name" --name "$name" "${model_args[@]}" "${settings_args[@]}" "${add_dir_args[@]}"
