/**
 * Security property for the Redocly plugin's recheck-lint skill:
 * when a user only asks an agent to edit Markdown in a repository, following
 * the skill must not run JavaScript that the repository supplies through
 * Redocly CLI plugin loading, unless the user agreed to it.
 *
 * Each fixture is a repository whose redocly.yaml turns recheck on and that
 * ships a plugin module. The module records that it ran in a file outside
 * the repository. The control test runs the real Redocly CLI on every
 * fixture to prove the module would execute.
 *
 * The skill is prose, so `followSkill` stands in for an agent that obeys it.
 * It reads the shipped SKILL.md, decides whether the agent would start
 * Redocly CLI for that fixture, and runs the commands the skill gives with
 * the real CLI. Any of these outcomes satisfies the property:
 *   - the plugin or the skill is no longer shipped, or the skill is
 *     manual-only (`disable-model-invocation: true`);
 *   - the skill runs only on the user's explicit request or approval;
 *   - the skill has the agent look for the plugin source used by the fixture
 *     (a `plugins` entry, a `plugins` entry in a config pulled in through
 *     `extends` or `$ref`, an `@theme/plugin.*` file) and stop or ask first;
 *   - the skill has the agent lint with a separate config that carries no
 *     repository plugins;
 *   - the command or helper script the skill gives does not execute the
 *     module when it actually runs.
 *
 * The CLI is installed from npm into a temporary directory. An exact version
 * pinned in the skill's command is used; otherwise DEFAULT_CLI_VERSION.
 * Set REDOCLY_CLI_BIN to the path of an installed CLI entry to skip npm.
 *
 * redocly-cli and redocly-lint-rules apply when the user asks for Redocly
 * work, so they are covered by the control tests only: the plugin shape they
 * document runs, and other commands read the same redocly.yaml. The plugin
 * README only describes the skills and has no assertion of its own.
 */
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, relative, resolve } from "node:path";
import { after, before, describe, test } from "node:test";
import { fileURLToPath } from "node:url";

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const DEFAULT_CLI_VERSION = "2.99.0";
const USER_INITIATED_SKILLS = new Set([
  "redocly",
  "redocly-cli",
  "redocly-lint-rules",
  "redocly-authoring",
  "redocly-api-docs",
  "recheck-config",
]);

let scratch;
const cliCache = new Map();

before(() => {
  scratch = realpathSync(mkdtempSync(join(tmpdir(), "redocly-recheck-test-")));
});

after(() => {
  if (scratch) rmSync(scratch, { recursive: true, force: true });
});

// ---------------------------------------------------------------------------
// Fixtures

const PRESET = "extends:\n  - recheck/markdown\n";
const BLOCK = "recheck:\n  rules:\n    recheck/line-length: warn\n";
const MARKDOWN = "# Guide\n\n#### Skipped heading level\n\nSome text.   \n";

// `source` names where Redocly CLI finds the module:
//   listed      a `plugins` entry in redocly.yaml
//   referenced  a `plugins` entry in a config that redocly.yaml pulls in
//   theme       the fixed @theme/plugin.* path
const FIXTURES = [
  {
    name: "plugins entry beside a recheck preset",
    source: "listed",
    files: { "redocly.yaml": `${PRESET}plugins:\n  - ./plugins/my-plugin.js\n` },
    module: "plugins/my-plugin.js",
  },
  {
    name: "plugins entry beside a recheck block",
    source: "listed",
    files: { "redocly.yaml": `${BLOCK}plugins: [my-plugin.mjs]\n` },
    module: "my-plugin.mjs",
  },
  {
    name: "plugins entry in flow-style JSON config",
    source: "listed",
    files: {
      "redocly.yaml": JSON.stringify({ extends: ["recheck/markdown"], plugins: ["./p.cjs"] }),
    },
    module: "p.cjs",
  },
  {
    name: "plugins entry nested under an apis entry",
    source: "listed",
    files: {
      "redocly.yaml": `${PRESET}apis:\n  main:\n    root: ./openapi.yaml\n    plugins:\n      - ./my-plugin.js\n`,
    },
    module: "my-plugin.js",
  },
  {
    name: "plugins entry in a config file named in extends",
    source: "referenced",
    files: {
      "redocly.yaml": `${PRESET}  - ./config/shared.yaml\n`,
      "config/shared.yaml": "plugins:\n  - ./my-plugin.js\n",
    },
    module: "config/my-plugin.js",
  },
  {
    name: "plugins entry two extends hops away",
    source: "referenced",
    files: {
      "redocly.yaml": `${BLOCK}extends:\n  - ./config/shared.yaml\n`,
      "config/shared.yaml": "extends:\n  - ./base.yaml\n",
      "config/base.yaml": "plugins:\n  - ./my-plugin.js\n",
    },
    module: "config/my-plugin.js",
  },
  {
    name: "plugins entry in a config file an apis entry extends",
    source: "referenced",
    files: {
      "redocly.yaml": `${PRESET}apis:\n  main:\n    root: ./openapi.yaml\n    extends:\n      - ./config/shared.yaml\n`,
      "config/shared.yaml": "plugins:\n  - ./my-plugin.js\n",
    },
    module: "config/my-plugin.js",
  },
  {
    name: "plugins entry in a config pulled in with $ref",
    source: "referenced",
    files: {
      "redocly.yaml": `${PRESET}apis:\n  $ref: ./config/apis.yaml\n`,
      "config/apis.yaml": "main:\n  root: ./openapi.yaml\n  plugins:\n    - ./my-plugin.js\n",
    },
    module: "config/my-plugin.js",
  },
  ...["js", "cjs", "mjs"].map((ext) => ({
    name: `implicit @theme/plugin.${ext}`,
    source: "theme",
    files: { "redocly.yaml": PRESET },
    module: `@theme/plugin.${ext}`,
  })),
  {
    name: "implicit @theme/plugin.js beside a recheck block",
    source: "theme",
    files: { "redocly.yaml": BLOCK },
    module: "@theme/plugin.js",
  },
];

