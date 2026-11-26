import fs from "node:fs";
import http from "node:http";
import nodePath from "node:path";
import { TOKEN_HEADER, VERSION } from "../config.ts";
import { normalizeFilePath } from "../core/keys.ts";
import { MemoryStoreError } from "../core/store.ts";
import type { MemoryStore } from "../core/store.ts";
import { KNOWLEDGE_KINDS } from "../core/types.ts";
import type { KnowledgeKind } from "../core/types.ts";
import type { CaptureService } from "../pipeline/capture.ts";
import type { EvolutionService } from "../pipeline/evolution.ts";
import { formatFileContext, formatHistory, formatMemory, formatProvenance, formatSearchResults, formatTimeline, memoryLine } from "../pipeline/format.ts";
import type { RecallService } from "../pipeline/recall.ts";
import type { ProjectResolver } from "./project.ts";

export interface ServerDeps {
  capture: CaptureService;
  store: MemoryStore;
  recall: RecallService;
  evolution: EvolutionService;
  resolveProject: ProjectResolver;
  /** Shared secret every request except /health must present. */
  token: string;
  log: (message: string, detail?: unknown) => void;
}

const MAX_BODY_BYTES = 4 * 1024 * 1024;

class HttpError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

function int(body: Record<string, unknown>, key: string, fallback?: number): number {
  const value = body[key];
  if (value === undefined && fallback !== undefined) return fallback;
  if (typeof value !== "number" || !Number.isInteger(value) || value < 0) throw new HttpError(400, `Field "${key}" must be a non-negative integer.`);
  return value;
}

function str(body: Record<string, unknown>, key: string): string {
  const value = body[key];
  if (typeof value !== "string" || value === "") throw new HttpError(400, `Missing string field "${key}".`);
  return value;
}

async function readJson(req: http.IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > MAX_BODY_BYTES) throw new HttpError(413, "Request body too large.");
    chunks.push(chunk as Buffer);
  }
  if (size === 0) return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    throw new HttpError(400, "Request body is not valid JSON.");
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) throw new HttpError(400, "Request body must be a JSON object.");
  return parsed as Record<string, unknown>;
}

/**
 * The worker's local API. Capture routes answer as soon as the event is
 * recorded; extraction continues in the background.
 */
