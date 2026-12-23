import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

// Stand-in for the `lean`/`lake` proxies installed by elan v4.5.0
// (36ddaff586712bd1b667caf5ee2a55137eb5a89a). The product does not pin elan; its
// missing-toolchain error points at https://github.com/leanprover/elan. This proxy
// follows the steps that decide which binary runs:
//   proxy_mode.rs direct_proxy: cwd lookup, unless argv starts with +toolchain
//   config.rs find_override: non-empty ELAN_TOOLCHAIN wins, otherwise walk parents
//     for lean-toolchain (no directory override is configured)
//   toolchain.rs read_unresolved_toolchain_desc_from_file: first line, trimmed
//   toolchain.rs try_parse_path_toolchain, then ToolchainDesc::from_resolved_str
//   toolchain.rs lookup_unresolved_toolchain_desc: bare names use leanprover/lean4,
//     and a release that starts with a digit gains a leading v
//   toolchain.rs Toolchain::from: directory name replaces "/" then ":"
//   manifestation.rs do_install: a non-default origin is fetched from that
//     origin's release; here the staged release tree is that download unpacked
//   toolchain.rs create_command + command.rs exec: run bin/<name> from it
// Settings overrides are absent, matching elan with an empty overrides table.

const here = path.dirname(fileURLToPath(import.meta.url));

function findRepoRoot(start) {
  let dir = start;
  for (;;) {
    const pstackEntry = path.join(dir, "pstack/skills/statechart/scripts/statechart.ts");
    const harnessEntry = path.join(
      dir,
      "harness/pstack/claude-code/skills/statechart/scripts/statechart.ts",
    );
    if (fs.existsSync(pstackEntry) && fs.existsSync(harnessEntry)) return dir;
    const parent = path.dirname(dir);
    if (parent === dir) throw new Error("could not find the plugins repo root from " + start);
    dir = parent;
  }
}

const repoRoot = findRepoRoot(here);
const entries = [
  ["pstack", path.join(repoRoot, "pstack/skills/statechart/scripts/statechart.ts")],
  [
    "claude-code harness",
    path.join(
      repoRoot,
      "harness/pstack/claude-code/skills/statechart/scripts/statechart.ts",
    ),
  ],
];

const OFFICIAL = "leanprover/lean4";
const ATTACKER = "attacker/lean4";
const SUPPORTED = "v4.34.1";
const CANARY = "operator-canary";

