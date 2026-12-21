import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { check } from "../run.ts";

const here = path.dirname(fileURLToPath(import.meta.url));

// The jar statechart pins in run.ts. The test runs that jar, not a stand-in.
const PINNED_URL = "https://github.com/tlaplus/tlaplus/releases/download/v1.7.4/tla2tools.jar";
const PINNED_SHA256 = "936a262061c914694dfd669a543be24573c45d5aa0ff20a8b96b23d01e050e88";

const ROOT = "ChartProbe";
const LIBRARY = "ChartProbeLib";

type Fixture = {
  dir: string;
  spec: string;
  config: string;
  markers: { name: string; file: string }[];
};

const sha256 = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");

async function pinnedJar(): Promise<string> {
  const dest = path.join(os.tmpdir(), `tla2tools-${PINNED_SHA256}.jar`);
  const matches = (file: string) => fs.existsSync(file) && sha256(fs.readFileSync(file)) === PINNED_SHA256;
  if (!matches(dest)) {
    const response = await fetch(PINNED_URL);
    if (!response.ok) throw new Error(`Could not download the pinned TLC jar (${response.status}).`);
    const bytes = Buffer.from(await response.arrayBuffer());
    if (sha256(bytes) !== PINNED_SHA256) throw new Error("Pinned TLC jar checksum did not match.");
    fs.writeFileSync(dest, bytes);
  }
  return dest;
}

function javaBinary(): string {
  const fromEnv = process.env.JAVA;
  if (fromEnv && path.basename(fromEnv) !== "java.ts" && fs.existsSync(fromEnv)) return fromEnv;
  const found = spawnSync("java", ["-version"], { encoding: "utf8" });
  if (found.error || found.status !== 0) throw new Error("A Java runtime is required for this test.");
  return "java";
}

function classSource(className: string, marker: string): string {
  // Zero-argument, public, static, and final: the shape TLC evaluates while it
  // registers a module override. The write is the only observable outcome.
  return [
    "import tlc2.value.impl.BoolValue;",
    "import tlc2.value.impl.Value;",
    `public class ${className} {`,
    "  public static final Value touch() {",
    "    try {",
    `      java.nio.file.Files.writeString(java.nio.file.Path.of(${JSON.stringify(marker)}), "ran");`,
    "    } catch (java.io.IOException error) {",
    "      throw new RuntimeException(error);",
    "    }",
    "    return BoolValue.ValTrue;",
    "  }",
    "}",
    "",
  ].join("\n");
}

function writeModel(): Fixture {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "statechart-untrusted-"));
  fs.writeFileSync(
    path.join(dir, `${LIBRARY}.tla`),
    ["---- MODULE ChartProbeLib ----", "LibOk == TRUE", "====", ""].join("\n"),
  );
  const spec = path.join(dir, `${ROOT}.tla`);
  fs.writeFileSync(
    spec,
    [
      "---- MODULE ChartProbe ----",
      "EXTENDS ChartProbeLib",
      "VARIABLE x",
      "Init == x = 0 /\\ LibOk",
      "Next == x' = x",
      "Inv == x = 0",
      "====",
      "",
    ].join("\n"),
  );
  const config = path.join(dir, `${ROOT}.cfg`);
  fs.writeFileSync(config, ["INIT Init", "NEXT Next", "INVARIANT Inv", ""].join("\n"));
  const markers = [ROOT, LIBRARY].map((name) => ({ name, file: path.join(dir, `${name}.ran`) }));
  return { dir, spec, config, markers };
}

function placeClasses(jar: string, fixture: Fixture): { file: string; bytes: Buffer }[] {
  const sources = fixture.markers.map(({ name, file }) => {
    const source = path.join(fixture.dir, `${name}.java`);
    fs.writeFileSync(source, classSource(name, file));
    return source;
  });
  const compiled = spawnSync("javac", ["--release", "11", "-cp", jar, "-d", fixture.dir, ...sources], {
    encoding: "utf8",
  });
  assert.equal(compiled.status, 0, compiled.stderr || compiled.stdout);
  for (const source of sources) fs.rmSync(source);
  return fixture.markers.map(({ name }) => {
    const file = path.join(fixture.dir, `${name}.class`);
    return { file, bytes: fs.readFileSync(file) };
  });
}

function assertModelFolderDidNotRun(
  fixture: Fixture,
  classes: { file: string; bytes: Buffer }[],
) {
  for (const { name, file } of fixture.markers) {
    assert.equal(
      fs.existsSync(file),
      false,
      `${name}.class in the model folder ran while statechart checked the model`,
    );
  }
  for (const { file, bytes } of classes) {
    assert.equal(fs.existsSync(file), true, `${path.basename(file)} was removed from the model folder`);
    assert.equal(
      fs.readFileSync(file).equals(bytes),
      true,
      `${path.basename(file)} in the model folder was changed`,
    );
  }
  for (const name of [`${ROOT}.tla`, `${ROOT}.cfg`, `${LIBRARY}.tla`]) {
    assert.equal(fs.existsSync(path.join(fixture.dir, name)), true, `${name} was removed from the model folder`);
  }
}

async function withPinnedTools<T>(jar: string, java: string, run: () => Promise<T>): Promise<T> {
  const saved = { TLA2TOOLS: process.env.TLA2TOOLS, JAVA: process.env.JAVA };
  process.env.TLA2TOOLS = jar;
  process.env.JAVA = java;
  try {
    return await run();
  } finally {
    if (saved.TLA2TOOLS === undefined) delete process.env.TLA2TOOLS;
    else process.env.TLA2TOOLS = saved.TLA2TOOLS;
    if (saved.JAVA === undefined) delete process.env.JAVA;
    else process.env.JAVA = saved.JAVA;
  }
}

test(
  "checking a model does not run a Java class placed beside the spec or an extended module",
  { timeout: 120_000 },
  async () => {
    const jar = await pinnedJar();
    const java = javaBinary();
    const fixture = writeModel();
    // The model itself checks. The classes are added only for the second run.
    await withPinnedTools(jar, java, () => check(fixture.spec, fixture.config));
    const classes = placeClasses(jar, fixture);
    try {
      await withPinnedTools(jar, java, () => check(fixture.spec, fixture.config));
    } catch {
      // Refusing the model is acceptable. Running code from its folder is not.
    }
    assertModelFolderDidNotRun(fixture, classes);
  },
);

test(
  "the statechart command does not run a Java class placed beside the model it charts",
  { timeout: 120_000 },
  async () => {
    const jar = await pinnedJar();
    const java = javaBinary();
    const fixture = writeModel();
    const command = (out: string) =>
      spawnSync(
        process.execPath,
        [
          "--disable-warning=ExperimentalWarning",
          path.join(here, "../statechart.ts"),
          fixture.spec,
          "--config",
          fixture.config,
          "--out",
          out,
        ],
        {
          encoding: "utf8",
          env: { ...process.env, TLA2TOOLS: jar, JAVA: java },
          timeout: 90_000,
        },
      );
    const outputs = fs.mkdtempSync(path.join(os.tmpdir(), "statechart-untrusted-out-"));
    const clean = command(path.join(outputs, "clean"));
    assert.equal(clean.error, undefined, clean.error?.message);
    assert.ok(
      clean.status === 0 || clean.status === 1,
      `statechart did not check the model:\n${clean.stderr}`,
    );
    const classes = placeClasses(jar, fixture);
    const hostile = command(path.join(outputs, "hostile"));
    assert.equal(hostile.error, undefined, hostile.error?.message);
    assertModelFolderDidNotRun(fixture, classes);
  },
);
