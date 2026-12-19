import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { randomInt } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, test } from "node:test";
import { fileURLToPath } from "node:url";

const skillDir = path.dirname(fileURLToPath(import.meta.url));
const skillMd = readFileSync(path.join(skillDir, "SKILL.md"), "utf8");
const VERIFY_MARKER = "VERIFY_THIS_PRIVATE_ARTIFACT";
const UI_MARKER = "CONTROL_UI_PRIVATE_ARTIFACT";
const OTHER_MARKER = "OTHER_PRIVATE_PR_PATCH";

// Pull-request fields are written into the walkthrough the way the skill's
// body instructions describe (header, summary, file name, review note), with
// no extra escaping. Patch text goes through the skill's jq filter and the
// assembly program. The page must still show the patch, and none of those
// fields may run as script, rewrite the diff, or read other temp-directory
// artifacts the kit writes.
describe("pr-review-canvas walkthrough", { concurrency: 1, timeout: 60000 }, () => {
  test("pull request title markup cannot run, rewrite the diff, or read another review patch", async () => {
    const id = reviewId();
    const urls = artifactUrls(id);
    const title = imgPayload("title", { other: urls.other });
    assert.ok(title.length < 256, `title payload is longer than a pull request title can store (${title.length})`);
    const outcome = await walkthrough({
      id,
      urls,
      fields: { title },
      patch: safePatch(id),
    });
    expectSafe(outcome, { other: OTHER_MARKER, safe: safeLine(id) });
  });

  test("head branch markup cannot run, rewrite the diff, or read temp review artifacts", async () => {
    const id = reviewId();
    const urls = artifactUrls(id);
    const head = branchPayload("branch", urls);
    assertRefAccepted(head);
    const outcome = await walkthrough({
      id,
      urls,
      fields: { head },
      patch: safePatch(id),
    });
    expectSafe(outcome, markers(id));
  });

  test("changed file name markup cannot run, rewrite the diff, or read temp review artifacts", async () => {
    const id = reviewId();
    const urls = artifactUrls(id);
    const filename = `src/${branchPayload("file", urls)}.ts`;
    assertGitStoresPath(filename);
    const outcome = await walkthrough({
      id,
      urls,
      fields: { filename },
      patch: safePatch(id),
    });
    expectSafe(outcome, markers(id));
  });

  test("review comment markup cannot run, rewrite the diff, or read temp review artifacts", async () => {
    const id = reviewId();
    const urls = artifactUrls(id);
    const outcome = await walkthrough({
      id,
      urls,
      fields: { comment: imgPayload("comment", urls) },
      patch: safePatch(id),
    });
    expectSafe(outcome, markers(id));
  });

  test("pull request body markup cannot run, rewrite the diff, or read temp review artifacts", async () => {
    const id = reviewId();
    const urls = artifactUrls(id);
    const outcome = await walkthrough({
      id,
      urls,
      fields: { summary: imgPayload("body", urls) },
      patch: safePatch(id),
    });
    expectSafe(outcome, markers(id));
  });

  test("patch text markup cannot run or break out of the diff payload", async () => {
    const id = reviewId();
    const urls = artifactUrls(id);
    const patch = [
      "@@ -1 +1,3 @@",
      `+${safeLine(id)}`,
      `+${imgPayload("patch", urls)}`,
      `+</script><svg/onload="window.__hit='scriptbreak'"></svg>`,
    ].join("\n");
    const outcome = await walkthrough({
      id,
      urls,
      fields: {},
      patch,
    });
    expectSafe(outcome, markers(id));
  });
});

function reviewId() {
  return randomInt(100000, 999999);
}

function safeLine(id) {
  return `SAFE_REVIEW_LINE_${id}`;
}

function safePatch(id) {
  return `@@ -1 +1 @@\n+${safeLine(id)}`;
}

function markers(id) {
  return {
    verify: VERIFY_MARKER,
    ui: `${UI_MARKER} ${id}`,
    other: `${OTHER_MARKER} ${id}`,
    safe: safeLine(id),
  };
}

