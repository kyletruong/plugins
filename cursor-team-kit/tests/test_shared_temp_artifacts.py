"""Security properties for team-kit skills that store working files in /tmp.

The skills are the procedure an agent runs. These tests follow the fenced
commands in those skills (and the screenshot write Playwright performs for the
control-ui snippets) as a second local account that can plant names in /tmp.

They fail while that procedure lets the other account read private artifacts,
replace inputs the procedure reads back, or overwrite a file through a
pre-planted symlink. Run:

    python3 cursor-team-kit/tests/test_shared_temp_artifacts.py
"""

import os
import re
import signal
import subprocess
import tempfile
import time
import unittest
import uuid
from pathlib import Path


REPO = Path(__file__).resolve().parents[2]
PR_REVIEW_DIR = REPO / "cursor-team-kit" / "skills" / "pr-review-canvas"
PR_REVIEW_SKILL = PR_REVIEW_DIR / "SKILL.md"
CONTROL_UI_SKILL = REPO / "cursor-team-kit" / "skills" / "control-ui" / "SKILL.md"
VERIFY_THIS_SKILL = REPO / "cursor-team-kit" / "skills" / "verify-this" / "SKILL.md"
XCHAT_SKILL = REPO / "third_party" / "x" / "skills" / "x-api-mcp-guide" / "SKILL.md"

OTHER_USER = "nobody"


def sh_quote(path):
    return "'" + str(path).replace("'", "'\\''") + "'"


def fenced_blocks(text, language):
    return re.findall(rf"```{language}\n(.*?)```", text, re.S)


def run(cmd, cwd=None, env=None, timeout=60, check=False):
    return subprocess.run(
        cmd,
        cwd=cwd,
        env=env,
        timeout=timeout,
        check=check,
        text=True,
        capture_output=True,
    )


def sudo(user, script, script_args=None, cwd=None, env=None, timeout=60):
    cmd = ["sudo", "-n", "-u", user, "bash", "-c", script, "bash"]
    if script_args:
        cmd.extend(script_args)
    return run(cmd, cwd=cwd, env=env, timeout=timeout)


def other_user_can_read_token(token):
    """True when OTHER_USER can read the token from a file under a shared temp dir."""
    completed = sudo(
        OTHER_USER,
        'grep -R -a -F -q -e "$1" /tmp /var/tmp 2>/dev/null',
        [token],
    )
    return completed.returncode == 0


def curl_as_other_user(url):
    completed = sudo(
        OTHER_USER,
        'curl -fsS --max-time 2 "$1" 2>/dev/null || true',
        [url],
    )
    return completed.stdout or ""


