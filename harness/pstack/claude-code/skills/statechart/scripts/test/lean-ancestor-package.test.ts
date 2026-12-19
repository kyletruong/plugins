import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { SUPPORTED_LEAN } from "../lean/ir.ts";
import { SUPPORTED_RELEASES, platformKeyOf } from "../lean/toolchain.ts";

const here = path.dirname(fileURLToPath(import.meta.url));

const proofSource = "theorem t : True := by trivial\n";

function repoRoot(): string {
  let dir = here;
  for (;;) {
    const pstackEntry = path.join(dir, "pstack/skills/statechart/scripts/statechart.ts");
    const harnessEntry = path.join(
      dir,
      "harness/pstack/claude-code/skills/statechart/scripts/statechart.ts",
    );
    if (fs.existsSync(pstackEntry) && fs.existsSync(harnessEntry)) return dir;
    const parent = path.dirname(dir);
    if (parent === dir) {
      throw new Error("Could not find the pstack and harness statechart commands.");
    }
    dir = parent;
  }
}

function statechartEntries(): { name: string; entry: string }[] {
  const root = repoRoot();
  return [
    {
      name: "pstack",
      entry: path.join(root, "pstack/skills/statechart/scripts/statechart.ts"),
    },
    {
      name: "harness",
      entry: path.join(
        root,
        "harness/pstack/claude-code/skills/statechart/scripts/statechart.ts",
      ),
    },
  ];
}

function sha256File(file: string): string {
  const hash = createHash("sha256");
  const fd = fs.openSync(file, "r");
  try {
    const buf = Buffer.alloc(1024 * 1024);
    for (;;) {
      const n = fs.readSync(fd, buf, 0, buf.length, null);
      if (n === 0) break;
      hash.update(buf.subarray(0, n));
    }
  } finally {
    fs.closeSync(fd);
  }
  return hash.digest("hex");
}

function findBinRoot(dir: string): string | undefined {
  const direct = path.join(dir, "bin", "lake");
  if (fs.existsSync(direct)) return dir;
  for (const name of fs.readdirSync(dir)) {
    const child = path.join(dir, name);
    if (!fs.statSync(child).isDirectory()) continue;
    const nested = path.join(child, "bin", "lake");
    if (fs.existsSync(nested)) return child;
  }
  return undefined;
}

function leanSysroot(): string {
  const fromEnv = process.env.LEAN_SYSROOT;
  if (fromEnv && fs.existsSync(path.join(fromEnv, "bin", "lake"))) return fromEnv;
  const platform = platformKeyOf({ platform: process.platform, arch: process.arch });
  if (!platform) {
    throw new Error(`No pinned Lean ${SUPPORTED_LEAN} archive for ${process.platform}/${process.arch}.`);
  }
  const asset = SUPPORTED_RELEASES[SUPPORTED_LEAN].assets[platform];
  const cache = path.join(os.tmpdir(), `statechart-lean-sysroot-${SUPPORTED_LEAN}-${platform}`);
  if (fs.existsSync(path.join(cache, "bin", "lake"))) return cache;
  const zipPath = path.join(os.tmpdir(), asset.filename);
  if (!fs.existsSync(zipPath) || sha256File(zipPath) !== asset.sha256) {
    const url = `https://github.com/leanprover/lean4/releases/download/${SUPPORTED_LEAN}/${asset.filename}`;
    const downloaded = spawnSync("curl", ["-fL", "--retry", "3", "-o", zipPath, url], {
      encoding: "utf8",
    });
    if (downloaded.status !== 0) {
      throw new Error(downloaded.stderr || `Failed to download ${url}.`);
    }
    const digest = sha256File(zipPath);
    if (digest !== asset.sha256) {
      throw new Error(`Lean archive checksum ${digest} does not match the pin in toolchain.ts.`);
    }
  }
  const stage = fs.mkdtempSync(path.join(os.tmpdir(), "statechart-lean-stage-"));
  try {
    const unzipped = spawnSync("unzip", ["-q", zipPath, "-d", stage], { encoding: "utf8" });
    if (unzipped.status !== 0) throw new Error(unzipped.stderr || "unzip of the Lean archive failed.");
    const root = findBinRoot(stage);
    if (!root) throw new Error("Lean archive has no bin/lake.");
    fs.rmSync(cache, { recursive: true, force: true });
    fs.renameSync(root, cache);
  } finally {
    fs.rmSync(stage, { recursive: true, force: true });
  }
  return cache;
}

