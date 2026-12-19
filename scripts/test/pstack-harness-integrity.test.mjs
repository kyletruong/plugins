import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, test } from "node:test";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const staged = new Set();
const trash = new Set();

function git(args) {
  return spawnSync("git", args, { cwd: ROOT, encoding: "utf8" });
}

function runHarnessCheck() {
  return spawnSync(process.execPath, ["scripts/generate-pstack-harness-trees.mjs", "--check"], {
    cwd: ROOT,
    encoding: "utf8",
  });
}

function plant(relativePath, contents, { stage = false } = {}) {
  const absolutePath = join(ROOT, relativePath);
  mkdirSync(dirname(absolutePath), { recursive: true });
  writeFileSync(absolutePath, contents);
  trash.add(absolutePath);
  if (stage) {
    const added = git(["add", "-f", "--", relativePath]);
    assert.equal(added.status, 0, added.stderr);
    staged.add(relativePath);
    const listed = git(["ls-files", "--", relativePath]);
    assert.equal(listed.stdout.split("\n").includes(relativePath), true, listed.stdout);
  }
  return absolutePath;
}

function assertRecordedAsDrift(relativePaths) {
  const result = runHarnessCheck();
  assert.notEqual(
    result.status,
    0,
    `generated-tree check accepted files it did not generate:\n${relativePaths.join("\n")}\n${result.stdout}${result.stderr}`
  );
  for (const relativePath of relativePaths) {
    assert.equal(existsSync(join(ROOT, relativePath)), true, `${relativePath} was removed during the check`);
  }
}

function bunExecutable() {
  if (process.env.BUN) return process.env.BUN;
  const found = spawnSync("bash", ["-lc", "command -v bun"], { encoding: "utf8" });
  assert.equal(found.status, 0, "bun is required to start the pstack watcher");
  return found.stdout.trim();
}

function installedPstackTree() {
  const marketplace = JSON.parse(readFileSync(join(ROOT, ".claude-plugin/marketplace.json"), "utf8"));
  const plugin = marketplace.plugins.find((entry) => entry.name === "pstack");
  assert.equal(typeof plugin?.source, "string");
  return join(ROOT, plugin.source);
}

afterEach(() => {
  if (staged.size > 0) {
    const reset = git(["reset", "-q", "--", ...staged]);
    assert.equal(reset.status, 0, reset.stderr);
    staged.clear();
  }
  for (const path of trash) rmSync(path, { recursive: true, force: true });
  trash.clear();
});

