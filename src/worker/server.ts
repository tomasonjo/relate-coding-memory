import fs from "node:fs";
import http from "node:http";
import nodePath from "node:path";
import { TOKEN_HEADER, VERSION } from "../config.ts";
import { normalizeFilePath, pathsInCommand } from "../core/keys.ts";
import { MemoryStoreError } from "../core/store.ts";
import type { MemoryStore } from "../core/store.ts";
import { KNOWLEDGE_KINDS } from "../core/types.ts";
import type { KnowledgeKind } from "../core/types.ts";
import type { CaptureService } from "../pipeline/capture.ts";
import type { EvolutionService } from "../pipeline/evolution.ts";
import { formatFileContext, formatHistory, formatMemory, formatProvenance, formatSearchResults, formatSessionNotes, memoryLine } from "../pipeline/format.ts";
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
  /** False turns the capture routes into no-ops; see Config.capture. Default true. */
  captureEnabled?: boolean;
  /** Whether what the agent writes between its tool calls is read for a host. Only such a session is asked to say why. */
  readsAgentText?: (host: string) => boolean;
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
  const recording = deps.captureEnabled !== false;

  const routes: Record<string, (body: Record<string, unknown>, url: URL) => unknown> = {
    "POST /v1/session/start": (b) => {
      if (!recording) return;
      capture.sessionStart({ sessionId: str(b, "sessionId"), cwd: str(b, "cwd"), host: str(b, "host") });
    },
    "POST /v1/prompt": (b) => {
      if (!recording) return;
      capture.prompt({ sessionId: str(b, "sessionId"), cwd: str(b, "cwd"), host: str(b, "host"), text: str(b, "text") });
    },
    "POST /v1/tool": (b) => {
      if (!recording) return;
      capture.toolUse({
        sessionId: str(b, "sessionId"),
        cwd: str(b, "cwd"),
        host: str(b, "host"),
        toolName: str(b, "toolName"),
        toolInput: b.toolInput,
        toolResponse: b.toolResponse,
        isError: b.isError === true,
        ...(typeof b.callId === "string" && typeof b.transcript === "string" ? { callId: b.callId, transcript: b.transcript } : {}),
      });
    },
    // For hosts whose end-of-turn hook does not carry what the agent said (Cursor).
    "POST /v1/response": (b) => {
      if (!recording) return;
      capture.response({ sessionId: str(b, "sessionId"), cwd: str(b, "cwd"), host: str(b, "host"), text: str(b, "text") });
    },
    "POST /v1/session/stop": (b) => {
      if (!recording) return;
      const last = typeof b.lastAssistantMessage === "string" ? b.lastAssistantMessage : undefined;
      // Not awaited: the hook must return while extraction and the note are still being written.
      void capture.stop({ sessionId: str(b, "sessionId"), cwd: str(b, "cwd"), host: str(b, "host"), ...(last !== undefined ? { lastAssistantMessage: last } : {}) });
    },
    "POST /v1/session/end": (b) => {
      if (!recording) return recall.forgetSession(str(b, "sessionId"));
      void capture.end({ sessionId: str(b, "sessionId") });
    },
    "POST /v1/flush": async () => {
      await capture.idle();
    },
    // --- recall: context for hooks ---
    "POST /v1/context/session": (b) => {
      const { root, project } = resolveProject(str(b, "cwd"));
      if (store.projectMemory(project) === "off") return { text: null };
      const memory = recall.sessionContext(project, { root });
      // A worker that records nothing has no use for the agent's reasons.
      const notes = recording ? formatSessionNotes({ sayWhy: typeof b.host === "string" && deps.readsAgentText?.(b.host) === true }) : null;
      return { text: [memory, notes].filter((part) => part).join("\n\n") || null };
    },
    // Whether a project is recorded, and the user's switch for it.
    "POST /v1/project/memory": (b) => {
      const { project } = resolveProject(str(b, "cwd"));
      if (b.memory !== undefined) {
        if (b.memory !== "on" && b.memory !== "off") throw new HttpError(400, 'Field "memory" must be "on" or "off".');
        capture.setProjectMemory(project, b.memory);
        log("project memory switched", { project, memory: b.memory });
      }
      return { project, memory: store.projectMemory(project) };
    },
    "POST /v1/context/file": (b) => {
      const { root, project } = resolveProject(str(b, "cwd"));
      return { text: recall.fileContext(str(b, "sessionId"), project, normalizeFilePath(str(b, "filePath"), root), root) };
    },
    // One call that touches several files (a Codex patch).
    "POST /v1/context/files": (b) => {
      const { root, project } = resolveProject(str(b, "cwd"));
      const filePaths = Array.isArray(b.filePaths) ? b.filePaths.filter((p): p is string => typeof p === "string" && p !== "").slice(0, 20) : [];
      return { text: recall.commandContext(str(b, "sessionId"), project, filePaths.map((p) => normalizeFilePath(p, root)), root) };
    },
    "POST /v1/context/command": (b) => {
      const { root, project } = resolveProject(str(b, "cwd"));
      const command = str(b, "command");
      return { text: recall.commandContext(str(b, "sessionId"), project, pathsInCommand(command, root), root, command) };
    },
    // A tool call failed: what memory holds about that error, or about the command that failed.
    "POST /v1/context/failure": (b) => {
      const { root, project } = resolveProject(str(b, "cwd"));
      if (store.projectMemory(project) === "off") return { text: null };
      const command = typeof b.command === "string" && b.command ? b.command : undefined;
      return { text: recall.failureContext(str(b, "sessionId"), project, { error: str(b, "error"), ...(command ? { command } : {}) }, root) };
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
      const files = store.touchedFiles(memories.map((m) => m.id));
      return { text: memories.map((m) => formatMemory(m, files.get(m.id))).join("\n\n") };
    },
    "POST /v1/decisions": (b) => {
      const { root, project } = resolveProject(str(b, "cwd"));
      if (typeof b.file === "string" && b.file) {
        const file = normalizeFilePath(b.file, root);
        const items = store.knowledgeForFile(project, file);
        const about = items.map((i) => i.knowledge);
        return { text: items.length > 0 ? formatFileContext(file, items, store.disputes(about.map((k) => k.id)), recall.gone(about, root)) : `No current knowledge is recorded for ${file}.` };
      }
      const knowledge = store.activeKnowledge(project, 40);
      const disputes = store.disputes(knowledge.map((k) => k.id));
      // Knowledge whose lines are not in this checkout is labelled, as it is in the context the hooks give.
      const gone = recall.gone(knowledge, root);
      return { text: knowledge.length > 0 ? [`Current knowledge for "${project}":`, ...knowledge.map((k) => `- ${memoryLine(k, 260, disputes, gone)}`)].join("\n") : `No knowledge is recorded for "${project}" yet.` };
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
      // A command the item is about: it is shown before that command runs.
      const commands = Array.isArray(b.commands) ? b.commands.filter((c): c is string => typeof c === "string" && c.trim() !== "").map((c) => c.trim().toLowerCase().replace(/\s+/g, " ")).slice(0, 5) : [];
      const supersedes = b.supersedes === undefined ? undefined : int(b, "supersedes");
      // Checked before anything is written, so a bad id cannot leave a half-applied change.
      if (supersedes !== undefined) {
        const [target] = store.getMemories([supersedes]);
        if (!target) throw new HttpError(404, `Memory ${supersedes} does not exist.`);
        if (target.project !== project) throw new HttpError(400, `Memory ${supersedes} belongs to another project.`);
        if (target.status !== "active") {
          const current = target.status === "superseded" ? store.currentVersion(supersedes) : undefined;
          throw new HttpError(400, `Memory ${supersedes} is already ${target.status}${current ? `; its current version is #${current.id}` : ""}.`);
        }
      }
      store.upsertProject({ key: project, name: project, root });
      const placed = await evolution.place(
        {
          type: "knowledge",
          kind,
          project,
          title: statement.length > 120 ? `${statement.slice(0, 119)}…` : statement,
          narrative: "Recorded explicitly with the remember tool.",
          statement,
          ...(typeof b.rationale === "string" && b.rationale.trim() ? { rationale: b.rationale.trim() } : {}),
          appliesTo: { files, entities: commands.map((name) => ({ kind: "command" as const, name })) },
        },
        supersedes !== undefined ? { replaces: [supersedes] } : {},
      );
      if (!placed.stored) {
        const replaced = supersedes !== undefined ? ` It now replaces #${supersedes}.` : "";
        return { text: `Already known: ${memoryLine(placed.memory)} (now seen ${(placed.memory as { seenCount: number }).seenCount} times).${replaced}`, id: placed.memory.id };
      }
      recall.index(placed.memory);
      return { text: `Saved as ${memoryLine(placed.memory)}${placed.actions.length > 0 ? ` (${placed.actions.join(", ")})` : ""}`, id: placed.memory.id };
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
      return { memories: store.recentMemories(project, limit) };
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
