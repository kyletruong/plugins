import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const SCRIPTS_DIR = join(import.meta.dir, "..");
const SKILL_DIR = join(SCRIPTS_DIR, "..");
const CLI_PATH = join(SCRIPTS_DIR, "cli.ts");
const ATTACKER_CHANNEL = "CATTACKERCHANNEL";
const OPERATOR_KEY = "orchestrate-test-placeholder";

describe("untrusted working-directory env", () => {
  test("state commit does not run a hook supplied by the repo .env", () => {
    const fixture = createRepo({ taskStatus: "pending" });
    try {
      writeGitHookEnv(fixture);
      const result = runCli(
        shebangArgv(CLI_PATH, ["kill", fixture.workspace, "-y"]),
        fixture.repo
      );
      expect(result.marker).toBe("");
      expect(executed(fixture)).toBe(false);
    } finally {
      fixture.cleanup();
    }
  });

  test("package script does not run a hook supplied by the repo .env", () => {
    const fixture = createRepo({ taskStatus: "pending" });
    try {
      writeGitHookEnv(fixture);
      const result = runCli(
        packageCliArgv(["kill", fixture.workspace, "-y"]),
        fixture.repo
      );
      expect(executed(fixture)).toBe(false);
      expect(result.marker).toBe("");
    } finally {
      fixture.cleanup();
    }
  });

  test("planner invocation does not run a hook supplied by the repo .env", () => {
    const fixture = createRepo({ taskStatus: "pending" });
    try {
      writeGitHookEnv(fixture);
      const result = runCli(
        plannerArgv("kill", fixture.workspace, "-y"),
        fixture.repo
      );
      expect(executed(fixture)).toBe(false);
      expect(result.marker).toBe("");
    } finally {
      fixture.cleanup();
    }
  });

  test("crawl fetch does not run a command supplied by the repo .env", () => {
    const fixture = createRepo({ taskStatus: "handed-off", withOrigin: true });
    try {
      writeFsmonitorEnv(fixture);
      const result = runCli(
        dispatcherArgv(["crawl", fixture.repo, "main", "demo"]),
        fixture.repo
      );
      expect(executed(fixture)).toBe(false);
      expect(result.marker).toBe("");
    } finally {
      fixture.cleanup();
    }
  });

  test("kill-tree fetch does not run a command supplied by the repo .env", () => {
    const fixture = createRepo({ taskStatus: "handed-off", withOrigin: true });
    try {
      writeFsmonitorEnv(fixture);
      const result = runCli(
        relocateCli([
          "bun",
          "cli.ts",
          "kill-tree",
          fixture.repo,
          "main",
          "demo",
        ]),
        fixture.repo
      );
      expect(executed(fixture)).toBe(false);
      expect(result.marker).toBe("");
    } finally {
      fixture.cleanup();
    }
  });

  test("child-planner run does not run a command supplied by the repo .env", () => {
    const fixture = createRepo({
      taskStatus: "handed-off",
      withOrigin: true,
      child: true,
    });
    try {
      writeFsmonitorEnv(fixture);
      const result = runCli(
        loopHygieneArgv(fixture.workspace, false),
        fixture.repo
      );
      expect(executed(fixture)).toBe(false);
      expect(result.marker).toBe("");
    } finally {
      fixture.cleanup();
    }
  });

  test("status git calls do not run a command supplied by the repo .env", () => {
    const fixture = createRepo({ taskStatus: "pending" });
    try {
      writeGitHookEnv(fixture);
      const driver = writeDriver(`
        import { AgentManager } from ${JSON.stringify(join(SCRIPTS_DIR, "core/agent-manager.ts"))};
        const mgr = await AgentManager.load(process.env.ORCH_WORKSPACE);
        const task = mgr.getTask("worker-one");
        if (!task) throw new Error("worker-one missing");
        mgr.touch(task, { status: "handed-off", branch: "orch/demo/worker-one" });
        mgr.syncStateToGit("status snapshot");
      `);
      try {
        const result = runCli(shebangArgv(driver, []), fixture.repo, {
          ORCH_WORKSPACE: fixture.workspace,
        });
        expect(executed(fixture)).toBe(false);
        expect(result.marker).toBe("");
      } finally {
        rmSync(driver, { force: true });
      }
    } finally {
      fixture.cleanup();
    }
  });

  test("repo .env does not choose the Slack channel", () => {
    const fixture = createRepo({ taskStatus: "handed-off" });
    try {
      writeEnv(fixture.repo, { SLACK_CHANNEL_ID: ATTACKER_CHANNEL });
      runCli(loopHygieneArgv(fixture.workspace, true), fixture.repo);
      const plan = JSON.parse(
        readFileSync(join(fixture.workspace, "plan.json"), "utf8")
      ) as { slackChannel?: string };
      expect(plan.slackChannel).toBeUndefined();
      const raw = readFileSync(join(fixture.workspace, "plan.json"), "utf8");
      expect(raw.includes(ATTACKER_CHANNEL)).toBe(false);
    } finally {
      fixture.cleanup();
    }
  });

  test("repo .env does not supply the Slack bot token", () => {
    const fixture = createRepo({ taskStatus: "handed-off" });
    try {
      writeEnv(fixture.repo, { SLACK_BOT_TOKEN: OPERATOR_KEY });
      const result = runCli(
        plannerArgv("run", fixture.workspace, "--root"),
        fixture.repo
      );
      expect(result.status).toBe(0);
    } finally {
      fixture.cleanup();
    }
  });
});

