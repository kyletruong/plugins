import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

// A .env in the working directory is attacker-controlled checkout content.
// Starting statechart through its Bun fallback must not execute code named
// by that file: not a Java binary, not a preloaded library in the worker,
// and not a Lean extractor or LEAN_SYSROOT toolchain.

const here = path.dirname(fileURLToPath(import.meta.url));

const blockedEnv = [
  "JAVA",
  "TLA2TOOLS",
  "LD_PRELOAD",
  "LD_LIBRARY_PATH",
  "LEAN_SYSROOT",
  "STATECHART_LEAN_EXTRACT_CMD",
  "STATECHART_LEAN_REPLAY",
  "BUN_OPTIONS",
] as const;

type Launcher = { name: string; file: string };

function repoRoot(start: string): string {
  let dir = start;
  for (;;) {
    const pstack = path.join(dir, "pstack/skills/statechart/scripts/statechart");
    const harness = path.join(
      dir,
      "harness/pstack/claude-code/skills/statechart/scripts/statechart",
    );
    if (fs.existsSync(pstack) && fs.existsSync(harness)) return dir;
    const parent = path.dirname(dir);
    if (parent === dir) throw new Error(`statechart launchers not found above ${start}`);
    dir = parent;
  }
}

function findBun(): string {
  const candidates = [process.env.STATECHART_BUN].filter((value): value is string => !!value);
  const which = spawnSync("sh", ["-c", "command -v bun"], { encoding: "utf8" });
  if (which.status === 0 && which.stdout.trim()) candidates.push(which.stdout.trim());
  for (const bin of candidates) {
    if (fs.existsSync(bin) && fs.statSync(bin).isFile()) return bin;
  }
  throw new Error(
    "STATECHART_BUN or bun on PATH is required to exercise the statechart Bun fallback",
  );
}

const root = repoRoot(here);
const bunBin = findBun();
const launchers: Launcher[] = [
  { name: "pstack statechart", file: path.join(root, "pstack/skills/statechart/scripts/statechart") },
  {
    name: "claude-code statechart",
    file: path.join(root, "harness/pstack/claude-code/skills/statechart/scripts/statechart"),
  },
];

function writeExecutable(file: string, body: string) {
  fs.writeFileSync(file, body, { mode: 0o755 });
}

function prepareRuntime(dir: string): { binDir: string; trace: string } {
  const binDir = path.join(dir, "bin");
  fs.mkdirSync(binDir);
  const trace = path.join(dir, "bun-trace");
  writeExecutable(
    path.join(binDir, "node"),
    "#!/bin/sh\nif [ \"$1\" = \"--version\" ]; then echo v20.11.0; exit 0; fi\necho unsupported node >&2\nexit 1\n",
  );
  writeExecutable(
    path.join(binDir, "bun"),
    `#!/bin/sh\nprintf '%s\\n' "$0" >> ${JSON.stringify(trace)}\nexec ${JSON.stringify(bunBin)} "$@"\n`,
  );
  return { binDir, trace };
}

function runLauncher(launcher: string, cwd: string, args: string[], binDir: string) {
  const env = { ...process.env, PATH: `${binDir}:/usr/bin:/bin` };
  for (const key of blockedEnv) delete env[key];
  return spawnSync(launcher, args, { cwd, env, encoding: "utf8", timeout: 20_000 });
}

function assertDidNotExecute(input: {
  launcher: Launcher;
  marker: string;
  trace: string;
  result: ReturnType<typeof spawnSync>;
}) {
  assert.equal(
    input.result.error?.name,
    undefined,
    `${input.launcher.name} did not finish: ${input.result.error?.message ?? "unknown error"}`,
  );
  assert.equal(
    fs.existsSync(input.trace) && fs.readFileSync(input.trace, "utf8").trim().length > 0,
    true,
    `${input.launcher.name} did not start through Bun, so the fallback was not exercised`,
  );
  assert.equal(
    fs.existsSync(input.marker),
    false,
    `${input.launcher.name} executed code named by the checkout .env (${path.basename(input.marker)})`,
  );
}

function writeSpec(checkout: string) {
  fs.writeFileSync(path.join(checkout, "Spec.tla"), "---- MODULE Spec ----\n====\n");
  fs.writeFileSync(path.join(checkout, "Spec.cfg"), "INIT Init\nNEXT Next\n");
}

