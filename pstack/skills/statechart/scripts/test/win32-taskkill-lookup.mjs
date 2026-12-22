// Stand-in for Node's Windows process launch lookup. This host is not Windows.
// The steps are the ones Node 22.24.0 (libuv 1.51.0) performs for spawn(file)
// without a shell:
//   lib/child_process.js normalizeSpawnArguments keeps a bare file name
//   src/process_wrap.cc leaves uv cwd NULL unless options.cwd is a non-empty string
//   deps/uv/src/win/process.c uv_spawn then search_path
// NeedCurrentDirectoryForExePathW is the Win32 API libuv calls with L"".
// Its default, read from ReactOS dll/win32/kernel32/client/path.c
// (NeedCurrentDirectoryForExePathW and BasepIsCurDirAllowedForPlainExeNames),
// includes the current directory unless NoDefaultCurrentDirectoryInExePath is
// set on the calling process. That variable is not read from the child's env block.

import childProcess from "node:child_process";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import os from "node:os";
import path from "node:path";

// Load os and path before process.platform is switched. Both latch the real
// platform at import, so the tool still creates POSIX temp directories here.
void os.tmpdir();

const realSpawn = childProcess.spawn;
const realSpawnSync = childProcess.spawnSync;
const realExecFile = childProcess.execFile;
const realExecFileSync = childProcess.execFileSync;

export function needCurrentDirectory() {
  return process.env.NoDefaultCurrentDirectoryInExePath === undefined;
}

function looksLikeWin32Drive(value) {
  return /^[A-Za-z]:/.test(value);
}

function applyExt(name, ext) {
  if (!ext) return name;
  if (name.endsWith(".")) return name + ext;
  return `${name}.${ext}`;
}

function splitFile(file) {
  let index = file.length;
  while (index > 0) {
    const ch = file[index - 1];
    if (ch === "\\" || ch === "/" || ch === ":") break;
    index -= 1;
  }
  return { dir: file.slice(0, index), name: file.slice(index), hasDir: index !== 0 };
}

// search_path_join_test. Leading-slash directories are drive-relative only when
// cwd itself has a drive letter. On this host, POSIX absolute directories are
// absolute so the tool's own node and java binaries still resolve.
function joinTest(dir, name, ext, cwd) {
  let cwdUse = cwd;
  let dirUse = dir;
  const dirLen = dir.length;
  const unc =
    dirLen > 2 &&
    (dir[0] === "\\" || dir[0] === "/") &&
    (dir[1] === "\\" || dir[1] === "/");
  if (unc) {
    cwdUse = "";
  } else if (dirLen >= 1 && (dir[0] === "/" || dir[0] === "\\") && !looksLikeWin32Drive(cwd)) {
    cwdUse = "";
  } else if (dirLen >= 1 && (dir[0] === "/" || dir[0] === "\\")) {
    cwdUse = cwd.length >= 2 ? cwd.slice(0, 2) : "";
  } else if (
    dirLen >= 2 &&
    dir[1] === ":" &&
    (dirLen < 3 || (dir[2] !== "/" && dir[2] !== "\\"))
  ) {
    if (cwd.length < 2 || cwd.slice(0, 2).toLowerCase() !== dir.slice(0, 2).toLowerCase())
      cwdUse = "";
    else dirUse = dir.slice(2);
  } else if (dirLen > 2 && dir[1] === ":") {
    cwdUse = "";
  }

  let result = "";
  if (cwdUse) {
    result += cwdUse;
    if (!"\\/:".includes(result[result.length - 1])) result += "\\";
  }
  if (dirUse) {
    result += dirUse;
    if (!"\\/:".includes(result[result.length - 1])) result += "\\";
  }
  result += applyExt(name, ext);
  return result;
}

function lookup(candidate) {
  const posixish = candidate.replaceAll("\\", "/");
  if (/^[A-Za-z]:/.test(posixish)) {
    try {
      return fs.statSync(posixish).isDirectory() ? null : posixish;
    } catch {
      return null;
    }
  }
  const absolute = path.resolve(posixish);
  const parts = absolute.split(path.sep).filter(Boolean);
  let current = absolute.startsWith(path.sep) ? path.sep : "";
  for (const part of parts) {
    let entries;
    try {
      entries = fs.readdirSync(current || ".");
    } catch {
      return null;
    }
    const hit = entries.find((entry) => entry.toLowerCase() === part.toLowerCase());
    if (!hit) return null;
    current = path.join(current, hit);
  }
  try {
    return fs.statSync(current).isDirectory() ? null : current;
  } catch {
    return null;
  }
}

function splitPath(pathEnv) {
  if (!pathEnv) return [];
  const parts = [];
  let start = 0;
  for (let i = 0; i <= pathEnv.length; i += 1) {
    if (i !== pathEnv.length && pathEnv[i] !== ";") continue;
    let slice = pathEnv.slice(start, i);
    if (
      (slice.startsWith('"') && slice.endsWith('"') && slice.length >= 2) ||
      (slice.startsWith("'") && slice.endsWith("'") && slice.length >= 2)
    ) {
      slice = slice.slice(1, -1);
    }
    if (slice.length > 0) parts.push(slice);
    start = i + 1;
  }
  return parts;
}