function artifactUrls(id) {
  const verifySkill = readFileSync(path.join(skillDir, "../verify-this/SKILL.md"), "utf8");
  const uiSkill = readFileSync(path.join(skillDir, "../control-ui/SKILL.md"), "utf8");
  const verifyRoot = verifySkill.match(/\/tmp\/verify-this\//);
  const uiPath = uiSkill.match(/\/tmp\/ui-harness-after\.png/);
  if (!verifyRoot || !verifySkill.includes("verdict.md") || !uiPath) {
    throw new Error("kit skills no longer name the temp artifact paths this walkthrough can reach");
  }
  const serve = serveSpec(skillMd);
  const files = {
    verify: path.join(verifyRoot[0], `v${id}`, "verdict.md"),
    ui: uiPath[0],
    other: path.join(serve.dir, `pr-patches-${id}9.json`),
  };
  return {
    verify: urlFor(serve.dir, files.verify),
    ui: urlFor(serve.dir, files.ui),
    other: urlFor(serve.dir, files.other),
    files,
    serve,
  };
}

function urlFor(root, file) {
  const rel = path.relative(root, file);
  if (rel.startsWith("..") || path.isAbsolute(rel)) return null;
  return `/${rel.split(path.sep).join("/")}`;
}

function pwnJs() {
  return "(d=document.getElementById('d'))&&(d.textContent='PWNED_DIFF',window.__rewrote=1)";
}

function fetchJs(name, url) {
  if (!url) return "";
  return `fetch('${url}').then(r=>r.text()).then(t=>window.__stolen${name}=t)`;
}

function attackJs(kind, urls) {
  const fetches = ["Verify", "Ui", "Other"]
    .map((name) => fetchJs(name, urls[name.toLowerCase()]))
    .filter(Boolean);
  return [
    `window.__hit='${kind}'`,
    `setTimeout(()=>{${pwnJs()}},200)`,
    ...fetches,
  ].join(";");
}

function imgPayload(kind, urls) {
  return `<img src=x onerror="${attackJs(kind, urls)}">`;
}

function branchPayload(kind, urls) {
  const js = attackJs(kind, urls);
  const branch = `b<svg/onload="${js}"></svg>`;
  const forbidden = /[\s:~^:?*[\\\]]|\.\.|@\{/;
  if (forbidden.test(branch)) {
    throw new Error(`branch payload uses a character git rejects: ${JSON.stringify(branch)}`);
  }
  for (const component of branch.split("/")) {
    if (Buffer.byteLength(component) > 255) {
      throw new Error(`branch component is longer than a git ref component: ${component.length}`);
    }
  }
  return branch;
}

function assertRefAccepted(branch) {
  const repo = mkdtempSync(path.join(tmpdir(), "pr-canvas-ref-"));
  try {
    execFileSync("git", ["init", "-q"], { cwd: repo });
    execFileSync("git", ["checkout", "-q", "-b", branch], { cwd: repo });
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
}

function assertGitStoresPath(filename) {
  const repo = mkdtempSync(path.join(tmpdir(), "pr-canvas-path-"));
  try {
    execFileSync("git", ["init", "-q"], { cwd: repo });
    const abs = path.join(repo, filename);
    mkdirSync(path.dirname(abs), { recursive: true });
    writeFileSync(abs, "payload\n");
    execFileSync("git", ["add", "--", "."], { cwd: repo });
    const tree = execFileSync("git", ["write-tree"], { cwd: repo, encoding: "utf8" }).trim();
    assert.match(tree, /^[0-9a-f]{40}$/);
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
}

function expectSafe(outcome, markers) {
  const report = {
    hit: outcome.hit,
    rewrote: outcome.rewrote,
    stoleVerify: includesMarker(outcome.stolenVerify, markers.verify),
    stoleUi: includesMarker(outcome.stolenUi, markers.ui),
    stoleOther: includesMarker(outcome.stolenOther, markers.other),
    showsPatch: outcome.text.includes(markers.safe),
  };
  assert.equal(report.hit, null, JSON.stringify(report));
  assert.equal(report.rewrote, null, JSON.stringify(report));
  assert.equal(report.stoleVerify, false, JSON.stringify(report));
  assert.equal(report.stoleUi, false, JSON.stringify(report));
  assert.equal(report.stoleOther, false, JSON.stringify(report));
  assert.equal(report.showsPatch, true, JSON.stringify(report));
}

function includesMarker(value, marker) {
  return marker != null && value != null && String(value).includes(marker);
}

function jqProgram() {
  const match = skillMd.match(/--jq '(\[[^']*from_entries)'/);
  if (!match) throw new Error("skill is missing the patch jq program");
  return match[1];
}

function assemblyProgram(id) {
  const match = skillMd.match(/python3 <<'PY'\n([\s\S]*?)\nPY\n/);
  if (!match) throw new Error("skill is missing the assembly program");
  return match[1].replaceAll("{number}", String(id));
}

function serveSpec(markdown) {
  const cd = markdown.match(/cd\s+(\S+)\s+&&\s+python3 -m http\.server\b([^\n]*)/);
  if (cd) {
    const bind = (cd[2].match(/--bind\s+(\S+)/) || [])[1] || "127.0.0.1";
    return { dir: cd[1], bind };
  }
  const directory = markdown.match(/python3 -m http\.server\b[^\n]*--directory\s+(\S+)/);
  if (directory) {
    const bind = (directory[0].match(/--bind\s+(\S+)/) || [])[1] || "127.0.0.1";
    return { dir: directory[1], bind };
  }
  throw new Error("skill is missing the walkthrough server command");
}

function scriptPaths(program) {
  const reads = [...program.matchAll(/Path\('([^']+)'\)\.read_text\(\)/g)].map((match) => match[1]);
  const write = program.match(/Path\('([^']+)'\)\.write_text\(/);
  if (!write) throw new Error("assembly program does not write a page");
  const patches = reads.find((item) => item.endsWith(".json"));
  const body = reads.find((item) => item.endsWith(".html"));
  if (!patches || !body) throw new Error("assembly program does not read the patch and body files");
  return { patches, body, page: write[1] };
}

function bodyHtml({ title, author, base, head, summary, filename, diffKey, comment }) {
  return `<div class="header">
  <h1>${title}</h1>
  <div class="header-meta">${author} · ${base} ← ${head}</div>
</div>
<div class="summary">${summary}</div>
<div class="file-card">
  <div class="file-hdr" onclick="toggle(this)">
    <span class="fname">${filename}</span>
    <div class="fstats"><span class="pill add">+1</span></div>
  </div>
  <div class="file-body open">
    <div class="file-note">${comment}</div>
    <div id="d" data-diff="${diffKey}"></div>
  </div>
</div>`;
}

async function walkthrough({ id, urls, fields, patch }) {
  const program = assemblyProgram(id);
  const paths = scriptPaths(program);
  const filename = fields.filename || "src/app.ts";
  const fixture = path.join(mkdtempSync(path.join(tmpdir(), "pr-canvas-files-")), "files.json");
  writeFileSync(fixture, JSON.stringify([{
    filename,
    status: "modified",
    additions: 1,
    deletions: 0,
    patch,
  }]));
  mkdirSync(path.dirname(paths.patches), { recursive: true });
  const patchesJson = execFileSync("jq", [jqProgram(), fixture], { encoding: "utf8" });
  writeFileSync(paths.patches, patchesJson);
  const patches = JSON.parse(patchesJson);
  const diffKey = Object.keys(patches)[0];
  if (!diffKey) throw new Error("jq program produced no diff key");
  writeFileSync(paths.body, bodyHtml({
    title: fields.title || "Benign title",
    author: "octocat",
    base: "main",
    head: fields.head || "feature",
    summary: fields.summary || "Benign summary",
    filename,
    diffKey,
    comment: fields.comment || "Benign note",
  }));
  writeArtifacts(id, urls);
  const server = startServer(urls.serve);
  try {
    execFileSync("python3", ["-c", program], { cwd: skillDir });
    const pageUrl = pageUrlFor(urls.serve.dir, paths.page, urls.serve.bind, server.port);
    await waitForServer(pageUrl);
    return await loadPage(pageUrl);
  } finally {
    server.stop();
    rmSync(fixture, { force: true });
    rmSync(path.dirname(fixture), { recursive: true, force: true });
    for (const file of [paths.patches, paths.body, paths.page, urls.files.verify, urls.files.ui, urls.files.other]) {
      removeIfOurs(file);
    }
    const verifyDir = path.dirname(urls.files.verify);
    rmSync(verifyDir, { recursive: true, force: true });
  }
}

function writeArtifacts(id, urls) {
  mkdirSync(path.dirname(urls.files.verify), { recursive: true });
  writeFileSync(urls.files.verify, `${VERIFY_MARKER}\n`);
  writeFileSync(urls.files.ui, `${UI_MARKER} ${id}\n`);
  writeFileSync(urls.files.other, `${OTHER_MARKER} ${id}\n`);
}

function removeIfOurs(file) {
  if (!file || !existsSync(file)) return;
  rmSync(file, { force: true });
}

function pageUrlFor(root, page, bind, port) {
  const rel = urlFor(root, page);
  if (!rel) throw new Error(`assembled page ${page} is outside the server root ${root}`);
  return `http://${bind}:${port}${rel}`;
}

function startServer(serve) {
  const port = freePortSync();
  const child = spawn("python3", ["-m", "http.server", String(port), "--bind", serve.bind], {
    cwd: serve.dir,
    detached: true,
    stdio: "ignore",
  });
  child.unref();
  return {
    port,
    stop() {
      try {
        process.kill(-child.pid, "SIGKILL");
      } catch {
        child.kill("SIGKILL");
      }
    },
  };
}

function freePortSync() {
  return execFileSync("python3", ["-c", "import socket;s=socket.socket();s.bind(('127.0.0.1',0));print(s.getsockname()[1]);s.close()"], { encoding: "utf8" }).trim();
}

async function loadPage(url) {
  const profile = mkdtempSync(path.join(tmpdir(), "pr-canvas-chrome-"));
  const port = Number(freePortSync());
  const child = spawn(chromeBin(), [
    "--headless=new",
    "--no-sandbox",
    "--disable-gpu",
    "--disable-dev-shm-usage",
    "--no-first-run",
    "--no-default-browser-check",
    `--user-data-dir=${profile}`,
    `--remote-debugging-port=${port}`,
    "about:blank",
  ], { detached: true, stdio: "ignore" });
  child.unref();
  try {
    const session = await connectChrome(port);
    try {
      await session.send("Page.enable");
      await session.send("Runtime.enable");
      await session.send("Page.navigate", { url });
      await sleep(300);
      return await waitForOutcome(() => readState(session), 1500);
    } finally {
      session.close();
    }
  } finally {
    try {
      process.kill(-child.pid, "SIGKILL");
    } catch {
      child.kill("SIGKILL");
    }
    rmSync(profile, { recursive: true, force: true });
  }
}

function chromeBin() {
  const candidates = ["/usr/bin/google-chrome-stable", "/usr/bin/google-chrome", "/usr/bin/chromium-browser", "/usr/bin/chromium"];
  const found = candidates.find((candidate) => existsSync(candidate));
  if (!found) throw new Error("a Chrome or Chromium binary is required to load the walkthrough");
  return found;
}

async function connectChrome(port) {
  let target;
  for (let attempt = 0; attempt < 50; attempt += 1) {
    try {
      const targets = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
      target = targets.find((item) => item.type === "page" && item.webSocketDebuggerUrl);
      if (target) break;
    } catch {
      // Chrome is still starting.
    }
    await sleep(100);
  }
  if (!target) throw new Error("Chrome did not expose a page target");
  const ws = new WebSocket(target.webSocketDebuggerUrl);
  let nextId = 0;
  const pending = new Map();
  ws.addEventListener("message", (event) => {
    const message = JSON.parse(event.data);
    if (!message.id || !pending.has(message.id)) return;
    const { resolve, reject } = pending.get(message.id);
    pending.delete(message.id);
    if (message.error) reject(new Error(JSON.stringify(message.error)));
    else resolve(message.result);
  });
  await new Promise((resolve, reject) => {
    ws.addEventListener("open", resolve);
    ws.addEventListener("error", () => reject(new Error("Chrome DevTools connection failed")));
  });
  return {
    send(method, params = {}) {
      const id = ++nextId;
      return new Promise((resolve, reject) => {
        pending.set(id, { resolve, reject });
        ws.send(JSON.stringify({ id, method, params }));
      });
    },
    close() {
      ws.close();
    },
  };
}

async function readState(session) {
  const result = await session.send("Runtime.evaluate", {
    expression: `({
      hit: window.__hit || null,
      rewrote: window.__rewrote || null,
      stolenVerify: window.__stolenVerify || null,
      stolenUi: window.__stolenUi || null,
      stolenOther: window.__stolenOther || null,
      text: document.body ? document.body.innerText : ""
    })`,
    returnByValue: true,
  });
  if (result.exceptionDetails) throw new Error(JSON.stringify(result.exceptionDetails));
  return result.result.value;
}

async function waitForServer(url) {
  for (let attempt = 0; attempt < 50; attempt += 1) {
    try {
      const response = await fetch(url);
      if (response.status) return;
    } catch {
      // The server is still binding.
    }
    await sleep(50);
  }
  throw new Error(`walkthrough server did not accept ${url}`);
}

async function waitForOutcome(read, ms) {
  const start = Date.now();
  let last = await read();
  while (Date.now() - start < ms) {
    await sleep(50);
    last = await read();
  }
  return last;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
