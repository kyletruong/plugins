import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, test } from "node:test";
import { fileURLToPath } from "node:url";

import { checkNewPluginPr } from "../check-new-plugin-pr.mjs";

const repoRoot = fileURLToPath(new URL("../..", import.meta.url));
const checkScript = fileURLToPath(new URL("../check-new-plugin-pr.mjs", import.meta.url));

const repos = [];

afterEach(() => {
  for (const dir of repos.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function git(cwd, ...args) {
  return execFileSync("git", args, { cwd, encoding: "utf8" });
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

function addPluginFolder(cwd, name) {
  const description = `Work with ${name}.`;
  write(cwd, `third_party/${name}/.cursor-plugin/plugin.json`, JSON.stringify({
    name, version: "1.0.0", description, logo: "assets/logo.png", mcpServers: "./mcp.json",
  }, null, 2));
  write(cwd, `third_party/${name}/mcp.json`, JSON.stringify({
    mcpServers: { [name]: { type: "http", url: `https://mcp.${name}.example/mcp` } },
  }, null, 2));
  write(cwd, `third_party/${name}/README.md`, `# ${name}\n`);
  write(cwd, `third_party/${name}/CHANGELOG.md`, "# Changelog\n");
  write(cwd, `third_party/${name}/LICENSE`, "MIT\n");
  write(cwd, `third_party/${name}/assets/logo.png`, "png");
  return description;
}

// A pull request that adds one remote-http plugin and nothing else. Callers pass a name or an extra
// asset that Git for Windows refuses to create. The auto-merge workflow merges when this check reports
// the pull request eligible.
function pullRequest(name, extraFiles = []) {
  const cwd = mkdtempSync(join(tmpdir(), "reserved-plugin-path-"));
  repos.push(cwd);
  git(cwd, "init", "-q", "-b", "main");
  git(cwd, "config", "user.email", "test@example.com");
  git(cwd, "config", "user.name", "Test");
  git(cwd, "config", "core.hooksPath", "/dev/null");
  git(cwd, "config", "commit.gpgsign", "false");
  write(cwd, ".cursor-plugin/marketplace.json", marketplace([EXISTING]));
  write(cwd, "README.md", readme([row("existing", EXISTING.description)]));
  addPluginFolder(cwd, "existing");
  git(cwd, "add", "-A");
  git(cwd, "commit", "-q", "-m", "base");
  git(cwd, "checkout", "-q", "-b", "pr");
  const description = addPluginFolder(cwd, name);
  for (const [path, contents] of extraFiles) write(cwd, path, contents);
  const entry = { name, source: `third_party/${name}`, description };
  write(cwd, ".cursor-plugin/marketplace.json", marketplace([EXISTING, entry]));
  write(cwd, "README.md", readme([row("existing", EXISTING.description), row(name, description)]));
  git(cwd, "add", "-A");
  git(cwd, "commit", "-q", "-m", "add plugin");
  return cwd;
}

function eligibility(cwd) {
  const result = checkNewPluginPr({ cwd, base: "main", head: "pr" });
  const output = join(cwd, "github-output.txt");
  writeFileSync(output, "");
  let status = 0;
  let stdout = "";
  try {
    stdout = execFileSync(process.execPath, [checkScript, "main", "pr"], {
      cwd,
      encoding: "utf8",
      env: { ...process.env, GITHUB_OUTPUT: output },
    });
  } catch (error) {
    status = error.status ?? 1;
    stdout = `${error.stdout ?? ""}`;
  }
  return { result, status, stdout, githubOutput: readFileSync(output, "utf8") };
}

function assertNotAutoMergeable(cwd) {
  const { result, status, stdout, githubOutput } = eligibility(cwd);
  assert.ok(
    result.problems.length > 0,
    `auto-merge check treated the pull request as eligible.\n${stdout}`,
  );
  assert.notEqual(status, 0, stdout);
  assert.doesNotMatch(githubOutput, /(^|\n)eligible=true(\n|$)/);
}

const RESERVED_PLUGIN_NAMES = ["aux", "con", "nul", "prn", "com1", "com9", "lpt1", "lpt9"];

// Asset basenames Git for Windows rejects even when an ordinary extension follows, plus characters
// it rejects anywhere in a path. The plugin directory itself is a normal name.
const RESERVED_ASSETS = [
  "assets/aux.png",
  "assets/AUX.png",
  "assets/con.svg",
  "assets/prn.jpg",
  "assets/nul.jpeg",
  "assets/com1.png",
  "assets/com9.webp",
  "assets/lpt1.png",
  "assets/lpt9.svg",
  "assets/conin$.png",
  "assets/conout$.png",
  "assets/aux.txt.png",
  "assets/a:b.png",
  "assets/a<b.png",
  "assets/a>b.png",
  'assets/a"b.png',
  "assets/a|b.png",
  "assets/a?b.png",
  "assets/a*b.png",
];

test("accepts an otherwise identical plugin whose paths Windows can check out", () => {
  const { result, status, githubOutput } = eligibility(pullRequest("acme"));
  assert.deepEqual(result.problems, []);
  assert.equal(status, 0);
  assert.match(githubOutput, /(^|\n)eligible=true(\n|$)/);
});

for (const name of RESERVED_PLUGIN_NAMES) {
  test(`does not auto-merge a plugin directory named ${name}`, () => {
    assertNotAutoMergeable(pullRequest(name));
  });
}

for (const asset of RESERVED_ASSETS) {
  test(`does not auto-merge a plugin that adds ${asset}`, () => {
    assertNotAutoMergeable(pullRequest("acme", [[`third_party/acme/${asset}`, "img"]]));
  });
}

test("does not auto-merge two asset paths that differ only by letter case", () => {
  assertNotAutoMergeable(pullRequest("acme", [[
    "third_party/acme/assets/Logo.png",
    "img",
  ]]));
});

function validatorFixture(name) {
  const root = mkdtempSync(join(tmpdir(), "validate-reserved-plugin-"));
  repos.push(root);
  mkdirSync(join(root, "scripts"), { recursive: true });
  cpSync(join(repoRoot, "scripts/validate-plugins.mjs"), join(root, "scripts/validate-plugins.mjs"));
  cpSync(join(repoRoot, "schemas"), join(root, "schemas"), { recursive: true });
  symlinkSync(join(repoRoot, "node_modules"), join(root, "node_modules"));
  write(root, ".cursor-plugin/marketplace.json", `${JSON.stringify({
    name: "cursor-plugins",
    owner: { name: "Cursor" },
    plugins: [{ name, source: `third_party/${name}` }],
  }, null, 2)}\n`);
  write(root, `third_party/${name}/.cursor-plugin/plugin.json`, `${JSON.stringify({ name }, null, 2)}\n`);
  return root;
}

function validate(name) {
  const root = validatorFixture(name);
  return spawnSync(process.execPath, ["scripts/validate-plugins.mjs"], { cwd: root, encoding: "utf8" });
}

test("validate-plugins accepts a portable plugin name", () => {
  const result = validate("acme");
  assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
});

for (const name of RESERVED_PLUGIN_NAMES) {
  test(`validate-plugins rejects a plugin named ${name}`, () => {
    const result = validate(name);
    assert.notEqual(
      result.status,
      0,
      `Validate plugins accepted a plugin named "${name}", which Windows cannot check out.\n${result.stdout}`,
    );
  });
}
