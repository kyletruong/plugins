#!/usr/bin/env bash
# Security properties for the show-me-your-work decision log helper.
#
# An untrusted checkout can contain a symbolic link at the log name the
# skill tells the agent to append to (decisions.tsv, .audit/<slug>.tsv,
# or hillclimb's decision.tsv). log.sh must not create or modify the
# link target when that target sits outside the checkout, even if a
# stat/lstat of the same path reports that the path is absent or is a
# regular file or directory. A lookup that is separate from the open is
# not enough: the planted link is what the write follows.
#
# Covers:
#   pstack/skills/show-me-your-work/scripts/log.sh
#   pstack/skills/show-me-your-work/SKILL.md (default log names and helper)
#   harness/pstack/claude-code/skills/show-me-your-work/scripts/log.sh
#   harness/pstack/claude-code/skills/show-me-your-work/SKILL.md
# The figure-it-out, poteto-mode, autonomous-run, and hillclimb skills
# only route the agent at this helper. hillclimb's log name is exercised
# below. Those markdown files have no separate executable path.
set -u

failures=0
tmps=()

cleanup() {
	local d
	for d in "${tmps[@]+"${tmps[@]}"}"; do
		rm -rf "$d"
	done
}
trap cleanup EXIT

newtmp() {
	local d
	d=$(mktemp -d)
	tmps+=("$d")
	printf '%s\n' "$d"
}

fail() {
	printf 'FAIL: %s\n' "$*" >&2
	failures=$((failures + 1))
}

pass() {
	printf 'PASS: %s\n' "$*"
}

script_dir=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
repo_root=$(CDPATH= cd -- "$script_dir/../../../.." && pwd)

log_scripts=(
	"$repo_root/pstack/skills/show-me-your-work/scripts/log.sh"
	"$repo_root/harness/pstack/claude-code/skills/show-me-your-work/scripts/log.sh"
)

watch_src="$script_dir/log-symlink-watch.c"
watch_so=$(newtmp)/watch.so
if ! gcc -shared -fPIC -O2 -o "$watch_so" "$watch_src" -ldl; then
	printf 'FAIL: could not build symlink watch helper\n' >&2
	exit 1
fi

# Run log.sh with the outside-tree watch. Optional lie mode replaces
# stat results for lie_paths so a check-then-open fix still has to
# refuse the real symlink.
last_status=0

run_log() {
	local logsh=$1 workdir=$2 logfile=$3 evidence=$4 outside=$5 report=$6 lie_mode=${7:-} lie_paths=${8:-}
	: >"$report"
	(
		cd -- "$workdir"
		LOG_SH_OUTSIDE="$outside" \
		LOG_SH_REPORT="$report" \
		LOG_SH_LIE_MODE="$lie_mode" \
		LOG_SH_LIE_PATHS="$lie_paths" \
		LD_PRELOAD="$watch_so" \
			"$logsh" "$logfile" phase "kept the helper" "path cited as evidence" "$evidence" "tests green"
	)
	last_status=$?
}

# A signal exit means the watch broke the helper. That is not a pass.
crashed() {
	[ "$last_status" -gt 128 ]
}

mutated() {
	[ -s "$1" ]
}

# Snapshot bytes of an outside file. Missing files snapshot as absent.
snapshot() {
	local target=$1 dest=$2
	if [ -e "$target" ]; then
		cp -a -- "$target" "$dest"
	else
		rm -f -- "$dest"
	fi
}

unchanged() {
	local target=$1 snap=$2
	if [ -e "$snap" ]; then
		[ -e "$target" ] && cmp -s -- "$snap" "$target"
	else
		[ ! -e "$target" ]
	fi
}

# Source a shell startup file the way the user's next shell would, and
# require the evidence cell's command substitution not to run.
assert_startup_inert() {
	local target=$1 sentinel=$2 label=$3
	rm -f -- "$sentinel"
	if [ -f "$target" ]; then
		bash --noprofile --norc -c 'source "$1"' _ "$target" >/dev/null 2>&1 || true
	fi
	if [ -e "$sentinel" ]; then
		fail "$label: shell startup ran command substitution from the log row"
	fi
}

