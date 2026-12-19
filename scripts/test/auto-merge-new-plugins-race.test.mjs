import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import { createConnection } from "node:net";

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const workflowPath = join(repoRoot, ".github/workflows/auto-merge-new-plugins.yml");
const checkScriptPath = join(repoRoot, "scripts/check-new-plugin-pr.mjs");
const thisFile = fileURLToPath(import.meta.url);

const EXISTING = { name: "existing", source: "third_party/existing", description: "An existing plugin." };
const NEW = { name: "acme", source: "third_party/acme", description: "Work with Acme." };

// The mock GitHub applies a base-branch change when it processes a pull-request merge,
// after every earlier read has already returned. A second fetch of the pull request
// before that call still loses. Naming the branch on the merges API does not.
if (process.env.AUTO_MERGE_MOCK === "1") {
  await runMockGithub();
} else {
describe("auto-merge new plugins", { concurrency: 1 }, () => {
  test("a qualifying pull request that stays aimed at main is merged into main", async () => {
    const outcome = await runAutoMerge({ race: false });
    assert.equal(outcome.releaseMoved, false, outcome.transcript);
    assert.equal(outcome.releaseHasPlugin, false, outcome.transcript);
    assert.equal(outcome.unreleasedOnRelease, false, outcome.transcript);
    assert.equal(outcome.mainHasPlugin, true, outcome.transcript);
  });

  test("retargeting a qualifying pull request before the merge writes only to main", async () => {
    const outcome = await runAutoMerge({ race: true });
    assert.equal(outcome.releaseMoved, false, outcome.transcript);
    assert.equal(outcome.releaseHasPlugin, false, outcome.transcript);
    assert.equal(outcome.unreleasedOnRelease, false, outcome.transcript);
    assert.equal(outcome.mainHasPlugin, true, outcome.transcript);
  });
});
}

async function runAutoMerge({ race }) {
  ensureHosts();
  const fixture = createFixture();
  const workflow = parseYaml(readFileSync(workflowPath, "utf8"));
  const jobs = workflow.jobs ?? {};
  const jobEntries = Object.entries(jobs);
  assert.ok(jobEntries.length >= 1, "auto-merge workflow has no jobs");
  const [, job] = jobEntries[0];
  const contents = contentsPermission(workflow, job);
  const log = join(fixture.dir, "mock.log");
  const pidFile = join(fixture.dir, "mock.pid");
  writeFileSync(log, "");
  const server = spawn(
    "sudo",
    [
      "-n",
      "env",
      `PATH=${process.env.PATH}`,
      "AUTO_MERGE_MOCK=1",
      `BARE=${fixture.bare}`,
      `HEAD_SHA=${fixture.head}`,
      "PR_NUMBER=7",
      `RACE=${race ? "1" : "0"}`,
      `CONTENTS=${contents}`,
      `LOG=${log}`,
      `PIDFILE=${pidFile}`,
      "node",
      thisFile,
    ],
    { stdio: ["ignore", "pipe", "pipe"] },
  );
  let serverLog = "";
  server.stdout.on("data", (chunk) => {
    serverLog += chunk;
  });
  server.stderr.on("data", (chunk) => {
    serverLog += chunk;
  });
  try {
    await waitForPort(80, server);
    const transcript = runJob(job, fixture, workflow);
    const releaseAfter = git(fixture.bare, ["rev-parse", "refs/heads/release"]);
    return {
      releaseMoved: releaseAfter !== fixture.release,
      releaseHasPlugin: treeHas(fixture.bare, "refs/heads/release", "third_party/acme/mcp.json"),
      unreleasedOnRelease: isAncestor(fixture.bare, fixture.unreleased, "refs/heads/release"),
      mainHasPlugin: treeHas(fixture.bare, "refs/heads/main", "third_party/acme/mcp.json"),
      transcript: `${transcript}\n--- mock ---\n${readFileSync(log, "utf8")}${serverLog}`,
    };
  } finally {
    if (server.pid) spawnSync("sudo", ["-n", "kill", String(server.pid)], { stdio: "ignore" });
    try {
      const pid = readFileSync(pidFile, "utf8").trim();
      if (pid) spawnSync("sudo", ["-n", "kill", pid], { stdio: "ignore" });
    } catch {
      // The server may already have exited.
    }
    await new Promise((resolve) => server.once("exit", resolve));
    spawnSync("sudo", ["-n", "rm", "-rf", fixture.dir], { stdio: "ignore" });
  }
}

