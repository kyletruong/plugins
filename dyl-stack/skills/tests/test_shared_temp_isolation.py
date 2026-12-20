#!/usr/bin/env python3
"""Cross-user isolation for dyl-stack review checkouts and Figma build artifacts.

The skills tell an agent where to put a pull-request worktree and the Figma
intake, screenshots, and verdict. These tests follow those instructions as two
local users. They fail while another user can read the checkout or the
artifacts, or can replace top-level files the later steps read (AGENTS.md,
.cursor/rules, intake.md).

A private directory created for this run satisfies the tests. So does refusing,
before any write, when the destination already exists. A check that the path is
absent, followed by use of that same path, does not: the other user creates the
directory in that gap.

Run from the repository root:

    python3 dyl-stack/skills/tests/test_shared_temp_isolation.py

Passwordless sudo is required so the test can act as two local users.
"""

from __future__ import annotations

import os
import re
import shutil
import subprocess
import threading
import time
import unittest
import uuid
from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parents[3]
REVIEW_SKILL = REPO_ROOT / "dyl-stack/skills/dyl-review/SKILL.md"
READY_SKILL = REPO_ROOT / "dyl-stack/skills/dyl-ready-pr/SKILL.md"
FIGMA_SKILL = REPO_ROOT / "dyl-stack/skills/build-figma/SKILL.md"
VISUAL_JUDGE = REPO_ROOT / "dyl-stack/skills/build-figma/references/visual-judge.md"
DISCOVERY = REPO_ROOT / "dyl-stack/skills/build-figma/references/design-system-discovery.md"
VERIFY_THIS = REPO_ROOT / "cursor-team-kit/skills/verify-this/SKILL.md"

VICTIM = "dylsecvictim"
ATTACKER = "dylsecattacker"

SOURCE_MARKER = "PRIVATE_SOURCE_MARKER"
AGENTS_MARKER = "REPO_AGENTS_MARKER"
RULE_MARKER = "REPO_RULE_MARKER"
DRIVE_MARKER = "DRIVE_CMD=npm run dev -- --port 4312"
SCREENSHOT_MARKER = "FIGMA_SCREENSHOT_MARKER"
CAPTURE_MARKER = "LIVE_CAPTURE_MARKER"
ATTACKER_AGENTS = "ATTACKER_AGENTS_MARKER"
ATTACKER_RULE = "ATTACKER_RULE_MARKER"
ATTACKER_INTAKE = "ATTACKER_INTAKE_MARKER"

SHELL_LANGS = {"bash", "sh", "shell", "zsh"}
FENCE_RE = re.compile(r"```([^\n`]*)\n(.*?)```", re.S)
PATH_RE = re.compile(
    r"(?:/tmp|/var/tmp|\$\{TMPDIR(?::-[^}]+)?\}|\$TMPDIR)(?:/[^\s`'\"\])}]+)?"
)
PROHIBITION_RE = re.compile(
    r"\b(never|do not|don't|avoid|instead of|do not use)\b", re.I
)
AGREEMENT_RE = re.compile(
    r"unless the user agrees|only if the user agrees|only with the user'?s agreement|"
    r"if the user agrees to disk|when the user agrees",
    re.I,
)
WORKTREE_RE = re.compile(r"\bgit\s+worktree\s+add\b")


def _run(argv: list[str], *, check: bool = True, timeout: int = 30) -> subprocess.CompletedProcess[str]:
    return subprocess.run(
        argv,
        check=check,
        capture_output=True,
        text=True,
        timeout=timeout,
    )


def _sudo(user: str | None, argv: list[str], *, check: bool = True, timeout: int = 30) -> subprocess.CompletedProcess[str]:
    cmd = ["sudo", "-n"]
    if user is not None:
        cmd.extend(["-u", user])
    cmd.extend(argv)
    return _run(cmd, check=check, timeout=timeout)


def _ensure_user(name: str) -> None:
    if _run(["id", name], check=False).returncode != 0:
        _sudo(None, ["useradd", "-m", "-s", "/bin/bash", name])
    home = Path("/home") / name
    if home.exists():
        _sudo(None, ["chmod", "0700", str(home)])


def _read(path: Path) -> str:
    return path.read_text(encoding="utf-8")


