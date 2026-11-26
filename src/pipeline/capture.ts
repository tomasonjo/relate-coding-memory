import path from "node:path";
import type { ExtractedMemory, Extractor, ToolEvent } from "../core/capture.ts";
import { normalizeFilePath } from "../core/keys.ts";
import type { MemoryStore } from "../core/store.ts";
import type { EntityRef, FileTouch, Memory, NewMemory } from "../core/types.ts";

export interface CaptureOptions {
  /** Extract once this many tool calls have accumulated in a session. */
  batchSize?: number;
  /** Tools whose calls carry no memory value. Matched by exact name. */
  ignoredTools?: readonly string[];
  /** Tool-name prefixes to ignore, e.g. this plugin's own MCP tools. */
  ignoredToolPrefixes?: readonly string[];
  /** Maps a working directory to its project root. Defaults to the directory itself. */
  resolveRoot?: (cwd: string) => string;
  /**
   * Stores a memory, deciding first whether it repeats or replaces something known.
   * Defaults to writing it straight to the store.
   */
  place?: (memory: NewMemory) => Promise<{ memory: Memory; stored: boolean; actions: string[] }>;
  /** Files renamed under a project root since a time, as paths relative to the root. */
  detectRenames?: (root: string, sinceMs: number) => { from: string; to: string }[];
  /** Called with every memory written, so search indexes can follow the store. */
  onMemoryStored?: (memory: Memory) => void;
  /** Called when a session ends. */
  onSessionEnd?: (sessionId: string) => void;
  now?: () => number;
  log?: (message: string, detail?: unknown) => void;
}

const DEFAULT_IGNORED_TOOLS = ["TodoWrite", "TaskCreate", "TaskUpdate", "TaskList", "TaskGet", "AskUserQuestion", "ExitPlanMode", "EnterPlanMode", "ToolSearch"];

interface SessionState {
  id: string;
  project: string;
  root: string;
  promptNumber: number;
  promptText?: string;
  startedAt: number;
  buffer: ToolEvent[];
  /** What the last session note already covered, so an unchanged session is not summarized twice. */
  summarized: { memories: number; prompts: number };
  /** Tail of this session's extraction work, so batches never overlap. */
  work: Promise<void>;
}

/**
 * Turns host events into stored memories.
 *
 * Tool calls are buffered in memory per session and extracted in batches.
 * Nothing here blocks the agent: every entry point returns as soon as the
 * event is recorded, and extraction runs behind it.
 */
export class CaptureService {
  private readonly sessions = new Map<string, SessionState>();
  private readonly store: MemoryStore;
  private readonly extractor: Extractor;
  private readonly batchSize: number;
  private readonly ignored: Set<string>;
  private readonly ignoredPrefixes: readonly string[];
  private readonly resolveRoot: (cwd: string) => string;
  private readonly now: () => number;
  private readonly log: (message: string, detail?: unknown) => void;
  private readonly onMemoryStored: (memory: Memory) => void;
  private readonly place: NonNullable<CaptureOptions["place"]>;
  private readonly detectRenames: NonNullable<CaptureOptions["detectRenames"]>;
  private readonly onSessionEnd: (sessionId: string) => void;

  constructor(store: MemoryStore, extractor: Extractor, options: CaptureOptions = {}) {
    this.store = store;
    this.extractor = extractor;
    this.batchSize = options.batchSize ?? 6;
    this.ignored = new Set(options.ignoredTools ?? DEFAULT_IGNORED_TOOLS);
    this.ignoredPrefixes = options.ignoredToolPrefixes ?? [];
    this.resolveRoot = options.resolveRoot ?? ((cwd) => cwd);
    this.now = options.now ?? Date.now;
    this.log = options.log ?? (() => {});
    this.onMemoryStored = options.onMemoryStored ?? (() => {});
    this.place = options.place ?? (async (memory) => ({ memory: this.store.addMemory(memory), stored: true, actions: [] }));
    this.detectRenames = options.detectRenames ?? (() => []);
    this.onSessionEnd = options.onSessionEnd ?? (() => {});
  }

  /** Idempotent. Also called lazily when an event arrives for a session this process has not seen. */
  sessionStart(input: { sessionId: string; cwd: string; host: string }): SessionState {
    const existing = this.sessions.get(input.sessionId);
    if (existing) return existing;
    const root = this.resolveRoot(input.cwd);
    const project = path.basename(root) || "unknown";
    this.store.upsertProject({ key: project, name: project, root });
    this.store.startSession({ id: input.sessionId, project, host: input.host, startedAt: this.now() });
    const startedAt = this.store.getSession(input.sessionId)?.startedAt ?? this.now();
    // After a worker restart the session already has prompts; continue their numbering.
    const prompts = this.store.sessionPrompts(input.sessionId);
    const last = prompts.at(-1);
    const state: SessionState = {
      id: input.sessionId,
      project,
      root,
      promptNumber: last?.number ?? 0,
      startedAt,
      ...(last ? { promptText: last.text } : {}),
      buffer: [],
      summarized: { memories: 0, prompts: 0 },
      work: Promise.resolve(),
    };
    this.sessions.set(input.sessionId, state);
    return state;
  }

  prompt(input: { sessionId: string; cwd: string; host: string; text: string }): void {
    const session = this.sessionStart(input);
    // Tool calls still buffered belong to the previous request: extract them under it.
    this.scheduleFlush(session);
    session.promptNumber += 1;
    session.promptText = input.text;
    this.store.addPrompt({ sessionId: session.id, number: session.promptNumber, text: input.text, createdAt: this.now() });
  }

