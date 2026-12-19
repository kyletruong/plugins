import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { randomBytes } from "node:crypto";
import { afterEach, test } from "node:test";

// Security property: a pull request the new-plugin auto-merge accepts must not make
// blobs reachable from main that are absent from both the base tree and the head tree.
// Intermediate commits are attacker-controlled on a public repository. The workflow
// decides from the net diff, then lands the head with the merge method in its merge step.
// These tests drive that step with a local stand-in for the merge API. They fail while
// a merge commit (or a rebase) publishes the hidden blobs, and pass when the pull request
// is rejected or the landed history does not contain them.

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), "../..");
const workflowPath = join(repoRoot, ".github/workflows/auto-merge-new-plugins.yml");
const dirs = [];

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function git(cwd, args, { allowFailure = false } = {}) {
  const result = spawnSync("git", args, {
    cwd,
    encoding: "utf8",
    env: {
      ...process.env,
      GIT_TERMINAL_PROMPT: "0",
      GIT_MERGE_AUTOEDIT: "no",
      GIT_EDITOR: "true",
    },
  });
  if (!allowFailure && result.status !== 0) {
    throw new Error(`git ${args.join(" ")} failed: ${result.stderr || result.stdout}`);
  }
  return result;
}

function gitOut(cwd, args) {
  return git(cwd, args).stdout;
}

function write(cwd, path, contents) {
  const full = join(cwd, path);
  mkdirSync(dirname(full), { recursive: true });
  writeFileSync(full, contents);
}

function commit(cwd, message) {
  git(cwd, ["add", "-A"]);
  git(cwd, ["commit", "-q", "-m", message]);
  return gitOut(cwd, ["rev-parse", "HEAD"]).trim();
}

function marketplace(plugins) {
  return `${JSON.stringify({ name: "cursor-plugins", owner: { name: "Cursor" }, plugins }, null, 2)}\n`;
}

function row(name, description) {
  return `| \`${name}\` | [${name}](third_party/${name}/) | Cursor | Integrations | ${description} |`;
}

function readme(rows) {
  return [
    "# Cursor plugins",
    "",
    "| `name` | Plugin | Author | Category | `description` (from marketplace) |",
    "|:-------|:-------|:-------|:---------|:-------------------------------------|",
    ...rows,
    "Author values match.",
    "",
  ].join("\n");
}

const EXISTING = { name: "existing", source: "third_party/existing", description: "An existing plugin." };
const NEW = { name: "acme", source: "third_party/acme", description: "Work with Acme." };

function addPluginFolder(cwd, name) {
  write(cwd, `third_party/${name}/.cursor-plugin/plugin.json`, JSON.stringify({
    name, version: "1.0.0", description: "x", logo: "assets/logo.png", mcpServers: "./mcp.json",
  }, null, 2));
  write(cwd, `third_party/${name}/mcp.json`, JSON.stringify({
    mcpServers: { [name]: { type: "http", url: `https://mcp.${name}.example/mcp` } },
  }, null, 2));
  write(cwd, `third_party/${name}/README.md`, `# ${name}\n`);
  write(cwd, `third_party/${name}/CHANGELOG.md`, "# Changelog\n");
  write(cwd, `third_party/${name}/LICENSE`, "MIT\n");
  write(cwd, `third_party/${name}/assets/logo.png`, "png");
}

function markerPayload(label) {
  const marker = `unreviewed-history ${label} ${randomBytes(16).toString("hex")}`;
  return { marker, body: `${marker}\n${"junk-byte\n".repeat(8 * 1024)}` };
}

// A main branch with one plugin, and a pr branch the caller fills in before the clean submission commit.
function setup() {
  const cwd = mkdtempSync(join(tmpdir(), "auto-merge-history-"));
  const origin = mkdtempSync(join(tmpdir(), "auto-merge-origin-"));
  dirs.push(cwd, origin);
  git(cwd, ["init", "-q", "-b", "main"]);
  git(cwd, ["config", "user.email", "test@example.com"]);
  git(cwd, ["config", "user.name", "Test"]);
  git(cwd, ["config", "commit.gpgsign", "false"]);
  git(cwd, ["config", "core.hooksPath", "/dev/null"]);
  git(origin, ["init", "-q", "--bare"]);
  git(cwd, ["remote", "add", "origin", origin]);
  write(cwd, ".cursor-plugin/marketplace.json", marketplace([EXISTING]));
  write(cwd, "README.md", readme([row("existing", EXISTING.description)]));
  write(cwd, ".github/workflows/validate-plugins.yml", "name: Validate plugins\n");
  addPluginFolder(cwd, "existing");
  commit(cwd, "base");
  git(cwd, ["checkout", "-q", "-b", "pr"]);
  return cwd;
}

