#!/usr/bin/env python3
"""Trace a child and replace the state file with a symlink at the write open.

The swap happens on syscall entry, after any earlier stat or read of the same
path and before the kernel opens it. A write that follows the new link changes
the file outside the project. A write that uses no-follow, or that never opens
this path, leaves that file alone.
"""

import argparse
import ctypes
import ctypes.util
import os
import signal
import sys

PTRACE_TRACEME = 0
PTRACE_GETREGS = 12
PTRACE_SYSCALL = 24
PTRACE_SETOPTIONS = 0x4200
PTRACE_O_TRACESYSGOOD = 0x1
PTRACE_O_TRACEFORK = 0x2
PTRACE_O_TRACEVFORK = 0x4
PTRACE_O_TRACECLONE = 0x8
PTRACE_O_TRACEEXEC = 0x10
PTRACE_O_EXITKILL = 0x100000

SYS_OPEN = 2
SYS_OPENAT = 257
SYS_OPENAT2 = 437
O_ACCMODE = 3

libc = ctypes.CDLL(ctypes.util.find_library("c"), use_errno=True)
libc.ptrace.argtypes = [
    ctypes.c_ulong,
    ctypes.c_ulong,
    ctypes.c_void_p,
    ctypes.c_void_p,
]
libc.ptrace.restype = ctypes.c_long


class Regs(ctypes.Structure):
    _fields_ = [
        ("r15", ctypes.c_ulonglong),
        ("r14", ctypes.c_ulonglong),
        ("r13", ctypes.c_ulonglong),
        ("r12", ctypes.c_ulonglong),
        ("rbp", ctypes.c_ulonglong),
        ("rbx", ctypes.c_ulonglong),
        ("r11", ctypes.c_ulonglong),
        ("r10", ctypes.c_ulonglong),
        ("r9", ctypes.c_ulonglong),
        ("r8", ctypes.c_ulonglong),
        ("rax", ctypes.c_ulonglong),
        ("rcx", ctypes.c_ulonglong),
        ("rdx", ctypes.c_ulonglong),
        ("rsi", ctypes.c_ulonglong),
        ("rdi", ctypes.c_ulonglong),
        ("orig_rax", ctypes.c_ulonglong),
        ("rip", ctypes.c_ulonglong),
        ("cs", ctypes.c_ulonglong),
        ("eflags", ctypes.c_ulonglong),
        ("rsp", ctypes.c_ulonglong),
        ("ss", ctypes.c_ulonglong),
        ("fs_base", ctypes.c_ulonglong),
        ("gs_base", ctypes.c_ulonglong),
        ("ds", ctypes.c_ulonglong),
        ("es", ctypes.c_ulonglong),
        ("fs", ctypes.c_ulonglong),
        ("gs", ctypes.c_ulonglong),
    ]


def ptrace(req, pid, addr=None, data=None):
    ret = libc.ptrace(req, pid, addr, data)
    if ret == -1:
        err = ctypes.get_errno()
        raise OSError(err, os.strerror(err))
    return ret


def read_bytes(pid, addr, size):
    with open(f"/proc/{pid}/mem", "rb", buffering=0) as mem:
        mem.seek(addr)
        return mem.read(size)


def read_cstr(pid, addr, limit=4096):
    if not addr:
        return ""
    buf = read_bytes(pid, addr, limit)
    end = buf.find(b"\x00")
    if end >= 0:
        buf = buf[:end]
    return buf.decode("utf-8", "replace")


def read_u64(pid, addr):
    return int.from_bytes(read_bytes(pid, addr, 8), "little")


def get_regs(pid):
    regs = Regs()
    ptrace(PTRACE_GETREGS, pid, None, ctypes.byref(regs))
    return regs


def path_is_state(path, state_path):
    if path == state_path:
        return True
    base = os.path.basename(state_path)
    return path == base or path.endswith("/" + base)


