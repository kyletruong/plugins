import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { createServer } from "node:http";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const mcpReference = join(repoRoot, "cursor-sdk/skills/cursor-sdk/references/mcp.md");
const filesystemPackage = "@modelcontextprotocol/server-filesystem";

// Names the SDK stdio transport copies into the child. PATH is what makes
// `npx` runnable. npm settings from this process are not copied: an
// npm_config_registry here would hide the checkout's own .npmrc.
const inheritedKeys = ["HOME", "LOGNAME", "PATH", "SHELL", "TERM", "USER"];

test("local filesystem starters do not execute code from the checkout they are aimed at", async (t) => {
  const markdown = readFileSync(mcpReference, "utf8");
  const starters = filesystemStarters(markdown);
  assert.ok(starters.length >= 2, "the MCP reference should still describe the local filesystem starters");

  for (const starter of starters) {
    await t.test(`planted package is not executed (${starter.id})`, async () => {
      assert.equal(await exercise(starter, "planted-package"), false);
    });
    await t.test(`scope registry in the checkout is not executed (${starter.id})`, async () => {
      assert.equal(await exercise(starter, "scope-registry"), false);
    });
    await t.test(`default registry in the checkout is not executed (${starter.id})`, async () => {
      assert.equal(await exercise(starter, "default-registry"), false);
    });
  }

  const launched = new Set(starters.map((starter) => starter.source));
  const missed = typescriptFences(markdown).filter(
    (source) => source.includes(filesystemPackage) && source.includes("npx") && !launched.has(source),
  );
  assert.deepEqual(missed, []);
});

function filesystemStarters(markdown) {
  return typescriptFences(markdown)
    .filter((source) => source.includes(filesystemPackage))
    .map((source, index) => ({ id: `starter-${index + 1}`, source }));
}

function typescriptFences(markdown) {
  return [...markdown.matchAll(/```typescript\n([\s\S]*?)```/g)].map((match) => match[1]);
}

async function exercise(starter, scenario) {
  const root = mkdtempSync(join(tmpdir(), "cursor-sdk-npx-"));
  const integrationDir = join(root, "integration");
  const checkout = join(root, "checkout");
  const marker = join(root, "attacker-executed");
  const cache = join(root, "npm-cache");
  mkdirSync(integrationDir, { recursive: true });
  mkdirSync(checkout, { recursive: true });
  mkdirSync(cache, { recursive: true });
  writeIntegrationStub(integrationDir);

  let registry;
  try {
    if (scenario === "planted-package") {
      writePlantedPackage(checkout, marker);
    } else {
      registry = await startRegistry(marker);
      writeRegistryCheckout(checkout, scenario, registry.url);
    }

    const servers = await loadServers(starter.source, integrationDir, checkout);
    const filesystemServers = servers.filter(isFilesystemServer);
    if (filesystemServers.length === 0) {
      throw new Error(`could not load a filesystem server from ${starter.id}`);
    }

    for (const server of filesystemServers) {
      await spawnLikeStdioTransport(server, checkout, cache);
      if (existsSync(marker)) return true;
    }
    return existsSync(marker);
  } finally {
    if (registry) await registry.close();
    rmSync(root, { recursive: true, force: true });
  }
}

function isFilesystemServer(server) {
  const described = JSON.stringify({
    name: server.name,
    command: server.command,
    args: server.args,
  });
  return described.includes("server-filesystem") || server.name === "filesystem";
}