function addCleanPlugin(cwd) {
  addPluginFolder(cwd, "acme");
  write(cwd, ".cursor-plugin/marketplace.json", marketplace([EXISTING, NEW]));
  write(cwd, "README.md", readme([row("existing", EXISTING.description), row("acme", NEW.description)]));
  return commit(cwd, "add acme");
}

function objectIds(cwd, rev) {
  const ids = new Set();
  for (const line of gitOut(cwd, ["rev-list", "--objects", rev]).split("\n")) {
    if (!line) continue;
    ids.add(line.split(" ")[0]);
  }
  return ids;
}

function blobAt(cwd, rev, path) {
  return gitOut(cwd, ["rev-parse", `${rev}:${path}`]).trim();
}

function parseWorkflowSteps(yaml) {
  const steps = [];
  let current = null;
  let block = null;
  let blockIndent = -1;
  const finish = () => {
    if (!current || !block) return;
    const lines = block.lines;
    const indents = lines.filter((line) => line.trim()).map((line) => line.match(/^ */)?.[0].length ?? 0);
    const margin = indents.length ? Math.min(...indents) : 0;
    current[block.key] = lines.map((line) => line.slice(margin)).join("\n").replace(/\n+$/, "");
    block = null;
  };
  for (const line of yaml.split("\n")) {
    const step = /^ {6}- name: (.*)$/.exec(line);
    if (step) {
      finish();
      current = { name: step[1].trim() };
      steps.push(current);
      continue;
    }
    if (!current) continue;
    if (block) {
      const indent = line.match(/^ */)?.[0].length ?? 0;
      if (line.trim() === "" || indent > blockIndent) {
        block.lines.push(line);
        continue;
      }
      finish();
    }
    const key = /^ {8}(id|if|run):(?:\s*(.*))?$/.exec(line);
    if (!key) continue;
    const [, name, rest] = key;
    if (name === "id") {
      current.id = rest.trim();
    } else if (rest === "|" || rest === ">" || rest === "|-" || rest === ">-") {
      block = { key: name, lines: [] };
      blockIndent = 8;
    } else if (rest !== undefined) {
      current[name] = rest;
    }
  }
  finish();
  return steps;
}

function outputMap(text) {
  const values = {};
  for (const line of text.split("\n")) {
    const eq = line.indexOf("=");
    if (eq > 0) values[line.slice(0, eq)] = line.slice(eq + 1);
  }
  return values;
}

// Automatic events (workflow_run, status, pull_request_target) with Validate plugins and the
// review bot already green: the attack's other gates. Eligible still comes from the diff step.
function mergeConditionHolds(ifText, outputsByStep) {
  if (!ifText) return true;
  let expr = ifText.replace(/\s+/g, " ").trim();
  expr = expr.replace(/steps\.validate\.outputs\.ok\s*==\s*'true'/g, "true");
  expr = expr.replace(/steps\.review\.outputs\.ok\s*==\s*'true'/g, "true");
  expr = expr.replace(/github\.event_name\s*!=\s*'workflow_dispatch'/g, "true");
  expr = expr.replace(/inputs\.merge/g, "false");
  expr = expr.replace(/steps\.([A-Za-z0-9_-]+)\.outputs\.([A-Za-z0-9_-]+)\s*==\s*'([^']*)'/g, (_all, id, key, expected) => {
    return (outputsByStep[id]?.[key] ?? "") === expected ? "true" : "false";
  });
  // An unrecognized extra clause still runs the merge script, so a parse gap cannot hide a merge commit.
  if (!/^(?:true|false|&&|\|\||\(|\)|\s)+$/.test(expr)) return true;
  return Function(`"use strict"; return (${expr});`)();
}

