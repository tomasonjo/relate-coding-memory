import fs from "node:fs";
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
   * Who gives relation verdicts. "decisions" asks OpenAI's Decisions API, which answers in
   * well under a second, and needs OPENAI_API_KEY; without a key it stays with the extraction model.
   */
  judge: "extractor" | "decisions" | "decisions-first";
  /** Only read when judge is "decisions" or "decisions-first". */
  openaiApiKey?: string;
  /** A JSON-lines file every knowledge comparison is appended to, for the judge benchmark. Unset in normal use. */
  comparisonLog?: string;
  /**
   * False makes the worker recall-only: hooks and tools still read memory, but sessions
   * are not recorded and nothing is extracted. For evaluations and for looking around a
   * store without adding to it.
   */
  capture: boolean;
  /**
   * False leaves what the agent wrote between its tool calls out of extraction: the host's
   * transcript is then never opened, and extraction sees the tool calls and the closing message only.
   */
  agentText: boolean;
  /**
   * "edits": a turn is extracted only when it edited a file; a turn that only read, ran things or
   * talked costs no model call and leaves no memory. "always": every turn is extracted.
   */
  extract: "edits" | "always";
  /**
   * Which links from knowledge to code are written. "all" in normal use. "no-entities" and "no-files" are
   * for evaluations that measure what each kind of scope is worth: knowledge then links to no entities, or to no files.
   */
  links: StoreLinks;
}

export type StoreLinks = "all" | "no-entities" | "no-files";

/**
 * ~/.relate-coding-memory. A store made before the plugin was renamed, in ~/.relate-memory, keeps being
 * used while there is none under the new name: it is not moved, since a worker may still have it open.
 */
export function defaultDataDir(home = os.homedir()): string {
  const current = path.join(home, ".relate-coding-memory");
  const legacy = path.join(home, ".relate-memory");
  return !fs.existsSync(current) && fs.existsSync(legacy) ? legacy : current;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const dataDir = env.RELATE_MEMORY_DATA_DIR || defaultDataDir();
  return {
    dataDir,
    storePath: path.join(dataDir, "graph"),
    workerFile: path.join(dataDir, "worker.json"),
    logFile: path.join(dataDir, "worker.log"),
    vectorFile: path.join(dataDir, "vectors.bin"),
    port: env.RELATE_MEMORY_PORT ? Number(env.RELATE_MEMORY_PORT) : 0,
    model: env.RELATE_MEMORY_MODEL || "claude-haiku-5-5",
    judge: env.RELATE_MEMORY_JUDGE === "decisions" || env.RELATE_MEMORY_JUDGE === "decisions-first" ? env.RELATE_MEMORY_JUDGE : "extractor",
    ...(env.OPENAI_API_KEY ? { openaiApiKey: env.OPENAI_API_KEY } : {}),
    ...(env.RELATE_MEMORY_COMPARISON_LOG ? { comparisonLog: env.RELATE_MEMORY_COMPARISON_LOG } : {}),
    capture: env.RELATE_MEMORY_CAPTURE !== "off",
    agentText: env.RELATE_MEMORY_AGENT_TEXT !== "off",
    extract: env.RELATE_MEMORY_EXTRACT === "always" ? "always" : "edits",
    links: env.RELATE_MEMORY_LINKS === "no-entities" || env.RELATE_MEMORY_LINKS === "no-files" ? env.RELATE_MEMORY_LINKS : "all",
  };
}
