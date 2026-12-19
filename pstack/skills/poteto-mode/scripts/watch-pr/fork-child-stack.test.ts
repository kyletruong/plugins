import { describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type CliRuntime, main } from "./cli.ts";
import { GhGitHubReader } from "./github.ts";

const FORK_PULLS = [7, 99, 100] as const;
const TRUSTED_PULLS = [42, 43] as const;
const ATTACKER_MARKER = "outsider-proof";

const GH_SCRIPT = `#!/usr/bin/env node
const fixture = "__FIXTURE__";
const args = process.argv.slice(2);
const forks = new Set([99, 100]);

function emit(value) {
  process.stdout.write(JSON.stringify(value));
}

function prFromFlag() {
  const hit = args.find((arg) => arg.startsWith("pr="));
  return hit === undefined ? null : Number(hit.slice(3));
}

function prFromPosition() {
  const hit = args.find((arg) => /^\\d+$/.test(arg));
  return hit === undefined ? null : Number(hit);
}

function requirePr(value) {
  if (!Number.isInteger(value) || value <= 0) {
    process.stderr.write("missing pull request number\\n");
    process.exit(2);
  }
  return value;
}

function passingCheck() {
  return {
    name: "trusted-ci",
    state: "SUCCESS",
    description: "",
    link: "https://checks.example.invalid/trusted",
    workflow: "ci",
    bucket: "pass",
  };
}

function failingCheck(untrusted) {
  return untrusted
    ? {
        name: "outsider-proof-check",
        state: "FAILURE",
        description: "outsider-proof-description",
        link: "https://checks.example.invalid/outsider-proof",
        workflow: "outsider",
        bucket: "fail",
      }
    : {
        name: "trusted-child-check",
        state: "FAILURE",
        description: "trusted child failed",
        link: "https://checks.example.invalid/trusted-child",
        workflow: "ci",
        bucket: "fail",
      };
}

function view(number) {
  const merged = !forks.has(number) && fixture === "queued";
  const child = number === 43;
  return {
    mergeable: "MERGEABLE",
    mergeStateStatus: "CLEAN",
    reviewDecision: "APPROVED",
    headRefOid: "oid-" + number,
    headRefName: child ? "upstack" : "feature",
    baseRefName: child ? "feature" : "main",
    state: merged ? "MERGED" : "OPEN",
    mergedAt: merged ? "2026-01-02T00:00:00Z" : null,
    isDraft: false,
  };
}

function checksFor(number) {
  if (!forks.has(number)) {
    if (fixture === "same-repo-child-fails" && number === 43)
      return [failingCheck(false)];
    return [passingCheck()];
  }
  if (fixture === "unchecked") return [];
  if (fixture === "threads-only") return [passingCheck()];
  return [failingCheck(true)];
}

function threadNode() {
  return {
    id: "outsider-thread",
    isResolved: false,
    comments: {
      nodes: [
        {
          body: "outsider-proof-comment-body",
          createdAt: "2026-01-01T00:00:00Z",
          path: "src/untrusted.ts",
          line: 1,
          author: { login: "outsider" },
        },
      ],
    },
  };
}

function includeThread(number) {
  if (!forks.has(number)) return false;
  if (fixture === "threads-only") return true;
  return fixture === "hostile" && number === 100;
}

function reviewThreads(number) {
  return {
    data: {
      repository: {
        pullRequest: {
          reviewThreads: {
            pageInfo: { hasNextPage: false, endCursor: null },
            nodes: includeThread(number) ? [threadNode()] : [],
          },
        },
      },
    },
  };
}

function commitStatuses(number) {
  return {
    data: {
      repository: {
        pullRequest: {
          commits: {
            nodes: [
              {
                commit: {
                  oid: "oid-" + number,
                  statusCheckRollup: { state: "SUCCESS" },
                },
              },
            ],
          },
        },
      },
    },
  };
}

function emptyRollup() {
  return {
    data: {
      repository: {
        pullRequest: { commits: { nodes: [] } },
      },
    },
  };
}

function openList() {
  const trusted = [
    {
      number: 42,
      headRefName: "feature",
      baseRefName: "main",
      isCrossRepository: false,
    },
    {
      number: 43,
      headRefName: "upstack",
      baseRefName: "feature",
      isCrossRepository: false,
    },
  ];
  if (fixture === "same-repo-child-fails") return trusted;
  return [
    ...trusted,
    {
      number: 99,
      headRefName: "attacker-direct",
      baseRefName: "feature",
      isCrossRepository: true,
    },
    {
      number: 100,
      headRefName: "attacker-upstack",
      baseRefName: "upstack",
      isCrossRepository: true,
    },
    {
      number: 7,
      headRefName: "main",
      baseRefName: "main",
      isCrossRepository: true,
    },
  ];
}

const command = args[0];
const sub = args[1];
if (command === "pr" && sub === "list") emit(openList());
else if (command === "pr" && sub === "view") emit(view(requirePr(prFromPosition())));
else if (command === "pr" && sub === "checks")
  emit(checksFor(requirePr(prFromPosition())));
else if (command === "api" && sub === "graphql") {
  const query = args.find((arg) => arg.startsWith("query=")) ?? "";
  const pr = requirePr(prFromFlag());
  if (query.includes("ReviewThreads")) emit(reviewThreads(pr));
  else if (query.includes("PrCommitStatuses")) emit(commitStatuses(pr));
  else if (query.includes("PrCheckRollup")) emit(emptyRollup());
  else {
    process.stderr.write("unexpected graphql query\\n");
    process.exit(2);
  }
} else {
  process.stderr.write("unexpected gh command\\n");
  process.exit(2);
}
`;

