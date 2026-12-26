import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  cpSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, test } from "node:test";

const REPO = join(dirname(fileURLToPath(import.meta.url)), "../..");
const SCRIPT = "scripts/generate-pstack-harness-trees.mjs";
const SENTINEL = "PSTACK_SYMLINK_SENTINEL_PLACEHOLDER\n";
const CANARY = "canary\n";
const CANARY_REL = "harness/pstack/canary-keep.txt";

const dirs = [];

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function keep(dir) {
  dirs.push(dir);
  return dir;
}

function stage() {
  const dir = keep(mkdtempSync(join(tmpdir(), "pstack-harness-symlink-")));
  const outside = keep(mkdtempSync(join(tmpdir(), "pstack-outside-")));
  mkdirSync(join(dir, "scripts"), { recursive: true });
  cpSync(join(REPO, SCRIPT), join(dir, SCRIPT));
  cpSync(join(REPO, "pstack"), join(dir, "pstack"), { recursive: true });
  cpSync(join(REPO, "harness"), join(dir, "harness"), { recursive: true });
  writeFileSync(join(outside, "secret.txt"), SENTINEL);
  writeFileSync(join(dir, CANARY_REL), CANARY);
  return { dir, outside, canary: join(dir, CANARY_REL) };
}

function git(cwd, args) {
  return spawnSync("git", args, { cwd, encoding: "utf8" });
}

function commitAll(cwd, message) {
  const add = git(cwd, ["add", "-A"]);
  assert.equal(add.status, 0, add.stderr);
  const commit = git(cwd, ["commit", "-q", "-m", message]);
  assert.equal(commit.status, 0, commit.stderr);
}

function initRepo(cwd) {
  assert.equal(git(cwd, ["init", "-q", "-b", "main"]).status, 0);
  assert.equal(git(cwd, ["config", "user.email", "test@example.com"]).status, 0);
  assert.equal(git(cwd, ["config", "user.name", "Test"]).status, 0);
  assert.equal(git(cwd, ["config", "core.hooksPath", "/dev/null"]).status, 0);
  assert.equal(git(cwd, ["config", "commit.gpgsign", "false"]).status, 0);
  assert.equal(git(cwd, ["config", "core.symlinks", "true"]).status, 0);
}

function run(dir, args = []) {
  return spawnSync("node", [join(dir, SCRIPT), ...args], { cwd: dir, encoding: "utf8" });
}

function filesContaining(dir, needle) {
  if (!lstatSync(dir, { throwIfNoEntry: false })) return [];
  const found = [];
  const stack = [dir];
  while (stack.length > 0) {
    const current = stack.pop();
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      const path = join(current, entry.name);
      if (entry.isSymbolicLink()) continue;
      if (entry.isDirectory()) {
        stack.push(path);
        continue;
      }
      if (entry.isFile() && readFileSync(path).includes(needle)) found.push(path);
    }
  }
  return found;
}

function assertRefused(dir, result, canary) {
  const leaks = filesContaining(join(dir, "harness"), Buffer.from(SENTINEL));
  assert.deepEqual(
    leaks,
    [],
    `generated tree contains bytes from outside the source tree\nstatus:${result.status}\nstdout:${result.stdout}\nstderr:${result.stderr}`,
  );
  assert.notEqual(
    result.status,
    0,
    `generator accepted a source tree that reaches outside itself\nstdout:${result.stdout}\nstderr:${result.stderr}`,
  );
  assert.equal(readFileSync(canary, "utf8"), CANARY);
}