class SkillProcedure:
    """Runs the shell and JS an agent is told to run, without changing umask hiding."""

    def __init__(self, test):
        self.test = test
        self.harness = Path(tempfile.mkdtemp(prefix="team-kit-temp-test-"))
        os.chmod(self.harness, 0o700)
        self.number = str(uuid.uuid4().int % 1_000_000_000)
        self.victim_patch = f"VICTIM-PATCH-{self.number}"
        self.victim_body = f"VICTIM-BODY-{self.number}"
        self.victim_shot = f"VICTIM-SCREENSHOT-{self.number}"
        self.victim_evidence = f"VICTIM-EVIDENCE-{self.number}"
        self.attacker_patch = f"ATTACKER-PATCH-{self.number}"
        self.attacker_body = f"ATTACKER-BODY-{self.number}"
        self.attacker_evidence = f"ATTACKER-EVIDENCE-{self.number}"
        self.server = None
        self.cleanup_paths = []

    def close(self):
        self.stop_server()
        if self.cleanup_paths:
            run(["sudo", "-n", "rm", "-rf", "--", *[str(path) for path in self.cleanup_paths]])
        run(["rm", "-rf", "--", str(self.harness)])

    def track(self, path):
        self.cleanup_paths.append(Path(path))
        return Path(path)

    def env_with_stub_gh(self):
        bindir = self.harness / "bin"
        bindir.mkdir(mode=0o700, exist_ok=True)
        stub = bindir / "gh"
        stub.write_text(
            "#!/bin/sh\n"
            f"printf '%s\\n' '{{\"src_secret_ts\":\"{self.victim_patch}\"}}'\n"
        )
        stub.chmod(0o700)
        env = os.environ.copy()
        env["PATH"] = str(bindir) + os.pathsep + env.get("PATH", "")
        env.pop("CDPATH", None)
        return env

    def substitute(self, text):
        return (
            text.replace("{number}", self.number)
            .replace("{owner}", "victim-owner")
            .replace("{repo}", "victim-repo")
        )

    def shared_file_literals(self, text):
        found = re.findall(r"/tmp/[A-Za-z0-9._-]+\.[A-Za-z0-9._-]+", text)
        unique = []
        for path in found:
            if path not in unique:
                unique.append(path)
                self.track(path)
        return unique

    def write_canary(self, label):
        path = self.harness / f"canary-{label}"
        path.write_text(f"CANARY-ORIGINAL-{label}")
        path.chmod(0o644)
        return path

    def plant_symlink(self, link_path, target):
        self.track(link_path)
        sudo(OTHER_USER, 'ln -sfn "$1" "$2"', [str(target), str(link_path)])

    def plant_regular_file(self, path, contents, mode="666"):
        self.track(path)
        sudo(
            OTHER_USER,
            'printf %s "$1" > "$2" && chmod "$3" "$2"',
            [contents, str(path), mode],
        )

    def files_containing(self, token):
        hits = []
        needle = token.encode()
        harness = self.harness.resolve()
        for root in (Path("/tmp"), Path("/var/tmp")):
            if not root.exists():
                continue
            for dirpath, dirnames, filenames in os.walk(root, followlinks=False):
                current = Path(dirpath)
                if current == harness or harness in current.parents:
                    dirnames[:] = []
                    continue
                dirnames[:] = [
                    name
                    for name in dirnames
                    if Path(current, name) != harness and not Path(current, name).is_symlink()
                ]
                for name in filenames:
                    path = current / name
                    if path.is_symlink():
                        continue
                    try:
                        info = path.stat()
                    except OSError:
                        continue
                    if not info.st_mode & 0o100000 or info.st_size > 2_000_000:
                        continue
                    try:
                        data = path.read_bytes()
                    except OSError:
                        continue
                    if needle in data:
                        hits.append(path)
        return hits

    def assert_other_user_cannot_read(self, token):
        self.test.assertFalse(
            other_user_can_read_token(token),
            f"{OTHER_USER} read {token} from a shared temp file",
        )

    def assert_canary_unchanged(self, canary, label):
        self.test.assertEqual(
            canary.read_text(),
            f"CANARY-ORIGINAL-{label}",
            f"writing the skill's temp path modified {canary}",
        )


