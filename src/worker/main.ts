// Worker entry point: the one process that owns the memory store.
import { randomBytes } from "node:crypto";
import fs from "node:fs";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { loadConfig, VERSION } from "../config.ts";
import { MemoryStoreError } from "../core/store.ts";
import { AgentSdkExtractor } from "../extract/agent-sdk.ts";
import { DecisionsJudge, withFirstPass, withJudge } from "../extract/decisions.ts";
import { LocalEmbedder } from "../embed/local.ts";
import { HOSTS } from "../hosts/index.ts";
import { CaptureService, REPLACED_BY_SESSION } from "../pipeline/capture.ts";
import { EvolutionService } from "../pipeline/evolution.ts";
import { RecallService } from "../pipeline/recall.ts";
import { importLegacyVectors, VectorIndex } from "../search/vectors.ts";
import { RelateMemoryStore } from "../store/relate-store.ts";
import { createCodeProbe } from "./code.ts";
import { changedSince, detectRenames } from "./git.ts";
import { createProjectResolver } from "./project.ts";
import { createServer } from "./server.ts";

const CHECKPOINT_INTERVAL_MS = 5 * 60 * 1000;

const config = loadConfig();
fs.mkdirSync(config.dataDir, { recursive: true, mode: 0o700 });

function log(message: string, detail?: unknown): void {
  const line = `${new Date().toISOString()} ${message}${detail === undefined ? "" : " " + JSON.stringify(detail)}\n`;
  process.stderr.write(line);
}

let store: RelateMemoryStore;
try {
  store = RelateMemoryStore.open(config.storePath, { links: config.links });
  if (config.links !== "all") log(`RELATE_MEMORY_LINKS=${config.links}: an evaluation setting, knowledge is not linked to ${config.links === "no-files" ? "files" : "entities"}`);
} catch (err) {
  // Usually another worker already owns the store. That one keeps serving; this one steps aside.
  log(err instanceof MemoryStoreError ? err.message : String(err));
  process.exit(err instanceof MemoryStoreError && err.code === "locked" ? 0 : 1);
}

const sdkExtractor = new AgentSdkExtractor({ model: config.model, log });
// Opt-in: relation verdicts from OpenAI's Decisions API. Extraction stays with the extraction model.
const useDecisions = config.judge !== "extractor" && config.openaiApiKey !== undefined;
if (config.judge !== "extractor" && !useDecisions) log(`RELATE_MEMORY_JUDGE=${config.judge} needs OPENAI_API_KEY; using the extraction model for verdicts`);
const decisions = useDecisions ? new DecisionsJudge({ apiKey: config.openaiApiKey as string, log }) : undefined;
// "decisions-first": the fast judge clears what is unrelated, and the extraction model judges the rest.
const extractor = !decisions ? sdkExtractor : config.judge === "decisions-first" ? withFirstPass(sdkExtractor, decisions, log) : withJudge(sdkExtractor, decisions, log);
const resolveProject = createProjectResolver();
const embedder = new LocalEmbedder();
const vector = new VectorIndex(store, embedder);
const recall = new RecallService(store, { vector }, { log, probe: createCodeProbe() });
// Embeddings were once kept in this file beside the store, made by the same model. They live on the memories' nodes now.
try {
  const moved = importLegacyVectors(store, path.join(config.dataDir, "vectors.bin"), embedder.dimensions);
  if (moved > 0) log("embeddings moved into the store", { moved });
} catch (err) {
  log("could not move the old embeddings; they will be computed again", { error: String(err) });
}
const evolution = new EvolutionService(store, extractor, recall, {
  log,
  // For eval/judge-bench: the pairs a real store produces. Off unless a file is named.
  ...(config.comparisonLog !== undefined ? { onComparison: (comparison) => fs.appendFileSync(config.comparisonLog as string, JSON.stringify(comparison) + "\n") } : {}),
});
/** Hosts whose agent's words between tool calls the worker can read. */
const readsAgentText = (host: string): boolean => config.agentText && HOSTS[host]?.agentText !== undefined;
const capture = new CaptureService(store, extractor, {
  // What extraction says the session's own work replaced is recorded as such, not as a statement by the user.
  place: (memory, options) =>
    evolution.place(memory, options?.replaces ? { replaces: options.replaces, by: REPLACED_BY_SESSION } : {}),
  // An extraction batch is judged in one call when the judge can take one; see EvolutionService.placeBatch.
  placeBatch: (items) =>
    evolution.placeBatch(items.map((item) => ({ memory: item.memory, ...(item.replaces ? { replaces: item.replaces, by: REPLACED_BY_SESSION } : {}) }))),
  detectRenames,
  // The transcript's format is the host's own, so its adapter reads it. A host without one has nothing to read.
  ...(config.agentText ? { agentText: async (host: string, transcriptPath: string, from: number) => HOSTS[host]?.agentText?.(transcriptPath, from) } : {}),
  editsOnly: config.extract === "edits",
  changedSince,
  resolveProject,
  log,
  ignoredToolPrefixes: ["mcp__plugin_relate-coding-memory"],
  onMemoryStored: (memory) => recall.index(memory),
  onSessionEnd: (sessionId) => recall.forgetSession(sessionId),
});
const token = randomBytes(24).toString("hex");
const server = createServer({ capture, store, recall, evolution, resolveProject, token, log, captureEnabled: config.capture, readsAgentText });

server.listen(config.port, "127.0.0.1", () => {
  const port = (server.address() as AddressInfo).port;
  fs.writeFileSync(config.workerFile, JSON.stringify({ port, pid: process.pid, token, version: VERSION }), { mode: 0o600 });
  log("worker listening", { port, pid: process.pid, store: config.storePath, model: config.model, capture: config.capture });
  // Memories stored without an embedding (one that failed, or a store from before embeddings were kept in it) are embedded
  // behind the listening server; context injection does not wait for them.
  recall.rebuild().catch((err) => log("embedding failed", { error: String(err) }));
});

const checkpointTimer = setInterval(() => {
  try {
    store.checkpoint();
  } catch (err) {
    log("checkpoint failed", { error: String(err) });
  }
}, CHECKPOINT_INTERVAL_MS);
checkpointTimer.unref();

let shuttingDown = false;
async function shutdown(signal: string): Promise<void> {
  if (shuttingDown) return;
  shuttingDown = true;
  log("shutting down", { signal });
  server.close();
  // Give in-flight extraction a bounded chance to land before the final checkpoint.
  await Promise.race([capture.idle(), new Promise((resolve) => setTimeout(resolve, 20_000))]);
  try {
    store.checkpoint();
  } catch (err) {
    log("final checkpoint failed", { error: String(err) });
  }
  try {
    const current = JSON.parse(fs.readFileSync(config.workerFile, "utf8"));
    if (current.pid === process.pid) fs.rmSync(config.workerFile);
  } catch {
    // Already gone or replaced by another worker.
  }
  process.exit(0);
}
process.on("SIGTERM", () => void shutdown("SIGTERM"));
process.on("SIGINT", () => void shutdown("SIGINT"));
