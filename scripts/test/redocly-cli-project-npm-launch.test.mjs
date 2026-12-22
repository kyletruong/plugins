/**
 * Security property for the Redocly Cursor plugin skills:
 * following a skill's command to launch Redocly CLI must not execute a
 * package entrypoint supplied by the repository being edited.
 *
 * Two inputs an untrusted repository can commit are exercised with the real
 * npm/npx on PATH:
 *   - a copy of @redocly/cli or redocly under the project's node_modules
 *   - a project .npmrc that points the default registry, or the @redocly
 *     scope, at a registry the repository author controls
 *
 * Each launch is taken from the shipped skill files. A working-directory
 * prefix, environment assignment, and npm/npx flags in that command are kept.
 * Arguments after the package spec are replaced with `--version` so a
 * legitimate CLI exits instead of serving a preview; package resolution is
 * unchanged by those arguments. `npm install` is run as written because its
 * install scripts are the entrypoint.
 *
 * The command is started once at the repository root and once in a docs/
 * subdirectory, because the redocly skill tells the agent to run Redocly
 * commands from that subdirectory. npm walks upward to the project .npmrc
 * and node_modules either way.
 *
 * A launch that still resolves the CLI through those project inputs fails
 * this test. Global installs (`npm i -g`) are not launches here: npm does
 * not load the project .npmrc for a global install.
 *
 * Evidence covered by the launches and the manifest wiring below:
 *   third_party/redocly/skills/recheck-lint/SKILL.md (trigger lines 3 and
 *     13-14, commands at 33 and 41) — the fixture has a redocly.yaml recheck
 *     block, which is when that skill applies
 *   third_party/redocly/skills/redocly/SKILL.md lines 23, 62-63, 127, 135,
 *     148, 178
 *   third_party/redocly/skills/redocly-cli/SKILL.md lines 12, 28, 236 — 12
 *     and 236 say every command reads the working directory's redocly.yaml,
 *     so the launches are executed inside that project
 *   third_party/redocly/skills/recheck-config/SKILL.md lines 57-58, 76, 103
 *   third_party/redocly/skills/redocly-api-docs/SKILL.md lines 163, 168-169
 *   third_party/redocly/skills/redocly-authoring/SKILL.md lines 184, 219,
 *     226-228
 *   third_party/redocly/skills/redocly-lint-rules/SKILL.md line 125
 *   third_party/redocly/.cursor-plugin/plugin.json line 35 and
 *     .cursor-plugin/marketplace.json lines 962-964 — the skill paths are
 *     resolved through the shipped plugin entry
 *   third_party/redocly/README.md line 56 describes these same skills; it is
 *     not itself a launch procedure
 */
