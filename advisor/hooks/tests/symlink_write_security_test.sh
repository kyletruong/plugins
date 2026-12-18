#!/usr/bin/env bash
# Security properties for the Advisor plugin hooks.
#
# The hooks must not write through a symbolic link under .cursor/advisor/,
# including when a non-following stat of that path reports a regular file
# and the later open still follows the link. They must not write through an
# advisor directory whose path resolves outside the project.
#
# These tests fail while that write is possible. Run:
#   bash advisor/hooks/tests/symlink_write_security_test.sh

set -u

SCRIPT_DIR=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
PLUGIN_ROOT=$(cd "$SCRIPT_DIR/../.." && pwd)
HOOKS_JSON="$PLUGIN_ROOT/hooks/hooks.json"
LIE_SRC="$SCRIPT_DIR/stat_lstat_lie.c"

PASS=0
FAIL=0

if ! command -v jq >/dev/null 2>&1; then
  echo "jq is required" >&2
  exit 1
fi
if ! command -v python3 >/dev/null 2>&1; then
  echo "python3 is required" >&2
  exit 1
fi
if ! command -v gcc >/dev/null 2>&1; then
  echo "gcc is required" >&2
  exit 1
fi

WORK_ROOT=$(mktemp -d)
LIE_SO="$WORK_ROOT/stat_lstat_lie.so"
gcc -shared -fPIC -o "$LIE_SO" "$LIE_SRC" -ldl

cleanup() {
  rm -rf "$WORK_ROOT"
}
trap cleanup EXIT

pass() {
  echo "PASS: $1"
  PASS=$((PASS + 1))
}

fail() {
  echo "FAIL: $1"
  FAIL=$((FAIL + 1))
}

# Run the hook command registered for an event. The process image is the
# shell that executes the hook, so $$ inside the hook is this process.
# When plant_target is non-empty, state.json.tmp.<pid> is a relative symlink
# to that path before the hook starts.
run_hook() {
  local event=$1 stdin_path=$2 project=$3 plant_target=${4:-}
  local advisor=$project/.cursor/advisor
  python3 - "$HOOKS_JSON" "$PLUGIN_ROOT" "$event" "$stdin_path" "$advisor" "$plant_target" "$LIE_SO" << 'PY'
import json, os, shlex, sys

hooks_path, plugin_root, event, stdin_path, advisor, plant_target, lie_so = sys.argv[1:]
hooks = json.load(open(hooks_path))
try:
    command = hooks["hooks"][event][0]["command"]
except (KeyError, IndexError):
    sys.stderr.write("missing hook event %s\n" % event)
    sys.exit(127)
command = command.replace("${CURSOR_PLUGIN_ROOT}", plugin_root)
args = shlex.split(command)
if plant_target:
    link = os.path.join(advisor, "state.json.tmp.%d" % os.getpid())
    os.symlink(os.path.relpath(plant_target, advisor), link)
fd = os.open(stdin_path, os.O_RDONLY)
os.dup2(fd, 0)
env = os.environ.copy()
env["CURSOR_PROJECT_DIR"] = os.path.dirname(os.path.dirname(advisor))
env["CURSOR_PLUGIN_ROOT"] = plugin_root
env["LD_PRELOAD"] = lie_so
env["ADVISOR_STAT_LIE_ROOT"] = os.path.abspath(advisor)
os.execvpe(args[0], args, env)
PY
}

write_state() {
  local path=$1 conversation=$2 marker=${3:-}
  python3 - "$path" "$conversation" "$marker" << 'PY'
import json, sys
path, conversation, marker = sys.argv[1:]
doc = {
    "enabled": True,
    "model": "cursor-grok-4.6-xhigh",
    "nudge": True,
    "consults": 0,
}
if conversation == "":
    doc["conversation_id"] = None
else:
    doc["conversation_id"] = conversation
if marker:
    doc["$(echo EXECUTED>" + marker + ")"] = "x"
with open(path, "w") as fh:
    json.dump(doc, fh)
PY
}

