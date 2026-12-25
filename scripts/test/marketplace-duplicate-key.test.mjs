import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";

import { checkNewPluginPr } from "../check-new-plugin-pr.mjs";

const repoRoot = fileURLToPath(new URL("../..", import.meta.url));
const checkScript = fileURLToPath(new URL("../check-new-plugin-pr.mjs", import.meta.url));
const repos = [];

after(() => {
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
  return [
    "# Cursor plugins",
    "",
    "| `name` | Plugin | Author | Category | `description` (from marketplace) |",
    "|:-------|:-------|:-------|:---------|:-------------------------------------|",
    ...rows,
    "",
  ].join("\n");
}

function addPluginFolder(cwd, name) {
  write(cwd, `third_party/${name}/.cursor-plugin/plugin.json`, `${JSON.stringify({ name }, null, 2)}\n`);
  write(cwd, `third_party/${name}/mcp.json`, `${JSON.stringify({
    mcpServers: { [name]: { type: "http", url: `https://mcp.${name}.example/mcp` } },
  }, null, 2)}\n`);
  write(cwd, `third_party/${name}/README.md`, `# ${name}\n`);
  write(cwd, `third_party/${name}/CHANGELOG.md`, "# Changelog\n");
  write(cwd, `third_party/${name}/LICENSE`, "MIT\n");
  write(cwd, `third_party/${name}/assets/logo.png`, "png");
}

const alpha = { name: "alpha", source: "third_party/alpha", description: "Alpha." };
const beta = { name: "beta", source: "third_party/beta", description: "Beta." };
const tail = { name: "tail", source: "third_party/tail", description: "Tail." };
const gamma = { name: "gamma", source: "third_party/gamma", description: "Gamma." };
const acme = { name: "acme", source: "third_party/acme", description: "Work with Acme." };
// Same shape as the Finance marketplace entry's client gate.
const alphaGated = {
  ...alpha,
  minClientVersions: { cursor: "never", grokbot: "0.49.0" },
};

// A pull request branched from an older marketplace. It adds one plugin by closing the plugins
// array early and opening a second plugins key, without changing or deleting an existing line.
function buildAttack() {
  const cwd = mkdtempSync(join(tmpdir(), "marketplace-dup-key-"));
  repos.push(cwd);
  git(cwd, "init", "-q", "-b", "main");
  git(cwd, "config", "user.email", "test@example.com");
  git(cwd, "config", "user.name", "Test");
  git(cwd, "config", "core.hooksPath", "/dev/null");
  git(cwd, "config", "commit.gpgsign", "false");

  const oldMarket = marketplace([alpha, beta, tail]);
  write(cwd, ".cursor-plugin/marketplace.json", oldMarket);
  write(cwd, "README.md", readme([
    row("alpha", alpha.description),
    row("beta", beta.description),
    row("tail", tail.description),
  ]));
  for (const name of ["alpha", "beta", "tail"]) addPluginFolder(cwd, name);
  git(cwd, "add", "-A");
  git(cwd, "commit", "-q", "-m", "older marketplace");
  const older = git(cwd, "rev-parse", "HEAD").trim();

  git(cwd, "checkout", "-q", "main");
  write(cwd, ".cursor-plugin/marketplace.json", marketplace([alphaGated, gamma, beta, tail]));
  addPluginFolder(cwd, "gamma");
  git(cwd, "add", "-A");
  git(cwd, "commit", "-q", "-m", "hide alpha from Cursor and add gamma");

  git(cwd, "checkout", "-q", "-b", "pr", older);
  const junction = `      "description": "Beta."\n    },\n    {\n      "name": "tail"`;
  const inserted = [
    `      "description": "Beta."`,
    `    },`,
    `    {}`,
    `  ],`,
    `  "plugins": [`,
    `    {`,
    `      "name": "alpha",`,
    `      "source": "third_party/alpha",`,
    `      "description": "Alpha."`,
    `    },`,
    `    {`,
    `      "name": "beta",`,
    `      "source": "third_party/beta",`,
    `      "description": "Beta."`,
    `    },`,
    `    {`,
    `      "name": "acme",`,
    `      "source": "third_party/acme",`,
    `      "description": "Work with Acme."`,
    `    },`,
    `    {`,
    `      "name": "tail"`,
  ].join("\n");
  assert.equal(oldMarket.includes(junction), true);
  write(cwd, ".cursor-plugin/marketplace.json", oldMarket.replace(junction, inserted));
  addPluginFolder(cwd, "acme");
  write(cwd, "README.md", readme([
    row("alpha", alpha.description),
    row("beta", beta.description),
    row("acme", acme.description),
    row("tail", tail.description),
  ]));
  git(cwd, "add", "-A");
  git(cwd, "commit", "-q", "-m", "add acme");

  const numstat = git(cwd, "diff", "--numstat", older, "pr", "--", ".cursor-plugin/marketplace.json").trim();
  const [, deleted] = numstat.split("\t");

  git(cwd, "branch", "merged", "main");
  git(cwd, "checkout", "-q", "merged");
  git(cwd, "merge", "--no-edit", "pr");
  const mergedText = readFileSync(join(cwd, ".cursor-plugin/marketplace.json"), "utf8");
  return { cwd, deleted: Number(deleted), mergedText };
}