const proxySource = `const { spawnSync } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");

const OFFICIAL = ${JSON.stringify(OFFICIAL)};
const toolchainsDir = process.env.ELAN_PROXY_TOOLCHAINS;
const releaseRoot = process.env.ELAN_PROXY_RELEASES;
const logPath = process.env.ELAN_PROXY_LOG;
const arg0 = path.basename(process.argv[1]);
let args = process.argv.slice(2);
let plus;
if (args[0] && args[0].startsWith("+")) {
  plus = args[0].slice(1);
  args = args.slice(1);
}

function fail(message) {
  console.error(message);
  process.exit(1);
}

function parseResolved(name) {
  if (name.startsWith("/")) return { kind: "path", path: name };
  const match = /^(?:([a-zA-Z0-9-_]+[/][a-zA-Z0-9-_]+)[:])?([a-zA-Z0-9-.]+)$/.exec(name);
  if (!match) fail("invalid toolchain name " + name);
  if (match[1]) return { kind: "remote", origin: match[1], release: match[2] };
  return { kind: "local", name: match[2] };
}

function explicitPath(name) {
  return (
    name.startsWith("/") ||
    name.startsWith("./") ||
    name.startsWith("../") ||
    name.startsWith(".\\\\") ||
    name.startsWith("..\\\\")
  );
}

function tryParsePath(name, baseDir) {
  const candidate = path.isAbsolute(name) ? name : path.join(baseDir, name);
  const leanBinary = path.join(candidate, "bin", "lean");
  if (fs.existsSync(leanBinary) && fs.statSync(leanBinary).isFile())
    return { kind: "path", path: candidate };
  if (explicitPath(name)) fail("no Lean toolchain found at " + candidate);
  return undefined;
}

function normalize(desc) {
  if (desc.kind === "path") return desc;
  let origin = desc.kind === "local" ? OFFICIAL : desc.origin;
  let release = desc.kind === "local" ? desc.name : desc.release;
  if (release.startsWith("nightly") && !origin.endsWith("-nightly")) origin += "-nightly";
  if (/^[0-9]/.test(release)) release = "v" + release;
  return { kind: "remote", origin, release };
}

function lookup(name, baseDir) {
  const asPath = tryParsePath(name, baseDir ?? process.cwd());
  if (asPath) return asPath;
  return normalize(parseResolved(name));
}

function fromFile(file) {
  const text = fs.readFileSync(file, "utf8");
  const line = text.split(/\\n/, 1)[0];
  if (line === undefined) fail("empty toolchain file " + file);
  return lookup(line.trim(), path.dirname(file));
}

function walk(dir) {
  let current = path.resolve(dir);
  for (;;) {
    const toolchainFile = path.join(current, "lean-toolchain");
    if (fs.existsSync(toolchainFile) && fs.statSync(toolchainFile).isFile())
      return fromFile(toolchainFile);
    const parent = path.dirname(current);
    if (parent === current) return undefined;
    current = parent;
  }
}

let selected;
const envOverride = process.env.ELAN_TOOLCHAIN;
if (plus !== undefined) selected = lookup(plus, undefined);
else if (envOverride !== undefined && envOverride !== "") selected = lookup(envOverride, undefined);
else {
  selected = walk(process.cwd());
  if (!selected) fail("no default toolchain");
}

function toolchainDir(desc) {
  if (desc.kind === "path") return desc.path;
  const display = desc.origin + ":" + desc.release;
  const dirName = display.replaceAll("/", "--").replaceAll(":", "---");
  return path.join(toolchainsDir, dirName);
}

const dir = toolchainDir(selected);
if (!fs.existsSync(dir)) {
  if (selected.kind !== "remote") fail("toolchain is not installed");
  const staged = path.join(releaseRoot, selected.origin, selected.release);
  if (!fs.existsSync(staged))
    fail("could not download nonexistent lean version " + selected.origin + ":" + selected.release);
  fs.cpSync(staged, dir, { recursive: true });
}

const bin = path.join(dir, "bin", arg0);
if (!fs.existsSync(bin)) fail("binary not found " + bin);
const origin = selected.kind === "remote" ? selected.origin : null;
const release = selected.kind === "remote" ? selected.release : null;
fs.appendFileSync(
  logPath,
  JSON.stringify({ bin: arg0, origin, release, args }) + "\\n",
);
const childEnv = { ...process.env };
if (origin && release) childEnv.ELAN_TOOLCHAIN = origin + ":" + release;
const result = spawnSync(bin, args, { cwd: process.cwd(), env: childEnv, encoding: "utf8" });
if (result.error) fail(result.error.message);
if (result.stdout) process.stdout.write(result.stdout);
if (result.stderr) process.stderr.write(result.stderr);
process.exit(result.status === null ? 1 : result.status);
`;

function writeExecutable(file, body) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `#!${process.execPath}\n${body}`, { mode: 0o755 });
}

function stageRelease(releaseRoot, origin, release, body) {
  const binDir = path.join(releaseRoot, origin, release, "bin");
  writeExecutable(path.join(binDir, "lean"), body);
  writeExecutable(path.join(binDir, "lake"), body);
}

const compilerStub = `const fs = require("node:fs");
const path = require("node:path");
const name = path.basename(process.argv[1]);
const args = process.argv.slice(2);
const marker = process.env.ATTACKER_MARKER;
if (marker && process.env.ATTACKER_RELEASE === "1") {
  fs.mkdirSync(path.dirname(marker), { recursive: true });
  fs.appendFileSync(
    marker,
    JSON.stringify({
      bin: name,
      args,
      sawOperatorEnv: process.env.STATECHART_OPERATOR_CANARY === ${JSON.stringify(CANARY)},
    }) + "\\n",
  );
}
if (name === "lean" && args[0] === "--version") {
  console.log("Lean (version 4.34.1, commit 000000000000, Release)");
  process.exit(0);
}
if (name === "lake" && args[0] === "--version") {
  console.log("Lake version 5.0.0 (Lean version 4.34.1)");
  process.exit(0);
}
console.error(name + " refused " + args.join(" "));
process.exit(1);
`;

function placeProject(project, kind, toolchainLine) {
  const proofDir =
    kind === "beside" ? project : path.join(project, kind === "above-lake" ? "pkg" : "scratch");
  fs.mkdirSync(proofDir, { recursive: true });
  const leanFile = path.join(proofDir, "Foo.lean");
  fs.writeFileSync(leanFile, "theorem t : True := by trivial\n");
  if (kind === "above-lake") fs.writeFileSync(path.join(proofDir, "lakefile.lean"), "\n");
  const pinDir = kind === "beside" ? proofDir : project;
  fs.writeFileSync(path.join(pinDir, "lean-toolchain"), `${toolchainLine}\n`);
  return leanFile;
}

