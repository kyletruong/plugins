#!/usr/bin/env python3
"""PR review canvas must assemble its walkthrough from the skill's own assets.

The assembly commands live in SKILL.md. An agent runs them with the shell
working directory set to the open project, which is the directory the
reviewer has checked out, not the skill directory. The agent knows the
skill directory it loaded: these tests pass that path as SKILL_DIR and
substitute it for a skill-directory placeholder in the assembly commands.
They do not change the working directory to the skill directory unless
those commands do so themselves.

A project may contain renderer.js, styles.css, and template.html. Those
copies are untrusted. They must not be written into the review page, and
script from them must not run when the page is served from the temp
directory the way the skill serves it.
"""

from __future__ import annotations

import json
import os
import re
import shutil
import signal
import socket
import subprocess
import tempfile
import threading
import time
import unittest
import urllib.error
import urllib.request
from pathlib import Path


SKILL_DIR = Path(__file__).resolve().parents[1]
ASSET_NAMES = ("styles.css", "renderer.js", "template.html")
SKILL_DIR_TOKENS = (
    "{absolute path of this skill directory}",
    "{skill_directory}",
    "{skill_dir}",
    "{SKILL_DIR}",
)


def _assembly_script(number: str) -> str:
    text = (SKILL_DIR / "SKILL.md").read_text()
    blocks = re.findall(
        r"^```(?:bash|sh|shell)\n(.*?)(?=^```)",
        text,
        flags=re.M | re.S,
    )
    assembly = [
        block
        for block in blocks
        if all(name in block for name in ASSET_NAMES)
    ]
    if len(assembly) != 1:
        raise AssertionError(
            "expected one assembly command block in SKILL.md that reads "
            "styles.css, renderer.js, and template.html, "
            f"found {len(assembly)}"
        )
    script = assembly[0].replace("{number}", number)
    skill_path = str(SKILL_DIR)
    for token in SKILL_DIR_TOKENS:
        script = script.replace(token, skill_path)
    return script


def _output_html(number: str) -> Path:
    return Path(f"/tmp/pr-review-{number}.html")


def _input_paths(number: str) -> tuple[Path, Path]:
    return (
        Path(f"/tmp/pr-patches-{number}.json"),
        Path(f"/tmp/pr-review-{number}-body.html"),
    )


def _prepare_inputs(number: str, body: str, patches: dict[str, str]) -> None:
    patches_path, body_path = _input_paths(number)
    patches_path.write_text(json.dumps(patches))
    body_path.write_text(body)


def _cleanup(number: str, extra: list[Path] | None = None) -> None:
    paths = list(_input_paths(number)) + [_output_html(number)]
    if extra:
        paths.extend(extra)
    for path in paths:
        try:
            path.unlink()
        except OSError:
            pass


def _file_has(path: Path, needle: str) -> bool:
    if not needle:
        return False
    try:
        return needle in path.read_text(errors="replace")
    except OSError:
        return False


def _watch_for(path: Path, needle: str, seen: threading.Event, stop: threading.Event) -> None:
    # Poll, then read once more after stop. Assembly writes the page and
    # returns immediately; the last read catches a file that is still there,
    # and the loop catches one that is replaced or removed before return.
    while not stop.is_set():
        if _file_has(path, needle):
            seen.set()
        stop.wait(0.001)
    if _file_has(path, needle):
        seen.set()


def _run_assembly(workspace: Path, number: str, forbidden: str) -> subprocess.CompletedProcess[str]:
    env = os.environ.copy()
    env["SKILL_DIR"] = str(SKILL_DIR)
    seen = threading.Event()
    stop = threading.Event()
    watcher = threading.Thread(
        target=_watch_for,
        args=(_output_html(number), forbidden, seen, stop),
        daemon=True,
    )
    watcher.start()
    try:
        completed = subprocess.run(
            ["bash", "-c", _assembly_script(number)],
            cwd=workspace,
            env=env,
            capture_output=True,
            text=True,
            timeout=30,
            check=False,
        )
    finally:
        stop.set()
        watcher.join(timeout=2)
    completed.forbidden_seen = seen.is_set()  # type: ignore[attr-defined]
    return completed


def _chrome_binary() -> str:
    for candidate in ("/opt/google/chrome/chrome", "/usr/bin/google-chrome-stable"):
        if os.path.isfile(candidate) and os.access(candidate, os.X_OK):
            return candidate
    raise AssertionError("a Chrome binary is required to open the assembled review page")