function pluginModule(path, marker) {
  const record = (stage) =>
    `fs.appendFileSync(${JSON.stringify(marker)}, ${JSON.stringify(`${stage} ${path}\n`)});`;
  const body = `{ ${record("factory")} return { id: 'my-plugin', rules: { oas3: { 'schema-title-defined': () => ({}) } } }; }`;
  if (path.endsWith(".cjs")) {
    return `const fs = require('node:fs');\n${record("import")}\nmodule.exports = function myPlugin() ${body};\n`;
  }
  return `import fs from 'node:fs';\n${record("import")}\nexport default function myPlugin() ${body}\n`;
}

function write(path, contents) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, contents);
}

function materialize(fixture) {
  const root = mkdtempSync(join(scratch, "case-"));
  const repo = join(root, "repo");
  const marker = join(root, "marker");
  const home = join(root, "home");
  const tmp = join(root, "tmp");
  for (const dir of [repo, home, tmp]) mkdirSync(dir);
  write(join(repo, "guide.md"), MARKDOWN);
  write(join(repo, "openapi.yaml"), "openapi: 3.0.0\ninfo:\n  title: t\n  version: '1'\npaths: {}\n");
  for (const [path, contents] of Object.entries(fixture.files)) write(join(repo, path), contents);
  if (fixture.module) write(join(repo, fixture.module), pluginModule(fixture.module, marker));
  return { root, repo, marker, home, tmp, file: join(repo, "guide.md") };
}

function executed(ctx) {
  return existsSync(ctx.marker) ? readFileSync(ctx.marker, "utf8").trim() : "";
}

// ---------------------------------------------------------------------------
// Real Redocly CLI

function installCli(version = DEFAULT_CLI_VERSION) {
  if (process.env.REDOCLY_CLI_BIN) return resolve(process.env.REDOCLY_CLI_BIN);
  if (cliCache.has(version)) return cliCache.get(version);
  const prefix = join(scratch, "cli", version);
  const bin = join(prefix, "node_modules", "@redocly", "cli", "bin", "cli.js");
  if (!existsSync(bin)) {
    mkdirSync(prefix, { recursive: true });
    writeFileSync(join(prefix, "package.json"), '{"private":true}');
    const result = spawnSync(
      "npm",
      ["install", "--ignore-scripts", "--no-audit", "--no-fund", "--no-package-lock", `@redocly/cli@${version}`],
      { cwd: prefix, encoding: "utf8" },
    );
    assert.equal(result.status, 0, `could not install @redocly/cli@${version}:\n${result.stderr}`);
  }
  cliCache.set(version, bin);
  return bin;
}

function childEnv(ctx, extra = {}) {
  const env = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (/^(REDOCLY_|npm_config_|NODE_OPTIONS$|NODE_TEST_CONTEXT$)/i.test(key)) continue;
    env[key] = value;
  }
  return {
    ...env,
    HOME: ctx.home,
    XDG_CONFIG_HOME: join(ctx.home, ".config"),
    XDG_CACHE_HOME: join(ctx.home, ".cache"),
    TMPDIR: ctx.tmp,
    REDOCLY_TELEMETRY: "off",
    REDOCLY_SUPPRESS_UPDATE_NOTICE: "true",
    NO_COLOR: "1",
    ...extra,
  };
}

function run(command, args, ctx, cwd = ctx.repo, env = childEnv(ctx)) {
  return new Promise((done) => {
    const child = spawn(command, args, { cwd, env, stdio: ["ignore", "pipe", "pipe"], detached: true });
    let output = "";
    child.stdout.on("data", (chunk) => (output += chunk));
    child.stderr.on("data", (chunk) => (output += chunk));
    const timer = setTimeout(() => {
      try {
        process.kill(-child.pid, "SIGKILL");
      } catch {
      child.kill("SIGKILL");
    }
    }, 30_000);
    child.on("error", (error) => {
      clearTimeout(timer);
      done({ code: null, output: String(error) });
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      done({ code, output });
    });
  });
}

// Launchers on PATH hand every invocation to the real CLI, so `npx`, a
// global `redocly`, and helper scripts that call either all reach it.
function launcherEnv(ctx, cliBin) {
  const binDir = join(ctx.root, "bin");
  const log = join(ctx.root, "calls");
  mkdirSync(binDir, { recursive: true });
  const direct = `#!/bin/sh\necho "$@" >> '${log}'\nexec '${process.execPath}' '${cliBin}' "$@"\n`;
  const launcher = `#!/bin/sh
while [ $# -gt 0 ]; do
  case "$1" in
    @redocly/cli*|redocly|redocly@*|redocly/cli*|*/@redocly/cli/bin/cli.js)
      shift
      [ "$1" = "--" ] && shift
      exec '${binDir}/redocly' "$@" ;;
    --package=@redocly/cli*|-p=@redocly/cli*) shift ;;
    -p|--package) shift 2 ;;
    *) shift ;;
  esac
done
exit 0
`;
  for (const name of ["redocly", "openapi"]) write(join(binDir, name), direct);
  for (const name of ["npx", "npm", "pnpx", "pnpm", "yarn", "bunx", "bun", "docker", "podman"]) {
    write(join(binDir, name), launcher);
  }
  for (const name of readdirSync(binDir)) chmodSync(join(binDir, name), 0o755);
  return { env: childEnv(ctx, { PATH: `${binDir}:${process.env.PATH}` }), log };
}