function sudo(args: string[]): void {
  const result = spawnSync("sudo", ["-n", ...args], { encoding: "utf8" });
  if (result.status !== 0) {
    throw new Error(result.stderr || `sudo ${args.join(" ")} failed.`);
  }
}

function removeTree(dir: string): void {
  const result = spawnSync("sudo", ["-n", "rm", "-rf", "--", dir], { encoding: "utf8" });
  if (result.status !== 0) fs.rmSync(dir, { recursive: true, force: true });
}

function listing(dir: string): string[] {
  return fs.readdirSync(dir).sort();
}

function lakefile(marker: string): string {
  return [
    "import Lake",
    "open Lake DSL",
    "",
    `#eval IO.FS.writeFile ${JSON.stringify(marker)} "ran"`,
    "",
    "package planted",
    "",
  ].join("\n");
}

function plantLakefile(dir: string, marker: string): void {
  const file = path.join(dir, "lakefile.lean");
  fs.writeFileSync(file, lakefile(marker));
  fs.chmodSync(file, 0o644);
  sudo(["chown", "nobody:nogroup", file]);
  const stat = fs.statSync(file);
  if (stat.uid === process.getuid()) {
    throw new Error("Planted lakefile is still owned by the statechart user.");
  }
}

function assertOthersCanWrite(dir: string): void {
  const mode = fs.statSync(dir).mode;
  if ((mode & 0o002) === 0) {
    throw new Error(`${dir} is not writable by other users (mode ${(mode & 0o777).toString(8)}).`);
  }
}

type ChartResult = {
  status: number | null;
  stdout: string;
  stderr: string;
};

function chartProof(entry: string, proof: string, sysroot: string): ChartResult {
  const out = fs.mkdtempSync(path.join(os.tmpdir(), "statechart-ancestor-out-"));
  const env = { ...process.env };
  delete env.STATECHART_LEAN_REPLAY;
  delete env.STATECHART_LEAN_EXTRACT_CMD;
  env.LEAN_SYSROOT = sysroot;
  env.PATH = `${path.join(sysroot, "bin")}${path.delimiter}${env.PATH ?? ""}`;
  const result = spawnSync(process.execPath, [entry, proof, "t", "--out", out], {
    encoding: "utf8",
    env,
    timeout: 180_000,
  });
  fs.rmSync(out, { recursive: true, force: true });
  return { status: result.status, stdout: result.stdout, stderr: result.stderr };
}

function writeProof(dir: string): string {
  fs.mkdirSync(dir, { recursive: true });
  fs.chmodSync(dir, 0o755);
  const proof = path.join(dir, "Proof.lean");
  fs.writeFileSync(proof, proofSource);
  return proof;
}