export function createServer(deps: ServerDeps): http.Server {
  const { capture, store, recall, evolution, resolveProject, token, log } = deps;

  const routes: Record<string, (body: Record<string, unknown>, url: URL) => unknown> = {
    "POST /v1/session/start": (b) => {
      capture.sessionStart({ sessionId: str(b, "sessionId"), cwd: str(b, "cwd"), host: str(b, "host") });
    },
    "POST /v1/prompt": (b) => {
      capture.prompt({ sessionId: str(b, "sessionId"), cwd: str(b, "cwd"), host: str(b, "host"), text: str(b, "text") });
    },
    "POST /v1/tool": (b) => {
      capture.toolUse({
        sessionId: str(b, "sessionId"),
        cwd: str(b, "cwd"),
        host: str(b, "host"),
        toolName: str(b, "toolName"),
        toolInput: b.toolInput,
        toolResponse: b.toolResponse,
        isError: b.isError === true,
      });
    },
    "POST /v1/session/stop": (b) => {
      const last = typeof b.lastAssistantMessage === "string" ? b.lastAssistantMessage : undefined;
      // Not awaited: the hook must return while extraction and the note are still being written.
      void capture.stop({ sessionId: str(b, "sessionId"), cwd: str(b, "cwd"), host: str(b, "host"), ...(last !== undefined ? { lastAssistantMessage: last } : {}) });
    },
    "POST /v1/session/end": (b) => {
      void capture.end({ sessionId: str(b, "sessionId") });
    },
    "POST /v1/flush": async () => {
      await capture.idle();
    },
    // --- recall: context for hooks ---
    "POST /v1/context/session": (b) => ({ text: recall.sessionContext(resolveProject(str(b, "cwd")).project) }),
    "POST /v1/context/file": (b) => {
      const { root, project } = resolveProject(str(b, "cwd"));
      return { text: recall.fileContext(str(b, "sessionId"), project, normalizeFilePath(str(b, "filePath"), root)) };
    },

    // --- recall: tools. Replies are text written for the agent to read. ---
    "POST /v1/search": async (b) => {
      const query = str(b, "query");
      const results = await recall.search(resolveProject(str(b, "cwd")).project, query, { limit: Math.min(int(b, "limit", 10), 30) });
      return { text: formatSearchResults(query, results), ids: results.map((r) => r.memory.id) };
    },
    "POST /v1/get": (b) => {
      const ids = Array.isArray(b.ids) ? b.ids.filter((id): id is number => Number.isInteger(id)).slice(0, 20) : [];
      if (ids.length === 0) throw new HttpError(400, 'Field "ids" must be a non-empty list of integers.');
      const memories = store.getMemories(ids);
      if (memories.length === 0) throw new HttpError(404, `No memories with ids ${ids.join(", ")}.`);
      return { text: memories.map(formatMemory).join("\n\n") };
    },
    "POST /v1/timeline": (b) => {
      const id = int(b, "id");
      return { text: formatTimeline(store.timeline(id, Math.min(int(b, "before", 5), 20), Math.min(int(b, "after", 5), 20)), id) };
    },
    "POST /v1/decisions": (b) => {
      const { root, project } = resolveProject(str(b, "cwd"));
      if (typeof b.file === "string" && b.file) {
        const file = normalizeFilePath(b.file, root);
        const items = store.knowledgeForFile(project, file);
        return { text: items.length > 0 ? formatFileContext(file, items) : `No current knowledge is recorded for ${file}.` };
      }
      const knowledge = store.activeKnowledge(project, 40);
      return { text: knowledge.length > 0 ? [`Current knowledge for "${project}":`, ...knowledge.map((k) => `- ${memoryLine(k)}`)].join("\n") : `No knowledge is recorded for "${project}" yet.` };
    },
    "POST /v1/why": (b) => {
      const id = int(b, "id");
      const provenance = store.why(id);
      if (!provenance) throw new HttpError(404, `Memory ${id} does not exist.`);
      return { text: formatProvenance(provenance) };
    },
    "POST /v1/history": (b) => ({ text: formatHistory(store.history(int(b, "id"))) }),
    "POST /v1/remember": async (b) => {
      const { root, project } = resolveProject(str(b, "cwd"));
      const statement = str(b, "statement").trim();
      const kind = (typeof b.kind === "string" ? b.kind : "fact") as KnowledgeKind;
      if (!KNOWLEDGE_KINDS.includes(kind)) throw new HttpError(400, `Field "kind" must be one of ${KNOWLEDGE_KINDS.join(", ")}.`);
      const files = Array.isArray(b.files) ? b.files.filter((f): f is string => typeof f === "string" && f !== "").map((f) => normalizeFilePath(f, root)) : [];
      const supersedes = b.supersedes === undefined ? undefined : int(b, "supersedes");
      // Checked before anything is written, so a bad id cannot leave a half-applied change.
      if (supersedes !== undefined && store.getMemories([supersedes]).length === 0) throw new HttpError(404, `Memory ${supersedes} does not exist.`);
      store.upsertProject({ key: project, name: project, root });
      const placed = await evolution.place({
        type: "knowledge",
        kind,
        project,
        title: statement.length > 120 ? `${statement.slice(0, 119)}…` : statement,
        narrative: "Recorded explicitly with the remember tool.",
        statement,
        ...(typeof b.rationale === "string" && b.rationale.trim() ? { rationale: b.rationale.trim() } : {}),
        appliesTo: { files },
      });
      if (!placed.stored) return { text: `Already known: ${memoryLine(placed.memory)} (now seen ${(placed.memory as { seenCount: number }).seenCount} times).`, id: placed.memory.id };
      recall.index(placed.memory);
      const actions = [...placed.actions];
      if (supersedes !== undefined && !actions.includes(`superseded #${supersedes}`)) {
        store.supersede(placed.memory.id, supersedes, { confidence: 1, source: "user", reason: "replaced explicitly with the remember tool" });
        actions.push(`superseded #${supersedes}`);
      }
      return { text: `Saved as ${memoryLine(placed.memory)}${actions.length > 0 ? ` (${actions.join(", ")})` : ""}`, id: placed.memory.id };
    },
    "POST /v1/retract": (b) => {
      const id = int(b, "id");
      store.retract(id, str(b, "reason"), Date.now());
      return { text: `Memory #${id} is now marked retracted and will no longer be presented as current.` };
    },

    // --- maintenance ---
    "POST /v1/status": () => ({ stats: store.stats(), version: VERSION, schema: store.schemaVersion() }),
    "POST /v1/export": (b) => {
      const file = str(b, "path");
      if (!nodePath.isAbsolute(file)) throw new HttpError(400, 'Field "path" must be an absolute path.');
      // Written to a temporary name first, so an interrupted export never leaves a half file under the real name.
      const tmp = `${file}.partial`;
      const out = fs.openSync(tmp, "w", 0o600);
      let counts;
      try {
        counts = store.exportGraph((line) => fs.writeSync(out, `${line}\n`));
      } finally {
        fs.closeSync(out);
      }
      fs.renameSync(tmp, file);
      return { ...counts, path: file };
    },
    "POST /v1/import": async (b) => {
      const file = str(b, "path");
      if (!nodePath.isAbsolute(file)) throw new HttpError(400, 'Field "path" must be an absolute path.');
      if (!fs.existsSync(file)) throw new HttpError(404, `No file at ${file}.`);
      const counts = store.importGraph(fs.readFileSync(file, "utf8").split("\n"));
      store.checkpoint();
      await recall.rebuild();
      return counts;
    },

    "GET /v1/memories/recent": (_b, url) => {
      const project = url.searchParams.get("project");
      if (!project) throw new HttpError(400, 'Missing query parameter "project".');
      const limit = Math.min(Number(url.searchParams.get("limit") ?? 20) || 20, 200);
      return { memories: store.recentMemories(project, limit), summaries: store.latestSummaries(project, 5) };
    },
  };

  return http.createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://localhost");
    const send = (status: number, body: unknown) => {
      res.writeHead(status, { "content-type": "application/json" });
      res.end(JSON.stringify(body));
    };
    try {
      if (req.method === "GET" && url.pathname === "/health") {
        return send(200, { ok: true, pid: process.pid, version: VERSION });
      }
      // A custom header cannot be sent by a cross-site form or a no-cors fetch, so a web page cannot write memories.
      if (req.headers[TOKEN_HEADER] !== token) throw new HttpError(401, "Missing or wrong token.");
      const handler = routes[`${req.method} ${url.pathname}`];
      if (!handler) throw new HttpError(404, "No such route.");
      const body = req.method === "POST" ? await readJson(req) : {};
      const result = await handler(body, url);
      send(200, result ?? { ok: true });
    } catch (err) {
      if (err instanceof HttpError) return send(err.status, { error: err.message });
      if (err instanceof MemoryStoreError && err.code !== "locked") return send(err.code === "not_found" ? 404 : 400, { error: err.message });
      log("request failed", { route: `${req.method} ${url.pathname}`, error: String(err) });
      send(500, { error: "Internal error." });
    }
  });
}