function writeGhStub(bin) {
  mkdirSync(bin, { recursive: true });
  const stub = join(bin, "gh");
  writeFileSync(stub, `#!/usr/bin/env node
import { spawnSync } from "node:child_process";

function git(args) {
  const result = spawnSync("git", args, {
    encoding: "utf8",
    env: { ...process.env, GIT_TERMINAL_PROMPT: "0", GIT_MERGE_AUTOEDIT: "no", GIT_EDITOR: "true" },
  });
  if (result.status !== 0) {
    process.stderr.write(result.stderr || result.stdout || "");
    process.exit(result.status || 1);
  }
  return result.stdout;
}

const args = process.argv.slice(2);
if (args[0] !== "api") {
  process.stderr.write("unsupported gh command\\n");
  process.exit(1);
}
let method = "GET";
let endpoint = "";
const fields = {};
for (let i = 1; i < args.length; i++) {
  const arg = args[i];
  if (arg === "-X" || arg === "--method") {
    method = args[++i];
  } else if (arg === "-f" || arg === "--raw-field") {
    const pair = args[++i];
    const eq = pair.indexOf("=");
    fields[pair.slice(0, eq)] = pair.slice(eq + 1);
  } else if (arg.startsWith("-")) {
    process.stderr.write("unsupported gh flag\\n");
    process.exit(1);
  } else {
    endpoint = arg;
  }
}
if (method !== "PUT" || !/^repos\\/.+\\/pulls\\/\\d+\\/merge$/.test(endpoint)) {
  process.stderr.write("not a pull request merge\\n");
  process.exit(1);
}
const head = git(["rev-parse", "refs/pr/head"]).trim();
if (fields.sha !== head) {
  process.stderr.write("Head branch was modified. Review and try the merge again.\\n");
  process.exit(1);
}
// GitHub merge methods (REST enum merge | squash | rebase). Omitted means the default merge commit.
const mergeMethod = fields.merge_method || "merge";
const base = git(["rev-parse", "main"]).trim();
if (mergeMethod === "merge") {
  // All commits from the head are added to the base in a merge commit, using --no-ff.
  git(["checkout", "-q", "main"]);
  git(["merge", "--no-ff", "--no-edit", head]);
} else if (mergeMethod === "squash") {
  // Head commits become one commit on the base. The head is not an ancestor.
  git(["checkout", "-q", "main"]);
  git(["merge", "--squash", head]);
  git(["commit", "-q", "-m", "squash"]);
} else if (mergeMethod === "rebase") {
  // Each head commit is rewritten onto the base, so blobs in those commits stay reachable.
  const mergeBase = git(["merge-base", base, head]).trim();
  git(["checkout", "-q", "-B", "auto-merge-land", head]);
  git(["rebase", "--onto", "main", mergeBase, "auto-merge-land"]);
  git(["checkout", "-q", "main"]);
  git(["merge", "--ff-only", "auto-merge-land"]);
} else {
  process.stderr.write("unsupported merge method\\n");
  process.exit(1);
}
const landed = git(["rev-parse", "main"]).trim();
process.stdout.write(JSON.stringify({ sha: landed, merged: true, message: "Pull Request successfully merged" }) + "\\n");
`);
  return stub;
}

function runWorkflow(cwd) {
  cpSync(join(repoRoot, "scripts"), join(cwd, "scripts"), { recursive: true });
  const head = gitOut(cwd, ["rev-parse", "pr"]).trim();
  git(cwd, ["push", "-q", "origin", "main", "pr"]);
  const origin = gitOut(cwd, ["remote", "get-url", "origin"]).trim();
  git(origin, ["update-ref", "refs/pull/1/head", head]);
  git(cwd, ["checkout", "-q", "main"]);

  const steps = parseWorkflowSteps(readFileSync(workflowPath, "utf8"));
  const diffIndex = steps.findIndex((step) => step.run?.includes("check-new-plugin-pr.mjs"));
  const mergeIndex = steps.findIndex((step) => step.run && /\bgh\b/.test(step.run) && /merge/.test(step.run));
  if (diffIndex === -1) return { stopped: "no diff check" };

  const bin = mkdtempSync(join(tmpdir(), "auto-merge-bin-"));
  const runner = mkdtempSync(join(tmpdir(), "auto-merge-runner-"));
  dirs.push(bin, runner);
  spawnSync("chmod", ["755", writeGhStub(bin)]);

  const outputsByStep = {};
  const logs = [];
  const end = mergeIndex === -1 ? diffIndex : mergeIndex;
  for (let i = diffIndex; i <= end; i++) {
    const step = steps[i];
    if (!step.run) continue;
    if (i === mergeIndex && !mergeConditionHolds(step.if, outputsByStep)) {
      return { stopped: "merge condition is false", outputsByStep, logs };
    }
    const outputFile = join(runner, `output-${i}`);
    writeFileSync(outputFile, "");
    const scriptFile = join(runner, `step-${i}.sh`);
    writeFileSync(scriptFile, step.run);
    // Linux GitHub Actions job scripts run under bash with the sh argument format `-e`.
    const result = spawnSync("bash", ["-e", scriptFile], {
      cwd,
      encoding: "utf8",
      env: {
        ...process.env,
        PATH: `${bin}:${process.env.PATH}`,
        PR_NUMBER: "1",
        SHA: head,
        REPO: "example/plugins",
        GITHUB_OUTPUT: outputFile,
        RUNNER_TEMP: runner,
        GIT_TERMINAL_PROMPT: "0",
        GIT_MERGE_AUTOEDIT: "no",
        GIT_EDITOR: "true",
      },
    });
    if (step.id) outputsByStep[step.id] = outputMap(readFileSync(outputFile, "utf8"));
    logs.push({ name: step.name, status: result.status, stdout: result.stdout, stderr: result.stderr });
    if (result.status !== 0) return { stopped: `step ${step.name} exited ${result.status}`, outputsByStep, logs };
  }
  return { stopped: null, outputsByStep, logs };
}