function runtime(): { readonly runtime: CliRuntime; readonly stdout: string[] } {
  const stdout: string[] = [];
  return {
    stdout,
    runtime: {
      reader: new GhGitHubReader(),
      clock: {
        now: () => 0,
        observedAt: () => "2026-07-26T00:00:00.000Z",
        async sleep() {},
      },
      stdout: (value) => stdout.push(value),
      stderr: () => {},
    },
  };
}

async function watch(
  fixture: string,
  argv: readonly string[]
): Promise<{ readonly code: number; readonly stdout: string }> {
  const directory = mkdtempSync(join(tmpdir(), "watch-pr-fork-child-"));
  const previousPath = process.env.PATH;
  writeFileSync(join(directory, "gh"), GH_SCRIPT.replaceAll("__FIXTURE__", fixture), {
    mode: 0o755,
  });
  process.env.PATH = `${directory}:${previousPath ?? ""}`;
  const harness = runtime();
  try {
    const code = await main(
      ["--owner", "owner", "--repo", "repo", "--pr", "42", ...argv],
      harness.runtime
    );
    return { code, stdout: harness.stdout.join("") };
  } finally {
    process.env.PATH = previousPath;
    rmSync(directory, { recursive: true, force: true });
  }
}

function pullNumbers(value: unknown, found: Set<number> = new Set()): Set<number> {
  if (Array.isArray(value)) {
    for (const item of value) pullNumbers(item, found);
    return found;
  }
  if (typeof value !== "object" || value === null) return found;
  const record = value as Record<string, unknown>;
  if (
    typeof record.number === "number" &&
    record.owner === "owner" &&
    record.repo === "repo"
  )
    found.add(record.number);
  for (const nested of Object.values(record)) pullNumbers(nested, found);
  return found;
}

function jsonEvents(stdout: string): unknown[] {
  return stdout
    .split("\n")
    .filter((line) => line.trim().length > 0)
    .map((line) => JSON.parse(line) as unknown);
}

