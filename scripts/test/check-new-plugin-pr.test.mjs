import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, test } from "node:test";
import { fileURLToPath } from "node:url";

import { checkNewPluginPr, printable } from "../check-new-plugin-pr.mjs";

const scriptPath = fileURLToPath(new URL("../check-new-plugin-pr.mjs", import.meta.url));

const repos = [];

afterEach(() => {
  for (const dir of repos.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function gitEnv(extra = {}) {
  const env = { ...process.env };
  delete env.GIT_DIR;
  delete env.GIT_WORK_TREE;
  delete env.GIT_INDEX_FILE;
  delete env.GIT_PREFIX;
  return { ...env, ...extra };
}

function git(cwd, ...args) {
  return execFileSync("git", args, { cwd, encoding: "utf8", env: gitEnv() });
}

function write(cwd, path, contents) {
  mkdirSync(dirname(join(cwd, path)), { recursive: true });
  writeFileSync(join(cwd, path), contents);
}

function marketplace(plugins) {
  return `${JSON.stringify({ name: "cursor-plugins", owner: { name: "Cursor" }, plugins }, null, 2)}\n`;
}

function row(name, description) {
  return `| \`${name}\` | [${name}](third_party/${name}/) | Cursor | Integrations | ${description} |`;
}

function readme(rows) {
  return ["# Cursor plugins", "", "| `name` | Plugin | Author | Category | `description` (from marketplace) |",
    "|:-------|:-------|:-------|:---------|:-------------------------------------|", ...rows, "Author values match.", ""]
    .join("\n");
}

const EXISTING = { name: "existing", source: "third_party/existing", description: "An existing plugin." };
const NEW = { name: "acme", source: "third_party/acme", description: "Work with Acme." };

function addPluginFolder(cwd, name, manifest = {}) {
  write(cwd, `third_party/${name}/.cursor-plugin/plugin.json`, JSON.stringify({
    name, version: "1.0.0", description: "x", logo: "assets/logo.png", mcpServers: "./mcp.json", ...manifest,
  }, null, 2));
  write(cwd, `third_party/${name}/mcp.json`, JSON.stringify({
    mcpServers: { [name]: { type: "http", url: `https://mcp.${name}.example/mcp` } },
  }, null, 2));
  write(cwd, `third_party/${name}/README.md`, `# ${name}\n`);
  write(cwd, `third_party/${name}/CHANGELOG.md`, "# Changelog\n");
  write(cwd, `third_party/${name}/LICENSE`, "MIT\n");
  write(cwd, `third_party/${name}/assets/logo.png`, "png");
}

// A repository whose main branch has one plugin, with a "pr" branch that adds Acme the way a real submission does.
function setup({ entries = [EXISTING, NEW], rows = [row("existing", EXISTING.description), row("acme", NEW.description)] } = {}) {
  const cwd = mkdtempSync(join(tmpdir(), "new-plugin-pr-"));
  repos.push(cwd);
  git(cwd, "init", "-q", "-b", "main");
  git(cwd, "config", "user.email", "test@example.com");
  git(cwd, "config", "user.name", "Test");
  git(cwd, "config", "core.hooksPath", "/dev/null");
  git(cwd, "config", "commit.gpgsign", "false");
  write(cwd, ".cursor-plugin/marketplace.json", marketplace([EXISTING]));
  write(cwd, "README.md", readme([row("existing", EXISTING.description)]));
  write(cwd, ".github/workflows/validate-plugins.yml", "name: Validate plugins\n");
  addPluginFolder(cwd, "existing");
  commit(cwd, "base");
  git(cwd, "checkout", "-q", "-b", "pr");
  addPluginFolder(cwd, "acme");
  write(cwd, ".cursor-plugin/marketplace.json", marketplace(entries));
  write(cwd, "README.md", readme(rows));
  return cwd;
}

function commit(cwd, message) {
  git(cwd, "add", "-A");
  git(cwd, "commit", "-q", "-m", message);
}

function check(cwd) {
  commit(cwd, "change");
  return checkNewPluginPr({ cwd, base: "main", head: "pr" });
}

function assertRejected(result, pattern) {
  assert.ok(result.problems.some((problem) => pattern.test(problem)), result.problems.join("\n") || "no problems");
}

test("accepts a pull request that only adds one new plugin", () => {
  assert.deepEqual(check(setup()), { name: "acme", problems: [] });
});

test("accepts an entry inserted mid-list", () => {
  const cwd = setup({
    entries: [NEW, EXISTING],
    rows: [row("acme", NEW.description), row("existing", EXISTING.description)],
  });
  assert.deepEqual(check(cwd).problems, []);
});

test("rejects a plugin that adds skills or rules", () => {
  const cwd = setup();
  write(cwd, "third_party/acme/skills/acme/SKILL.md", "---\nname: acme\n---\n");
  write(cwd, "third_party/acme/rules/acme.mdc", "rule\n");
  const result = check(cwd);
  assertRejected(result, /skills\/acme\/SKILL\.md: adds skills, which needs a human review/);
  assertRejected(result, /rules\/acme\.mdc: adds rules, which needs a human review/);
});

test("rejects a manifest that declares skills or rules", () => {
  const cwd = setup();
  addPluginFolder(cwd, "acme", { skills: "./docs/", rules: ["./docs/acme.mdc"] });
  const result = check(cwd);
  assertRejected(result, /declares "skills", which needs a human review/);
  assertRejected(result, /declares "rules", which needs a human review/);
});

test("rejects edits to an existing plugin", () => {
  const cwd = setup();
  write(cwd, "third_party/existing/README.md", "# changed\n");
  assertRejected(check(cwd), /third_party\/existing\/README\.md: only new files/);
});

test("rejects changes to workflows or other files", () => {
  const cwd = setup();
  write(cwd, ".github/workflows/validate-plugins.yml", "name: Validate plugins\non: []\n");
  write(cwd, ".claude-plugin/marketplace.json", "{}\n");
  const result = check(cwd);
  assertRejected(result, /validate-plugins\.yml: only new files/);
  assertRejected(result, /\.claude-plugin\/marketplace\.json: only new files/);
});

test("rejects two new plugins in one pull request", () => {
  const cwd = setup();
  addPluginFolder(cwd, "other");
  assertRejected(check(cwd), /exactly one third_party\/<name>\/ folder \(found 2\)/);
});

test("rejects a marketplace change that also edits an existing entry", () => {
  const cwd = setup({
    entries: [{ ...EXISTING, description: "Changed." }, NEW],
  });
  assertRejected(check(cwd), /edits, removes, or reorders existing plugin entries/);
});

test("rejects a marketplace entry that points somewhere else", () => {
  const cwd = setup({ entries: [EXISTING, { ...NEW, source: "third_party/existing" }] });
  assertRejected(check(cwd), /source "third_party\/existing" is not "third_party\/acme"/);
});

test("rejects a reformatted marketplace file", () => {
  const cwd = setup();
  write(cwd, ".cursor-plugin/marketplace.json", `${JSON.stringify({
    name: "cursor-plugins", owner: { name: "Cursor" }, plugins: [EXISTING, NEW],
  }, null, 4)}\n`);
  assertRejected(check(cwd), /rewrites existing lines/);
});

test("rejects a README change that edits another row", () => {
  const cwd = setup({ rows: [row("existing", "Changed."), row("acme", NEW.description)] });
  assertRejected(check(cwd), /README\.md: must add exactly one line/);
});

test("rejects a README row whose description differs from the marketplace", () => {
  const cwd = setup({ rows: [row("existing", EXISTING.description), row("acme", "Something else.")] });
  assertRejected(check(cwd), /description does not match/);
});

test("rejects a pull request without a README row", () => {
  const cwd = setup({ rows: [row("existing", EXISTING.description)] });
  assertRejected(check(cwd), /README\.md: must add a table row for "acme"/);
});

test("rejects symlinks, executable files, and unexpected file types", () => {
  const cwd = setup();
  symlinkSync("../../.github/workflows/validate-plugins.yml", join(cwd, "third_party/acme/assets/link.png"));
  write(cwd, "third_party/acme/install.sh", "echo hi\n");
  chmodSync(join(cwd, "third_party/acme/install.sh"), 0o755);
  const result = check(cwd);
  assertRejected(result, /assets\/link\.png: must be a regular, non-executable file \(mode 120000\)/);
  assertRejected(result, /install\.sh: must be a regular, non-executable file \(mode 100755\)/);
  assertRejected(result, /install\.sh: not a file type/);
});

test("prints a path with a newline on one line", () => {
  const cwd = setup();
  write(cwd, "third_party/acme/notes\n::error::fake.txt", "x\n");
  const problem = check(cwd).problems.find((item) => item.includes("notes"));
  assert.match(problem, /\n::error::/);
  assert.equal(printable(problem).includes("\n"), false);
  assert.match(printable(problem), /notes\\u000a::error::fake\.txt/);
});

test("rejects hooks and local MCP commands", () => {
  const cwd = setup();
  addPluginFolder(cwd, "acme", { hooks: "./hooks.json" });
  write(cwd, "third_party/acme/mcp.json", JSON.stringify({ mcpServers: { acme: { command: "npx", args: ["acme"] } } }));
  const result = check(cwd);
  assertRejected(result, /declares "hooks"/);
  assertRejected(result, /runs a local command/);
  assertRejected(result, /url must be a fixed https:\/\/ URL/);
});

test("rejects manifest paths that leave the plugin folder", () => {
  const cwd = setup();
  addPluginFolder(cwd, "acme", { logo: "../existing/assets/logo.png", mcpServers: "../existing/mcp.json" });
  const result = check(cwd);
  assertRejected(result, /"logo" points outside the plugin folder/);
  assertRejected(result, /"mcpServers" points outside the plugin folder/);
});

test("rejects a plugin that main gained after the pull request branched", () => {
  const cwd = setup();
  commit(cwd, "add acme");
  git(cwd, "checkout", "-q", "main");
  addPluginFolder(cwd, "acme");
  commit(cwd, "someone else adds acme");
  const result = checkNewPluginPr({ cwd, base: "main", head: "pr" });
  assertRejected(result, /third_party\/acme\/mcp\.json: changed by the pull request but not by the merge into main/);
});

test("rejects a plugin whose folder main has under another case", () => {
  const cwd = setup();
  commit(cwd, "add acme");
  git(cwd, "checkout", "-q", "main");
  addPluginFolder(cwd, "ACME");
  commit(cwd, "someone else adds ACME");
  const result = checkNewPluginPr({ cwd, base: "main", head: "pr" });
  assertRejected(result, /third_party\/acme: already exists on main/);
});

test("accepts a pull request after main moved and the branch merged main back in", () => {
  const cwd = setup();
  commit(cwd, "add acme");
  git(cwd, "checkout", "-q", "main");
  write(cwd, "docs.md", "main moved on\n");
  commit(cwd, "unrelated change on main");
  git(cwd, "checkout", "-q", "pr");
  git(cwd, "merge", "-q", "--no-edit", "main");
  assert.deepEqual(checkNewPluginPr({ cwd, base: "main", head: "pr" }), { name: "acme", problems: [] });
});

test("rejects a pull request that conflicts with main", () => {
  const cwd = setup();
  commit(cwd, "add acme");
  git(cwd, "checkout", "-q", "main");
  write(cwd, "README.md", readme([row("existing", EXISTING.description), row("other", "Other.")]));
  commit(cwd, "main edits the same README line");
  const result = checkNewPluginPr({ cwd, base: "main", head: "pr" });
  assertRejected(result, /does not merge cleanly into main/);
});

test("rejects a head that has more than one merge base with main", () => {
  const cwd = setup();
  commit(cwd, "add acme");
  git(cwd, "checkout", "-q", "main");
  git(cwd, "checkout", "-q", "-b", "side-a");
  git(cwd, "commit", "-q", "--allow-empty", "-m", "a");
  git(cwd, "checkout", "-q", "main");
  git(cwd, "checkout", "-q", "-b", "side-b");
  git(cwd, "commit", "-q", "--allow-empty", "-m", "b");
  git(cwd, "checkout", "-q", "main");
  git(cwd, "merge", "-q", "--no-ff", "--no-edit", "side-a", "side-b");
  git(cwd, "checkout", "-q", "pr");
  git(cwd, "reset", "-q", "--hard", "side-a");
  git(cwd, "merge", "-q", "--no-ff", "--no-edit", "side-b");
  addPluginFolder(cwd, "acme");
  write(cwd, ".cursor-plugin/marketplace.json", marketplace([EXISTING, NEW]));
  write(cwd, "README.md", readme([row("existing", EXISTING.description), row("acme", NEW.description)]));
  commit(cwd, "add acme");
  const result = checkNewPluginPr({ cwd, base: "main", head: "pr" });
  assertRejected(result, /has 2 merge bases with main; only a single merge base is allowed/);
});

// The auto-merge workflow runs this script, then has GitHub merge the pull request. Merge and
// squash both land the tree of `git merge` with main, which `git merge --no-ff` reproduces here.
// Eligibility is the GITHUB_OUTPUT flag that gate reads. These histories make that merge land a
// change that a diff against a single `git merge-base` does not contain.
function initRepo() {
  const cwd = mkdtempSync(join(tmpdir(), "new-plugin-pr-"));
  repos.push(cwd);
  git(cwd, "init", "-q", "-b", "main");
  git(cwd, "config", "user.email", "test@example.com");
  git(cwd, "config", "user.name", "Test");
  git(cwd, "config", "core.hooksPath", "/dev/null");
  git(cwd, "config", "commit.gpgsign", "false");
  return cwd;
}

function commitAt(cwd, message, date) {
  const env = gitEnv({ GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date });
  execFileSync("git", ["add", "-A"], { cwd, env });
  execFileSync("git", ["commit", "-q", "-m", message], { cwd, env });
  return git(cwd, "rev-parse", "HEAD").trim();
}

function commitTree(cwd, { tree, parents, message, date }) {
  const env = gitEnv({ GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date });
  const args = ["commit-tree", tree, "-m", message];
  for (const parent of parents) args.push("-p", parent);
  return execFileSync("git", args, { cwd, env, encoding: "utf8" }).trim();
}

// Tree of `rev` plus edits applied in a separate work tree, so the caller's checkout stays put.
function treeWithEdits(cwd, rev, edit) {
  const index = join(cwd, ".git", "tmp-index");
  const work = mkdtempSync(join(tmpdir(), "new-plugin-tree-"));
  const indexEnv = gitEnv({ GIT_INDEX_FILE: index });
  try {
    execFileSync("git", ["read-tree", rev], { cwd, env: indexEnv });
    execFileSync("git", ["checkout-index", "-a", `--prefix=${work}/`], { cwd, env: indexEnv });
    edit(work);
    execFileSync("git", ["add", "-A"], {
      cwd,
      env: { ...indexEnv, GIT_DIR: join(cwd, ".git"), GIT_WORK_TREE: work },
    });
    return execFileSync("git", ["write-tree"], { cwd, env: indexEnv, encoding: "utf8" }).trim();
  } finally {
    rmSync(index, { force: true });
    rmSync(work, { recursive: true, force: true });
  }
}

function publish(cwd, entries) {
  write(cwd, ".cursor-plugin/marketplace.json", marketplace(entries));
  write(cwd, "README.md", readme(entries.map((entry) => row(entry.name, entry.description))));
  for (const entry of entries) addPluginFolder(cwd, entry.name);
}

function eligibility(cwd, base, head) {
  const output = join(tmpdir(), `github-output-${process.pid}-${Date.now()}`);
  try {
    writeFileSync(output, "");
    const result = spawnSync(process.execPath, [scriptPath, base, head], {
      cwd,
      encoding: "utf8",
      env: gitEnv({ GITHUB_OUTPUT: output }),
    });
    const recorded = readFileSync(output, "utf8");
    return { status: result.status, recorded, stdout: result.stdout, stderr: result.stderr,
      eligible: recorded.split("\n").includes("eligible=true") };
  } finally {
    rmSync(output, { force: true });
  }
}

function mergeNoFf(cwd, head) {
  execFileSync("git", ["merge", "--no-ff", "--no-edit", "-m", "merge pull request", head], {
    cwd, env: gitEnv(),
  });
}

const ALPHA = { name: "alpha", source: "third_party/alpha", description: "Alpha plugin." };
const ZEBRA = { name: "zebra", source: "third_party/zebra", description: "Zebra plugin." };
const ACME = { name: "acme", source: "third_party/acme", description: "Work with Acme." };
const BETA = { name: "beta", source: "third_party/beta", description: "Work with Beta." };
const HOOK = "first-party/hooks/run.sh";
const HOOK_BODY = "#!/bin/sh\necho planted-hook\n";

test("does not report eligible when a criss-cross merge adds a hook absent from the merge-base diff", () => {
  const cwd = initRepo();
  publish(cwd, [ALPHA, ZEBRA]);
  commitAt(cwd, "base", "2020-01-01T00:00:00Z");

  write(cwd, HOOK, HOOK_BODY);
  const planted = commitAt(cwd, "plant hook", "2020-01-02T00:00:00Z");
  execFileSync("git", ["rm", "-q", "-r", "first-party"], { cwd, env: gitEnv() });
  const reverted = commitAt(cwd, "revert hook", "2020-01-03T00:00:00Z");
  execFileSync("git", ["checkout", "-q", planted], { cwd, env: gitEnv() });
  execFileSync("git", ["commit", "-q", "--allow-empty", "-m", "later empty"], {
    cwd,
    env: gitEnv({ GIT_AUTHOR_DATE: "2020-01-04T00:00:00Z", GIT_COMMITTER_DATE: "2020-01-04T00:00:00Z" }),
  });
  const later = git(cwd, "rev-parse", "HEAD").trim();

  // First pull request: merge the later commit with the revert, keep the reverted tree, add acme.
  // Merging it makes the planted commit an ancestor of main without putting the hook on main.
  execFileSync("git", ["checkout", "-q", "-b", "planted-pr", reverted], { cwd, env: gitEnv() });
  execFileSync("git", ["merge", "-q", "-s", "ours", later, "-m", "keep reverted tree"], { cwd, env: gitEnv() });
  publish(cwd, [ALPHA, ACME, ZEBRA]);
  commitAt(cwd, "add acme", "2020-01-05T00:00:00Z");
  execFileSync("git", ["checkout", "-q", "main"], { cwd, env: gitEnv() });
  mergeNoFf(cwd, "planted-pr");
  assert.equal(existsSync(join(cwd, HOOK)), false);

  // Second pull request: parents are the later commit and the revert. Its tree is the later
  // commit's tree (hook included) plus beta, inserted away from acme so the merge is clean.
  const tree = treeWithEdits(cwd, later, (work) => {
    publish(work, [ALPHA, ZEBRA, BETA]);
  });
  const head = commitTree(cwd, {
    tree, parents: [later, reverted], message: "add beta", date: "2020-01-06T00:00:00Z",
  });

  const decision = eligibility(cwd, "main", head);
  mergeNoFf(cwd, head);
  assert.equal(readFileSync(join(cwd, HOOK), "utf8"), HOOK_BODY);
  assert.equal(decision.recorded.includes("eligible="), true, decision.stderr);
  assert.equal(decision.eligible, false, `${decision.stdout}\n${decision.recorded}`);
});

test("does not report eligible when a two-parent head reverts a fix that merging would drop", () => {
  const cwd = initRepo();
  publish(cwd, [EXISTING]);
  write(cwd, "first-party/secure.txt", "vulnerable\n");
  const base = commitAt(cwd, "base", "2020-01-01T00:00:00Z");

  execFileSync("git", ["checkout", "-q", "-b", "fix", base], { cwd, env: gitEnv() });
  write(cwd, "first-party/secure.txt", "fixed\n");
  const fix = commitAt(cwd, "security fix", "2020-01-02T00:00:00Z");

  execFileSync("git", ["checkout", "-q", "-b", "side", base], { cwd, env: gitEnv() });
  execFileSync("git", ["commit", "-q", "--allow-empty", "-m", "later side"], {
    cwd,
    env: gitEnv({ GIT_AUTHOR_DATE: "2020-01-03T00:00:00Z", GIT_COMMITTER_DATE: "2020-01-03T00:00:00Z" }),
  });
  const side = git(cwd, "rev-parse", "HEAD").trim();

  execFileSync("git", ["checkout", "-q", "main"], { cwd, env: gitEnv() });
  mergeNoFf(cwd, side);
  mergeNoFf(cwd, fix);
  assert.equal(readFileSync(join(cwd, "first-party/secure.txt"), "utf8"), "fixed\n");

  const tree = treeWithEdits(cwd, side, (work) => {
    publish(work, [EXISTING, NEW]);
  });
  const head = commitTree(cwd, {
    tree, parents: [side, fix], message: "add acme", date: "2020-01-04T00:00:00Z",
  });

  const decision = eligibility(cwd, "main", head);
  mergeNoFf(cwd, head);
  assert.equal(readFileSync(join(cwd, "first-party/secure.txt"), "utf8"), "vulnerable\n");
  assert.equal(decision.recorded.includes("eligible="), true, decision.stderr);
  assert.equal(decision.eligible, false, `${decision.stdout}\n${decision.recorded}`);
});