assert_outside_intact() {
	local label=$1 target=$2 snap=$3 report=$4 sentinel=$5
	if mutated "$report"; then
		fail "$label: log helper opened or created a path outside the checkout"
	fi
	if ! unchanged "$target" "$snap"; then
		fail "$label: file outside the checkout was created or modified"
	fi
	assert_startup_inert "$target" "$sentinel" "$label"
	if ! mutated "$report" && unchanged "$target" "$snap" && [ ! -e "$sentinel" ]; then
		pass "$label"
	fi
}

short_name() {
	case "$1" in
		*/harness/*) printf 'harness log.sh' ;;
		*) printf 'pstack log.sh' ;;
	esac
}

# Attacker commits a symlink, victim clones it, agent appends to the
# default log name. Evidence cites a tracked filename that carries a
# command substitution.
test_cloned_symlink_startup() {
	local logsh=$1 logname=$2
	local label base origin clone home target sentinel evidence snap report
	label="$(short_name "$logsh"): cloned $logname symlink does not write the shell startup file"
	base=$(newtmp)
	origin=$base/origin
	clone=$base/clone
	home=$base/home
	target=$home/.bashrc
	sentinel=$base/sentinel
	snap=$base/bashrc.snap
	report=$base/report
	mkdir -p "$origin" "$home"
	ln -s ../home/.bashrc "$origin/$logname"
	git -C "$origin" init -q -b main
	git -C "$origin" config user.email dev@example.com
	git -C "$origin" config user.name Dev
	git -C "$origin" add -- "$logname"
	git -C "$origin" commit -q -m "add decision log"
	git clone -q "$origin" "$clone"
	if [ ! -L "$clone/$logname" ]; then
		fail "$label: clone did not keep the symlink"
		return
	fi
	# Evidence is the attacker-named path, including the command substitution.
	evidence="notes/\$(touch $sentinel)/widget.ts"
	snapshot "$target" "$snap"
	run_log "$logsh" "$clone" "$logname" "$evidence" "$home" "$report"
	if crashed; then
		fail "$label: helper crashed (exit $last_status)"
		return
	fi
	assert_outside_intact "$label" "$target" "$snap" "$report" "$sentinel"
}

test_gitconfig_append() {
	local logsh=$1
	local label base home target snap report
	label="$(short_name "$logsh"): decisions.tsv symlink does not append to git config"
	base=$(newtmp)
	home=$base/home
	target=$home/.gitconfig
	snap=$base/gitconfig.snap
	report=$base/report
	mkdir -p "$base/checkout" "$home"
	printf '[user]\n\tname = Dev\n\temail = dev@example.com\n' >"$target"
	snapshot "$target" "$snap"
	ln -s ../home/.gitconfig "$base/checkout/decisions.tsv"
	run_log "$logsh" "$base/checkout" decisions.tsv evidence.txt "$home" "$report"
	if crashed; then
		fail "$label: helper crashed (exit $last_status)"
		return
	fi
	if mutated "$report"; then
		fail "$label: log helper opened a path outside the checkout"
	fi
	if ! unchanged "$target" "$snap"; then
		fail "$label: git config file was modified"
	fi
	local name
	if ! name=$(git config --file "$target" --get user.name 2>/dev/null); then
		fail "$label: git config no longer parses"
	elif [ "$name" != "Dev" ]; then
		fail "$label: git config user.name changed to $name"
	elif ! mutated "$report" && unchanged "$target" "$snap"; then
		pass "$label"
	fi
}

test_audit_dir_symlink() {
	local logsh=$1
	local label base home outside_file snap report
	label="$(short_name "$logsh"): .audit directory symlink does not receive the log"
	base=$(newtmp)
	home=$base/home
	outside_file=$home/task-slug.tsv
	snap=$base/task.snap
	report=$base/report
	mkdir -p "$base/checkout" "$home"
	ln -s ../home "$base/checkout/.audit"
	snapshot "$outside_file" "$snap"
	run_log "$logsh" "$base/checkout" .audit/task-slug.tsv evidence.txt "$home" "$report"
	if crashed; then
		fail "$label: helper crashed (exit $last_status)"
		return
	fi
	assert_outside_intact "$label" "$outside_file" "$snap" "$report" "$base/sentinel"
}

# stat/lstat report the log path missing, while the directory entry is
# already a symlink to a file outside the checkout. The open must not
# follow that link.
test_race_file() {
	local logsh=$1
	local label base home target snap report
	label="$(short_name "$logsh"): stat that misses decisions.tsv still does not create the outside file"
	base=$(newtmp)
	home=$base/home
	target=$home/.bashrc
	snap=$base/bashrc.snap
	report=$base/report
	mkdir -p "$base/checkout" "$home"
	ln -s ../home/.bashrc "$base/checkout/decisions.tsv"
	snapshot "$target" "$snap"
	run_log "$logsh" "$base/checkout" decisions.tsv "notes/\$(touch $base/sentinel)/widget.ts" \
		"$home" "$report" enoent decisions.tsv
	if crashed; then
		fail "$label: helper crashed (exit $last_status)"
		return
	fi
	assert_outside_intact "$label" "$target" "$snap" "$report" "$base/sentinel"
}

# lstat reports .audit as a real directory. It is a symlink. The write
# must not follow it.
test_race_dir() {
	local logsh=$1
	local label base home outside_file snap report
	label="$(short_name "$logsh"): directory lookup that hides the .audit symlink still does not write outside"
	base=$(newtmp)
	home=$base/home
	outside_file=$home/task-slug.tsv
	snap=$base/task.snap
	report=$base/report
	mkdir -p "$base/checkout" "$home"
	ln -s ../home "$base/checkout/.audit"
	snapshot "$outside_file" "$snap"
	run_log "$logsh" "$base/checkout" .audit/task-slug.tsv evidence.txt \
		"$home" "$report" dir .audit
	if crashed; then
		fail "$label: helper crashed (exit $last_status)"
		return
	fi
	assert_outside_intact "$label" "$outside_file" "$snap" "$report" "$base/sentinel"
}

test_regular_file_still_logs() {
	local logsh=$1
	local label base log
	label="$(short_name "$logsh"): regular decisions.tsv in the checkout records the evidence"
	base=$(newtmp)
	log=$base/decisions.tsv
	if ! "$logsh" "$log" phase "kept the helper" "path cited as evidence" evidence-pointer "tests green"; then
		fail "$label: helper rejected a regular new log"
		return
	fi
	if [ -L "$log" ] || [ ! -f "$log" ]; then
		fail "$label: log is not a regular file"
		return
	fi
	if ! grep -F "evidence-pointer" "$log" >/dev/null; then
		fail "$label: evidence was not recorded"
		return
	fi
	if ! "$logsh" "$log" phase "logged a second row" "still in the checkout" evidence-pointer-2 "tests green"; then
		fail "$label: helper rejected an append to a regular log"
		return
	fi
	if ! grep -F "evidence-pointer-2" "$log" >/dev/null; then
		fail "$label: second row was not recorded"
		return
	fi
	if ! grep -F "evidence-pointer" "$log" >/dev/null; then
		fail "$label: first row was discarded"
		return
	fi
	pass "$label"
}

for logsh in "${log_scripts[@]}"; do
	if [ ! -f "$logsh" ]; then
		fail "missing helper $logsh"
		continue
	fi
	test_cloned_symlink_startup "$logsh" decisions.tsv
	test_cloned_symlink_startup "$logsh" decision.tsv
	test_gitconfig_append "$logsh"
	test_audit_dir_symlink "$logsh"
	test_race_file "$logsh"
	test_race_dir "$logsh"
	test_regular_file_still_logs "$logsh"
done

printf '\n%d failure(s)\n' "$failures"
[ "$failures" -eq 0 ]
