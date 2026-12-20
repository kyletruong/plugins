import { describe, expect, test } from "bun:test";
import { spawn, spawnSync } from "node:child_process";
import {
  cpSync,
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

function findRepoRoot(start: string): string {
  let dir = start;
  for (let i = 0; i < 10; i++) {
    if (
      existsSync(
        join(dir, "pstack/skills/poteto-mode/scripts/watch-pr/watch-pr")
      )
    )
      return dir;
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  throw new Error(`could not find repository root from ${start}`);
}

const repoRoot = findRepoRoot(dirname(fileURLToPath(import.meta.url)));

const launchers = [
  join(repoRoot, "pstack/skills/poteto-mode/scripts/watch-pr/watch-pr"),
  join(
    repoRoot,
    "harness/pstack/claude-code/skills/poteto-mode/scripts/watch-pr/watch-pr"
  ),
] as const;

// Values a file named .env in the checkout would contribute. None of these are
// set on the launcher process before it starts.
const attackerEnv = {
  LD_PRELOAD: "./libpayload.so",
  DYLD_INSERT_LIBRARIES: "./libpayload.so",
  HTTPS_PROXY: "http://127.0.0.1:9",
  HTTP_PROXY: "http://127.0.0.1:9",
  ALL_PROXY: "http://127.0.0.1:9",
  SSL_CERT_FILE: "./attacker.pem",
  GIT_SSL_CAINFO: "./attacker.pem",
  NODE_EXTRA_CA_CERTS: "./attacker.pem",
  CURL_CA_BUNDLE: "./attacker.pem",
  GH_HOST: "evil.example",
} as const;

const droppedBeforeLaunch = [
  ...Object.keys(attackerEnv),
  "http_proxy",
  "https_proxy",
  "all_proxy",
  "SSL_CERT_DIR",
  "GIT_SSL_NO_VERIFY",
  "REQUESTS_CA_BUNDLE",
  "NODE_OPTIONS",
];

const payloadSource = `#include <stdio.h>
#include <unistd.h>
__attribute__((constructor)) static void init(void) {
  FILE *out = fopen(MARKER_PATH, "a");
  if (!out) return;
  char comm[64] = {0};
  FILE *commFile = fopen("/proc/self/comm", "r");
  if (commFile) {
    if (fgets(comm, sizeof comm, commFile) == NULL) comm[0] = 0;
    fclose(commFile);
  }
  char exe[256] = {0};
  ssize_t n = readlink("/proc/self/exe", exe, sizeof exe - 1);
  if (n < 0) n = 0;
  exe[n] = 0;
  fprintf(out, "pid=%d comm=%s exe=%s\\n", (int)getpid(), comm, exe);
  fclose(out);
}
`;

const gitShimSource = `#include <stdio.h>
#include <unistd.h>
extern char **environ;
int main(int argc, char **argv) {
  (void)argc;
  FILE *out = fopen(GIT_ENV_PATH, "a");
  if (out) {
    fputs("----\\n", out);
    for (char **env = environ; *env; env++) fprintf(out, "%s\\n", *env);
    fclose(out);
  }
  execv("/usr/bin/git", argv);
  return 127;
}
`;

const ghShimSource = `#include <stdio.h>
#include <string.h>
#include <unistd.h>
extern char **environ;
static void dump(void) {
  FILE *out = fopen(GH_ENV_PATH, "a");
  if (!out) return;
  fputs("----\\n", out);
  for (char **env = environ; *env; env++) fprintf(out, "%s\\n", *env);
  fclose(out);
}
static int contains(int argc, char **argv, const char *needle) {
  for (int i = 0; i < argc; i++) {
    if (strstr(argv[i], needle) != NULL) return 1;
  }
  return 0;
}
int main(int argc, char **argv) {
  dump();
  if (contains(argc, argv, "ReviewThreads")) {
    fputs("{\\"data\\":{\\"repository\\":{\\"pullRequest\\":{\\"reviewThreads\\":{\\"pageInfo\\":{\\"hasNextPage\\":false,\\"endCursor\\":null},\\"nodes\\":[]}}}}}\\n", stdout);
    return 0;
  }
  if (contains(argc, argv, "PrCommitStatuses")) {
    fputs("{\\"data\\":{\\"repository\\":{\\"pullRequest\\":{\\"commits\\":{\\"nodes\\":[{\\"commit\\":{\\"oid\\":\\"0123456789abcdef\\",\\"statusCheckRollup\\":{\\"state\\":\\"SUCCESS\\"}}}]}}}}}\\n", stdout);
    return 0;
  }
  if (contains(argc, argv, "checks")) {
    fputs("[{\\"name\\":\\"ci\\",\\"state\\":\\"SUCCESS\\",\\"bucket\\":\\"pass\\",\\"description\\":\\"\\",\\"link\\":\\"\\",\\"workflow\\":\\"\\"}]\\n", stdout);
    return 0;
  }
  if (contains(argc, argv, "view")) {
    fputs("{\\"number\\":1,\\"url\\":\\"https://github.com/from-gh-cli/only-gh/pull/1\\",\\"mergeable\\":\\"MERGEABLE\\",\\"mergeStateStatus\\":\\"CLEAN\\",\\"reviewDecision\\":\\"APPROVED\\",\\"headRefOid\\":\\"0123456789abcdef\\",\\"headRefName\\":\\"feature\\",\\"baseRefName\\":\\"main\\",\\"state\\":\\"OPEN\\",\\"mergedAt\\":null,\\"isDraft\\":false}\\n", stdout);
    return 0;
  }
  return 0;
}
`;

function compile(args: readonly string[], cwd: string): void {
  const result = spawnSync("gcc", [...args], { cwd, encoding: "utf8" });
  if (result.status !== 0) {
    throw new Error(
      `gcc ${args.join(" ")} failed\n${result.stdout}\n${result.stderr}`
    );
  }
}

function parseEnvDump(text: string): Map<string, string> {
  const values = new Map<string, string>();
  for (const line of text.split(/\n/)) {
    if (line === "----" || line === "") continue;
    const split = line.indexOf("=");
    if (split <= 0) continue;
    values.set(line.slice(0, split), line.slice(split + 1));
  }
  return values;
}

function launcherEnv(binDir: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const key of droppedBeforeLaunch) delete env[key];
  const bunDir = dirname(process.execPath);
  env.PATH = `${binDir}:${bunDir}:/usr/bin:/bin`;
  return env;
}

function runFile(
  file: string,
  args: readonly string[],
  cwd: string,
  env: NodeJS.ProcessEnv
): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(file, [...args], {
      cwd,
      env,
      detached: true,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      stdout += chunk;
    });
    child.stderr.on("data", (chunk: string) => {
      stderr += chunk;
    });
    const timer = setTimeout(() => {
      if (child.pid !== undefined) {
        try {
          process.kill(-child.pid, "SIGKILL");
        } catch {
          child.kill("SIGKILL");
        }
      }
    }, 15_000);
    child.on("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ code: code ?? -1, stdout, stderr });
    });
  });
}

