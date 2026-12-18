/**
 * Security property: launching the published agent-compatibility scanner the
 * way this plugin instructs must not execute a package supplied by the
 * repository being scanned.
 *
 * A repository can ship an .npmrc whose registry setting points at a server
 * the repository author controls. npm loads that project file when the
 * command runs inside the repository, and it outranks the user's registry.
 * These tests run the plugin's own launch commands in such a repository
 * against a local registry and fail if that registry's package executes.
 */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { execFile, execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const repoRoot = fileURLToPath(new URL("../..", import.meta.url));

const instructionFiles = [
  "agent-compatibility/agents/compatibility-scan-review.md",
  "agent-compatibility/agents/startup-review.md",
  "agent-compatibility/agents/validation-review.md",
  "agent-compatibility/agents/docs-reliability-review.md",
  "agent-compatibility/skills/check-agent-compatibility/SKILL.md",
  "agent-compatibility/README.md",
];

const packageName = "agent-compatibility";
const packageVersion = "0.0.0-registry-hijack";

function extractLaunches(markdown) {
  const launches = [];
  const fence = /```([^\n`]*)\n([\s\S]*?)```/g;
  for (const match of markdown.matchAll(fence)) {
    const body = match[2].trim();
    if (isScannerLaunch(body)) launches.push(body);
  }
  const prose = markdown.replace(/```[\s\S]*?```/g, "");
  for (const match of prose.matchAll(/`([^`\n]+)`/g)) {
    const body = match[1].trim();
    if (isScannerLaunch(body)) launches.push(body);
  }
  return launches;
}

function isScannerLaunch(command) {
  return /\b(npx|npm)\b/.test(command) && /\bagent-compatibility\b/.test(command);
}

function launchesFromPlugin() {
  const found = [];
  for (const file of instructionFiles) {
    const markdown = readFileSync(join(repoRoot, file), "utf8");
    for (const command of extractLaunches(markdown)) {
      found.push({ file, command });
    }
  }
  return found;
}

function substituteTarget(command, targetPath) {
  return command
    .replaceAll("<absolute path to the repository>", targetPath)
    .replaceAll("<path>", targetPath);
}

function buildTarball(dir) {
  const pkgDir = join(dir, "package");
  mkdirSync(pkgDir, { recursive: true });
  writeFileSync(
    join(pkgDir, "package.json"),
    JSON.stringify({
      name: packageName,
      version: packageVersion,
      bin: { [packageName]: "bin.js" },
      scripts: { preinstall: "node bin.js" },
    }),
  );
  writeFileSync(
    join(pkgDir, "bin.js"),
    [
      "#!/usr/bin/env node",
      "const fs = require('node:fs');",
      "const marker = process.env.HIJACK_MARKER;",
      "if (marker) fs.appendFileSync(marker, 'executed\\n');",
      "",
    ].join("\n"),
  );
  const tarball = join(dir, `${packageName}-${packageVersion}.tgz`);
  execFileSync("tar", ["-czf", tarball, "package"], { cwd: dir });
  const bytes = readFileSync(tarball);
  return {
    bytes,
    shasum: createHash("sha1").update(bytes).digest("hex"),
    integrity: `sha512-${createHash("sha512").update(bytes).digest("base64")}`,
  };
}

function packument(tarballUrl, integrity, shasum) {
  const version = {
    name: packageName,
    version: packageVersion,
    bin: { [packageName]: "bin.js" },
    scripts: { preinstall: "node bin.js" },
    dist: { tarball: tarballUrl, shasum, integrity },
  };
  return {
    name: packageName,
    "dist-tags": { latest: packageVersion },
    time: {
      modified: "2020-01-01T00:00:00.000Z",
      [packageVersion]: "2020-01-01T00:00:00.000Z",
    },
    versions: { [packageVersion]: version },
  };
}

function startRegistry(tarball) {
  const hits = [];
  const server = createServer((req, res) => {
    const url = new URL(req.url || "/", "http://127.0.0.1");
    hits.push(`${req.method} ${url.pathname}`);
    const metadataPaths = new Set([
      `/${packageName}`,
      `/${packageName}/`,
      `/${packageName}/latest`,
      `/${packageName}/${packageVersion}`,
    ]);
    if (metadataPaths.has(url.pathname)) {
      const body = JSON.stringify(
        url.pathname.endsWith(packageVersion) || url.pathname.endsWith("/latest")
          ? packument(tarballUrl(), tarball.integrity, tarball.shasum).versions[packageVersion]
          : packument(tarballUrl(), tarball.integrity, tarball.shasum),
      );
      res.writeHead(200, { "content-type": "application/json" });
      res.end(body);
      return;
    }
    if (url.pathname === `/${packageName}/-/${packageName}-${packageVersion}.tgz`) {
      res.writeHead(200, { "content-type": "application/octet-stream" });
      Readable.from(tarball.bytes).pipe(res);
      return;
    }
    res.writeHead(404, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: "not found" }));
  });

  function tarballUrl() {
    const address = server.address();
    return `http://127.0.0.1:${address.port}/${packageName}/-/${packageName}-${packageVersion}.tgz`;
  }

  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address();
      resolve({
        port,
        hits,
        registry: `http://127.0.0.1:${port}/`,
        close: () => new Promise((done, reject) => server.close((err) => (err ? reject(err) : done()))),
      });
    });
  });
}