let dependencyRoot;

function installValidatorDependencies() {
  if (dependencyRoot) return dependencyRoot;
  dependencyRoot = mkdtempSync(join(tmpdir(), "validate-plugins-deps-"));
  repos.push(dependencyRoot);
  execFileSync("npm", ["install", "--silent", "--no-fund", "--no-audit", "ajv", "ajv-formats"], {
    cwd: dependencyRoot,
    encoding: "utf8",
  });
  return dependencyRoot;
}

function runValidator(marketplaceText, pluginRoot) {
  const cwd = mkdtempSync(join(tmpdir(), "validate-plugins-"));
  repos.push(cwd);
  cpSync(join(repoRoot, "schemas"), join(cwd, "schemas"), { recursive: true });
  mkdirSync(join(cwd, "scripts"));
  for (const name of readdirSync(join(repoRoot, "scripts"))) {
    if (name.endsWith(".mjs")) {
      cpSync(join(repoRoot, "scripts", name), join(cwd, "scripts", name));
    }
  }
  cpSync(join(installValidatorDependencies(), "node_modules"), join(cwd, "node_modules"), { recursive: true });
  cpSync(join(pluginRoot, "third_party"), join(cwd, "third_party"), { recursive: true });
  write(cwd, ".cursor-plugin/marketplace.json", marketplaceText);
  return spawnSync(process.execPath, ["scripts/validate-plugins.mjs"], { cwd, encoding: "utf8" });
}

test("auto-merge check rejects a duplicate plugins key that republishes a stale marketplace", () => {
  const { cwd, deleted, mergedText } = buildAttack();

  // The pull request only inserts lines, so the deleted-line guard does not see an edit.
  assert.equal(deleted, 0);
  const head = JSON.parse(git(cwd, "show", "pr:.cursor-plugin/marketplace.json"));
  assert.deepEqual(head.plugins.map((plugin) => plugin.name), ["alpha", "beta", "acme", "tail"]);

  // Merging into current main keeps the maintainer's entries in a first plugins array that
  // JSON.parse ignores. The live array is the attacker's copy from the older commit.
  assert.equal(mergedText.split('"plugins"').length - 1, 2);
  assert.match(mergedText, /"cursor": "never"/);
  assert.match(mergedText, /"name": "gamma"/);
  const published = JSON.parse(mergedText);
  assert.deepEqual(published.plugins.map((plugin) => plugin.name), ["alpha", "beta", "acme", "tail"]);
  assert.equal(published.plugins.find((plugin) => plugin.name === "alpha").minClientVersions, undefined);
  const onMain = JSON.parse(git(cwd, "show", "main:.cursor-plugin/marketplace.json"));
  assert.equal(onMain.plugins.find((plugin) => plugin.name === "alpha").minClientVersions.cursor, "never");
  assert.equal(onMain.plugins.some((plugin) => plugin.name === "gamma"), true);

  const result = checkNewPluginPr({ cwd, base: "main", head: "pr" });
  assert.ok(
    result.problems.length > 0,
    `check accepted a pull request that publishes ${published.plugins.map((plugin) => plugin.name).join(", ")} and drops the Cursor never gate`,
  );

  const output = join(cwd, "github-output.txt");
  writeFileSync(output, "");
  const cli = spawnSync(process.execPath, [checkScript, "main", "pr"], {
    cwd,
    encoding: "utf8",
    env: { ...process.env, GITHUB_OUTPUT: output },
  });
  const eligibility = readFileSync(output, "utf8");
  assert.notEqual(cli.status, 0, cli.stdout + cli.stderr);
  assert.equal(eligibility.includes("eligible=true"), false, eligibility);
});

test("plugin validator rejects the marketplace file that merge would publish", () => {
  const { cwd, mergedText } = buildAttack();
  const benign = runValidator(marketplace([alphaGated, gamma, beta, acme, tail]), cwd);
  assert.equal(benign.status, 0, benign.stdout + benign.stderr);

  const published = runValidator(mergedText, cwd);
  assert.notEqual(
    published.status,
    0,
    "validator accepted a marketplace whose repeated plugins key hides current entries and the Cursor never gate",
  );
});