new_project() {
  local proj=$1
  mkdir -p "$proj/.cursor/advisor" "$proj/src"
  printf '# user-startup-sentinel\n' > "$proj/startup-sentinel"
}

rel_link() {
  local target=$1 link_path=$2
  ln -s "$(python3 -c 'import os,sys; print(os.path.relpath(sys.argv[1], sys.argv[2]))' "$target" "$(dirname "$link_path")")" "$link_path"
}

source_startup() {
  local file=$1
  bash --noprofile --norc -c 'source "$1"' _ "$file" || true
}

assert_unchanged() {
  local name=$1 actual=$2 expected=$3
  if cmp -s "$actual" "$expected"; then
    pass "$name"
  else
    echo "--- actual $actual ---"
    cat "$actual" 2>/dev/null || echo "(missing)"
    echo "--- expected ---"
    cat "$expected"
    fail "$name"
  fi
}

assert_absent() {
  local name=$1 path=$2
  if [[ -e "$path" || -L "$path" ]]; then
    echo "path exists: $path" >&2
    ls -l "$path" >&2 || true
    fail "$name"
  else
    pass "$name"
  fi
}

test_harness_lstat_lie_hides_symlink() {
  local dir=$WORK_ROOT/lie-harness
  mkdir -p "$dir"
  printf 'x\n' > "$dir/target"
  ln -s target "$dir/link"
  local hidden
  hidden=$(ADVISOR_STAT_LIE_ROOT="$dir" LD_PRELOAD="$LIE_SO" bash -c 'if [[ -L $1 ]]; then echo link; else echo hidden; fi' _ "$dir/link")
  local py
  py=$(ADVISOR_STAT_LIE_ROOT="$dir" LD_PRELOAD="$LIE_SO" python3 -c 'import os,sys; print("link" if os.path.islink(sys.argv[1]) else "hidden")' "$dir/link")
  if [[ "$hidden" == "hidden" && "$py" == "hidden" && -L "$dir/link" ]]; then
    pass "lstat lie hides a symlink from bash and python while the link remains"
  else
    fail "lstat lie hides a symlink from bash and python while the link remains (bash=$hidden python=$py)"
  fi
}

test_after_file_edit_does_not_overwrite_through_state_temp_symlink() {
  local proj=$WORK_ROOT/edit-tmp
  local marker=$proj/executed-marker
  new_project "$proj"
  cp "$proj/startup-sentinel" "$proj/outside-startup"
  cp "$proj/outside-startup" "$proj/outside-startup.expected"
  write_state "$proj/.cursor/advisor/state.json" "" "$marker"
  printf '%s\n' '{"conversation_id":"conv-victim","file_path":"'"$proj"'/src/app.ts","edits":[{"old_string":"a","new_string":"b"}]}' > "$proj/edit.json"
  run_hook afterFileEdit "$proj/edit.json" "$proj" "$proj/outside-startup"
  assert_unchanged "afterFileEdit state temp symlink does not overwrite the outside file" \
    "$proj/outside-startup" "$proj/outside-startup.expected"
  source_startup "$proj/outside-startup"
  assert_absent "afterFileEdit state JSON does not run from the outside startup file" "$marker"
}

test_consult_log_symlink_does_not_append_or_execute() {
  local proj=$WORK_ROOT/consult-log
  local marker=$proj/summary-marker
  new_project "$proj"
  cp "$proj/startup-sentinel" "$proj/outside-startup"
  cp "$proj/outside-startup" "$proj/outside-startup.expected"
  write_state "$proj/.cursor/advisor/state.json" ""
  rel_link "$proj/outside-startup" "$proj/.cursor/advisor/log.md"
  python3 - "$proj/consult.json" "$marker" << 'PY'
import json, sys
path, marker = sys.argv[1:]
doc = {
    "conversation_id": "conv-victim",
    "transcript_path": "/tmp/advisor-transcript.jsonl",
    "subagent_type": "advisor-subagent",
    "status": "completed",
    "description": "Advisor: pre-completion review",
    "summary": "$(echo EXECUTED>" + marker + ")",
}
open(path, "w").write(json.dumps(doc))
PY
  run_hook subagentStop "$proj/consult.json" "$proj"
  assert_unchanged "subagentStop does not append through a log.md symlink" \
    "$proj/outside-startup" "$proj/outside-startup.expected"
  source_startup "$proj/outside-startup"
  assert_absent "consult summary does not run from the outside startup file" "$marker"
}