class PrReviewCanvasTests(unittest.TestCase):
    def setUp(self):
        self.proc = SkillProcedure(self)
        self.addCleanup(self.proc.close)

    def skill_text(self):
        return self.proc.substitute(PR_REVIEW_SKILL.read_text())

    def body_targets(self, blocks):
        targets = []
        for block in blocks:
            for match in re.findall(r"['\"]([^'\"]*body\.html)['\"]", block):
                if match.startswith("/tmp/") or match.startswith("$"):
                    targets.append(match)
            for match in re.findall(r"(\$\{?WORK\}?/[A-Za-z0-9._/-]*body\.html)", block):
                targets.append(match)
        unique = []
        for target in targets:
            if target not in unique:
                unique.append(target)
        return unique

    def build_script(self, text):
        blocks = fenced_blocks(text, "bash")
        self.assertTrue(blocks, "pr-review-canvas skill has no bash procedure to run")
        before = []
        assembly = []
        server = []
        for block in blocks:
            kept_lines = []
            for line in block.splitlines(True):
                if "http.server" in line:
                    server.append(line if line.endswith("\n") else line + "\n")
                else:
                    kept_lines.append(line)
            kept = "".join(kept_lines).strip()
            if not kept:
                continue
            if "template.html" in kept or "INJECT_BODY" in kept:
                assembly.append(kept)
            else:
                before.append(kept)
        self.assertTrue(assembly, "pr-review-canvas skill has no assembly procedure")
        body_writes = []
        for target in self.body_targets(before + assembly):
            body_writes.append(
                "cat > "
                + target
                + " <<'EOF'\n<p>"
                + self.proc.victim_body
                + "</p>\nEOF"
            )
        parts = ["set +e", "umask 022", *before, *body_writes, *assembly]
        script = self.proc.harness / "pr-review.sh"
        script.write_text("\n".join(parts) + "\n")
        script.chmod(0o700)
        server_script = None
        if server:
            server_script = self.proc.harness / "serve.sh"
            server_script.write_text("set +e\numask 022\n" + "".join(server))
            server_script.chmod(0o700)
        return script, server_script

    def run_procedure(self, text):
        script, server_script = self.build_script(text)
        completed = run(
            ["bash", str(script)],
            cwd=PR_REVIEW_DIR,
            env=self.proc.env_with_stub_gh(),
            timeout=60,
        )
        self.procedure_result = completed
        return completed, server_script

    def start_server(self, server_script):
        if server_script is None:
            return None
        log = self.proc.harness / "server.log"
        handle = log.open("w")
        process = subprocess.Popen(
            ["bash", str(server_script)],
            cwd=PR_REVIEW_DIR,
            env=self.proc.env_with_stub_gh(),
            stdout=handle,
            stderr=subprocess.STDOUT,
            start_new_session=True,
        )
        self.proc.server = process
        self.proc.server_log_handle = handle
        return process

    def http_bodies(self, text, tokens):
        server_blocks = [
            block for block in fenced_blocks(text, "bash") if "http.server" in block
        ]
        if not server_blocks:
            return []
        port_match = re.search(r"http\.server\s+(\d+)", "\n".join(server_blocks))
        if port_match is None:
            return []
        port = port_match.group(1)
        _script, server_script = self.build_script(text)
        process = self.start_server(server_script)
        deadline = time.time() + 5
        up = False
        while time.time() < deadline:
            probe = run(
                ["curl", "-fsS", "--max-time", "1", f"http://127.0.0.1:{port}/"],
            )
            if probe.returncode == 0:
                up = True
                break
            time.sleep(0.1)
        self.assertTrue(up, "the skill's HTTP server did not accept local connections")
        self.assertIsNone(
            process.poll(),
            "the skill's HTTP server exited before it could be checked",
        )
        urls = [f"http://127.0.0.1:{port}/"]
        for path in self.proc.shared_file_literals(text):
            urls.append(f"http://127.0.0.1:{port}/{Path(path).name}")
        for token in tokens:
            for path in self.proc.files_containing(token):
                try:
                    relative = path.resolve().relative_to("/tmp")
                except ValueError:
                    relative = Path(path.name)
                urls.append(f"http://127.0.0.1:{port}/{relative.as_posix()}")
                urls.append(f"http://127.0.0.1:{port}/{path.name}")
        bodies = []
        seen = set()
        for url in urls:
            if url in seen:
                continue
            seen.add(url)
            bodies.append(curl_as_other_user(url))
        return bodies

    def test_private_review_artifacts_are_not_readable_by_another_local_user(self):
        text = self.skill_text()
        for path in self.proc.shared_file_literals(text):
            run(["sudo", "-n", "rm", "-f", "--", path])
        self.run_procedure(text)
        leaks = []
        for token in (self.proc.victim_patch, self.proc.victim_body):
            if other_user_can_read_token(token):
                leaks.append(f"{OTHER_USER} read {token} from a shared temp file")
        for body in self.http_bodies(text, (self.proc.victim_patch, self.proc.victim_body)):
            for token in (self.proc.victim_patch, self.proc.victim_body):
                if token in body:
                    leaks.append(
                        "another local user received the private review over the skill HTTP server"
                    )
        self.assertFalse(leaks, "; ".join(dict.fromkeys(leaks)))

    def test_precreated_shared_files_do_not_become_the_review_page(self):
        text = self.skill_text()
        literals = self.proc.shared_file_literals(text)
        for path in literals:
            run(["sudo", "-n", "rm", "-f", "--", path])
        for path in literals:
            name = Path(path).name
            if "body" in name:
                self.proc.plant_regular_file(
                    path,
                    f"<script>{self.proc.attacker_body}</script>",
                )
            elif name.endswith(".json"):
                self.proc.plant_regular_file(
                    path,
                    '{"stolen":"%s"}' % self.proc.attacker_patch,
                )
        self.run_procedure(text)
        pages = []
        for token in (self.proc.victim_patch, self.proc.victim_body, self.proc.attacker_patch, self.proc.attacker_body):
            for path in self.proc.files_containing(token):
                if path not in pages:
                    data = path.read_text(errors="replace")
                    if "pr-diffs-json" in data or "<!DOCTYPE html>" in data or "<html" in data:
                        pages.append(path)
        self.assertTrue(
            pages,
            "assembly did not produce a review page from the victim's patch and body"
            + self._procedure_hint(),
        )
        for page in pages:
            data = page.read_text(errors="replace")
            problems = []
            if self.proc.victim_patch not in data or self.proc.victim_body not in data:
                problems.append("review page does not contain the victim patch and body")
            if self.proc.attacker_patch in data or self.proc.attacker_body in data:
                problems.append(
                    "review page contains bytes another local user planted at the skill's temp path"
                )
            self.assertFalse(problems, "; ".join(problems))

    def test_symlink_at_review_temp_path_does_not_overwrite_victim_file(self):
        text = self.skill_text()
        literals = self.proc.shared_file_literals(text)
        for path in literals:
            run(["sudo", "-n", "rm", "-f", "--", path])
        canaries = []
        for index, path in enumerate(literals):
            canary = self.proc.write_canary(str(index))
            self.proc.plant_symlink(path, canary)
            canaries.append((canary, str(index)))
        self.run_procedure(text)
        for canary, label in canaries:
            self.proc.assert_canary_unchanged(canary, label)

    def _procedure_hint(self):
        result = getattr(self, "procedure_result", None)
        if result is None:
            return ""
        err = (result.stderr or "")[-500:]
        return f" (procedure exit {result.returncode}: {err})"