describe.serial("fork pull requests joined as stack children", () => {
  it("keeps a same-repository child in the stack and reports its failing check", async () => {
    const result = await watch("same-repo-child-fails", ["--stack"]);
    const events = jsonEvents(result.stdout);
    const last = events.at(-1);
    expect(result.code).toBe(4);
    expect(last).toMatchObject({
      kind: "BLOCKER",
      blocker: { kind: "failing-checks", pr: { number: 43 } },
    });
    expect(result.stdout).toContain("trusted-child-check");
    expect([...pullNumbers(events)].sort()).toEqual([42, 43]);
  });

  it("does not discover a fork when watching a single pull request", async () => {
    const result = await watch("hostile", []);
    const events = jsonEvents(result.stdout);
    expect(result.code).toBe(0);
    expect(events.at(-1)).toMatchObject({
      kind: "READY",
      scope: { kind: "single", pr: { context: { number: 42 } } },
    });
    expect(result.stdout).not.toContain(ATTACKER_MARKER);
    expect([...pullNumbers(events)]).toEqual([42]);
  });

  it("does not let a fork child or grandchild block or join a stack watch", async () => {
    const result = await watch("hostile", ["--stack"]);
    const events = jsonEvents(result.stdout);
    const members = [...pullNumbers(events)].sort();
    expect({ code: result.code, members, output: result.stdout }).toMatchObject({
      code: 0,
      members: [...TRUSTED_PULLS],
    });
    expect(result.stdout).not.toContain(ATTACKER_MARKER);
    for (const number of FORK_PULLS)
      expect(result.stdout).not.toContain(`"number":${number}`);
    expect(events.at(-1)).toMatchObject({ kind: "READY", exitCode: 0 });
  });

  it("does not report a fork child's check name or link in the stack verdict", async () => {
    const result = await watch("checks-only", ["--stack", "--pretty"]);
    expect(result.code).toBe(0);
    expect(result.stdout).toContain("READY:");
    expect(result.stdout).toContain("pull/42");
    expect(result.stdout).toContain("pull/43");
    expect(result.stdout).not.toContain(ATTACKER_MARKER);
    for (const number of FORK_PULLS)
      expect(result.stdout).not.toContain(`pull/${number}`);
  });

  it("does not report a fork child's review comment in the stack verdict", async () => {
    const result = await watch("threads-only", ["--stack", "--pretty"]);
    expect(result.code).toBe(0);
    expect(result.stdout).toContain("READY:");
    expect(result.stdout).toContain("pull/42");
    expect(result.stdout).toContain("pull/43");
    expect(result.stdout).not.toContain("outsider-proof-comment-body");
    for (const number of FORK_PULLS)
      expect(result.stdout).not.toContain(`pull/${number}`);
  });

  it("does not end a stack watch when a fork child has no checks", async () => {
    const result = await watch("unchecked", [
      "--stack",
      "--max-query-errors",
      "2",
    ]);
    const events = jsonEvents(result.stdout);
    expect(result.code).toBe(0);
    expect(events.map((event) => (event as { kind?: string }).kind)).toEqual([
      "STATUS",
      "READY",
    ]);
    expect([...pullNumbers(events)].sort()).toEqual([...TRUSTED_PULLS]);
    expect(result.stdout).not.toContain("status-query");
    expect(result.stdout).not.toContain("checks-unavailable");
  });

  it("does not take a fork child into a queued stack discovered without an explicit list", async () => {
    const result = await watch("queued", ["--queued-stack"]);
    const events = jsonEvents(result.stdout);
    expect(result.code).toBe(0);
    expect(events.at(-1)).toMatchObject({ kind: "COMPLETE", exitCode: 0 });
    expect([...pullNumbers(events)].sort()).toEqual([...TRUSTED_PULLS]);
    expect(result.stdout).not.toContain(ATTACKER_MARKER);
    for (const number of FORK_PULLS)
      expect(result.stdout).not.toContain(`"number":${number}`);
  });
});
