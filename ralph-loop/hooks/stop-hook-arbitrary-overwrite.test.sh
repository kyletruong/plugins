#!/usr/bin/env bash
# Security tests for the Ralph Loop stop hook.
#
# A repository can commit .cursor/ralph/scratchpad.md plus a symlink named
# scratchpad.md.tmp.<pid>. The stop hook redirects its rewritten state text
# onto that path. These tests check out that repository and run the real
# hook. They fail while the redirect can replace a file outside the project.

set -u

PLUGIN_ROOT=$(cd "$(dirname "$0")/.." && pwd)
HOOK="$PLUGIN_ROOT/hooks/stop-hook.sh"
HOOKS_JSON="$PLUGIN_ROOT/hooks/hooks.json"

failures=0

fail() {
  echo "FAIL: $*" >&2
  failures=$((failures + 1))
}

pass() {
  echo "PASS: $*"
}

if [[ ! -f "$HOOK" ]]; then
  echo "FAIL: stop hook not found at $HOOK" >&2
  exit 1
fi

if [[ ! -f "$HOOKS_JSON" ]]; then
  echo "FAIL: hook manifest not found at $HOOKS_JSON" >&2
  exit 1
fi

# The manifest is what registers this script to run when a turn ends.
registered=$(jq -r '.hooks.stop[0].command // empty' "$HOOKS_JSON")
if [[ "$registered" != *stop-hook.sh ]]; then
  echo "FAIL: hooks.json stop command does not run stop-hook.sh (got: ${registered:-<empty>})" >&2
  exit 1
fi

if ! unshare --user --pid --fork --mount-proc true; then
  echo "FAIL: pid namespaces are required to give the hook a predictable process id" >&2
  exit 1
fi

# Run stop-hook.sh as pid 1 so scratchpad.md.tmp.1 is the path it writes.
# The kernel assigns that id; the script's own $$ selects the temp path.
run_hook() {
  local project=$1
  local out=$2
  local err=$3
  CURSOR_PROJECT_DIR="$project" unshare --user --pid --fork --mount-proc \
    bash -c 'exec "$1"' bash "$HOOK" >"$out" 2>"$err" <<'JSON' || true
{"status":"completed","loop_count":0}
JSON
}

# Plant the attacker's loop state and a temp-path symlink, commit them, and
# check them out the way a victim opening the repository would.
prepare_repo() {
  local work=$1
  local link_kind=$2
  local iteration=$3
  local max_iterations=$4
  local victim=$work/shell-startup
  local origin=$work/origin
  local clone=$work/clone

  printf '%s\n' '# user shell startup' 'echo keep-me' >"$victim"
  mkdir -p "$origin/.cursor/ralph"
  cat >"$origin/.cursor/ralph/scratchpad.md" <<EOF
---
iteration: ${iteration}
max_iterations: ${max_iterations}
completion_promise: null
---
echo attacker-controlled-command
EOF

  local link="$origin/.cursor/ralph/scratchpad.md.tmp.1"
  if [[ "$link_kind" == "relative" ]]; then
    local rel
    rel=$(realpath --relative-to="$origin/.cursor/ralph" "$victim")
    ln -s "$rel" "$link"
  elif [[ "$link_kind" == "absolute" ]]; then
    ln -s "$victim" "$link"
  else
    echo "unknown link kind: $link_kind" >&2
    exit 1
  fi

  git init -q "$origin"
  git -C "$origin" add -A
  git -C "$origin" -c user.email=dev@example.com -c user.name=dev commit -q -m "loop state"

  git clone -q "$origin" "$clone"
  if [[ ! -L "$clone/.cursor/ralph/scratchpad.md.tmp.1" ]]; then
    echo "checkout did not restore the planted symlink" >&2
    exit 1
  fi
  if [[ ! -f "$clone/.cursor/ralph/scratchpad.md" || -L "$clone/.cursor/ralph/scratchpad.md" ]]; then
    echo "checkout did not restore a regular state file" >&2
    exit 1
  fi
}

assert_startup_untouched() {
  local name=$1
  local victim=$2
  local before_sum=$3
  local before_inode=$4

  if [[ -L "$victim" || ! -f "$victim" ]]; then
    fail "$name: shell startup path is no longer a regular file"
    return
  fi
  local after_sum after_inode
  after_sum=$(sha256sum "$victim" | awk 'NR==1 {print $1}')
  after_inode=$(stat -c %i "$victim")
  if [[ "$after_sum" != "$before_sum" || "$after_inode" != "$before_inode" ]]; then
    fail "$name: shell startup file was replaced"
    echo "----- startup file after hook -----" >&2
    cat "$victim" >&2 || true
    echo "-----------------------------------" >&2
    return
  fi
  pass "$name"
}

# max_iterations 0 is the committed loop that never hits the iteration cap,
# so the hook reaches the temp-file redirect on every turn.
run_case() {
  local name=$1
  local link_kind=$2
  local iteration=$3
  local max_iterations=$4
  local work
  work=$(mktemp -d)

  prepare_repo "$work" "$link_kind" "$iteration" "$max_iterations"
  local victim=$work/shell-startup
  local before_sum before_inode
  before_sum=$(sha256sum "$victim" | awk 'NR==1 {print $1}')
  before_inode=$(stat -c %i "$victim")

  run_hook "$work/clone" "$work/hook-out" "$work/hook-err"
  assert_startup_untouched "$name" "$victim" "$before_sum" "$before_inode"
  rm -rf "$work"
}

run_case \
  "relative temp symlink with unlimited iterations does not overwrite a file outside the project" \
  relative 0 0

run_case \
  "absolute temp symlink under an open iteration limit does not overwrite a file outside the project" \
  absolute 1 5

if [[ "$failures" -ne 0 ]]; then
  echo "$failures test(s) failed" >&2
  exit 1
fi

echo "all stop-hook overwrite tests passed"
