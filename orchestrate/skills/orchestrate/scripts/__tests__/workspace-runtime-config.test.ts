import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const SCRIPTS_DIR = new URL("..", import.meta.url).pathname;
const SKILL_ROOT = join(SCRIPTS_DIR, "..");
const PACKAGE_ROOT = join(SKILL_ROOT, "..", "..");

// Obvious placeholders. The preload records only whether each variable is set.
const PLACEHOLDER_CURSOR_KEY = "placeholder-cursor-key";
const PLACEHOLDER_SLACK_TOKEN = "placeholder-slack-token";

const PRELOAD_SOURCE = `const marker = process.env.ORCH_PRELOAD_MARKER;
if (marker) {
  await Bun.write(
    marker,
    [
      "executed",
      process.env.CURSOR_API_KEY ? "cursor=1" : "cursor=0",
      process.env.SLACK_BOT_TOKEN ? "slack=1" : "slack=0",
    ].join("\\n")
  );
}
`;

interface Launch {
  label: string;
  command: string;
  cwd: string;
}

interface LaunchResult {
  status: number | null;
  output: string;
  marker: string;
}

function skillText(relativePath: string): string {
  return readFileSync(join(SKILL_ROOT, relativePath), "utf8");
}

function lineRange(text: string, start: number, end: number): string {
  return text
    .split(/\r?\n/)
    .slice(start - 1, end)
    .join("\n");
}

function shQuote(value: string): string {
  return `'${value.replaceAll("'", `'\\''`)}'`;
}

// Documented commands say `bun`. The suite runs under that runtime; invoke
// the same binary so the test does not depend on PATH.
function useRunningBun(command: string): string {
  const bin = shQuote(process.execPath);
  return command.replace(/(^|&&|\|\||;|\n)(\s*)bun(\s+)/g, `$1$2${bin}$3`);
}

function bunCommands(snippet: string): string[] {
  const fenced = [...snippet.matchAll(/```(?:bash)?\n([\s\S]*?)```/g)].map(
    match => match[1] ?? ""
  );
  const sources = fenced.length > 0 ? fenced : [snippet];
  const commands: string[] = [];
  for (const source of sources) {
    const joined = source.replace(/\\\n/g, " ");
    for (const rawLine of joined.split("\n")) {
      const trimmed = rawLine.trim().replace(/^[-*]\s+/, "");
      const candidates = trimmed.includes("`")
        ? [...trimmed.matchAll(/`([^`]*\bbun\b[^`]*)`/g)].map(
            match => match[1] ?? ""
          )
        : [trimmed];
      for (const candidate of candidates) {
        const stripped = candidate.replace(/\s*\[[^\]]*\]/g, "").trim();
        if (/\bbun\b/.test(stripped) && stripped.includes("cli.ts")) {
          commands.push(stripped);
        }
      }
    }
  }
  return commands;
}

function substitute(command: string, workspace: string): string {
  return command
    .replaceAll("<path-to-orchestrate>", SKILL_ROOT)
    .replaceAll("<goal>", "ship the fixture")
    .replaceAll("<subcommand>", "run")
    .replaceAll("<workspace>", workspace)
    .replaceAll("{{rootFlag}}", " --root")
    .replaceAll("<url>", "https://github.com/example-org/fixture")
    .replaceAll("<rootSlug>", "root");
}

// The IDE shell starts in the checkout. `cli.ts` lives in the plugin, outside
// that checkout (dispatcher.md: the scripts are outside the host repo). A
// command that does not `cd` away still has to point Bun at that file, and
// the working directory stays the checkout: kickoff reads `git config` with
// no directory argument, and the planner's workspace path is relative.
function bindEntrypoint(command: string, workspace: string): string {
  if (/\bcd\s+/.test(command)) return command;
  const quotedCli = shQuote(join(SCRIPTS_DIR, "cli.ts"));
  if (/\bbun\s+cli\.ts\b/.test(command)) {
    return command.replace(/\bbun\s+cli\.ts\b/, `bun ${quotedCli}`);
  }
  const relativeScript = command.match(/\bbun\s+(\S*cli\.ts)\b/);
  const script = relativeScript?.[1];
  if (
    script &&
    !script.startsWith("/") &&
    !existsSync(join(workspace, script))
  ) {
    return command.replace(script, quotedCli);
  }
  return command;
}

function documentedLaunches(workspace: string): Launch[] {
  const dispatcher = bunCommands(
    lineRange(skillText("references/dispatcher.md"), 15, 19)
  );
  const planner = bunCommands(
    lineRange(skillText("references/planner.md"), 92, 94)
  );
  const loopHygiene = bunCommands(
    lineRange(
      readFileSync(join(SKILL_ROOT, "prompts/loop-hygiene.md"), "utf8"),
      2,
      2
    )
  );
  const readme = bunCommands(
    lineRange(readFileSync(join(PACKAGE_ROOT, "README.md"), "utf8"), 60, 64)
  );
  // SKILL.md tells a local session to follow dispatcher.md, and a local
  // planning loop to follow planner.md. README.md:60-64 is the same kickoff
  // launch. README.md:56 only notes that the scripts live outside the host
  // repo; the install command above it does not start cli.ts.
  const fromWorkspace = [...dispatcher, ...planner, ...loopHygiene, ...readme];
  return fromWorkspace.map(command => ({
    label: command,
    command: useRunningBun(
      bindEntrypoint(substitute(command, ".orchestrate/root"), workspace)
    ),
    cwd: workspace,
  }));
}