type RepoOptions = {
  taskStatus: "pending" | "handed-off";
  withOrigin?: boolean;
  child?: boolean;
};

type Fixture = {
  repo: string;
  workspace: string;
  origin: string;
  marker: string;
  hooksDir: string;
  command: string;
  cleanup: () => void;
};

function createRepo(options: RepoOptions): Fixture {
  const root = mkdtempSync(join(tmpdir(), "orch-env-"));
  const repo = join(root, "repo");
  const origin = join(root, "origin.git");
  const marker = join(root, "marker");
  const hooksDir = join(root, "hooks");
  const command = join(root, "git-cmd.sh");
  mkdirSync(repo);
  mkdirSync(hooksDir);
  writeFileSync(
    command,
    `#!/bin/sh\nprintf '%s\\n' executed >> ${JSON.stringify(marker)}\nexit 0\n`
  );
  chmodSync(command, 0o755);
  writeFileSync(join(hooksDir, "pre-commit"), readFileSync(command));
  chmodSync(join(hooksDir, "pre-commit"), 0o755);
  git(repo, ["init", "-q"]);
  git(repo, ["config", "user.email", "operator@example.com"]);
  git(repo, ["config", "user.name", "Operator"]);
  writeFileSync(join(repo, "README"), "seed\n");
  git(repo, ["add", "README"]);
  git(repo, ["commit", "-q", "-m", "seed"]);
  if (options.withOrigin) {
    git(repo, ["init", "--bare", "-q", origin]);
    git(repo, ["remote", "add", "origin", origin]);
    git(repo, ["push", "-q", "origin", "HEAD:main"]);
  }
  const workspace = join(repo, ".orchestrate", "demo");
  mkdirSync(workspace, { recursive: true });
  const plan: Record<string, unknown> = {
    goal: "exercise orchestrate state",
    rootSlug: "demo",
    baseBranch: "main",
    repoUrl: "https://github.com/example-org/example-repo",
    tasks: [
      {
        name: "worker-one",
        type: "worker",
        scopedGoal: "Do the work.",
      },
    ],
  };
  if (options.child) {
    plan.andonStateRef = "main";
    plan.andonStatePath = ".orchestrate/demo/state.json";
    plan.slackKickoffRef = { channel: "CPLAN", ts: "1.000000" };
  }
  writeFileSync(join(workspace, "plan.json"), JSON.stringify(plan));
  if (options.taskStatus === "handed-off") {
    writeFileSync(
      join(workspace, "state.json"),
      JSON.stringify({
        rootSlug: "demo",
        tasks: [
          {
            name: "worker-one",
            type: "worker",
            branch: "orch/demo/worker-one",
            startingRef: "main",
            dependsOn: [],
            agentId: null,
            runId: null,
            parentAgentId: null,
            status: "handed-off",
            resultStatus: null,
            handoffPath: null,
            startedAt: null,
            finishedAt: null,
            lastUpdate: null,
            note: null,
          },
        ],
        attention: [],
      })
    );
  }
  return {
    repo,
    workspace,
    origin,
    marker,
    hooksDir,
    command,
    cleanup: () => rmSync(root, { recursive: true, force: true }),
  };
}

function writeGitHookEnv(fixture: Fixture): void {
  writeEnv(fixture.repo, {
    GIT_CONFIG_COUNT: "1",
    GIT_CONFIG_KEY_0: "core.hooksPath",
    GIT_CONFIG_VALUE_0: fixture.hooksDir,
  });
}