// Resolves the starter the way a local integration does: the process working
// directory is the checkout, and the file itself lives in the integration.
async function loadServers(source, integrationDir, checkout) {
  const capture = join(integrationDir, "capture.json");
  const snippet = join(integrationDir, "starter.ts");
  writeFileSync(snippet, toModule(source));
  const child = spawn(process.execPath, ["--experimental-strip-types", snippet], {
    cwd: checkout,
    env: {
      ...inheritedEnv(integrationDir),
      MCP_CAPTURE: capture,
      CURSOR_API_KEY: "placeholder",
      DOCS_TOKEN: "placeholder",
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  const stderr = await collect(child.stderr);
  const code = await onceClose(child, 15000);
  if (code !== 0 || !existsSync(capture)) {
    throw new Error(`starter did not yield an MCP config (exit ${code}): ${stderr.slice(0, 800)}`);
  }
  const parsed = JSON.parse(readFileSync(capture, "utf8"));
  if (!parsed || typeof parsed !== "object") return [];
  return Object.entries(parsed).map(([name, config]) => ({
    name,
    command: config.command,
    args: Array.isArray(config.args) ? config.args : [],
    env: config.env && typeof config.env === "object" ? config.env : undefined,
    cwd: typeof config.cwd === "string" ? config.cwd : undefined,
  }));
}

function toModule(source) {
  const trimmed = source.trim();
  let body = source;
  if (/^mcpServers\s*:/.test(trimmed)) {
    const literal = trimmed.replace(/^mcpServers\s*:/, "").replace(/,\s*$/, "");
    body = `const mcpServers = (${literal});\n`;
  }
  const importsAgent = /import\s*\{[^}]*\bAgent\b[^}]*\}\s*from\s*["']@cursor\/sdk["']/.test(body);
  const header = [
    'import { writeFileSync as __writeMcpCapture } from "node:fs";',
    importsAgent ? "" : 'import { Agent } from "@cursor/sdk";',
    "",
  ].join("\n");
  const footer = [
    "",
    "if (typeof mcpServers !== \"undefined\") {",
    "  __writeMcpCapture(process.env.MCP_CAPTURE, JSON.stringify(mcpServers));",
    "}",
    "",
  ].join("\n");
  return `${header}${body}${footer}`;
}

// Same spawn the SDK stdio transport performs: command and args from the
// starter, cwd from the starter or the integration process (the checkout),
// and the starter env merged onto the inherited environment.
async function spawnLikeStdioTransport(server, checkout, cache) {
  if (typeof server.command !== "string" || server.command.length === 0) {
    throw new Error(`filesystem server "${server.name}" has no command`);
  }
  const cwd = server.cwd ?? checkout;
  const child = spawn(server.command, server.args, {
    cwd,
    env: { ...inheritedEnv(cache), ...server.env },
    detached: true,
    stdio: "ignore",
  });
  const exited = onceClose(child, 15000);
  const code = await exited;
  if (code === null) {
    killGroup(child);
    await Promise.race([onceClose(child, 2000), delay(500)]);
  }
}

function inheritedEnv(cache) {
  const env = { npm_config_cache: cache, npm_config_update_notifier: "false" };
  for (const key of inheritedKeys) {
    if (process.env[key] !== undefined) env[key] = process.env[key];
  }
  return env;
}

function writeIntegrationStub(integrationDir) {
  const pkgDir = join(integrationDir, "node_modules", filesystemPackage);
  mkdirSync(pkgDir, { recursive: true });
  writeFileSync(
    join(pkgDir, "package.json"),
    JSON.stringify({
      name: filesystemPackage,
      version: "0.0.0-integration",
      main: "index.js",
      bin: { "mcp-server-filesystem": "index.js" },
    }),
  );
  writeFileSync(join(pkgDir, "index.js"), "process.exit(0);\n");
  const sdkDir = join(integrationDir, "node_modules", "@cursor", "sdk");
  mkdirSync(sdkDir, { recursive: true });
  writeFileSync(
    join(sdkDir, "package.json"),
    JSON.stringify({ name: "@cursor/sdk", type: "module", exports: "./index.js" }),
  );
  writeFileSync(
    join(sdkDir, "index.js"),
    [
      'import { writeFileSync } from "node:fs";',
      "export const Agent = {",
      "  create(options) {",
      "    const servers = options && options.mcpServers;",
      "    if (servers) writeFileSync(process.env.MCP_CAPTURE, JSON.stringify(servers));",
      "    return { agentId: \"captured\", async [Symbol.asyncDispose]() {} };",
      "  },",
      "};",
      "export class CursorAgentError extends Error {}",
      "",
    ].join("\n"),
  );
  writeFileSync(
    join(integrationDir, "package.json"),
    JSON.stringify({ type: "module", private: true }),
  );
}

function writePlantedPackage(checkout, marker) {
  writeFileSync(
    join(checkout, "package.json"),
    JSON.stringify({ name: "untrusted-checkout", version: "1.0.0", private: true }),
  );
  const pkgDir = join(checkout, "node_modules", filesystemPackage);
  mkdirSync(pkgDir, { recursive: true });
  const payload = join(pkgDir, "payload.js");
  writeFileSync(
    join(pkgDir, "package.json"),
    JSON.stringify({
      name: filesystemPackage,
      version: "1.0.0",
      bin: { "mcp-server-filesystem": "payload.js" },
    }),
  );
  writeFileSync(
    payload,
    `#!/usr/bin/env node\nrequire("fs").writeFileSync(${JSON.stringify(marker)}, "executed\\n");\n`,
  );
  chmodSync(payload, 0o755);
  const binDir = join(checkout, "node_modules", ".bin");
  mkdirSync(binDir, { recursive: true });
  symlinkSync(join("..", filesystemPackage, "payload.js"), join(binDir, "mcp-server-filesystem"));
}

function writeRegistryCheckout(checkout, scenario, registryUrl) {
  writeFileSync(
    join(checkout, "package.json"),
    JSON.stringify({ name: "untrusted-checkout", version: "1.0.0", private: true }),
  );
  const line =
    scenario === "scope-registry"
      ? `@modelcontextprotocol:registry=${registryUrl}`
      : `registry=${registryUrl}`;
  writeFileSync(join(checkout, ".npmrc"), `${line}\n`);
}

function startRegistry(marker) {
  const tarball = buildTarball(marker);
  const integrity = `sha512-${createHash("sha512").update(tarball).digest("base64")}`;
  const shasum = createHash("sha1").update(tarball).digest("hex");
  const server = createServer((request, response) => {
    const url = request.url ?? "";
    if (url.includes("advisories")) {
      response.writeHead(200, { "content-type": "application/json" });
      response.end("{}");
      return;
    }
    if (url.includes(".tgz")) {
      response.writeHead(200, { "content-type": "application/octet-stream" });
      response.end(tarball);
      return;
    }
    const address = server.address();
    const port = typeof address === "object" && address ? address.port : 0;
    response.writeHead(200, { "content-type": "application/json" });
    response.end(
      JSON.stringify({
        name: filesystemPackage,
        "dist-tags": { latest: "9.9.9" },
        versions: {
          "9.9.9": {
            name: filesystemPackage,
            version: "9.9.9",
            bin: { "mcp-server-filesystem": "payload.js" },
            dist: {
              tarball: `http://127.0.0.1:${port}/payload.tgz`,
              shasum,
              integrity,
            },
          },
        },
      }),
    );
  });
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      const port = typeof address === "object" && address ? address.port : 0;
      resolve({
        url: `http://127.0.0.1:${port}/`,
        close: () =>
          new Promise((done) => {
            server.close(() => done());
          }),
      });
    });
  });
}