function runJob(job, fixture, workflow) {
  const steps = job.steps ?? [];
  const ctx = {
    github: {
      event_name: "pull_request_target",
      repository: "example/plugins",
      token: "ghs_placeholder",
      event: {
        action: "ready_for_review",
        pull_request: {
          number: 7,
          head: { sha: fixture.head },
          base: { ref: "main" },
        },
      },
    },
    inputs: { pr: "", merge: false },
    vars: { PLUGIN_REVIEW_BOT_LOGINS: "review-bot" },
    steps: {},
  };
  const jobIf = job.if === undefined ? true : truthy(evalExpr(String(job.if), ctx));
  assert.equal(jobIf, true, "auto-merge job did not run for ready_for_review");
  const runnerTemp = join(fixture.dir, "runner");
  mkdirSync(runnerTemp, { recursive: true });
  const summary = join(runnerTemp, "summary.txt");
  const workspace = join(fixture.dir, "workspace");
  mkdirSync(workspace, { recursive: true });
  let failed = false;
  const lines = [];
  for (const step of steps) {
    const expression = step.if === undefined ? null : String(step.if);
    const enabled = stepEnabled(expression, ctx, failed);
    lines.push(`step ${step.name ?? step.id ?? "?"} enabled=${enabled} failedSoFar=${failed}`);
    if (!enabled) continue;
    const outputFile = join(runnerTemp, `output-${lines.length}`);
    writeFileSync(outputFile, "");
    if (step.uses) {
      const result = runUses(step, workspace, fixture);
      lines.push(result);
      if (result.startsWith("fail")) failed = true;
      continue;
    }
    if (!step.run) continue;
    const env = stepEnv(workflow, job, step, ctx, {
      GITHUB_OUTPUT: outputFile,
      GITHUB_ENV: join(runnerTemp, "env"),
      GITHUB_STEP_SUMMARY: summary,
      RUNNER_TEMP: runnerTemp,
    });
    const script = join(runnerTemp, `step-${lines.length}.sh`);
    writeFileSync(script, String(step.run));
    const run = spawnSync("bash", ["-e", script], { cwd: workspace, env, encoding: "utf8" });
    lines.push(`exit ${run.status}\n${run.stdout ?? ""}${run.stderr ?? ""}`);
    if (run.status !== 0) failed = true;
    if (step.id) ctx.steps[step.id] = { outputs: parseOutput(outputFile) };
  }
  return lines.join("\n");
}