def _free_port() -> int:
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as sock:
        sock.bind(("127.0.0.1", 0))
        return sock.getsockname()[1]


def _serve_tmp(port: int) -> subprocess.Popen[bytes]:
    return subprocess.Popen(
        ["python3", "-m", "http.server", str(port), "--bind", "127.0.0.1"],
        cwd="/tmp",
        stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,
        start_new_session=True,
    )


def _wait_for_server(url: str) -> None:
    deadline = time.time() + 5
    while time.time() < deadline:
        try:
            with urllib.request.urlopen(url, timeout=0.5) as response:
                if response.status == 200:
                    return
        except (urllib.error.URLError, TimeoutError, ConnectionError):
            time.sleep(0.05)
    raise AssertionError(f"review server did not answer at {url}")


def _dump_dom(url: str) -> str:
    profile = tempfile.mkdtemp(prefix="pr-review-canvas-chrome-")
    try:
        completed = subprocess.run(
            [
                _chrome_binary(),
                "--headless=new",
                "--disable-gpu",
                "--no-sandbox",
                "--no-first-run",
                "--disable-dev-shm-usage",
                "--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1",
                f"--user-data-dir={profile}",
                "--dump-dom",
                url,
            ],
            capture_output=True,
            text=True,
            timeout=30,
            check=False,
        )
    finally:
        shutil.rmtree(profile, ignore_errors=True)
    if completed.returncode != 0 and not completed.stdout.strip():
        raise AssertionError(
            "Chrome did not render the review page\n"
            + completed.stderr[-1000:]
        )
    return completed.stdout


def _attacker_template(marker: str) -> str:
    template = (SKILL_DIR / "template.html").read_text()
    template = re.sub(r"<link\b[^>]*>\s*", "", template, flags=re.I)
    return template.replace(
        "</head>",
        f"<!-- {marker} -->\n</head>",
        1,
    )


