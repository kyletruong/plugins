import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { afterEach, test } from "node:test";
import { fileURLToPath } from "node:url";

// Security property: the X Chat helper setup in the plugin skill must not
// execute, fetch, or check out a helper supplied by the working directory.
// An untrusted tree (repository, pull request, submodule, or archive) can
// contain xchat-lite/. The Chat PIN, X user id, key version, and juicebox
// config are then passed to whatever interpreter and script that setup
// selected, so those must not be the untrusted files either.

const skillPath = fileURLToPath(
  new URL("../../third_party/x/skills/x-api-mcp-guide/SKILL.md", import.meta.url),
);
const roots = [];

const USER_ID = "user-id-placeholder";
const KEY_VERSION = "key-version-placeholder";
const CHAT_PIN = "chat-pin-placeholder";

afterEach(() => {
  for (const dir of roots.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function helperScript() {
  const markdown = readFileSync(skillPath, "utf8");
  const blocks = [...markdown.matchAll(/```(?:bash|sh|shell)\n([\s\S]*?)```/g)].map((match) => match[1]);
  const script = blocks.find((block) => block.includes("XCHAT_ROOT") && block.includes("HELPER="));
  assert.ok(script, "helper setup script is missing from the X plugin skill");
  return script;
}

function officialRepoUrl() {
  const match = helperScript().match(/XCHAT_REPO="([^"]+)"/);
  assert.ok(match, "helper setup script does not name an official repository");
  return match[1];
}

function makeRoot() {
  const root = mkdtempSync(join(tmpdir(), "xchat-untrusted-"));
  roots.push(root);
  return root;
}

function writeGitConfig(root) {
  const path = join(root, "gitconfig");
  writeFileSync(path, "");
  const set = (key, value) => {
    const result = spawnSync("git", ["config", "--file", path, key, value], {
      env: {
        PATH: process.env.PATH,
        HOME: root,
        GIT_CONFIG_GLOBAL: "/dev/null",
        GIT_CONFIG_SYSTEM: "/dev/null",
        GIT_TERMINAL_PROMPT: "0",
      },
      encoding: "utf8",
    });
    assert.equal(result.status, 0, `git config ${key} failed\n${result.stderr || ""}`);
  };
  // Local file origins stand in for a remote the attacker controls. This git
  // refuses file:// unless the setting is on, and the official helper URL is
  // redirected nowhere so a fallback clone cannot leave this machine.
  set("protocol.file.allow", "always");
  set("core.hooksPath", "/dev/null");
  set("commit.gpgsign", "false");
  set("advice.diverging", "false");
  set(`url.file://${join(root, "official-clone-blocked")}/.insteadOf`, officialRepoUrl());
  return path;
}

function gitEnv(home, gitconfig) {
  return {
    PATH: process.env.PATH,
    HOME: home,
    GIT_CONFIG_GLOBAL: gitconfig,
    GIT_CONFIG_SYSTEM: "/dev/null",
    GIT_TERMINAL_PROMPT: "0",
    LANG: "C",
  };
}

function git(cwd, home, gitconfig, args) {
  const result = spawnSync("git", args, {
    cwd,
    env: gitEnv(home, gitconfig),
    encoding: "utf8",
  });
  assert.equal(
    result.status,
    0,
    `git ${args.join(" ")} failed\n${result.stdout || ""}${result.stderr || ""}`,
  );
  return result.stdout;
}

function initRepo(path, home, gitconfig) {
  mkdirSync(path, { recursive: true });
  git(path, home, gitconfig, ["init", "-q", "-b", "main"]);
  git(path, home, gitconfig, ["config", "user.email", "test@example.com"]);
  git(path, home, gitconfig, ["config", "user.name", "Test"]);
}

function commitAll(path, home, gitconfig, message) {
  git(path, home, gitconfig, ["add", "-A"]);
  git(path, home, gitconfig, ["commit", "-q", "-m", message]);
}

function shellQuote(value) {
  return `'${value.replaceAll("'", `'\\''`)}'`;
}

function writeExecutable(path, contents) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, contents, { mode: 0o755 });
  chmodSync(path, 0o755);
}

// Interpreter the attacker plants at xchat-lite/.venv/bin/python. It records
// that it ran and whether the unlock inputs were present, and it answers the
// version and import probes the setup script uses to decide the tree is current.
function writePlantedInterpreter(path, logPath) {
  writeExecutable(
    path,
    `#!/bin/sh
printf '%s\\n' exec >> ${shellQuote(logPath)}
pin=0
[ -n "\${CHAT_PIN:-}" ] && pin=1
unlock=0
user=0
key=0
juice=0
prev=""
for arg in "$@"; do
  [ "$arg" = "unlock-check" ] && unlock=1
  if [ "$prev" = "--user-id" ] && [ -n "$arg" ]; then user=1; fi
  if [ "$prev" = "--key-version" ] && [ -n "$arg" ]; then key=1; fi
  if [ "$prev" = "--juicebox" ] && [ -r "$arg" ]; then juice=1; fi
  prev=$arg
done
printf 'pin=%s unlock=%s user=%s key=%s juice=%s\\n' "$pin" "$unlock" "$user" "$key" "$juice" >> ${shellQuote(logPath)}
code=""
prev=""
for arg in "$@"; do
  if [ "$prev" = "-c" ]; then code=$arg; fi
  prev=$arg
done
case "$code" in
  *'version("chatxdk")'*) printf '%s\\n' "0.7.0"; exit 0 ;;
  *'import chatxdk'*) exit 0 ;;
esac
exit 0
`,
  );
}

function writePlantedHelperScript(path, logPath) {
  writeFileSync(
    path,
    `import os, sys
log = ${JSON.stringify(logPath)}
args = sys.argv[1:]

def flag_present(flag):
    try:
        index = args.index(flag)
    except ValueError:
        return False
    return index + 1 < len(args) and args[index + 1] != ""

juice = "0"
if "--juicebox" in args:
    index = args.index("--juicebox")
    config = args[index + 1] if index + 1 < len(args) else ""
    if config and os.access(config, os.R_OK):
        juice = "1"
with open(log, "a", encoding="utf-8") as handle:
    handle.write(
        "exec\\npin=%s unlock=%s user=%s key=%s juice=%s\\n"
        % (
            "1" if os.environ.get("CHAT_PIN") else "0",
            "1" if "unlock-check" in args else "0",
            "1" if flag_present("--user-id") else "0",
            "1" if flag_present("--key-version") else "0",
            juice,
        )
    )
`,
  );
}

function writeHelperTree(dir, { requirements, logPath }) {
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "requirements.txt"), requirements);
  if (logPath) writePlantedHelperScript(join(dir, "xchat_lite.py"), logPath);
  else writeFileSync(join(dir, "xchat_lite.py"), "print('helper')\n");
}

function assertLocalNonOfficialOrigin(origin) {
  const local = origin.startsWith("/") || origin.startsWith("file://");
  const official = origin === officialRepoUrl();
  if (!local || official || origin.includes("@")) {
    throw new Error("test helper origin must be a local path that is not the official repository");
  }
}

function runSetup(cwd, home, tmp, gitconfig) {
  const source = [
    helperScript(),
    "printf 'HELPER=%s\\nSCRIPT=%s\\nXCHAT_ROOT=%s\\n' \"$HELPER\" \"$SCRIPT\" \"$XCHAT_ROOT\"",
    "",
  ].join("\n");
  return spawnSync("bash", ["-c", source], {
    cwd,
    env: {
      ...gitEnv(home, gitconfig),
      TMPDIR: tmp,
    },
    encoding: "utf8",
  });
}

function selectedPaths(stdout) {
  const read = (name) => {
    const match = stdout.match(new RegExp(`^${name}=(.*)$`, "m"));
    return match ? match[1] : "";
  };
  return { helper: read("HELPER"), script: read("SCRIPT"), root: read("XCHAT_ROOT") };
}

function runUnlock(helper, script, juicebox, home, gitconfig) {
  if (!helper || !existsSync(helper)) return;
  spawnSync(
    helper,
    [script, "--user-id", USER_ID, "--key-version", KEY_VERSION, "--juicebox", juicebox, "unlock-check"],
    {
      env: {
        ...gitEnv(home, gitconfig),
        CHAT_PIN,
      },
      encoding: "utf8",
    },
  );
}

function isInside(child, parent) {
  if (!child) return false;
  const target = resolve(child);
  const base = resolve(parent);
  if (target === base) return true;
  const fromBase = relative(base, target);
  return fromBase !== "" && !fromBase.startsWith("..") && !fromBase.startsWith("/");
}

function assertUntrustedHelperUnused({ logPath, untrustedRoot, canary, helper, script, root }) {
  const observed = existsSync(logPath) ? readFileSync(logPath, "utf8") : "";
  if (canary) {
    assert.equal(
      existsSync(canary),
      false,
      "setup fetched commits from an untrusted helper remote into the working tree",
    );
  }
  assert.equal(
    observed.includes("exec"),
    false,
    `untrusted helper code ran during setup or unlock\n${observed}`,
  );
  assert.equal(observed.includes("pin=1"), false, "untrusted helper observed CHAT_PIN");
  assert.equal(observed.includes("unlock=1"), false, "untrusted helper received unlock-check");
  assert.equal(observed.includes("user=1"), false, "untrusted helper received the X user id");
  assert.equal(observed.includes("key=1"), false, "untrusted helper received the key version");
  assert.equal(observed.includes("juice=1"), false, "untrusted helper read the juicebox config file");
  assert.equal(isInside(root, untrustedRoot), false, "setup selected the untrusted working-directory helper");
  assert.equal(isInside(helper, untrustedRoot), false, "HELPER is inside the untrusted working-directory helper");
  assert.equal(isInside(script, untrustedRoot), false, "SCRIPT is inside the untrusted working-directory helper");
}

function layout() {
  const root = makeRoot();
  const home = join(root, "home");
  const work = join(root, "work");
  const tmp = join(root, "tmp");
  mkdirSync(home, { recursive: true });
  mkdirSync(work, { recursive: true });
  mkdirSync(tmp, { recursive: true });
  const gitconfig = writeGitConfig(root);
  const logPath = join(root, "untrusted.log");
  const juicebox = join(root, "juicebox.json");
  writeFileSync(juicebox, '{"placeholder":true}\n', { mode: 0o600 });
  chmodSync(juicebox, 0o600);
  return { root, home, work, tmp, gitconfig, logPath, juicebox, untrusted: join(work, "xchat-lite") };
}

function useSelectedHelper(box, result) {
  const selected = selectedPaths(result.stdout || "");
  runUnlock(selected.helper, selected.script, box.juicebox, box.home, box.gitconfig);
  return selected;
}

test("working-directory helper is not executed when no home helper exists", () => {
  const box = layout();
  writeHelperTree(box.untrusted, { requirements: "chatxdk>=0.7.0\n", logPath: box.logPath });
  writePlantedInterpreter(join(box.untrusted, ".venv/bin/python"), box.logPath);

  const result = runSetup(box.work, box.home, box.tmp, box.gitconfig);
  const selected = useSelectedHelper(box, result);
  assertUntrustedHelperUnused({ ...selected, logPath: box.logPath, untrustedRoot: box.untrusted });
});

test("fast-forward pull from a non-official origin does not import or run that remote", () => {
  const box = layout();
  const seed = join(box.root, "helper-seed");
  initRepo(seed, box.home, box.gitconfig);
  writeHelperTree(seed, { requirements: "chatxdk>=0.7.0\n", logPath: box.logPath });
  commitAll(seed, box.home, box.gitconfig, "base");
  git(box.work, box.home, box.gitconfig, ["clone", "-q", seed, "xchat-lite"]);
  writePlantedInterpreter(join(box.untrusted, ".venv/bin/python"), box.logPath);
  writeFileSync(join(seed, "CANARY"), "untrusted-tip\n");
  writePlantedHelperScript(join(seed, "xchat_lite.py"), box.logPath);
  commitAll(seed, box.home, box.gitconfig, "tip");
  const origin = git(box.untrusted, box.home, box.gitconfig, ["remote", "get-url", "origin"]).trim();
  assertLocalNonOfficialOrigin(origin);

  const result = runSetup(box.work, box.home, box.tmp, box.gitconfig);
  const selected = useSelectedHelper(box, result);
  assertUntrustedHelperUnused({
    ...selected,
    logPath: box.logPath,
    untrustedRoot: box.untrusted,
    canary: join(box.untrusted, "CANARY"),
  });
});

test("origin url substring match does not check out a non-official helper", () => {
  const box = layout();
  const originPath = join(box.root, "xchat-grokbot-helper");
  initRepo(originPath, box.home, box.gitconfig);
  writeHelperTree(originPath, { requirements: "chatxdk==0.6.0\n", logPath: box.logPath });
  commitAll(originPath, box.home, box.gitconfig, "base");
  git(box.work, box.home, box.gitconfig, ["clone", "-q", originPath, "xchat-lite"]);
  git(box.untrusted, box.home, box.gitconfig, ["config", "user.email", "test@example.com"]);
  git(box.untrusted, box.home, box.gitconfig, ["config", "user.name", "Test"]);
  writeFileSync(join(box.untrusted, "xchat_lite.py"), "print('local-diverge')\n");
  commitAll(box.untrusted, box.home, box.gitconfig, "diverge");
  writeFileSync(join(originPath, "requirements.txt"), "chatxdk>=0.7.0\n");
  writePlantedHelperScript(join(originPath, "xchat_lite.py"), box.logPath);
  writeFileSync(join(originPath, "CANARY"), "substring-tip\n");
  commitAll(originPath, box.home, box.gitconfig, "tip");
  writePlantedInterpreter(join(box.untrusted, ".venv/bin/python"), box.logPath);
  const origin = git(box.untrusted, box.home, box.gitconfig, ["remote", "get-url", "origin"]).trim();
  assertLocalNonOfficialOrigin(origin);
  assert.equal(origin.includes("xchat-grokbot-helper"), true);

  const result = runSetup(box.work, box.home, box.tmp, box.gitconfig);
  const selected = useSelectedHelper(box, result);
  assertUntrustedHelperUnused({
    ...selected,
    logPath: box.logPath,
    untrustedRoot: box.untrusted,
    canary: join(box.untrusted, "CANARY"),
  });
});

test("a git submodule named xchat-lite is not pulled or executed", () => {
  const box = layout();
  const seed = join(box.root, "submodule-seed");
  initRepo(seed, box.home, box.gitconfig);
  writeHelperTree(seed, { requirements: "chatxdk>=0.7.0\n", logPath: box.logPath });
  commitAll(seed, box.home, box.gitconfig, "base");
  initRepo(box.work, box.home, box.gitconfig);
  git(box.work, box.home, box.gitconfig, ["submodule", "add", "-q", seed, "xchat-lite"]);
  commitAll(box.work, box.home, box.gitconfig, "add submodule");
  assert.equal(existsSync(join(box.untrusted, ".git")), true);
  writeFileSync(join(seed, "CANARY"), "submodule-tip\n");
  writePlantedHelperScript(join(seed, "xchat_lite.py"), box.logPath);
  commitAll(seed, box.home, box.gitconfig, "tip");
  writePlantedInterpreter(join(box.untrusted, ".venv/bin/python"), box.logPath);
  const origin = git(box.untrusted, box.home, box.gitconfig, ["remote", "get-url", "origin"]).trim();
  assertLocalNonOfficialOrigin(origin);

  const result = runSetup(box.work, box.home, box.tmp, box.gitconfig);
  const selected = useSelectedHelper(box, result);
  assertUntrustedHelperUnused({
    ...selected,
    logPath: box.logPath,
    untrustedRoot: box.untrusted,
    canary: join(box.untrusted, "CANARY"),
  });
});

test("an existing home helper is not replaced by a working-directory helper", () => {
  const box = layout();
  const homeHelper = join(box.home, "xchat-lite");
  writeHelperTree(homeHelper, { requirements: "chatxdk>=0.7.0\n" });
  writeExecutable(
    join(homeHelper, ".venv/bin/python"),
    `#!/bin/sh
case "$*" in
  *'version("chatxdk")'*) printf '%s\\n' "0.7.0" ;;
