import { spawn } from "node:child_process";
import path from "node:path";
import { pathToFileURL } from "node:url";

const scripts = process.argv[2];
if (process.platform !== "win32") {
  console.error("win32 simulation was not installed before kill.ts ran");
  process.exit(2);
}

const sleeper = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
  stdio: "ignore",
});
await new Promise((resolve, reject) => {
  sleeper.once("spawn", resolve);
  sleeper.once("error", reject);
});

const { killGroup } = await import(pathToFileURL(path.join(scripts, "kill.ts")).href);
await killGroup(sleeper.pid);
process.exit(0);
