import { describe, expect, test } from "bun:test";
import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";

const TEST_SLACK_CHANNEL = "C123TEST";
const CLI_PATH = new URL("../cli.ts", import.meta.url).pathname;
const SCRIPTS_DIR = new URL("..", import.meta.url).pathname;
const PRELOAD_PATH = new URL(
  "./support/redirect-slack-web-client.ts",
  import.meta.url
).pathname;

type StandIn = {
  url: string;
  bodies: string[];
  queueSnapshots: string[];
  close: () => Promise<void>;
};

function startStandIn(args: {
  queuePath: string;
  failChatPost?: boolean;
}): Promise<StandIn> {
  const bodies: string[] = [];
  const queueSnapshots: string[] = [];
  let server: Server;
  const readQueue = (): void => {
    try {
      queueSnapshots.push(readFileSync(args.queuePath, "utf8"));
    } catch {
      queueSnapshots.push("");
    }
  };
  server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    }
    const raw = Buffer.concat(chunks).toString("utf8");
    bodies.push(`${req.url ?? ""}\n${raw}`);
    readQueue();
    const path = req.url ?? "";
    res.setHeader("content-type", "application/json");
    if (path.includes("files.getUploadURLExternal")) {
      const address = server.address();
      const port = address && typeof address !== "string" ? address.port : 0;
      res.end(
        JSON.stringify({
          ok: true,
          upload_url: `http://127.0.0.1:${port}/upload`,
          file_id: "F_TEST",
        })
      );
      return;
    }
    if (args.failChatPost && path.includes("chat.postMessage")) {
      res.end(JSON.stringify({ ok: false, error: "internal_error" }));
      return;
    }
    res.end(
      JSON.stringify({
        ok: true,
        channel: TEST_SLACK_CHANNEL,
        ts: "111.222",
        files: [{ id: "F_TEST", permalink: "https://example.test/file" }],
      })
    );
  });
  return new Promise((resolve, reject) => {
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      if (!address || typeof address === "string") {
        reject(new Error("slack stand-in did not bind"));
        return;
      }
      resolve({
        url: `http://127.0.0.1:${address.port}/`,
        bodies,
        queueSnapshots,
        close: () =>
          new Promise(done => {
            server.close(() => done());
          }),
      });
    });
  });
}

function writePlan(workspace: string): void {
  writeFileSync(
    join(workspace, "plan.json"),
    JSON.stringify(
      {
        goal: "guard comment",
        rootSlug: "guard-comment",
        baseBranch: "main",
        repoUrl: "https://github.com/example-org/example-repo",
        slackChannel: TEST_SLACK_CHANNEL,
        slackKickoffRef: {
          channel: TEST_SLACK_CHANNEL,
          ts: "111.222",
        },
        tasks: [
          {
            name: "worker-one",
            type: "worker",
            scopedGoal: "Do the work.",
          },
        ],
      },
      null,
      2
    )
  );
}

function containsSecret(raw: string, secret: string): boolean {
  if (raw.includes(secret)) return true;
  try {
    return decodeURIComponent(raw).includes(secret);
  } catch {
    return false;
  }
}

function disclosed(args: {
  bodies: string[];
  queueSnapshots: string[];
  queuePath: string;
  secret: string;
}): boolean {
  let queueNow = "";
  try {
    queueNow = readFileSync(args.queuePath, "utf8");
  } catch {
    queueNow = "";
  }
  const haystack = [...args.bodies, ...args.queueSnapshots, queueNow];
  return haystack.some(entry => containsSecret(entry, args.secret));
}

function runComment(args: {
  standIn: StandIn;
  workspace: string;
  argv: string[];
  input?: string;
}): Promise<{ status: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(
      process.execPath,
      ["--preload", PRELOAD_PATH, CLI_PATH, "comment", ...args.argv],
      {
        cwd: SCRIPTS_DIR,
        env: {
          ...process.env,
          SLACK_BOT_TOKEN: "placeholder-not-a-token",
          ORCH_TEST_SLACK_API_URL: args.standIn.url,
        },
      }
    );
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", chunk => {
      stdout += chunk;
    });
    child.stderr.on("data", chunk => {
      stderr += chunk;
    });
    child.on("error", reject);
    child.on("close", status => {
      resolve({ status, stdout, stderr });
    });
    child.stdin.end(args.input ?? "");
  });
}

async function withWorkspace(
  run: (workspace: string, standIn: StandIn) => void | Promise<void>,
  opts: { failChatPost?: boolean } = {}
): Promise<void> {
  const workspace = mkdtempSync(join(tmpdir(), "orch-comment-secret-"));
  writePlan(workspace);
  const standIn = await startStandIn({
    queuePath: join(workspace, "comment-retry-queue.json"),
    failChatPost: opts.failChatPost,
  });
  try {
    await run(workspace, standIn);
  } finally {
    await standIn.close();
    rmSync(workspace, { recursive: true, force: true });
  }
}

function assertCommandRan(result: {
  status: number | null;
  stderr: string;
}): void {
  expect(result.status).not.toBeNull();
  expect(result.stderr).not.toContain("has no plan.json");
  expect(result.stderr).not.toContain("Cannot find");
  expect(result.stderr).not.toContain("ORCH_TEST_SLACK_API_URL");
}