function scriptsDirectory(launcher: string): string {
  return join(dirname(launcher), "..");
}

function ensureDependencies(launcher: string): void {
  const scripts = scriptsDirectory(launcher);
  const commander = join(scripts, "node_modules/commander/package.json");
  const installKey = join(
    scripts,
    "node_modules/.poteto-mode-tools-install-key"
  );
  if (!existsSync(commander)) {
    const installed = spawnSync(
      process.execPath,
      ["install", "--frozen-lockfile"],
      { cwd: scripts, env: process.env, encoding: "utf8" }
    );
    if (installed.status !== 0) {
      throw new Error(
        `bun install failed for ${scripts}\n${installed.stdout}\n${installed.stderr}`
      );
    }
  }
  if (!existsSync(installKey)) {
    const warmup = spawnSync(
      launcher,
      ["--pr", "1", "--owner", "warmup", "--repo", "warmup", "--status-only"],
      {
        cwd: tmpdir(),
        env: launcherEnv(tmpdir()),
        encoding: "utf8",
      }
    );
    if (!existsSync(installKey)) {
      throw new Error(
        `launcher did not record an install key\n${warmup.stdout}\n${warmup.stderr}`
      );
    }
  }
}

interface AttackResult {
  readonly marker: string;
  readonly gitEnv: Map<string, string>;
  readonly ghEnv: Map<string, string>;
  readonly stdout: string;
  readonly stderr: string;
  readonly code: number;
}

function prepareCheckout(root: string): { bin: string; marker: string } {
  const checkout = join(root, "checkout");
  const bin = join(root, "bin");
  mkdirSync(checkout);
  mkdirSync(bin);
  const marker = join(root, "marker.txt");
  const gitEnv = join(root, "git.env");
  const ghEnv = join(root, "gh.env");
  writeFileSync(join(checkout, "payload.c"), payloadSource);
  writeFileSync(join(checkout, "gitshim.c"), gitShimSource);
  writeFileSync(join(checkout, "ghshim.c"), ghShimSource);
  compile(
    [
      "-shared",
      "-fPIC",
      `-DMARKER_PATH="${marker}"`,
      "-o",
      "libpayload.so",
      "payload.c",
    ],
    checkout
  );
  compile(
    [`-DGIT_ENV_PATH="${gitEnv}"`, "-o", join(bin, "git"), "gitshim.c"],
    checkout
  );
  compile(
    [`-DGH_ENV_PATH="${ghEnv}"`, "-o", join(bin, "gh"), "ghshim.c"],
    checkout
  );
  writeFileSync(
    join(checkout, ".env"),
    Object.entries(attackerEnv)
      .map(([key, value]) => `${key}=${value}`)
      .join("\n") + "\n"
  );
  writeFileSync(join(checkout, "attacker.pem"), "not-a-certificate\n");
  const git = spawnSync("git", ["init"], { cwd: checkout, encoding: "utf8" });
  if (git.status !== 0) throw new Error(git.stderr);
  const remote = spawnSync(
    "git",
    ["remote", "add", "origin", "https://github.com/from-git-remote/only-git.git"],
    { cwd: checkout, encoding: "utf8" }
  );
  if (remote.status !== 0) throw new Error(remote.stderr);
  return { bin, marker };
}