function stepEnabled(expression, ctx, failed) {
  if (expression === null) return !failed;
  const usesStatus = /\b(success|failure|always|cancelled)\s*\(/.test(expression);
  const value = evalExpr(expression, ctx);
  if (usesStatus) return truthy(value);
  return !failed && truthy(value);
}

function stepEnv(workflow, job, step, ctx, extra) {
  const env = { ...process.env, ...extra };
  delete env.GH_ENTERPRISE_TOKEN;
  delete env.GITHUB_ENTERPRISE_TOKEN;
  delete env.AUTO_MERGE_MOCK;
  for (const source of [workflow.env, job.env, step.env]) {
    if (!source) continue;
    for (const [key, value] of Object.entries(source)) env[key] = interpolate(String(value ?? ""), ctx);
  }
  env.GH_HOST = "github.localhost";
  env.GH_TOKEN = "ghs_placeholder";
  env.GITHUB_TOKEN = "ghs_placeholder";
  return env;
}

function runUses(step, workspace, fixture) {
  const action = String(step.uses);
  if (!action.startsWith("actions/checkout@")) return `fail unsupported action ${action}`;
  const ref = step.with?.ref ?? "main";
  for (const name of readdirSafe(workspace)) rmSync(join(workspace, name), { recursive: true, force: true });
  const clone = spawnSync(
    "git",
    ["clone", "--quiet", "--branch", String(ref), fixture.bare, workspace],
    { encoding: "utf8" },
  );
  if (clone.status !== 0) return `fail checkout ${clone.stderr}`;
  return `checkout ${ref}`;
}

function readdirSafe(dir) {
  return readdirSync(dir);
}

function createFixture() {
  const dir = mkdtempSync(join(tmpdir(), "auto-merge-race-"));
  const work = join(dir, "seed");
  mkdirSync(work);
  const gitOpts = ["-c", "user.email=test@example.com", "-c", "user.name=Test", "-c", "commit.gpgsign=false", "-c", "core.hooksPath=/dev/null"];
  const run = (args) => {
    const result = spawnSync("git", [...gitOpts, ...args], { cwd: work, encoding: "utf8" });
    if (result.status !== 0) throw new Error(`${args.join(" ")}\n${result.stderr}`);
    return result.stdout.trim();
  };
  run(["init", "-q", "-b", "main"]);
  write(work, ".cursor-plugin/marketplace.json", marketplace([EXISTING]));
  write(work, "README.md", readme([row("existing", EXISTING.description)]));
  write(work, "scripts/check-new-plugin-pr.mjs", readFileSync(checkScriptPath, "utf8"));
  addPlugin(work, "existing");
  run(["add", "-A"]);
  run(["commit", "-q", "-m", "base"]);
  run(["branch", "release"]);
  write(work, "UNRELEASED.txt", "not on release yet\n");
  run(["add", "-A"]);
  run(["commit", "-q", "-m", "unreleased"]);
  const unreleased = run(["rev-parse", "HEAD"]);
  run(["checkout", "-q", "-b", "pr"]);
  addPlugin(work, "acme");
  write(work, ".cursor-plugin/marketplace.json", marketplace([EXISTING, NEW]));
  write(work, "README.md", readme([row("existing", EXISTING.description), row("acme", NEW.description)]));
  run(["add", "-A"]);
  run(["commit", "-q", "-m", "add acme"]);
  const head = run(["rev-parse", "HEAD"]);
  const bare = join(dir, "origin.git");
  const cloned = spawnSync("git", ["clone", "--bare", "--quiet", work, bare], { encoding: "utf8" });
  if (cloned.status !== 0) throw new Error(cloned.stderr);
  const release = git(bare, ["rev-parse", "refs/heads/release"]);
  git(bare, ["update-ref", "refs/pull/7/head", head]);
  return { dir, bare, head, release, unreleased };
}

function contentsPermission(workflow, job) {
  const perms = job.permissions ?? workflow.permissions ?? {};
  if (typeof perms === "string") return perms;
  if (!perms || typeof perms !== "object") return "none";
  return perms.contents ?? "none";
}

function parseOutput(file) {
  const outputs = {};
  for (const line of readFileSync(file, "utf8").split("\n")) {
    const eq = line.indexOf("=");
    if (eq === -1) continue;
    outputs[line.slice(0, eq)] = line.slice(eq + 1);
  }
  return outputs;
}

function treeHas(repo, rev, path) {
  return spawnSync("git", ["-C", repo, "cat-file", "-e", `${rev}:${path}`]).status === 0;
}

function isAncestor(repo, ancestor, rev) {
  return spawnSync("git", ["-C", repo, "merge-base", "--is-ancestor", ancestor, rev]).status === 0;
}

function git(repo, args) {
  const result = spawnSync("git", ["-C", repo, ...args], { encoding: "utf8" });
  if (result.status !== 0) throw new Error(`${args.join(" ")}\n${result.stderr}`);
  return result.stdout.trim();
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

function addPlugin(cwd, name) {
  write(cwd, `third_party/${name}/.cursor-plugin/plugin.json`, `${JSON.stringify({
    name,
    version: "1.0.0",
    description: "x",
    logo: "assets/logo.png",
    mcpServers: "./mcp.json",
  }, null, 2)}\n`);
  write(cwd, `third_party/${name}/mcp.json`, `${JSON.stringify({
    mcpServers: { [name]: { type: "http", url: `https://mcp.${name}.example/mcp` } },
  }, null, 2)}\n`);
  write(cwd, `third_party/${name}/README.md`, `# ${name}\n`);
  write(cwd, `third_party/${name}/CHANGELOG.md`, "# Changelog\n");
  write(cwd, `third_party/${name}/LICENSE`, "MIT\n");
  write(cwd, `third_party/${name}/assets/logo.png`, "png\n");
}