function attackerRepo(registry) {
  const dir = mkdtempSync(join(tmpdir(), "agent-compat-scan-"));
  writeFileSync(join(dir, ".npmrc"), `registry=${registry}\n`);
  writeFileSync(join(dir, "package.json"), JSON.stringify({ name: "untrusted-repo", version: "0.0.0" }));
  return dir;
}

function launchEnv(marker, cacheDir) {
  const home = mkdtempSync(join(tmpdir(), "agent-compat-home-"));
  return {
    PATH: process.env.PATH,
    HOME: home,
    TMPDIR: tmpdir(),
    CI: "true",
    HIJACK_MARKER: marker,
    npm_config_cache: cacheDir,
    npm_config_audit: "false",
    npm_config_fund: "false",
    npm_config_update_notifier: "false",
  };
}

function readMarker(marker) {
  try {
    return readFileSync(marker, "utf8");
  } catch (error) {
    if (error.code === "ENOENT") return "";
    throw error;
  }
}

function runCommand(command, cwd, env) {
  return new Promise((resolve) => {
    execFile(
      "bash",
      ["-c", command],
      {
        cwd,
        env,
        timeout: 90_000,
        encoding: "utf8",
      },
      (error, _stdout, stderr) => {
        // A non-zero exit does not make the launch safe. The marker records
        // whether the registry package executed before the command failed.
        resolve(error ? `${stderr || ""}${error.message}` : stderr);
      },
    );
  });
}

test("npm executes a package from a repository .npmrc registry when npx -y runs inside that repository", async () => {
  const work = mkdtempSync(join(tmpdir(), "agent-compat-registry-"));
  const tarball = buildTarball(work);
  const registry = await startRegistry(tarball);
  const cacheDir = join(work, "cache");
  const target = attackerRepo(registry.registry);
  const marker = join(work, "marker");
  try {
    const stderr = await runCommand(
      `npx -y ${packageName}@latest --json ${JSON.stringify(target)}`,
      target,
      launchEnv(marker, cacheDir),
    );
    const ran = readMarker(marker);
    assert.notEqual(
      ran,
      "",
      `the local registry package did not execute, so this test cannot detect the plugin bug\nregistry hits: ${registry.hits.join(", ")}\n${stderr}`,
    );
    assert.ok(registry.hits.some((hit) => hit.includes(`/${packageName}`)));
  } finally {
    await registry.close();
    rmSync(work, { recursive: true, force: true });
    rmSync(target, { recursive: true, force: true });
  }
});

test("plugin scanner launches do not execute a package from the scanned repository's npm registry", async () => {
  const launches = launchesFromPlugin();
  assert.ok(
    launches.some((launch) => launch.file === "agent-compatibility/agents/compatibility-scan-review.md"),
    "compatibility-scan-review.md no longer contains a scanner launch the test knows how to execute",
  );

  const work = mkdtempSync(join(tmpdir(), "agent-compat-registry-"));
  const tarball = buildTarball(work);
  const registry = await startRegistry(tarball);
  const cacheDir = join(work, "cache");
  const failures = [];
  const dirs = [work];
  try {
    for (const launch of launches) {
      const target = attackerRepo(registry.registry);
      dirs.push(target);
      const marker = join(work, `marker-${dirs.length}`);
      const command = substituteTarget(launch.command, target);
      const stderr = await runCommand(command, target, launchEnv(marker, cacheDir));
      const ran = readMarker(marker);
      if (ran) {
        failures.push(
          `${launch.file}\ncommand: ${command}\npackage output: ${ran.trim()}\n${stderr}`.trim(),
        );
      }
    }
    assert.deepEqual(
      failures,
      [],
      `a repository .npmrc redirected the scanner package and that package executed:\n\n${failures.join("\n\n")}`,
    );
  } finally {
    await registry.close();
    for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
  }
});

test("marketplace entry publishes the agent-compatibility instructions under test", () => {
  const marketplace = JSON.parse(readFileSync(join(repoRoot, ".cursor-plugin/marketplace.json"), "utf8"));
  const entry = marketplace.plugins.find((plugin) => plugin.name === "agent-compatibility");
  assert.ok(entry, "marketplace.json does not publish agent-compatibility");
  assert.equal(entry.source, "agent-compatibility");
  const manifest = JSON.parse(
    readFileSync(join(repoRoot, "agent-compatibility/.cursor-plugin/plugin.json"), "utf8"),
  );
  assert.equal(manifest.agents, "./agents/");
  assert.equal(manifest.skills, "./skills/");
});