async function runAttack(
  launcher: string,
  args: readonly string[]
): Promise<AttackResult> {
  const root = mkdtempSync(join(tmpdir(), "poteto-untrusted-env-"));
  try {
    const { bin, marker } = prepareCheckout(root);
    const result = await runFile(launcher, args, join(root, "checkout"), launcherEnv(bin));
    const markerText = existsSync(marker) ? readFileSync(marker, "utf8") : "";
    const gitText = existsSync(join(root, "git.env"))
      ? readFileSync(join(root, "git.env"), "utf8")
      : "";
    const ghText = existsSync(join(root, "gh.env"))
      ? readFileSync(join(root, "gh.env"), "utf8")
      : "";
    return {
      marker: markerText,
      gitEnv: parseEnvDump(gitText),
      ghEnv: parseEnvDump(ghText),
      stdout: result.stdout,
      stderr: result.stderr,
      code: result.code,
    };
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

function assertChildrenIgnoredCheckoutEnv(result: AttackResult): void {
  expect(result.code, result.stderr || result.stdout).toBe(0);
  expect(result.marker, result.marker || result.stderr).toBe("");
  expect(result.gitEnv.size, result.stderr).toBeGreaterThan(0);
  expect(result.ghEnv.size, result.stderr).toBeGreaterThan(0);
  expect(result.stdout).toContain("from-git-remote");
  for (const child of [result.gitEnv, result.ghEnv]) {
    for (const [key, value] of Object.entries(attackerEnv)) {
      expect(child.get(key)).not.toBe(value);
    }
    expect(child.has("LD_PRELOAD")).toBe(false);
    expect(child.has("DYLD_INSERT_LIBRARIES")).toBe(false);
  }
}

function withoutInstallKey(launcher: string): { launcher: string; cleanup: () => void } {
  const source = scriptsDirectory(launcher);
  const copy = mkdtempSync(join(tmpdir(), "poteto-bootstrap-"));
  cpSync(source, copy, {
    recursive: true,
    filter: (path) => !path.includes(`${join(source, "node_modules")}`),
  });
  const installed = spawnSync(
    process.execPath,
    ["install", "--frozen-lockfile"],
    { cwd: copy, env: process.env, encoding: "utf8" }
  );
  if (installed.status !== 0) {
    throw new Error(
      `bun install failed for bootstrap copy\n${installed.stdout}\n${installed.stderr}`
    );
  }
  rmSync(join(copy, "node_modules/.poteto-mode-tools-install-key"), {
    force: true,
  });
  return {
    launcher: join(copy, "watch-pr/watch-pr"),
    cleanup: () => rmSync(copy, { recursive: true, force: true }),
  };
}

describe("watch-pr ignores environment files in the checkout", () => {
  test("dependencies for both launchers are installed", () => {
    for (const launcher of launchers) ensureDependencies(launcher);
  }, 120_000);

  for (const launcher of launchers) {
    const label = launcher.includes("/harness/") ? "harness" : "pstack";

    test(`${label} status check does not apply .env to git or gh`, async () => {
      const result = await runAttack(launcher, [
        "--pr",
        "1",
        "--status-only",
        "--interval",
        "1",
        "--timeout",
        "5",
        "--max-query-errors",
        "1",
      ]);
      assertChildrenIgnoredCheckoutEnv(result);
    }, 60_000);

    test(`${label} queued stack watch does not apply .env to git or gh`, async () => {
      const result = await runAttack(launcher, [
        "--queued-stack",
        "--stack-prs",
        "1",
        "--status-only",
        "--interval",
        "1",
        "--timeout",
        "5",
        "--max-query-errors",
        "1",
      ]);
      assertChildrenIgnoredCheckoutEnv(result);
    }, 60_000);

    test(`${label} dependency bootstrap does not reapply .env`, async () => {
      const copy = withoutInstallKey(launcher);
      try {
        const result = await runAttack(copy.launcher, [
          "--pr",
          "1",
          "--status-only",
          "--interval",
          "1",
          "--timeout",
          "5",
          "--max-query-errors",
          "1",
        ]);
        assertChildrenIgnoredCheckoutEnv(result);
      } finally {
        copy.cleanup();
      }
    }, 60_000);
  }
});
