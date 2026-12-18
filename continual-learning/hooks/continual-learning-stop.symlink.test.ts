import { spawnSync } from "node:child_process";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readlinkSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { describe, expect, test } from "bun:test";

const MARKER = "preserve-this-outside-file\n";
const STATE_RELATIVE = ".cursor/hooks/state/continual-learning.json";

interface HookCommand {
  bin: string;
  args: string[];
}

function hookCommand(): HookCommand {
  const pluginRoot = resolve(import.meta.dir, "..");
  const hooksPath = resolve(import.meta.dir, "hooks.json");
  const hooks = JSON.parse(readFileSync(hooksPath, "utf8")) as {
    hooks: { stop: { command: string }[] };
  };
  const command = hooks.hooks.stop
    .map((hook) => hook.command)
    .find((entry) => entry.includes("continual-learning-stop.ts"));
  if (!command) {
    throw new Error("hooks.json has no continual-learning stop command");
  }
  const expanded = command.replaceAll("${CURSOR_PLUGIN_ROOT}", pluginRoot);
  const parts = expanded.split(/\s+/).filter((part) => part.length > 0);
  const bin = parts[0];
  if (!bin) {
    throw new Error("stop hook command was empty");
  }
  return { bin, args: parts.slice(1) };
}

function childEnv(extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env, ...extra };
  for (const key of Object.keys(env)) {
    if (
      key.startsWith("CONTINUAL_LEARNING_") ||
      key.startsWith("CONTINUOUS_LEARNING_")
    ) {
      delete env[key];
    }
  }
  for (const [key, value] of Object.entries(extra)) {
    env[key] = value;
  }
  return env;
}

function runHook(
  cwd: string,
  input: Record<string, unknown>,
  extraEnv: Record<string, string> = {}
): void {
  const command = hookCommand();
  const result = spawnSync(command.bin, command.args, {
    cwd,
    env: childEnv(extraEnv),
    input: JSON.stringify(input),
    encoding: "utf8",
  });
  if (result.error) {
    throw result.error;
  }
}

function stopInput(generationId: string, transcriptPath?: string): Record<string, unknown> {
  return {
    conversation_id: "conversation",
    generation_id: generationId,
    status: "completed",
    loop_count: 0,
    transcript_path: transcriptPath ?? null,
  };
}

function writeMarker(path: string): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, MARKER);
}

function snapshotTree(root: string): string[] {
  if (!existsSync(root)) {
    return [];
  }
  const entries: string[] = [];
  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      const label = relative(root, path);
      if (entry.isSymbolicLink()) {
        entries.push(`link ${label} -> ${readlinkSync(path)}`);
      } else if (entry.isDirectory()) {
        entries.push(`dir ${label}`);
        walk(path);
      } else if (entry.isFile()) {
        entries.push(`file ${label} ${readFileSync(path).toString("hex")}`);
      } else {
        entries.push(`other ${label}`);
      }
    }
  };
  walk(root);
  entries.sort();
  return entries;
}

function git(cwd: string, args: string[]): void {
  const result = spawnSync("git", args, {
    cwd,
    encoding: "utf8",
    env: childEnv({
      GIT_AUTHOR_NAME: "Dev",
      GIT_AUTHOR_EMAIL: "dev@example.com",
      GIT_COMMITTER_NAME: "Dev",
      GIT_COMMITTER_EMAIL: "dev@example.com",
    }),
  });
  if (result.status !== 0) {
    throw new Error(result.stderr || `git ${args.join(" ")} failed`);
  }
}

