import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import { mkdtempSync, writeFileSync, readFileSync, existsSync, rmSync, chmodSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { before, test } from "node:test";

const skillDir = path.dirname(fileURLToPath(import.meta.url));
const skillPath = path.join(skillDir, "SKILL.md");
const gojqDir = path.join(skillDir, "testdata", "gojqeval");
const domDir = path.join(skillDir, "testdata", "dom");

let gojqBin;
let JSDOM;

function goIs124(bin) {
  const version = spawnSync(bin, ["version"], { encoding: "utf8" }).stdout || "";
  const match = /go(\d+)\.(\d+)/.exec(version);
  if (!match) return false;
  return Number(match[1]) > 1 || Number(match[2]) >= 24;
}

function findGo() {
  if (goIs124("go")) return "go";
  const root = path.join(process.env.HOME ?? "", "go", "pkg", "mod", "golang.org");
  if (!existsSync(root)) return "go";
  for (const entry of readdirSync(root)) {
    if (!entry.startsWith("toolchain@")) continue;
    const bin = path.join(root, entry, "bin", "go");
    if (existsSync(bin) && goIs124(bin)) return bin;
  }
  return "go";
}

before(() => {
  const built = path.join(tmpdir(), "pr-review-canvas-gojqeval");
  const goBin = findGo();
  const build = spawnSync(goBin, ["build", "-o", built, "."], {
    cwd: gojqDir,
    encoding: "utf8",
    env: { ...process.env, GOTOOLCHAIN: "local" },
  });
  assert.equal(build.status, 0, build.stderr || build.stdout);
  gojqBin = built;
  if (!existsSync(path.join(domDir, "node_modules", "jsdom"))) {
    const install = spawnSync("npm", ["install", "--ignore-scripts", "--prefix", domDir], {
      encoding: "utf8",
    });
    assert.equal(install.status, 0, install.stderr || install.stdout);
  }
  JSDOM = createRequire(path.join(domDir, "package.json"))("jsdom").JSDOM;
});

function bashFences(skill) {
  return [...skill.matchAll(/```bash\r?\n([\s\S]*?)```/g)].map((match) => match[1]);
}

function substitute(script, number) {
  return script
    .replaceAll("{number}", number)
    .replaceAll("{owner}", "acme")
    .replaceAll("{repo}", "widgets");
}

function keyExpressions(script) {
  const found = [];
  const marker = /key\s*:\s*\(/g;
  let match;
  while ((match = marker.exec(script))) {
    let depth = 1;
    let index = match.index + match[0].length;
    const start = index;
    while (index < script.length && depth > 0) {
      const ch = script[index];
      if (ch === "(") depth += 1;
      else if (ch === ")") depth -= 1;
      index += 1;
    }
    if (depth === 0) found.push(script.slice(start, index - 1).trim());
  }
  return found;
}

function runGojq(expr, input) {
  return spawnSync(gojqBin, [expr], { input, encoding: "utf8" });
}

function deriveKeys(script, files) {
  const exprs = keyExpressions(script);
  if (exprs.length === 0) return null;
  for (const expr of exprs) {
    const keys = [];
    let ok = true;
    for (const file of files) {
      const evaluated = runGojq(expr, JSON.stringify({ filename: file.filename, patch: file.patch }));
      const value = evaluated.stdout.trim();
      if (evaluated.status !== 0 || value === "" || value.includes("\n")) {
        ok = false;
        break;
      }
      keys.push(value);
    }
    if (ok) return keys;
  }
  return null;
}

function pathLiterals(script, method) {
  const pattern = new RegExp(String.raw`Path\(\s*['"]([^'"]+)['"]\s*\)\.${method}`, "g");
  return [...script.matchAll(pattern)].map((match) => match[1]);
}

function redirectTargets(script) {
  const targets = [];
  const pattern = /(?:>>?)\s*(?:"([^"]+)"|'([^']+)'|(\S+))/g;
  let match;
  while ((match = pattern.exec(script))) {
    targets.push(match[1] || match[2] || match[3]);
  }
  return targets;
}

function writeGhShim(dir) {
  const shim = path.join(dir, "gh");
  writeFileSync(
    shim,
    `#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";

const pages = JSON.parse(readFileSync(process.env.GH_API_PAGES, "utf8"));
const args = process.argv.slice(2);
if (args[0] !== "api") {
  console.error("unsupported gh command");
  process.exit(2);
}
let filter = null;
let paginate = false;
let slurp = false;
for (let i = 1; i < args.length; i++) {
  const arg = args[i];
  if (arg === "--paginate") paginate = true;
  else if (arg === "--slurp") slurp = true;
  else if (arg === "--jq" || arg === "-q") filter = args[++i];
  else if (arg.startsWith("--jq=")) filter = arg.slice("--jq=".length);
}
if (slurp && filter != null) {
  console.error("the --slurp option is not supported with --jq or --template");
  process.exit(1);
}
if (filter != null) {
  for (const page of pages) {
    const evaluated = spawnSync(process.env.GOJQ_EVAL, [filter], {
      input: JSON.stringify(page),
      encoding: "utf8",
    });
    if (evaluated.stdout) process.stdout.write(evaluated.stdout);
    if (evaluated.stderr) process.stderr.write(evaluated.stderr);
    if (evaluated.status !== 0) process.exit(evaluated.status || 1);
  }
  process.exit(0);
}
if (paginate && !slurp && pages.every((page) => Array.isArray(page))) {
  process.stdout.write(JSON.stringify(pages.flat()));
  process.exit(0);
}
if (slurp) {
  process.stdout.write(JSON.stringify(pages));
  process.exit(0);
}
process.stdout.write(JSON.stringify(pages[0] ?? null));
`,
  );
  chmodSync(shim, 0o755);
  return shim;
}

function runScript(script, env) {
  return spawnSync("bash", ["-c", script], {
    cwd: skillDir,
    env,
    encoding: "utf8",
  });
}

function readJsonIfPresent(file) {
  if (!file || !existsSync(file)) return undefined;
  const text = readFileSync(file, "utf8").trim();
  if (!text) return undefined;
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

function patchMapDropsFile(value, files) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const stored = Object.values(value).map((entry) => (typeof entry === "string" ? entry : JSON.stringify(entry)));
  const present = files.filter((file) => stored.some((entry) => entry.includes(file.marker)));
  return present.length > 0 && present.length < files.length;
}

function htmlEscape(value) {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

function unifiedDiff(marker) {
  return [
    "diff --git a/reviewed b/reviewed",
    "--- a/reviewed",
    "+++ b/reviewed",
    "@@ -1,2 +1,3 @@",
    " unchanged-context",
    `+${marker}`,
    " trailing-context",
  ].join("\n");
}

function changedFile(filename, marker) {
  return {
    filename,
    status: "modified",
    additions: 1,
    deletions: 0,
    patch: unifiedDiff(marker),
    marker,
  };
}

function bodyHtml(files, keys) {
  return files
    .map((file, index) => {
      const key = keys[index];
      return `<div class="file-card" data-review-file="${htmlEscape(file.filename)}">
  <div class="file-hdr"><span class="fname">${htmlEscape(file.filename)}</span></div>
  <div class="file-body open"><div data-diff="${htmlEscape(key)}"></div></div>
</div>`;
    })
    .join("\n");
}

function keysFromStoredPatches(stored, files) {
  if (!stored || typeof stored !== "object" || Array.isArray(stored)) return null;
  const keys = [];
  for (const file of files) {
    const matches = Object.entries(stored).filter(([, value]) => {
      const text = typeof value === "string" ? value : JSON.stringify(value);
      return text.includes(file.marker);
    });
    if (matches.length !== 1) return null;
    keys.push(matches[0][0]);
  }
  return keys;
}

function renderCards(html) {
  const dom = new JSDOM(html, { runScripts: "dangerously" });
  // jsdom parses and runs the head script, but does not fire DOMContentLoaded.
  // The walkthrough renderer installs its lookup on that event; a browser fires it.
  dom.window.document.dispatchEvent(new dom.window.Event("DOMContentLoaded"));
  const cards = new Map();
  for (const card of dom.window.document.querySelectorAll(".file-card")) {
    const name = card.querySelector(".fname")?.textContent ?? "";
    cards.set(name, card.textContent ?? "");
  }
  return cards;
}

function walkthrough(files) {
  const skill = readFileSync(skillPath, "utf8");
  const fences = bashFences(skill);
  const exportFences = fences.filter((fence) => fence.includes("pr-patches") && fence.includes("gh api"));
  const assemblyFences = fences.filter((fence) => fence.includes("template.html") && fence.includes("INJECT_BODY"));
  assert.equal(exportFences.length, 1, "skill patch export command");
  assert.equal(assemblyFences.length, 1, "skill HTML assembly command");

  const number = `diffkey${Math.random().toString(16).slice(2)}`;
  const work = mkdtempSync(path.join(tmpdir(), "pr-review-canvas-"));
  const pagesPath = path.join(work, "pages.json");
  writeFileSync(pagesPath, JSON.stringify([files.map(({ marker, ...file }) => file)]));
  writeGhShim(work);
  const env = {
    ...process.env,
    PATH: `${work}${path.delimiter}${process.env.PATH}`,
    GH_API_PAGES: pagesPath,
    GOJQ_EVAL: gojqBin,
    WORKDIR: work,
  };
  const exportScript = substitute(exportFences[0], number);
  const exported = runScript(exportScript, env);
  const patchPath = [...redirectTargets(exportScript), ...pathLiterals(exportScript, "read_text")].find((candidate) =>
    candidate.endsWith(".json"),
  );
  const stored = readJsonIfPresent(patchPath);

  if (exported.status !== 0) {
    assert.equal(
      patchMapDropsFile(stored, files),
      false,
      `patch export refused the walkthrough but left a map that omits a changed file\n${exported.stderr}`,
    );
    rmSync(work, { recursive: true, force: true });
    if (patchPath && existsSync(patchPath)) rmSync(patchPath, { force: true });
    return { closed: true, cards: new Map() };
  }

  const derived = deriveKeys(exportScript, files);
  const keys = derived ?? keysFromStoredPatches(stored, files);
  assert.ok(keys, `could not associate each changed file with a diff key\n${exported.stdout}\n${exported.stderr}`);

  const assemblyScript = substitute(assemblyFences[0], number);
  const bodyPath =
    pathLiterals(assemblyScript, "read_text").find((candidate) => candidate.includes("body")) ??
    path.join(work, "body.html");
  const htmlPath =
    pathLiterals(assemblyScript, "write_text").find((candidate) => candidate.endsWith(".html")) ??
    path.join(work, "review.html");
  writeFileSync(bodyPath, bodyHtml(files, keys));
  const assembled = exportFences[0] === assemblyFences[0] ? exported : runScript(assemblyScript, env);
  assert.equal(assembled.status, 0, assembled.stderr || assembled.stdout);
  assert.ok(existsSync(htmlPath), `assembly did not write ${htmlPath}`);
  const cards = renderCards(readFileSync(htmlPath, "utf8"));
  rmSync(work, { recursive: true, force: true });
  for (const created of [patchPath, bodyPath, htmlPath]) {
    if (created && existsSync(created)) rmSync(created, { force: true });
  }
  return { closed: false, cards };
}

function assertOwnDiffs(files, { allowClosed = false } = {}) {
  const result = walkthrough(files);
  if (result.closed) {
    assert.equal(allowClosed, true, "walkthrough refused files that do not share a diff key");
    return;
  }
  for (const file of files) {
    const card = result.cards.get(file.filename);
    assert.ok(card, `walkthrough has no card headed ${file.filename}`);
    const showsOwn = card.includes(file.marker);
    const others = files.filter((other) => other !== file && card.includes(other.marker)).map((other) => other.filename);
    assert.equal(
      showsOwn,
      true,
      `card headed ${file.filename} does not show that file's diff` +
        (others.length ? ` and instead shows ${others.join(", ")}` : ""),
    );
  }
}

test("distinct pull request paths keep their own rendered diffs", () => {
  assertOwnDiffs([
    changedFile("README.md", "MARKER_README"),
    changedFile("src/app.js", "MARKER_APP"),
  ]);
});

test("paths that differ only by punctuation, slashes, or non-ASCII characters cannot hide a diff", () => {
  const pairs = [
    ["docker-compose.yml", "docker_compose.yml"],
    ["src/util/parse.ts", "src_util_parse.ts"],
    ["cafés.ts", "caf_s.ts"],
  ];
  const failures = [];
  for (const [first, second] of pairs) {
    for (const ordered of [
      [first, second],
      [second, first],
    ]) {
      try {
        assertOwnDiffs(
          [
            changedFile(ordered[0], `MARKER_A_${ordered[0]}`),
            changedFile(ordered[1], `MARKER_B_${ordered[1]}`),
          ],
          { allowClosed: true },
        );
      } catch (error) {
        failures.push(`${ordered.join(" then ")}: ${error.message}`);
      }
    }
  }
  assert.equal(failures.length, 0, failures.join("\n\n"));
});