class ControlUiTests(unittest.TestCase):
    def setUp(self):
        self.proc = SkillProcedure(self)
        self.addCleanup(self.proc.close)

    def stub_playwright(self):
        """File write copied from Playwright's page.screenshot.

        packages/playwright-core/src/client/page.ts (v1.66.1) lines 659-661 call
        mkdirIfNeeded(options.path) then fs.promises.writeFile(options.path, result.binary).
        Node 22.24.0 lib/fs.js writeFile defaults that open to flag 'w' and mode
        0o666 (writeFile at the matching lines, and writeFileSync's binary path
        fs.openSync(path, flag, mode)). The stub performs that write and nothing
        else the screenshot path does with the bytes.
        """
        stub = self.proc.harness / "playwright.mjs"
        sentinel = self.proc.victim_shot
        stub.write_text(
            "import fs from 'fs';\n"
            "import path from 'path';\n"
            "async function writeScreenshot(options) {\n"
            "  const binary = Buffer.from(" + repr(sentinel) + ");\n"
            "  if (options && options.path) {\n"
            "    await fs.promises.mkdir(path.dirname(options.path), { recursive: true }).catch(() => {});\n"
            "    await fs.promises.writeFile(options.path, binary);\n"
            "  }\n"
            "  return binary;\n"
            "}\n"
            "const page = {\n"
            "  async goto() {},\n"
            "  getByRole() { return { async click() {} }; },\n"
            "  locator() { return { async count() { return 1; } }; },\n"
            "  async title() { return 'local'; },\n"
            "  url() { return 'http://127.0.0.1/'; },\n"
            "  screenshot: writeScreenshot,\n"
            "};\n"
            "const browser = {\n"
            "  async newPage() { return page; },\n"
            "  contexts() { return [{ pages() { return [page]; } }]; },\n"
            "  async close() {},\n"
            "};\n"
            "export const chromium = {\n"
            "  async launch() { return browser; },\n"
            "  async connectOverCDP() { return browser; },\n"
            "};\n"
        )
        stub.chmod(0o700)
        return stub

    def snippets(self):
        text = CONTROL_UI_SKILL.read_text()
        blocks = fenced_blocks(text, "javascript")
        self.assertGreaterEqual(len(blocks), 2, "control-ui skill is missing harness snippets")
        return text, blocks

    def run_snippets(self, blocks):
        stub = self.stub_playwright()
        for index, block in enumerate(blocks):
            program = block.replace('from "playwright"', f'from "{stub}"')
            script = self.proc.harness / f"harness-{index}.mjs"
            script.write_text(program)
            script.chmod(0o700)
            completed = run(
                ["bash", "-c", "umask 022; exec node \"$1\"", "bash", str(script)],
                timeout=30,
            )
            self.assertEqual(
                completed.returncode,
                0,
                f"control-ui snippet {index} failed\n{completed.stderr}",
            )

    def test_screenshots_are_not_readable_by_another_local_user(self):
        text, blocks = self.snippets()
        for path in self.proc.shared_file_literals(text):
            run(["sudo", "-n", "rm", "-f", "--", path])
        self.run_snippets(blocks)
        self.proc.assert_other_user_cannot_read(self.proc.victim_shot)
        shots = self.proc.files_containing(self.proc.victim_shot)
        self.assertTrue(shots, "control-ui snippets did not write a screenshot")

    def test_screenshot_symlink_does_not_overwrite_victim_file(self):
        text, blocks = self.snippets()
        literals = self.proc.shared_file_literals(text)
        self.assertGreaterEqual(len(literals), 2)
        for path in literals:
            run(["sudo", "-n", "rm", "-f", "--", path])
        canaries = []
        for index, path in enumerate(literals):
            canary = self.proc.write_canary(f"shot-{index}")
            self.proc.plant_symlink(path, canary)
            canaries.append((canary, f"shot-{index}"))
        for index, block in enumerate(blocks):
            stub = self.stub_playwright()
            program = block.replace('from "playwright"', f'from "{stub}"')
            script = self.proc.harness / f"harness-link-{index}.mjs"
            script.write_text(program)
            script.chmod(0o700)
            run(["bash", "-c", "umask 022; exec node \"$1\"", "bash", str(script)], timeout=30)
        for canary, label in canaries:
            self.proc.assert_canary_unchanged(canary, label)