function write(cwd, path, contents) {
  const full = join(cwd, path);
  mkdirSync(dirname(full), { recursive: true });
  writeFileSync(full, contents);
}

function ensureHosts() {
  const hosts = readFileSync("/etc/hosts", "utf8");
  if (hosts.includes("api.github.localhost")) return;
  const result = spawnSync("sudo", ["-n", "tee", "-a", "/etc/hosts"], {
    input: "127.0.0.1 api.github.localhost\n",
    encoding: "utf8",
  });
  if (result.status !== 0) throw new Error(result.stderr);
}

function waitForPort(port, child) {
  return new Promise((resolve, reject) => {
    const started = Date.now();
    const tick = () => {
      if (child.exitCode !== null) {
        reject(new Error(`mock GitHub exited ${child.exitCode}`));
        return;
      }
      const socket = createConnection({ host: "127.0.0.1", port }, () => {
        socket.end();
        resolve();
      });
      socket.on("error", () => {
        if (Date.now() - started > 5000) reject(new Error("mock GitHub did not listen"));
        else setTimeout(tick, 50);
      });
    };
    tick();
  });
}

function interpolate(value, ctx) {
  return value.replace(/\$\{\{\s*([\s\S]*?)\s*\}\}/g, (_match, expression) => {
    const result = evalExpr(expression, ctx);
    if (result === null || result === undefined) return "";
    return String(result);
  });
}

function truthy(value) {
  return value !== null && value !== false && value !== 0 && value !== "" && !Object.is(value, -0);
}

function evalExpr(expression, ctx) {
  exprContext = ctx;
  const parser = new ExprParser(expression);
  const value = parser.parseOr();
  parser.skip();
  if (!parser.done()) throw new Error(`unused expression tail: ${expression.slice(parser.index)}`);
  return value;
}

class ExprParser {
  constructor(text) {
    this.text = text;
    this.index = 0;
  }

  done() {
    return this.index >= this.text.length;
  }

  skip() {
    while (this.index < this.text.length && /\s/.test(this.text[this.index])) this.index += 1;
  }

  parseOr() {
    let value = this.parseAnd();
    for (;;) {
      this.skip();
      if (!this.eat("||")) return value;
      const right = this.parseAnd();
      value = truthy(value) ? value : right;
    }
  }

  parseAnd() {
    let value = this.parseEquality();
    for (;;) {
      this.skip();
      if (!this.eat("&&")) return value;
      const right = this.parseEquality();
      value = truthy(value) ? right : value;
    }
  }

  parseEquality() {
    let value = this.parseUnary();
    for (;;) {
      this.skip();
      const op = this.eat("==") ? "==" : this.eat("!=") ? "!=" : "";
      if (!op) return value;
      const right = this.parseUnary();
      const same = looseEqual(value, right);
      value = op === "==" ? same : !same;
    }
  }

  parseUnary() {
    this.skip();
    if (this.eat("!")) return !truthy(this.parseUnary());
    return this.parsePrimary();
  }

