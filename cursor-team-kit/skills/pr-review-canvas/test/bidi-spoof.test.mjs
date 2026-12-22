import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createServer } from "node:net";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { test } from "node:test";

const execFileAsync = promisify(execFile);
const skillDir = join(dirname(fileURLToPath(import.meta.url)), "..");

// Trojan Source controls named by the finding. Each payload is a comment in
// logical order: the admin check sits inside /* */. Overrides and isolates
// make a bidi-aware renderer draw that check outside the comment.
const RLO = "\u202E";
const RLE = "\u202B";
const PDF = "\u202C";
const LRI = "\u2066";
const RLI = "\u2067";
const PDI = "\u2069";

function commentedCheck(tag, embed, restore) {
  return `    /*${embed}} ${LRI}if (isAdmin)${PDI} ${LRI}begin admins only ${tag}${restore}*/`;
}

const payload = {
  hunk: commentedCheck("HUNK", RLO, ""),
  ctx: commentedCheck("CTX", RLI, PDI),
  del: commentedCheck("DEL", RLE, PDF),
  add: commentedCheck("ADD", RLO, ""),
};

function patchText() {
  return [
    `@@ -10,4 +10,4 @@ ${payload.hunk}`,
    ` ${payload.ctx}`,
    "-    return false;",
    `+${payload.add}`,
    "     const role = \"user\";",
    `-${payload.del}`,
    "+    return true;",
  ].join("\n");
}

function freePort() {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address();
      server.close(() => resolve(port));
    });
  });
}

