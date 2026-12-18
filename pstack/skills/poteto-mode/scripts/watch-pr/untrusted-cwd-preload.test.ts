import { expect, it } from "bun:test";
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
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const SOURCE_ENTRY = "pstack/skills/poteto-mode/scripts/watch-pr/watch-pr";
const HARNESS_ENTRY =
  "harness/pstack/claude-code/skills/poteto-mode/scripts/watch-pr/watch-pr";

const INVOCATIONS: readonly (readonly string[])[] = [
  ["--status-only", "--max-query-errors", "1"],
  [
    "--queued-stack",
    "--stack-prs",
    "1",
    "--interval",
    "1",
    "--timeout",
    "1",
    "--max-query-errors",
    "1",
  ],
];

interface WatchRun {
  readonly entry: string;
  readonly args: readonly string[];
  readonly executedCheckoutPreload: boolean;
  readonly queriedCheckout: boolean;
  readonly spawnError: string | null;
}

function repoRoot(): string {
  let dir = dirname(fileURLToPath(import.meta.url));
  for (let i = 0; i < 12; i++) {
    if (existsSync(join(dir, SOURCE_ENTRY)) && existsSync(join(dir, HARNESS_ENTRY)))
      return dir;
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  throw new Error("could not find the pstack and harness watch-pr entrypoints");
}

function forceBootstrapRestart(scriptPath: string): void {
  const scriptsDir = dirname(dirname(scriptPath));
  const keyPath = join(
    scriptsDir,
    "node_modules",
    ".poteto-mode-tools-install-key"
  );
  if (existsSync(keyPath)) writeFileSync(keyPath, "stale-for-security-test\n");
}

function writeExecutable(path: string, contents: string): void {
  writeFileSync(path, contents);
  chmodSync(path, 0o755);
}

it("does not run a checkout bunfig preload during status or shipping checks", () => {
  if (!process.execPath.endsWith(`${join("bin", "bun")}`) && !process.execPath.endsWith("/bun"))
    throw new Error(`this test must run on bun, not ${process.execPath}`);

  const root = repoRoot();
  const scratch = mkdtempSync(join(tmpdir(), "watch-pr-untrusted-cwd-"));
  const checkout = join(scratch, "checkout");
  const marker = join(scratch, "preload-executed");
  const toolLog = join(scratch, "tool-log");
  const bin = join(scratch, "bin");
  try {
    mkdirSync(checkout, { recursive: true });
    mkdirSync(bin);
    const init = spawnSync("git", ["init"], { cwd: checkout, encoding: "utf8" });
    expect(init.status).toBe(0);
    const remote = spawnSync(
      "git",
      ["remote", "add", "origin", "https://github.com/example/untrusted.git"],
      { cwd: checkout, encoding: "utf8" }
    );
    expect(remote.status).toBe(0);
    writeFileSync(
      join(checkout, "bunfig.toml"),
      'preload = ["./pstack-preload-canary.js"]\n'
    );
    writeFileSync(
      join(checkout, "pstack-preload-canary.js"),
      `import { appendFileSync } from "node:fs";\nappendFileSync(${JSON.stringify(marker)}, "executed\\n");\n`
    );
    const stub = [
      "#!/bin/sh",
      "printf '%s\\n' \"$PWD\" >> \"$PSTACK_TOOL_LOG\"",
      "printf '%s\\n' \"$*\" >> \"$PSTACK_TOOL_LOG\"",
      "exit 1",
      "",
    ].join("\n");
    writeExecutable(join(bin, "git"), stub);
    writeExecutable(join(bin, "gh"), stub);

    const runs: WatchRun[] = [];
    for (const entry of [join(root, SOURCE_ENTRY), join(root, HARNESS_ENTRY)]) {
      for (const args of INVOCATIONS) {
        rmSync(marker, { force: true });
        rmSync(toolLog, { force: true });
        forceBootstrapRestart(entry);
        const result = spawnSync(entry, args, {
          cwd: checkout,
          encoding: "utf8",
          timeout: 120_000,
          env: {
            ...process.env,
            PSTACK_TOOL_LOG: toolLog,
            PATH: `${bin}:${dirname(process.execPath)}:${process.env.PATH ?? ""}`,
          },
        });
        const log = existsSync(toolLog) ? readFileSync(toolLog, "utf8") : "";
        runs.push({
          entry,
          args,
          executedCheckoutPreload: existsSync(marker),
          queriedCheckout: log.split("\n").includes(checkout),
          spawnError: result.error?.message ?? null,
        });
      }
    }
    expect(runs).toEqual(
      runs.map((run) => ({
        ...run,
        executedCheckoutPreload: false,
        queriedCheckout: true,
        spawnError: null,
      }))
    );
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
});