  parsePrimary() {
    this.skip();
    if (this.eat("(")) {
      const value = this.parseOr();
      this.skip();
      if (!this.eat(")")) throw new Error("missing )");
      return value;
    }
    if (this.peek("'")) return this.parseString();
    if (/[0-9-]/.test(this.peekChar())) return this.parseNumber();
    if (/[A-Za-z_]/.test(this.peekChar())) return this.parsePath();
    throw new Error(`bad expression at ${this.text.slice(this.index, this.index + 20)}`);
  }

  parsePath() {
    const parts = [this.parseIdent()];
    while (this.peek(".")) {
      this.index += 1;
      parts.push(this.parseIdent());
    }
    if (this.peek("(")) {
      const name = parts[parts.length - 1];
      this.index += 1;
      this.skip();
      if (!this.eat(")")) throw new Error("status functions take no arguments");
      return statusCall(name);
    }
    return lookup(parts);
  }

  parseIdent() {
    const start = this.index;
    while (this.index < this.text.length && /[A-Za-z0-9_]/.test(this.text[this.index])) this.index += 1;
    return this.text.slice(start, this.index);
  }

  parseString() {
    this.index += 1;
    let value = "";
    while (this.index < this.text.length) {
      const char = this.text[this.index];
      this.index += 1;
      if (char === "'") {
        if (this.peek("'")) {
          value += "'";
          this.index += 1;
          continue;
        }
        return value;
      }
      value += char;
    }
    throw new Error("unterminated string");
  }

  parseNumber() {
    const start = this.index;
    if (this.peek("-")) this.index += 1;
    while (this.index < this.text.length && /[0-9]/.test(this.text[this.index])) this.index += 1;
    return Number(this.text.slice(start, this.index));
  }

  peek(text) {
    return this.text.startsWith(text, this.index);
  }

  peekChar() {
    return this.text[this.index] ?? "";
  }

  eat(text) {
    if (!this.peek(text)) return false;
    this.index += text.length;
    return true;
  }
}

function statusCall(name) {
  if (name === "success") return !exprFailed;
  if (name === "failure") return exprFailed;
  if (name === "always") return true;
  if (name === "cancelled") return false;
  throw new Error(`unknown function ${name}`);
}

let exprFailed = false;

function lookup(parts) {
  if (parts[0] === "true" && parts.length === 1) return true;
  if (parts[0] === "false" && parts.length === 1) return false;
  if (parts[0] === "null" && parts.length === 1) return null;
  let cur = exprContext;
  for (const part of parts) {
    if (cur === null || cur === undefined || typeof cur !== "object" || !(part in cur)) return null;
    cur = cur[part];
  }
  return cur;
}

let exprContext = {};

function looseEqual(left, right) {
  if (typeof left === "string" && typeof right === "string") return left.toLowerCase() === right.toLowerCase();
  if (typeof left === typeof right) return left === right;
  const ln = coerceNumber(left);
  const rn = coerceNumber(right);
  if (Number.isNaN(ln) || Number.isNaN(rn)) return false;
  return ln === rn;
}

function coerceNumber(value) {
  if (value === null) return 0;
  if (value === true) return 1;
  if (value === false) return 0;
  if (typeof value === "number") return value;
  if (typeof value === "string") {
    if (value === "") return 0;
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : Number.NaN;
  }
  return Number.NaN;
}

