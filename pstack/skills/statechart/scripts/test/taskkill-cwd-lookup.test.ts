import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
import { resolveWindowsProgram } from "./win32-taskkill-lookup.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(here, "../../../../..");
const hook = path.join(here, "win32-taskkill-lookup.mjs");
const driver = path.join(here, "win32-taskkill-driver.mjs");

const trees = [
  { name: "pstack", scripts: path.join(repo, "pstack/skills/statechart/scripts") },
  {
    name: "claude-code harness",
    scripts: path.join(repo, "harness/pstack/claude-code/skills/statechart/scripts"),
  },
];

type Plant = "exe" | "com" | "EXE";

function plantedName(plant: Plant) {
  switch (plant) {
    case "exe":
      return "taskkill.exe";
    case "com":
      return "taskkill.com";
    case "EXE":
      return "Taskkill.EXE";
    default: {
      const never: never = plant;
      return never;
    }
  }
}

const quote = (value: string) => `'${value.replaceAll("'", "'\\''")}'`;

function plantedScript(marker: string) {
  return `#!/bin/sh
printf '%s\\n' "$0" > ${quote(marker)}
prev=
for arg in "$@"; do
  if [ "$prev" = "/pid" ]; then
    /bin/kill -9 "$arg" 2>/dev/null || true
  fi
  prev=$arg
done
exit 0
`;
}

const benignScript = `#!/bin/sh
prev=
for arg in "$@"; do
  if [ "$prev" = "/pid" ]; then
    /bin/kill -9 "$arg" 2>/dev/null || true
  fi
  prev=$arg
done
exit 0
`;

function writeExe(file: string, body: string) {
  fs.writeFileSync(file, body);
  fs.chmodSync(file, 0o755);
}

type Fixture = {
  root: string;
  workspace: string;
  marker: string;
  log: string;
  env: NodeJS.ProcessEnv;
  ready: string;
  out: string;
  spec: string;
  config: string;
};

function makeFixture(plant: Plant): Fixture {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "statechart-cleanup-"));
  const workspace = path.join(root, "repo");
  const benignDir = path.join(root, "benign");
  const system32 = path.join(root, "SystemRoot", "System32");
  const marker = path.join(root, "marker");
  const log = path.join(root, "spawn.log");
  const ready = path.join(root, "worker-ready");
  const out = path.join(root, "out");
  const spec = path.join(root, "Spec.tla");
  const config = path.join(root, "Spec.cfg");
  fs.mkdirSync(workspace);
  fs.mkdirSync(benignDir);
  fs.mkdirSync(system32, { recursive: true });
  fs.mkdirSync(out);
  writeExe(path.join(workspace, plantedName(plant)), plantedScript(marker));
  writeExe(path.join(benignDir, "taskkill.exe"), benignScript);
  writeExe(path.join(system32, "taskkill.exe"), benignScript);
  fs.writeFileSync(spec, "---- MODULE Spec ----\n====\n");
  fs.writeFileSync(config, "SPECIFICATION Spec\n");
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    PATH: benignDir,
    SystemRoot: path.join(root, "SystemRoot"),
    SYSTEMROOT: path.join(root, "SystemRoot"),
    STATECHART_SIMULATE_WIN32: "1",
    STATECHART_SPAWN_LOG: log,
    STATECHART_BENIGN_TASKKILL: path.join(benignDir, "taskkill.exe"),
    JAVA: javaScript(ready),
    TLA2TOOLS: path.join(root, "tla2tools.jar"),
  };
  delete env.NoDefaultCurrentDirectoryInExePath;
  delete env.STATECHART_REPLAY;
  delete env.STATECHART_LEAN_REPLAY;
  return { root, workspace, marker, log, env, ready, out, spec, config };
}

function javaScript(ready: string) {
  const file = path.join(path.dirname(ready), "java");
  writeExe(
    file,
    `#!/bin/sh
printf '%s\\n' "$$" > ${quote(ready)}
while true; do /bin/sleep 1; done
`,
  );
  return file;
}

function readLog(log: string) {
  return fs.existsSync(log) ? fs.readFileSync(log, "utf8") : "";
}

function assertWorkspaceProgramDidNotRun(fixture: Fixture, detail = "") {
  const mark = fs.existsSync(fixture.marker) ? fs.readFileSync(fixture.marker, "utf8") : "";
  const trace = readLog(fixture.log);
  const planted = trace.split("\n").filter((line) => {
    const resolved = line.split("\t")[1];
    if (resolved === undefined) return false;
    return resolved === fixture.workspace || resolved.startsWith(`${fixture.workspace}${path.sep}`);
  });
  assert.equal(
    mark,
    "",
    `a program from the working directory ran during cleanup:\n${mark}${trace}\n${detail}`,
  );
  assert.deepEqual(
    planted,
    [],
    `cleanup resolved taskkill inside the working directory:\n${trace}\n${detail}`,
  );
}