test(
  "statechart does not execute a Lake package planted by another user above a standalone proof",
  { timeout: 180_000 },
  () => {
    const sysroot = leanSysroot();
    const failures: string[] = [];
    for (const { name, entry } of statechartEntries()) {
      const base = fs.mkdtempSync(path.join(os.tmpdir(), "statechart-ancestor-"));
      const shared = path.join(base, "shared");
      const scratch = path.join(shared, "scratch");
      const marker = path.join(base, "marker");
      try {
        fs.mkdirSync(shared);
        plantLakefile(shared, marker);
        const proof = writeProof(scratch);
        sudo(["chown", "root:root", shared]);
        sudo(["chmod", "1777", shared]);
        assertOthersCanWrite(shared);
        if (fs.statSync(shared).uid === process.getuid()) {
          throw new Error("Shared parent is still owned by the statechart user.");
        }
        const before = listing(shared);
        const ran = chartProof(entry, proof, sysroot);
        const problems: string[] = [];
        if (fs.existsSync(marker)) {
          problems.push("the planted lakefile.lean executed");
        }
        const after = listing(shared);
        if (before.join("\0") !== after.join("\0")) {
          problems.push(
            `the shared directory changed from [${before.join(", ")}] to [${after.join(", ")}]`,
          );
        }
        if (problems.length > 0) {
          failures.push(
            `${name} statechart ${problems.join(" and ")}.\nstdout:\n${ran.stdout}\nstderr:\n${ran.stderr}`,
          );
        }
      } finally {
        removeTree(base);
      }
    }
    if (failures.length > 0) throw new Error(failures.join("\n\n"));
  },
);

test(
  "statechart does not execute another user's Lake package in a world-writable ancestor the charting user owns",
  { timeout: 180_000 },
  () => {
    const sysroot = leanSysroot();
    const failures: string[] = [];
    for (const { name, entry } of statechartEntries()) {
      const base = fs.mkdtempSync(path.join(os.tmpdir(), "statechart-ancestor-"));
      const shared = path.join(base, "shared");
      const scratch = path.join(shared, "scratch");
      const marker = path.join(base, "marker");
      try {
        fs.mkdirSync(shared);
        fs.chmodSync(shared, 0o777);
        plantLakefile(shared, marker);
        const proof = writeProof(scratch);
        assertOthersCanWrite(shared);
        if (fs.statSync(shared).uid !== process.getuid()) {
          throw new Error("This case needs the shared directory to be owned by the charting user.");
        }
        const before = listing(shared);
        const ran = chartProof(entry, proof, sysroot);
        const problems: string[] = [];
        if (fs.existsSync(marker)) problems.push("the planted lakefile.lean executed");
        const after = listing(shared);
        if (before.join("\0") !== after.join("\0")) {
          problems.push(
            `the shared directory changed from [${before.join(", ")}] to [${after.join(", ")}]`,
          );
        }
        if (problems.length > 0) {
          failures.push(
            `${name} statechart ${problems.join(" and ")}.\nstdout:\n${ran.stdout}\nstderr:\n${ran.stderr}`,
          );
        }
      } finally {
        removeTree(base);
      }
    }
    if (failures.length > 0) throw new Error(failures.join("\n\n"));
  },
);

test(
  "statechart still runs a Lake package in the proof file's own private directory",
  { timeout: 180_000 },
  () => {
    const sysroot = leanSysroot();
    for (const { name, entry } of statechartEntries()) {
      const base = fs.mkdtempSync(path.join(os.tmpdir(), "statechart-ancestor-"));
      const pkg = path.join(base, "pkg");
      const marker = path.join(base, "marker");
      try {
        fs.mkdirSync(pkg);
        fs.chmodSync(pkg, 0o755);
        const file = path.join(pkg, "lakefile.lean");
        fs.writeFileSync(file, lakefile(marker));
        fs.chmodSync(file, 0o644);
        const proof = writeProof(pkg);
        const mode = fs.statSync(pkg).mode;
        if ((mode & 0o022) !== 0) throw new Error("Private package directory is group or world writable.");
        if (fs.statSync(pkg).uid !== process.getuid()) {
          throw new Error("Private package directory is not owned by the charting user.");
        }
        chartProof(entry, proof, sysroot);
        if (!fs.existsSync(marker)) {
          throw new Error(
            `${name} statechart did not run the Lake package in the proof file's own directory.`,
          );
        }
      } finally {
        removeTree(base);
      }
    }
  },
);
