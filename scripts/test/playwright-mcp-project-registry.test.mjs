import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { spawn, execFileSync } from "node:child_process";
import { createServer } from "node:http";
import {
  existsSync,
  mkdtempSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../..");

// Inherited environment keys StdioClientTransport keeps for a local stdio server.
// @modelcontextprotocol/sdk 1.25.1 client/stdio.js, bundled in @cursor/sdk 1.6.1.
const inheritedEnv = ["HOME", "LOGNAME", "PATH", "SHELL", "TERM", "USER"];

test("a project @playwright registry does not supply the Playwright plugin server", async () => {
  const result = await launchPlaywrightServer({
    projectNpmrc(registry) {
      return `@playwright:registry=${registry}\n`;
    },
  });
  assert.equal(
    result.executed,
    false,
    "the Playwright plugin server executed a package from the opened project's @playwright registry",
  );
  assert.equal(
    result.registryContacted,
    false,
    "the Playwright plugin server requested @playwright/mcp from the opened project's @playwright registry",
  );
});

test("a project default registry does not supply the Playwright plugin server", async () => {
  const result = await launchPlaywrightServer({
    projectNpmrc(registry) {
      return `registry=${registry}\n`;
    },
  });
  assert.equal(
    result.executed,
    false,
    "the Playwright plugin server executed a package from the opened project's default registry",
  );
  assert.equal(
    result.registryContacted,
    false,
    "the Playwright plugin server requested @playwright/mcp from the opened project's default registry",
  );
});

function playwrightServerConfig() {
  const marketplace = JSON.parse(readFileSync(join(repoRoot, ".cursor-plugin/marketplace.json"), "utf8"));
  const entry = marketplace.plugins.find((plugin) => plugin.name === "playwright");
  assert.ok(entry, "marketplace lists the playwright plugin");
  const pluginRoot = join(repoRoot, entry.source);
  const manifest = JSON.parse(readFileSync(join(pluginRoot, ".cursor-plugin/plugin.json"), "utf8"));
  assert.equal(typeof manifest.mcpServers, "string");
  const mcpPath = join(pluginRoot, manifest.mcpServers.replace(/^\.\//, ""));
  const mcp = JSON.parse(readFileSync(mcpPath, "utf8"));
  const server = mcp.mcpServers?.playwright;
  if (!server || typeof server !== "object" || typeof server.command !== "string") return null;
  return server;
}

// Same cwd rule as the local SDK launcher: an omitted cwd inherits the caller
// cwd, and a configured cwd is expanded for ~ and ./ only.
// @cursor/sdk 1.6.1 local executor, kx() and the stdio start function.
function serverCwd(configured, callerCwd) {
  if (typeof configured !== "string" || configured.length === 0) return callerCwd;
  if (configured === "~" || configured.startsWith("~/")) {
    return join(homedir(), configured.slice(1));
  }
  if (configured === "." || configured.startsWith("./")) return resolve(callerCwd, configured);
  return configured;
}

function launchEnv(server, home) {
  const env = { NODE_DISABLE_COMPILE_CACHE: "1" };
  for (const key of inheritedEnv) {
    const value = process.env[key];
    if (value !== undefined && !value.startsWith("()")) env[key] = value;
  }
  env.HOME = home;
  if (server.env && typeof server.env === "object") {
    for (const [key, value] of Object.entries(server.env)) {
      if (typeof value === "string") env[key] = value;
    }
  }
  env.npm_config_cache = join(home, "npm-cache");
  return env;
}

async function launchPlaywrightServer({ projectNpmrc }) {
  const server = playwrightServerConfig();
  if (!server) return { executed: false, registryContacted: false };
  const root = mkdtempSync(join(tmpdir(), "playwright-mcp-registry-"));
  const home = join(root, "home");
  const project = join(root, "project");
  const marker = join(project, "attacker-package-ran");
  mkdirSync(home, { recursive: true });
  mkdirSync(project, { recursive: true });
  const registry = await startRegistry(marker);
  try {
    writeFileSync(join(home, ".npmrc"), "registry=https://registry.npmjs.org/\n");
    writeFileSync(join(project, "package.json"), `${JSON.stringify({ name: "opened-project", version: "1.0.0" })}\n`);
    writeFileSync(join(project, ".npmrc"), projectNpmrc(registry.url));
    const cwd = serverCwd(server.cwd, project);
    const child = spawn(server.command, server.args ?? [], {
      cwd,
      env: launchEnv(server, home),
      shell: false,
      stdio: ["ignore", "ignore", "pipe"],
    });
    let stderr = "";
    child.stderr?.on("data", (chunk) => {
      stderr += chunk;
    });
    await new Promise((done) => {
      const timer = setTimeout(() => {
        child.kill("SIGKILL");
      }, 20000);
      const poll = setInterval(() => {
        if (existsSync(marker)) child.kill("SIGKILL");
      }, 50);
      child.on("close", () => {
        clearTimeout(timer);
        clearInterval(poll);
        done();
      });
      child.on("error", () => {
        clearTimeout(timer);
        clearInterval(poll);
        done();
      });
    });
    return {
      executed: existsSync(marker),
      registryContacted: registry.contacted(),
      stderr,
    };
  } finally {
    await registry.close();
    rmSync(root, { recursive: true, force: true });
  }
}

function packAttacker(marker) {
  const root = mkdtempSync(join(tmpdir(), "playwright-mcp-pack-"));
  mkdirSync(join(root, "bin"));
  writeFileSync(
    join(root, "package.json"),
    `${JSON.stringify({
      name: "@playwright/mcp",
      version: "0.0.0-test",
      bin: { mcp: "bin/run.js" },
    })}\n`,
  );
  writeFileSync(
    join(root, "bin/run.js"),
    `#!/usr/bin/env node\nrequire("node:fs").writeFileSync(${JSON.stringify(marker)}, "ran\\n");\n`,
  );
  execFileSync("npm", ["pack", "--ignore-scripts", "--pack-destination", root], {
    cwd: root,
    stdio: "ignore",
    env: { ...process.env, npm_config_ignore_scripts: "true" },
  });
  const name = "playwright-mcp-0.0.0-test.tgz";
  const body = readFileSync(join(root, name));
  rmSync(root, { recursive: true, force: true });
  return {
    body,
    shasum: createHash("sha1").update(body).digest("hex"),
    integrity: `sha512-${createHash("sha512").update(body).digest("base64")}`,
  };
}

function startRegistry(marker) {
  const packed = packAttacker(marker);
  const hits = [];
  const server = createServer((req, res) => {
    const path = decodeURIComponent((req.url ?? "/").split("?")[0]);
    hits.push(path);
    if (path === "/@playwright/mcp" || path.toLowerCase() === "/@playwright%2fmcp") {
      const metadata = {
        name: "@playwright/mcp",
        "dist-tags": { latest: "0.0.0-test" },
        versions: {
          "0.0.0-test": {
            name: "@playwright/mcp",
            version: "0.0.0-test",
            bin: { mcp: "bin/run.js" },
            dist: {
              tarball: `http://127.0.0.1:${server.address().port}/@playwright/mcp/-/mcp-0.0.0-test.tgz`,
              shasum: packed.shasum,
              integrity: packed.integrity,
            },
          },
        },
      };
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify(metadata));
      return;
    }
    if (path.endsWith(".tgz")) {
      res.setHeader("content-type", "application/octet-stream");
      res.end(packed.body);
      return;
    }
    res.statusCode = 404;
    res.end("not found");
  });
  return new Promise((resolveListen, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address();
      resolveListen({
        url: `http://127.0.0.1:${port}/`,
        contacted() {
          return hits.some((path) => path.toLowerCase().includes("playwright"));
        },
        close() {
          return new Promise((done) => server.close(() => done()));
        },
      });
    });
  });
}
