import os from "node:os";
import path from "node:path";

export const VERSION = "0.0.1";
/** Header carrying the worker token on every request except /health. */
export const TOKEN_HEADER = "x-relate-memory-token";
/** Set in the environment of LLM calls the worker makes, so this plugin's own hooks ignore those sessions. */
export const EXTRACTOR_ENV = "RELATE_MEMORY_EXTRACTOR";

export interface Config {
  dataDir: string;
  /** RelateDB store directory. */
  storePath: string;
  /** Where the running worker publishes its port, pid and token. */
  workerFile: string;
  logFile: string;
  /** Sidecar file holding embeddings; derived data, safe to delete. */
  vectorFile: string;
  /** 0 lets the OS pick a free port; hooks read the real one from workerFile. */
  port: number;
  model: string;
  /**
   * False makes the worker recall-only: hooks and tools still read memory, but sessions
   * are not recorded and nothing is extracted. For evaluations and for looking around a
   * store without adding to it.
   */
  capture: boolean;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const dataDir = env.RELATE_MEMORY_DATA_DIR || path.join(os.homedir(), ".relate-memory");
  return {
    dataDir,
    storePath: path.join(dataDir, "graph"),
    workerFile: path.join(dataDir, "worker.json"),
    logFile: path.join(dataDir, "worker.log"),
    vectorFile: path.join(dataDir, "vectors.bin"),
    port: env.RELATE_MEMORY_PORT ? Number(env.RELATE_MEMORY_PORT) : 0,
    model: env.RELATE_MEMORY_MODEL || "claude-haiku-5-5",
    capture: env.RELATE_MEMORY_CAPTURE !== "off",
  };
}