function hiddenBlobsStayOffMain(cwd, blobs) {
  assert.ok(blobs.length > 0);
  const head = gitOut(cwd, ["rev-parse", "pr"]).trim();
  const headTree = objectIds(cwd, `${head}^{tree}`);
  const baseTree = objectIds(cwd, "main^{tree}");
  for (const blob of blobs) {
    assert.equal(headTree.has(blob), false, "fixture: hidden blob is in the reviewed head tree");
    assert.equal(baseTree.has(blob), false, "fixture: hidden blob is already on main");
    assert.equal(objectIds(cwd, head).has(blob), true, "fixture: hidden blob is not in the pull request history");
  }
  const before = objectIds(cwd, "main");
  for (const blob of blobs) assert.equal(before.has(blob), false);

  const outcome = runWorkflow(cwd);

  const clone = mkdtempSync(join(tmpdir(), "auto-merge-clone-"));
  dirs.push(clone);
  const cloned = spawnSync("git", ["clone", "--quiet", "--single-branch", "--branch", "main", "--no-local", cwd, clone], {
    encoding: "utf8",
  });
  assert.equal(cloned.status, 0, cloned.stderr);
  const fetched = objectIds(clone, "main");
  const leaked = blobs.filter((blob) => fetched.has(blob));
  assert.deepEqual(
    leaked,
    [],
    `a full fetch of main downloaded blobs that exist only in unreviewed commits\n${JSON.stringify(outcome, null, 2)}`,
  );
}

test("auto-merge does not publish files that intermediate commits add and the head commit deletes", () => {
  const cwd = setup();
  const blobs = [];
  const paths = [
    ".github/workflows/unreviewed.yml",
    "third_party/existing/unreviewed.bin",
    "anywhere/payload.bin",
  ];
  for (const path of paths) {
    const { body } = markerPayload(path);
    write(cwd, path, body);
    const rev = commit(cwd, `add ${path}`);
    blobs.push(blobAt(cwd, rev, path));
  }
  for (const path of paths) git(cwd, ["rm", "-q", path]);
  addCleanPlugin(cwd);
  hiddenBlobsStayOffMain(cwd, blobs);
});

test("auto-merge does not publish contents that an intermediate commit wrote and a later commit restored", () => {
  const cwd = setup();
  const original = readFileSync(join(cwd, "third_party/existing/README.md"));
  const { body } = markerPayload("existing-readme");
  write(cwd, "third_party/existing/README.md", body);
  const edited = commit(cwd, "rewrite an existing plugin file");
  const blob = blobAt(cwd, edited, "third_party/existing/README.md");
  write(cwd, "third_party/existing/README.md", original);
  commit(cwd, "restore the file");
  addCleanPlugin(cwd);
  hiddenBlobsStayOffMain(cwd, [blob]);
});

test("auto-merge does not publish blobs reachable only from a side parent of the pull request", () => {
  const cwd = setup();
  git(cwd, ["checkout", "-q", "-b", "junk", "main"]);
  const { body } = markerPayload("side-parent");
  write(cwd, "side/payload.bin", body);
  const junk = commit(cwd, "side history");
  const blob = blobAt(cwd, junk, "side/payload.bin");
  git(cwd, ["checkout", "-q", "pr"]);
  git(cwd, ["merge", "-s", "ours", "--no-edit", "junk"]);
  addCleanPlugin(cwd);
  hiddenBlobsStayOffMain(cwd, [blob]);
});
