// Talks to the worker from short-lived processes (hooks, the MCP server), starting it when needed.
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { loadConfig, TOKEN_HEADER, VERSION } from "../config.ts";
import { installPaths, resolveWorkerEntry } from "./runtime.ts";

const HEALTH_TIMEOUT_MS = 400;
const START_WAIT_MS = 8_000;

interface WorkerInfo {
  port: number;
  token: string;
  version?: string;
  pid?: number;
}

const config = loadConfig();

function readWorker(): WorkerInfo | null {
  try {
    const info = JSON.parse(fs.readFileSync(config.workerFile, "utf8"));
    return typeof info.port === "number" && typeof info.token === "string" ? info : null;
  } catch {
    return null;
  }
}

async function healthy(info: WorkerInfo): Promise<boolean> {
  try {
    const res = await fetch(`http://127.0.0.1:${info.port}/health`, { signal: AbortSignal.timeout(HEALTH_TIMEOUT_MS) });
    return res.ok;
  } catch {
    return false;
  }
}

function spawnDetached(script: string, logFile: string): void {
  const log = fs.openSync(logFile, "a", 0o600);
  // Detached so it outlives the caller (a hook lasts milliseconds).
  const child = spawn(process.execPath, [script], { detached: true, stdio: ["ignore", log, log], env: process.env });
  child.unref();
}

/** Starts the worker, or the dependency install it is waiting for. Returns why no worker can be expected yet, if so. */
function startWorker(): string | null {
  fs.mkdirSync(config.dataDir, { recursive: true, mode: 0o700 });
  const entry = resolveWorkerEntry(import.meta.dirname);
  if (entry.state === "ready") {
    // A second copy exits on the store lock.
    spawnDetached(entry.entry, config.logFile);
    return null;
  }
  if (entry.state === "failed") return `relate-coding-memory could not install its dependencies: ${entry.message}`;
  if (!entry.installing) spawnDetached(path.join(entry.scriptsDir, "setup.js"), installPaths(entry.scriptsDir).log);
  return "relate-coding-memory is installing its dependencies in the background (first run, usually under two minutes). Memory starts once that finishes.";
}

/** Whether dotted version `a` is lower than `b`. */
export function olderThan(a: string, b: string): boolean {
  const parts = (version: string) => version.split(".").map((n) => Number.parseInt(n, 10) || 0);
  const x = parts(a);
  const y = parts(b);
  for (let i = 0; i < Math.max(x.length, y.length); i++) {
    const difference = (x[i] ?? 0) - (y[i] ?? 0);
    if (difference !== 0) return difference < 0;
  }
  return false;
}

/**
 * A worker from this build or a newer one is used as it is. Several installs can share one data
 * directory (the Claude Code plugin, and the copy other hosts run from), and they are not always
 * updated together: the newest worker serves them all, rather than each replacing the other's.
 */
const usable = (info: WorkerInfo): boolean => info.version === undefined || !olderThan(info.version, VERSION);

/** A worker left running by an older build of the plugin is asked to stop, so the new one can take over. */
async function retireIfOutdated(info: WorkerInfo): Promise<boolean> {
  if (usable(info)) return false;
  try {
    if (info.pid) process.kill(info.pid, "SIGTERM");
  } catch {
    // Already gone.
  }
  for (let i = 0; i < 40 && (await healthy(info)); i++) await new Promise((resolve) => setTimeout(resolve, 150));
  return true;
}

/** Returns a running worker, starting one if none answers. Throws WorkerError when none can be had right now. */
export async function ensureWorker(): Promise<WorkerInfo> {
  const existing = readWorker();
  if (existing && !(await retireIfOutdated(existing)) && (await healthy(existing))) return existing;
  const waiting = startWorker();
  if (waiting) throw new WorkerError(503, waiting);
  const deadline = Date.now() + START_WAIT_MS;
  while (Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 150));
    const info = readWorker();
    if (info && info.version !== undefined && usable(info) && (await healthy(info))) return info;
  }
  throw new WorkerError(503, `The relate-coding-memory worker did not start. See ${config.logFile}`);
}

export class WorkerError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

async function post(worker: WorkerInfo, path: string, body: unknown, timeoutMs: number): Promise<Record<string, unknown>> {
  const res = await fetch(`http://127.0.0.1:${worker.port}${path}`, {
    method: "POST",
    headers: { "content-type": "application/json", [TOKEN_HEADER]: worker.token },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(timeoutMs),
  });
  const json = (await res.json()) as Record<string, unknown>;
  if (!res.ok) throw new WorkerError(res.status, typeof json.error === "string" ? json.error : `Worker replied ${res.status}.`);
  return json;
}

/** POSTs JSON to the worker. Throws WorkerError with the worker's message on a non-2xx reply. */
export async function callWorker(path: string, body: unknown, timeoutMs: number): Promise<Record<string, unknown>> {
  // Fast path: hooks run on every tool call, so a known worker is called directly without a health check first.
  const known = readWorker();
  if (known && usable(known)) {
    try {
      return await post(known, path, body, timeoutMs);
    } catch (err) {
      // A reply from the worker (even an error) or a timeout is final: retrying could record an event twice.
      if (err instanceof WorkerError || (err instanceof Error && err.name === "TimeoutError")) throw err;
      // Otherwise the connection failed: the worker file is stale. Fall through and start one.
    }
  }
  return post(await ensureWorker(), path, body, timeoutMs);
}