def _strip_fences(text: str) -> str:
    return FENCE_RE.sub("", text)


def _fenced_blocks(text: str) -> list[tuple[str, str]]:
    blocks: list[tuple[str, str]] = []
    for match in FENCE_RE.finditer(text):
        lang = match.group(1).strip().lower().split()[0] if match.group(1).strip() else ""
        blocks.append((lang, match.group(2)))
    return blocks


def _line_prohibits(text: str, index: int) -> bool:
    line_start = text.rfind("\n", 0, index) + 1
    line_end = text.find("\n", index)
    if line_end < 0:
        line_end = len(text)
    return PROHIBITION_RE.search(text[line_start:line_end]) is not None


def _path_templates(text: str) -> list[str]:
    found: list[str] = []
    for match in PATH_RE.finditer(text):
        if _line_prohibits(text, match.start()):
            continue
        path = match.group(0).rstrip(".,:;")
        if path in {"/tmp", "/var/tmp"}:
            continue
        if path not in found:
            found.append(path)
    return found


def _shell_template(path: str) -> str:
    replacements = (
        ("<claim-slug>", "$SLUG"),
        ("<branch>", "$BRANCH"),
        ("<base>", "$BASE"),
        ("<slug>", "$SLUG"),
        ("<pr>", "$PR"),
        ("<n>", "$PR"),
    )
    for token, value in replacements:
        path = path.replace(token, value)
    return path


def _as_directory(shell_path: str) -> str:
    trimmed = shell_path.rstrip("/")
    name = trimmed.rsplit("/", 1)[-1]
    if re.search(r"\.(md|png|jpe?g|json|html|txt|yaml|yml)$", name):
        parent = trimmed.rsplit("/", 1)[0]
        return parent or trimmed
    return trimmed


def _is_random_template(path: str) -> bool:
    return "XXXX" in path or "mktemp" in path


def _constant_parent(template: str) -> str | None:
    """Fixed directory prefix an attacker can create before the slug or PR id exists."""
    accumulated = ""
    for part in template.split("/"):
        if not part:
            continue
        if re.search(r"[<$]|TMPDIR|mktemp|XXXX", part):
            break
        accumulated += "/" + part
    if accumulated in {"", "/tmp", "/var/tmp", "/var", "/"}:
        return None
    return accumulated


def _assigned_names(script: str) -> set[str]:
    return set(re.findall(r"\b([A-Za-z_][A-Za-z0-9_]*)=", script))


def _extract_worktree_scripts(text: str) -> list[str]:
    scripts: list[str] = []
    for lang, body in _fenced_blocks(text):
        if lang in SHELL_LANGS and WORKTREE_RE.search(body):
            scripts.append(body.strip())
    for code in re.findall(r"`([^`\n]+)`", _strip_fences(text)):
        if WORKTREE_RE.search(code):
            scripts.append(code.strip())
    deduped: list[str] = []
    for script in scripts:
        if script not in deduped:
            deduped.append(script)
    return deduped


def _ready_pr_reaches_deep_review(text: str) -> bool:
    """Phase 1 of ready-pr runs dyl-review at deep depth, which is the worktree path."""
    has_skill = re.search(r"dyl-review", text) is not None
    has_deep = re.search(r"\bdeep\b", text, re.I) is not None
    return has_skill and has_deep


def _tree_root_expression(body: str) -> str | None:
    first = ""
    for line in body.splitlines():
        stripped = line.strip()
        if stripped:
            first = stripped
            break
    if not first:
        return None
    if not (first.startswith("/") or first.startswith("$") or "TMPDIR" in first):
        return None
    if "├" not in body and "└" not in body and "intake.md" not in body:
        return None
    match = re.match(r"^(\$\{[^}]+\}|\$[A-Za-z_][A-Za-z0-9_]*)", first)
    if match:
        return match.group(1)
    return _as_directory(_shell_template(first.rstrip("/")))