async function waitForPort(port) {
  const { connect } = await import("node:net");
  for (let attempt = 0; attempt < 50; attempt++) {
    const open = await new Promise((resolve) => {
      const sock = connect(port, "127.0.0.1");
      sock.once("connect", () => {
        sock.end();
        resolve(true);
      });
      sock.once("error", () => resolve(false));
    });
    if (open) return;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error(`local review server did not accept connections on ${port}`);
}

const PROBE = `
<script>
document.addEventListener("DOMContentLoaded", function () {
  function cellOrder(el) {
    var walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
    var items = [];
    var node;
    while ((node = walker.nextNode())) {
      var text = node.textContent;
      for (var i = 0; i < text.length; i++) {
        var range = document.createRange();
        range.setStart(node, i);
        range.setEnd(node, i + 1);
        var rects = range.getClientRects();
        if (!rects.length || rects[0].width <= 0.5) continue;
        items.push({ ch: text[i], x: rects[0].x, order: items.length });
      }
    }
    var logical = items.map(function (item) { return item.ch; }).join("");
    var visual = items.slice().sort(function (a, b) {
      return a.x - b.x || a.order - b.order;
    }).map(function (item) { return item.ch; }).join("");
    return { logical: logical, visual: visual };
  }
  var rows = [];
  document.querySelectorAll(".diff-code").forEach(function (cell) {
    rows.push(cellOrder(cell));
  });
  var pre = document.createElement("pre");
  pre.id = "bidi-probe";
  pre.textContent = JSON.stringify(rows);
  document.body.appendChild(pre);
});
</script>
`;

async function assembleReview(dir) {
  const apiPath = join(dir, "gh-files.json");
  const patchesPath = join(dir, "patches.json");
  const bodyPath = join(dir, "body.html");
  const reviewPath = join(dir, "review.html");

  writeFileSync(apiPath, JSON.stringify([
    {
      filename: "src/auth/grant.js",
      status: "modified",
      additions: 2,
      deletions: 2,
      patch: patchText(),
    },
  ]));

  // SKILL.md fetch step: gh writes the files payload and this jq filter stores patches.
  const jqFilter = '[.[] | {key: (.filename | gsub("[^a-zA-Z0-9]"; "_")), value: (.patch // "")}] | from_entries';
  const { stdout } = await execFileAsync("jq", [jqFilter, apiPath], { encoding: "utf8", maxBuffer: 2 * 1024 * 1024 });
  writeFileSync(patchesPath, stdout);
  const patches = JSON.parse(stdout);
  const key = Object.keys(patches)[0];
  assert.equal(key, "src_auth_grant_js");
  assert.ok(patches[key].includes(payload.add), "jq dropped bidirectional characters from the patch");

  writeFileSync(bodyPath, `<div class="content"><div class="file-card">
  <div class="file-hdr" onclick="toggle(this)"><span class="fname">src/auth/grant.js</span></div>
  <div class="file-body open"><div data-diff="${key}"></div></div>
</div></div>`);

  // SKILL.md assembly: json.dumps, then rewrite only <, >, and &.
  const assembly = `
import json, os
from pathlib import Path
patches = json.loads(Path(os.environ["PATCHES"]).read_text())
html = Path(os.environ["BODY"]).read_text()
css = Path(os.environ["CSS"]).read_text()
js = Path(os.environ["JS"]).read_text()
tmpl = Path(os.environ["TMPL"]).read_text()
safe_json = json.dumps(patches).replace("<", "\\\\u003c").replace(">", "\\\\u003e").replace("&", "\\\\u0026")
out = (
  tmpl.replace("/* INJECT_CSS */", css)
      .replace("/* INJECT_JS */", js)
      .replace("<!-- INJECT_BODY -->", html)
      .replace('{"__PR_DIFFS_PLACEHOLDER__":true}', safe_json)
)
Path(os.environ["OUT"]).write_text(out)
`;
  await execFileAsync("python3", ["-c", assembly], {
    env: {
      ...process.env,
      PATCHES: patchesPath,
      BODY: bodyPath,
      CSS: join(skillDir, "styles.css"),
      JS: join(skillDir, "renderer.js"),
      TMPL: join(skillDir, "template.html"),
      OUT: reviewPath,
    },
  });

  const page = readFileSync(reviewPath, "utf8");
  assert.match(page, /function esc\(s\)/, "assembled page is missing the skill renderer");
  assert.match(page, /white-space:\s*pre/, "assembled page is missing the diff preformatted style");
  writeFileSync(reviewPath, page.replace("</body>", `${PROBE}</body>`));
  return reviewPath;
}

function dumpReview(url, profileDir) {
  return new Promise((resolve, reject) => {
    const chrome = spawn("google-chrome", [
      "--headless=new",
      "--disable-gpu",
      "--no-sandbox",
      "--disable-dev-shm-usage",
      `--user-data-dir=${profileDir}`,
      "--no-first-run",
      "--disable-background-networking",
      "--disable-remote-fonts",
      "--virtual-time-budget=2000",
      "--window-size=1600,900",
      "--dump-dom",
      url,
    ], { stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    let settled = false;
    const finish = (fn, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      chrome.kill("SIGKILL");
      fn(value);
    };
    const timer = setTimeout(() => {
      if (stdout.includes("bidi-probe")) finish(resolve, { stdout, stderr });
      else finish(reject, new Error(`chrome did not render the review\n${stderr.slice(-500)}`));
    }, 20000);
    chrome.stdout.on("data", (chunk) => {
      stdout += chunk;
      if (stdout.includes("</html>")) finish(resolve, { stdout, stderr });
    });
    chrome.stderr.on("data", (chunk) => {
      stderr += chunk;
    });
    chrome.once("error", (err) => finish(reject, err));
    chrome.once("close", () => finish(resolve, { stdout, stderr }));
  });
}

function commentClosesBefore(text, marker) {
  const closeAt = text.indexOf("*/");
  const markerAt = text.indexOf(marker);
  return closeAt !== -1 && markerAt !== -1 && closeAt < markerAt;
}

async function renderRows() {
  const dir = mkdtempSync(join(tmpdir(), "pr-review-bidi-"));
  const port = await freePort();
  let server;
  try {
    await assembleReview(dir);
    server = execFile("python3", ["-m", "http.server", String(port), "--bind", "127.0.0.1"], { cwd: dir });
    await waitForPort(port);
    const url = `http://127.0.0.1:${port}/review.html`;
    const { stdout, stderr } = await dumpReview(url, join(dir, "chrome-profile"));
    const match = stdout.match(/<pre id="bidi-probe">([\s\S]*?)<\/pre>/);
    assert.ok(match, `renderer probe did not run\n${stderr.slice(-500)}`);
    const decoded = match[1]
      .replace(/&quot;/g, "\"")
      .replace(/&#39;/g, "'")
      .replace(/&lt;/g, "<")
      .replace(/&gt;/g, ">")
      .replace(/&amp;/g, "&");
    return JSON.parse(decoded);
  } finally {
    if (server) server.kill("SIGKILL");
    rmSync(dir, { recursive: true, force: true });
  }
}

test("PR review walkthrough does not draw bidirectional overrides in a different order from the diff", { timeout: 60000 }, async () => {
  const rows = await renderRows();
  const problems = [];

  for (const marker of ["HUNK", "CTX", "DEL", "ADD"]) {
    const present = rows.some((row) => row.logical.includes(`begin admins only ${marker}`));
    if (!present) problems.push(`diff line ${marker} never reached a rendered cell`);
  }

  const innocent = rows.find((row) => row.logical.includes("const role = \"user\""));
  if (!innocent) problems.push("ordinary context line was not rendered");

  const added = rows.find((row) => row.logical.includes("begin admins only ADD"));
  if (added && !commentClosesBefore(added.logical, "if (isAdmin)") && commentClosesBefore(added.visual, "if (isAdmin)")) {
    problems.push(
      `added line is a comment in the patch but the walkthrough shows if (isAdmin) after the comment closes\n  logical: ${added.logical}\n  visual:  ${added.visual}`,
    );
  }

  for (const row of rows) {
    if (row.visual !== row.logical) {
      problems.push(`visual order differs from logical order\n  logical: ${row.logical}\n  visual:  ${row.visual}`);
    }
  }

  assert.deepEqual(problems, []);
});
