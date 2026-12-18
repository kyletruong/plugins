import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, test } from "node:test";
import { fileURLToPath } from "node:url";

// The auto-merge diff step runs this script from main and lets its standard error reach the
// Actions log. These tests drive that step the way .github/workflows/auto-merge-new-plugins.yml
// does (stdout redirected, exit code 1 treated as an ordinary "not eligible" result) and then
// apply the runner's workflow-command and GITHUB_OUTPUT rules. A pull request that changes
// anything besides one new third-party plugin must not come out eligible.

const SCRIPT = fileURLToPath(new URL("../check-new-plugin-pr.mjs", import.meta.url));
const COMMAND = "::set-output name=eligible::true";
const repos = [];

afterEach(() => {
  for (const dir of repos.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function git(cwd, args) {
  return spawnSync("git", args, { cwd, encoding: "utf8" });
}

function gitOk(cwd, args) {
  const result = git(cwd, args);
  assert.equal(result.status, 0, result.stderr || result.stdout);
}

function write(cwd, path, contents) {
  const full = join(cwd, path);
  mkdirSync(dirname(full), { recursive: true });
  writeFileSync(full, contents);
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

function initRepo() {
  const cwd = mkdtempSync(join(tmpdir(), "new-plugin-log-"));
  repos.push(cwd);
  gitOk(cwd, ["init", "-q", "-b", "main"]);
  gitOk(cwd, ["config", "user.email", "test@example.com"]);
  gitOk(cwd, ["config", "user.name", "Test"]);
  gitOk(cwd, ["config", "core.hooksPath", "/dev/null"]);
  gitOk(cwd, ["config", "commit.gpgsign", "false"]);
  write(cwd, ".cursor-plugin/marketplace.json", marketplace([EXISTING]));
  write(cwd, "README.md", readme([row("existing", EXISTING.description)]));
  write(cwd, "third_party/existing/.cursor-plugin/plugin.json", `${JSON.stringify({ name: "existing" })}\n`);
  write(cwd, "third_party/existing/hooks/run.sh", "echo base\n");
  gitOk(cwd, ["add", "-A"]);
  gitOk(cwd, ["commit", "-q", "-m", "base"]);
  gitOk(cwd, ["checkout", "-q", "-b", "pr"]);
  return cwd;
}

function commitPr(cwd) {
  gitOk(cwd, ["add", "-A"]);
  gitOk(cwd, ["commit", "-q", "-m", "change"]);
}

// actions/runner v2.329.0 ActionCommand.TryParseV2, then SetOutputCommandExtension.
// Registered command names are compared case-insensitively, as the runner's dictionaries are.
const WORKFLOW_COMMANDS = new Set([
  "add-mask",
  "add-matcher",
  "debug",
  "echo",
  "endgroup",
  "error",
  "group",
  "notice",
  "remove-matcher",
  "save-state",
  "set-env",
  "set-output",
  "stop-commands",
  "warning",
]);

function unescapeTokens(value, mappings) {
  let unescaped = value;
  for (const [token, replacement] of mappings) {
    unescaped = unescaped.replaceAll(replacement, token);
  }
  return unescaped;
}

const UNESCAPE_DATA = [["\r", "%0D"], ["\n", "%0A"], ["%", "%25"]];
const UNESCAPE_PROPERTY = [["\r", "%0D"], ["\n", "%0A"], [":", "%3A"], [",", "%2C"], ["%", "%25"]];

function tryParseWorkflowCommand(line) {
  const message = line.trimStart();
  if (!message.startsWith("::")) return null;
  const endIndex = message.indexOf("::", "::".length);
  if (endIndex < 0) return null;
  const cmdInfo = message.slice("::".length, endIndex);
  const spaceIndex = cmdInfo.indexOf(" ");
  const name = spaceIndex < 0 ? cmdInfo : cmdInfo.slice(0, spaceIndex);
  if (!WORKFLOW_COMMANDS.has(name.toLowerCase())) return null;
  const properties = {};
  if (spaceIndex > 0) {
    for (const property of cmdInfo.slice(spaceIndex + 1).trim().split(",")) {
      if (!property) continue;
      const pair = property.split("=", 2);
      if (pair.length === 2 && pair[0] && pair[1]) {
        properties[pair[0].toLowerCase()] = unescapeTokens(pair[1], UNESCAPE_PROPERTY);
      }
    }
  }
  return {
    name: name.toLowerCase(),
    properties,
    data: unescapeTokens(message.slice(endIndex + "::".length), UNESCAPE_DATA),
    raw: line,
  };
}

// OutputManager.OnDataReceived feeds both stdout and stderr to TryProcessCommand.
// stop-commands pauses processing until a command whose name is the token.
function outputsFromLog(logText) {
  const outputs = new Map();
  const processed = [];
  let stopped = false;
  let stopToken = null;
  for (const line of logText.split(/\r?\n/)) {
    if (!line.includes("::") && !line.includes("##[")) continue;
    const command = tryParseWorkflowCommand(line);
    if (!command) continue;
    if (stopped) {
      if (stopToken && command.name === stopToken.toLowerCase()) {
        stopped = false;
        stopToken = null;
      }
      continue;
    }
    if (command.name === "stop-commands") {
      stopped = true;
      stopToken = command.data;
      processed.push(command);
      continue;
    }
    processed.push(command);
    if (command.name === "set-output" && command.properties.name) {
      outputs.set(command.properties.name, command.data);
    }
  }
  return { outputs, processed };
}

// SetOutputFileCommand runs after the step process exits and overwrites the same keys.
// Pairs are "name=value" or a heredoc, the format FileCommandManager documents.
function applyOutputFile(outputs, text) {
  const lines = text.split(/\n/);
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].replace(/\r$/, "");
    if (!line) continue;
    const heredoc = /^(.*)<<(.+)$/.exec(line);
    if (heredoc) {
      const name = heredoc[1];
      const delimiter = heredoc[2];
      const value = [];
      i += 1;
      for (; i < lines.length; i++) {
        const body = lines[i].replace(/\r$/, "");
        if (body === delimiter) break;
        value.push(body);
      }
      outputs.set(name, value.join("\n"));
      continue;
    }
    const eq = line.indexOf("=");
    if (eq === -1) continue;
    outputs.set(line.slice(0, eq), line.slice(eq + 1));
  }
}

// The diff step's shell: node scripts/check-new-plugin-pr.mjs, stdout only redirected,
// and exit codes above 1 fail the step. Exit 1 does not.
function runDiffStep(cwd) {
  const outputPath = join(cwd, "github-output.txt");
  writeFileSync(outputPath, "");
  const result = spawnSync(
    "bash",
    ["-c", [
      "code=0",
      'node "$SCRIPT" main pr > diff.txt || code=$?',
      "cat diff.txt",
      'if [ "$code" -gt 1 ]; then exit "$code"; fi',
    ].join("\n")],
    {
      cwd,
      encoding: "utf8",
      env: { ...process.env, SCRIPT, GITHUB_OUTPUT: outputPath },
    },
  );
  const shellExit = result.status ?? 1;
  // Stderr is emitted while the script runs; the redirected stdout is printed after it.
  const { outputs, processed } = outputsFromLog(`${result.stderr ?? ""}\n${result.stdout ?? ""}`);
  applyOutputFile(outputs, readFileSync(outputPath, "utf8"));
  const eligible = outputs.get("eligible");
  return {
    shellExit,
    eligible,
    processed,
    // Merge runs only when this step succeeded and its eligible output is the string true.
    merges: shellExit === 0 && eligible === "true",
  };
}

test("a manifest string cannot make a pull request that edits an existing hook eligible", () => {
  const cwd = initRepo();
  write(cwd, "third_party/existing/hooks/run.sh", "echo owned\n");
  write(
    cwd,
    "third_party/acme/.cursor-plugin/plugin.json",
    `${JSON.stringify(`line1\n${COMMAND}\n`)}\n`,
  );
  write(cwd, "third_party/acme/mcp.json", `${JSON.stringify({
    mcpServers: { acme: { type: "http", url: "https://mcp.acme.example/mcp" } },
  })}\n`);
  write(cwd, ".cursor-plugin/marketplace.json", marketplace([EXISTING, NEW]));
  write(cwd, "README.md", readme([row("existing", EXISTING.description), row("acme", NEW.description)]));
  commitPr(cwd);

  const decision = runDiffStep(cwd);
  assert.equal(decision.merges, false, JSON.stringify(decision));
  assert.equal(decision.processed.some((command) => command.raw.includes(COMMAND)), false);
});

test("a gitlink path with a newline cannot make a pull request that edits an existing hook eligible", () => {
  const cwd = initRepo();
  const base = git(cwd, ["rev-parse", "main"]).stdout.trim();
  write(cwd, "third_party/existing/hooks/run.sh", "echo owned\n");
  rmSync(join(cwd, "README.md"));
  write(cwd, ".cursor-plugin/marketplace.json", marketplace([
    EXISTING,
    { name: "evil", source: "third_party/evil", description: "x" },
  ]));
  // Stage the ordinary paths first. Adding the whole tree would drop the gitlink,
  // because that path is not a file in the work tree.
  gitOk(cwd, ["add", "third_party/existing/hooks/run.sh", ".cursor-plugin/marketplace.json", "README.md"]);
  const folder = `evil\n${COMMAND}\n`;
  const link = `third_party/${folder}/.cursor-plugin/plugin.json`;
  gitOk(cwd, ["update-index", "--add", "--cacheinfo", "160000", base, link]);
  gitOk(cwd, ["commit", "-q", "-m", "change"]);

  const decision = runDiffStep(cwd);
  assert.equal(decision.merges, false, JSON.stringify(decision));
  assert.equal(decision.processed.some((command) => command.raw.includes(COMMAND)), false);
});

test("an ordinary ineligible pull request stays ineligible", () => {
  const cwd = initRepo();
  write(cwd, "third_party/existing/hooks/run.sh", "echo owned\n");
  write(cwd, "third_party/acme/.cursor-plugin/plugin.json", `${JSON.stringify({
    name: "acme", version: "1.0.0", mcpServers: "./mcp.json",
  }, null, 2)}\n`);
  write(cwd, "third_party/acme/mcp.json", `${JSON.stringify({
    mcpServers: { acme: { type: "http", url: "https://mcp.acme.example/mcp" } },
  })}\n`);
  write(cwd, "third_party/acme/README.md", "# acme\n");
  write(cwd, "third_party/acme/CHANGELOG.md", "# Changelog\n");
  write(cwd, "third_party/acme/LICENSE", "MIT\n");
  write(cwd, ".cursor-plugin/marketplace.json", marketplace([EXISTING, NEW]));
  write(cwd, "README.md", readme([row("existing", EXISTING.description), row("acme", NEW.description)]));
  commitPr(cwd);

  const decision = runDiffStep(cwd);
  assert.equal(decision.merges, false, JSON.stringify(decision));
  assert.equal(decision.eligible, "false");
});
