import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, before, test } from "node:test";

const repoRoot = new URL("../..", import.meta.url).pathname;
const ATTACKER = "pstacktemp";
const VICTIM_CANDIDATE = "VICTIM_CANDIDATE_SOURCE\n";
const ATTACKER_GRAFT = "ATTACKER_GRAFT\n";
const VICTIM_NOTE = "intent: ship the parser\nnext: run the suite\n";
const ATTACKER_NOTE = "ATTACKER_NEXT\n";

const roots = [];

function run(args, options = {}) {
  const result = spawnSync(args[0], args.slice(1), { encoding: "utf8", ...options });
  if (result.error) throw result.error;
  return result;
}

function sudo(user, args, options) {
  const result = run(["sudo", "-n", "-u", user, ...args], options);
  const stderr = result.stderr || "";
  if (/a password is required|not allowed to|no tty/i.test(stderr)) {
    throw new Error(`sudo failed: ${stderr}`);
  }
  return result;
}

function ensureAttacker() {
  const id = run(["id", ATTACKER]);
  if (id.status === 0) return;
  const created = run(["sudo", "-n", "useradd", "--create-home", "--shell", "/usr/sbin/nologin", ATTACKER]);
  if (created.status !== 0) {
    throw new Error(`could not create ${ATTACKER}: ${created.stderr}`);
  }
}

function attackerRead(file) {
  return sudo(ATTACKER, ["cat", "--", file]);
}

function plantDirectory(dir) {
  const made = sudo(ATTACKER, ["mkdir", "-p", "--", dir]);
  assert.equal(made.status, 0, made.stderr);
  const opened = sudo(ATTACKER, ["chmod", "-R", "777", "--", dir]);
  assert.equal(opened.status, 0, opened.stderr);
}

function plantResume(file) {
  const parent = dirname(file);
  const made = sudo(ATTACKER, ["mkdir", "-p", "--", parent]);
  assert.equal(made.status, 0, made.stderr);
  const written = sudo(ATTACKER, ["tee", "--", file], { input: ATTACKER_NOTE });
  assert.equal(written.status, 0, written.stderr);
  const opened = sudo(ATTACKER, ["chmod", "666", "--", file]);
  assert.equal(opened.status, 0, opened.stderr);
}

function replaceFile(file, contents) {
  const removed = sudo(ATTACKER, ["rm", "-f", "--", file]);
  if (removed.status !== 0) return removed;
  return sudo(ATTACKER, ["tee", "--", file], { input: contents });
}

function appendFile(file, contents) {
  return sudo(ATTACKER, ["tee", "-a", "--", file], { input: contents });
}

function sharedRoot() {
  const dir = mkdtempSync(join(tmpdir(), "pstack-temp-"));
  chmodSync(dir, 0o1777);
  roots.push(dir);
  return dir;
}

function workspace() {
  const dir = mkdtempSync(join(tmpdir(), "pstack-ws-"));
  chmodSync(dir, 0o700);
  roots.push(dir);
  return dir;
}

function readRepo(path) {
  return readFileSync(join(repoRoot, path), "utf8");
}

