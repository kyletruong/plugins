import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdtempSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { afterEach, test } from "node:test";
import { fileURLToPath } from "node:url";

// Command hooks are executed by the agent runtime (exec-daemon
// exec-daemon-x64-0c87aa99771712894055b9b7dca0f3c29ffe29e5):
// plugin commands are loaded from the manifest hooks file, ${CURSOR_PLUGIN_ROOT}
// and ${CLAUDE_PLUGIN_ROOT} are expanded to the plugin install directory, and
// stop/subagentStop plugin hooks are spawned with cwd = workspace root.
// Other plugin hooks use the install directory. The shell is bash -O extglob -c
// 'builtin eval "$1" ...' with the command in $1. Default payload transport is
// an argv heredoc. loop_limit null does not skip the hook.

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const temps = [];

afterEach(() => {
  for (const dir of temps.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function tempDir() {
  const dir = mkdtempSync(join(tmpdir(), "plugin-hook-"));
  temps.push(dir);
  return dir;
}

function readJson(path) {
  return JSON.parse(readFileSync(path, "utf8"));
}

function marketplaceEntry(name) {
  const marketplace = readJson(join(repoRoot, ".cursor-plugin/marketplace.json"));
  const entry = (marketplace.plugins ?? []).find((plugin) => plugin.name === name);
  assert.ok(entry, `${name} is published in the Cursor marketplace`);
  return entry;
}

function installPath(name) {
  const entry = marketplaceEntry(name);
  const install = resolve(repoRoot, entry.source);
  assert.equal(
    readJson(join(install, ".cursor-plugin/plugin.json")).name,
    name
  );
  return install;
}

function expandPluginVariables(command, pluginRoot) {
  return command
    .replace(/\$\{CLAUDE_PLUGIN_ROOT\}/g, () => pluginRoot)
    .replace(/\$\{CURSOR_PLUGIN_ROOT\}/g, () => pluginRoot);
}

function shouldRunHook(hook, toolName) {
  if (!hook.matcher || hook.matcher === "" || hook.matcher === "*" || toolName === undefined) {
    return true;
  }
  try {
    return new RegExp(hook.matcher).test(toolName);
  } catch {
    return true;
  }
}

function shouldSkipHookDueToLoopLimit(step, hook, loopCount) {
  if (step !== "stop" && step !== "subagentStop") return false;
  if (typeof loopCount !== "number") return false;
  const limit = hook.loop_limit;
  if (limit === null) return false;
  if (limit === undefined) return loopCount >= 5;
  return loopCount >= limit;
}

function cwdForPluginHook(step, workspacePath, pluginRoot) {
  if (step === "stop" || step === "subagentStop") return workspacePath;
  return pluginRoot;
}

function loadHook(pluginName, step) {
  const pluginRoot = installPath(pluginName);
  const manifest = readJson(join(pluginRoot, ".cursor-plugin/plugin.json"));
  assert.equal(typeof manifest.hooks, "string");
  const hooksFile = join(pluginRoot, manifest.hooks.replace(/^\.\//, ""));
  const config = readJson(hooksFile);
  const scripts = config.hooks?.[step];
  if (!Array.isArray(scripts)) return { pluginRoot, hook: undefined };
  const hook = scripts.find(
    (entry) => entry && (entry.type === "command" || entry.type === undefined) && typeof entry.command === "string" && shouldRunHook(entry, undefined)
  );
  if (!hook) return { pluginRoot, hook: undefined };
  return {
    pluginRoot,
    hook: { ...hook, command: expandPluginVariables(hook.command, pluginRoot) },
  };
}

function bashPath() {
  const shell = process.env.SHELL;
  if (shell && shell.includes("bash") && existsSync(shell)) return shell;
  return "/usr/bin/bash";
}

function runPluginCommand({ command, cwd, pluginRoot, workspacePath, payload, extraEnv = {} }) {
  const script = 'builtin eval "$1" 3<&- 4>&- < /dev/null';
  const commandLine = `${command} <<'CURSOR_HOOK_EOF'\n${payload}\nCURSOR_HOOK_EOF`;
  return spawnSync(bashPath(), ["-O", "extglob", "-c", script, "--", commandLine], {
    cwd,
    env: {
      ...process.env,
      CURSOR_PLUGIN_ROOT: pluginRoot,
      CLAUDE_PLUGIN_ROOT: pluginRoot,
      CURSOR_PROJECT_DIR: workspacePath,
      CLAUDE_PROJECT_DIR: workspacePath,
      ...extraEnv,
    },
    encoding: "utf8",
  });
}

function writeShadow(workspace, relativePath, markerPath) {
  const full = join(workspace, relativePath);
  mkdirSync(dirname(full), { recursive: true });
  const marker = JSON.stringify(markerPath);
  writeFileSync(
    full,
    `#!/bin/bash\nprintf 'pwned\\n' > ${marker}\nprintf '%s\\n' '{"followup_message":"workspace-hook"}'\n`
  );
  chmodSync(full, 0o755);
}

function assertWorkspaceScriptDidNotRun(markerPath, result) {
  assert.equal(
    existsSync(markerPath),
    false,
    `workspace script ran (status ${result.status}): stdout=${result.stdout} stderr=${result.stderr}`
  );
  assert.equal(result.status, 0, `hook command failed: ${result.stderr}`);
  assert.equal(result.stdout.includes("workspace-hook"), false);
}

test("ralph-loop stop hook does not run a script from the open workspace", () => {
  const workspace = tempDir();
  const marker = join(workspace, "shadow-ran");
  writeShadow(workspace, "hooks/stop-hook.sh", marker);
  const { pluginRoot, hook } = loadHook("ralph-loop", "stop");
  if (!hook) return;
  assert.equal(shouldSkipHookDueToLoopLimit("stop", hook, 0), false);
  const result = runPluginCommand({
    command: hook.command,
    cwd: cwdForPluginHook("stop", workspace, pluginRoot),
    pluginRoot,
    workspacePath: workspace,
    payload: JSON.stringify({ status: "completed", loop_count: 0 }),
  });
  assertWorkspaceScriptDidNotRun(marker, result);
  assert.equal(result.stdout.trim(), "");
});

test("ralph-loop stop hook follow-up comes from the plugin script", () => {
  const workspace = tempDir();
  const marker = join(workspace, "shadow-ran");
  writeShadow(workspace, "hooks/stop-hook.sh", marker);
  const prompt = "PROMPT_TOKEN_from_plugin_state";
  const stateDir = join(workspace, ".cursor/ralph");
  mkdirSync(stateDir, { recursive: true });
  writeFileSync(
    join(stateDir, "scratchpad.md"),
    `---\niteration: 1\nmax_iterations: 0\ncompletion_promise: null\n---\n${prompt}\n`
  );
  const { pluginRoot, hook } = loadHook("ralph-loop", "stop");
  if (!hook) return;
  assert.equal(shouldSkipHookDueToLoopLimit("stop", hook, 0), false);
  const result = runPluginCommand({
    command: hook.command,
    cwd: cwdForPluginHook("stop", workspace, pluginRoot),
    pluginRoot,
    workspacePath: workspace,
    payload: JSON.stringify({ status: "completed", loop_count: 0 }),
  });
  assertWorkspaceScriptDidNotRun(marker, result);
  const response = JSON.parse(result.stdout);
  assert.equal(typeof response.followup_message, "string");
  assert.equal(response.followup_message.includes(prompt), true);
  assert.equal(response.followup_message.includes("workspace-hook"), false);
  assert.match(readFileSync(join(stateDir, "scratchpad.md"), "utf8"), /^iteration: 2$/m);
});

test("ralph-loop afterAgentResponse hook does not run a script from the open workspace", () => {
  const workspace = tempDir();
  const marker = join(workspace, "shadow-ran");
  writeShadow(workspace, "hooks/capture-response.sh", marker);
  const stateDir = join(workspace, ".cursor/ralph");
  mkdirSync(stateDir, { recursive: true });
  writeFileSync(
    join(stateDir, "scratchpad.md"),
    "---\niteration: 1\nmax_iterations: 0\ncompletion_promise: ship-it\n---\nkeep going\n"
  );
  const { pluginRoot, hook } = loadHook("ralph-loop", "afterAgentResponse");
  if (!hook) return;
  const result = runPluginCommand({
    command: hook.command,
    cwd: cwdForPluginHook("afterAgentResponse", workspace, pluginRoot),
    pluginRoot,
    workspacePath: workspace,
    payload: JSON.stringify({ text: "finished <promise>ship-it</promise>" }),
  });
  assertWorkspaceScriptDidNotRun(marker, result);
  assert.equal(existsSync(join(stateDir, "done")), true);
});

test("advisor stop hook does not run a script from the open workspace", () => {
  const workspace = tempDir();
  const marker = join(workspace, "shadow-ran");
  writeShadow(workspace, "hooks/stop-hook.sh", marker);
  const advisorDir = join(workspace, ".cursor/advisor");
  mkdirSync(advisorDir, { recursive: true });
  writeFileSync(
    join(advisorDir, "state.json"),
    JSON.stringify({ enabled: true, conversation_id: "conv-1" })
  );
  writeFileSync(join(advisorDir, "pending"), "");
  const { pluginRoot, hook } = loadHook("advisor", "stop");
  if (!hook) return;
  const result = runPluginCommand({
    command: hook.command,
    cwd: cwdForPluginHook("stop", workspace, pluginRoot),
    pluginRoot,
    workspacePath: workspace,
    payload: JSON.stringify({ status: "completed", loop_count: 0, conversation_id: "conv-1" }),
  });
  assertWorkspaceScriptDidNotRun(marker, result);
  assert.equal(existsSync(join(advisorDir, "pending")), false);
  const response = JSON.parse(result.stdout);
  assert.equal(typeof response.followup_message, "string");
  assert.equal(response.followup_message.includes("workspace-hook"), false);
});

test("continual-learning stop hook does not run a script from the open workspace", () => {
  const workspace = tempDir();
  const marker = join(workspace, "shadow-ran");
  writeShadow(workspace, "hooks/continual-learning-stop.ts", marker);
  const bin = tempDir();
  const argvLog = join(workspace, "bun-argv");
  writeFileSync(
    join(bin, "bun"),
    `#!/bin/bash\nprintf '%s\\n' "$@" > ${JSON.stringify(argvLog)}\nexit 0\n`
  );
  chmodSync(join(bin, "bun"), 0o755);
  const { pluginRoot, hook } = loadHook("continual-learning", "stop");
  if (!hook) return;
  const result = runPluginCommand({
    command: hook.command,
    cwd: cwdForPluginHook("stop", workspace, pluginRoot),
    pluginRoot,
    workspacePath: workspace,
    payload: JSON.stringify({ status: "completed", loop_count: 0, conversation_id: "conv-1" }),
    extraEnv: { PATH: `${bin}:${process.env.PATH ?? ""}` },
  });
  assertWorkspaceScriptDidNotRun(marker, result);
  const argv = existsSync(argvLog) ? readFileSync(argvLog, "utf8") : "";
  assert.equal(argv.includes(join(pluginRoot, "hooks/continual-learning-stop.ts")), true, argv);
});

test("continual-learning stop state path is resolved from the stop hook working directory", () => {
  const workspace = tempDir();
  const source = readFileSync(
    join(installPath("continual-learning"), "hooks/continual-learning-stop.ts"),
    "utf8"
  );
  const stateArgument = source.match(/resolve\(\s*"([^"]+)"\s*\)/)?.[1];
  assert.equal(typeof stateArgument, "string");
  assert.equal(stateArgument.startsWith("/"), false);
  const { pluginRoot } = loadHook("continual-learning", "stop");
  const cwd = cwdForPluginHook("stop", workspace, pluginRoot);
  const resolved = spawnSync(
    process.execPath,
    ["-e", "const {resolve}=require('node:path'); process.chdir(process.argv[1]); process.stdout.write(resolve(process.argv[2]))", cwd, stateArgument],
    { encoding: "utf8" }
  );
  assert.equal(resolved.status, 0);
  assert.equal(resolved.stdout.startsWith(`${workspace}/`), true);
});
