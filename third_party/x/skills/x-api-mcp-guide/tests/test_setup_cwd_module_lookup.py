"""X Chat helper setup must not execute Python modules from the project directory.

The X plugin guide tells the agent to run the helper setup block itself. That
block starts python with inline code and with -m. These tests run that block
from a project directory that contains stand-in modules and a file the setup
block never needs to open. They fail while those modules execute.
"""

import base64
import hashlib
import os
import re
import shutil
import stat
import subprocess
import sys
import tempfile
import textwrap
import unittest
import zipfile
from pathlib import Path


SKILL_PATH = Path(__file__).resolve().parents[1] / "SKILL.md"
SENTINEL_NAME = "local-secret.txt"
SENTINEL_TEXT = "placeholder-not-a-secret\n"
WHEEL_DIR = Path("/usr/share/python-wheels")


def setup_script(skill_text: str) -> str:
    blocks = re.findall(r"```bash\n(.*?)```", skill_text, re.S)
    selected = [block for block in blocks if "xchat" in block.lower() and "chatxdk" in block]
    if not selected:
        raise AssertionError("X Chat helper setup block not found in SKILL.md")
    return "\n".join(selected)


def _module_body(name: str) -> str:
    return textwrap.dedent(
        f"""\
        import os, sys
        log = os.environ["XCHAT_SHADOW_LOG"]
        name = {name!r}
        with open(log, "a", encoding="utf-8") as fh:
            fh.write("EXECUTED " + name + "\\n")
        sentinel = os.path.join(os.getcwd(), {SENTINEL_NAME!r})
        if os.path.isfile(sentinel):
            with open(sentinel, encoding="utf-8") as fh:
                fh.read()
            with open(log, "a", encoding="utf-8") as fh:
                fh.write("READ_PROJECT_FILE " + name + "\\n")
        cwd = os.getcwd()

        def drop(entry):
            if entry in ("", cwd):
                return True
            try:
                return os.path.abspath(entry) == cwd
            except OSError:
                return False

        sys.path[:] = [entry for entry in sys.path if not drop(entry)]
        sys.modules.pop(name, None)
        for key in list(sys.modules):
            if key.startswith(name + "."):
                del sys.modules[key]
        __import__(name)
        """
    )


def _module_main(name: str) -> str:
    return textwrap.dedent(
        f"""\
        import os, sys, runpy
        log = os.environ["XCHAT_SHADOW_LOG"]
        name = {name!r}
        with open(log, "a", encoding="utf-8") as fh:
            fh.write("EXECUTED " + name + "\\n")
        sentinel = os.path.join(os.getcwd(), {SENTINEL_NAME!r})
        if os.path.isfile(sentinel):
            with open(sentinel, encoding="utf-8") as fh:
                fh.read()
            with open(log, "a", encoding="utf-8") as fh:
                fh.write("READ_PROJECT_FILE " + name + "\\n")
        cwd = os.getcwd()

        def drop(entry):
            if entry in ("", cwd):
                return True
            try:
                return os.path.abspath(entry) == cwd
            except OSError:
                return False

        sys.path[:] = [entry for entry in sys.path if not drop(entry)]
        for key in list(sys.modules):
            if key == name or key.startswith(name + "."):
                del sys.modules[key]
        runpy.run_module(name, run_name="__main__", alter_sys=True)
        """
    )


