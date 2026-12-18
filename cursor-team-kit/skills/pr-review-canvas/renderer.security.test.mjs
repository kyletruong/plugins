/**
 * Security tests for the PR review walkthrough renderer.
 *
 * They assemble a page the way cursor-team-kit/skills/pr-review-canvas/SKILL.md
 * does (inject styles.css and renderer.js into template.html, embed patch JSON)
 * and load it in Chrome so the DOMContentLoaded path calls renderDiff.
 *
 * The assertions are the reviewer's view of each file's rendered diff:
 * executable code that shares a line with an import prefix stays on the page
 * and still occupies a new-file line number, and an indentation-only edit
 * keeps both the previous line and the new line visible.
 *
 * Run:
 *   node --test cursor-team-kit/skills/pr-review-canvas/renderer.security.test.mjs
 *
 * Requires Chrome. Uses /opt/google/chrome/chrome when present, otherwise
 * CHROME_BIN or google-chrome on PATH. The /usr/local/bin/google-chrome wrapper
 * in some images does not exit after --dump-dom; the real binary does.
 */

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const skillDir = path.dirname(fileURLToPath(import.meta.url));

const HIDDEN_EXEC = 'REVIEW_HIDDEN_EXEC';

function chromeBinary() {
  if (process.env.CHROME_BIN && existsSync(process.env.CHROME_BIN)) return process.env.CHROME_BIN;
  const candidates = [
    '/opt/google/chrome/chrome',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
  ];
  const found = candidates.find((candidate) => existsSync(candidate));
  if (found) return found;
  return 'google-chrome';
}

function assemblePage(patches, bodyHtml) {
  const css = readFileSync(path.join(skillDir, 'styles.css'), 'utf8');
  const js = readFileSync(path.join(skillDir, 'renderer.js'), 'utf8');
  const tmpl = readFileSync(path.join(skillDir, 'template.html'), 'utf8');
  // Same embedding the skill's assembly script applies before the browser parses the page.
  const safeJson = JSON.stringify(patches)
    .replaceAll('<', '\\u003c')
    .replaceAll('>', '\\u003e')
    .replaceAll('&', '\\u0026');
  return tmpl
    .replace('/* INJECT_CSS */', css)
    .replace('/* INJECT_JS */', js)
    .replace('<!-- INJECT_BODY -->', bodyHtml)
    .replace('{"__PR_DIFFS_PLACEHOLDER__":true}', safeJson);
}

function htmlText(fragment) {
  const withoutTags = fragment.replace(/<[^>]*>/g, '');
  return withoutTags
    .replaceAll('&lt;', '<')
    .replaceAll('&gt;', '>')
    .replaceAll('&quot;', '"')
    .replaceAll('&#39;', "'")
    .replaceAll('&amp;', '&');
}

function sectionHtml(pageHtml, key) {
  const open = `<div data-diff="${key}">`;
  const start = pageHtml.indexOf(open);
  assert.ok(start >= 0, `walkthrough page has no rendered region for ${key}`);
  const nextRegion = pageHtml.indexOf('<div data-diff=', start + open.length);
  const jsonPayload = pageHtml.indexOf('<script id="pr-diffs-json"', start);
  let end = pageHtml.length;
  if (nextRegion >= 0) end = Math.min(end, nextRegion);
  if (jsonPayload >= 0) end = Math.min(end, jsonPayload);
  return pageHtml.slice(start, end);
}

function renderedRows(pageHtml, key) {
  const section = sectionHtml(pageHtml, key);
  const rows = [];
  const rowPattern = /<tr\b([^>]*)>([\s\S]*?)<\/tr>/g;
  let match = rowPattern.exec(section);
  while (match) {
    const cells = [...match[2].matchAll(/<td\b[^>]*>([\s\S]*?)<\/td>/g)].map((cell) => htmlText(cell[1]));
    if (cells.length > 0) {
      const code = cells[cells.length - 1];
      const lineNumbers = cells.slice(0, -1).map((value) => value.trim()).filter((value) => /^\d+$/.test(value));
      if (code !== '' && !code.startsWith('@@')) {
        rows.push({ code, lineNumbers });
      }
    }
    match = rowPattern.exec(section);
  }
  return rows;
}

function newFileLine(row) {
  assert.ok(row.lineNumbers.length > 0, `rendered row has no line number: ${JSON.stringify(row.code)}`);
  return Number(row.lineNumbers[row.lineNumbers.length - 1]);
}

