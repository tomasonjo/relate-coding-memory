// Where the worker runs from, and whether its native packages are in place.
//
// The worker needs three packages that cannot be bundled into JavaScript
// (RelateDB's native library, the embedding runtime, the Claude Agent SDK's
// binary). A marketplace install copies only the plugin folder, so they are
// installed into that folder: by Claude Code itself when it honours the
// lockfile, by the Setup hook, or on first use as a fallback. This is the same
// arrangement claude-mem uses.
import fs from "node:fs";
import path from "node:path";
import { loadConfig } from "../config.ts";

export const NATIVE_PACKAGES = ["@relate/relate", "@huggingface/transformers", "@anthropic-ai/claude-agent-sdk"] as const;
// An install that has not finished after this long is assumed dead and may be restarted.
const INSTALL_STALE_MS = 10 * 60 * 1000;

export interface InstallPaths {
  /** The plugin folder: scripts/, package.json, and node_modules once installed. */
  root: string;
  lock: string;
  error: string;
  log: string;
}

export function installPaths(scriptsDir: string): InstallPaths {
  const root = path.resolve(scriptsDir, "..");
  return {
    root,
    lock: path.join(root, ".installing"),
    error: path.join(root, ".install-error"),
    log: path.join(loadConfig().dataDir, "install.log"),
  };
}

/** Packages Node would not find from this directory, looking in every node_modules up the tree as Node does. */
export function missingPackages(fromDir: string): string[] {
  return NATIVE_PACKAGES.filter((name) => {
    for (let dir = fromDir; ; dir = path.dirname(dir)) {
      if (fs.existsSync(path.join(dir, "node_modules", name, "package.json"))) return false;
      if (path.dirname(dir) === dir) return true;
    }
  });
}

export type WorkerEntry =
  | { state: "ready"; entry: string }
  /** Native packages are missing; an install should be started, or one is already running. */
  | { state: "needs-install"; installing: boolean; scriptsDir: string }
  | { state: "failed"; message: string };

/**
 * Decides what to launch as the worker, given the directory of the calling script.
 * From source that is main.ts; from a built plugin it is the bundle beside the caller,
 * once its packages are installed.
 */
export function resolveWorkerEntry(callerDir: string): WorkerEntry {
  const bundled = path.join(callerDir, "worker.js");
  if (!fs.existsSync(bundled)) return { state: "ready", entry: path.resolve(callerDir, "main.ts") };
  if (missingPackages(callerDir).length === 0) return { state: "ready", entry: bundled };

  const paths = installPaths(callerDir);
  if (fs.existsSync(paths.lock) && Date.now() - fs.statSync(paths.lock).mtimeMs < INSTALL_STALE_MS) {
    return { state: "needs-install", installing: true, scriptsDir: callerDir };
  }
  // A failed install is reported rather than retried on every hook; deleting the file retries.
  if (fs.existsSync(paths.error)) return { state: "failed", message: fs.readFileSync(paths.error, "utf8").trim() };
  return { state: "needs-install", installing: false, scriptsDir: callerDir };
}
