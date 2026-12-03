import { createRequire as __createRequire } from 'node:module'; const require = __createRequire(import.meta.url);

// src/setup.ts
import { spawnSync } from "node:child_process";
import fs3 from "node:fs";
import path3 from "node:path";

// src/worker/runtime.ts
import fs2 from "node:fs";
import path2 from "node:path";

// src/config.ts
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
function defaultDataDir(home = os.homedir()) {
  const current = path.join(home, ".relate-coding-memory");
  const legacy = path.join(home, ".relate-memory");
  return !fs.existsSync(current) && fs.existsSync(legacy) ? legacy : current;
}
function loadConfig(env = process.env) {
  const dataDir = env.RELATE_MEMORY_DATA_DIR || defaultDataDir();
  return {
    dataDir,
    storePath: path.join(dataDir, "graph"),
    workerFile: path.join(dataDir, "worker.json"),
    logFile: path.join(dataDir, "worker.log"),
    port: env.RELATE_MEMORY_PORT ? Number(env.RELATE_MEMORY_PORT) : 0,
    model: env.RELATE_MEMORY_MODEL || "claude-haiku-5-5",
    judge: env.RELATE_MEMORY_JUDGE === "decisions" || env.RELATE_MEMORY_JUDGE === "decisions-first" ? env.RELATE_MEMORY_JUDGE : "extractor",
    ...env.OPENAI_API_KEY ? { openaiApiKey: env.OPENAI_API_KEY } : {},
    ...env.RELATE_MEMORY_COMPARISON_LOG ? { comparisonLog: env.RELATE_MEMORY_COMPARISON_LOG } : {},
    capture: env.RELATE_MEMORY_CAPTURE !== "off",
    agentText: env.RELATE_MEMORY_AGENT_TEXT !== "off",
    extract: env.RELATE_MEMORY_EXTRACT === "always" ? "always" : "edits",
    links: env.RELATE_MEMORY_LINKS === "no-entities" || env.RELATE_MEMORY_LINKS === "no-files" ? env.RELATE_MEMORY_LINKS : "all"
  };
}

// src/worker/runtime.ts
var NATIVE_PACKAGES = ["@relate/relate", "@huggingface/transformers", "@anthropic-ai/claude-agent-sdk"];
var INSTALL_STALE_MS = 10 * 60 * 1e3;
function installPaths(scriptsDir2) {
  const root = path2.resolve(scriptsDir2, "..");
  return {
    root,
    lock: path2.join(root, ".installing"),
    error: path2.join(root, ".install-error"),
    log: path2.join(loadConfig().dataDir, "install.log")
  };
}
function missingPackages(fromDir) {
  return NATIVE_PACKAGES.filter((name) => {
    for (let dir = fromDir; ; dir = path2.dirname(dir)) {
      if (fs2.existsSync(path2.join(dir, "node_modules", name, "package.json"))) return false;
      if (path2.dirname(dir) === dir) return true;
    }
  });
}

// src/setup.ts
var scriptsDir = import.meta.dirname;
var paths = installPaths(scriptsDir);
function main() {
  const missing = missingPackages(scriptsDir);
  if (missing.length === 0) return;
  fs3.mkdirSync(path3.dirname(paths.log), { recursive: true, mode: 448 });
  try {
    fs3.writeFileSync(paths.lock, String(process.pid), { flag: "wx" });
  } catch {
    return;
  }
  const log = fs3.openSync(paths.log, "a", 384);
  const note = (message) => fs3.writeSync(log, `${(/* @__PURE__ */ new Date()).toISOString()} ${message}
`);
  try {
    note(`installing ${missing.join(", ")} into ${paths.root}`);
    fs3.rmSync(paths.error, { force: true });
    const command = fs3.existsSync(path3.join(paths.root, "package-lock.json")) ? "ci" : "install";
    const npm = process.platform === "win32" ? "npm.cmd" : "npm";
    const result = spawnSync(npm, [command, "--omit=dev", "--ignore-scripts", "--no-audit", "--no-fund", "--loglevel=error"], {
      cwd: paths.root,
      stdio: ["ignore", log, log],
      shell: process.platform === "win32",
      timeout: 4 * 60 * 1e3
    });
    if (result.error) throw result.error;
    if (result.status !== 0) throw new Error(`npm ${command} exited with code ${result.status}`);
    const still = missingPackages(scriptsDir);
    if (still.length > 0) throw new Error(`npm ${command} finished but these packages are still missing: ${still.join(", ")}`);
    note("install finished");
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    note(`install failed: ${message}`);
    fs3.writeFileSync(paths.error, `${message}. Details in ${paths.log}. Delete ${paths.error} to retry.`);
  } finally {
    fs3.rmSync(paths.lock, { force: true });
    fs3.closeSync(log);
  }
}
try {
  main();
} catch {
}
process.exit(0);
