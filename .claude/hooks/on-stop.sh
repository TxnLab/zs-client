#!/usr/bin/env bash
# Before a cloud session stops, run the changed-files gate. A failure exits 2,
# which hands the output back to Claude to fix instead of ending the turn.
# Local sessions skip it: the person there runs the gate and the pre-commit
# hook covers staged files.
set -uo pipefail

input=$(cat)
if [[ ${CLAUDE_CODE_REMOTE:-} != true ]]; then
  echo "stop hook: local session, gate not run"
  exit 0
fi

cd "${CLAUDE_PROJECT_DIR:-$(git rev-parse --show-toplevel)}" || exit 0
session=$(jq -r '.session_id // "unknown"' <<<"$input" 2>/dev/null) || session=unknown
continuing=$(jq -r '.stop_hook_active // false' <<<"$input" 2>/dev/null) || continuing=false
state_dir="$(git rev-parse --git-dir)/zs-stop-hook"
mkdir -p "$state_dir"

# The tree as it stands: HEAD, uncommitted edits and untracked files. A state
# that already passed is not checked again, so a turn that changed nothing
# stops at once.
tree=$({
  git rev-parse HEAD
  git diff HEAD
  git ls-files --others --exclude-standard -z | xargs -0 -r sha1sum
} | sha1sum | cut -d' ' -f1)
if [[ -f $state_dir/passed && $(cat "$state_dir/passed") == "$tree" ]]; then
  echo "stop hook: unchanged since the last pass"
  exit 0
fi

# Three failed rounds in a row means the fix needs a person; stopping beats
# looping on the same failure. A stop that is not a retry of this hook starts
# the count again, so a later turn is still checked.
tries_file="$state_dir/tries-$session"
if [[ $continuing == true ]]; then
  tries=$(cat "$tries_file" 2>/dev/null || echo 0)
else
  tries=0
fi
if ((tries >= 3)); then
  echo "stop hook: gate still failing after 3 rounds, stopping anyway" >&2
  exit 0
fi

if output=$(scripts/check.sh --changed 2>&1); then
  echo "$tree" >"$state_dir/passed"
  echo 0 >"$tries_file"
  echo "stop hook: gate passed"
  exit 0
fi

echo $((tries + 1)) >"$tries_file"
{
  echo "scripts/check.sh --changed failed (round $((tries + 1)) of 3). Fix it before stopping:"
  tail -n 80 <<<"$output"
} >&2
exit 2