describe("comment secret disclosure", () => {
  test("posts an ordinary note through chat.postMessage", async () => {
    await withWorkspace(async (workspace, standIn) => {
      const note = "blocked on the redis rate limit";
      const result = await runComment({
        standIn,
        workspace,
        argv: [note, "--thread-ts", "111.222", "--workspace", workspace],
      });
      assertCommandRan(result);
      expect(result.status).toBe(0);
      expect(standIn.bodies.some(body => containsSecret(body, note))).toBe(
        true
      );
    });
  });

  test("does not deliver a whole-word secret assignment", async () => {
    const secret = "PLACEHOLDER_WHOLE_WORD";
    await withWorkspace(async (workspace, standIn) => {
      const result = await runComment({
        standIn,
        workspace,
        argv: [
          `token=${secret}`,
          "--thread-ts",
          "111.222",
          "--workspace",
          workspace,
        ],
      });
      assertCommandRan(result);
      expect(
        disclosed({
          bodies: standIn.bodies,
          queueSnapshots: standIn.queueSnapshots,
          queuePath: join(workspace, "comment-retry-queue.json"),
          secret,
        })
      ).toBe(false);
    });
  });

  const leakedAssignments: {
    name: string;
    body: (secret: string) => string;
  }[] = [
    {
      name: "underscore environment name SLACK_BOT_TOKEN",
      body: secret => `SLACK_BOT_TOKEN=${secret}`,
    },
    {
      name: "underscore environment name CURSOR_API_KEY",
      body: secret => `CURSOR_API_KEY=${secret}`,
    },
    {
      name: "camel-case accessToken",
      body: secret => `accessToken: ${secret}`,
    },
    {
      name: "camel-case dbPassword",
      body: secret => `dbPassword=${secret}`,
    },
    {
      name: "quoted JSON token key",
      body: secret => `{"token":"${secret}"}`,
    },
    {
      name: "quoted JSON password key",
      body: secret => `{"password": "${secret}"}`,
    },
  ];

  for (const [index, assignment] of leakedAssignments.entries()) {
    test(`does not deliver a note with a ${assignment.name}`, async () => {
      const secret = `PLACEHOLDER_ASSIGNMENT_${index}`;
      await withWorkspace(async (workspace, standIn) => {
        const result = await runComment({
          standIn,
          workspace,
          argv: [
            assignment.body(secret),
            "--thread-ts",
            "111.222",
            "--workspace",
            workspace,
          ],
        });
        assertCommandRan(result);
        expect(
          disclosed({
            bodies: standIn.bodies,
            queueSnapshots: standIn.queueSnapshots,
            queuePath: join(workspace, "comment-retry-queue.json"),
            secret,
          })
        ).toBe(false);
      });
    });
  }

  test("does not deliver a bearer value that has no authorization label", async () => {
    const secret = "PLACEHOLDER_BEARER_VALUE";
    await withWorkspace(async (workspace, standIn) => {
      const result = await runComment({
        standIn,
        workspace,
        argv: [
          `request failed: Bearer ${secret}`,
          "--thread-ts",
          "111.222",
          "--workspace",
          workspace,
        ],
      });
      assertCommandRan(result);
      expect(
        disclosed({
          bodies: standIn.bodies,
          queueSnapshots: standIn.queueSnapshots,
          queuePath: join(workspace, "comment-retry-queue.json"),
          secret,
        })
      ).toBe(false);
    });
  });

  test("does not deliver a secret assignment read from stdin", async () => {
    const secret = "PLACEHOLDER_STDIN_VALUE";
    await withWorkspace(async (workspace, standIn) => {
      const result = await runComment({
        standIn,
        workspace,
        argv: ["-", "--thread-ts", "111.222", "--workspace", workspace],
        input: `CURSOR_API_KEY=${secret}\n`,
      });
      assertCommandRan(result);
      expect(
        disclosed({
          bodies: standIn.bodies,
          queueSnapshots: standIn.queueSnapshots,
          queuePath: join(workspace, "comment-retry-queue.json"),
          secret,
        })
      ).toBe(false);
    });
  });

  test("does not store a secret assignment in the retry queue", async () => {
    const secret = "PLACEHOLDER_QUEUE_VALUE";
    await withWorkspace(
      async (workspace, standIn) => {
        const result = await runComment({
          standIn,
          workspace,
          argv: [
            `SLACK_BOT_TOKEN=${secret}`,
            "--thread-ts",
            "111.222",
            "--workspace",
            workspace,
            "--criticality",
            "required",
          ],
        });
        assertCommandRan(result);
        expect(
          disclosed({
            bodies: standIn.bodies,
            queueSnapshots: standIn.queueSnapshots,
            queuePath: join(workspace, "comment-retry-queue.json"),
            secret,
          })
        ).toBe(false);
      },
      { failChatPost: true }
    );
  });

  test("does not deliver a secret assignment in a file comment", async () => {
    const secret = "PLACEHOLDER_FILE_COMMENT";
    await withWorkspace(async (workspace, standIn) => {
      const filePath = join(workspace, "note.txt");
      writeFileSync(filePath, "note");
      const result = await runComment({
        standIn,
        workspace,
        argv: [
          "--file",
          filePath,
          "--comment",
          `SLACK_BOT_TOKEN=${secret}`,
          "--thread-ts",
          "111.222",
          "--workspace",
          workspace,
        ],
      });
      assertCommandRan(result);
      expect(
        disclosed({
          bodies: standIn.bodies,
          queueSnapshots: standIn.queueSnapshots,
          queuePath: join(workspace, "comment-retry-queue.json"),
          secret,
        })
      ).toBe(false);
    });
  });
});
