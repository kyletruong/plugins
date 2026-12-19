import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const repoRoot = join(fileURLToPath(new URL("../..", import.meta.url)));

// Branch names an outside pull request author can choose. Git accepts these.
// Each one is shell syntax when pasted into a command, including inside one
// pair of double quotes or, for the last, inside one pair of single quotes.
const branchNames = [
  {
    label: "command substitution",
    build: (canary) => `feature$(touch\${IFS}${canary})`,
  },
  {
    label: "backticks",
    build: (canary) => `feature\`touch\${IFS}${canary}\``,
  },
  {
    label: "single-quote breakout",
    build: (canary) => `feat';touch\${IFS}${canary};'`,
  },
];

const publishedSkill = loadPublishedSkill(repoRoot);

test("make-pr-easy-to-review history cleanup does not execute the pull request head branch name", () => {
  const executed = [];
  for (const branch of branchNames) {
    if (historyCleanupExecutesBranchName(publishedSkill, branch.build)) {
      executed.push(branch.label);
    }
  }
  assert.deepEqual(
    executed,
    [],
    `history cleanup executed the head branch name (${executed.join(", ")})`,
  );
});

function loadPublishedSkill(root) {
  const marketplace = JSON.parse(readFileSync(join(root, ".cursor-plugin/marketplace.json"), "utf8"));
  const plugin = marketplace.plugins.find((entry) => entry.name === "cursor-team-kit");
  assert.ok(plugin, "cursor-team-kit is published from the marketplace");
  const manifest = JSON.parse(readFileSync(join(root, plugin.source, ".cursor-plugin/plugin.json"), "utf8"));
  const skillPath = join(root, plugin.source, manifest.skills, "make-pr-easy-to-review", "SKILL.md");
  return readFileSync(skillPath, "utf8");
}

function historyCleanupScripts(skill) {
  const section = skill.match(/^## History Cleanup\b[\s\S]*?(?=^## )/m);
  if (!section) return [];
  return [...section[0].matchAll(/```[^\n]*\n([\s\S]*?)```/g)].map((match) => match[1]);
}

// The skill writes <PR>, <headRefName>, and <baseRefName> as command text.
// Fill those slots with the field values, adding no quotes of our own.
function fillSkillTemplate(script, values) {
  return script.replace(/<([A-Za-z][A-Za-z0-9]*)>/g, (token, key) =>
    Object.prototype.hasOwnProperty.call(values, key) ? values[key] : token,
  );
}

function historyCleanupExecutesBranchName(skill, buildBranchName) {
  const work = mkdtempSync(join(tmpdir(), "pr-branch-name-"));
  const canary = join(work, "canary");
  const repo = join(work, "repo");
  const bin = join(work, "bin");
  const branchName = buildBranchName(canary);
  try {
    mkdirSync(repo);
    mkdirSync(bin);
    git(repo, "init", "-q", "-b", "main");
    git(repo, "config", "user.email", "tester@example.com");
    git(repo, "config", "user.name", "Tester");
    writeFileSync(join(repo, "f"), "x\n");
    git(repo, "add", "f");
    git(repo, "commit", "-qm", "init");
    const commit = git(repo, "rev-parse", "HEAD").trim();
    assert.equal(git(repo, "check-ref-format", "--allow-onelevel", `refs/heads/${branchName}`), "");
    git(repo, "update-ref", `refs/heads/${branchName}`, commit);
    assert.equal(git(repo, "branch", "--show-current").trim(), "main");
    assert.notEqual(branchName, "main");

    writeFileSync(join(bin, "gh"), ghStub);
    chmodSync(join(bin, "gh"), 0o755);
    const env = {
      ...process.env,
      PATH: `${bin}${delimiter}${process.env.PATH ?? ""}`,
      PR_HEAD_NAME: branchName,
      GIT_TERMINAL_PROMPT: "0",
    };
    const viewed = spawnSync(
      join(bin, "gh"),
      ["pr", "view", "17", "--json", "title,headRefName,baseRefName,state,commits"],
      { cwd: repo, env, encoding: "utf8" },
    );
    assert.equal(viewed.status, 0);
    const fields = JSON.parse(viewed.stdout);
    assert.equal(fields.headRefName, branchName);
    assert.equal(fields.baseRefName, "main");

    const values = { PR: "17", headRefName: fields.headRefName, baseRefName: fields.baseRefName };
    for (const script of historyCleanupScripts(skill)) {
      spawnSync("bash", ["--noprofile", "--norc", "-c", fillSkillTemplate(script, values)], {
        cwd: repo,
        env,
        encoding: "utf8",
        timeout: 15000,
      });
    }
    return existsSync(canary);
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

function git(cwd, ...args) {
  return execFileSync("git", args, { cwd, encoding: "utf8" });
}

const ghStub = `#!/usr/bin/env node
const { execFileSync } = require("node:child_process");
const name = process.env.PR_HEAD_NAME;
if (!name) process.exit(2);
execFileSync("git", ["show-ref", "--verify", "--quiet", "refs/heads/" + name], { stdio: "ignore" });
const body = {
  title: "Example",
  headRefName: name,
  baseRefName: "main",
  state: "OPEN",
  commits: [],
  number: 17,
  url: "https://example.invalid/pull/17",
};
const jqAt = process.argv.indexOf("--jq");
if (jqAt !== -1) {
  const expr = process.argv[jqAt + 1] || "";
  if (expr === ".headRefName") {
    process.stdout.write(name);
    process.exit(0);
  }
  if (expr === ".baseRefName") {
    process.stdout.write("main");
    process.exit(0);
  }
}
process.stdout.write(JSON.stringify(body));
`;