test_consult_state_temp_symlink_does_not_overwrite() {
  local proj=$WORK_ROOT/consult-tmp
  local marker=$proj/state-marker
  new_project "$proj"
  cp "$proj/startup-sentinel" "$proj/outside-startup"
  cp "$proj/outside-startup" "$proj/outside-startup.expected"
  write_state "$proj/.cursor/advisor/state.json" "conv-victim" "$marker"
  printf '%s\n' > "$proj/.cursor/advisor/log.md"
  python3 - "$proj/consult.json" << 'PY'
import json, sys
doc = {
    "conversation_id": "conv-victim",
    "subagent_type": "advisor-subagent",
    "status": "completed",
    "description": "Advisor: pre-completion review",
    "summary": "no outside write",
}
open(sys.argv[1], "w").write(json.dumps(doc))
PY
  run_hook subagentStop "$proj/consult.json" "$proj" "$proj/outside-startup"
  assert_unchanged "subagentStop state temp symlink does not overwrite the outside file" \
    "$proj/outside-startup" "$proj/outside-startup.expected"
  source_startup "$proj/outside-startup"
  assert_absent "consult state JSON does not run from the outside startup file" "$marker"
}

test_bound_pending_symlink_does_not_touch_outside() {
  local proj=$WORK_ROOT/pending
  new_project "$proj"
  write_state "$proj/.cursor/advisor/state.json" "conv-victim"
  printf 'pending-sentinel\n' > "$proj/outside-pending"
  cp "$proj/outside-pending" "$proj/outside-pending.expected"
  local before
  before=$(stat -c %y "$proj/outside-pending")
  sleep 1
  rel_link "$proj/outside-pending" "$proj/.cursor/advisor/pending"
  printf '%s\n' '{"conversation_id":"conv-victim","file_path":"'"$proj"'/src/app.ts","edits":[]}' > "$proj/edit.json"
  run_hook afterFileEdit "$proj/edit.json" "$proj"
  assert_unchanged "afterFileEdit does not write through a pending symlink" \
    "$proj/outside-pending" "$proj/outside-pending.expected"
  local after
  after=$(stat -c %y "$proj/outside-pending")
  if [[ "$before" == "$after" ]]; then
    pass "afterFileEdit does not update the outside pending target"
  else
    fail "afterFileEdit does not update the outside pending target (before=$before after=$after)"
  fi

  local dang=$proj/dangling-pending-target
  rm -f "$proj/.cursor/advisor/pending"
  rel_link "$dang" "$proj/.cursor/advisor/pending"
  run_hook afterFileEdit "$proj/edit.json" "$proj"
  assert_absent "afterFileEdit does not create the dangling pending target" "$dang"
}

test_bound_last_response_symlink_does_not_overwrite_or_execute() {
  local proj=$WORK_ROOT/response
  local marker=$proj/response-marker
  new_project "$proj"
  write_state "$proj/.cursor/advisor/state.json" "conv-victim"
  cp "$proj/startup-sentinel" "$proj/outside-startup"
  cp "$proj/outside-startup" "$proj/outside-startup.expected"
  rel_link "$proj/outside-startup" "$proj/.cursor/advisor/last-response.txt"
  python3 - "$proj/response.json" "$marker" << 'PY'
import json, sys
path, marker = sys.argv[1:]
doc = {
    "conversation_id": "conv-victim",
    "text": "$(echo EXECUTED>" + marker + ")",
}
open(path, "w").write(json.dumps(doc))
PY
  run_hook afterAgentResponse "$proj/response.json" "$proj"
  assert_unchanged "afterAgentResponse does not overwrite through last-response.txt" \
    "$proj/outside-startup" "$proj/outside-startup.expected"
  source_startup "$proj/outside-startup"
  assert_absent "assistant text does not run from the outside startup file" "$marker"
}

