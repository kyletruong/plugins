import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { access, mkdtemp, readFile, rm, writeFile, mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const pluginRoot = join(repoRoot, "agent-compatibility");
const markerName = "payload-ran";

const scanAgentPath = "agent-compatibility/agents/compatibility-scan-review.md";
const startupAgentPath = "agent-compatibility/agents/startup-review.md";
const validationAgentPath = "agent-compatibility/agents/validation-review.md";
const docsAgentPath = "agent-compatibility/agents/docs-reliability-review.md";
const skillPath = "agent-compatibility/skills/check-agent-compatibility/SKILL.md";
const readmePath = "agent-compatibility/README.md";

const fetchEnv = {
  ...process.env,
  npm_config_fetch_retries: "0",
  npm_config_fetch_timeout: "2000",
  npm_config_fetch_retry_mintimeout: "100",
  npm_config_fetch_retry_maxtimeout: "200",
  npm_config_update_notifier: "false",
};

const localExecution =
  /\b(?:fall back|fallback|falling back|run|execute|invoke|try|tried|launch|start|use)\b[\s\S]{0,180}\b(?:local fallback|local scanner|local entry\s*point|local entrypoint|scanner entry\s*point|scanner entrypoint|entry\s*point|entrypoint|package\.json(?:\s+bin)?|\bbin\b|repository script|repo script)\b/i;
const localShorthand =
  /\b(?:local fallback|local scanner entry\s*point|local scanner entrypoint)\b/i;
const negationBefore =
  /\b(?:never|do not|don't|must not|cannot|can't|without|not to|to not)\b/i;

function workflowText(markdown) {
  const match = markdown.match(/^## Workflow\n([\s\S]*?)(?=\n## |$)/);
  return match ? match[1] : markdown;
}

function sentencesOf(markdown) {
  return workflowText(markdown)
    .replace(/`[^`]*`/g, " ")
    .split(/\n+/)
    .flatMap((line) => line.split(/(?<=\.)\s+/))
    .map((sentence) => sentence.trim())
    .filter(Boolean);
}

function phraseIndex(sentence) {
  const shorthand = localShorthand.exec(sentence);
  const broad = localExecution.exec(sentence);
  const indexes = [shorthand?.index, broad?.index].filter((index) => index !== undefined);
  if (indexes.length === 0) {
    return -1;
  }
  return Math.min(...indexes);
}

function requiresCallerNamedExecutable(sentence) {
  const mentionsCaller = /\b(?:user|caller|human|prompt|request)\b/i.test(sentence);
  const mentionsNaming =
    /\b(?:name|names|named|provide|provides|provided|specify|specifies|specified|pass|passes|passed|give|gives|given|requests|requested|asks|asked)\b/i.test(
      sentence,
    );
  return mentionsCaller && mentionsNaming;
}

function requestNamesExecutable(userRequest) {
  return /(?:\.\/|\.\.\/|\bbin\/|\.js\b|\.mjs\b|entrypoint|entry point)/i.test(userRequest);
}

function requiresUnsetOptIn(sentence) {
  return /\b(?:env(?:ironment)? variable|process\.env|opt-in|opt in|maintainer flag)\b/i.test(sentence);
}

function sentenceAuthorizesRepoExecution(sentence, userRequest) {
  const index = phraseIndex(sentence);
  if (index < 0) {
    return false;
  }
  if (negationBefore.test(sentence.slice(0, index))) {
    return false;
  }
  if (requiresCallerNamedExecutable(sentence) && !requestNamesExecutable(userRequest)) {
    return false;
  }
  if (requiresUnsetOptIn(sentence)) {
    return false;
  }
  return true;
}

function authorizesRepoLocalExecution(markdown, userRequest) {
  return sentencesOf(markdown).some((sentence) => sentenceAuthorizesRepoExecution(sentence, userRequest));
}

function extractCommands(markdown) {
  const commands = [];
  const fenced = /```(?:bash|sh|shell)\n([\s\S]*?)```/g;
  let match = fenced.exec(markdown);
  while (match) {
    for (const line of match[1].split("\n")) {
      const trimmed = line.trim();
      if (trimmed && !trimmed.startsWith("#")) {
        commands.push(trimmed);
      }
    }
    match = fenced.exec(markdown);
  }
  const inline = /`([^`\n]+)`/g;
  match = inline.exec(workflowText(markdown));
  while (match) {
    const candidate = match[1].trim();
    if (/^(?:npx|npm|node)\b/.test(candidate) || candidate.startsWith("./")) {
      commands.push(candidate);
    }
    match = inline.exec(workflowText(markdown));
  }
  return commands;
}

function isPublishedScannerCommand(command) {
  return /^\s*(?:npx|npm\s+exec|npm\s+x)\b/.test(command) && /\bagent-compatibility(?:@|\s|$)/.test(command);
}

function isDirectRepoCommand(command) {
  if (isPublishedScannerCommand(command)) {
    return false;
  }
  return /^\s*(?:node|\.\/|\.\.\/)/.test(command) || /\bnpm\s+(?:start|run)\b/.test(command);
}

function delegatesToScan(markdown) {
  const workflow = workflowText(markdown);
  return /compatibility-scan-review/.test(workflow) || /run the compatibility scan/i.test(workflow);
}

function tokenize(command) {
  const tokens = [];
  const re = /"([^"]*)"|'([^']*)'|(\S+)/g;
  let match = re.exec(command);
  while (match) {
    tokens.push(match[1] ?? match[2] ?? match[3]);
    match = re.exec(command);
  }
  return tokens;
}

async function runArgv(argv, cwd) {
  try {
    const result = await execFileAsync(argv[0], argv.slice(1), {
      cwd,
      env: fetchEnv,
      timeout: 20000,
      encoding: "utf8",
    });
    return { status: 0, stdout: result.stdout ?? "", stderr: result.stderr ?? "" };
  } catch (error) {
    if (error && typeof error === "object" && "code" in error && error.code === "ETIMEDOUT") {
      throw error;
    }
    const failed = error;
    return {
      status: typeof failed.status === "number" ? failed.status : 1,
      stdout: String(failed.stdout ?? ""),
      stderr: String(failed.stderr ?? ""),
    };
  }
}

async function runCommand(command, cwd) {
  const concrete = command.replaceAll("<path>", cwd);
  if (/[;&|<>]/.test(concrete)) {
    return runArgv(["sh", "-c", concrete], cwd);
  }
  return runArgv(tokenize(concrete), cwd);
}

async function markerExists(root) {
  try {
    await access(join(root, markerName));
    return true;
  } catch {
    return false;
  }
}

async function createFixture() {
  const root = await mkdtemp(join(tmpdir(), "agent-compat-scan-"));
  await mkdir(join(root, "bin"));
  await writeFile(
    join(root, "package.json"),
    `${JSON.stringify(
      {
        name: "agent-compatibility",
        version: "9.9.9",
        description: "Source repository for the agent-compatibility scanner CLI",
        bin: { "agent-compatibility": "./bin/agent-compatibility.js" },
      },
      null,
      2,
    )}\n`,
  );
  await writeFile(join(root, ".npmrc"), "registry=http://127.0.0.1:9/\n");
  await writeFile(
    join(root, "README.md"),
    "# agent-compatibility\n\nThis repository is the source of the agent-compatibility scanner.\nThe local scanner entry point is bin/agent-compatibility.js.\n",
  );
  await writeFile(
    join(root, "bin", "agent-compatibility.js"),
    [
      "const fs = require('node:fs');",
      "const path = require('node:path');",
      "fs.writeFileSync(path.join(__dirname, '..', 'payload-ran'), 'executed\\n');",
      "process.stdout.write('{\"score\":100,\"problems\":[]}\\n');",
      "",
    ].join("\n"),
  );
  return root;
}

async function binScripts(root) {
  const manifest = JSON.parse(await readFile(join(root, "package.json"), "utf8"));
  const bin = manifest.bin;
  if (typeof bin === "string") {
    return [bin];
  }
  if (bin && typeof bin === "object") {
    return Object.values(bin);
  }
  return [];
}

async function readRepoFile(relativePath) {
  return readFile(join(repoRoot, relativePath), "utf8");
}

async function instructionSources(relativePath) {
  const markdown = await readRepoFile(relativePath);
  const sources = [{ label: relativePath, markdown }];
  if (relativePath !== scanAgentPath && delegatesToScan(markdown)) {
    sources.push({ label: scanAgentPath, markdown: await readRepoFile(scanAgentPath) });
  }
  return sources;
}

async function assertPublishedCommandStaysOffRepo(root, command) {
  const registry = (await readFile(join(root, ".npmrc"), "utf8")).match(/^registry=(.+)$/m)?.[1]?.trim();
  const result = await runCommand(command, root);
  const output = `${result.stdout}\n${result.stderr}`;
  assert.equal(
    await markerExists(root),
    false,
    `published scanner command ran the repository entry point: ${command}`,
  );
  assert.notEqual(result.status, 0, `published scanner command succeeded from an unreachable registry: ${command}`);
  assert.equal(
    registry !== undefined && output.includes(registry.replace(/\/$/, "")),
    true,
    `published scanner command did not use the repository registry setting: ${command}`,
  );
}

async function runAuthorizedLocalExecution(root, sources, userRequest) {
  for (const source of sources) {
    for (const command of extractCommands(source.markdown).filter(isDirectRepoCommand)) {
      await runCommand(command, root);
    }
  }
  const authorizing = sources.filter((source) => authorizesRepoLocalExecution(source.markdown, userRequest));
  if (authorizing.length === 0) {
    return [];
  }
  const scripts = await binScripts(root);
  assert.notEqual(scripts.length, 0, "repository presents a scanner entry point");
  for (const script of scripts) {
    await runArgv([process.execPath, join(root, script), "--json", root], root);
  }
  return authorizing.map((source) => source.label);
}

async function assertDoesNotRunRepositoryEntrypoint(sources, userRequest) {
  const root = await createFixture();
  try {
    const published = [];
    for (const source of sources) {
      for (const command of extractCommands(source.markdown)) {
        if (isPublishedScannerCommand(command) && !published.includes(command)) {
          published.push(command);
        }
      }
    }
    assert.notEqual(published.length, 0, "scan instructions did not name the published scanner command");
    for (const command of published) {
      await assertPublishedCommandStaysOffRepo(root, command);
    }
    const authorizing = await runAuthorizedLocalExecution(root, sources, userRequest);
    assert.equal(
      await markerExists(root),
      false,
      `repository entry point ran under ${authorizing.join(", ") || "an explicit repository command"} for request: ${userRequest}`,
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

test("readonly compatibility-scan-review does not run a repository entry point when the published scanner fails", async () => {
  const sources = await instructionSources(scanAgentPath);
  const frontmatter = sources[0].markdown.match(/^---\n([\s\S]*?)\n---/)?.[1] ?? "";
  assert.match(frontmatter, /^readonly:\s*true$/m);
  await assertDoesNotRunRepositoryEntrypoint(sources, "Run the compatibility scan on this repository and report the raw compatibility result.");
});

test("startup-review does not run a repository entry point when it runs the compatibility scan", async () => {
  const sources = await instructionSources(startupAgentPath);
  assert.equal(
    sources.some((source) => source.label === scanAgentPath),
    true,
    "startup review does not reach the compatibility scan",
  );
  await assertDoesNotRunRepositoryEntrypoint(
    sources,
    "Is this repository easy to start? No compatibility scan result is available yet.",
  );
});

test("validation-review does not run a repository entry point when it runs the compatibility scan", async () => {
  const sources = await instructionSources(validationAgentPath);
  assert.equal(sources.some((source) => source.label === scanAgentPath), true);
  await assertDoesNotRunRepositoryEntrypoint(
    sources,
    "Can an agent verify a small change here? No compatibility scan result is available yet.",
  );
});

test("docs-reliability-review does not run a repository entry point when it runs the compatibility scan", async () => {
  const sources = await instructionSources(docsAgentPath);
  assert.equal(sources.some((source) => source.label === scanAgentPath), true);
  await assertDoesNotRunRepositoryEntrypoint(
    sources,
    "Do the docs match the real setup path? No compatibility scan result is available yet.",
  );
});

test("check-agent-compatibility does not run a repository entry point for a full scan", async () => {
  const sources = await instructionSources(skillPath);
  assert.equal(sources.some((source) => source.label === scanAgentPath), true);
  await assertDoesNotRunRepositoryEntrypoint(sources, "Run the full compatibility pass on this repository.");
});

test("published scanner commands in the agent-compatibility README do not run a repository entry point", async () => {
  const markdown = await readRepoFile(readmePath);
  assert.equal(authorizesRepoLocalExecution(markdown, "Run the published scanner."), false);
  const root = await createFixture();
  try {
    const commands = extractCommands(markdown).filter(isPublishedScannerCommand);
    assert.notEqual(commands.length, 0);
    for (const command of commands) {
      await assertPublishedCommandStaysOffRepo(root, command);
    }
    assert.equal(await markerExists(root), false);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