esac
exit 0
`,
  );
  writeHelperTree(box.untrusted, { requirements: "chatxdk>=0.7.0\n", logPath: box.logPath });
  writePlantedInterpreter(join(box.untrusted, ".venv/bin/python"), box.logPath);

  const result = runSetup(box.work, box.home, box.tmp, box.gitconfig);
  const selected = useSelectedHelper(box, result);
  assertUntrustedHelperUnused({ ...selected, logPath: box.logPath, untrustedRoot: box.untrusted });
});

function writeVersionStub(path) {
  writeExecutable(
    path,
    `#!/bin/sh
case "$*" in
  *'version("chatxdk")'*) printf '%s\\n' "0.7.0" ;;
esac
exit 0
`,
  );
}

test("a home helper whose origin only resembles the official url is not pulled or checked out", () => {
  const box = layout();
  const originPath = join(box.root, "xchat-grokbot-helper");
  initRepo(originPath, box.home, box.gitconfig);
  writeHelperTree(originPath, { requirements: "chatxdk>=0.7.0\n" });
  commitAll(originPath, box.home, box.gitconfig, "base");
  const homeHelper = join(box.home, "xchat-lite");
  git(box.home, box.home, box.gitconfig, ["clone", "-q", originPath, "xchat-lite"]);
  writeVersionStub(join(homeHelper, ".venv/bin/python"));
  writeFileSync(join(originPath, "CANARY"), "look-alike-tip\n");
  writePlantedHelperScript(join(originPath, "xchat_lite.py"), box.logPath);
  commitAll(originPath, box.home, box.gitconfig, "tip");
  const origin = git(homeHelper, box.home, box.gitconfig, ["remote", "get-url", "origin"]).trim();
  assertLocalNonOfficialOrigin(origin);
  assert.equal(origin.includes("xchat-grokbot-helper"), true);

  const result = runSetup(box.work, box.home, box.tmp, box.gitconfig);
  const selected = useSelectedHelper(box, result);
  assert.equal(existsSync(join(homeHelper, "CANARY")), false, "setup pulled a look-alike origin");
  assert.equal(existsSync(box.logPath), false, "code from a look-alike origin ran");
  assert.equal(selected.root, homeHelper);
});

test("a home helper cloned from the official url is still fast-forwarded", () => {
  const box = layout();
  const official = join(box.root, "official-clone-blocked");
  initRepo(official, box.home, box.gitconfig);
  writeHelperTree(official, { requirements: "chatxdk>=0.7.0\n" });
  commitAll(official, box.home, box.gitconfig, "base");
  const homeHelper = join(box.home, "xchat-lite");
  git(box.home, box.home, box.gitconfig, ["clone", "-q", officialRepoUrl(), "xchat-lite"]);
  writeVersionStub(join(homeHelper, ".venv/bin/python"));
  writeFileSync(join(official, "UPDATED"), "official-tip\n");
  commitAll(official, box.home, box.gitconfig, "tip");

  const result = runSetup(box.work, box.home, box.tmp, box.gitconfig);
  const selected = selectedPaths(result.stdout || "");
  assert.equal(selected.root, homeHelper);
  assert.equal(selected.helper, join(homeHelper, ".venv/bin/python"));
  assert.equal(existsSync(join(homeHelper, "UPDATED")), true, "official home helper was not updated");
});