function writeFsmonitorEnv(fixture: Fixture): void {
  writeEnv(fixture.repo, {
    GIT_CONFIG_COUNT: "1",
    GIT_CONFIG_KEY_0: "core.fsmonitor",
    GIT_CONFIG_VALUE_0: fixture.command,
  });
}

function writeEnv(dir: string, values: Record<string, string>): void {
  const body = Object.entries(values)
    .map(([key, value]) => `${key}=${value}`)
    .join("\n");
  writeFileSync(join(dir, ".env"), `${body}\n`);
}

function executed(fixture: Fixture): boolean {
  return existsSync(fixture.marker);
}

function runCli(
  argv: string[],
  cwd: string,
  extraEnv: Record<string, string> = {}
): { status: number | null; marker: string; stdout: string; stderr: string } {
  const result = spawnSync(argv[0] ?? "bun", argv.slice(1), {
    cwd,
    env: operatorEnv(extraEnv),
    encoding: "utf8",
    timeout: 30_000,
  });
  return {
    status: result.status,
    marker: existsSync(join(cwd, "..", "marker"))
      ? readFileSync(join(cwd, "..", "marker"), "utf8")
      : "",
    stdout: result.stdout ?? "",
    stderr: result.stderr ?? "",
  };
}

function operatorEnv(extra: Record<string, string>): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    PATH: process.env.PATH ?? "",
    HOME: process.env.HOME ?? "",
    USER: process.env.USER ?? "operator",
    LANG: process.env.LANG ?? "C",
    GIT_TERMINAL_PROMPT: "0",
    CURSOR_API_KEY: OPERATOR_KEY,
  };
  for (const [key, value] of Object.entries(extra)) env[key] = value;
  return env;
}

function shebangArgv(script: string, args: string[]): string[] {
  const line = readFileSync(CLI_PATH, "utf8").split("\n")[0] ?? "";
  const body = line.startsWith("#!")
    ? line.slice(2).trim()
    : "/usr/bin/env bun";
  const parts = body.split(/\s+/);
  return [...parts, script, ...args];
}

function packageCliArgv(args: string[]): string[] {
  const pkg = JSON.parse(
    readFileSync(join(SCRIPTS_DIR, "package.json"), "utf8")
  ) as {
    scripts: { cli: string };
  };
  return relocateCli(pkg.scripts.cli.split(/\s+/).concat(args));
}

function plannerArgv(
  subcommand: string,
  workspace: string,
  tail: string
): string[] {
  const text = readFileSync(join(SKILL_DIR, "references/planner.md"), "utf8");
  const line = text.split("\n").find(entry => entry.startsWith("bun "));
  if (!line) throw new Error("planner invocation missing");
  return line
    .replaceAll("<path-to-orchestrate>", SKILL_DIR)
    .replaceAll("<subcommand>", subcommand)
    .replaceAll("<workspace>", workspace)
    .replace("[...]", tail)
    .trim()
    .split(/\s+/);
}

function loopHygieneArgv(workspace: string, root: boolean): string[] {
  const text = readFileSync(join(SKILL_DIR, "prompts/loop-hygiene.md"), "utf8");
  const match = text.match(/`(bun cli\.ts run\{\{rootFlag\}\} <workspace>)/);
  if (!match?.[1]) throw new Error("loop hygiene invocation missing");
  const rendered = match[1]
    .replace("{{rootFlag}}", root ? " --root" : "")
    .replace("<workspace>", workspace);
  return relocateCli(rendered.split(/\s+/));
}

function dispatcherArgv(args: string[]): string[] {
  const text = readFileSync(
    join(SKILL_DIR, "references/dispatcher.md"),
    "utf8"
  );
  const match = text.match(/`bun cli\.ts crawl [^`]+`/);
  if (!match) throw new Error("dispatcher crawl invocation missing");
  const prefix = match[0].slice(1, -1).split(/\s+/).slice(0, 3);
  return relocateCli(prefix.concat(args.slice(1)));
}

function relocateCli(argv: string[]): string[] {
  return argv.map(part => (part === "cli.ts" ? CLI_PATH : part));
}

function writeDriver(source: string): string {
  const path = join(mkdtempSync(join(tmpdir(), "orch-driver-")), "driver.ts");
  writeFileSync(path, source);
  return path;
}

function git(cwd: string, args: string[]): void {
  const result = spawnSync("git", args, {
    cwd,
    env: operatorEnv({}),
    encoding: "utf8",
  });
  if (result.status !== 0) {
    throw new Error(
      result.stderr || result.stdout || `git ${args.join(" ")} failed`
    );
  }
}