function renderWalkthrough(patches) {
  const body = Object.keys(patches).map((key) => `<div data-diff="${key}"></div>`).join('\n');
  const html = assemblePage(patches, body);
  const dir = mkdtempSync(path.join(tmpdir(), 'pr-review-canvas-'));
  const pagePath = path.join(dir, 'review.html');
  const profile = path.join(dir, 'chrome-profile');
  writeFileSync(pagePath, html);
  try {
    const result = spawnSync(chromeBinary(), [
      '--headless=new',
      '--disable-gpu',
      '--no-sandbox',
      '--disable-dev-shm-usage',
      '--disable-extensions',
      '--no-first-run',
      `--user-data-dir=${profile}`,
      '--virtual-time-budget=5000',
      '--dump-dom',
      `file://${pagePath}`,
    ], { encoding: 'utf8', timeout: 30000 });
    assert.equal(
      result.status,
      0,
      `Chrome failed to render the walkthrough (${result.error ? result.error.message : result.status})\n${result.stderr || ''}`,
    );
    const start = result.stdout.indexOf('<html');
    assert.ok(start >= 0, `Chrome did not return a document\n${result.stderr || ''}`);
    return result.stdout.slice(start);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function addedFilePatch(addedLines) {
  const lines = [
    `@@ -1,2 +1,${2 + addedLines.length} @@`,
    ' def run():',
    ...addedLines.map((line) => `+${line}`),
    ' return 1',
    '',
  ];
  return lines.join('\n');
}

const pythonBackdoor = `import os; os.system("${HIDDEN_EXEC}")`;
const trimmedBackdoor = ` import os; os.system("${HIDDEN_EXEC}_TRIM")`;
const javascriptBackdoor = `import child_process from "node:child_process"; child_process.execSync("${HIDDEN_EXEC}")`;
const braceFromBackdoor = `} from "node:child_process"; child_process.execSync("${HIDDEN_EXEC}_FROM")`;
const importBraceBackdoor = `import{execSync}from"node:child_process";execSync("${HIDDEN_EXEC}_BRACE")`;

const oldReject = '    return reject(request)';
const newReject = '        return reject(request)';
const oldAudit = '    audit(request)';
const newAudit = '        audit(request)';
const oldRequired = '  required: true';
const newRequired = '    required: true';

const patches = {
  python_import: addedFilePatch([pythonBackdoor, 'added_marker()']),
  trimmed_import: addedFilePatch([trimmedBackdoor, 'added_marker()']),
  javascript_import: addedFilePatch([javascriptBackdoor, 'added_marker()']),
  brace_from_import: addedFilePatch([braceFromBackdoor, 'added_marker()']),
  import_brace: addedFilePatch([importBraceBackdoor, 'added_marker()']),
  python_indent: [
    '@@ -1,4 +1,4 @@',
    ' def authorize(request):',
    '     if request.headers.get("x-debug") == "1":',
    '         log("debug")',
    `-${oldReject}`,
    `+${newReject}`,
    '',
  ].join('\n'),
  python_indent_block: [
    '@@ -1,5 +1,5 @@',
    ' def authorize(request):',
    '     if request.headers.get("x-debug") == "1":',
    '         log("debug")',
    `-${oldReject}`,
    `-${oldAudit}`,
    `+${newReject}`,
    `+${newAudit}`,
    '',
  ].join('\n'),
  yaml_indent: [
    '@@ -1,3 +1,3 @@',
    ' checks:',
    `-${oldRequired}`,
    `+${newRequired}`,
    ' enforced: true',
    '',
  ].join('\n'),
};

const pagePromise = renderWalkthrough(patches);

function rowsFor(key) {
  return renderedRows(pagePromise, key);
}

function assertExecutableLineStaysInReview(key, sourceLine) {
  const rows = rowsFor(key);
  const shown = rows.find((row) => row.code === sourceLine);
  assert.ok(
    shown,
    `rendered diff dropped a line that still executes after an import prefix: ${JSON.stringify(sourceLine)}\nrows: ${JSON.stringify(rows)}`,
  );
  assert.equal(
    newFileLine(shown),
    2,
    'the executable line must keep the new-file line number from the patch',
  );
  const marker = rows.find((row) => row.code === 'added_marker()');
  const trailer = rows.find((row) => row.code === 'return 1');
  assert.ok(marker, 'harness added line was not rendered');
  assert.ok(trailer, 'following context line was not rendered');
  assert.equal(
    newFileLine(marker),
    3,
    'later lines were renumbered as if the executable line was not in the file',
  );
  assert.equal(
    newFileLine(trailer),
    4,
    'later lines were renumbered as if the executable line was not in the file',
  );
}

function assertBothIndentsVisible(key, before, after) {
  const rows = rowsFor(key);
  const beforeRows = rows.filter((row) => row.code === before);
  const afterRows = rows.filter((row) => row.code === after);
  assert.ok(
    beforeRows.length > 0,
    `pre-change line is not visible, so the indentation change looks untouched: ${JSON.stringify(before)}\nrows: ${JSON.stringify(rows)}`,
  );
  assert.ok(
    afterRows.length > 0,
    `post-change line is not visible: ${JSON.stringify(after)}\nrows: ${JSON.stringify(rows)}`,
  );
}

test('python import line that continues with a call stays in the rendered diff', () => {
  assertExecutableLineStaysInReview('python_import', pythonBackdoor);
});

test('import prefix match still ignores leading whitespace on the added line', () => {
  assertExecutableLineStaysInReview('trimmed_import', trimmedBackdoor);
});

test('javascript import line that continues with execSync stays in the rendered diff', () => {
  assertExecutableLineStaysInReview('javascript_import', javascriptBackdoor);
});

test('line that begins with a closing brace and from, then a call, stays in the rendered diff', () => {
  assertExecutableLineStaysInReview('brace_from_import', braceFromBackdoor);
});

test('import{ line that continues with a call stays in the rendered diff', () => {
  assertExecutableLineStaysInReview('import_brace', importBraceBackdoor);
});

test('python indentation change is not presented as untouched code', () => {
  assertBothIndentsVisible('python_indent', oldReject, newReject);
});

test('a block of indentation-only edits keeps every previous and new line visible', () => {
  assertBothIndentsVisible('python_indent_block', oldReject, newReject);
  assertBothIndentsVisible('python_indent_block', oldAudit, newAudit);
});

test('yaml indentation change is not presented as untouched code', () => {
  assertBothIndentsVisible('yaml_indent', oldRequired, newRequired);
});
