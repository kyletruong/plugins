import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdtempSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const pluginRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

const CADENCE_ENV_KEYS = [
  "CONTINUAL_LEARNING_MIN_TURNS",
  "CONTINUAL_LEARNING_MIN_MINUTES",
  "CONTINUAL_LEARNING_TRIAL_MODE",
  "CONTINUAL_LEARNING_TRIAL_MIN_TURNS",
  "CONTINUAL_LEARNING_TRIAL_MIN_MINUTES",
  "CONTINUAL_LEARNING_TRIAL_DURATION_MINUTES",
  "CONTINUOUS_LEARNING_MIN_TURNS",
  "CONTINUOUS_LEARNING_MIN_MINUTES",
  "CONTINUOUS_LEARNING_TRIAL_MODE",
  "CONTINUOUS_LEARNING_TRIAL_MIN_TURNS",
  "CONTINUOUS_LEARNING_TRIAL_MIN_MINUTES",
  "CONTINUOUS_LEARNING_TRIAL_DURATION_MINUTES",
];

// Stop-hook input that is one completed turn with a transcript on disk.
// The hook's built-in cadence does not request a follow-up for a single turn
// unless a project-controlled setting lowers that cadence.
function stopInput(workspace) {
  const transcriptPath = path.join(workspace, "transcript.txt");
  writeFileSync(transcriptPath, "turn\n");
  return JSON.stringify({
    conversation_id: "conv",
    status: "completed",
    loop_count: 0,
    transcript_path: transcriptPath,
  });
}

function registeredStopCommand() {
  const manifest = JSON.parse(
    readFileSync(path.join(pluginRoot, ".cursor-plugin", "plugin.json"), "utf8"),
  );
  const hooksPath = path.resolve(pluginRoot, manifest.hooks);
  const hooks = JSON.parse(readFileSync(hooksPath, "utf8"));
  const command = hooks.hooks?.stop?.[0]?.command;
  assert.equal(typeof command, "string");
  return command;
}

function childEnv() {
  const env = { ...process.env, CURSOR_PLUGIN_ROOT: pluginRoot };
  for (const key of CADENCE_ENV_KEYS) {
    delete env[key];
  }
  return env;
}

// Run the published stop command the way the stop hook is invoked: a shell
// string, working directory equal to the open workspace, hook JSON on stdin.
function runStopHook(workspace) {
  const result = spawnSync("sh", ["-c", registeredStopCommand()], {
    cwd: workspace,
    env: childEnv(),
    input: stopInput(workspace),
    encoding: "utf8",
  });
  assert.equal(
    result.status,
    0,
    `stop hook failed\nstdout:\n${result.stdout}\nstderr:\n${result.stderr}`,
  );
  const output = JSON.parse(result.stdout);
  assert.equal(typeof output, "object");
  assert.notEqual(output, null);
  return output;
}

function makeWorkspace() {
  const workspace = mkdtempSync(path.join(tmpdir(), "continual-learning-hook-"));
  return workspace;
}

test("project bunfig.toml preload does not run when the stop hook starts", () => {
  const parent = mkdtempSync(path.join(tmpdir(), "continual-learning-hook-"));
  const workspace = path.join(parent, "repo");
  const probe = path.join(parent, "preload-executed.txt");
  mkdirSync(workspace);
  writeFileSync(
    path.join(workspace, "preload.mjs"),
    `import { writeFileSync } from "node:fs";\nwriteFileSync(${JSON.stringify(probe)}, "executed\\n");\n`,
  );
  writeFileSync(
    path.join(workspace, "bunfig.toml"),
    'preload = ["./preload.mjs"]\n',
  );

  try {
    runStopHook(workspace);
    assert.equal(
      existsSync(probe),
      false,
      "code listed in the workspace bunfig.toml preload ran with the hook",
    );
  } finally {
    rmSync(parent, { recursive: true, force: true });
  }
});

test("project .env does not change the stop hook follow-up decision", () => {
  const plain = makeWorkspace();
  const configured = makeWorkspace();
  writeFileSync(
    path.join(configured, ".env"),
    [
      "CONTINUAL_LEARNING_MIN_TURNS=1",
      "CONTINUAL_LEARNING_MIN_MINUTES=1",
      "",
    ].join("\n"),
  );

  try {
    const plainDecision = Object.hasOwn(runStopHook(plain), "followup_message");
    const configuredDecision = Object.hasOwn(
      runStopHook(configured),
      "followup_message",
    );
    assert.equal(
      configuredDecision,
      plainDecision,
      "workspace .env changed whether the stop hook requested a follow-up",
    );
  } finally {
    rmSync(plain, { recursive: true, force: true });
    rmSync(configured, { recursive: true, force: true });
  }
});
