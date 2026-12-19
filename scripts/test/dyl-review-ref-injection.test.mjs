import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

const repoRoot = join(import.meta.dirname, "../..");

// Pull-request numbers are chosen by the forge. Branch and other ref names are not.
const PR_ID_PLACEHOLDERS = new Set([
  "n",
  "pr",
  "num",
  "number",
  "id",
  "prnum",
  "prnumber",
  "pull",
  "pullnumber",
  "pullrequest",
]);

function isPrIdPlaceholder(name) {
  return PR_ID_PLACEHOLDERS.has(name.toLowerCase().replace(/[^a-z0-9]/g, ""));
}

function refPlaceholders(command) {
  return [...command.matchAll(/<([^>\n]+)>/g)]
    .map((match) => match[1])
    .filter((name) => !isPrIdPlaceholder(name));
}

function isShellCommand(text) {
  return /(?:^|[\n;&|])\s*git\b/.test(text)
    || /(?:^|[\n;&|])\s*(?:gh|origin)\s+pr\b/.test(text)
    || /\bgit\s+(?:fetch|worktree|diff|checkout|switch|branch)\b/.test(text)
    || /\b(?:gh|origin)\s+pr\s+\S+/.test(text)
    || /\b[A-Za-z_][A-Za-z0-9_]*=\s*<[^>\n]+>/.test(text);
}

function fill(command, ref, pr) {
  return command.replace(/<([^>\n]+)>/g, (_match, name) => (isPrIdPlaceholder(name) ? pr : ref));
}

// Shell snippets the skill tells the agent to run with a ref-name placeholder.
// Inline code, fenced blocks, and the same commands written without backticks.
function checkoutCommands(markdown) {
  const found = new Set();
  const consider = (text) => {
    const command = text.trim();
    if (!command || !isShellCommand(command) || refPlaceholders(command).length === 0) return;
    found.add(command);
  };

  const fence = /```[^\n]*\n([\s\S]*?)```/g;
  for (const match of markdown.matchAll(fence)) consider(match[1]);
  const body = markdown.replace(/```[\s\S]*?```/g, "");
  for (const match of body.matchAll(/`([^`]+)`/g)) consider(match[1]);
  const bare = /\b(?:git(?:\s+-C\s+\S+)?\s+(?:fetch|worktree|diff|checkout|switch|branch)|gh\s+pr\s+\S+|origin\s+pr\s+\S+)\b[^`\n]*/g;
  for (const match of body.matchAll(bare)) consider(match[0]);
  return [...found];
}

function publishedReviewSkill() {
  const marketplace = JSON.parse(readFile(join(repoRoot, ".cursor-plugin/marketplace.json")));
  const entry = marketplace.plugins.find((plugin) => plugin.name === "dyl-stack");
  assert.ok(entry, "marketplace publishes dyl-stack");
  const pluginDir = join(repoRoot, entry.source);
  const manifest = JSON.parse(readFile(join(pluginDir, ".cursor-plugin/plugin.json")));
  assert.equal(manifest.name, "dyl-stack");
  const skills = String(manifest.skills).replace(/^\.\//, "");
  return readFile(join(pluginDir, skills, "dyl-review/SKILL.md"));
}

function readFile(path) {
  return readFileSync(path, "utf8");
}

function isolatedEnv(home) {
  return {
    PATH: "/usr/bin:/bin",
    HOME: home,
    TMPDIR: home,
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_TERMINAL_PROMPT: "0",
    GIT_ASKPASS: "/bin/false",
    SSH_AUTH_SOCK: "",
    LANG: "C",
  };
}

function git(repo, env, args) {
  return execFileSync("git", args, { cwd: repo, env, encoding: "utf8" });
}

function runBash(repo, env, script) {
  try {
    execFileSync("bash", ["--noprofile", "--norc", "-c", script], {
      cwd: repo,
      env,
      timeout: 8000,
      stdio: "pipe",
    });
  } catch (error) {
    if (error && (error.killed || error.code === "ETIMEDOUT")) throw error;
  }
}

function commandSubstitutionRef(canary) {
  return `poc$(touch\${IFS}${canary})`;
}

function quoteBreakoutRef(canary) {
  return `poc'$(touch\${IFS}${canary})'`;
}

test("dyl-review checkout commands do not execute a branch name", () => {
  const skill = publishedReviewSkill();
  const commands = checkoutCommands(skill);
  const root = mkdtempSync(join(tmpdir(), "dylrev"));
  const home = join(root, "home");
  const repo = join(root, "repo");
  const env = isolatedEnv(home);
  const pr = "424242";
  const worktree = `/tmp/dyl-review-${pr}`;
  const payloads = [
    { kind: "command-substitution", refOf: commandSubstitutionRef },
    { kind: "single-quote-breakout", refOf: quoteBreakoutRef },
  ];

  try {
    mkdirSync(home, { recursive: true });
    mkdirSync(repo, { recursive: true });
    git(repo, env, ["init", "-q", "-b", "main"]);
    git(repo, env, ["config", "user.email", "test@example.com"]);
    git(repo, env, ["config", "user.name", "Test"]);
    writeFileSync(join(repo, "f"), "a\n");
    git(repo, env, ["add", "f"]);
    git(repo, env, ["commit", "-q", "-m", "init"]);

    for (const payload of payloads) {
      const canary = join(root, `canary-${payload.kind}`);
      const ref = payload.refOf(canary);
      // The name has to be a real branch. git itself must not run it; argv does not invoke a shell.
      git(repo, env, ["check-ref-format", "--branch", ref]);
      rmSync(canary, { force: true });
      git(repo, env, ["branch", ref]);
      assert.equal(existsSync(canary), false, `${payload.kind} ran while creating the branch through git argv`);

      for (const command of commands) {
        rmSync(canary, { force: true });
        runBash(repo, env, fill(command, ref, pr));
        assert.equal(
          existsSync(canary),
          false,
          `${payload.kind} ran from the dyl-review checkout command: ${command}`,
        );
      }
    }
  } finally {
    rmSync(worktree, { recursive: true, force: true });
    rmSync(root, { recursive: true, force: true });
  }
});