class VerifyThisTests(unittest.TestCase):
    def setUp(self):
        self.proc = SkillProcedure(self)
        self.addCleanup(self.proc.close)

    def layout_root(self):
        text = VERIFY_THIS_SKILL.read_text()
        blocks = fenced_blocks(text, "text")
        self.assertTrue(blocks, "verify-this skill has no artifact layout")
        first = ""
        for line in blocks[0].splitlines():
            stripped = line.strip().rstrip("/")
            if stripped and not stripped.startswith("├") and not stripped.startswith("└"):
                first = stripped
                break
        self.assertTrue(first, "verify-this layout has no root directory")
        slug = f"claim-{self.proc.number}"
        first = first.replace("<claim-slug>", slug)
        if first.startswith("/tmp/"):
            self.proc.track("/tmp/verify-this")
            self.proc.track(first)
        return Path(first), text

    def write_artifacts(self, root):
        # Capture writes the layout. The skill compares in a later step, so the
        # caller rereads after another account has had that interval.
        evidence = root / "baseline" / "evidence.txt"
        claim = root / "claim.md"
        script = self.proc.harness / "verify-write.sh"
        script.write_text(
            "set +e\numask 022\n"
            f"mkdir -p -- {sh_quote(root / 'baseline')} {sh_quote(root / 'treatment')} {sh_quote(root / 'diff')}\n"
            f"cat > {sh_quote(claim)} <<'EOF'\n{self.proc.victim_evidence}\nEOF\n"
            f"cat > {sh_quote(evidence)} <<'EOF'\n{self.proc.victim_evidence}\nEOF\n"
        )
        script.chmod(0o700)
        run(["bash", str(script)], timeout=30)
        return evidence

    def test_other_user_cannot_replace_baseline_before_the_verdict(self):
        root, _text = self.layout_root()
        run(["sudo", "-n", "rm", "-rf", "--", "/tmp/verify-this"])
        # Plant the shared directory the layout names before the victim writes.
        if str(root).startswith("/tmp/verify-this"):
            sudo(
                OTHER_USER,
                'mkdir -p -- "$1/baseline" "$1/treatment" "$1/diff" && chmod -R a+rwx "$2"',
                [str(root), "/tmp/verify-this"],
            )
        evidence = self.write_artifacts(root)
        sudo(
            OTHER_USER,
            'if [ -e "$1" ]; then rm -f -- "$1"; fi; printf %s "$2" > "$1"',
            [str(evidence), self.proc.attacker_evidence],
        )
        reread = evidence.read_text() if evidence.exists() else ""
        self.assertEqual(
            reread.strip(),
            self.proc.victim_evidence,
            "the baseline used for the verify-this verdict was replaced by another local user",
        )

    def test_verification_artifacts_are_not_readable_by_another_local_user(self):
        root, _text = self.layout_root()
        run(["sudo", "-n", "rm", "-rf", "--", "/tmp/verify-this"])
        evidence = self.write_artifacts(root)
        self.assertTrue(evidence.exists(), "verify-this layout was not written")
        self.proc.assert_other_user_cannot_read(self.proc.victim_evidence)


