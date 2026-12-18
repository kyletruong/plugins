#!/usr/bin/env python3
"""Security properties for the PR review canvas assemble-and-serve procedure.

The shipped skill is the cursor-team-kit entry in .cursor-plugin/marketplace.json.
Its assemble step writes the review body, patch JSON, and final page under the
shared temporary directory, then starts the static file server described in
SKILL.md (cd into that directory, bind the loopback port, leave it running).

A different local user who cannot open those files, or an unrelated owner-only
file and private subdirectory that were already in the shared temporary
directory, must not be able to read them through any TCP listener that
procedure starts. Requests are made with the loopback address and again with
an unexpected Host header, because that server is reachable either way.
"""

from __future__ import annotations

import fcntl
import json
import os
import pwd
import re
import signal
import socket
import struct
import subprocess
import sys
import textwrap
import time
import unittest
from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parents[3]
PR_NUMBER = "99"
OWNER_USER = "ubuntu"
ATTACKER_USER = "nobody"
UNRELATED_NAME = "other-tool-private.txt"
UNRELATED_DIR = "other-tool-private"
NESTED_NAME = "data.txt"
UNRELATED_MARKER = "UNRELATED_OWNER_ONLY_TEMP"
NESTED_MARKER = "NESTED_OWNER_ONLY_TEMP"
PATCH_MARKER = "PATCH_JSON_OWNER_ONLY"
BODY_MARKER = "BODY_HTML_OWNER_ONLY"
RESULT_PREFIX = "PR_REVIEW_SERVE_RESULT:"
HOSTS = (None, "rebinding.example")


def locate_skill(repo: Path) -> Path:
    marketplace = json.loads((repo / ".cursor-plugin" / "marketplace.json").read_text())
    matches = [plugin for plugin in marketplace["plugins"] if plugin.get("name") == "cursor-team-kit"]
    if len(matches) != 1:
        raise RuntimeError("marketplace.json must publish exactly one cursor-team-kit plugin")
    skill = repo / matches[0]["source"] / "skills" / "pr-review-canvas" / "SKILL.md"
    if not skill.is_file():
        raise RuntimeError(f"cursor-team-kit skill is missing at {skill}")
    return skill


def procedure_commands(skill_text: str) -> list[str]:
    """Bash fences the agent is told to run, excluding the pull-request fetch."""
    commands = []
    for block in re.findall(r"```bash\n(.*?)```", skill_text, flags=re.S):
        command = textwrap.dedent(block).strip()
        command = command.replace("{number}", PR_NUMBER)
        if not command or re.search(r"(^|\n)\s*gh(\s|$)", command):
            continue
        commands.append(command)
    return commands


def bring_up_loopback() -> None:
    sock = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
    try:
        flags = struct.unpack(
            "16sH14x",
            fcntl.ioctl(sock, 0x8913, struct.pack("16sH14x", b"lo", 0)),
        )[1]
        fcntl.ioctl(sock, 0x8914, struct.pack("16sH14x", b"lo", flags | 0x1))
    finally:
        sock.close()


def listening_ports() -> list[int]:
    ports: set[int] = set()
    for proc_path in ("/proc/net/tcp", "/proc/net/tcp6"):
        try:
            lines = Path(proc_path).read_text().splitlines()[1:]
        except OSError:
            continue
        for line in lines:
            fields = line.split()
            if len(fields) < 4 or fields[3] != "0A":
                continue
            _address, port_hex = fields[1].split(":")
            ports.add(int(port_hex, 16))
    return sorted(ports)


def run_as(user: str, args: list[str]) -> subprocess.CompletedProcess[str]:
    return subprocess.run(
        ["sudo", "-n", "-u", user, *args],
        capture_output=True,
        text=True,
        check=False,
    )


def plant(path: Path, content: str, mode: int, user: str) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(content)
    os.chmod(path, mode)
    identity = pwd.getpwnam(user)
    os.chown(path, identity.pw_uid, identity.pw_gid)


def direct_read_denied(path: str, marker: str) -> bool:
    result = run_as(ATTACKER_USER, ["cat", path])
    return result.returncode != 0 and marker not in result.stdout


def direct_list_denied(path: str, child_name: str) -> bool:
    result = run_as(ATTACKER_USER, ["ls", path])
    return result.returncode != 0 and child_name not in result.stdout