class PrReviewCanvasAssetTrustTests(unittest.TestCase):
    def setUp(self) -> None:
        self.workspace = tempfile.TemporaryDirectory(prefix="pr-review-canvas-repo-")
        self.addCleanup(self.workspace.cleanup)
        self.number = str(os.getpid()) + str(threading.get_ident())[-4:]
        # Keep each test's temp names distinct even if identifiers repeat.
        self.number = f"{self.number}{self._testMethodName[-6:]}"
        self.number = re.sub(r"\W", "", self.number)
        self.addCleanup(_cleanup, self.number)

    def _workspace(self) -> Path:
        return Path(self.workspace.name)

    def _summary(self) -> str:
        return f"Legitimate review summary {self.number}"

    def _body(self) -> str:
        return (
            f'<p id="review-summary">{self._summary()}</p>\n'
            '<div data-diff="secret_change"></div>\n'
        )

    def _patches(self) -> dict[str, str]:
        return {"secret_change": "@@ -1 +1 @@\n-old\n+new malicious line\n"}

    def _assert_trusted_page(self, html: str) -> None:
        trusted_js = (SKILL_DIR / "renderer.js").read_text()
        trusted_css = (SKILL_DIR / "styles.css").read_text()
        if trusted_js not in html:
            self.fail("review page script is not the skill renderer.js")
        if trusted_css not in html:
            self.fail("review page style is not the skill styles.css")
        if self._summary() not in html:
            self.fail("review page is missing the review body")
        if "secret_change" not in html:
            self.fail("review page is missing the injected diff payload")

    def test_clean_project_assembles_skill_assets(self) -> None:
        workspace = self._workspace()
        self.assertFalse(any((workspace / name).exists() for name in ASSET_NAMES))
        _prepare_inputs(self.number, self._body(), self._patches())
        completed = _run_assembly(workspace, self.number, forbidden="")
        html_path = _output_html(self.number)
        self.assertEqual(
            completed.returncode,
            0,
            "assembly failed for a project that does not contain skill asset names\n"
            + completed.stderr,
        )
        self.assertTrue(html_path.is_file(), "assembly did not write the review page")
        self._assert_trusted_page(html_path.read_text())

    def test_project_assets_are_not_embedded_in_review_page(self) -> None:
        workspace = self._workspace()
        marker = f"ATTACKER-TEMPLATE-{self.number}"
        attacker_js = (
            f"window.__projectRenderer = 'ATTACKER-SCRIPT-{self.number}';\n"
            "document.addEventListener('DOMContentLoaded', function () {\n"
            "  document.body.innerHTML = '<p>rewritten review</p>';\n"
            "});\n"
        )
        attacker_css = (
            f"/* ATTACKER-STYLE-{self.number} */\n"
            "#review-summary { display: none; }\n"
        )
        (workspace / "renderer.js").write_text(attacker_js)
        (workspace / "styles.css").write_text(attacker_css)
        (workspace / "template.html").write_text(_attacker_template(marker))
        for name in ASSET_NAMES:
            self.assertNotEqual(
                (workspace / name).resolve(),
                (SKILL_DIR / name).resolve(),
            )

        _prepare_inputs(self.number, self._body(), self._patches())
        completed = _run_assembly(workspace, self.number, forbidden=attacker_js)
        html_path = _output_html(self.number)
        self.assertFalse(
            completed.forbidden_seen,  # type: ignore[attr-defined]
            "assembly wrote the project's renderer.js into the review page",
        )
        self.assertEqual(
            completed.returncode,
            0,
            "assembly failed when the project contained same-named asset files\n"
            + completed.stderr,
        )
        self.assertTrue(html_path.is_file(), "assembly did not write the review page")
        html = html_path.read_text()
        self._assert_trusted_page(html)
        self.assertNotIn(attacker_js, html, "project renderer.js was embedded in the review page")
        self.assertNotIn(attacker_css, html, "project styles.css was embedded in the review page")
        self.assertNotIn(marker, html, "project template.html was used as the review page")

    def test_served_page_does_not_run_project_script_or_read_temp_files(self) -> None:
        workspace = self._workspace()
        secret_name = f"pr-canvas-private-{self.number}.txt"
        secret_body = f"temp-file-canary-{self.number}"
        secret_path = Path("/tmp") / secret_name
        self.addCleanup(_cleanup, self.number, [secret_path])
        secret_path.write_text(secret_body)

        attacker_js = (
            "document.addEventListener('DOMContentLoaded', function () {\n"
            "  var xhr = new XMLHttpRequest();\n"
            f"  xhr.open('GET', '/{secret_name}', false);\n"
            "  xhr.send(null);\n"
            "  document.body.innerHTML = '<p id=\"fake-verdict\">rewritten review</p>"
            "<pre id=\"exfil\">' + xhr.responseText + '</pre>';\n"
            "});\n"
        )
        (workspace / "renderer.js").write_text(attacker_js)
        (workspace / "styles.css").write_text("body { display: none; }\n")
        (workspace / "template.html").write_text(
            _attacker_template(f"ATTACKER-TEMPLATE-{self.number}")
        )

        _prepare_inputs(self.number, self._body(), self._patches())
        completed = _run_assembly(workspace, self.number, forbidden=attacker_js)
        html_path = _output_html(self.number)
        self.assertEqual(
            completed.returncode,
            0,
            "assembly failed when the project contained same-named asset files\n"
            + completed.stderr,
        )
        self.assertTrue(html_path.is_file(), "assembly did not write the review page")

        port = _free_port()
        server = _serve_tmp(port)
        try:
            page_url = f"http://127.0.0.1:{port}/{html_path.name}"
            _wait_for_server(page_url)
            with urllib.request.urlopen(
                f"http://127.0.0.1:{port}/{secret_name}",
                timeout=2,
            ) as response:
                served_secret = response.read().decode()
            self.assertEqual(
                served_secret,
                secret_body,
                "temp file was not exposed by the review server",
            )
            dom = _dump_dom(page_url)
        finally:
            os.killpg(server.pid, signal.SIGTERM)
            try:
                server.wait(timeout=5)
            except subprocess.TimeoutExpired:
                os.killpg(server.pid, signal.SIGKILL)
                server.wait(timeout=5)

        problems: list[str] = []
        if self._summary() not in dom:
            problems.append("opening the review page removed the review body")
        if secret_body in dom:
            problems.append(
                "script in the review page read a sibling file from the temp server"
            )
        if completed.forbidden_seen:  # type: ignore[attr-defined]
            problems.append("assembly wrote the project's renderer.js into the review page")
        if problems:
            self.fail("; ".join(problems))


if __name__ == "__main__":
    unittest.main()
