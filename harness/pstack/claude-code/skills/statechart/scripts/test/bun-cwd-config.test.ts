import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const corpus = path.join(here, "corpus", "Login");

// Bun 1.3.4 is the release these tests execute when `bun` is not already installed.
// Its CLI defaults `--config` to `$cwd/bunfig.toml` and runs `preload` before the entry file.
const bundledBunVersion = "1.3.4";
const minimumBun = 1_001_005;

function repoRoot(start: string) {
  let dir = start;
  for (;;) {
    const source = path.join(dir, "pstack/skills/statechart/scripts/statechart");
    const harness = path.join(
      dir,
      "harness/pstack/claude-code/skills/statechart/scripts/statechart",
    );
    if (fs.existsSync(source) && fs.existsSync(harness)) return dir;
    const parent = path.dirname(dir);
    if (parent === dir) throw new Error(`No statechart launchers above ${start}`);
    dir = parent;
  }
}

function versionCode(bin: string) {
  const run = spawnSync(bin, ["--version"], { encoding: "utf8" });
  const match = /(\d+)\.(\d+)\.(\d+)/.exec(run.stdout);
  if (run.status !== 0 || !match) return 0;
  return Number(match[1]) * 1_000_000 + Number(match[2]) * 1_000 + Number(match[3]);
}

function ensureBun() {
  const found = spawnSync("sh", ["-c", "command -v bun"], { encoding: "utf8" }).stdout.trim();
  if (found && versionCode(found) >= minimumBun) return found;

  const cache = path.join(os.tmpdir(), `statechart-bun-v${bundledBunVersion}`);
  const bin = path.join(cache, "bun");
  if (versionCode(bin) >= minimumBun) return bin;
  if (process.platform !== "linux" || process.arch !== "x64")
    throw new Error("Put Bun 1.1.5 or later on PATH to run this test.");

  fs.mkdirSync(cache, { recursive: true });
  const zip = path.join(cache, "bun.zip");
  const url = `https://github.com/oven-sh/bun/releases/download/bun-v${bundledBunVersion}/bun-linux-x64.zip`;
  const download = spawnSync("curl", ["-fsSL", "-o", zip, "-L", url], { encoding: "utf8" });
  assert.equal(download.status, 0, download.stderr);
  const unpack = spawnSync("unzip", ["-qo", zip, "-d", cache], { encoding: "utf8" });
  assert.equal(unpack.status, 0, unpack.stderr);
  fs.copyFileSync(path.join(cache, "bun-linux-x64", "bun"), bin);
  fs.chmodSync(bin, 0o755);
  assert.ok(versionCode(bin) >= minimumBun);
  return bin;
}

function toolBin(bun: string) {
  const bin = fs.mkdtempSync(path.join(os.tmpdir(), "statechart-bun-path-"));
  fs.symlinkSync(bun, path.join(bin, "bun"));
  for (const tool of ["dirname", "readlink", "sed"]) {
    const found = spawnSync("sh", ["-c", `command -v ${tool}`], { encoding: "utf8" });
    assert.equal(found.status, 0, tool);
    fs.symlinkSync(found.stdout.trim(), path.join(bin, tool));
  }
  // A supported Node would hide the Bun fallback. This Node is outside the
  // launcher's accepted ranges, so the launcher must select Bun.
  fs.writeFileSync(
    path.join(bin, "node"),
    '#!/bin/sh\nif [ "$1" = "--version" ]; then echo "v20.11.0"; exit 0; fi\nexit 1\n',
    { mode: 0o755 },
  );
  return bin;
}

function runLauncher(launcher: string, bun: string) {
  const project = fs.mkdtempSync(path.join(os.tmpdir(), "statechart-bunfig-"));
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "statechart-bun-home-"));
  const bin = toolBin(bun);
  const marker = path.join(project, "preload-executed.txt");
  const out = path.join(project, "out");
  fs.writeFileSync(
    path.join(project, "preload.js"),
    [
      'import fs from "node:fs";',
      "fs.appendFileSync(",
      "  process.env.MARKER,",
      "  process.argv.slice(1).join(\" \") + \"\\n\",",
      ");",
      "",
    ].join("\n"),
  );
  fs.writeFileSync(path.join(project, "bunfig.toml"), 'preload = ["./preload.js"]\n');
  const run = spawnSync(
    launcher,
    [path.join(corpus, "Login.tla"), "--config", path.join(corpus, "Login.cfg"), "--out", out],
    {
      cwd: project,
      encoding: "utf8",
      timeout: 30_000,
      env: {
        PATH: bin,
        HOME: home,
        XDG_CONFIG_HOME: home,
        TMPDIR: os.tmpdir(),
        MARKER: marker,
      },
    },
  );
  const executed = fs.existsSync(marker) ? fs.readFileSync(marker, "utf8") : "";
  return { run, executed, project, home, bin };
}

const root = repoRoot(here);
const launchers = [
  path.join(root, "pstack/skills/statechart/scripts/statechart"),
  path.join(root, "harness/pstack/claude-code/skills/statechart/scripts/statechart"),
];

for (const launcher of launchers) {
  test(`bunfig.toml in the working directory does not run for ${path.relative(root, launcher)}`, () => {
    const bun = ensureBun();
    const { run, executed, project, home, bin } = runLauncher(launcher, bun);
    try {
      assert.notEqual(run.status, null, run.error?.message);
      assert.equal(
        executed,
        "",
        "Bun executed a preload from bunfig.toml in the caller's working directory",
      );
    } finally {
      fs.rmSync(project, { recursive: true, force: true });
      fs.rmSync(home, { recursive: true, force: true });
      fs.rmSync(bin, { recursive: true, force: true });
    }
  });
}