  toolUse(input: { sessionId: string; cwd: string; host: string; toolName: string; toolInput: unknown; toolResponse: unknown; isError?: boolean }): void {
    if (this.ignored.has(input.toolName) || this.ignoredPrefixes.some((prefix) => input.toolName.startsWith(prefix))) return;
    const session = this.sessionStart(input);
    session.buffer.push({
      sessionId: session.id,
      toolName: input.toolName,
      input: input.toolInput,
      output: input.toolResponse,
      isError: input.isError ?? false,
      at: this.now(),
      ...(session.promptNumber > 0 ? { promptNumber: session.promptNumber } : {}),
    });
    if (session.buffer.length >= this.batchSize) this.scheduleFlush(session);
  }

  /** The agent finished a turn: extract what is buffered, then write the session note. */
  stop(input: { sessionId: string; cwd: string; host: string; lastAssistantMessage?: string }): Promise<void> {
    const session = this.sessionStart(input);
    this.scheduleFlush(session);
    session.work = session.work.then(() => this.recordRenames(session)).then(() => this.summarize(session, input.lastAssistantMessage));
    return session.work;
  }

  end(input: { sessionId: string }): Promise<void> {
    const session = this.sessions.get(input.sessionId);
    if (!session) return Promise.resolve();
    this.scheduleFlush(session);
    session.work = session.work.then(() => {
      this.store.endSession(session.id, this.now());
      this.sessions.delete(session.id);
      this.onSessionEnd(session.id);
    });
    return session.work;
  }

  /** Resolves when all extraction queued so far has finished. */
  async idle(): Promise<void> {
    await Promise.all([...this.sessions.values()].map((s) => s.work));
  }

  private scheduleFlush(session: SessionState): void {
    if (session.buffer.length === 0) return;
    const events = session.buffer;
    session.buffer = [];
    // Captured now: by the time the batch runs, the session may be on a later prompt.
    const promptNumber = session.promptNumber;
    const prompt = session.promptText;
    session.work = session.work.then(() => this.extract(session, events, promptNumber, prompt));
  }

  private async extract(session: SessionState, events: ToolEvent[], promptNumber: number, prompt: string | undefined): Promise<void> {
    let extracted: ExtractedMemory[];
    try {
      extracted = await this.extractor.extractMemories(
        { project: session.project, projectRoot: session.root, ...(prompt !== undefined ? { prompt } : {}) },
        events,
      );
    } catch (err) {
      // A failed batch is dropped, not retried: memory must never stall or pile up behind an outage.
      this.log("extraction failed; batch dropped", { session: session.id, events: events.length, error: String(err) });
      return;
    }
    for (const memory of extracted) {
      try {
        const placed = await this.place(this.toNewMemory(session, memory, promptNumber));
        if (placed.stored) this.onMemoryStored(placed.memory);
        if (placed.actions.length > 0) this.log("memory placed", { id: placed.memory.id, actions: placed.actions });
      } catch (err) {
        this.log("memory rejected by store", { session: session.id, title: memory.title, error: String(err) });
      }
    }
    this.log("batch extracted", { session: session.id, events: events.length, memories: extracted.length });
  }

  /** Keeps knowledge attached to files that moved during the session. */
  private recordRenames(session: SessionState): void {
    try {
      for (const rename of this.detectRenames(session.root, session.startedAt)) {
        this.store.recordRename(session.project, normalizeFilePath(rename.from), normalizeFilePath(rename.to));
      }
    } catch (err) {
      this.log("rename detection failed", { session: session.id, error: String(err) });
    }
  }

  private async summarize(session: SessionState, lastAssistantMessage: string | undefined): Promise<void> {
    const memories = this.store.sessionMemories(session.id);
    const prompts = this.store.sessionPrompts(session.id).map((p) => p.text);
    // No memories and no stated request means there is nothing a note could add.
    if (memories.length === 0 && prompts.length === 0) return;
    // Stop fires after every turn. Only pay for a new note when the session has moved on.
    if (memories.length === session.summarized.memories && prompts.length === session.summarized.prompts) return;
    try {
      const summary = await this.extractor.summarize({
        project: session.project,
        prompts,
        memories,
        ...(lastAssistantMessage !== undefined ? { lastAssistantMessage } : {}),
      });
      if (summary) this.store.saveSummary({ sessionId: session.id, ...summary, createdAt: this.now() });
      session.summarized = { memories: memories.length, prompts: prompts.length };
    } catch (err) {
      this.log("summary failed", { session: session.id, error: String(err) });
    }
  }

  private toNewMemory(session: SessionState, memory: ExtractedMemory, promptNumber: number): NewMemory {
    const rel = (p: string) => normalizeFilePath(p, session.root);
    const files: FileTouch[] = memory.files.map((f) => ({ path: rel(f.path), mode: f.mode }));
    const ents = (refs: EntityRef[]): EntityRef[] => refs.map((e) => ({ ...e, ...(e.definedIn ? { definedIn: rel(e.definedIn) } : {}) }));
    const base = {
      project: session.project,
      title: memory.title,
      narrative: memory.narrative,
      facts: memory.facts,
      sessionId: session.id,
      ...(promptNumber > 0 ? { promptNumber } : {}),
      files,
      entities: ents(memory.entities),
    };
    if (memory.type === "event") return { ...base, type: "event", kind: memory.kind };
    return {
      ...base,
      type: "knowledge",
      kind: memory.kind,
      statement: memory.statement,
      ...(memory.rationale !== undefined ? { rationale: memory.rationale } : {}),
      appliesTo: { files: memory.appliesTo.files.map(rel), entities: ents(memory.appliesTo.entities) },
    };
  }
}