const RACE_TRACER = String.raw`import ctypes, os, sys
from ctypes import c_long, c_ulong, c_int, c_void_p

libc = ctypes.CDLL("libc.so.6", use_errno=True)
PTRACE_TRACEME = 0
PTRACE_PEEKDATA = 2
PTRACE_SYSCALL = 24
PTRACE_SETOPTIONS = 0x4200
PTRACE_GETREGS = 12
OPTIONS = 1 | 0x8 | 0x2 | 0x4 | 0x100000
NR_OPENAT = 257
NR_OPENAT2 = 437

class Regs(ctypes.Structure):
    _fields_ = [
        ("r15", c_ulong), ("r14", c_ulong), ("r13", c_ulong), ("r12", c_ulong),
        ("rbp", c_ulong), ("rbx", c_ulong), ("r11", c_ulong), ("r10", c_ulong),
        ("r9", c_ulong), ("r8", c_ulong), ("rax", c_ulong), ("rcx", c_ulong),
        ("rdx", c_ulong), ("rsi", c_ulong), ("rdi", c_ulong), ("orig_rax", c_ulong),
        ("rip", c_ulong), ("cs", c_ulong), ("eflags", c_ulong), ("rsp", c_ulong),
        ("ss", c_ulong), ("fs_base", c_ulong), ("gs_base", c_ulong),
        ("ds", c_ulong), ("es", c_ulong), ("fs", c_ulong), ("gs", c_ulong),
    ]

def ptrace(req, pid, addr=0, data=0):
    libc.ptrace.restype = c_long
    ctypes.set_errno(0)
    ret = libc.ptrace(c_int(req), c_int(pid), c_void_p(addr), c_void_p(data))
    if ret == -1 and ctypes.get_errno():
        raise OSError(ctypes.get_errno(), os.strerror(ctypes.get_errno()))
    return ret

def read_cstr(pid, addr, limit=8192):
    out = bytearray()
    while len(out) < limit:
        word = ptrace(PTRACE_PEEKDATA, pid, addr)
        raw = int(word & ((1 << 64) - 1)).to_bytes(8, "little")
        zero = raw.find(0)
        if zero != -1:
            out += raw[:zero]
            break
        out += raw
        addr += 8
    return bytes(out)

def main():
    target, secret, *cmd = sys.argv[1:]
    pid = os.fork()
    if pid == 0:
        ptrace(PTRACE_TRACEME, 0)
        os.kill(os.getpid(), 5)
        os.execvp(cmd[0], cmd)
        os._exit(127)
    os.waitpid(pid, 0)
    ptrace(PTRACE_SETOPTIONS, pid, 0, OPTIONS)
    entering = {}
    swapped = False
    child_status = None
    ptrace(PTRACE_SYSCALL, pid, 0, 0)
    while True:
        try:
            wpid, status = os.waitpid(-1, 0)
        except ChildProcessError:
            break
        if os.WIFEXITED(status) or os.WIFSIGNALED(status):
            entering.pop(wpid, None)
            if wpid == pid:
                child_status = status
                break
            continue
        sig = os.WSTOPSIG(status)
        event = (status >> 16) & 0xFFFF
        if sig != (5 | 0x80):
            ptrace(PTRACE_SYSCALL, wpid, 0, 0 if event or sig == 5 else sig)
            continue
        regs = Regs()
        try:
            ptrace(PTRACE_GETREGS, wpid, 0, ctypes.addressof(regs))
        except OSError:
            ptrace(PTRACE_SYSCALL, wpid, 0, 0)
            continue
        is_entry = not entering.get(wpid, False)
        entering[wpid] = is_entry
        if is_entry and regs.orig_rax in (NR_OPENAT, NR_OPENAT2) and not swapped:
            try:
                path = read_cstr(wpid, regs.rsi).decode("utf-8", "surrogateescape")
            except OSError:
                path = ""
            if path == target:
                os.remove(target)
                os.symlink(secret, target)
                swapped = True
                print("SWAPPED", file=sys.stderr, flush=True)
        ptrace(PTRACE_SYSCALL, wpid, 0, 0)
    if not swapped:
        print("NOT_SWAPPED", file=sys.stderr, flush=True)
    if child_status is None:
        sys.exit(1)
    sys.exit(os.waitstatus_to_exitcode(child_status))

if __name__ == "__main__":
    main()
`;

test("a symlink checked out under pstack/skills is not copied into the generated harness tree", () => {
  const { dir, outside } = stage();
  initRepo(dir);
  commitAll(dir, "base");
  symlinkSync(join(outside, "secret.txt"), join(dir, "pstack/skills/notes.txt"));
  commitAll(dir, "add skill notes link");
  const listed = git(dir, ["ls-files", "-s", "pstack/skills/notes.txt"]);
  assert.equal(listed.status, 0, listed.stderr);
  assert.match(listed.stdout, /^120000 /);

  const clone = keep(mkdtempSync(join(tmpdir(), "pstack-harness-clone-")));
  const cloned = git(dir, ["clone", "-q", dir, clone]);
  assert.equal(cloned.status, 0, cloned.stderr);
  const checkedOut = join(clone, "pstack/skills/notes.txt");
  assert.equal(lstatSync(checkedOut).isSymbolicLink(), true);
  const canary = join(clone, CANARY_REL);
  writeFileSync(canary, CANARY);
  assertRefused(clone, run(clone), canary);
});

