#!/usr/bin/env node
import { createRequire as __createRequire } from 'node:module'; const require = __createRequire(import.meta.url);

// src/cli.ts
import path4 from "node:path";

// src/config.ts
import os from "node:os";
import path from "node:path";
var VERSION = "0.0.1";
var TOKEN_HEADER = "x-relate-memory-token";
function loadConfig(env = process.env) {
  const dataDir = env.RELATE_MEMORY_DATA_DIR || path.join(os.homedir(), ".relate-memory");
  return {
    dataDir,
    storePath: path.join(dataDir, "graph"),
    workerFile: path.join(dataDir, "worker.json"),
    logFile: path.join(dataDir, "worker.log"),
    vectorFile: path.join(dataDir, "vectors.bin"),
    port: env.RELATE_MEMORY_PORT ? Number(env.RELATE_MEMORY_PORT) : 0,
    model: env.RELATE_MEMORY_MODEL || "claude-haiku-5-5",
    capture: env.RELATE_MEMORY_CAPTURE !== "off"
  };
}

// src/worker/client.ts
import { spawn } from "node:child_process";
import fs2 from "node:fs";
import path3 from "node:path";

// src/worker/runtime.ts
import fs from "node:fs";
import path2 from "node:path";
var NATIVE_PACKAGES = ["@relate/relate", "@huggingface/transformers", "@anthropic-ai/claude-agent-sdk"];
var INSTALL_STALE_MS = 10 * 60 * 1e3;
function installPaths(scriptsDir) {
  const root = path2.resolve(scriptsDir, "..");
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
      if (fs.existsSync(path2.join(dir, "node_modules", name, "package.json"))) return false;
      if (path2.dirname(dir) === dir) return true;
    }
  });
}
function resolveWorkerEntry(callerDir) {
  const bundled = path2.join(callerDir, "worker.js");
  if (!fs.existsSync(bundled)) return { state: "ready", entry: path2.resolve(callerDir, "main.ts") };
  if (missingPackages(callerDir).length === 0) return { state: "ready", entry: bundled };
  const paths = installPaths(callerDir);
  if (fs.existsSync(paths.lock) && Date.now() - fs.statSync(paths.lock).mtimeMs < INSTALL_STALE_MS) {
    return { state: "needs-install", installing: true, scriptsDir: callerDir };
  }
  if (fs.existsSync(paths.error)) return { state: "failed", message: fs.readFileSync(paths.error, "utf8").trim() };
  return { state: "needs-install", installing: false, scriptsDir: callerDir };
}

// src/worker/client.ts
var HEALTH_TIMEOUT_MS = 400;
var START_WAIT_MS = 8e3;
var config = loadConfig();
function readWorker() {
  try {
    const info = JSON.parse(fs2.readFileSync(config.workerFile, "utf8"));
    return typeof info.port === "number" && typeof info.token === "string" ? info : null;
  } catch {
    return null;
  }
}
async function healthy(info) {
  try {
    const res = await fetch(`http://127.0.0.1:${info.port}/health`, { signal: AbortSignal.timeout(HEALTH_TIMEOUT_MS) });
    return res.ok;
  } catch {
    return false;
  }
}
function spawnDetached(script, logFile) {
  const log = fs2.openSync(logFile, "a", 384);
  const child = spawn(process.execPath, [script], { detached: true, stdio: ["ignore", log, log], env: process.env });
  child.unref();
}
function startWorker() {
  fs2.mkdirSync(config.dataDir, { recursive: true, mode: 448 });
  const entry = resolveWorkerEntry(import.meta.dirname);
  if (entry.state === "ready") {
    spawnDetached(entry.entry, config.logFile);
    return null;
  }
  if (entry.state === "failed") return `relate-memory could not install its dependencies: ${entry.message}`;
  if (!entry.installing) spawnDetached(path3.join(entry.scriptsDir, "setup.js"), installPaths(entry.scriptsDir).log);
  return "relate-memory is installing its dependencies in the background (first run, usually under two minutes). Memory starts once that finishes.";
}
async function retireIfOutdated(info) {
  if (info.version === void 0 || info.version === VERSION) return false;
  try {
    if (info.pid) process.kill(info.pid, "SIGTERM");
  } catch {
  }
  for (let i = 0; i < 40 && await healthy(info); i++) await new Promise((resolve) => setTimeout(resolve, 150));
  return true;
}
async function ensureWorker() {
  const existing = readWorker();
  if (existing && !await retireIfOutdated(existing) && await healthy(existing)) return existing;
  const waiting = startWorker();
  if (waiting) throw new WorkerError(503, waiting);
  const deadline = Date.now() + START_WAIT_MS;
  while (Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 150));
    const info = readWorker();
    if (info && info.version === VERSION && await healthy(info)) return info;
  }
  throw new WorkerError(503, `The relate-memory worker did not start. See ${config.logFile}`);
}
var WorkerError = class extends Error {
  status;
  constructor(status, message) {
    super(message);
    this.status = status;
  }
};
async function post(worker, path5, body, timeoutMs) {
  const res = await fetch(`http://127.0.0.1:${worker.port}${path5}`, {
    method: "POST",
    headers: { "content-type": "application/json", [TOKEN_HEADER]: worker.token },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(timeoutMs)
  });
  const json = await res.json();
  if (!res.ok) throw new WorkerError(res.status, typeof json.error === "string" ? json.error : `Worker replied ${res.status}.`);
  return json;
}
async function callWorker(path5, body, timeoutMs) {
  const known = readWorker();
  if (known && (known.version === void 0 || known.version === VERSION)) {
    try {
      return await post(known, path5, body, timeoutMs);
    } catch (err) {
      if (err instanceof WorkerError || err instanceof Error && err.name === "TimeoutError") throw err;
    }
  }
  return post(await ensureWorker(), path5, body, timeoutMs);
}

// src/cli.ts
var USAGE = `relate-memory <command>

  status           what the store holds and where it lives
  export <file>    write the whole memory graph to a JSON-lines file (backup)
  import <file>    load an export into an empty store

Data directory: ${loadConfig().dataDir} (override with RELATE_MEMORY_DATA_DIR)`;
async function main() {
  const [command, file] = process.argv.slice(2);
  if (command === "status") {
    const reply = await callWorker("/v1/status", {}, 1e4);
    console.log(`relate-memory ${String(reply.version)}, schema ${String(reply.schema)}`);
    console.log(`data: ${loadConfig().dataDir}`);
    for (const [key, value] of Object.entries(reply.stats)) console.log(`${key.replace(/[A-Z]/g, (c) => ` ${c.toLowerCase()}`)}: ${value}`);
    return 0;
  }
  if ((command === "export" || command === "import") && file) {
    const reply = await callWorker(`/v1/${command}`, { path: path4.resolve(file) }, 3e5);
    console.log(`${command === "export" ? "Exported" : "Imported"} ${String(reply.nodes)} nodes and ${String(reply.relationships)} relationships${command === "export" ? ` to ${String(reply.path)}` : ""}.`);
    return 0;
  }
  console.error(USAGE);
  return command === void 0 || command === "help" || command === "--help" ? 0 : 2;
}
main().then((code) => process.exit(code)).catch((err) => {
  console.error(err instanceof WorkerError ? err.message : String(err));
  process.exit(1);
});