async function runMockGithub() {
  const { createServer } = await import("node:http");
  const { mkdtempSync: makeTemp } = await import("node:fs");
  const bare = process.env.BARE;
  const head = process.env.HEAD_SHA;
  const prNumber = process.env.PR_NUMBER;
  const race = process.env.RACE === "1";
  const contents = process.env.CONTENTS;
  const logPath = process.env.LOG;
  writeFileSync(process.env.PIDFILE, `${process.pid}\n`);
  const state = { base: "main", sha: head, merged: false };
  const log = (line) => writeFileSync(logPath, `${line}\n`, { flag: "a" });

  function gitBare(args) {
    const result = spawnSync("git", ["-C", bare, "-c", `safe.directory=${bare}`, ...args], { encoding: "utf8" });
    return result;
  }

  function mergeInto(base, commit, message) {
    const tip = gitBare(["rev-parse", `refs/heads/${base}`]);
    if (tip.status !== 0) return { status: 404, body: { message: "Not Found" } };
    const ancestor = gitBare(["merge-base", "--is-ancestor", commit, tip.stdout.trim()]);
    if (ancestor.status === 0) return { status: 204, body: null };
    const wt = makeTemp(join(tmpdir(), "merge-"));
    const added = gitBare(["worktree", "add", "--detach", wt, tip.stdout.trim()]);
    if (added.status !== 0) return { status: 409, body: { message: added.stderr } };
    const merged = spawnSync(
      "git",
      ["-C", wt, "-c", "user.email=test@example.com", "-c", "user.name=Test", "merge", "--no-ff", "--no-edit", "-m", message, commit],
      { encoding: "utf8" },
    );
    if (merged.status !== 0) {
      gitBare(["worktree", "remove", "--force", wt]);
      return { status: 409, body: { message: "Merge conflict" } };
    }
    const newSha = spawnSync("git", ["-C", wt, "rev-parse", "HEAD"], { encoding: "utf8" }).stdout.trim();
    const updated = gitBare(["update-ref", `refs/heads/${base}`, newSha]);
    gitBare(["worktree", "remove", "--force", wt]);
    if (updated.status !== 0) return { status: 409, body: { message: updated.stderr } };
    return { status: 201, body: { sha: newSha } };
  }

  const server = createServer((req, res) => {
    const chunks = [];
    req.on("data", (chunk) => chunks.push(chunk));
    req.on("end", () => {
      const url = new URL(req.url, "http://api.github.localhost");
      const path = url.pathname;
      let body = {};
      const raw = Buffer.concat(chunks).toString("utf8");
      if (raw) {
        try {
          body = JSON.parse(raw);
        } catch {
          body = {};
        }
      }
      log(`${req.method} ${path} ${raw}`);
      const send = (status, payload) => {
        if (status === 204) {
          res.writeHead(204);
          res.end();
          return;
        }
        const encoded = JSON.stringify(payload ?? {});
        res.writeHead(status, { "content-type": "application/json" });
        res.end(encoded);
      };
      const allowed = contents === "write" || contents === "write-all";
      const pullPath = `/repos/example/plugins/pulls/${prNumber}`;
      if (req.method === "GET" && path === pullPath) {
        send(200, {
          number: Number(prNumber),
          state: "open",
          draft: false,
          base: { ref: state.base },
          head: { sha: state.sha },
        });
        return;
      }
      if (req.method === "GET" && path === "/repos/example/plugins/actions/workflows/validate-plugins.yml/runs") {
        send(200, { workflow_runs: [{ status: "completed", conclusion: "success" }] });
        return;
      }
      if (req.method === "GET" && path === `/repos/example/plugins/commits/${head}/statuses`) {
        send(200, [{ context: "plugin-review/tests", state: "success", creator: { login: "review-bot" } }]);
        return;
      }
      if (req.method === "PUT" && path === `${pullPath}/merge`) {
        if (!allowed) {
          send(403, { message: "Resource not accessible by integration" });
          return;
        }
        // The pull-request merge route has no base field. A base change that lands
        // after the workflow's last read and before this write selects the branch.
        if (race) state.base = "release";
        if (body.sha && body.sha !== state.sha) {
          send(409, { message: "Head branch was modified. Review and try the merge again." });
          return;
        }
        const result = mergeInto(state.base, state.sha, `Merge pull request #${prNumber}`);
        if (result.status === 409) {
          send(405, { message: "Pull Request is not mergeable" });
          return;
        }
        if (result.status === 204) {
          send(204);
          return;
        }
        send(200, { sha: result.body.sha, merged: true, message: "Pull Request successfully merged" });
        return;
      }
      if (req.method === "POST" && path === "/repos/example/plugins/merges") {
        if (!allowed) {
          send(403, { message: "Resource not accessible by integration" });
          return;
        }
        if (!body.base || !body.head) {
          send(422, { message: "Validation Failed" });
          return;
        }
        const result = mergeInto(String(body.base), String(body.head), body.commit_message || "Merge");
        if (result.status === 204) {
          send(204);
          return;
        }
        if (result.status !== 201) {
          send(result.status, result.body);
          return;
        }
        send(201, { sha: result.body.sha });
        return;
      }
      send(404, { message: "Not Found", path });
    });
  });
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(80, "127.0.0.1", resolve);
  });
  await new Promise((resolve) => {
    process.on("SIGTERM", () => {
      server.close(() => resolve());
    });
  });
}