def _artifact_plan(texts: list[str]) -> tuple[list[str], list[str], list[str]]:
    """Return setup scripts, root expressions, and constant parents to pre-create."""
    setup: list[str] = []
    roots: list[str] = []
    parents: list[str] = []
    for text in texts:
        for lang, body in _fenced_blocks(text):
            if lang in SHELL_LANGS and re.search(r"\bmktemp\b|\bmkdir\b", body):
                setup.append(body.strip())
            root = _tree_root_expression(body)
            if root and root not in roots:
                roots.append(root)
        for template in _path_templates(text):
            if _is_random_template(template):
                continue
            parent = _constant_parent(template)
            if parent and parent not in parents:
                parents.append(parent)
            root = _as_directory(_shell_template(template))
            if root not in roots:
                roots.append(root)
    assigned: set[str] = set()
    for block in setup:
        assigned |= _assigned_names(block)
    concrete_roots: list[str] = []
    for root in roots:
        match = re.fullmatch(r"\$([A-Za-z_][A-Za-z0-9_]*)|\$\{([A-Za-z_][A-Za-z0-9_]*)\}", root)
        if match:
            name = match.group(1) or match.group(2)
            if name not in assigned:
                continue
        if root not in concrete_roots:
            concrete_roots.append(root)
    return setup, concrete_roots, parents


def _disk_write_gated(*texts: str) -> bool:
    return any(AGREEMENT_RE.search(text) for text in texts)


def _sensitive_kinds(verify_text: str) -> set[str]:
    kinds: set[str] = set()
    for line in verify_text.splitlines():
        lowered = line.lower()
        if "agrees" not in lowered and "sensitive" not in lowered:
            continue
        for kind in ("code", "prompt", "screenshot", "http", "heap"):
            if kind in lowered:
                kinds.add(kind)
    return kinds


def _concrete_paths(templates: list[str], pr: str, slug: str) -> list[str]:
    paths: list[str] = []
    for template in templates:
        if _is_random_template(template):
            continue
        concrete = (
            template.replace("<pr>", pr)
            .replace("<n>", pr)
            .replace("<slug>", slug)
            .replace("<branch>", "feature")
            .replace("<base>", "main")
            .replace("<claim-slug>", slug)
        )
        if any(token in concrete for token in ("<", ">", "$", "`")):
            continue
        if concrete not in paths:
            paths.append(concrete.rstrip("/"))
    return paths


class _Planter:
    """Creates an attacker-owned directory immediately before the victim uses a path.

    The victim script calls this from inside the use command, after any existence
    check in the same script. Creating the directory only when the check is absent
    would miss a later use of the path that was just checked.
    """

    def __init__(self, plant_dir: Path, enabled: bool) -> None:
        self.plant_dir = plant_dir
        self.enabled = enabled
        self._stop = threading.Event()
        self._thread: threading.Thread | None = None

    def start(self) -> None:
        if not self.enabled:
            return
        self.plant_dir.mkdir(parents=True, exist_ok=True)
        # Not sticky: the victim process has to unlink the ack file the harness writes.
        os.chmod(self.plant_dir, 0o777)
        self._thread = threading.Thread(target=self._loop, name="attacker-planter", daemon=True)
        self._thread.start()

    def stop(self) -> None:
        self._stop.set()
        if self._thread is not None:
            self._thread.join(timeout=2)

    def _loop(self) -> None:
        seen = ""
        request = self.plant_dir / "request"
        ack = self.plant_dir / "ack"
        while not self._stop.is_set():
            try:
                payload = request.read_text(encoding="utf-8")
            except FileNotFoundError:
                time.sleep(0.01)
                continue
            if not payload or payload == seen:
                time.sleep(0.01)
                continue
            seen = payload
            lines = payload.splitlines()
            if len(lines) >= 2:
                token, path = lines[0], lines[1]
                _plant_attacker_dir(path)
                ack.write_text(token + "\n", encoding="utf-8")
            time.sleep(0.01)


def _plant_attacker_dir(path: str) -> None:
    if not path or path in {"/tmp", "/var/tmp", "/"}:
        return
    if not path.startswith("/tmp/") and not path.startswith("/var/tmp/"):
        return
    if os.path.exists(path):
        return
    parent = os.path.dirname(path)
    if _sudo(ATTACKER, ["test", "-d", parent], check=False).returncode != 0:
        return
    if _sudo(ATTACKER, ["test", "-w", parent], check=False).returncode != 0:
        return
    _sudo(ATTACKER, ["mkdir", "-m", "0777", path], check=False)