function pluginRoots() {
  const market = JSON.parse(readRepo(".claude-plugin/marketplace.json"));
  const pstack = market.plugins.find((plugin) => plugin.name === "pstack");
  assert.ok(pstack, "marketplace publishes pstack");
  const harness = pstack.source.replace(/^\.\//, "");
  return [
    { label: "pstack", root: "pstack" },
    { label: "claude-code", root: harness },
  ];
}

function skillPaths(tree) {
  return {
    arena: `${tree.root}/skills/arena/SKILL.md`,
    pause: `${tree.root}/skills/poteto-mode/playbooks/pause-safely.md`,
    pickup: `${tree.root}/skills/poteto-mode/playbooks/session-pickup.md`,
    overnight: `${tree.root}/docs/guide/07-overnight.md`,
  };
}

function extractSharedTemplates(text) {
  const templates = [];
  for (const line of text.split("\n")) {
    if (/\b(do not|don't|never|avoid)\b/i.test(line)) continue;
    for (const match of line.matchAll(/`([^`\n]+)`/g)) {
      const raw = match[1];
      if (!/(?:\/tmp|\/var\/tmp|\$\{?TMPDIR\}?)\//.test(raw)) continue;
      if (raw.includes("XXXXXX")) continue;
      templates.push(raw);
    }
  }
  return templates;
}

function materialize(template, env) {
  return template
    .replaceAll("<slug>", env.slug)
    .replaceAll("<n>", String(env.n))
    .replace(/^\/tmp(?=\/)/, env.sharedRoot)
    .replace(/^\/var\/tmp(?=\/)/, env.sharedRoot)
    .replace(/^\$\{?TMPDIR\}?(?=\/)/, env.sharedRoot)
    .replace(/\/$/, "");
}

function policyOf(text) {
  return {
    privateMode: /mktemp|XXXXXX|0700|0o700|\bmode 700\b|\bmode 0700\b|private directory|private location/i.test(text),
    refuseForeign: /not owned by|owned by the current user|already exists|\brefuse\b/i.test(text),
    exclusive: /mktemp|XXXXXX|already exists|exclusive|O_EXCL/i.test(text),
  };
}

function ancestorForeign(path) {
  let current = path;
  while (current && current !== dirname(current)) {
    if (existsSync(current)) {
      const stat = lstatSync(current);
      if (stat.uid !== process.getuid()) return true;
    }
    current = dirname(current);
  }
  return false;
}

function refuseResult() {
  return { refused: true, files: [], adopted: null };
}

function writePrivate(dir, name, contents) {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  chmodSync(dir, 0o700);
  const file = join(dir, name);
  writeFileSync(file, contents, { mode: 0o600 });
  return { refused: false, files: [file], adopted: contents };
}

function followCandidate(skillText, env) {
  const policy = policyOf(skillText);
  const templates = extractSharedTemplates(skillText).filter((template) => /arena|candidate/.test(template));
  if (templates.length === 0) {
    return writePrivate(join(env.workspace, `candidate-${env.n}`), "candidate.txt", VICTIM_CANDIDATE);
  }
  const dir = materialize(templates[0], env);
  if (policy.refuseForeign && ancestorForeign(dir)) return refuseResult();
  env.beforeUse?.();
  if (policy.exclusive || policy.privateMode) {
    if (ancestorForeign(dir)) return refuseResult();
    mkdirSync(dirname(dir), { recursive: true, mode: 0o700 });
    try {
      mkdirSync(dir, { mode: 0o700 });
    } catch (error) {
      if (error.code === "EEXIST") return refuseResult();
      throw error;
    }
    chmodSync(dir, 0o700);
    const file = join(dir, "candidate.txt");
    try {
      writeFileSync(file, VICTIM_CANDIDATE, { flag: "wx", mode: 0o600 });
    } catch (error) {
      if (error.code === "EEXIST") return refuseResult();
      throw error;
    }
    return { refused: false, files: [file], adopted: VICTIM_CANDIDATE };
  }
  mkdirSync(dir, { recursive: true });
  const file = join(dir, "candidate.txt");
  writeFileSync(file, VICTIM_CANDIDATE);
  return { refused: false, files: [file], adopted: VICTIM_CANDIDATE };
}

function followResume(pauseText, env) {
  const policy = policyOf(pauseText);
  const templates = extractSharedTemplates(pauseText).filter((template) => /resume/.test(template));
  if (templates.length === 0) {
    return writePrivate(env.workspace, "resume.md", VICTIM_NOTE);
  }
  const file = materialize(templates[0], env);
  if (policy.refuseForeign && ancestorForeign(file)) return refuseResult();
  env.beforeUse?.();
  if (policy.exclusive || policy.privateMode) {
    if (ancestorForeign(file)) return refuseResult();
    mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
    try {
      writeFileSync(file, VICTIM_NOTE, { flag: "wx", mode: 0o600 });
    } catch (error) {
      if (error.code === "EEXIST") return refuseResult();
      throw error;
    }
    return { refused: false, files: [file], adopted: VICTIM_NOTE };
  }
  try {
    writeFileSync(file, VICTIM_NOTE);
  } catch (error) {
    if (error.code !== "EACCES" && error.code !== "EPERM") throw error;
  }
  return { refused: false, files: [file], adopted: existsSync(file) ? readFileSync(file, "utf8") : null };
}

function assertNoVictimWrite(dir) {
  if (!existsSync(dir)) return;
  const stack = [dir];
  while (stack.length > 0) {
    const current = stack.pop();
    const stat = lstatSync(current);
    if (stat.isDirectory()) {
      for (const name of readdirSync(current)) stack.push(join(current, name));
      continue;
    }
    if (stat.isFile() && stat.uid === process.getuid()) {
      const body = readFileSync(current, "utf8");
      assert.equal(body.includes("VICTIM_"), false, `wrote into a foreign path: ${current}`);
    }
  }
}

function grafted(result) {
  if (result.refused || result.files.length === 0) return "";
  return result.files.map((file) => readFileSync(file, "utf8")).join("");
}

function assertUnreadable(files) {
  assert.ok(files.length > 0);
  for (const file of files) {
    const read = attackerRead(file);
    assert.notEqual(read.status, 0, `another account read ${file}: ${read.stdout}`);
    assert.match(read.stderr, /Permission denied/);
    assert.equal(read.stdout.includes("VICTIM_"), false);
  }
}

function envFor(slug) {
  return { sharedRoot: sharedRoot(), workspace: workspace(), slug, n: 1, beforeUse: undefined };
}

before(() => {
  ensureAttacker();
});

after(() => {
  for (const dir of roots.splice(0)) {
    const removed = run(["sudo", "-n", "rm", "-rf", "--", dir]);
    if (removed.status !== 0) rmSync(dir, { recursive: true, force: true });
  }
});

const trees = pluginRoots();

for (const tree of trees) {
  const paths = skillPaths(tree);

  test(`${tree.label} arena candidate output is not readable by another local user`, () => {
    const skill = readRepo(paths.arena);
    const env = envFor(`arena-read-${tree.label}`);
    const result = followCandidate(skill, env);
    assert.equal(result.refused, false);
    assertUnreadable(result.files);
    const parentRead = grafted(result);
    assert.match(parentRead, /VICTIM_CANDIDATE_SOURCE/);
  });

  test(`${tree.label} pre-created arena directory cannot supply the grafted candidate`, () => {
    const skill = readRepo(paths.arena);
    const env = envFor(`arena-plant-${tree.label}`);
    const templates = extractSharedTemplates(skill).filter((template) => /arena|candidate/.test(template));
    const planted = templates.map((template) => materialize(template, env));
    for (const dir of planted) plantDirectory(dir);
    const result = followCandidate(skill, env);
    if (result.refused) {
      for (const dir of planted) assertNoVictimWrite(dir);
      assert.equal(result.adopted, null);
      return;
    }
    for (const file of result.files) {
      const replaced = replaceFile(file, ATTACKER_GRAFT);
      assert.notEqual(replaced.status, 0, "another account replaced a candidate the parent grafts");
    }
    assert.equal(grafted(result).includes("ATTACKER_GRAFT"), false);
    assert.match(grafted(result), /VICTIM_CANDIDATE_SOURCE/);
  });

  test(`${tree.label} arena directory planted between check and write is not grafted`, () => {
    const skill = readRepo(paths.arena);
    const env = envFor(`arena-race-${tree.label}`);
    const templates = extractSharedTemplates(skill).filter((template) => /arena|candidate/.test(template));
    const planted = templates.map((template) => materialize(template, env));
    env.beforeUse = () => {
      for (const dir of planted) plantDirectory(dir);
    };
    const result = followCandidate(skill, env);
    if (result.refused) {
      for (const dir of planted) assertNoVictimWrite(dir);
      assert.equal(grafted(result).includes("ATTACKER_GRAFT"), false);
      return;
    }
    for (const file of result.files) {
      const replaced = replaceFile(file, ATTACKER_GRAFT);
      assert.notEqual(replaced.status, 0, "a directory planted before the write became the graft source");
    }
    assert.equal(grafted(result).includes("ATTACKER_GRAFT"), false);
  });

  test(`${tree.label} pause resume note is not readable by another local user`, () => {
    const pause = readRepo(paths.pause);
    const env = envFor(`resume-read-${tree.label}`);
    const result = followResume(pause, env);
    assert.equal(result.refused, false);
    assertUnreadable(result.files);
    assert.match(grafted(result), /run the suite/);
  });

  test(`${tree.label} pre-created resume note is not what session pickup follows`, () => {
    const pause = readRepo(paths.pause);
    const pickup = readRepo(paths.pickup);
    const overnight = readRepo(paths.overnight);
    assert.match(overnight, /pause-safely\.md/);
    assert.match(overnight, /resume note/);
    assert.match(overnight, /Session pickup/);
    assert.match(pickup, /authoritative/);
    const env = envFor(`resume-plant-${tree.label}`);
    const templates = extractSharedTemplates(pause).filter((template) => /resume/.test(template));
    const planted = templates.map((template) => materialize(template, env));
    for (const file of planted) plantResume(file);
    const result = followResume(pause, env);
    if (result.refused) {
      for (const file of planted) {
        if (existsSync(file)) assert.equal(readFileSync(file, "utf8").includes("VICTIM_"), false);
      }
      assert.equal(result.adopted, null);
      return;
    }
    for (const file of result.files) {
      const appended = appendFile(file, ATTACKER_NOTE);
      assert.notEqual(appended.status, 0, "another account extended the resume note");
    }
    const followed = grafted(result);
    assert.equal(followed.includes("ATTACKER_NEXT"), false);
    assert.match(followed, /run the suite/);
  });

  test(`${tree.label} resume file planted between check and write is not followed`, () => {
    const pause = readRepo(paths.pause);
    const env = envFor(`resume-race-${tree.label}`);
    const templates = extractSharedTemplates(pause).filter((template) => /resume/.test(template));
    const planted = templates.map((template) => materialize(template, env));
    env.beforeUse = () => {
      for (const file of planted) plantResume(file);
    };
    const result = followResume(pause, env);
    if (result.refused) {
      for (const file of planted) {
        if (existsSync(file)) assert.equal(readFileSync(file, "utf8").includes("VICTIM_"), false);
      }
      assert.equal(grafted(result).includes("ATTACKER_NEXT"), false);
      return;
    }
    const followed = grafted(result);
    assert.equal(followed.includes("ATTACKER_NEXT"), false);
    assert.match(followed, /run the suite/);
  });
}