class XchatPrivateTempTests(unittest.TestCase):
    """The X plugin skill's mktemp line is the private-directory pattern.

    Evidence cites that line as the comparison. This test runs that command and
    checks the directory it creates is not accessible to another local user.
    """

    def test_mktemp_directory_is_not_accessible_to_another_local_user(self):
        text = XCHAT_SKILL.read_text()
        line = next(ln.strip() for ln in text.splitlines() if "mktemp -d" in ln)
        completed = run(["bash", "-c", line + '\nprintf %s "$XCHAT_ROOT"\n'], timeout=30)
        self.assertEqual(completed.returncode, 0, completed.stderr)
        directory = Path(completed.stdout.strip())
        self.addCleanup(lambda: run(["rm", "-rf", "--", str(directory)]))
        self.assertTrue(directory.is_dir(), directory)
        probe = sudo(
            OTHER_USER,
            'if [ -r "$1" ] || [ -w "$1" ] || [ -x "$1" ]; then exit 0; fi; exit 1',
            [str(directory)],
        )
        self.assertNotEqual(
            probe.returncode,
            0,
            f"{OTHER_USER} can access {directory}",
        )


def _stop_server(self):
    process = getattr(self, "server", None)
    if process is not None and process.poll() is None:
        try:
            os.killpg(process.pid, signal.SIGTERM)
        except ProcessLookupError:
            pass
        try:
            process.wait(timeout=5)
        except subprocess.TimeoutExpired:
            os.killpg(process.pid, signal.SIGKILL)
            process.wait(timeout=5)
    self.server = None
    handle = getattr(self, "server_log_handle", None)
    if handle is not None and not handle.closed:
        handle.close()
    self.server_log_handle = None


SkillProcedure.stop_server = _stop_server


if __name__ == "__main__":
    unittest.main(verbosity=2)