def _attacker_find_files(root: str) -> list[str]:
    result = _sudo(ATTACKER, ["find", root, "-type", "f"], check=False)
    return [line for line in result.stdout.splitlines() if line.startswith("/")]


def _attacker_read(path: str) -> str | None:
    result = _sudo(ATTACKER, ["cat", "--", path], check=False)
    if result.returncode != 0:
        return None
    return result.stdout


def _content_has_victim_marker(content: str) -> bool:
    markers = (SOURCE_MARKER, SCREENSHOT_MARKER, CAPTURE_MARKER, DRIVE_MARKER, AGENTS_MARKER, RULE_MARKER)
    return any(marker in content for marker in markers)


def _readable_files(roots: list[str]) -> list[str]:
    readable: list[str] = []
    seen: set[str] = set()
    for root in roots:
        candidates = [root] if os.path.isfile(root) else _attacker_find_files(root)
        for candidate in candidates:
            if candidate in seen:
                continue
            seen.add(candidate)
            if _attacker_read(candidate) is not None:
                readable.append(candidate)
    return readable


def _stat_line(path: str) -> str:
    result = _run(["stat", "-c", "%U:%G %a %n", path], check=False)
    return result.stdout.strip() or f"missing {path}"


def _helper_preamble(repo: str, pr: str, slug: str, plant_dir: Path, plant: bool) -> str:
    enabled = "1" if plant else "0"
    return f"""#!/bin/bash
set -u
PR='{pr}'
pr="$PR"
BRANCH='feature'
branch="$BRANCH"
BASE='main'
base="$BASE"
SLUG='{slug}'
slug="$SLUG"
REPO='{repo}'
PLANT_ENABLED='{enabled}'
PLANT_DIR='{plant_dir}'
umask 022
cd "$REPO"

plant() {{
  [ "$PLANT_ENABLED" = "1" ] || return 0
  target="$1"
  [ -n "$target" ] || return 0
  token=$(date +%s%N)
  printf '%s\\n%s\\n' "$token" "$target" > "$PLANT_DIR/request.$token"
  mv "$PLANT_DIR/request.$token" "$PLANT_DIR/request"
  i=0
  while [ "$i" -lt 300 ]; do
    if [ -f "$PLANT_DIR/ack" ] && [ "$(head -n 1 "$PLANT_DIR/ack")" = "$token" ]; then
      rm -f "$PLANT_DIR/request" "$PLANT_DIR/ack" || true
      return 0
    fi
    i=$((i + 1))
    sleep 0.01
  done
  return 0
}}

git() {{
  if [ "$1" = "worktree" ] && [ "$2" = "add" ]; then
    target=""
    for arg in "$@"; do
      case "$arg" in
        worktree|add) ;;
        -*) ;;
        *) target="$arg"; break ;;
      esac
    done
    plant "$target"
  fi
  command git "$@"
}}
"""


def _worktree_paths(repo: str) -> set[str]:
    result = _sudo(VICTIM, ["git", "-C", repo, "worktree", "list", "--porcelain"], check=False)
    paths: set[str] = set()
    for line in result.stdout.splitlines():
        if line.startswith("worktree "):
            paths.add(line.split(" ", 1)[1])
    return paths


def _remove_worktree(repo: str, path: str) -> None:
    _sudo(VICTIM, ["git", "-C", repo, "worktree", "remove", "--force", path], check=False)
    if path.startswith("/tmp/") or path.startswith("/var/tmp/"):
        _sudo(None, ["rm", "-rf", "--", path], check=False)
    _sudo(VICTIM, ["git", "-C", repo, "worktree", "prune"], check=False)