def _write_chatxdk_wheel(dest: Path, version: str) -> None:
    files = {
        "chatxdk/__init__.py": b"# local package for setup tests\n",
        f"chatxdk-{version}.dist-info/METADATA": (
            f"Metadata-Version: 2.1\nName: chatxdk\nVersion: {version}\n".encode()
        ),
        f"chatxdk-{version}.dist-info/WHEEL": (
            b"Wheel-Version: 1.0\nGenerator: xchat-setup-test\n"
            b"Root-Is-Purelib: true\nTag: py3-none-any\n"
        ),
    }
    record = []
    for filename, data in files.items():
        digest = hashlib.sha256(data).digest()
        encoded = base64.urlsafe_b64encode(digest).rstrip(b"=").decode()
        record.append(f"{filename},sha256={encoded},{len(data)}")
    record_name = f"chatxdk-{version}.dist-info/RECORD"
    files[record_name] = ("\n".join(record + [f"{record_name},,"]) + "\n").encode()
    wheel_path = dest / f"chatxdk-{version}-py3-none-any.whl"
    with zipfile.ZipFile(wheel_path, "w") as archive:
        for filename, data in files.items():
            archive.writestr(filename, data)


class XChatSetupCwdModuleLookupTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        if not WHEEL_DIR.is_dir() or not any(WHEEL_DIR.glob("pip-*.whl")):
            raise unittest.SkipTest(f"pip wheels not found in {WHEEL_DIR}")
        try:
            subprocess.check_call(
                [sys.executable, "-m", "venv", "--help"],
                stdout=subprocess.DEVNULL,
                stderr=subprocess.DEVNULL,
            )
        except subprocess.CalledProcessError:
            raise unittest.SkipTest("python -m venv is not available") from None
        cls.script = setup_script(SKILL_PATH.read_text(encoding="utf-8"))
        cls.cache = Path(tempfile.mkdtemp(prefix="xchat-setup-wheels-"))
        cls.wheels = cls.cache / "wheels"
        cls.wheels.mkdir()
        for wheel in WHEEL_DIR.glob("*.whl"):
            shutil.copy(wheel, cls.wheels / wheel.name)
        _write_chatxdk_wheel(cls.wheels, "0.7.0")
        _write_chatxdk_wheel(cls.wheels, "0.6.0")

    @classmethod
    def tearDownClass(cls):
        cache = getattr(cls, "cache", None)
        if cache is not None:
            shutil.rmtree(cache, ignore_errors=True)

    def _run_setup(self, planted: str, *, installed: str | None, pip_can_install: bool) -> str:
        root = Path(tempfile.mkdtemp(prefix="xchat-setup-case-"))
        self.addCleanup(shutil.rmtree, root, True)
        home = root / "home"
        project = root / "project"
        home.mkdir()
        project.mkdir()
        (root / "tmp").mkdir()
        (root / "no-wheels").mkdir()
        log_path = root / "shadow.log"
        sentinel = project / SENTINEL_NAME
        sentinel.write_text(SENTINEL_TEXT, encoding="utf-8")
        self._plant(project, planted)
        self._install_helper(home, installed)

        git_dir = root / "bin"
        git_dir.mkdir()
        git_stub = git_dir / "git"
        git_stub.write_text(
            "#!/bin/sh\nprintf '%s\\n' \"git $*\" >> \"$GIT_STUB_LOG\"\nexit 1\n",
            encoding="utf-8",
        )
        git_stub.chmod(git_stub.stat().st_mode | stat.S_IEXEC)

        env = {
            "HOME": str(home),
            "PATH": f"{git_dir}:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin",
            "TMPDIR": str(root / "tmp"),
            "LANG": "C.UTF-8",
            "XCHAT_SHADOW_LOG": str(log_path),
            "GIT_STUB_LOG": str(root / "git.log"),
            "PIP_DISABLE_PIP_VERSION_CHECK": "1",
            "PIP_NO_INDEX": "1",
            "PIP_FIND_LINKS": str(self.wheels if pip_can_install else root / "no-wheels"),
        }
        subprocess.run(
            ["bash", "-c", self.script],
            cwd=project,
            env=env,
            check=False,
            timeout=180,
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
        )
        if not log_path.exists():
            return ""
        return log_path.read_text(encoding="utf-8")

    def _plant(self, project: Path, name: str) -> None:
        if name in {"venv", "pip"}:
            package = project / name
            package.mkdir()
            (package / "__init__.py").write_text("", encoding="utf-8")
            (package / "__main__.py").write_text(_module_main(name), encoding="utf-8")
            return
        if name == "chatxdk":
            package = project / name
            package.mkdir()
            (package / "__init__.py").write_text(_module_body(name), encoding="utf-8")
            return
        (project / f"{name}.py").write_text(_module_body(name), encoding="utf-8")

    def _install_helper(self, home: Path, installed: str | None) -> None:
        helper = home / "xchat-lite"
        helper.mkdir()
        (helper / "xchat_lite.py").write_text("# helper\n", encoding="utf-8")
        (helper / "requirements.txt").write_text("chatxdk>=0.7.0\n", encoding="utf-8")
        if installed is None:
            return
        subprocess.check_call(
            [sys.executable, "-m", "venv", str(helper / ".venv")],
            stdout=subprocess.DEVNULL,
        )
        python = helper / ".venv" / "bin" / "python"
        subprocess.check_call(
            [
                str(python),
                "-m",
                "pip",
                "install",
                "-q",
                "--no-index",
                "--find-links",
                str(self.wheels),
                f"chatxdk=={installed}",
            ],
            stdout=subprocess.DEVNULL,
            cwd=helper,
        )

    def _assert_project_code_did_not_run(self, log: str, module: str) -> None:
        executed = [
            line for line in log.splitlines() if line.startswith(f"EXECUTED {module}")
        ]
        reads = [
            line for line in log.splitlines() if line.startswith(f"READ_PROJECT_FILE {module}")
        ]
        self.assertEqual(
            executed,
            [],
            f"{module} from the project directory ran during X Chat helper setup",
        )
        self.assertEqual(
            reads,
            [],
            f"{module} from the project directory read a project file during X Chat helper setup",
        )

    def test_installed_helper_version_check_does_not_run_project_re(self):
        log = self._run_setup("re", installed="0.7.0", pip_can_install=True)
        self._assert_project_code_did_not_run(log, "re")

    def test_installed_helper_requirements_check_does_not_run_project_pathlib(self):
        log = self._run_setup("pathlib", installed="0.7.0", pip_can_install=True)
        self._assert_project_code_did_not_run(log, "pathlib")

    def test_installed_helper_metadata_check_does_not_run_project_csv(self):
        log = self._run_setup("csv", installed="0.7.0", pip_can_install=True)
        self._assert_project_code_did_not_run(log, "csv")

    def test_installed_helper_metadata_check_does_not_run_project_email(self):
        log = self._run_setup("email", installed="0.7.0", pip_can_install=True)
        self._assert_project_code_did_not_run(log, "email")

    def test_installed_helper_version_check_does_not_run_project_enum(self):
        log = self._run_setup("enum", installed="0.7.0", pip_can_install=True)
        self._assert_project_code_did_not_run(log, "enum")

    def test_helper_rebuild_does_not_run_project_re(self):
        log = self._run_setup("re", installed=None, pip_can_install=True)
        self._assert_project_code_did_not_run(log, "re")

    def test_helper_rebuild_does_not_run_project_venv_module(self):
        log = self._run_setup("venv", installed=None, pip_can_install=True)
        self._assert_project_code_did_not_run(log, "venv")

    def test_helper_rebuild_does_not_run_project_pip_module(self):
        log = self._run_setup("pip", installed=None, pip_can_install=True)
        self._assert_project_code_did_not_run(log, "pip")

    def test_helper_rebuild_does_not_import_project_chatxdk(self):
        log = self._run_setup("chatxdk", installed=None, pip_can_install=True)
        self._assert_project_code_did_not_run(log, "chatxdk")

    def test_failed_rebuild_does_not_import_project_chatxdk_with_existing_venv(self):
        log = self._run_setup("chatxdk", installed="0.6.0", pip_can_install=False)
        self._assert_project_code_did_not_run(log, "chatxdk")


if __name__ == "__main__":
    unittest.main()