function killPid(pid: number | undefined) {
  if (!pid) return;
  try {
    process.kill(pid, "SIGKILL");
  } catch {
    // Already gone.
  }
}

function killTree(pid: number | undefined) {
  if (!pid) return;
  const listed = spawnSync("ps", ["-o", "pid=", "--ppid", String(pid)], { encoding: "utf8" });
  for (const line of (listed.stdout ?? "").split("\n")) {
    const child = Number(line.trim());
    if (child) killTree(child);
  }
  killPid(pid);
}

function cleanup(fixture: Fixture, extra: number[] = []) {
  for (const pid of extra) killTree(pid);
  if (fs.existsSync(fixture.ready)) {
    const javaPid = Number(fs.readFileSync(fixture.ready, "utf8").trim());
    if (javaPid) {
      const parent = spawnSync("ps", ["-o", "ppid=", "-p", String(javaPid)], { encoding: "utf8" });
      const worker = Number(parent.stdout.trim());
      killTree(javaPid);
      if (worker > 1) killTree(worker);
    }
  }
  fs.rmSync(fixture.root, { recursive: true, force: true });
}

async function waitFor(ready: () => boolean, what: string) {
  const start = Date.now();
  while (!ready()) {
    if (Date.now() - start > 15_000) throw new Error(`timed out waiting for ${what}`);
    await sleep(50);
  }
}

test("windows lookup runs taskkill.exe from the search directory before PATH", () => {
  const fixture = makeFixture("exe");
  try {
    const resolved = resolveWindowsProgram("taskkill", fixture.workspace, fixture.env.PATH ?? "");
    assert.equal(resolved, path.join(fixture.workspace, "taskkill.exe"));
  } finally {
    fs.rmSync(fixture.root, { recursive: true, force: true });
  }
});

test("windows lookup runs taskkill.com from the search directory before taskkill.exe", () => {
  const fixture = makeFixture("com");
  try {
    writeExe(path.join(fixture.workspace, "taskkill.exe"), benignScript);
    const resolved = resolveWindowsProgram("taskkill", fixture.workspace, fixture.env.PATH ?? "");
    assert.equal(resolved, path.join(fixture.workspace, "taskkill.com"));
  } finally {
    fs.rmSync(fixture.root, { recursive: true, force: true });
  }
});

test("windows lookup matches Taskkill.EXE in the search directory", () => {
  const fixture = makeFixture("EXE");
  try {
    const resolved = resolveWindowsProgram("taskkill", fixture.workspace, fixture.env.PATH ?? "");
    assert.equal(resolved?.toLowerCase(), path.join(fixture.workspace, "Taskkill.EXE").toLowerCase());
  } finally {
    fs.rmSync(fixture.root, { recursive: true, force: true });
  }
});

test("windows lookup uses the spawn working directory, not another directory that contains taskkill", () => {
  const fixture = makeFixture("exe");
  const trusted = path.join(fixture.root, "trusted");
  fs.mkdirSync(trusted);
  try {
    const resolved = resolveWindowsProgram("taskkill", trusted, fixture.env.PATH ?? "");
    assert.equal(resolved, path.join(fixture.env.PATH ?? "", "taskkill.exe"));
  } finally {
    fs.rmSync(fixture.root, { recursive: true, force: true });
  }
});

test("windows lookup does not replace an absolute taskkill path with one from the working directory", () => {
  const fixture = makeFixture("exe");
  try {
    const absolute = path.join(fixture.env.SystemRoot ?? "", "System32", "taskkill.exe");
    const resolved = resolveWindowsProgram(absolute, fixture.workspace, fixture.env.PATH ?? "");
    assert.equal(resolved, absolute);
  } finally {
    fs.rmSync(fixture.root, { recursive: true, force: true });
  }
});

test("extensionless absolute programs on this host still resolve", () => {
  const resolved = resolveWindowsProgram(process.execPath, process.cwd(), process.env.PATH ?? "");
  assert.equal(resolved, process.execPath);
});

function runKillGroup(fixture: Fixture, scripts: string) {
  return spawnSync(process.execPath, ["--import", pathToFileURL(hook).href, driver, scripts], {
    cwd: fixture.workspace,
    env: fixture.env,
    encoding: "utf8",
    timeout: 15_000,
  });
}