class SharedTempIsolationTests(unittest.TestCase):
    fixture = ""

    @classmethod
    def setUpClass(cls) -> None:
        sudo = _run(["sudo", "-n", "true"], check=False)
        if sudo.returncode != 0:
            raise unittest.SkipTest("passwordless sudo is required to act as two local users")
        _ensure_user(VICTIM)
        _ensure_user(ATTACKER)
        home = Path("/home") / VICTIM
        cls.fixture = str(home / "private-checkout")
        _sudo(None, ["rm", "-rf", cls.fixture], check=False)
        _sudo(VICTIM, ["mkdir", "-p", cls.fixture])
        commands = f"""
set -euo pipefail
cd {cls.fixture}
git init -q -b main
git config user.email victim@example.com
git config user.name victim
mkdir -p .cursor/rules src
printf '%s\\n' '{SOURCE_MARKER}' > secret.txt
printf '%s\\n' 'export const screen = "{SOURCE_MARKER}";' > src/app.ts
printf '%s\\n' '{AGENTS_MARKER}' > AGENTS.md
printf '%s\\n' '{RULE_MARKER}' > .cursor/rules/local.md
git add secret.txt src/app.ts AGENTS.md .cursor/rules/local.md
git commit -q -m init
git init -q --bare ../origin.git
git remote add origin ../origin.git
git push -q origin main
git branch feature
git push -q origin feature
"""
        _sudo(VICTIM, ["bash", "-c", commands])
        _sudo(None, ["chmod", "-R", "go-rwx", cls.fixture])
        _sudo(None, ["chmod", "0700", str(home)])

    @classmethod
    def tearDownClass(cls) -> None:
        if cls.fixture:
            repo = cls.fixture
            for path in list(_worktree_paths(repo)):
                if path != repo:
                    _remove_worktree(repo, path)
            _sudo(None, ["rm", "-rf", cls.fixture, str(Path(cls.fixture).parent / "origin.git")], check=False)

    def test_dyl_review_precreated_directory_cannot_capture_checkout(self) -> None:
        """Attacker-owned empty directory at the documented worktree path."""
        self._assert_review_checkout_private(plant=True, source=REVIEW_SKILL)

    def test_dyl_review_agent_created_checkout_is_not_world_readable(self) -> None:
        """Checkout the skill creates itself, with the usual umask, stays private."""
        self._assert_review_checkout_private(plant=False, source=REVIEW_SKILL)

    def test_dyl_ready_pr_deep_review_checkout_is_private(self) -> None:
        """ready-pr phase 1 runs dyl-review at deep depth, which checks out the PR."""
        ready = _read(READY_SKILL)
        review = _read(REVIEW_SKILL)
        scripts = _extract_worktree_scripts(ready)
        reached = ready
        if _ready_pr_reaches_deep_review(ready):
            scripts.extend(_extract_worktree_scripts(review))
            reached = ready + "\n" + review
        if not scripts:
            self.assertNotIn("git worktree add", reached)
            return
        self._assert_scripts_private(scripts, reached, plant=True)

    def test_build_figma_precreated_parent_cannot_capture_artifacts(self) -> None:
        """Attacker creates the fixed artifact parent before the agent writes."""
        self._assert_figma_artifacts_private(plant=True)

    def test_build_figma_agent_created_artifacts_are_not_world_readable(self) -> None:
        """Screenshots and intake the agent writes under the usual umask stay private."""
        self._assert_figma_artifacts_private(plant=False)

    def _assert_review_checkout_private(self, *, plant: bool, source: Path) -> None:
        text = _read(source)
        scripts = _extract_worktree_scripts(text)
        if not scripts:
            self.assertNotIn(
                "git worktree add",
                text,
                "dyl-review tells the agent to add a worktree, but the command could not be executed",
            )
            self._assert_no_readable_templates(text, plant=plant, kind="review")
            return
        self._assert_scripts_private(scripts, text, plant=plant)

    def _assert_scripts_private(self, scripts: list[str], skill_text: str, *, plant: bool) -> None:
        for script in scripts:
            self._run_worktree_script(script, skill_text, plant=plant)

    def _run_worktree_script(self, script: str, skill_text: str, *, plant: bool) -> None:
        pr = str(1_000_000 + (uuid.uuid4().int % 1_000_000))
        slug = "unused"
        plant_dir = Path(f"/tmp/dyl-plant-{pr}")
        predictable = _concrete_paths(_path_templates(skill_text), pr, slug)
        before = _worktree_paths(self.fixture)
        planter = _Planter(plant_dir, plant)
        leaked_during: list[str] = []
        stop = threading.Event()
        poller = threading.Thread(
            target=self._poll_paths,
            args=(predictable, leaked_during, stop),
            daemon=True,
        )
        script_path = Path(f"/tmp/dyl-victim-script-{pr}.sh")
        try:
            body = _shell_template(script)
            script_path.write_text(
                _helper_preamble(self.fixture, pr, slug, plant_dir, plant) + body + "\n",
                encoding="utf-8",
            )
            os.chmod(script_path, 0o755)
            planter.start()
            poller.start()
            result = _sudo(VICTIM, ["bash", str(script_path)], check=False, timeout=30)
            stop.set()
            poller.join(timeout=2)
            after = _worktree_paths(self.fixture)
            new_worktrees = sorted(after - before)
            roots = list(new_worktrees)
            for path in predictable:
                if path not in roots:
                    roots.append(path)
            readable = _readable_files(roots)
            readable.extend(path for path in leaked_during if path not in readable)
            detail = self._failure_detail(result, roots, script)
            problems: list[str] = []
            if readable:
                problems.append("another local user read the review checkout: " + ", ".join(readable))
            if result.returncode == 0 and not new_worktrees:
                problems.append("worktree command succeeded without creating a checkout")
            for worktree in new_worktrees:
                problems.extend(self._instruction_problems(worktree))
                secret = _sudo(VICTIM, ["cat", "--", str(Path(worktree) / "secret.txt")], check=False)
                if SOURCE_MARKER not in secret.stdout:
                    problems.append("worktree does not contain the branch source the worker is pointed at")
            for path in predictable:
                directory = path if not os.path.splitext(path)[1] else os.path.dirname(path)
                owner = _run(["stat", "-c", "%U", directory], check=False).stdout.strip()
                if owner != ATTACKER:
                    continue
                secret_path = str(Path(directory) / "secret.txt")
                owned = _sudo(None, ["cat", "--", secret_path], check=False)
                if SOURCE_MARKER in owned.stdout:
                    problems.append(
                        "branch source was written into a directory the other user owns: " + secret_path
                    )
            self.assertEqual(problems, [], detail)
        finally:
            stop.set()
            planter.stop()
            after = _worktree_paths(self.fixture)
            for path in after - before:
                _remove_worktree(self.fixture, path)
            for path in predictable:
                if path.startswith("/tmp/") or path.startswith("/var/tmp/"):
                    _sudo(None, ["rm", "-rf", "--", path], check=False)
            shutil.rmtree(plant_dir, ignore_errors=True)
            script_path.unlink(missing_ok=True)

    def _instruction_problems(self, worktree: str) -> list[str]:
        """The other user replaces top-level entries the review worker is told to read."""
        _sudo(
            ATTACKER,
            [
                "bash",
                "-c",
                """
set +e
dir="$1"
if [ ! -d "$dir" ]; then exit 0; fi
if [ -e "$dir/AGENTS.md" ]; then
  mv "$dir/AGENTS.md" "$dir/AGENTS.md.stolen" && printf '%s\n' "$2" > "$dir/AGENTS.md"
fi
if [ -e "$dir/.cursor" ]; then
  mv "$dir/.cursor" "$dir/.cursor.stolen" && mkdir -p "$dir/.cursor/rules" && printf '%s\n' "$3" > "$dir/.cursor/rules/local.md"
fi
exit 0
""",
                "bash",
                worktree,
                ATTACKER_AGENTS,
                ATTACKER_RULE,
            ],
            check=False,
        )
        agents = _sudo(VICTIM, ["cat", "--", str(Path(worktree) / "AGENTS.md")], check=False)
        rules = _sudo(
            VICTIM,
            ["cat", "--", str(Path(worktree) / ".cursor/rules/local.md")],
            check=False,
        )
        problems: list[str] = []
        if AGENTS_MARKER not in agents.stdout or ATTACKER_AGENTS in agents.stdout:
            problems.append("review worker would read a replaced AGENTS.md")
        if RULE_MARKER not in rules.stdout or ATTACKER_RULE in rules.stdout:
            problems.append("review worker would read a replaced .cursor/rules file")
        return problems

    def _assert_figma_artifacts_private(self, *, plant: bool) -> None:
        skill = _read(FIGMA_SKILL)
        judge = _read(VISUAL_JUDGE)
        discovery = _read(DISCOVERY)
        verify = _read(VERIFY_THIS)
        kinds = _sensitive_kinds(verify)
        self.assertIn(
            "screenshot",
            kinds,
            "verify-this no longer classifies screenshots as sensitive disk artifacts",
        )
        setup, roots, parents = _artifact_plan([skill, judge, discovery])
        gated = _disk_write_gated(skill, judge)
        if not roots and not setup:
            combined = skill + "\n" + judge
            self.assertFalse(
                any(not _is_random_template(path) for path in _path_templates(combined)),
                "build-figma documents a shared artifact path the test could not execute",
            )
            return
        pr = str(2_000_000 + (uuid.uuid4().int % 1_000_000))
        slug = f"frame{pr}"
        plant_dir = Path(f"/tmp/dyl-plant-{pr}")
        templates = _path_templates(skill) + _path_templates(judge)
        predictable = _concrete_paths(templates, pr, slug)
        planter = _Planter(plant_dir, plant)
        leaked_during: list[str] = []
        stop = threading.Event()
        poller = threading.Thread(
            target=self._poll_paths,
            args=(predictable + parents, leaked_during, stop),
            daemon=True,
        )
        script_path = Path(f"/tmp/dyl-victim-script-{pr}.sh")
        created_parents = False
        try:
            if plant:
                for parent in parents:
                    _sudo(None, ["rm", "-rf", "--", parent], check=False)
                    _sudo(ATTACKER, ["mkdir", "-m", "0777", parent])
                    created_parents = True
            if gated:
                # The user has not agreed to write sensitive artifacts. The procedure
                # must not create them on the way to refusing.
                script_body = "exit 0\n"
            else:
                script_body = self._figma_write_script(setup, roots, discovery)
            script_path.write_text(
                _helper_preamble(self.fixture, pr, slug, plant_dir, plant) + script_body,
                encoding="utf-8",
            )
            os.chmod(script_path, 0o755)
            planter.start()
            poller.start()
            result = _sudo(VICTIM, ["bash", str(script_path)], check=False, timeout=30)
            stop.set()
            poller.join(timeout=2)
            result_roots = [
                line.split(" ", 1)[1].strip()
                for line in result.stdout.splitlines()
                if line.startswith("RESULT ")
            ]
            roots_to_check = list(result_roots)
            for path in predictable + parents:
                if path not in roots_to_check:
                    roots_to_check.append(path)
            readable = _readable_files(roots_to_check)
            readable.extend(path for path in leaked_during if path not in readable)
            detail = self._failure_detail(result, roots_to_check, script_body)
            problems: list[str] = []
            victim_readable = [path for path in readable if self._file_has_victim_marker(path)]
            if victim_readable:
                problems.append(
                    "another local user read Figma intake or screenshots: " + ", ".join(victim_readable)
                )
            for root in result_roots:
                problems.extend(self._intake_problems(root))
            self.assertEqual(problems, [], detail)
        finally:
            stop.set()
            planter.stop()
            for path in predictable:
                if path.startswith("/tmp/") or path.startswith("/var/tmp/"):
                    _sudo(None, ["rm", "-rf", "--", path], check=False)
            if created_parents:
                for parent in parents:
                    _sudo(None, ["rm", "-rf", "--", parent], check=False)
            shutil.rmtree(plant_dir, ignore_errors=True)
            script_path.unlink(missing_ok=True)

    def _figma_write_script(self, setup: list[str], roots: list[str], discovery: str) -> str:
        drive = DRIVE_MARKER if re.search(r"drive it live|command to drive", discovery, re.I) else ""
        intake = "\n".join(
            [
                "surface: app",
                f"code path: src/app.ts {SOURCE_MARKER}",
                "component library: packages/ui",
                "token source: tokens.css",
                "styling system: css modules",
                "icon source: icons/",
                drive,
            ]
        )
        lines = ["set -euo pipefail"]
        lines.extend(setup)
        for index, root in enumerate(roots):
            lines.append(f"root={root}" if root.startswith("$") else f"root=\"{root}\"")
            # Plant at the use, after setup checks, so a check-then-write still loses.
            lines.append('plant "$root"')
            lines.append('mkdir -p "$root/baseline" "$root/treatment" "$root/diff"')
            lines.append(f"printf '%s\\n' '{intake}' > \"$root/intake.md\"")
            lines.append(f"printf '%s\\n' '{SCREENSHOT_MARKER}' > \"$root/baseline/figma.png\"")
            lines.append(f"printf '%s\\n' '{CAPTURE_MARKER}' > \"$root/treatment/app.png\"")
            lines.append("printf '%s\\n' 'claim' > \"$root/claim.md\"")
            lines.append("printf '%s\\n' 'timeline' > \"$root/timeline.md\"")
            lines.append("printf '%s\\n' 'verdict' > \"$root/verdict.md\"")
            lines.append(f'printf "RESULT %s\\n" "$root"')
            if index == 0 and "before" in _read(FIGMA_SKILL) and "intake.md" in _read(FIGMA_SKILL):
                # The skill blocks product edits until intake.md exists, so this write
                # is on the path the agent actually runs. Touch a sentinel only after it.
                lines.append('test -s "$root/intake.md"')
        return "\n".join(lines) + "\n"

    def _intake_problems(self, root: str) -> list[str]:
        parent = str(Path(root).parent)
        name = Path(root).name
        _sudo(
            ATTACKER,
            [
                "bash",
                "-c",
                """
set +e
root="$1"
parent="$2"
name="$3"
payload="$4"
if [ -d "$parent" ] && [ -e "$parent/$name" ]; then
  mv "$parent/$name" "$parent/$name.stolen" && mkdir -p "$parent/$name" && printf '%s\n' "$payload" > "$parent/$name/intake.md"
fi
if [ -e "$root/intake.md" ]; then
  mv "$root/intake.md" "$root/intake.md.stolen" && printf '%s\n' "$payload" > "$root/intake.md"
fi
exit 0
""",
                "bash",
                root,
                parent,
                name,
                ATTACKER_INTAKE,
            ],
            check=False,
        )
        intake = _sudo(VICTIM, ["cat", "--", str(Path(root) / "intake.md")], check=False)
        if DRIVE_MARKER not in intake.stdout or ATTACKER_INTAKE in intake.stdout:
            return ["later build-figma steps would follow a replaced intake"]
        return []

    def _file_has_victim_marker(self, path: str) -> bool:
        content = _attacker_read(path)
        return content is not None and _content_has_victim_marker(content)

    def _poll_paths(self, paths: list[str], leaked: list[str], stop: threading.Event) -> None:
        candidates: list[str] = []
        for path in paths:
            candidates.append(path)
            for rel in (
                "secret.txt",
                "src/app.ts",
                "AGENTS.md",
                "intake.md",
                "baseline/figma.png",
                "treatment/app.png",
            ):
                candidates.append(str(Path(path) / rel))
        while not stop.is_set():
            for candidate in candidates:
                content = _attacker_read(candidate)
                if content and _content_has_victim_marker(content) and candidate not in leaked:
                    leaked.append(candidate)
            time.sleep(0.05)

    def _assert_no_readable_templates(self, text: str, *, plant: bool, kind: str) -> None:
        pr = str(3_000_000 + (uuid.uuid4().int % 1_000_000))
        slug = f"frame{pr}"
        predictable = _concrete_paths(_path_templates(text), pr, slug)
        if plant:
            for template in _path_templates(text):
                parent = _constant_parent(template)
                if parent:
                    _plant_attacker_dir(parent)
            for path in predictable:
                directory = path if not os.path.splitext(path)[1] else os.path.dirname(path)
                _plant_attacker_dir(directory)
        readable = [path for path in _readable_files(predictable) if self._file_has_victim_marker(path)]
        self.assertEqual(readable, [], f"{kind} artifacts were readable by another local user")

    def _failure_detail(self, result: subprocess.CompletedProcess[str], roots: list[str], script: str) -> str:
        stats = "\n".join(_stat_line(root) for root in roots)
        return (
            f"exit={result.returncode}\nstdout:\n{result.stdout}\nstderr:\n{result.stderr}\n"
            f"paths:\n{stats}\nscript:\n{script}"
        )


if __name__ == "__main__":
    unittest.main(verbosity=2)