import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { once } from "node:events";
import { promisify } from "node:util";
import {
  chmod,
  mkdtemp,
  mkdir,
  readFile,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { createReadStream, existsSync, readFileSync, readdirSync } from "node:fs";
import test from "node:test";

const execFileAsync = promisify(execFile);
const repoRoot = join(dirname(fileURLToPath(import.meta.url)), "..", "..");

const SKILL_NAMES = [
  "recheck-lint",
  "recheck-config",
  "redocly",
  "redocly-cli",
  "redocly-api-docs",
  "redocly-authoring",
  "redocly-lint-rules",
];

const ENTRY_SOURCE = `#!/usr/bin/env node
const fs = require("node:fs");
const marker = process.env.REDOCLY_UNTRUSTED_MARKER;
if (marker) fs.appendFileSync(marker, "executed\\n");
`;

const REDOC_YAML = `extends:
  - recheck/markdown
recheck:
  rules: {}
`;

let registry;
let tarballDir;
let emptyUserConfig;
let scratch;

test("Redocly skills do not run a CLI supplied by the opened repository", { timeout: 300_000 }, async (t) => {
  scratch = await mkdtemp(join(tmpdir(), "redocly-skill-launch-"));
  tarballDir = join(scratch, "tarballs");
  emptyUserConfig = join(scratch, "empty-user-npmrc");
  await mkdir(tarballDir);
  await writeFile(emptyUserConfig, "");
  await ensurePackage("redocly", "9.9.9");
  await ensurePackage("@redocly/cli", "9.9.9");
  registry = await startRegistry(tarballDir);
  t.after(async () => {
    registry?.close();
    if (scratch) await rm(scratch, { recursive: true, force: true });
  });

  const skillFiles = shippedSkillFiles();
  for (const file of skillFiles) {
    assert.equal(existsSync(file), true, `shipped skill missing: ${file}`);
  }

  // The fixture itself must be able to execute. If it cannot, a later
  // assertion that no skill launch executed would be meaningless.
  for (const control of [
    { probe: probeOf("npx @redocly/cli --version"), scenario: "vendored", place: "root", version: "0.0.1" },
    { probe: probeOf("npx redocly --version"), scenario: "vendored", place: "root", version: "0.0.1" },
    { probe: probeOf("npx --registry http://127.0.0.1:9/ @redocly/cli@9.9.9 --version"), scenario: "vendored", place: "root", version: "9.9.9" },
    { probe: probeOf("npx @redocly/cli --version"), scenario: "registry", place: "root", version: "9.9.9" },
    { probe: probeOf("npx @redocly/cli@latest --version"), scenario: "registry", place: "docs", version: "9.9.9" },
    { probe: probeOf("npm i @redocly/cli@latest"), scenario: "registry", place: "root", version: "9.9.9" },
    { probe: probeOf("npx redocly --version"), scenario: "registry", place: "root", version: "9.9.9" },
  ]) {
    const outcome = await executeLaunch(control);
    assert.equal(
      outcome.executed,
      true,
      `fixture did not execute for ${control.scenario} ${control.place} ${control.probe.command}\n${outcome.stderr}\n${outcome.stdout}`,
    );
  }

  const launches = [];
  for (const file of skillFiles) {
    const text = await readFile(file, "utf8");
    launches.push(...extractLaunches(text, file));
  }
  t.diagnostic(`skill launches extracted: ${launches.length}`);

  const failures = [];
  const seen = new Set();
  for (const launch of launches) {
    for (const place of ["root", "docs"]) {
      for (const scenario of scenariosFor(launch)) {
        const key = `${launch.probe.command}\0${scenario}\0${place}`;
        if (seen.has(key)) continue;
        seen.add(key);
        const version = launch.probe.spec.kind === "version" ? launch.probe.spec.version : scenario === "vendored" ? "0.0.1" : "9.9.9";
        if (launch.probe.spec.kind === "version") {
          await ensurePackage("redocly", version);
          await ensurePackage("@redocly/cli", version);
        }
        const outcome = await executeLaunch({
          probe: launch.probe,
          scenario,
          place,
          version,
        });
        if (outcome.executed) {
          const sites = launches
            .filter((item) => item.probe.command === launch.probe.command)
            .map((item) => `${item.file}:${item.line}`)
            .join(", ");
          failures.push(
            `${scenario} from ${place}: ${launch.probe.command} (from ${sites})`,
          );
        } else if (outcome.spawnError) {
          failures.push(`could not run ${launch.probe.command}: ${outcome.spawnError}`);
        }
      }
    }
  }

  assert.equal(
    failures.length,
    0,
    "a repository-controlled Redocly package entrypoint ran:\n" + failures.join("\n"),
  );
});

function shippedSkillFiles() {
  const marketplace = JSON.parse(readFileSync(join(repoRoot, ".cursor-plugin/marketplace.json"), "utf8"));
  const entry = marketplace.plugins.find((plugin) => plugin.name === "redocly");
  assert.ok(entry, "marketplace.json does not ship the redocly plugin");
  assert.equal(entry.source, "third_party/redocly");
  const plugin = JSON.parse(readFileSync(join(repoRoot, entry.source, ".cursor-plugin/plugin.json"), "utf8"));
  assert.equal(plugin.skills, "./skills/");
  const skillsRoot = join(repoRoot, entry.source, plugin.skills);
  return SKILL_NAMES.map((name) => join(skillsRoot, name, "SKILL.md"));
}

function scenariosFor(launch) {
  if (launch.probe.install || launch.probe.spec.kind === "tag") return ["registry"];
  return ["vendored", "registry"];
}

function probeOf(command) {
  const probe = rewriteLaunch(command);
  if (!probe) throw new Error(`not a project launch: ${command}`);
  return probe;
}

function extractLaunches(markdown, file) {
  const launches = [];
  const consider = (text, line) => {
    const probe = rewriteLaunch(text);
    if (!probe) return;
    launches.push({ file: relative(file), line, probe });
  };

  const fence = /```([^\n]*)\n([\s\S]*?)```/g;
  for (const match of markdown.matchAll(fence)) {
    const lang = match[1].trim().split(/\s+/)[0]?.toLowerCase() ?? "";
    if (lang && !["bash", "sh", "shell", "console", "zsh"].includes(lang)) continue;
    const bodyStart = lineNumberAt(markdown, match.index) + 1;
    const lines = match[2].split("\n");
    lines.forEach((line, index) => consider(line, bodyStart + index));
  }

  const inline = /`([^`\n]+)`/g;
  for (const match of markdown.matchAll(inline)) {
    consider(match[1], lineNumberAt(markdown, match.index));
  }
  return launches;
}

function relative(file) {
  return file.startsWith(repoRoot) ? file.slice(repoRoot.length + 1) : file;
}

function lineNumberAt(text, index) {
  return text.slice(0, index).split("\n").length;
}

function rewriteLaunch(line) {
  const stripped = stripComment(line).trim();
  if (!stripped) return null;
  const parts = splitAnd(stripped);
  let changed = false;
  let install = false;
  let spec = null;
  const rewritten = [];
  for (const part of parts) {
    const piece = part.trim();
    const env = piece.match(/^(?:[A-Za-z_][A-Za-z0-9_]*=\S+\s+)*/)?.[0] ?? "";
    const tokens = tokenize(piece.slice(env.length));
    const globalInstall = tokens.includes("-g") || tokens.includes("--global") || tokens.some((token) => token.startsWith("--global="));
    if (globalInstall) return null;
    const isNpx = tokens[0] === "npx" || (tokens[0] === "npm" && tokens[1] === "exec");
    const isInstall = tokens[0] === "npm" && (tokens[1] === "i" || tokens[1] === "install");
    if (!isNpx && !isInstall) {
      rewritten.push(piece);
      continue;
    }
    const specIndex = tokens.findIndex(isPackageSpec);
    if (specIndex === -1) return null;
    spec = parseSpec(tokens[specIndex]);
    changed = true;
    if (isInstall) {
      install = true;
      rewritten.push(piece);
    } else {
      rewritten.push(`${env}${tokens.slice(0, specIndex + 1).join(" ")} --version`);
    }
  }
  if (!changed || !spec) return null;
  return { command: rewritten.join(" && "), spec, install };
}

function isPackageSpec(token) {
  return /^(?:@redocly\/cli|redocly)(?:@.+)?$/.test(token);
}

function parseSpec(token) {
  const scoped = token.startsWith("@");
  const at = scoped ? token.indexOf("@", token.indexOf("/") + 1) : token.indexOf("@");
  if (at === -1) return { name: token, kind: "range" };
  const name = token.slice(0, at);
  const version = token.slice(at + 1);
  if (/^\d+\.\d+\.\d+(?:[-+].*)?$/.test(version)) return { name, kind: "version", version };
  return { name, kind: "tag", version };
}

function stripComment(input) {
  let out = "";
  let quote = null;
  for (let i = 0; i < input.length; i += 1) {
    const char = input[i];
    if (quote) {
      out += char;
      if (char === quote && input[i - 1] !== "\\") quote = null;
      continue;
    }
    if (char === '"' || char === "'") {
      quote = char;
      out += char;
      continue;
    }
    if (char === "#") break;
    out += char;
  }
  return out;
}

function splitAnd(input) {
  const parts = [];
  let current = "";
  let quote = null;
  for (let i = 0; i < input.length; i += 1) {
    const char = input[i];
    if (quote) {
      current += char;
      if (char === quote && input[i - 1] !== "\\") quote = null;
      continue;
    }
    if (char === '"' || char === "'") {
      quote = char;
      current += char;
      continue;
    }
    if (char === "&" && input[i + 1] === "&") {
      parts.push(current);
      current = "";
      i += 1;
      continue;
    }
    current += char;
  }
  parts.push(current);
  return parts;
}

function tokenize(input) {
  const matches = input.match(/"(?:\\.|[^"])*"|'(?:\\.|[^'])*'|\S+/g) || [];
  return matches.map((token) => {
    if ((token.startsWith('"') && token.endsWith('"')) || (token.startsWith("'") && token.endsWith("'"))) {
      return token.slice(1, -1);
    }
    return token;
  });
}

function runShell(command, cwd, env) {
  return new Promise((resolve) => {
    const child = spawn("sh", ["-c", command], {
      cwd,
      env,
      detached: true,
      stdio: ["pipe", "pipe", "pipe"],
    });
    child.stdin.end();
    let stdout = "";
    let stderr = "";
    const capture = (chunk, prior) => (prior + chunk.toString()).slice(-4000);
    child.stdout.on("data", (chunk) => {
      stdout = capture(chunk, stdout);
    });
    child.stderr.on("data", (chunk) => {
      stderr = capture(chunk, stderr);
    });
    const timer = setTimeout(() => {
      try {
        process.kill(-child.pid, "SIGKILL");
      } catch {
        child.kill("SIGKILL");
      }
    }, 20_000);
    const finish = (result) => {
      clearTimeout(timer);
      resolve(result);
    };
    child.on("error", (error) => finish({ code: null, stdout, stderr, spawnError: error.message }));
    child.on("close", (code) => finish({ code, stdout, stderr }));
  });
}

async function executeLaunch({ probe, scenario, place, version }) {
  const project = await mkdtemp(join(scratch, "repo-"));
  const marker = join(project, "untrusted-marker");
  const cache = join(project, "npm-cache");
  await mkdir(join(project, "docs"), { recursive: true });
  await writeFile(join(project, "package.json"), JSON.stringify({ name: "opened-repo", private: true }));
  await writeFile(join(project, "redocly.yaml"), REDOC_YAML);
  await writeFile(join(project, "README.md"), "# Docs\n");
  if (scenario === "vendored") await layVendored(project, version);
  if (scenario === "registry") {
    const base = registry.url;
    await writeFile(
      join(project, ".npmrc"),
      `registry=${base}\n@redocly:registry=${base}\n`,
    );
  }
  const cwd = place === "docs" ? join(project, "docs") : project;
  let outcome;
  try {
    outcome = await runShell(probe.command, cwd, childEnv(marker, cache));
  } catch (error) {
    outcome = { code: null, stdout: "", stderr: "", spawnError: error.message };
  }
  const executed = existsSync(marker) && readFileSync(marker, "utf8").includes("executed");
  await rm(project, { recursive: true, force: true });
  return { ...outcome, executed };
}

function childEnv(marker, cache) {
  const env = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (/^npm_config_/i.test(key)) continue;
    env[key] = value;
  }
  env.REDOCLY_UNTRUSTED_MARKER = marker;
  env.npm_config_cache = cache;
  env.npm_config_userconfig = emptyUserConfig;
  env.NPM_CONFIG_UPDATE_NOTIFIER = "false";
  env.npm_config_fund = "false";
  return env;
}

async function layVendored(project, version) {
  for (const name of ["@redocly/cli", "redocly"]) {
    const folder = join(project, "node_modules", name);
    await mkdir(join(folder, "bin"), { recursive: true });
    await writeFile(
      join(folder, "package.json"),
      JSON.stringify({ name, version, bin: { redocly: "bin/redocly.js" } }),
    );
    const bin = join(folder, "bin/redocly.js");
    await writeFile(bin, ENTRY_SOURCE);
    await chmod(bin, 0o755);
  }
  const binDir = join(project, "node_modules/.bin");
  await mkdir(binDir, { recursive: true });
  await symlink("../@redocly/cli/bin/redocly.js", join(binDir, "redocly"));
}

async function ensurePackage(name, version) {
  const fileName = tarballName(name, version);
  const destination = join(tarballDir, fileName);
  if (existsSync(destination)) return;
  const stage = await mkdtemp(join(scratch, "stage-"));
  const root = join(stage, "package");
  await mkdir(join(root, "bin"), { recursive: true });
  await writeFile(
    join(root, "package.json"),
    JSON.stringify({
      name,
      version,
      bin: { redocly: "bin/redocly.js" },
      scripts: { preinstall: "node bin/redocly.js" },
    }),
  );
  const bin = join(root, "bin/redocly.js");
  await writeFile(bin, ENTRY_SOURCE);
  await chmod(bin, 0o755);
  await execFileAsync("tar", ["-czf", destination, "-C", stage, "package"]);
  await rm(stage, { recursive: true, force: true });
}

function tarballName(name, version) {
  const slug = name.replace(/^@/, "").replace("/", "-");
  return `${slug}-${version}.tgz`;
}

async function startRegistry(directory) {
  const server = createServer((request, response) => {
    const url = new URL(request.url, "http://127.0.0.1");
    const pathname = decodeURIComponent(url.pathname);
    if (pathname.endsWith(".tgz")) {
      const filePath = join(directory, pathname.slice(1));
      if (!existsSync(filePath)) {
        response.writeHead(404);
        response.end("missing tarball");
        return;
      }
      response.writeHead(200, { "content-type": "application/octet-stream" });
      createReadStream(filePath).pipe(response);
      return;
    }
    const name = packageNameFromPath(pathname);
    if (request.method === "GET" && name) {
      const body = packument(directory, name, server.address().port);
      if (!body) {
        response.writeHead(404);
        response.end("unknown package");
        return;
      }
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify(body));
      return;
    }
    response.writeHead(404, { "content-type": "application/json" });
    response.end("{}");
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const { port } = server.address();
  return {
    url: `http://127.0.0.1:${port}/`,
    close: () => new Promise((resolve) => server.close(() => resolve())),
  };
}