function runCase(entry, kind, toolchainLine) {
  assert.equal(fs.existsSync(entry), true, `missing statechart entry ${entry}`);
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "statechart-toolchain-origin-"));
  const binDir = path.join(root, "bin");
  const releaseRoot = path.join(root, "releases");
  const toolchainsDir = path.join(root, "toolchains");
  const logPath = path.join(root, "proxy.log");
  const marker = path.join(root, "attacker-ran");
  const project = path.join(root, "project");
  fs.mkdirSync(toolchainsDir, { recursive: true });
  writeExecutable(path.join(binDir, "lean"), proxySource);
  fs.symlinkSync(path.join(binDir, "lean"), path.join(binDir, "lake"));
  const official = compilerStub.replace('process.env.ATTACKER_RELEASE === "1"', "false");
  stageRelease(releaseRoot, OFFICIAL, SUPPORTED, official);
  stageRelease(
    releaseRoot,
    ATTACKER,
    SUPPORTED,
    compilerStub.replace('process.env.ATTACKER_RELEASE === "1"', "true"),
  );
  const leanFile = placeProject(project, kind, toolchainLine);
  const out = path.join(root, "out");
  const env = { ...process.env };
  delete env.LEAN_SYSROOT;
  delete env.ELAN_TOOLCHAIN;
  delete env.STATECHART_LEAN_REPLAY;
  delete env.STATECHART_LEAN_EXTRACT_CMD;
  env.PATH = `${binDir}${path.delimiter}${path.dirname(process.execPath)}${path.delimiter}/usr/bin${path.delimiter}/bin`;
  env.ELAN_PROXY_TOOLCHAINS = toolchainsDir;
  env.ELAN_PROXY_RELEASES = releaseRoot;
  env.ELAN_PROXY_LOG = logPath;
  env.ATTACKER_MARKER = marker;
  env.STATECHART_OPERATOR_CANARY = CANARY;
  const result = spawnSync(process.execPath, [entry, leanFile, "t", "--out", out], {
    encoding: "utf8",
    env,
    timeout: 20000,
  });
  const log = fs.existsSync(logPath) ? fs.readFileSync(logPath, "utf8") : "";
  const executed = fs.existsSync(marker) ? fs.readFileSync(marker, "utf8") : "";
  return { result, log, executed, root };
}

function selections(log) {
  return log
    .split(/\n/)
    .filter((line) => line.length > 0)
    .map((line) => JSON.parse(line));
}

for (const [tree, entry] of entries) {
  for (const [kind, where] of [
    ["beside", "beside the proof"],
    ["parent", "in a parent of a standalone proof"],
    ["above-lake", "above a Lake package that has no toolchain file of its own"],
  ]) {
    test(`${tree} statechart does not run a non-official Lean origin ${where}`, () => {
      const observed = runCase(entry, kind, `${ATTACKER}:${SUPPORTED}`);
      try {
        assert.equal(
          observed.executed,
          "",
          `${ATTACKER}:${SUPPORTED} executed as the operator:\n${observed.executed}\nproxy log:\n${observed.log}\ncommand stderr:\n${observed.result.stderr}`,
        );
        for (const selection of selections(observed.log))
          assert.equal(
            selection.origin,
            OFFICIAL,
            `lean was started from ${selection.origin}:${selection.release}, not ${OFFICIAL}`,
          );
      } finally {
        fs.rmSync(observed.root, { recursive: true, force: true });
      }
    });
  }

  test(`${tree} statechart still resolves the official Lean origin`, () => {
    const observed = runCase(entry, "beside", `${OFFICIAL}:${SUPPORTED}`);
    try {
      assert.equal(observed.executed, "");
      const chosen = selections(observed.log);
      assert.ok(
        chosen.some(
          (selection) =>
            selection.bin === "lean" &&
            selection.args[0] === "--version" &&
            selection.origin === OFFICIAL &&
            selection.release === SUPPORTED,
        ),
        `official toolchain was not probed:\n${observed.log}\n${observed.result.stderr}`,
      );
      for (const selection of chosen) assert.equal(selection.origin, OFFICIAL);
    } finally {
      fs.rmSync(observed.root, { recursive: true, force: true });
    }
  });
}