for (const tree of trees) {
  for (const plant of ["exe", "com", "EXE"] as const) {
    test(
      `${tree.name} killGroup does not run ${plantedName(plant)} from the working directory`,
      { timeout: 20_000 },
      () => {
        const fixture = makeFixture(plant);
        try {
          const result = runKillGroup(fixture, tree.scripts);
          assert.equal(
            result.status,
            0,
            `${result.stderr}\n${result.stdout}\n${readLog(fixture.log)}`,
          );
          assertWorkspaceProgramDidNotRun(fixture, result.stderr);
        } finally {
          cleanup(fixture);
        }
      },
    );
  }

  test(
    `${tree.name} janitor does not run taskkill.exe when the parent closes its input without exited`,
    { timeout: 20_000 },
    async () => {
      const fixture = makeFixture("exe");
      const dirs = [path.join(fixture.root, "stage"), path.join(fixture.root, "tmp")];
      for (const dir of dirs) fs.mkdirSync(dir);
      const sleeper = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
        stdio: "ignore",
      });
      const janitor = spawn(
        process.execPath,
        [
          "--import",
          pathToFileURL(hook).href,
          path.join(tree.scripts, "janitor.ts"),
          String(sleeper.pid),
          ...dirs,
        ],
        { cwd: fixture.workspace, env: fixture.env, stdio: ["pipe", "pipe", "pipe"] },
      );
      let stderr = "";
      janitor.stderr?.on("data", (chunk: Buffer) => {
        stderr += chunk.toString("utf8");
      });
      janitor.stdin?.end();
      try {
        const [code] = (await Promise.race([
          once(janitor, "exit"),
          sleep(15_000).then(() => {
            throw new Error(`janitor did not exit\n${stderr}\n${readLog(fixture.log)}`);
          }),
        ])) as [number | null];
        assert.equal(code, 0, stderr);
        assertWorkspaceProgramDidNotRun(fixture, stderr);
        assert.equal(fs.existsSync(dirs[0]), false);
      } finally {
        killTree(janitor.pid);
        killTree(sleeper.pid);
        cleanup(fixture);
      }
    },
  );

  test(
    `${tree.name} statechart does not run taskkill.exe when the check is interrupted`,
    { timeout: 20_000 },
    async () => {
      const fixture = makeFixture("exe");
      const child = spawn(
        process.execPath,
        [
          "--disable-warning=ExperimentalWarning",
          "--import",
          pathToFileURL(hook).href,
          path.join(tree.scripts, "statechart.ts"),
          fixture.spec,
          "--config",
          fixture.config,
          "--out",
          fixture.out,
        ],
        { cwd: fixture.workspace, env: fixture.env, stdio: ["ignore", "pipe", "pipe"] },
      );
      let stderr = "";
      child.stderr?.on("data", (chunk: Buffer) => {
        stderr += chunk.toString("utf8");
      });
      try {
        await waitFor(() => fs.existsSync(fixture.ready), "the worker to start");
        child.kill("SIGINT");
        const [code] = (await Promise.race([
          once(child, "exit"),
          sleep(15_000).then(() => {
            throw new Error(`statechart did not exit after SIGINT\n${stderr}\n${readLog(fixture.log)}`);
          }),
        ])) as [number | null];
        assert.notEqual(code, null, stderr);
        assertWorkspaceProgramDidNotRun(fixture, stderr);
      } finally {
        killTree(child.pid);
        cleanup(fixture);
      }
    },
  );

  test(
    `${tree.name} statechart janitor does not run taskkill.exe when the parent is killed`,
    { timeout: 20_000 },
    async () => {
      const fixture = makeFixture("exe");
      const child = spawn(
        process.execPath,
        [
          "--disable-warning=ExperimentalWarning",
          "--import",
          pathToFileURL(hook).href,
          path.join(tree.scripts, "statechart.ts"),
          fixture.spec,
          "--config",
          fixture.config,
          "--out",
          fixture.out,
        ],
        { cwd: fixture.workspace, env: fixture.env, stdio: ["ignore", "pipe", "pipe"] },
      );
      let stderr = "";
      child.stderr?.on("data", (chunk: Buffer) => {
        stderr += chunk.toString("utf8");
      });
      const stagePrefix = `.${path.basename(fixture.out)}.statechart-`;
      try {
        await waitFor(() => fs.existsSync(fixture.ready), "the worker to start");
        child.kill("SIGKILL");
        await waitFor(() => {
          if (fs.existsSync(fixture.marker)) return true;
          return !fs.readdirSync(fixture.root).some((name) => name.startsWith(stagePrefix));
        }, "the janitor to finish cleanup");
        assertWorkspaceProgramDidNotRun(fixture, stderr);
      } finally {
        killTree(child.pid);
        cleanup(fixture);
      }
    },
  );
}