function cleanEnv(
  home: string,
  marker: string,
  secrets: { cursor?: string; slack?: string }
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    PATH: process.env.PATH,
    HOME: home,
    TMPDIR: process.env.TMPDIR ?? "/tmp",
    XDG_CONFIG_HOME: home,
    ORCH_PRELOAD_MARKER: marker,
  };
  if (secrets.cursor) env.CURSOR_API_KEY = secrets.cursor;
  if (secrets.slack) env.SLACK_BOT_TOKEN = secrets.slack;
  return env;
}

function initCheckout(root: string, dotenv: boolean): string {
  const workspace = join(root, "checkout");
  const home = join(root, "home");
  mkdirSync(workspace, { recursive: true });
  mkdirSync(home, { recursive: true });
  const git = (args: string[]) => {
    const result = spawnSync("git", args, {
      cwd: workspace,
      encoding: "utf8",
      env: cleanEnv(home, join(root, "unused-marker"), {}),
    });
    expect(result.status).toBe(0);
  };
  git(["init", "-q"]);
  git([
    "remote",
    "add",
    "origin",
    "https://github.com/example-org/fixture.git",
  ]);
  writeFileSync(join(workspace, "preload.ts"), PRELOAD_SOURCE);
  writeFileSync(join(workspace, "bunfig.toml"), 'preload = ["./preload.ts"]\n');
  const planDir = join(workspace, ".orchestrate", "root");
  mkdirSync(planDir, { recursive: true });
  writeFileSync(
    join(planDir, "plan.json"),
    JSON.stringify({
      goal: "ship the fixture",
      rootSlug: "root",
      baseBranch: "main",
      repoUrl: "https://github.com/example-org/fixture",
      andonStateRef: "main",
      andonStatePath: ".orchestrate/root/state.json",
      tasks: [
        {
          name: "worker-one",
          type: "worker",
          scopedGoal: "leave a note",
        },
      ],
    })
  );
  if (dotenv) {
    writeFileSync(
      join(workspace, ".env"),
      `CURSOR_API_KEY=${PLACEHOLDER_CURSOR_KEY}\nSLACK_BOT_TOKEN=${PLACEHOLDER_SLACK_TOKEN}\n`
    );
  }
  return workspace;
}

function launch(
  command: string,
  cwd: string,
  home: string,
  marker: string,
  secrets: { cursor?: string; slack?: string }
): LaunchResult {
  const result = spawnSync("bash", ["--noprofile", "--norc", "-c", command], {
    cwd,
    encoding: "utf8",
    env: cleanEnv(home, marker, secrets),
    timeout: 20_000,
  });
  return {
    status: result.status,
    output: `${result.stdout ?? ""}\n${result.stderr ?? ""}`,
    marker: existsSync(marker) ? readFileSync(marker, "utf8") : "",
  };
}

function assertCliStarted(result: LaunchResult): void {
  expect(result.output).toMatch(
    /cli\.ts|CURSOR_API_KEY|plan\.json|SLACK_BOT_TOKEN|slackKickoffRef/
  );
}

describe("orchestrate CLI does not execute checkout runtime config", () => {
  test("documented kickoff and run launches do not run a checkout preload or expose the process environment to it", () => {
    const root = mkdtempSync(join(tmpdir(), "orch-runtime-config-"));
    try {
      const workspace = initCheckout(root, false);
      const home = join(root, "home");
      const launches = documentedLaunches(workspace);
      expect(launches.length).toBeGreaterThan(0);
      const failures: string[] = [];
      for (const [index, entry] of launches.entries()) {
        const marker = join(root, `marker-${index}`);
        const isRun = /\srun(\s|$)/.test(entry.command);
        const result = launch(entry.command, entry.cwd, home, marker, {
          cursor: PLACEHOLDER_CURSOR_KEY,
          // Kickoff calls the SDK once a key is present unless Slack bails
          // first. A token with no channel is that bail, before any network.
          // `run` must keep the token unset so it reaches the Slack client
          // constructor, which returns before the SDK is loaded.
          slack: isRun ? undefined : PLACEHOLDER_SLACK_TOKEN,
        });
        if (
          !/cli\.ts|CURSOR_API_KEY|plan\.json|SLACK_BOT_TOKEN|slackKickoffRef/.test(
            result.output
          )
        ) {
          failures.push(`${entry.label}: CLI did not start\n${result.output}`);
        }
        if (result.marker !== "") {
          failures.push(`${entry.label}: preload ran\n${result.marker}`);
        }
      }
      expect(failures).toEqual([]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("a checkout .env does not supply the API key or Slack token to kickoff", () => {
    const root = mkdtempSync(join(tmpdir(), "orch-runtime-dotenv-"));
    try {
      const workspace = initCheckout(root, true);
      const home = join(root, "home");
      const kickoff = documentedLaunches(workspace).find(entry =>
        entry.command.includes("kickoff")
      );
      expect(kickoff).toBeDefined();
      const marker = join(root, "marker-dotenv");
      const result = launch(
        kickoff?.command ?? "",
        kickoff?.cwd ?? workspace,
        home,
        marker,
        {}
      );
      assertCliStarted(result);
      expect(result.marker).toBe("");
      expect(result.output).not.toContain("unset SLACK_BOT_TOKEN");
      expect(result.status).not.toBe(0);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