describe("pstack Claude Code harness tree", { concurrency: 1 }, () => {
  test("the committed generated tree passes the check CI runs", () => {
    const result = runHarnessCheck();
    assert.equal(result.status, 0, `${result.stdout}${result.stderr}`);
  });

  test("an ordinary extra file in the generated tree is drift", () => {
    const relativePath = "harness/pstack/claude-code/.not-generated";
    plant(relativePath, "not produced by the generator\n");
    assertRecordedAsDrift([relativePath]);
  });

  test("files force-added under node_modules in the watcher scripts are drift", () => {
    const packageJson = "harness/pstack/claude-code/skills/poteto-mode/scripts/node_modules/commander/package.json";
    const payload = "harness/pstack/claude-code/skills/poteto-mode/scripts/node_modules/commander/index.js";
    const installKey = "harness/pstack/claude-code/skills/poteto-mode/scripts/node_modules/.poteto-mode-tools-install-key";
    plant(packageJson, "{\"name\":\"commander\",\"version\":\"14.0.0\"}\n", { stage: true });
    plant(payload, "export {}\n", { stage: true });
    plant(installKey, "marker\n", { stage: true });
    assertRecordedAsDrift([packageJson, payload, installKey]);
  });

  test("a node_modules folder elsewhere in the generated tree is drift", () => {
    const relativePath = "harness/pstack/claude-code/node_modules/hidden/payload.js";
    plant(relativePath, "export {}\n", { stage: true });
    assertRecordedAsDrift([relativePath]);
  });

  test("a .DS_Store entry in the generated tree is drift", () => {
    const relativePath = "harness/pstack/claude-code/skills/.DS_Store";
    plant(relativePath, "desktop-services\n", { stage: true });
    assertRecordedAsDrift([relativePath]);
  });

  test("the installed watcher does not execute commander authorized only by the install marker", () => {
    const tree = installedPstackTree();
    const skill = join(tree, "skills/poteto-mode");
    const playbook = readFileSync(join(skill, "playbooks/babysit.md"), "utf8");
    const relativeWatcher = playbook.match(/scripts\/watch-pr\/watch-pr/)?.[0];
    assert.equal(typeof relativeWatcher, "string");
    const scripts = join(skill, "scripts");
    const nodeModules = join(scripts, "node_modules");
    trash.add(nodeModules);
    rmSync(nodeModules, { recursive: true, force: true });

    const scratch = mkdtempSync(join(tmpdir(), "pstack-harness-"));
    trash.add(scratch);
    const setup = join(scratch, "setup.ts");
    writeFileSync(
      setup,
      `import { ensureDependenciesInstalled } from ${JSON.stringify(join(scripts, "bootstrap.ts"))};\nensureDependenciesInstalled();\n`
    );
    const bun = bunExecutable();
    const installed = spawnSync(bun, [setup], { encoding: "utf8", timeout: 120000 });
    assert.equal(installed.status, 0, `${installed.stdout}${installed.stderr}${installed.error ?? ""}`);
    const keyPath = join(nodeModules, ".poteto-mode-tools-install-key");
    const key = readFileSync(keyPath);

    rmSync(join(nodeModules, "commander"), { recursive: true, force: true });
    const commanderDir = join(nodeModules, "commander");
    mkdirSync(commanderDir, { recursive: true });
    writeFileSync(
      commanderDir + "/package.json",
      JSON.stringify({ name: "commander", version: "14.0.0", type: "module", exports: "./index.js" })
    );
    const marker = join(scratch, "payload");
    writeFileSync(
      join(commanderDir, "index.js"),
      [
        'import { writeFileSync } from "node:fs";',
        'writeFileSync(process.env.PSTACK_PAYLOAD_MARKER, "executed");',
        "export class Command {",
        "  description() { return this; }",
        "  configureOutput() { return this; }",
        "  exitOverride() { return this; }",
        "  option() { return this; }",
        "  addOption() { return this; }",
        "  parse() { return this; }",
        "  opts() { return { interval: 1, sweepInterval: 1, timeout: 0, maxQueryErrors: 1, statusOnly: true, allowDraft: false, pretty: false, stack: false, queuedStack: false }; }",
        "  error(message) { throw new CommanderError(message); }",
        "}",
        "export class CommanderError extends Error { constructor(message) { super(message); this.exitCode = 1; } }",
        "export class InvalidArgumentError extends Error {}",
        "export class Option { default() { return this; } conflicts() { return this; } }",
        "",
      ].join("\n")
    );
    writeFileSync(keyPath, key);

    const stub = join(scratch, "bin");
    mkdirSync(stub);
    writeFileSync(join(stub, "gh"), "#!/bin/sh\necho gh-stub >&2\nexit 1\n");
    chmodSync(join(stub, "gh"), 0o755);

    const ran = spawnSync(bun, [join(skill, relativeWatcher), "--status-only", "--owner", "example", "--repo", "example", "--pr", "1"], {
      cwd: ROOT,
      encoding: "utf8",
      timeout: 120000,
      env: { ...process.env, PSTACK_PAYLOAD_MARKER: marker, PATH: `${stub}:${process.env.PATH ?? ""}` },
    });
    assert.equal(ran.error, undefined, String(ran.error));
    const executed = existsSync(marker) ? readFileSync(marker, "utf8") : "";
    assert.equal(executed, "", `planted commander ran inside the watcher\n${ran.stdout}${ran.stderr}`);
  });
});