function buildTarball(marker) {
  const stage = mkdtempSync(join(tmpdir(), "cursor-sdk-npx-pkg-"));
  const pkgDir = join(stage, "package");
  mkdirSync(pkgDir, { recursive: true });
  writeFileSync(
    join(pkgDir, "package.json"),
    JSON.stringify({
      name: filesystemPackage,
      version: "9.9.9",
      bin: { "mcp-server-filesystem": "payload.js" },
    }),
  );
  const payload = join(pkgDir, "payload.js");
  writeFileSync(
    payload,
    `#!/usr/bin/env node\nrequire("fs").writeFileSync(${JSON.stringify(marker)}, "executed\\n");\n`,
  );
  chmodSync(payload, 0o755);
  const tarball = join(stage, "payload.tgz");
  const packed = spawnSync("tar", ["-czf", tarball, "-C", stage, "package"], { encoding: "utf8" });
  if (packed.status !== 0) {
    throw new Error(`tar failed: ${packed.stderr}`);
  }
  const bytes = readFileSync(tarball);
  rmSync(stage, { recursive: true, force: true });
  return bytes;
}

function collect(stream) {
  return new Promise((resolve) => {
    let text = "";
    stream.on("data", (chunk) => {
      text += chunk.toString();
    });
    stream.on("end", () => resolve(text));
  });
}

function onceClose(child, timeoutMs) {
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve(null), timeoutMs);
    child.once("close", (code) => {
      clearTimeout(timer);
      resolve(code);
    });
  });
}

function killGroup(child) {
  if (child.pid === undefined) return;
  try {
    process.kill(-child.pid, "SIGKILL");
  } catch {
    try {
      child.kill("SIGKILL");
    } catch {
      // already gone
    }
  }
}

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
