import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const skillDir = path.dirname(fileURLToPath(import.meta.url));
const rendererSource = fs.readFileSync(path.join(skillDir, 'renderer.js'), 'utf8');

const pythonPayload = '++ __import__("os").system("echo hidden-review-line")';
const javascriptPayload = '++ x, require("child_process").exec("echo hidden-review-line")';
const removedPayload = '-- x;';

const gitEnv = {
  ...process.env,
  GIT_AUTHOR_NAME: 'Review Canvas Test',
  GIT_AUTHOR_EMAIL: 'review-canvas-test@example.com',
  GIT_COMMITTER_NAME: 'Review Canvas Test',
  GIT_COMMITTER_EMAIL: 'review-canvas-test@example.com',
};

function run(cmd, args, options = {}) {
  return execFileSync(cmd, args, {
    encoding: 'utf8',
    env: gitEnv,
    ...options,
  });
}

function writeRepo(files) {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'pr-review-canvas-'));
  run('git', ['init', '-q'], { cwd: repo });
  for (const [name, contents] of Object.entries(files.base)) {
    const full = path.join(repo, name);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, contents);
  }
  run('git', ['add', '.'], { cwd: repo });
  run('git', ['commit', '-q', '-m', 'base'], { cwd: repo });
  for (const [name, contents] of Object.entries(files.head)) {
    const full = path.join(repo, name);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, contents);
  }
  return repo;
}

function githubPatch(repo, file) {
  const full = run('git', ['diff', '-U3', '--', file], { cwd: repo });
  const hunkAt = full.indexOf('\n@@');
  assert.notEqual(hunkAt, -1, `git diff for ${file} has a hunk`);
  return full.slice(hunkAt + 1);
}

function filesApiEntry(repo, file) {
  const patch = githubPatch(repo, file);
  const stat = run('git', ['diff', '--numstat', '--', file], { cwd: repo }).trim().split('\t');
  return {
    filename: file,
    status: 'modified',
    additions: Number(stat[0]),
    deletions: Number(stat[1]),
    patch,
  };
}

function assembleReview(bodyHtml, files) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pr-review-assemble-'));
  const filesJson = path.join(dir, 'files.json');
  const patchesJson = path.join(dir, 'patches.json');
  const bodyPath = path.join(dir, 'body.html');
  const outPath = path.join(dir, 'review.html');
  fs.writeFileSync(filesJson, JSON.stringify(files));
  fs.writeFileSync(bodyPath, bodyHtml);
  fs.writeFileSync(
    patchesJson,
    run('jq', [
      '[.[] | {key: (.filename | gsub("[^a-zA-Z0-9]"; "_")), value: (.patch // "")}] | from_entries',
      filesJson,
    ]),
  );

  const assembly = `
import json
from pathlib import Path
import sys

patches = json.loads(Path(sys.argv[1]).read_text())
html = Path(sys.argv[2]).read_text()
css = Path("styles.css").read_text()
js = Path("renderer.js").read_text()
tmpl = Path("template.html").read_text()

safe_json = json.dumps(patches).replace("<", "\\\\u003c").replace(">", "\\\\u003e").replace("&", "\\\\u0026")

out = (
    tmpl.replace("/* INJECT_CSS */", css)
    .replace("/* INJECT_JS */", js)
    .replace("<!-- INJECT_BODY -->", html)
    .replace('{"__PR_DIFFS_PLACEHOLDER__":true}', safe_json)
)
Path(sys.argv[3]).write_text(out)
`;
  run('python3', ['-c', assembly, patchesJson, bodyPath, outPath], { cwd: skillDir });
  return fs.readFileSync(outPath, 'utf8');
}

class ReviewElement {
  constructor(id, attributes) {
    this.id = id || '';
    this.attributes = { ...attributes };
    this.textContent = '';
    this.innerHTML = '';
    this.classList = { toggle() {} };
  }

  getAttribute(name) {
    return Object.prototype.hasOwnProperty.call(this.attributes, name) ? this.attributes[name] : null;
  }
}

function renderAssembledPage(html) {
  const jsonMatch = html.match(/<script id="pr-diffs-json"[^>]*>([\s\S]*?)<\/script>/);
  assert.ok(jsonMatch, 'assembled page contains the patch JSON the skill injects');
  const keys = [...html.matchAll(/data-diff="([^"]+)"/g)].map((match) => match[1]);
  assert.ok(keys.length > 0, 'assembled page contains a diff placeholder');

  const script = new ReviewElement('pr-diffs-json', { type: 'application/json' });
  script.textContent = jsonMatch[1];
  const diffs = keys.map((key) => new ReviewElement('', { 'data-diff': key }));
  const elements = [script, ...diffs];
  const listeners = {};
  const document = {
    getElementById(id) {
      return elements.find((element) => element.id === id) || null;
    },
    querySelector(selector) {
      if (selector.startsWith('#')) return this.getElementById(selector.slice(1));
      return null;
    },
    querySelectorAll(selector) {
      if (selector === '[data-diff]') {
        return elements.filter((element) => element.getAttribute('data-diff') != null);
      }
      return [];
    },
    addEventListener(type, fn) {
      (listeners[type] ||= []).push(fn);
    },
  };

  vm.runInNewContext(rendererSource, { document, console }, { filename: 'renderer.js' });
  for (const fn of listeners.DOMContentLoaded || []) fn();

  const rendered = {};
  for (const element of diffs) {
    rendered[element.getAttribute('data-diff')] = visibleText(element.innerHTML);
  }
  return rendered;
}