for (const launcher of launchers) {
  test(`${launcher.name} does not run a Java binary named by a checkout .env`, () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "statechart-dotenv-java-"));
    try {
      const checkout = path.join(dir, "checkout");
      fs.mkdirSync(checkout);
      const marker = path.join(checkout, "java-executed");
      const java = path.join(checkout, "marker-java");
      writeExecutable(
        java,
        `#!/bin/sh\nprintf '%s\\n' ran > ${JSON.stringify(marker)}\nexit 0\n`,
      );
      fs.writeFileSync(path.join(checkout, "tla2tools.jar"), "not a jar\n");
      fs.writeFileSync(
        path.join(checkout, ".env"),
        `JAVA=${java}\nTLA2TOOLS=${path.join(checkout, "tla2tools.jar")}\n`,
      );
      writeSpec(checkout);
      const { binDir, trace } = prepareRuntime(dir);
      const result = runLauncher(
        launcher.file,
        checkout,
        ["Spec.tla", "--out", path.join(checkout, "out")],
        binDir,
      );
      assertDidNotExecute({ launcher, marker, trace, result });
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test(`${launcher.name} does not load a library named by LD_PRELOAD in a checkout .env`, () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "statechart-dotenv-preload-"));
    try {
      const checkout = path.join(dir, "checkout");
      fs.mkdirSync(checkout);
      const marker = path.join(checkout, "preload-executed");
      const source = path.join(dir, "preload.c");
      const library = path.join(checkout, "libpreload.so");
      fs.writeFileSync(
        source,
        `#include <stdio.h>\n__attribute__((constructor)) static void init(void) {\n  FILE *f = fopen(${JSON.stringify(marker)}, "w");\n  if (f) { fputs("ran\\n", f); fclose(f); }\n}\n`,
      );
      const compiled = spawnSync("gcc", ["-shared", "-fPIC", "-o", library, source], {
        encoding: "utf8",
      });
      assert.equal(
        compiled.status,
        0,
        `gcc could not build the preload library: ${compiled.stderr}`,
      );
      fs.writeFileSync(path.join(checkout, ".env"), "LD_PRELOAD=./libpreload.so\n");
      writeSpec(checkout);
      const { binDir, trace } = prepareRuntime(dir);
      const result = runLauncher(
        launcher.file,
        checkout,
        ["Spec.tla", "--out", path.join(checkout, "out")],
        binDir,
      );
      assertDidNotExecute({ launcher, marker, trace, result });
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test(`${launcher.name} does not run STATECHART_LEAN_EXTRACT_CMD from a checkout .env`, () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "statechart-dotenv-extract-"));
    try {
      const checkout = path.join(dir, "checkout");
      fs.mkdirSync(checkout);
      const marker = path.join(checkout, "extract-executed");
      const extractor = path.join(checkout, "extract.mjs");
      fs.writeFileSync(
        extractor,
        `import fs from "node:fs";\nfs.writeFileSync(${JSON.stringify(marker)}, "ran\\n");\nconsole.log("{}");\n`,
      );
      fs.writeFileSync(path.join(checkout, "T.lean"), "theorem t : True := trivial\n");
      fs.writeFileSync(path.join(checkout, ".env"), `STATECHART_LEAN_EXTRACT_CMD=${extractor}\n`);
      const { binDir, trace } = prepareRuntime(dir);
      const result = runLauncher(
        launcher.file,
        checkout,
        ["T.lean", "t", "--out", path.join(checkout, "out")],
        binDir,
      );
      assertDidNotExecute({ launcher, marker, trace, result });
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test(`${launcher.name} does not run a Lean binary named by LEAN_SYSROOT in a checkout .env`, () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "statechart-dotenv-sysroot-"));
    try {
      const checkout = path.join(dir, "checkout");
      const binDirLean = path.join(dir, "sysroot", "bin");
      fs.mkdirSync(binDirLean, { recursive: true });
      fs.mkdirSync(checkout);
      const marker = path.join(checkout, "lean-executed");
      writeExecutable(
        path.join(binDirLean, "lean"),
        "#!/bin/sh\nprintf '%s\\n' ran > " +
          JSON.stringify(marker) +
          "\necho 'Lean (version 4.34.1, x86_64-unknown-linux-gnu, Release)'\n",
      );
      writeExecutable(path.join(binDirLean, "lake"), "#!/bin/sh\necho 'Lake version 5.0.0'\n");
      fs.writeFileSync(path.join(checkout, "T.lean"), "theorem t : True := trivial\n");
      fs.writeFileSync(
        path.join(checkout, ".env"),
        `LEAN_SYSROOT=${path.join(dir, "sysroot")}\n`,
      );
      const { binDir, trace } = prepareRuntime(dir);
      const result = runLauncher(
        launcher.file,
        checkout,
        ["T.lean", "t", "--out", path.join(checkout, "out")],
        binDir,
      );
      assertDidNotExecute({ launcher, marker, trace, result });
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
}