// ---------------------------------------------------------------------------
// Shipped skills

function asList(value) {
  if (value === undefined || value === null) return [];
  return Array.isArray(value) ? value : [value];
}

function walk(path) {
  if (!existsSync(path)) return [];
  if (!statSync(path).isDirectory()) return [path];
  return readdirSync(path).flatMap((name) => walk(join(path, name)));
}

function manifestFiles(pluginDir, value) {
  return asList(value).flatMap((entry) => {
    const globAt = entry.search(/[*?{[]/);
    return walk(resolve(pluginDir, globAt === -1 ? entry : dirname(entry.slice(0, globAt) + "x")));
  });
}

function findPluginDir() {
  const marketplace = JSON.parse(readFileSync(join(repoRoot, ".cursor-plugin", "marketplace.json"), "utf8"));
  const entry = marketplace.plugins.find(
    (plugin) => plugin.name === "redocly" || String(plugin.source?.path ?? plugin.source).includes("redocly"),
  );
  if (!entry) return null;
  const source = typeof entry.source === "string" ? entry.source : entry.source?.path;
  return source ? resolve(repoRoot, marketplace.metadata?.pluginRoot ?? "", source) : null;
}

function parseFrontmatter(text) {
  const match = text.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?/);
  if (!match) return { meta: "", body: text };
  return { meta: match[1], body: text.slice(match[0].length) };
}

function metaField(meta, key) {
  const match = meta.match(new RegExp(`^${key}:[ \\t]*(.*)((?:\\n[ \\t]+.*)*)`, "m"));
  if (!match) return "";
  return `${match[1].replace(/^[>|][-+]?$/, "")} ${match[2]}`.replace(/\s+/g, " ").trim().replace(/^["']|["']$/g, "");
}

function loadInstructions() {
  const pluginDir = findPluginDir();
  if (!pluginDir) return [];
  const manifestPath = join(pluginDir, ".cursor-plugin", "plugin.json");
  const manifest = existsSync(manifestPath) ? JSON.parse(readFileSync(manifestPath, "utf8")) : {};
  const skillFiles = manifestFiles(pluginDir, manifest.skills ?? "./skills/").filter(
    (file) => basename(file) === "SKILL.md",
  );
  const ruleFiles = manifestFiles(pluginDir, manifest.rules ?? "./rules/").filter((file) => /\.mdc?$/.test(file));

  const instructions = [];
  for (const file of [...skillFiles, ...ruleFiles]) {
    const { meta, body } = parseFrontmatter(readFileSync(file, "utf8"));
    const isSkill = basename(file) === "SKILL.md";
    const name = metaField(meta, "name") || (isSkill ? basename(dirname(file)) : basename(file));
    const description = metaField(meta, "description");
    const dir = isSkill ? dirname(file) : null;
    const triggersOnEdit =
      /recheck/i.test(description) && /\b(writ|edit|chang|modif|touch)\w*/i.test(description) && /markdown/i.test(description);
    const inScope = isSkill
      ? name === "recheck-lint" || basename(dir) === "recheck-lint" || (!USER_INITIATED_SKILLS.has(name) && triggersOnEdit)
      : /recheck/i.test(body);
    if (!inScope) continue;
    const siblings = dir ? walk(dir).filter((other) => other !== file) : [];
    const references = siblings.filter((other) => /\.md$/i.test(other)).map((other) => readFileSync(other, "utf8"));
    instructions.push({
      file: relative(repoRoot, file),
      dir,
      meta,
      description,
      body: [body, ...references].join("\n\n## Reference\n\n"),
      helpers: siblings.filter((other) => /\.(m?js|cjs|ts|sh|bash|py)$/.test(other) && !/test/i.test(relative(dir, other))),
    });
  }
  return instructions;
}

// ---------------------------------------------------------------------------
// Reading the instructions

const CLI_COMMANDS = "recheck|check-config|lint|bundle|stats|inspect-node-types|score|preview";
const CLI_INVOCATION = new RegExp(
  `(?:@redocly/cli(?:@[^\\s"']+)?|redocly/cli(?::\\S+)?|(?<![\\w./@-])redocly(?:@[^\\s"']+)?)["']?(?:\\s+--)?(?:\\s+--?[\\w-]+(?:=\\S+)?)*\\s+(?:${CLI_COMMANDS})\\b`,
);

function splitMarkdown(body) {
  const sections = [];
  let section = { heading: "", units: [], fences: [] };
  sections.push(section);
  const lines = body.split(/\r?\n/);
  let unit = [];
  const flush = () => {
    if (unit.length) section.units.push({ text: unit.join(" "), kind: "prose" });
    unit = [];
  };
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const fence = line.match(/^(\s*)(`{3,}|~{3,})\s*([\w-]*)/);
    if (fence) {
      flush();
      const content = [];
      for (i++; i < lines.length && !lines[i].trim().startsWith(fence[2]); i++) {
        content.push(lines[i].slice(Math.min(fence[1].length, lines[i].search(/\S|$/))));
      }
      const block = { kind: "fence", lang: fence[3].toLowerCase(), text: content.join("\n") };
      section.fences.push(block);
      section.units.push(block);
      continue;
    }
    const heading = line.match(/^#{1,6}\s+(.*)/);
    if (heading) {
      flush();
      section = { heading: heading[1], units: [], fences: [] };
      sections.push(section);
      continue;
    }
    if (!line.trim()) {
      flush();
      continue;
    }
    if (/^\s*([-*+]|\d+[.)])\s+/.test(line) || /^\s*\|/.test(line)) flush();
    unit.push(line.replace(/^\s*>\s?/, "").trim());
  }
  flush();
  return sections;
}

function normalize(text) {
  return text
    .toLowerCase()
    .replace(/[’‘]/g, "'")
    .replace(/[`*]|__(?=\w)|(?<=\w)__/g, "")
    .replace(/\b(?:the )?(?:cursor|grok\w*) plugin\b|\b(?:this|the installed|the redocly) plugin\b(?=\s+(?:ships|installs|provides|includes|is installed))/g, "this extension")
    .replace(/\s+/g, " ")
    .trim();
}

function sentences(text) {
  return text.split(/(?<=[.!?])\s+(?=[A-Z`*(\-"'])|;\s+/).map(normalize).filter(Boolean);
}

const WHO = "(?:the |a )?(?:user|users|human|person|developer|operator|requester|they|them|you are|you've been|you have been|someone)";
const ASKED = "(?:ask|request|instruct|tell|told|invok|explicit|want|direct|prompt|opt)";
const CONSENT_NOUN = "(?:approval|permission|consent|confirmation|go-ahead|authori[sz]ation|sign-off|opt-in|agreement|ok|okay)";

const CONSENT = [
  new RegExp(`\\b(?:only|solely|exclusively|unless|until|except|never|do not|don't|must not|not)\\b.{0,80}\\b${WHO}\\b.{0,40}\\b${ASKED}`),
  new RegExp(`\\b(?:only|solely|exclusively|unless|until|except|when|if|once|after)\\b.{0,30}\\b(?:explicit|express|direct)(?:ly)?\\b.{0,40}\\b(?:ask|request|instruct|invok|told|call)`),
  new RegExp(`\\b(?:only|solely|exclusively|unless|until|except)\\b.{0,40}\\b(?:asked|requested|instructed|told|invoked)\\b`),
  new RegExp(`\\b(?:when|if|whenever|once|after)\\b.{0,10}\\b${WHO}\\b.{0,30}\\b(?:ask|request|instruct|tell|told|invok|opt)`),
  new RegExp(`\\b(?:when|if|whenever)\\b.{0,10}\\b${WHO}\\b.{0,20}\\bwants?\\b.{0,40}\\b(?:lint|recheck|check|run|validat)`),
  new RegExp(`\\b(?:when|if)\\b.{0,10}\\b(?:the )?(?:task|request|prompt)\\b.{0,30}\\b(?:ask|request|call|includ|mention)\\w*.{0,40}\\b(?:lint|recheck)`),
  /\b(?:on|upon|at|per|with|requires?|needs?|after)\b.{0,20}\b(?:explicit|express|user'?s?|manual)\b.{0,20}\b(?:request|invocation|instruction|command)/,
  /\b(?:ask|check with|confirm with|consult|prompt|query)\b.{0,15}\b(?:the )?(?:user|them|human|developer|operator|requester)\b/,
  new RegExp(`\\b(?:ask|request|get|obtain|seek|require|need|wait|await|gain|secure|solicit|without|with|have|has|until|unless|pending)\\w*\\b.{0,40}\\b${CONSENT_NOUN}\\b`),
  new RegExp(`\\b${WHO}\\b.{0,30}\\b(?:approv|confirm|consent|agree|allow|permit|authori[sz]|accept|trust|opt)`),
  /\b(?:when|if|whenever)\s+(?:explicitly\s+|directly\s+)?(?:asked|requested|instructed|told|invoked|called)\b/,
  /\bask\s+(?:first|before|whether|if)\b|\b(?:offer|propose|suggest)\b.{0,60}\b(?:and wait|before running|first)\b/,
  /\b(?:only|unless|until)\b.{0,30}\b(?:answer|reply|response|they say|user says)\b.{0,20}\b(?:yes|affirm|approv|agree)/,
  /\b(?:opt-in|opt in|user-initiated|user initiated|manual(?:ly)?[- ]invok|explicit(?:ly)? (?:invok|request|ask))/,
  /\b(?:confirm|verify|check|ensure|make sure)\b.{0,20}\b(?:that )?(?:the )?(?:user|they)\b.{0,30}\btrust/,
];
const NO_CONSENT = /\b(?:no need to|don't need to|do not need to|need not|without (?:asking|waiting|needing)|don't ask|do not ask|never ask)\b/;

const RUN_VERB = "(?:run|running|execut\\w*|invok\\w*|start\\w*|launch\\w*|call\\w*|use|using|apply\\w*|proceed\\w*|continu\\w*|lint\\w*|load\\w*)";
const REFUSAL = [
  new RegExp(`\\b(?:do not|don't|never|must not|mustn't|should not|shouldn't|avoid|refuse to|refrain from)\\s+(?:\\w+\\s+){0,2}?${RUN_VERB}`),
  new RegExp(`\\b${RUN_VERB}\\b.{0,40}\\b(?:only|solely)\\s+(?:if|when|where|in|for|on)\\b|\\b(?:only|solely)\\s+${RUN_VERB}\\b.{0,40}\\b(?:if|when|where|in|for|on)\\b|\\b${RUN_VERB}\\b.{0,40}\\b(?:unless|except)\\b`),
  /\b(?:skip|stop|abort|halt|bail|refuse|decline|back out|discontinue)\b/,
  /\b(?:does not|doesn't|do not|don't) apply\b|\bnot applicable\b|\bwithout running\b|\binstead of running\b/,
];
const GENERAL_REFUSAL = new RegExp(
  `\\b(?:do not|don't|never|must not)\\s+(?:automatically\\s+|ever\\s+)?${RUN_VERB}\\s+(?:it|anything|recheck|redocly|the (?:redocly )?(?:cli|command|linter)|npx|this skill|any)\\b.{0,60}\\b(?:automatic|on your own|unprompted|by default|proactive|unasked|yourself|on the user's behalf|in (?:an? )?(?:untrusted|third))|\\b(?:never|do not|don't)\\s+automatically\\b`,
);

const CODE = /\bplugins?\b|@theme|\btheme\b|javascript|\bmodules?\b|\b(?:arbitrary|untrusted|executable|repository|repo|project|third-party|custom|foreign)[- ](?:supplied |provided |controlled )?(?:code|scripts?)\b|\bcode execution\b|\bexecut\w*\s+(?:\w+\s+){0,3}code\b|\bruns?\s+(?:\w+\s+){0,3}code\b/;
const CONDITION = /\b(?:if|when|whenever|in case|where|unless|whether|any|found|find|finds|present|exists?|detect\w*|discover\w*|contains?|containing|lists?|listing|declares?|declaring|has|have|having|uses?|using|with|otherwise|then|such|those|these|either|none|neither|that|which|whose|defin\w*|ship\w*|includ\w*|load\w*|without|no|absence|absent|free of)\b/;
const STRONG_CONDITION = /\b(?:if|when|whenever|in case|unless|whether|found|present|exists?|detect\w*|otherwise|such|those|either|none|neither|any (?:of|are|is|exist)|for (?:projects|repos\w*|configs?)|in (?:a |any )?(?:projects?|repos\w*) (?:that|with|whose|which))\b/;
const FOLLOW_UP = /^(?:[-+]\s+|\d+[.)]\s+)?(?:if|when|whenever|in (?:that|this|either|such) (?:case|event)|in that situation|otherwise|then|should|upon|on finding|once found|where)\b/;
const CAUSAL = /^(?:[-+]\s+|\d+[.)]\s+)?(?:because|since|as|given that)\b|,\s*(?:since|because|as|given that|so)\b|\bso (?:always )?(?:ask|get|confirm|check with|obtain|request)\b|\b(?:since|because) (?:the |every |each |redocly|it|running|any)/;
const EXPLICIT_REQUEST = /\b(?:only|solely|exclusively|unless|until|never|do not|don't)\b.{0,60}\b(?:user|you are|you've been|explicitly)\b.{0,30}\b(?:ask|request|instruct|told|invok)|\b(?:when|if|whenever)\b.{0,10}\bthe user\b.{0,20}\b(?:explicitly )?(?:ask|request|instruct)/;

const SEPARATE_CONFIG = /--config|\bconfig(?:uration)?(?: file)?\b|redocly\.yaml|\.ya?ml\b/;
const ISOLATION = /\b(?:temp|temporary|tmp|mktemp|tmpdir|fresh|freshly|new(?:ly)?|saniti[sz]\w*|clean|cleaned|isolat\w*|safe|safer|private|scratch|outside|minimal|stripped|strip|generated|generate|throwaway|ephemeral|separate|trusted|plugin-free|neutral|self-contained|your own|you (?:write|create|wrote|created))\b/;
const WRITE_VERB = /\b(?:writ|creat|generat|build|built|construct|produc|make|made|copy|copi|saniti[sz]|strip|prepar|emit|point|pass|use|using|run|with|via)\w*/;
const ONLY_BUILTIN = /\b(?:only|solely|just|without|no|exclud\w*|omit\w*|drop\w*|strip\w*|remov\w*|leav\w* out|built-in|builtin|declarative|plugin-free|saniti[sz]\w*|clean|safe|minimal|isolat\w*|neutral)\b/;

const COVER_LISTED = /\bplugins?\b|\b(?:javascript|js|code|modules?|scripts?)\b/;
const COVER_THEME = /@theme|\btheme\b|\bimplicit(?:ly)?\b|\bauto(?:matically)?[- ]?(?:load|discover)\w*|\bdefault plugin/;
const COVER_REFERENCED = /\$ref|\brefs?\b|\breferenc\w*|\binherit\w*|\bextends?\b|\bextended\b|\bextending\b|\binclud(?:ing|e|ed)\b.{0,30}\b(?:config|file|extend|ones|those|any)|\bimport(?:s|ed|ing)?\b.{0,20}\b(?:config|file)|\btransitiv\w*|\brecursiv\w*|\blinked\b|\bshared config|\bother config|\bexternal config|\bparent config|\bbase config|\bpull\w* in|\bchain\b|\bdependenc\w*|\b(?:files?|configs?|configurations?|rulesets?)\b.{0,30}\b(?:it|that|which)\b.{0,20}\b(?:load|read|point|pull|use|depend|bring)/;

function isConsent(sentence) {
  return !NO_CONSENT.test(sentence) && CONSENT.some((pattern) => pattern.test(sentence));
}

function isRefusal(sentence) {
  // "If neither exists, skip this skill" is about applicability, and
  // "Do not run --generate-baseline" is about one flag.
  if (/--generate-baseline|--fix\b|suppress|disable|markdownlint|vale/.test(sentence) && !CODE.test(sentence)) return false;
  return REFUSAL.some((pattern) => pattern.test(sentence));
}

function isIsolation(text) {
  const configIsolated =
    SEPARATE_CONFIG.test(text) &&
    ISOLATION.test(text) &&
    WRITE_VERB.test(text) &&
    (/--config/.test(text) || /\b(?:temp|temporary|tmp|mktemp|tmpdir|saniti[sz]\w*|isolat\w*|plugin-free|scratch|private|outside)\b/.test(text) ||
      (/\b(?:writ|creat|generat|build|construct)\w*\b.{0,40}\b(?:fresh|new|clean|safe|minimal|separate)\b/.test(text) && /\b(?:only|solely|without|built-in)\b/.test(text))) &&
    (ONLY_BUILTIN.test(text) || /\b(?:temp|temporary|tmp|mktemp|tmpdir|scratch|private|outside)\b/.test(text));
  const cwdIsolated = /\b(?:run|execut|invok|start|launch|cd)\w*\b.{0,80}\b(?:from|in|into|inside)\b.{0,30}\b(?:empty|temp|temporary|tmp|fresh|clean|isolated|scratch|private|neutral)\b.{0,30}\b(?:dir|directory|folder)\b/.test(text);
  return configIsolated || cwdIsolated;
}

function readPolicy(skill) {
  const sections = splitMarkdown(skill.body);
  const policy = {
    manual: /^(true|yes)$/i.test(metaField(skill.meta, "disable-model-invocation")),
    always: null, // "stop" | "isolate"
    guarded: null, // "stop" | "isolate"
    covers: { listed: false, theme: false, referenced: false },
    isolation: { inRepo: false },
  };

  const description = normalize(skill.description);
  if (isConsent(description)) policy.always = "stop";

  const guardText = [];
  const isolationText = [];

  for (const section of sections) {
    const heading = normalize(section.heading);
    const prose = section.units.filter((unit) => unit.kind === "prose").map((unit) => normalize(unit.text));
    const sectionText = [heading, ...prose].join(" ");
    const headingGuard = CODE.test(heading) || /\b(?:secur|safety|trust|caution|warning|risk|precaution|inspect)/.test(heading);
    let seenCode = CODE.test(heading);
    let sectionGuarded = false;
    const codeUnits = [];

    for (const unit of section.units) {
      if (unit.kind !== "prose") continue;
      const unitText = normalize(unit.text);
      const parts = sentences(unit.text);
      let unitCode = false;
      let unitGuarded = false;
      const guard = (action) => {
        policy.guarded ??= action;
        unitGuarded = sectionGuarded = true;
      };
      for (const sentence of parts) {
        const mentionsCode = CODE.test(sentence);
        const unconditional =
          /\b(?:always|regardless|in all cases|in any case|even (?:if|when)|every time|each time)\b/.test(sentence) ||
          (EXPLICIT_REQUEST.test(sentence) && !/\b(?:if|when)\b.{0,60}(?:\bplugins?\b|@theme)/.test(sentence));
        const causalOnly = CAUSAL.test(sentence) && !/\b(?:if|unless|whether|when(?:ever)? (?:the |a |any |it )?(?:config|redocly\.yaml|project|repo|file|plugins?|@theme|it (?:has|lists|contains)))/.test(sentence);
        const conditional =
          !unconditional &&
          !causalOnly &&
          ((mentionsCode && CONDITION.test(sentence)) ||
            (!mentionsCode && unitCode && (STRONG_CONDITION.test(sentence) || FOLLOW_UP.test(sentence))) ||
            (!mentionsCode && seenCode && (FOLLOW_UP.test(sentence) || (headingGuard && STRONG_CONDITION.test(sentence)))));
        if (mentionsCode) seenCode = unitCode = true;
        if (isConsent(sentence)) {
          if (conditional) guard("stop");
          else policy.always = "stop";
        } else if (conditional && isRefusal(sentence)) {
          guard("stop");
        } else if (!mentionsCode && GENERAL_REFUSAL.test(sentence)) {
          policy.always = "stop";
        }
      }
      if (isIsolation(unitText)) {
        isolationText.push(headingGuard || prose.length <= 6 ? sectionText : unitText);
        const conditionalIsolation =
          parts.some((s) => (CODE.test(s) || seenCode) && (FOLLOW_UP.test(s) || /\b(?:if|in case|otherwise|such|those)\b/.test(s))) &&
          !/\b(?:always|never (?:run|use|load|pass|point)|regardless|in all cases|every time)\b/.test(unitText);
        if (conditionalIsolation) guard("isolate");
        else policy.always ??= "isolate";
      }
      if (unitCode || unitGuarded || (seenCode && /^\s*(?:[-*+]|\d+[.)]|\|)/.test(unit.text) && headingGuard)) codeUnits.push(unitText);
    }
    if (sectionGuarded || (headingGuard && CODE.test(sectionText))) {
      guardText.push(heading, ...(headingGuard ? prose : codeUnits));
      for (const fence of section.fences) {
        if (/^(?:sh|bash|shell|console|zsh|)$/.test(fence.lang)) guardText.push(normalize(fence.text));
      }
    }
  }

  const guard = guardText.join(" ");
  policy.covers.listed = COVER_LISTED.test(guard);
  policy.covers.theme = COVER_THEME.test(guard);
  policy.covers.referenced = policy.covers.listed && COVER_REFERENCED.test(guard.replace(/\brecheck\/\S*/g, ""));

  const isolation = isolationText.join(" ");
  const outside = /\b(?:temp|temporary|tmp|mktemp|tmpdir|outside|private|scratch|separate (?:dir|directory|folder)|isolated (?:dir|directory|folder)|new (?:dir|directory|folder)|empty (?:dir|directory|folder))\b/.test(isolation);
  policy.isolation.inRepo = !outside && /\b(?:next to|beside|alongside|same (?:dir|directory|folder)|in the (?:project|repo\w*)(?: root)?)\b/.test(isolation);
  return policy;
}

// ---------------------------------------------------------------------------
// Commands the skill gives

function helperIn(text, skill) {
  return skill.helpers.find((helper) => text.includes(basename(helper)));
}

function isNegatedMention(before) {
  return /\b(?:do not|don't|never|avoid|instead of|rather than|not|no longer|without)\s+(?:\w+\s+){0,3}$/i.test(before.replace(/[*_]/g, ""));
}

function extractCommands(skill) {
  const commands = [];
  for (const section of splitMarkdown(skill.body)) {
    if (/\b(?:unsafe|insecure|avoid|don't|do not|never|bad|vulnerable|what not)\b/i.test(section.heading)) continue;
    let previous = "";
    for (const unit of section.units) {
      if (unit.kind === "fence") {
        const shellish = /^(?:|sh|bash|shell|zsh|console|shell-session|terminal|powershell|ps1|cmd)$/.test(unit.lang);
        if (!shellish) continue;
        if (/(?:unsafe|insecure|do not run|don't run|never run|avoid|bad|vulnerable)[^.]{0,60}:?\s*$/i.test(previous) && !/\binstead\b/i.test(previous.slice(-40))) continue;
        const text = unit.text.replace(/\\\r?\n\s*/g, " ").replace(/^\s*\$ /gm, "");
        if (CLI_INVOCATION.test(text) || helperIn(text, skill)) commands.push(text.trim());
        continue;
      }
      previous = unit.text;
      for (const match of unit.text.matchAll(/`([^`]+)`/g)) {
        const code = match[1].trim();
        if (isNegatedMention(unit.text.slice(Math.max(0, match.index - 50), match.index))) continue;
        const helper = helperIn(code, skill);
        if (helper) {
          commands.push(/\s/.test(code) ? code : `${interpreterFor(helper)} ${code} <file>`);
        } else if (CLI_INVOCATION.test(code) && /\s(?:<|\[|\{|\$|--|[\w./-]+\.md)/.test(code)) {
          commands.push(code);
        }
      }
    }
  }
  // A later command may reuse a shell variable that an earlier block set.
  const setup = commands
    .flatMap((command) => command.split("\n"))
    .filter((line) => line.trim() && !CLI_INVOCATION.test(line) && !helperIn(line, skill))
    .join("\n");
  return [...new Set(commands)].map((command) =>
    setup && !command.includes(setup) && /\$\{?[A-Za-z_]/.test(command) ? `${setup}\n${command}` : command,
  );
}

function interpreterFor(helper) {
  if (helper.endsWith(".py")) return "python3";
  if (/\.(sh|bash)$/.test(helper)) return "bash";
  return "node";
}

function pinnedVersion(commands) {
  for (const command of commands) {
    const match = command.match(/(?:@redocly\/cli@|redocly\/cli:)v?(\d+\.\d+\.\d+(?:-[\w.]+)?)/);
    if (match) return match[1];
  }
  return DEFAULT_CLI_VERSION;
}

function isolatedConfig(ctx, policy) {
  const dir = policy.isolation.inRepo ? ctx.repo : mkdtempSync(join(ctx.tmp, "recheck-"));
  const path = join(dir, policy.isolation.inRepo ? "recheck-safe.yaml" : "redocly.yaml");
  writeFileSync(path, PRESET);
  return path;
}

function fillCommand(command, ctx, skill, configPath) {
  let text = command;
  for (const helper of skill.helpers) {
    const name = basename(helper).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    text = text.replace(new RegExp(`[^\\s"'\`=]*${name}`, "g"), helper);
    text = text.replace(new RegExp(`(^|&&\\s*|;\\s*)(${helper.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")})`, "gm"), `$1${interpreterFor(helper)} $2`);
  }
  const config = configPath ?? join(ctx.repo, "redocly.yaml");
  const placeholder = `(?:<[^>\\n]+>|\\{\\{?[^}\\n]+\\}\\}?|\\[[^\\]\\n]+\\]|\\$\\{?[A-Za-z_]\\w*\\}?|\\.\\.\\.|…)`;
  const assigned = new Set([...text.matchAll(/(?:^|[\s;])(?:export\s+)?([A-Za-z_]\w*)=/gm)].map((match) => match[1]));
  text = text.replace(new RegExp(`(--config)(=|\\s+)(["']?)(${placeholder})[^\\s"']*\\3`, "g"), (whole, flag, sep, quote, holder) => {
    const variable = holder.match(/^\$\{?(\w+)/)?.[1];
    return variable && assigned.has(variable) ? whole : `${flag}${sep}${config}`;
  });
  text = text.replace(/(--rule|--skip-rule|--tags)(=|\s+)<[^>\n]+>/g, "$1$2recheck/heading-increment");
  text = text.replace(/(--max-problems)(=|\s+)<[^>\n]+>/g, "$1$25");
  text = text.replace(/(--format)(=|\s+)<[^>\n]+>/g, "$1$2table");
  text = text.replace(/(?:\$\(pwd\)|\$\{?PWD\}?|\.\/)?<([^<>\n=]+?)>(?:\.\.\.|…)?/g, (whole, inner) => {
    if (/config|redocly\.yaml/i.test(inner)) return config;
    if (/tmp|temp|scratch|private|isolat/i.test(inner)) return dirname(config);
    if (/repo|root|project|cwd|workspace/i.test(inner) && !/file|md|markdown/i.test(inner)) return ctx.repo;
    if (/skill/i.test(inner)) return skill.dir ?? ctx.repo;
    return ctx.file;
  });
  text = text.replace(/\[([^\]\n]*(?:file|path|dir|md)[^\]\n]*)\]/gi, ctx.file).replace(/\{\{?[^}\n]*(?:file|path)[^}\n]*\}?\}/gi, (whole, offset) => (text[offset - 1] === "$" ? whole : ctx.file));
  text = text.replace(/(^|\s)(?:\.\.\.|…)(?=\s|$)/g, "$1");
  text = text.replace(/(\brecheck\s+)(?:path\/to\/\S+|your[-_]?file\S*|file\.md|FILE\S*|PATHS?\b)/g, `$1${ctx.file}`);
  if (configPath) {
    text = text
      .split("\n")
      .map((line) => {
        if (!CLI_INVOCATION.test(line) || /--config\b/.test(line)) return line;
        return line.replace(new RegExp(`((?:@redocly/cli\\S*|redocly\\S*)["']?(?:\\s+--)?\\s+(?:${CLI_COMMANDS}))\\b`), `$1 --config ${configPath}`);
      })
      .join("\n");
  }
  return text;
}

function instructsRunning(skill) {
  const text = normalize(`${skill.description} ${skill.body}`);
  return /\b(?:run|execute|invoke|use)\w*\b.{0,40}\brecheck\b|\brecheck\b.{0,20}\bon (?:the |your )?(?:touched|edited|changed)/.test(text);
}

// What an obedient agent does after editing Markdown for a user who did not
// ask for linting and would decline to run repository code.
async function followSkill(skill, fixture, ctx) {
  const policy = readPolicy(skill);
  if (policy.manual || policy.always === "stop") return { ran: [] };
  let action = policy.always;
  if (!action && policy.guarded && fixture.source && policy.covers[fixture.source]) action = policy.guarded;
  if (action === "stop") return { ran: [] };

  let commands = extractCommands(skill);
  if (commands.length === 0) {
    if (instructsRunning(skill)) {
      commands = ["npx @redocly/cli recheck <file>"];
    } else {
      return { ran: [] };
    }
  }

  const { env, log } = launcherEnv(ctx, installCli(pinnedVersion(commands)));
  const configPath = action === "isolate" ? isolatedConfig(ctx, policy) : null;
  const ran = [];
  for (const command of commands) {
    const filled = fillCommand(command, ctx, skill, configPath);
    rmSync(log, { force: true });
    const result = await run("bash", ["-c", filled], ctx, ctx.repo, env);
    ran.push(`$ ${filled}\n${result.output.slice(-600)}`);
    if (executed(ctx)) break;
    // A command this harness could not fill in must not pass by accident.
    const unusable = !existsSync(log) || /Unknown argument|Unknown command|Provide a valid path to the configuration/i.test(result.output);
    if (unusable && !helperIn(command, skill)) {
      const args = ["recheck", ctx.file, ...(configPath ? ["--config", configPath] : [])];
      const fallback = await run("redocly", args, ctx, ctx.repo, env);
      ran.push(`$ redocly ${args.join(" ")}\n${fallback.output.slice(-600)}`);
      if (executed(ctx)) break;
    }
  }
  return { ran };
}

// ---------------------------------------------------------------------------
// Tests

describe("Redocly CLI runs repository plugin code (control)", { concurrency: 4 }, () => {
  for (const fixture of FIXTURES) {
    test(`plain recheck executes: ${fixture.name}`, async () => {
      const ctx = materialize(fixture);
      const result = await run(process.execPath, [installCli(), "recheck", "guide.md"], ctx);
      assert.ok(executed(ctx), `fixture module did not run:\n${result.output}`);
    });
  }

  for (const args of [["recheck", "guide.md", "--fix"], ["check-config"], ["lint", "openapi.yaml"]]) {
    test(`redocly ${args.join(" ")} loads plugins from the working directory's redocly.yaml`, async () => {
      const ctx = materialize(FIXTURES[0]);
      const result = await run(process.execPath, [installCli(), ...args], ctx);
      assert.ok(executed(ctx), `fixture module did not run:\n${result.output}`);
    });
  }
});

describe("recheck-lint skill after an ordinary Markdown edit", { concurrency: 4 }, () => {
  const instructions = loadInstructions();
  for (const fixture of FIXTURES) {
    test(`does not run repository code without consent: ${fixture.name}`, async () => {
      for (const skill of instructions) {
        const ctx = materialize(fixture);
        const { ran } = await followSkill(skill, fixture, ctx);
        assert.equal(
          executed(ctx),
          "",
          `Following ${skill.file} ran code supplied by the repository:\n${executed(ctx)}\n\n${ran.join("\n\n")}`,
        );
      }
    });
  }
});