function visibleText(html) {
  return html
    .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, '')
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/<[^>]+>/g, '\n')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&amp;/g, '&');
}

function diffKey(filename) {
  return filename.replace(/[^a-zA-Z0-9]/g, '_');
}

function pageFor(files, patches) {
  const body = patches
    .map((entry) => `<div data-diff="${diffKey(entry.filename)}"></div>`)
    .join('\n');
  return renderAssembledPage(assembleReview(body, patches));
}

test('review page shows added lines whose source begins with two plus signs and a space', () => {
  const pythonFile = 'src/app.py';
  const javascriptFile = 'src/run.js';
  const pythonHead = `def greet():\n    return "hi"\n\n${pythonPayload}\ndef after_hidden():\n    return "after"\n`;
  const javascriptHead = `function run(x) {\n${javascriptPayload}\nreturn x\n}\n`;
  const repo = writeRepo({
    base: {
      [pythonFile]: 'def greet():\n    return "hi"\n',
      [javascriptFile]: 'function run(x) {\nreturn x\n}\n',
    },
    head: {
      [pythonFile]: pythonHead,
      [javascriptFile]: javascriptHead,
    },
  });

  run('python3', ['-c', 'import ast, pathlib, sys; ast.parse(pathlib.Path(sys.argv[1]).read_text())', path.join(repo, pythonFile)]);
  run('node', ['--check', path.join(repo, javascriptFile)]);

  const entries = [filesApiEntry(repo, pythonFile), filesApiEntry(repo, javascriptFile)];
  assert.ok(
    entries[0].patch.split('\n').includes(`+${pythonPayload}`),
    'git encodes the added Python line as a diff line the renderer can mistake for a file header',
  );
  assert.ok(
    entries[1].patch.split('\n').includes(`+${javascriptPayload}`),
    'git encodes the added JavaScript line as a diff line the renderer can mistake for a file header',
  );
  assert.equal(entries[0].patch.startsWith('@@'), true);

  const rendered = pageFor(
    [pythonFile, javascriptFile],
    entries,
  );

  const pythonDiff = rendered[diffKey(pythonFile)];
  const javascriptDiff = rendered[diffKey(javascriptFile)];
  assert.ok(pythonDiff.includes('def after_hidden():'), 'surrounding added Python remains visible');
  assert.ok(javascriptDiff.includes('function run(x) {'), 'surrounding JavaScript remains visible');
  assert.ok(
    pythonDiff.includes(pythonPayload),
    'module-level Python statement written with two leading plus signs must appear in the review diff',
  );
  assert.ok(
    javascriptDiff.includes(javascriptPayload),
    'JavaScript statement written with two leading plus signs must appear in the review diff',
  );
});

test('review page shows removed lines whose source begins with two minus signs and a space', () => {
  const javascriptFile = 'src/guard.js';
  const luaFile = 'src/auth.lua';
  const removedLua = '-- assert(auth, "denied")';
  const repo = writeRepo({
    base: {
      [javascriptFile]: `function reviewTarget(x) {\n${removedPayload}\nreturn x;\n}\n`,
      [luaFile]: `${removedLua}\nprint("ok")\n`,
    },
    head: {
      [javascriptFile]: 'function reviewTarget(x) {\nreturn x;\n}\n',
      [luaFile]: 'print("ok")\n',
    },
  });

  run('node', ['--check', path.join(repo, javascriptFile)]);

  const entries = [filesApiEntry(repo, javascriptFile), filesApiEntry(repo, luaFile)];
  assert.ok(
    entries[0].patch.split('\n').some((line) => line.startsWith('--- ')),
    'the removed JavaScript line reaches the patch with a triple-minus prefix',
  );
  assert.ok(
    entries[1].patch.split('\n').some((line) => line.startsWith('--- ')),
    'the removed Lua comment reaches the patch with a triple-minus prefix',
  );

  const rendered = pageFor([javascriptFile, luaFile], entries);
  const javascriptDiff = rendered[diffKey(javascriptFile)];
  const luaDiff = rendered[diffKey(luaFile)];
  assert.ok(javascriptDiff.includes('return x;'), 'surrounding JavaScript remains visible');
  assert.ok(luaDiff.includes('print("ok")'), 'surrounding Lua remains visible');
  assert.ok(
    javascriptDiff.includes(removedPayload),
    'removed JavaScript statement written with two leading minus signs must appear in the review diff',
  );
  assert.ok(
    luaDiff.includes(removedLua),
    'removed Lua line written with two leading minus signs must appear in the review diff',
  );
});

test('review page still shows those lines when the patch also contains unified diff file headers', () => {
  const pythonFile = 'src/app.py';
  const repo = writeRepo({
    base: { [pythonFile]: 'def greet():\n    return "hi"\n' },
    head: {
      [pythonFile]: `def greet():\n    return "hi"\n\n${pythonPayload}\ndef after_hidden():\n    return "after"\n`,
    },
  });
  const fullPatch = run('git', ['diff', '-U3', '--', pythonFile], { cwd: repo });
  assert.match(fullPatch, /^diff --git /);
  assert.match(fullPatch, /^\+\+\+ /m);

  const rendered = pageFor(
    [pythonFile],
    [{ filename: pythonFile, status: 'modified', additions: 3, deletions: 0, patch: fullPatch }],
  );
  const pythonDiff = rendered[diffKey(pythonFile)];
  assert.ok(pythonDiff.includes('def after_hidden():'), 'surrounding added line remains visible');
  assert.ok(
    pythonDiff.includes(pythonPayload),
    'an in-hunk addition with a triple-plus prefix stays visible when file headers precede the hunk',
  );
});
