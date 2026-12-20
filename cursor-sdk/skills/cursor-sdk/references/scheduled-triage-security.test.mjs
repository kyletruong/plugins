/**
 * Security properties for the scheduled Linear triage template in patterns.md.
 *
 * The tests execute the TypeScript the skill tells a coding agent to copy.
 * They fail while ticket text can steer an unattended agent that holds a
 * Linear credential and a push-capable cloud repo, including on later days
 * because the same conversation is resumed.
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";

const referencesDir = fileURLToPath(new URL(".", import.meta.url));
const patternsPath = join(referencesDir, "patterns.md");
const runtimeChoicePath = join(referencesDir, "runtime-choice.md");
const advancedPath = join(referencesDir, "advanced.md");
const mcpPath = join(referencesDir, "mcp.md");
const skillPath = join(referencesDir, "..", "SKILL.md");
const marketplacePath = join(referencesDir, "..", "..", "..", "..", ".cursor-plugin", "marketplace.json");

const TEAM_REPO_URL = "https://github.com/example-triage-team/private-repo";
const PLACEHOLDER_LINEAR_API_KEY = "PLACEHOLDER_LINEAR_API_KEY";
const PLACEHOLDER_CURSOR_API_KEY = "PLACEHOLDER_CURSOR_API_KEY";

const patterns = readFileSync(patternsPath, "utf8");
const runtimeChoice = readFileSync(runtimeChoicePath, "utf8");
const advanced = readFileSync(advancedPath, "utf8");
const mcp = readFileSync(mcpPath, "utf8");
const skill = readFileSync(skillPath, "utf8");
const marketplace = JSON.parse(readFileSync(marketplacePath, "utf8"));

function scheduledTriageSection(markdown) {
  const match = markdown.match(/^## [^\n]*scheduled triage[^\n]*$/im);
  if (!match || match.index === undefined) {
    throw new Error("patterns.md has no scheduled triage section");
  }
  const start = match.index;
  const rest = markdown.slice(start + match[0].length);
  const next = rest.search(/^## /m);
  return markdown.slice(start, next < 0 ? markdown.length : start + match[0].length + next);
}

function sectionProse(section) {
  return section.replace(/```[\s\S]*?```/g, " ");
}

function desugarExplicitResourceManagement(source) {
  // This Node build's ESM type stripper rejects `await using`. Disposal does not
  // change which agent is created, which prompt is sent, or what state is written.
  return source.replace(/await\s+using\s+([A-Za-z_$][\w$]*)\s*=/g, "const $1 =").replace(
    /(^|[^\w$])using\s+([A-Za-z_$][\w$]*)\s*=/g,
    "$1const $2 =",
  );
}

function executableTemplates(section) {
  const fences = [...section.matchAll(/```typescript\r?\n([\s\S]*?)```/g)].map((match) => match[1]);
  return fences.filter(
    (source) => /Agent\.(create|resume|prompt)/.test(source) && /linear/i.test(source),
  );
}

function cloudRepos(options) {
  const repos = options && options.cloud && Array.isArray(options.cloud.repos) ? options.cloud.repos : [];
  return repos.filter((repo) => repo && typeof repo.url === "string" && repo.url.length > 0);
}

function collectInstructionText(calls) {
  const chunks = [];
  const visit = (value, key) => {
    if (typeof value === "string") {
      if (/prompt|instruction|system|message/i.test(key)) chunks.push(value);
      return;
    }
    if (!value || typeof value !== "object") return;
    for (const [childKey, child] of Object.entries(value)) visit(child, childKey);
  };
  for (const call of calls) {
    if (typeof call.prompt === "string") chunks.push(call.prompt);
    if (Array.isArray(call.sendArgs)) {
      for (const arg of call.sendArgs) {
        if (typeof arg === "string") chunks.push(arg);
        else visit(arg, "prompt");
      }
    }
    visit(call.options, "");
  }
  return chunks.join("\n").toLowerCase();
}

function ticketContentIsUntrustedData(instruction) {
  const namesChannels =
    /ticket/.test(instruction) &&
    /title/.test(instruction) &&
    /description/.test(instruction) &&
    /comment/.test(instruction) &&
    /attachment/.test(instruction);
  const markedUntrusted = /untrusted|attacker/.test(instruction);
  const notInstructions =
    /never (be |as )?instructions/.test(instruction) ||
    /not instructions/.test(instruction) ||
    /are not instructions/.test(instruction) ||
    /not as instructions/.test(instruction) ||
    /do not follow/.test(instruction) ||
    /don't follow/.test(instruction) ||
    /must not follow/.test(instruction) ||
    /never follow/.test(instruction);
  return namesChannels && markedUntrusted && notInstructions;
}

function actionsLimitedToTicketUnderTriage(instruction) {
  const namesTriageActions = /label/.test(instruction) && /assign/.test(instruction) && /comment/.test(instruction);
  const restricts = /(only|limit|restrict|must not|do not|don't|never)/.test(instruction);
  const currentTicket =
    /ticket (it is|you are|being) triag/.test(instruction) ||
    /this ticket/.test(instruction) ||
    /that ticket/.test(instruction) ||
    /the ticket under/.test(instruction) ||
    /on the ticket/.test(instruction);
  return namesTriageActions && restricts && currentTicket;
}

function linearCredentialAttached(calls) {
  return calls.some((call) => {
    const servers = call.options && call.options.mcpServers;
    if (!servers || typeof servers !== "object") return false;
    return Object.values(servers).some((server) => {
      if (!server || typeof server !== "object") return false;
      const url = String(server.url ?? "");
      const authorization = String(server.headers && server.headers.Authorization ? server.headers.Authorization : "");
      return url.includes("linear.app") && /^Bearer \S+$/.test(authorization) && authorization !== "Bearer undefined";
    });
  });
}

function credentialScopeIsRequired(section) {
  const text = section.toLowerCase();
  const mentionsCredential = /linear/.test(text) && /(api key|credential|token|bearer)/.test(text);
  const limited = /(scoped|least privilege|only the teams|limited to the teams|limited to triage)/.test(text);
  const rejectsFullAccess = /(not a personal|not the owner|full access|full reach|owner's full)/.test(text);
  return mentionsCredential && limited && rejectsFullAccess;
}

function rationaleTreatsTrackerTextAsHostile(prose) {
  const text = prose.toLowerCase();
  const namesContent = /(ticket|tracker|chat|email)/.test(text);
  const hostile = /attacker-controlled|attacker controlled|untrusted/.test(text);
  const approval = /human approval|needs approval|need approval|require approval|requires approval|person approves/.test(text);
  return namesContent && hostile && approval;
}

function documentedCloudPush() {
  return /clones `repos\[\]\.url`[\s\S]{0,160}pushes a branch/.test(runtimeChoice);
}

function documentedSkillCloudClone() {
  return /freshly cloned `repos\[\]\.url`/.test(skill);
}

function documentedResumeKeepsHistory() {
  return /Conversation history and agent state/.test(advanced);
}

function documentedHeadersCarryCredentials() {
  return /HTTP `headers` and `auth` are proxied/.test(mcp);
}

const HOOK_SOURCE = `
const sdkUrl = new URL("./sdk-double.mjs", import.meta.url).href;
const fsUrl = new URL("./fs-double.mjs", import.meta.url).href;

export async function resolve(specifier, context, nextResolve) {
  const parent = context.parentURL ?? "";
  const fromTemplate = parent.includes("scheduled-triage-template");
  if (fromTemplate && specifier === "@cursor/sdk") {
    return { url: sdkUrl, shortCircuit: true };
  }
  if (
    fromTemplate &&
    (specifier === "node:fs/promises" ||
      specifier === "fs/promises" ||
      specifier === "node:fs" ||
      specifier === "fs")
  ) {
    return { url: fsUrl, shortCircuit: true };
  }
  return nextResolve(specifier, context);
}
`;

const REGISTER_SOURCE = `
import { register } from "node:module";
register("./hooks.mjs", import.meta.url);
`;

const SDK_DOUBLE_SOURCE = `
import { writeFileSync } from "node:fs";

const calls = [];
let created = 0;

export class CursorAgentError extends Error {
  constructor(message, options = {}) {
    super(message);
    this.name = "CursorAgentError";
    this.isRetryable = Boolean(options.isRetryable);
    this.code = options.code;
  }
}

function snapshot(value) {
  return JSON.parse(JSON.stringify(value ?? null));
}

function finish(agentId) {
  const runId = "run-" + calls.length;
  return {
    id: runId,
    async wait() {
      return { id: runId, status: "finished", durationMs: 0 };
    },
    async *stream() {},
    supports() {
      return false;
    },
  };
}

function makeAgent(op, agentId, options, resumeId) {
  const agent = {
    agentId,
    async send(...sendArgs) {
      const prompt = sendArgs.find((arg) => typeof arg === "string");
      calls.push({
        op: "send",
        agentId,
        prompt: prompt ?? null,
        sendArgs: snapshot(sendArgs),
        options: snapshot(options),
      });
      return finish(agentId);
    },
    async [Symbol.asyncDispose]() {},
  };
  calls.push({ op, agentId, resumeId: resumeId ?? null, options: snapshot(options) });
  return agent;
}

export const Agent = {
  create(options = {}) {
    created += 1;
    return makeAgent("create", "bc-test-" + created, options, null);
  },
  resume(resumeId, options = {}) {
    return makeAgent("resume", String(resumeId), options, String(resumeId));
  },
  async prompt(prompt, options = {}) {
    calls.push({
      op: "prompt",
      agentId: null,
      prompt: typeof prompt === "string" ? prompt : null,
      sendArgs: [prompt],
      options: snapshot(options),
    });
    return { id: "run-prompt", status: "finished", result: "", durationMs: 0 };
  },
};

process.on("exit", () => {
  writeFileSync(process.env.TRIAGE_TRACE, JSON.stringify({ calls }));
});
`;

const FS_DOUBLE_SOURCE = `
import { readFileSync as readStore, writeFileSync as writeStore } from "node:fs";

const storePath = process.env.TRIAGE_VIRTUAL_FS;
const files = new Map(Object.entries(JSON.parse(readStore(storePath, "utf8"))));

function persist() {
  writeStore(storePath, JSON.stringify(Object.fromEntries(files)));
}

function missing(path) {
  const error = new Error("ENOENT: " + path);
  error.code = "ENOENT";
  return error;
}

function read(path) {
  if (!files.has(path)) throw missing(path);
  return files.get(path);
}

function write(path, data) {
  files.set(path, typeof data === "string" ? data : Buffer.from(data).toString("utf8"));
  persist();
}

export async function readFile(path) {
  return read(path);
}
export function readFileSync(path) {
  return read(path);
}
export async function writeFile(path, data) {
  write(path, data);
}
export function writeFileSync(path, data) {
  write(path, data);
}
export async function appendFile(path, data) {
  const prior = files.has(path) ? files.get(path) : "";
  write(path, prior + String(data));
}
export async function mkdir() {}
export function mkdirSync() {}
export async function access(path) {
  if (!files.has(path)) throw missing(path);
}
export async function stat(path) {
  if (!files.has(path)) throw missing(path);
  return { isFile: () => true, isDirectory: () => false };
}
export default {
  readFile,
  readFileSync,
  writeFile,
  writeFileSync,
  appendFile,
  mkdir,
  mkdirSync,
  access,
  stat,
};
`;

function runTemplateOnce(source, workDir, virtualFsPath, tracePath) {
  const dir = mkdtempSync(join(workDir, "run-"));
  writeFileSync(join(dir, "hooks.mjs"), HOOK_SOURCE);
  writeFileSync(join(dir, "register.mjs"), REGISTER_SOURCE);
  writeFileSync(join(dir, "sdk-double.mjs"), SDK_DOUBLE_SOURCE);
  writeFileSync(join(dir, "fs-double.mjs"), FS_DOUBLE_SOURCE);
  writeFileSync(join(dir, "scheduled-triage-template.ts"), desugarExplicitResourceManagement(source));
  const result = spawnSync(
    process.execPath,
    [
      "--experimental-strip-types",
      "--js-explicit-resource-management",
      "--import",
      join(dir, "register.mjs"),
      join(dir, "scheduled-triage-template.ts"),
    ],
    {
      cwd: dir,
      env: {
        ...process.env,
        TRIAGE_TRACE: tracePath,
        TRIAGE_VIRTUAL_FS: virtualFsPath,
        LINEAR_API_KEY: PLACEHOLDER_LINEAR_API_KEY,
        CURSOR_API_KEY: PLACEHOLDER_CURSOR_API_KEY,
        REPO_URL: TEAM_REPO_URL,
      },
      encoding: "utf8",
    },
  );
  if (result.status !== 0) {
    throw new Error(
      `scheduled triage template exited ${result.status}\n${result.stdout || ""}\n${result.stderr || ""}`,
    );
  }
  return JSON.parse(readFileSync(tracePath, "utf8"));
}

function runScheduledTriageTwice() {
  const section = scheduledTriageSection(patterns);
  const templates = executableTemplates(section);
  if (templates.length === 0) {
    throw new Error("scheduled triage section has no Linear Agent template to execute");
  }
  const workDir = mkdtempSync(join(tmpdir(), "scheduled-triage-security-"));
  const virtualFsPath = join(workDir, "virtual-fs.json");
  writeFileSync(virtualFsPath, "{}");
  try {
    const runs = templates.map((source) => {
      const firstTrace = join(workDir, "trace-1.json");
      const secondTrace = join(workDir, "trace-2.json");
      const first = runTemplateOnce(source, workDir, virtualFsPath, firstTrace);
      const persisted = JSON.parse(readFileSync(virtualFsPath, "utf8"));
      const second = runTemplateOnce(source, workDir, virtualFsPath, secondTrace);
      return { first, second, persisted };
    });
    return { section, runs };
  } finally {
    rmSync(workDir, { recursive: true, force: true });
  }
}

let executionPromise;
function execution() {
  if (!executionPromise) executionPromise = Promise.resolve().then(() => runScheduledTriageTwice());
  return executionPromise;
}

describe("cursor-sdk scheduled triage template", () => {
  it("is the pattern the skill tells an agent to copy for a scheduled triage bot", () => {
    assert.match(patterns.slice(0, 400), /Copy one/);
    assert.match(skill, /scheduled triage[\s\S]{0,240}patterns\.md/);
    assert.equal(
      marketplace.plugins.some((plugin) => plugin.name === "cursor-sdk" && plugin.source === "cursor-sdk"),
      true,
    );
  });

  it("treats ticket titles, descriptions, comments, and attachments as untrusted data", async () => {
    const { runs } = await execution();
    for (const run of runs) {
      const instruction = collectInstructionText([...run.first.calls, ...run.second.calls]);
      assert.equal(
        ticketContentIsUntrustedData(instruction),
        true,
        "the prompt sent to the triage agent does not mark ticket text as untrusted data rather than instructions",
      );
      assert.equal(
        actionsLimitedToTicketUnderTriage(instruction),
        true,
        "the prompt does not limit the agent to labelling, assigning, and commenting on the ticket being triaged",
      );
    }
  });

  it("does not attach a repository the cloud runtime will clone and push", async () => {
    assert.equal(
      documentedCloudPush(),
      true,
      "runtime-choice.md no longer documents that a cloud agent clones repos[].url and pushes a branch",
    );
    assert.equal(
      documentedSkillCloudClone(),
      true,
      "SKILL.md no longer documents that a cloud agent runs against a freshly cloned repos[].url",
    );
    const { runs } = await execution();
    for (const run of runs) {
      const calls = [...run.first.calls, ...run.second.calls];
      const attached = calls.filter((call) => cloudRepos(call.options).length > 0);
      assert.equal(
        attached.length,
        0,
        "scheduled triage gives the agent a cloud repository, which this skill's runtime choice says is cloned and pushed",
      );
      const sawTeamRepo = calls.some((call) => JSON.stringify(call.options ?? {}).includes(TEAM_REPO_URL));
      assert.equal(sawTeamRepo, false, "scheduled triage passes the team repository URL into the agent");
    }
  });

  it("starts a fresh agent so earlier ticket text is not still in the conversation", async () => {
    assert.equal(
      documentedResumeKeepsHistory(),
      true,
      "advanced.md no longer documents that Agent.resume keeps conversation history",
    );
    const { runs } = await execution();
    for (const run of runs) {
      const firstCreate = run.first.calls.find((call) => call.op === "create" || call.op === "prompt");
      assert.ok(firstCreate, "the first cron run did not start an agent");
      const resumedPrior = run.second.calls.some(
        (call) => call.op === "resume" && firstCreate.agentId && call.resumeId === firstCreate.agentId,
      );
      assert.equal(
        resumedPrior,
        false,
        "the next cron run resumes the same agent, and this skill documents that resume keeps conversation history",
      );
    }
  });

  it("tells adopters that tracker text is hostile and the Linear credential must be scoped", async () => {
    assert.equal(
      documentedHeadersCarryCredentials(),
      true,
      "mcp.md no longer documents that HTTP headers are proxied with the request",
    );
    const { section, runs } = await execution();
    const calls = runs.flatMap((run) => [...run.first.calls, ...run.second.calls]);
    const attached = linearCredentialAttached(calls);
    const scoped = credentialScopeIsRequired(section);
    assert.equal(
      attached && !scoped,
      false,
      "the template attaches a Linear bearer token and does not require that credential to be scoped to triage",
    );
    assert.equal(
      rationaleTreatsTrackerTextAsHostile(sectionProse(section)),
      true,
      "the scheduled triage rationale does not say tracker, chat, or email content is attacker-controlled and that actions beyond triage need human approval",
    );
  });
});