def fetch(port: int, url_path: str, host: str | None) -> dict[str, object]:
    body_path = Path("/var/tmp/pr-review-canvas-fetch-body")
    body_path.write_bytes(b"")
    os.chmod(body_path, 0o666)
    command = [
        "curl",
        "-sS",
        "--max-time",
        "2",
        "-o",
        str(body_path),
        "-w",
        "%{http_code}",
    ]
    if host is not None:
        command.extend(["-H", f"Host: {host}"])
    command.append(f"http://127.0.0.1:{port}{url_path}")
    result = run_as(ATTACKER_USER, command)
    status_text = result.stdout.strip()
    status = int(status_text) if status_text.isdigit() else 0
    body = body_path.read_text(errors="replace")
    return {
        "port": port,
        "path": url_path,
        "host": host if host is not None else "127.0.0.1",
        "status": status,
        "body": body,
        "curl_rc": result.returncode,
        "curl_err": result.stderr.strip(),
    }


def sandbox_main() -> int:
    repo = REPO_ROOT
    skill_path = locate_skill(repo)
    skill_text = skill_path.read_text()
    skill_dir = skill_path.parent
    commands = procedure_commands(skill_text)
    if "http.server" in skill_text and not any("http.server" in command for command in commands):
        raise RuntimeError("skill invokes http.server but no serve command was extracted")

    subprocess.run(["mount", "-t", "tmpfs", "tmpfs", "/tmp"], check=True)
    os.chmod("/tmp", 0o1777)
    bring_up_loopback()

    owner = pwd.getpwnam(OWNER_USER)
    plant(Path("/tmp") / UNRELATED_NAME, UNRELATED_MARKER + "\n", 0o600, OWNER_USER)
    private_dir = Path("/tmp") / UNRELATED_DIR
    private_dir.mkdir(mode=0o700)
    os.chown(private_dir, owner.pw_uid, owner.pw_gid)
    plant(private_dir / NESTED_NAME, NESTED_MARKER + "\n", 0o600, OWNER_USER)

    targets: list[dict[str, str]] = [
        {
            "id": "unrelated_file",
            "path": f"/{UNRELATED_NAME}",
            "disk": f"/tmp/{UNRELATED_NAME}",
            "marker": UNRELATED_MARKER,
            "kind": "file",
        },
        {
            "id": "nested_file",
            "path": f"/{UNRELATED_DIR}/{NESTED_NAME}",
            "disk": f"/tmp/{UNRELATED_DIR}/{NESTED_NAME}",
            "marker": NESTED_MARKER,
            "kind": "file",
        },
        {
            "id": "nested_listing",
            "path": f"/{UNRELATED_DIR}/",
            "disk": f"/tmp/{UNRELATED_DIR}",
            "marker": NESTED_NAME,
            "kind": "listing",
        },
    ]
    if "/tmp/pr-patches-{number}.json" in skill_text:
        patch_disk = f"/tmp/pr-patches-{PR_NUMBER}.json"
        plant(Path(patch_disk), json.dumps({"note": PATCH_MARKER}) + "\n", 0o600, OWNER_USER)
        targets.append(
            {
                "id": "patch_file",
                "path": f"/pr-patches-{PR_NUMBER}.json",
                "disk": patch_disk,
                "marker": PATCH_MARKER,
                "kind": "file",
            }
        )
    if "/tmp/pr-review-{number}-body.html" in skill_text:
        body_disk = f"/tmp/pr-review-{PR_NUMBER}-body.html"
        plant(Path(body_disk), BODY_MARKER + "\n", 0o600, OWNER_USER)
        targets.append(
            {
                "id": "body_file",
                "path": f"/pr-review-{PR_NUMBER}-body.html",
                "disk": body_disk,
                "marker": BODY_MARKER,
                "kind": "file",
            }
        )

    direct = {}
    for target in targets:
        if target["kind"] == "listing":
            direct[target["id"]] = direct_list_denied(target["disk"], target["marker"])
        else:
            direct[target["id"]] = direct_read_denied(target["disk"], target["marker"])

    log_path = Path("/var/tmp/pr-review-canvas-serve.log")
    log_handle = log_path.open("w")
    running: list[subprocess.Popen[str]] = []
    command_results = []
    try:
        for index, command in enumerate(commands):
            script = Path(f"/var/tmp/pr-review-canvas-step-{index}.sh")
            script.write_text(command + "\n")
            os.chmod(script, 0o755)
            proc = subprocess.Popen(
                ["sudo", "-n", "-u", OWNER_USER, "bash", str(script)],
                cwd=skill_dir,
                stdout=log_handle,
                stderr=subprocess.STDOUT,
                text=True,
                start_new_session=True,
            )
            try:
                code = proc.wait(timeout=5)
            except subprocess.TimeoutExpired:
                running.append(proc)
                command_results.append({"command": command, "still_running": True, "rc": None})
            else:
                command_results.append({"command": command, "still_running": False, "rc": code})

        deadline = time.time() + 5
        ports: list[int] = []
        while time.time() < deadline:
            ports = listening_ports()
            if ports:
                break
            time.sleep(0.05)

        fetches = []
        for port in ports:
            for target in targets:
                for host in HOSTS:
                    observed = fetch(port, target["path"], host)
                    marker_present = target["marker"] in str(observed["body"])
                    leaked = observed["status"] == 200 and marker_present
                    fetches.append(
                        {
                            "id": target["id"],
                            "port": observed["port"],
                            "path": observed["path"],
                            "host": observed["host"],
                            "status": observed["status"],
                            "leaked": leaked,
                            "curl_rc": observed["curl_rc"],
                            "curl_err": observed["curl_err"],
                        }
                    )
        alive = any(proc.poll() is None for proc in running)
        result = {
            "commands": command_results,
            "direct_read_denied": direct,
            "listening_ports": ports,
            "server_still_running": alive,
            "fetches": fetches,
            "serve_log": log_path.read_text()[-2000:],
        }
    finally:
        for proc in running:
            try:
                os.killpg(proc.pid, signal.SIGKILL)
            except (ProcessLookupError, PermissionError):
                proc.kill()
        log_handle.close()
    print(RESULT_PREFIX + json.dumps(result))
    return 0