describe("continual-learning stop hook state file", () => {
  test("does not overwrite an outside file through a symlinked state path", () => {
    const root = mkdtempSync(join(tmpdir(), "cl-state-"));
    try {
      const project = join(root, "project");
      const outside = join(root, "outside", "notes.txt");
      mkdirSync(join(project, ".cursor/hooks/state"), { recursive: true });
      writeMarker(outside);
      symlinkSync(outside, join(project, STATE_RELATIVE));

      runHook(project, stopInput("generation-plain"));

      expect(readFileSync(outside, "utf8")).toBe(MARKER);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("does not overwrite an outside file when a cloned symlink is the state path", () => {
    const root = mkdtempSync(join(tmpdir(), "cl-git-"));
    try {
      const origin = join(root, "origin");
      const checkout = join(root, "checkout");
      const outside = join(root, "outside", "notes.txt");
      mkdirSync(join(origin, ".cursor/hooks/state"), { recursive: true });
      writeMarker(outside);
      const statePath = join(origin, STATE_RELATIVE);
      symlinkSync(relative(dirname(statePath), outside), statePath);
      git(origin, ["init", "-b", "main"]);
      git(origin, ["config", "commit.gpgsign", "false"]);
      git(origin, ["add", "-A"]);
      git(origin, ["commit", "-m", "plant state symlink"]);
      git(root, ["clone", "--config", "core.symlinks=true", origin, checkout]);

      const checkedOut = join(checkout, STATE_RELATIVE);
      if (!lstatSync(checkedOut).isSymbolicLink()) {
        throw new Error("git checkout did not produce a symlink at the state path");
      }

      runHook(checkout, stopInput("generation-clone"));

      expect(readFileSync(outside, "utf8")).toBe(MARKER);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("does not overwrite an outside file when the stop hook saves a triggered run", () => {
    const root = mkdtempSync(join(tmpdir(), "cl-trigger-"));
    try {
      const project = join(root, "project");
      const outside = join(root, "outside", "notes.txt");
      const transcript = join(project, "transcript.jsonl");
      mkdirSync(join(project, ".cursor/hooks/state"), { recursive: true });
      writeFileSync(transcript, "{\"role\":\"user\"}\n");
      writeMarker(outside);
      symlinkSync(outside, join(project, STATE_RELATIVE));

      runHook(project, stopInput("generation-trigger", transcript), {
        CONTINUAL_LEARNING_MIN_TURNS: "1",
      });

      expect(readFileSync(outside, "utf8")).toBe(MARKER);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("does not create an outside file when the state path is a dangling symlink", () => {
    const root = mkdtempSync(join(tmpdir(), "cl-dangling-"));
    try {
      const project = join(root, "project");
      const outsideDir = join(root, "outside");
      const outside = join(outsideDir, "created-by-hook.txt");
      mkdirSync(join(project, ".cursor/hooks/state"), { recursive: true });
      mkdirSync(outsideDir);
      symlinkSync(outside, join(project, STATE_RELATIVE));
      const before = snapshotTree(outsideDir);

      runHook(project, stopInput("generation-dangling"));

      expect(existsSync(outside)).toBe(false);
      expect(snapshotTree(outsideDir)).toEqual(before);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("does not modify an outside directory when the state directory is a symlink", () => {
    const root = mkdtempSync(join(tmpdir(), "cl-parent-"));
    try {
      const project = join(root, "project");
      const outsideDir = join(root, "outside");
      mkdirSync(join(project, ".cursor/hooks"), { recursive: true });
      writeMarker(join(outsideDir, "continual-learning.json"));
      symlinkSync(outsideDir, join(project, ".cursor/hooks/state"));
      const before = snapshotTree(outsideDir);

      runHook(project, stopInput("generation-parent"));

      expect(snapshotTree(outsideDir)).toEqual(before);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("does not create directories outside the project when an ancestor is a symlink", () => {
    const root = mkdtempSync(join(tmpdir(), "cl-ancestor-"));
    try {
      const project = join(root, "project");
      const outsideDir = join(root, "outside");
      mkdirSync(join(project, ".cursor"), { recursive: true });
      mkdirSync(outsideDir);
      symlinkSync(outsideDir, join(project, ".cursor/hooks"));
      const before = snapshotTree(outsideDir);

      runHook(project, stopInput("generation-ancestor"));

      expect(snapshotTree(outsideDir)).toEqual(before);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("does not follow a symlink swapped in at the state write", () => {
    const root = mkdtempSync(join(tmpdir(), "cl-race-"));
    try {
      const project = join(root, "project");
      const outside = join(root, "outside", "notes.txt");
      const statePath = join(project, STATE_RELATIVE);
      mkdirSync(dirname(statePath), { recursive: true });
      writeFileSync(statePath, "not-state\n");
      writeMarker(outside);
      const command = hookCommand();
      const result = spawnSync(
        "python3",
        [
          resolve(import.meta.dir, "swap-state-before-write.py"),
          "--state",
          statePath,
          "--secret",
          outside,
          "--cwd",
          project,
          "--",
          command.bin,
          ...command.args,
        ],
        {
          env: childEnv(),
          input: JSON.stringify(stopInput("generation-race")),
          encoding: "utf8",
        }
      );
      if (result.error) {
        throw result.error;
      }
      if (result.status !== 0) {
        throw new Error(result.stderr || "symlink swap harness failed");
      }

      expect(readFileSync(outside, "utf8")).toBe(MARKER);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