test("a relative symlink under pstack/agents is not copied into the generated harness tree", () => {
  const { dir, outside, canary } = stage();
  const link = join(dir, "pstack/agents/notes.txt");
  symlinkSync(relative(dirname(link), join(outside, "secret.txt")), link);
  assertRefused(dir, run(dir), canary);
});

test("a symlink chain under pstack/agents is not copied into the generated harness tree", () => {
  const { dir, outside, canary } = stage();
  symlinkSync(join(outside, "secret.txt"), join(dir, "pstack/agents/alias"));
  symlinkSync("alias", join(dir, "pstack/agents/notes.txt"));
  assertRefused(dir, run(dir), canary);
});

test("a directory symlink under pstack/docs/guide is not copied into the generated harness tree", () => {
  const { dir, outside, canary } = stage();
  const pack = join(outside, "pack");
  mkdirSync(pack);
  writeFileSync(join(pack, "nested.txt"), SENTINEL);
  symlinkSync(pack, join(dir, "pstack/docs/guide/pack"));
  assertRefused(dir, run(dir), canary);
});

test("a markdown symlink inside a pstack skill is not copied into the generated harness tree", () => {
  const { dir, outside, canary } = stage();
  symlinkSync(join(outside, "secret.txt"), join(dir, "pstack/skills/architect/field-note.md"));
  assertRefused(dir, run(dir), canary);
});

test("symlinks for the adapter, README, LICENSE, and plugin manifest are not copied into the generated harness tree", () => {
  const { dir, outside, canary } = stage();
  writeFileSync(join(outside, "LICENSE"), SENTINEL);
  writeFileSync(join(outside, "plugin.json"), SENTINEL);
  writeFileSync(
    join(outside, "README.md"),
    Buffer.concat([readFileSync(join(dir, "pstack/README.md")), Buffer.from(SENTINEL)]),
  );
  writeFileSync(
    join(outside, "adapter.md"),
    Buffer.concat([readFileSync(join(dir, "pstack/docs/harness/claude-code.md")), Buffer.from(SENTINEL)]),
  );
  for (const path of [
    "pstack/LICENSE",
    "pstack/plugin.json",
    "pstack/README.md",
    "pstack/docs/harness/claude-code.md",
  ]) {
    rmSync(join(dir, path));
  }
  symlinkSync(join(outside, "LICENSE"), join(dir, "pstack/LICENSE"));
  symlinkSync(join(outside, "plugin.json"), join(dir, "pstack/plugin.json"));
  symlinkSync(join(outside, "README.md"), join(dir, "pstack/README.md"));
  symlinkSync(join(outside, "adapter.md"), join(dir, "pstack/docs/harness/claude-code.md"));
  assertRefused(dir, run(dir), canary);
});

test("check mode rejects a generated tree whose bytes came from a symlink", () => {
  const { dir, outside } = stage();
  const baseline = run(dir);
  assert.equal(baseline.status, 0, baseline.stderr || baseline.stdout);
  symlinkSync(join(outside, "secret.txt"), join(dir, "pstack/skills/notes.txt"));
  const generated = join(dir, "harness/pstack/claude-code/skills/notes.txt");
  const untouched = join(dir, "harness/pstack/claude-code/README.md");
  const before = readFileSync(untouched);
  mkdirSync(dirname(generated), { recursive: true });
  writeFileSync(generated, SENTINEL);
  const check = run(dir, ["--check"]);
  assert.notEqual(
    check.status,
    0,
    `check mode accepted a tree built by following a symlink\nstdout:${check.stdout}\nstderr:${check.stderr}`,
  );
  assert.equal(readFileSync(untouched).equals(before), true);
  assert.equal(readFileSync(generated, "utf8"), SENTINEL);
});

test("replacing a listed regular file with a symlink before it is read does not copy the new target", () => {
  const { dir, outside, canary } = stage();
  const target = join(dir, "pstack/docs/guide/zz-target.txt");
  writeFileSync(target, "benign placeholder\n");
  const tracer = join(dir, "race-tracer.py");
  writeFileSync(tracer, RACE_TRACER);
  const result = spawnSync(
    "python3",
    [tracer, target, join(outside, "secret.txt"), "node", join(dir, SCRIPT)],
    { cwd: dir, encoding: "utf8" },
  );
  assert.match(result.stderr, /SWAPPED/, `tracer did not interpose on open\nstderr:${result.stderr}`);
  assertRefused(dir, result, canary);
});