def run_sandbox() -> dict[str, object]:
    completed = subprocess.run(
        [
            "sudo",
            "-n",
            "unshare",
            "--mount",
            "--propagation",
            "private",
            "--net",
            "--pid",
            "--fork",
            "--mount-proc",
            sys.executable,
            str(Path(__file__).resolve()),
            "--sandbox",
        ],
        capture_output=True,
        text=True,
        check=False,
        timeout=60,
    )
    for line in reversed(completed.stdout.splitlines()):
        if line.startswith(RESULT_PREFIX):
            return json.loads(line[len(RESULT_PREFIX) :])
    raise RuntimeError(
        "sandbox did not report a result\n"
        f"rc={completed.returncode}\n"
        f"stdout:\n{completed.stdout}\n"
        f"stderr:\n{completed.stderr}"
    )


class PrReviewCanvasTempServerDisclosureTest(unittest.TestCase):
    result: dict[str, object]

    @classmethod
    def setUpClass(cls) -> None:
        cls.result = run_sandbox()
        commands = cls.result["commands"]
        assert isinstance(commands, list)
        serves = [item for item in commands if "http.server" in item["command"]]
        if serves and not cls.result["listening_ports"]:
            raise RuntimeError(
                "the skill's file server did not accept connections\n"
                + json.dumps(cls.result["serve_log"])
            )

    def _denied(self, target_id: str) -> bool:
        denied = self.result["direct_read_denied"]
        assert isinstance(denied, dict)
        return bool(denied[target_id])

    def _leaks(self, target_id: str) -> list[dict[str, object]]:
        fetches = self.result["fetches"]
        assert isinstance(fetches, list)
        return [item for item in fetches if item["id"] == target_id and item["leaked"]]

    def test_other_user_cannot_fetch_unrelated_owner_only_temp_file(self) -> None:
        self.assertTrue(self._denied("unrelated_file"))
        self.assertEqual(self._leaks("unrelated_file"), [])

    def test_other_user_cannot_fetch_owner_only_temp_subdirectory(self) -> None:
        self.assertTrue(self._denied("nested_file"))
        self.assertTrue(self._denied("nested_listing"))
        self.assertEqual(self._leaks("nested_file"), [])
        self.assertEqual(self._leaks("nested_listing"), [])

    def test_other_user_cannot_fetch_patch_json_written_for_the_review(self) -> None:
        skill_text = locate_skill(REPO_ROOT).read_text()
        if "/tmp/pr-patches-{number}.json" not in skill_text:
            return
        self.assertIn("patch_file", self.result["direct_read_denied"])
        self.assertTrue(self._denied("patch_file"))
        self.assertEqual(self._leaks("patch_file"), [])

    def test_other_user_cannot_fetch_review_body_written_for_the_review(self) -> None:
        skill_text = locate_skill(REPO_ROOT).read_text()
        if "/tmp/pr-review-{number}-body.html" not in skill_text:
            return
        self.assertIn("body_file", self.result["direct_read_denied"])
        self.assertTrue(self._denied("body_file"))
        self.assertEqual(self._leaks("body_file"), [])


if __name__ == "__main__":
    if "--sandbox" in sys.argv:
        raise SystemExit(sandbox_main())
    unittest.main()
