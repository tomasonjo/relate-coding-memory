// Installs the worker's native packages into the plugin folder: node setup.js
//
// Runs as the plugin's Setup hook, and is also started in the background by the
// first hook that finds the packages missing. Does nothing when they are already
// there. Never fails the hook: problems are written to a file the next session reports.
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { installPaths, missingPackages } from "./worker/runtime.ts";

const scriptsDir = import.meta.dirname;
const paths = installPaths(scriptsDir);

function main(): void {
  const missing = missingPackages(scriptsDir);
  if (missing.length === 0) return;

  fs.mkdirSync(path.dirname(paths.log), { recursive: true, mode: 0o700 });
  try {
    // "wx" fails if the file exists, so only one installer proceeds.
    fs.writeFileSync(paths.lock, String(process.pid), { flag: "wx" });
  } catch {
    return;
  }
  const log = fs.openSync(paths.log, "a", 0o600);
  const note = (message: string) => fs.writeSync(log, `${new Date().toISOString()} ${message}\n`);
  try {
    note(`installing ${missing.join(", ")} into ${paths.root}`);
    fs.rmSync(paths.error, { force: true });
    // With the shipped lockfile this reproduces exactly the versions the plugin was built and tested with.
    const command = fs.existsSync(path.join(paths.root, "package-lock.json")) ? "ci" : "install";
    const npm = process.platform === "win32" ? "npm.cmd" : "npm";
    // No package install scripts are run: the three packages work from their prebuilt binaries.
    const result = spawnSync(npm, [command, "--omit=dev", "--ignore-scripts", "--no-audit", "--no-fund", "--loglevel=error"], {
      cwd: paths.root,
      stdio: ["ignore", log, log],
      shell: process.platform === "win32",
      timeout: 4 * 60 * 1000,
    });
    if (result.error) throw result.error;
    if (result.status !== 0) throw new Error(`npm ${command} exited with code ${result.status}`);
    const still = missingPackages(scriptsDir);
    if (still.length > 0) throw new Error(`npm ${command} finished but these packages are still missing: ${still.join(", ")}`);
    note("install finished");
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    note(`install failed: ${message}`);
    fs.writeFileSync(paths.error, `${message}. Details in ${paths.log}. Delete ${paths.error} to retry.`);
  } finally {
    fs.rmSync(paths.lock, { force: true });
    fs.closeSync(log);
  }
}

try {
  main();
} catch {
  // A setup hook must not block the session.
}
process.exit(0);