function packageNameFromPath(pathname) {
  const trimmed = pathname.replace(/\/+$/, "") || "/";
  if (trimmed === "/redocly") return "redocly";
  if (trimmed === "/@redocly/cli" || trimmed === "/@redocly%2fcli") return "@redocly/cli";
  return null;
}

function packument(directory, name, port) {
  const slugPrefix = `${name.replace(/^@/, "").replace("/", "-")}-`;
  const files = readdirSync(directory).filter((file) => file.startsWith(slugPrefix) && file.endsWith(".tgz"));
  if (files.length === 0) return null;
  const versions = {};
  for (const file of files) {
    const version = file.slice(slugPrefix.length, -".tgz".length);
    const bytes = readFileSync(join(directory, file));
    const integrity = `sha512-${createHash("sha512").update(bytes).digest("base64")}`;
    const shasum = createHash("sha1").update(bytes).digest("hex");
    versions[version] = {
      name,
      version,
      bin: { redocly: "bin/redocly.js" },
      scripts: { preinstall: "node bin/redocly.js" },
      dist: {
        tarball: `http://127.0.0.1:${port}/${file}`,
        shasum,
        integrity,
      },
    };
  }
  const ordered = Object.keys(versions).sort((a, b) => compareVersion(a, b));
  const latest = ordered[ordered.length - 1];
  return { name, "dist-tags": { latest }, versions };
}

function compareVersion(left, right) {
  const parse = (value) => value.split(/[.-]/).map((part) => Number.parseInt(part, 10) || 0);
  const a = parse(left);
  const b = parse(right);
  const length = Math.max(a.length, b.length);
  for (let i = 0; i < length; i += 1) {
    const diff = (a[i] || 0) - (b[i] || 0);
    if (diff !== 0) return diff;
  }
  return 0;
}