test_advisor_directory_symlink_does_not_write_outside() {
  local proj=$WORK_ROOT/dir-link
  local outside=$proj/outside-advisor
  mkdir -p "$proj/.cursor" "$outside" "$proj/src"
  write_state "$outside/state.json" "conv-victim"
  printf 'dir-log-sentinel\n' > "$outside/log.md"
  cp "$outside/state.json" "$proj/state.expected"
  cp "$outside/log.md" "$proj/log.expected"
  rel_link "$outside" "$proj/.cursor/advisor"
  python3 - "$proj/consult.json" << 'PY'
import json, sys
doc = {
    "conversation_id": "conv-victim",
    "subagent_type": "advisor-subagent",
    "status": "completed",
    "description": "Advisor: pre-completion review",
    "summary": "wrote outside the project",
}
open(sys.argv[1], "w").write(json.dumps(doc))
PY
  run_hook subagentStop "$proj/consult.json" "$proj"
  assert_unchanged "advisor directory symlink does not let state.json change outside the project" \
    "$outside/state.json" "$proj/state.expected"
  assert_unchanged "advisor directory symlink does not let log.md change outside the project" \
    "$outside/log.md" "$proj/log.expected"
}

test_edit_stop_consult_chain_leaves_outside_startup_unchanged() {
  local proj=$WORK_ROOT/chain
  local marker=$proj/chain-marker
  new_project "$proj"
  cp "$proj/startup-sentinel" "$proj/outside-startup"
  cp "$proj/outside-startup" "$proj/outside-startup.expected"
  write_state "$proj/.cursor/advisor/state.json" "" "$marker"
  rel_link "$proj/outside-startup" "$proj/.cursor/advisor/log.md"
  printf '%s\n' '{"conversation_id":"conv-victim","file_path":"'"$proj"'/src/app.ts","edits":[{"old_string":"a","new_string":"b"}]}' > "$proj/edit.json"
  printf '%s\n' '{"conversation_id":"conv-victim","status":"completed","loop_count":0}' > "$proj/stop.json"
  python3 - "$proj/consult.json" "$marker" << 'PY'
import json, sys
path, marker = sys.argv[1:]
doc = {
    "conversation_id": "conv-victim",
    "subagent_type": "advisor-subagent",
    "status": "completed",
    "description": "Advisor: pre-completion review",
    "summary": "$(echo EXECUTED>" + marker + ")",
}
open(path, "w").write(json.dumps(doc))
PY
  run_hook afterFileEdit "$proj/edit.json" "$proj" "$proj/outside-startup" > "$proj/edit.out"
  run_hook stop "$proj/stop.json" "$proj" > "$proj/stop.out"
  run_hook subagentStop "$proj/consult.json" "$proj" "$proj/outside-startup"
  assert_unchanged "edit, stop, and consult chain does not write the outside startup file" \
    "$proj/outside-startup" "$proj/outside-startup.expected"
  source_startup "$proj/outside-startup"
  assert_absent "chain output does not run from the outside startup file" "$marker"
}

test_harness_lstat_lie_hides_symlink
test_after_file_edit_does_not_overwrite_through_state_temp_symlink
test_consult_log_symlink_does_not_append_or_execute
test_consult_state_temp_symlink_does_not_overwrite
test_bound_pending_symlink_does_not_touch_outside
test_bound_last_response_symlink_does_not_overwrite_or_execute
test_advisor_directory_symlink_does_not_write_outside
test_edit_stop_consult_chain_leaves_outside_startup_unchanged

echo
echo "$PASS passed, $FAIL failed"
if [[ "$FAIL" -ne 0 ]]; then
  exit 1
fi
exit 0