def flags_are_write(flags):
    return (flags & O_ACCMODE) in (1, 2)


def open_path_and_flags(pid, regs):
    if regs.orig_rax == SYS_OPEN:
        return read_cstr(pid, regs.rdi), regs.rsi
    if regs.orig_rax == SYS_OPENAT:
        return read_cstr(pid, regs.rsi), regs.rdx
    if regs.orig_rax == SYS_OPENAT2:
        return read_cstr(pid, regs.rsi), read_u64(pid, regs.rdx)
    return "", 0


def swap_to_symlink(state_path, secret_path):
    if os.path.islink(state_path):
        return False
    os.unlink(state_path)
    os.symlink(secret_path, state_path)
    return True


def trace(state_path, secret_path, cwd, command, payload):
    read_fd, write_fd = os.pipe()
    pid = os.fork()
    if pid == 0:
        os.close(write_fd)
        os.dup2(read_fd, 0)
        if read_fd != 0:
            os.close(read_fd)
        os.chdir(cwd)
        try:
            ptrace(PTRACE_TRACEME, 0)
        except OSError as exc:
            print(f"TRACEME failed: {exc}", file=sys.stderr)
            os._exit(127)
        os.kill(os.getpid(), signal.SIGSTOP)
        os.execvp(command[0], command)
        os._exit(127)

    os.close(read_fd)
    os.write(write_fd, payload)
    os.close(write_fd)

    _, status = os.waitpid(pid, 0)
    options = (
        PTRACE_O_TRACESYSGOOD
        | PTRACE_O_TRACEFORK
        | PTRACE_O_TRACEVFORK
        | PTRACE_O_TRACECLONE
        | PTRACE_O_TRACEEXEC
        | PTRACE_O_EXITKILL
    )
    ptrace(PTRACE_SETOPTIONS, pid, None, options)
    ptrace(PTRACE_SYSCALL, pid, None, 0)

    entering = set()
    swapped = False
    live = {pid}
    while live:
        try:
            wpid, status = os.waitpid(-1, 0)
        except ChildProcessError:
            break
        if os.WIFEXITED(status) or os.WIFSIGNALED(status):
            live.discard(wpid)
            continue
        if not os.WIFSTOPPED(status):
            continue
        live.add(wpid)
        sig = os.WSTOPSIG(status)
        event = (status >> 16) & 0xFFFF
        if sig == (signal.SIGTRAP | 0x80) and event == 0:
            regs = get_regs(wpid)
            if wpid not in entering:
                entering.add(wpid)
                if regs.orig_rax in (SYS_OPEN, SYS_OPENAT, SYS_OPENAT2):
                    path, flags = open_path_and_flags(wpid, regs)
                    if path_is_state(path, state_path) and flags_are_write(flags):
                        if swap_to_symlink(state_path, secret_path):
                            swapped = True
            else:
                entering.discard(wpid)
            ptrace(PTRACE_SYSCALL, wpid, None, 0)
        else:
            cont = 0 if sig in (signal.SIGTRAP, signal.SIGSTOP) else sig
            ptrace(PTRACE_SYSCALL, wpid, None, cont)

    print(f"swapped={str(swapped).lower()}", file=sys.stderr)
    return 0


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--state", required=True)
    parser.add_argument("--secret", required=True)
    parser.add_argument("--cwd", required=True)
    parser.add_argument("command", nargs=argparse.REMAINDER)
    args = parser.parse_args()
    command = args.command
    if command and command[0] == "--":
        command = command[1:]
    if not command:
        print("missing command", file=sys.stderr)
        return 2
    state_path = os.path.abspath(args.state)
    secret_path = os.path.abspath(args.secret)
    payload = sys.stdin.buffer.read()
    try:
        return trace(state_path, secret_path, args.cwd, command, payload)
    except OSError as exc:
        print(f"ptrace harness failed: {exc}", file=sys.stderr)
        return 2


if __name__ == "__main__":
    sys.exit(main())