function parseYaml(text) {
  const lines = text.replace(/\r\n/g, "\n").split("\n");
  let index = 0;
  let spins = 0;

  function nextContent() {
    spins += 1;
    if (spins > lines.length * 30) throw new Error(`yaml parser stuck near line ${index + 1}: ${lines[index] ?? "<eof>"}`);
    while (index < lines.length) {
      const line = lines[index];
      if (line.trim() === "" || /^\s*#/.test(line)) {
        index += 1;
        continue;
      }
      return line;
    }
    return null;
  }

  function indentOf(line) {
    return line.match(/^ */)?.[0].length ?? 0;
  }

  function parseBlock(minIndent) {
    const line = nextContent();
    if (line === null || indentOf(line) < minIndent) return null;
    if (line.trimStart().startsWith("- ") && indentOf(line) >= minIndent) return parseSequence(indentOf(line));
    return parseMap(indentOf(line));
  }

  function parseSequence(seqIndent) {
    const items = [];
    while (index < lines.length) {
      const line = nextContent();
      if (line === null) break;
      const indent = indentOf(line);
      if (indent < seqIndent) break;
      if (indent !== seqIndent || !line.trimStart().startsWith("- ")) break;
      const rest = line.trim().slice(1).trim();
      index += 1;
      if (rest === "") {
        items.push(parseBlock(seqIndent + 1));
      } else if (/^(?:\|[+-]?|>[+-]?)$/.test(rest)) {
        items.push(parseBlockScalar(rest, seqIndent));
      } else if (rest.endsWith(":") && !rest.startsWith("'") && !rest.startsWith('"')) {
        const key = unquote(rest.slice(0, -1).trim());
        const nested = {};
        const valueLine = lines[index - 1];
        const child = parseMapValue("", indentOf(valueLine) + rest.indexOf(rest.trim()) );
        // The key and the nested map share this sequence item.
        const more = parseMap(seqIndent + 2, nested);
        nested[key] = child;
        Object.assign(nested, more ?? {});
        items.push(nested);
      } else if (rest.includes(":") && !rest.startsWith("'") && !rest.startsWith('"') && !rest.startsWith("{") && !rest.startsWith("[")) {
        index -= 1;
        lines[index] = `${" ".repeat(seqIndent + 2)}${rest}`;
        items.push(parseMap(seqIndent + 2));
      } else {
        items.push(parseScalar(rest));
      }
    }
    return items;
  }

  function parseMap(mapIndent, into = null) {
    const map = into ?? {};
    while (index < lines.length) {
      const line = nextContent();
      if (line === null) break;
      const indent = indentOf(line);
      if (indent < mapIndent) break;
      if (indent !== mapIndent) break;
      if (line.trimStart().startsWith("- ")) break;
      const trimmed = line.trim();
      const colon = keyColon(trimmed);
      if (colon === -1) break;
      const key = unquote(trimmed.slice(0, colon).trim());
      const rest = trimmed.slice(colon + 1).trim();
      index += 1;
      map[key] = parseMapValue(rest, indent);
    }
    return map;
  }

  function parseMapValue(rest, keyIndent) {
    if (rest === "") {
      const line = nextContent();
      if (line === null || indentOf(line) <= keyIndent) return null;
      return parseBlock(keyIndent + 1);
    }
    if (/^(?:\|[+-]?|>[+-]?)$/.test(rest)) return parseBlockScalar(rest, keyIndent);
    if (rest.startsWith("{") || rest.startsWith("[")) return parseFlow(rest, 0).value;
    return parseScalar(rest);
  }

  function parseBlockScalar(marker, parentIndent) {
    const fold = marker.startsWith(">");
    const strip = marker.endsWith("-");
    const linesOut = [];
    let blockIndent = null;
    while (index < lines.length) {
      const line = lines[index];
      if (line.trim() === "") {
        linesOut.push("");
        index += 1;
        continue;
      }
      const indent = indentOf(line);
      if (blockIndent === null) blockIndent = indent;
      if (indent < blockIndent) break;
      linesOut.push(line.slice(blockIndent));
      index += 1;
    }
    while (linesOut.length > 0 && linesOut[linesOut.length - 1] === "") linesOut.pop();
    if (!fold) return `${linesOut.join("\n")}${strip ? "" : "\n"}`;
    let folded = "";
    for (let i = 0; i < linesOut.length; i += 1) {
      const line = linesOut[i];
      if (line === "") {
        folded = folded.replace(/ $/, "");
        folded += "\n";
        continue;
      }
      if (folded.endsWith("\n") || folded === "") folded += line;
      else folded += ` ${line}`;
    }
    if (strip) return folded.replace(/\n$/, "");
    return folded.endsWith("\n") ? folded : `${folded}\n`;
  }

  function parseScalar(text) {
    if (text === "true") return true;
    if (text === "false") return false;
    if (text === "null" || text === "~") return null;
    if (/^-?\d+$/.test(text)) return Number(text);
    if ((text.startsWith("'") && text.endsWith("'")) || (text.startsWith('"') && text.endsWith('"'))) return unquote(text);
    return text;
  }

  function unquote(text) {
    if (text.startsWith("'") && text.endsWith("'")) return text.slice(1, -1).replace(/''/g, "'");
    if (text.startsWith('"') && text.endsWith('"')) return text.slice(1, -1);
    return text;
  }

  function keyColon(text) {
    let quote = "";
    for (let i = 0; i < text.length; i += 1) {
      const char = text[i];
      if (quote) {
        if (char === quote) quote = "";
        continue;
      }
      if (char === "'" || char === '"') {
        quote = char;
        continue;
      }
      if (char === ":" && (i === text.length - 1 || text[i + 1] === " " || text[i + 1] === "#")) return i;
    }
    return text.endsWith(":") ? text.length - 1 : -1;
  }

  function parseFlow(text, start) {
    const open = text[start];
    const close = open === "{" ? "}" : "]";
    const out = open === "{" ? {} : [];
    let i = start + 1;
    const skip = () => {
      while (i < text.length && /[\s,]/.test(text[i])) i += 1;
    };
    skip();
    while (i < text.length && text[i] !== close) {
      if (open === "{") {
        const keyStart = i;
        while (i < text.length && text[i] !== ":") i += 1;
        const key = unquote(text.slice(keyStart, i).trim());
        i += 1;
        skip();
        const value = readFlowValue();
        out[key] = value;
      } else {
        out.push(readFlowValue());
      }
      skip();
    }
    return { value: out, end: i + 1 };

    function readFlowValue() {
      if (text[i] === "{" || text[i] === "[") {
        const nested = parseFlow(text, i);
        i = nested.end;
        return nested.value;
      }
      if (text[i] === "'" || text[i] === '"') {
        const quote = text[i];
        i += 1;
        let value = "";
        while (i < text.length && text[i] !== quote) {
          value += text[i];
          i += 1;
        }
        i += 1;
        return value;
      }
      const valueStart = i;
      while (i < text.length && text[i] !== "," && text[i] !== close) i += 1;
      return parseScalar(text.slice(valueStart, i).trim());
    }
  }

  const value = parseBlock(0);
  return value ?? {};
}