function walkExt(dir, name, cwd, nameHasExt) {
  const exts = nameHasExt ? ["", "com", "exe"] : ["com", "exe"];
  for (const ext of exts) {
    const found = lookup(joinTest(dir, name, ext, cwd));
    if (found) return found;
  }
  return null;
}

export function resolveWindowsProgram(file, cwd, pathEnv, searchCwd = needCurrentDirectory()) {
  if (file.length === 0 || file === ".") return null;
  const { dir, name, hasDir } = splitFile(file);
  const dot = name.indexOf(".");
  const nameHasExt = dot !== -1 && dot !== name.length - 1;
  if (hasDir) {
    const found = walkExt(dir, name, cwd, nameHasExt);
    if (found) return found;
    // This host's Node and Java binaries have no .exe suffix. Windows search
    // misses them; launch the named file when it exists so the tool can run.
    if (file.includes("/") || file.includes("\\")) {
      try {
        if (!fs.statSync(file).isDirectory()) return file;
      } catch {
        // The Windows search result is the only candidate.
      }
    }
    return null;
  }
  if (searchCwd) {
    const found = walkExt("", name, cwd, nameHasExt);
    if (found) return found;
  }
  for (const entry of splitPath(pathEnv)) {
    const found = walkExt(entry, name, cwd, nameHasExt);
    if (found) return found;
  }
  return null;
}

function pathEnvFrom(options) {
  if (options.env && typeof options.env === "object") {
    const key = Object.keys(options.env).find((item) => item.toLowerCase() === "path");
    if (key) {
      const value = options.env[key];
      if (typeof value === "string") return value;
    }
    return process.env.PATH ?? "";
  }
  return process.env.PATH ?? "";
}

function searchCwd(options) {
  return typeof options.cwd === "string" && options.cwd.length > 0 ? options.cwd : process.cwd();
}

function isTaskkillBase(name) {
  return /^taskkill(\.(exe|com))?$/i.test(name);
}

function note(resolved, file, cwd, extra) {
  const log = process.env.STATECHART_SPAWN_LOG;
  if (!log) return;
  if (!/taskkill/i.test(file) && !/taskkill/i.test(resolved)) return;
  fs.appendFileSync(log, `resolved\t${resolved}\tfile\t${file}\tcwd\t${cwd}\t${extra}\n`);
}

function resolveLaunch(file, options) {
  const cwd = searchCwd(options);
  const resolved = resolveWindowsProgram(file, cwd, pathEnvFrom(options));
  if (resolved) {
    note(resolved, file, cwd, "found");
    return resolved;
  }
  const { hasDir, name } = splitFile(file);
  const benign = process.env.STATECHART_BENIGN_TASKKILL;
  if (hasDir && isTaskkillBase(name) && benign) {
    note(benign, file, cwd, "missing-absolute");
    return benign;
  }
  note("", file, cwd, "miss");
  return null;
}

function parseSpawn(file, args, options) {
  if (Array.isArray(args)) {
    return {
      file,
      args,
      options: options && typeof options === "object" ? options : {},
    };
  }
  if (args && typeof args === "object") return { file, args: [], options: args };
  return { file, args: [], options: {} };
}

function parseExecFile(file, args, options, callback) {
  if (typeof args === "function") return { file, args: [], options: {}, callback: args };
  if (Array.isArray(args)) {
    if (typeof options === "function") return { file, args, options: {}, callback: options };
    return { file, args, options: options && typeof options === "object" ? options : {}, callback };
  }
  if (args && typeof args === "object")
    return { file, args: [], options: args, callback: options };
  return { file, args: [], options: {}, callback };
}

function install() {
  Object.defineProperty(process, "platform", { value: "win32", configurable: true });

  childProcess.spawn = (file, args, options) => {
    const parsed = parseSpawn(file, args, options);
    const resolved = resolveLaunch(String(parsed.file), parsed.options);
    if (!resolved) return realSpawn(process.execPath, ["-e", "process.exit(127)"]);
    return realSpawn(resolved, parsed.args, parsed.options);
  };

  childProcess.spawnSync = (file, args, options) => {
    const parsed = parseSpawn(file, args, options);
    const resolved = resolveLaunch(String(parsed.file), parsed.options);
    if (!resolved) {
      return realSpawnSync(process.execPath, ["-e", "process.exit(127)"], { encoding: "utf8" });
    }
    return realSpawnSync(resolved, parsed.args, parsed.options);
  };

  childProcess.execFile = (file, args, options, callback) => {
    const parsed = parseExecFile(file, args, options, callback);
    const resolved = resolveLaunch(String(parsed.file), parsed.options);
    const next = resolved ?? String(parsed.file);
    return realExecFile(next, parsed.args, parsed.options, parsed.callback);
  };

  childProcess.execFileSync = (file, args, options) => {
    const parsed = parseExecFile(file, args, options, undefined);
    const resolved = resolveLaunch(String(parsed.file), parsed.options);
    const next = resolved ?? String(parsed.file);
    return realExecFileSync(next, parsed.args, parsed.options);
  };

  syncBuiltinESMExports();
}

if (process.env.STATECHART_SIMULATE_WIN32 === "1") install();
