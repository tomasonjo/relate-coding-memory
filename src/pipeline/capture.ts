import path from "node:path";
import { editOf, mergeAnchors, quotedAnchors, squash } from "../core/anchors.ts";
import type { ExtractedMemory, Extractor, RecordedItem, ToolEvent } from "../core/capture.ts";
import type { AgentText } from "../core/host.ts";
import { commandAttempts, commandNames, couldNotRun, normalizeFilePath, pathsInCommand } from "../core/keys.ts";
import type { MemoryStore } from "../core/store.ts";
import { commandsNamedIn, errorNamedIn, errorWasPrinted, runsCommandOf } from "../core/toolscope.ts";
import type { CodeAnchor, EntityRef, FileTouch, Memory, NewMemory } from "../core/types.ts";

export interface CaptureOptions {
  /**
   * Extract in the middle of a turn once this many tool calls have accumulated. Normally a turn is
   * extracted once, when the agent stops: a batch cut mid-turn sees work half done.
   */
  batchSize?: number;
  /** Also extract mid-turn once the buffered calls reach about this many characters. */
  batchChars?: number;
  /** Tools whose calls carry no memory value. Matched by exact name. */
  ignoredTools?: readonly string[];
  /** Tool-name prefixes to ignore, e.g. this plugin's own MCP tools. */
  ignoredToolPrefixes?: readonly string[];
  /**
   * Maps a working directory to its project: the root that file paths are relative to, and the
   * project's key. Defaults to the directory itself, keyed by its name.
   */
  resolveProject?: (cwd: string) => { root: string; project: string };
  /**
   * Stores a memory, deciding first whether it repeats or replaces something known.
   * Defaults to writing it straight to the store.
   */
  place?: (memory: NewMemory, options?: { replaces?: number[] }) => Promise<Placed>;
  /**
   * Stores all the memories of one extraction batch, in order, so that what is new in it can be
   * compared with what is known in one go. Entry i of the answer is for item i.
   * Defaults to `place` for each in turn.
   */
  placeBatch?: (items: { memory: NewMemory; replaces?: number[] }[]) => Promise<({ placement: Placed } | { error: unknown })[]>;
  /** Files renamed under a project root since a time, as paths relative to the root. */
  detectRenames?: (root: string, sinceMs: number) => { from: string; to: string }[];
  /**
   * Reads what the agent wrote before its tool calls from a host's transcript, from a byte offset on
   * (HostAdapter.agentText). Undefined for a host that has no transcript to read. Without it,
   * extraction sees the tool calls and the closing message only.
   */
  agentText?: (host: string, transcriptPath: string, from: number) => Promise<AgentText | undefined>;
  /**
   * True extracts a turn only when it edited a file (with a file tool, or in any other way that
   * `changedSince` can see) or got a failing command to work. A turn that only read, searched, ran
   * things or talked then costs no model call and leaves no memory. Default false: every turn is extracted.
   */
  editsOnly?: boolean;
  /** Whether files under a project root were written or committed since a time. For edits made through the shell. */
  changedSince?: (root: string, sinceMs: number) => boolean;
  /** Called with every memory written, so search indexes can follow the store. */
  onMemoryStored?: (memory: Memory) => void;
  /** Called when a session ends. */
  onSessionEnd?: (sessionId: string) => void;
  now?: () => number;
  log?: (message: string, detail?: unknown) => void;
}

// A request shorter than this with no tool calls ("yes", "go on") cannot hold a rule or a decision.
const MIN_CONVERSATION_PROMPT_CHARS = 20;
// How many of the session's own memories are shown to extraction so it does not repeat them.
const MAX_ALREADY_RECORDED = 25;

// How much current knowledge about the touched files is shown to extraction.
const MAX_KNOWN = 12;
// And how much of what is known about running things in the project, which names no file and so is not found through one.
const MAX_KNOWN_SETUP = 10;
const SETUP_POOL = 200;
const MAX_EVENT_PATHS = 30;
/** What became of a memory handed to placement: stored, or folded into the existing one it repeats. */
export interface Placed {
  memory: Memory;
  stored: boolean;
  actions: string[];
}

/** How a replacement reported by extraction is recorded: settled by the session's own work, not by the user. */
export const REPLACED_BY_SESSION = { confidence: 0.9, source: "extraction", reason: "changed by the work of the session that recorded this" } as const;

/** Files a batch of tool calls touched: the path fields of file tools, and paths named in shell commands. */
function eventPaths(events: ToolEvent[], root: string): string[] {
  const out = new Set<string>();
  for (const event of events) {
    const input = event.input;
    if (input === null || typeof input !== "object") continue;
    const fields = input as Record<string, unknown>;
    for (const key of ["file_path", "notebook_path", "path"]) {
      if (typeof fields[key] === "string" && fields[key]) out.add(normalizeFilePath(fields[key], root));
    }
    if (typeof fields.command === "string") for (const p of pathsInCommand(fields.command, root)) out.add(p);
  }
  return [...out].slice(0, MAX_EVENT_PATHS);
}

/** The shell commands a batch ran as they were typed, what its failed calls printed, and what every call printed. */
interface WhatRan {
  commands: string[];
  failures: string[];
  outputs: string[];
}

function whatRan(events: ToolEvent[]): WhatRan {
  const out: WhatRan = { commands: [], failures: [], outputs: [] };
  for (const event of events) {
    const input = event.input;
    const command = input !== null && typeof input === "object" ? (input as Record<string, unknown>).command : undefined;
    if (typeof command === "string") out.commands.push(command);
    const printed = leaves(event.output).join("\n");
    out.outputs.push(printed);
    if (event.isError) out.failures.push(printed);
  }
  return out;
}

// Only what is about running something is tied to a command or an error: a decision or a fact that mentions one is not about it.
const TOOL_SCOPED_KINDS: ReadonlySet<string> = new Set(["gotcha", "procedure", "environment"]);

/**
 * The commands and the error an item is about, read off what the batch ran and what failed in it,
 * whatever extraction said. A pitfall is then shown before its command runs again, and a fix when a
 * call fails with its error. Entities the item already names are left out.
 */
function toolScope(memory: ExtractedMemory, ran: WhatRan): EntityRef[] {
  if (!TOOL_SCOPED_KINDS.has(memory.kind)) return [];
  const named = new Set(memory.appliesTo.entities.map((e) => `${e.kind}:${e.name.trim().toLowerCase()}`));
  const text = [memory.title, memory.statement, memory.rationale ?? "", ...memory.facts].join("\n");
  const out: EntityRef[] = commandsNamedIn(text, ran.commands).map((name) => ({ kind: "command" as const, name }));
  // A procedure says how to run something, not what a failure looks like: the words it shares with a failed call are the command.
  const error = memory.kind === "procedure" ? undefined : errorNamedIn(text, ran.failures);
  if (error) out.push({ kind: "error", name: error });
  return out.filter((e) => !named.has(`${e.kind}:${e.name.toLowerCase()}`));
}

/** The names of the shell commands a batch ran, see commandNames. */
function eventCommands(events: ToolEvent[]): string[] {
  const out = new Set<string>();
  for (const event of events) {
    const input = event.input;
    if (input === null || typeof input !== "object") continue;
    const command = (input as Record<string, unknown>).command;
    if (typeof command === "string") for (const name of commandNames(command)) out.add(name);
    if (out.size >= MAX_EVENT_PATHS) break;
  }
  return [...out].slice(0, MAX_EVENT_PATHS);
}

// Knowledge said to come from the session's change, but naming none of the files it edited, is tied to this many of them.
const MAX_UNNAMED_ANCHOR_FILES = 4;

/**
 * The session edits a memory rests on, as anchors. Knowledge rests on edits only when it holds
 * because of them: extraction says so, and where it did not say, a file the memory itself marks
 * as modified is taken as the sign.
 */
function restsOn(memory: ExtractedMemory, files: FileTouch[], scope: string[], edits: ReadonlyMap<string, string[]>): CodeAnchor[] {
  const modified = files.filter((f) => f.mode === "modified").map((f) => f.path);
  let about: string[];
  if (memory.fromChange === undefined) about = modified;
  else if (!memory.fromChange) about = [];
  else {
    about = [...files.map((f) => f.path), ...scope].filter((file) => edits.has(file));
    if (about.length === 0) about = [...edits.keys()].slice(-MAX_UNNAMED_ANCHOR_FILES);
  }
  const anchors: CodeAnchor[] = [];
  for (const file of new Set(about)) {
    const lines = edits.get(file);
    if (lines) anchors.push({ path: file, lines: [...lines] });
  }
  return anchors;
}

/** Every string in a tool input or result, however deeply nested. */
function leaves(value: unknown, out: string[] = [], depth = 0): string[] {
  if (typeof value === "string") out.push(value);
  else if (Array.isArray(value)) for (const item of value) leaves(item, out, depth + 1);
  else if (value !== null && typeof value === "object" && depth < 6) for (const item of Object.values(value)) leaves(item, out, depth + 1);
  return out;
}

/**
 * What a batch of tool calls showed of a file: the squashed text of every call that names it,
 * in its input (a path field, a shell command) or in its result (a search hit). Quoted evidence
 * is checked against this, so a line the model made up, or took from another file, is not kept.
 */
function shownBy(events: ToolEvent[], root: string): (file: string) => string {
  const calls = events
    .filter((event) => !event.isError)
    .map((event) => ({ paths: new Set(eventPaths([event], root)), text: [...leaves(event.input), ...leaves(event.output)].join("\n"), squashed: undefined as string | undefined }));
  return (file) =>
    calls
      .filter((call) => call.paths.has(file) || call.text.includes(file))
      .map((call) => (call.squashed ??= squash(call.text)))
      .join("\n");
}

const MAX_SESSION_PATHS = 2_000;

/**
 * Extraction sometimes writes a path the session never used: with the project folder's own name
 * in front, or with leading directories dropped. When exactly one file the session's tools named
 * differs from it only by such a prefix, that file is meant. Anything else is left as written.
 */
export function knownPath(file: string, seen: ReadonlySet<string>): string {
  if (seen.has(file) || file.startsWith("/")) return file;
  const matches = [...seen].filter((known) => !known.startsWith("/") && (file.endsWith(`/${known}`) || known.endsWith(`/${file}`)));
  return matches.length === 1 ? (matches[0] as string) : file;
}

// No single call counts for more than extraction will show of it.
const MAX_EVENT_CHARS = 10_000;

function size(value: unknown): number {
  if (typeof value === "string") return value.length;
  if (value === undefined || value === null) return 0;
  try {
    return JSON.stringify(value).length;
  } catch {
    return 0;
  }
}

// How many calls seen in a transcript are kept while no reported call has matched them.
const MAX_UNMATCHED_CALLS = 5_000;

const DEFAULT_IGNORED_TOOLS = ["TodoWrite", "TaskCreate", "TaskUpdate", "TaskList", "TaskGet", "AskUserQuestion", "ExitPlanMode", "EnterPlanMode", "ToolSearch"];

interface SessionState {
  id: string;
  host: string;
  project: string;
  root: string;
  /** The project's memory is switched off: nothing of the session is recorded. */
  off: boolean;
  /** When the running turn began, and whether a file tool has edited anything in it. */
  turnStartedAt: number;
  turnEdited: boolean;
  /** What the running turn's failed shell calls were trying to do (commandAttempts), and whether one of them could not be run at all. */
  turnFailed: Set<string>;
  turnCouldNotRun: boolean;
  /** The running turn got a command to work that had failed in it, and memory did not already hold how. */
  turnWorkedOut: boolean;
  /** Procedures whose command this session has run with success, so each is counted as seen again once a session. */
  ran: Set<number>;
  /** The last batch of the running turn in which nothing had been edited yet. It is what led up to the edit, and is extracted with it. */
  held: ToolEvent[];
  /** The host's transcript of the session and how far it has been read, when the host reports one. */
  transcript?: { path: string; offset: number };
  /** What the agent wrote before a tool call, by the call's id, read from the transcript and not yet handed to extraction. */
  said: Map<string, string>;
  /**
   * The tool calls the transcript shows that have not been matched to a reported call yet, in the order
   * made, with null where the user spoke. A call in here that is never reported was ignored, or turned
   * down before it ran; what the agent wrote before it goes to the next reported call, or to the end of the turn.
   */
  order: (string | null)[];
  promptNumber: number;
  promptText?: string;
  /** The latest prompt an extraction has been queued for; a turn of pure conversation is extracted once. */
  extractedPrompt: number;
  startedAt: number;
  buffer: ToolEvent[];
  /** Rough size of the buffer as extraction will see it. */
  bufferChars: number;
  /** Files the session's tool calls named, as normalized paths. What extraction says about files is checked against these. */
  paths: Set<string>;
  /** Per file the session edited: lines it wrote, kept with its memories so a later session can tell whether the edit is still there. */
  edits: Map<string, string[]>;
  /** The agent's latest message, for hosts that report it apart from the end of the turn. */
  lastResponse?: string;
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
  private readonly batchChars: number;
  private readonly ignored: Set<string>;
  private readonly ignoredPrefixes: readonly string[];
  private readonly resolveProject: NonNullable<CaptureOptions["resolveProject"]>;
  private readonly now: () => number;
  private readonly log: (message: string, detail?: unknown) => void;
  private readonly onMemoryStored: (memory: Memory) => void;
  private readonly place: NonNullable<CaptureOptions["place"]>;
  private readonly placeBatch: NonNullable<CaptureOptions["placeBatch"]>;
  private readonly detectRenames: NonNullable<CaptureOptions["detectRenames"]>;
  private readonly agentText: CaptureOptions["agentText"];
  private readonly editsOnly: boolean;
  private readonly changedSince: (root: string, sinceMs: number) => boolean;
  private readonly onSessionEnd: (sessionId: string) => void;

  constructor(store: MemoryStore, extractor: Extractor, options: CaptureOptions = {}) {
    this.store = store;
    this.extractor = extractor;
    this.batchSize = options.batchSize ?? 20;
    this.batchChars = options.batchChars ?? 60_000;
    this.ignored = new Set(options.ignoredTools ?? DEFAULT_IGNORED_TOOLS);
    this.ignoredPrefixes = options.ignoredToolPrefixes ?? [];
    this.resolveProject = options.resolveProject ?? ((cwd) => ({ root: cwd, project: path.basename(cwd) || "unknown" }));
    this.now = options.now ?? Date.now;
    this.log = options.log ?? (() => {});
    this.onMemoryStored = options.onMemoryStored ?? (() => {});
    this.place =
      options.place ??
      (async (memory, placement) => {
        const stored = this.store.addMemory(memory);
        const actions: string[] = [];
        for (const id of placement?.replaces ?? []) {
          this.store.supersede(stored.id, id, REPLACED_BY_SESSION);
          actions.push(`superseded #${id}`);
        }
        return { memory: stored, stored: true, actions };
      });
    this.placeBatch =
      options.placeBatch ??
      (async (items) => {
        const out: ({ placement: Placed } | { error: unknown })[] = [];
        for (const item of items) {
          try {
            out.push({ placement: await this.place(item.memory, item.replaces ? { replaces: item.replaces } : {}) });
          } catch (error) {
            out.push({ error });
          }
        }
        return out;
      });
    this.detectRenames = options.detectRenames ?? (() => []);
    this.agentText = options.agentText;
    this.editsOnly = options.editsOnly ?? false;
    this.changedSince = options.changedSince ?? (() => false);
    this.onSessionEnd = options.onSessionEnd ?? (() => {});
  }

  /** Idempotent. Also called lazily when an event arrives for a session this process has not seen. */
  sessionStart(input: { sessionId: string; cwd: string; host: string }): SessionState {
    const existing = this.sessions.get(input.sessionId);
    if (existing) return existing;
    const { root, project } = this.resolveProject(input.cwd);
    if (this.store.projectMemory(project) === "off") {
      // Kept so later events of the session are turned away without asking the store each time.
      const off: SessionState = {
        id: input.sessionId, host: input.host, project, root, off: true, turnStartedAt: this.now(), turnEdited: false, turnFailed: new Set(), turnCouldNotRun: false, turnWorkedOut: false, ran: new Set(), held: [], said: new Map(), order: [],
        promptNumber: 0, extractedPrompt: 0, startedAt: this.now(), buffer: [], bufferChars: 0, paths: new Set(), edits: new Map(), work: Promise.resolve(),
      };
      this.sessions.set(input.sessionId, off);
      return off;
    }
    this.store.upsertProject({ key: project, name: project, root });
    this.store.startSession({ id: input.sessionId, project, host: input.host, startedAt: this.now() });
    const startedAt = this.store.getSession(input.sessionId)?.startedAt ?? this.now();
    // After a worker restart the session already has prompts; continue their numbering.
    const prompts = this.store.sessionPrompts(input.sessionId);
    const last = prompts.at(-1);
    const state: SessionState = {
      id: input.sessionId,
      host: input.host,
      off: false,
      turnStartedAt: this.now(),
      turnEdited: false,
      turnFailed: new Set(),
      turnCouldNotRun: false,
      turnWorkedOut: false,
      ran: new Set(),
      held: [],
      said: new Map(),
      order: [],
      project,
      root,
      promptNumber: last?.number ?? 0,
      extractedPrompt: last?.number ?? 0,
      startedAt,
      ...(last ? { promptText: last.text } : {}),
      buffer: [],
      bufferChars: 0,
      paths: new Set(),
      edits: new Map(),
      work: Promise.resolve(),
    };
    this.sessions.set(input.sessionId, state);
    return state;
  }

  prompt(input: { sessionId: string; cwd: string; host: string; text: string }): void {
    const session = this.sessionStart(input);
    if (session.off) return;
    // Tool calls still buffered belong to the previous request: extract them under it.
    this.scheduleFlush(session);
    session.promptNumber += 1;
    session.promptText = input.text;
    session.turnStartedAt = this.now();
    session.turnEdited = false;
    session.turnFailed = new Set();
    session.turnCouldNotRun = false;
    session.turnWorkedOut = false;
    delete session.lastResponse;
    this.store.addPrompt({ sessionId: session.id, number: session.promptNumber, text: input.text, createdAt: this.now() });
  }

  /** Switches recording for a project, for the sessions already running in it as well. */
  setProjectMemory(project: string, memory: "on" | "off"): void {
    this.store.setProjectMemory(project, memory);
    for (const [id, session] of this.sessions) {
      if (session.project !== project) continue;
      if (memory === "off") {
        Object.assign(session, { off: true, buffer: [], bufferChars: 0, held: [] });
      } else if (session.off) {
        // Forgotten, so its next event starts it properly.
        this.sessions.delete(id);
      }
    }
  }

  toolUse(input: { sessionId: string; cwd: string; host: string; toolName: string; toolInput: unknown; toolResponse: unknown; isError?: boolean; callId?: string; transcript?: string }): void {
    if (this.ignored.has(input.toolName) || this.ignoredPrefixes.some((prefix) => input.toolName.startsWith(prefix))) return;
    const session = this.sessionStart(input);
    if (session.off) return;
    // Only a call that can be found in a transcript carries its id: the two are of no use apart.
    const callId = this.agentText && input.callId && input.transcript && path.isAbsolute(input.transcript) && input.transcript.endsWith(".jsonl") ? input.callId : undefined;
    if (callId && session.transcript?.path !== input.transcript) session.transcript = { path: input.transcript as string, offset: 0 };
    if (!input.isError) this.noteEdit(session, input.toolName, input.toolInput);
    this.noteRun(session, input.toolInput, input.toolResponse, input.isError ?? false);
    const event: ToolEvent = { sessionId: session.id, toolName: input.toolName, input: input.toolInput, output: undefined, isError: false, at: 0 };
    if (session.paths.size < MAX_SESSION_PATHS) for (const p of eventPaths([event], session.root)) session.paths.add(p);
    session.buffer.push({
      sessionId: session.id,
      toolName: input.toolName,
      input: input.toolInput,
      output: input.toolResponse,
      isError: input.isError ?? false,
      at: this.now(),
      ...(session.promptNumber > 0 ? { promptNumber: session.promptNumber } : {}),
      ...(callId ? { callId } : {}),
    });
    session.bufferChars += Math.min(size(input.toolInput) + size(input.toolResponse), MAX_EVENT_CHARS);
    if (session.buffer.length >= this.batchSize || session.bufferChars >= this.batchChars) this.scheduleFlush(session, undefined, true);
  }

  /**
   * A shell call came back. Two things are read off it, both without a model:
   *
   * How the commands memory knows are doing. A procedure whose command ran is seen again; one whose
   * command could not be run at all is marked, and says so wherever it is shown until a run works
   * or something replaces it. A command that ran and reported a failure (a red test run) says
   * nothing about the procedure.
   *
   * Whether the turn worked out how to run something: a command failed, and later the same command
   * worked, or any other did after one that could not be run. Such a turn is extracted like one that
   * edited a file, unless memory already held the command that worked.
   */
  private noteRun(session: SessionState, toolInput: unknown, toolResponse: unknown, failed: boolean): void {
    const command = toolInput !== null && typeof toolInput === "object" ? (toolInput as Record<string, unknown>).command : undefined;
    if (typeof command !== "string" || !command.trim()) return;
    // A call the user stopped says nothing about the command.
    if (failed && toolResponse !== null && typeof toolResponse === "object" && (toolResponse as Record<string, unknown>).interrupted === true) return;
    const attempts = commandAttempts(command);
    try {
      const procedures = this.store
        .knowledgeForEntities(session.project, commandNames(command).map((name) => ({ kind: "command" as const, name })))
        .map((item) => item.knowledge)
        // A procedure that only mentions this command, say as the one it replaced, is not the one being run.
        .filter((k) => k.kind === "procedure" && runsCommandOf(k.statement, command));
      if (failed) {
        const reason = couldNotRun(leaves(toolResponse).join("\n"));
        for (const attempt of attempts) session.turnFailed.add(attempt);
        if (reason) session.turnCouldNotRun = true;
        // With several commands on one line there is no telling which of them was not there to run.
        if (reason && attempts.length === 1) for (const k of procedures) this.store.markRun(k.id, { ok: false, at: this.now(), error: reason });
        return;
      }
      for (const k of procedures) {
        if (!session.ran.has(k.id)) {
          session.ran.add(k.id);
          this.store.reinforce(k.id, this.now());
        }
        this.store.markRun(k.id, { ok: true, at: this.now() });
      }
      // Memory already held the command that worked: there is nothing new in it to record.
      if (procedures.length === 0 && attempts.length > 0 && (session.turnCouldNotRun || attempts.some((attempt) => session.turnFailed.has(attempt)))) session.turnWorkedOut = true;
    } catch (err) {
      this.log("run not noted", { session: session.id, error: String(err) });
    }
  }

  private noteEdit(session: SessionState, toolName: string, toolInput: unknown): void {
    const edit = editOf(toolName, toolInput);
    if (!edit) return;
    session.turnEdited = true;
    const file = normalizeFilePath(edit.path, session.root);
    const lines = mergeAnchors(session.edits.get(file) ?? [], edit);
    if (lines.length > 0) session.edits.set(file, lines);
    else session.edits.delete(file);
  }

  /** The agent said something. Kept until the turn ends, for hosts whose stop event does not carry it. */
  response(input: { sessionId: string; cwd: string; host: string; text: string }): void {
    const session = this.sessionStart(input);
    if (!session.off) session.lastResponse = input.text;
  }

  /** The agent finished a turn: extract what is buffered. */
  stop(input: { sessionId: string; cwd: string; host: string; lastAssistantMessage?: string }): Promise<void> {
    const session = this.sessionStart(input);
    if (session.off) return Promise.resolve();
    const closing = input.lastAssistantMessage ?? session.lastResponse;
    delete session.lastResponse;
    this.scheduleFlush(session, closing);
    session.work = session.work.then(() => this.recordRenames(session));
    return session.work;
  }

  end(input: { sessionId: string }): Promise<void> {
    const session = this.sessions.get(input.sessionId);
    if (!session) return Promise.resolve();
    if (session.off) {
      this.sessions.delete(session.id);
      return Promise.resolve();
    }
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

  /**
   * Queues extraction of what is buffered. `closingMessage` is what the agent said at the end of
   * the turn; with it, a turn that made no tool calls is still extracted, because rules and
   * decisions are often settled in conversation alone.
   */
  private scheduleFlush(session: SessionState, closingMessage?: string, inProgress = false): void {
    // Captured now: by the time the batch runs, the session may be on a later prompt.
    const promptNumber = session.promptNumber;
    const prompt = session.promptText;
    if (session.buffer.length === 0) {
      const conversationOnly =
        closingMessage !== undefined && promptNumber > session.extractedPrompt && (prompt?.trim().length ?? 0) >= MIN_CONVERSATION_PROMPT_CHARS;
      if (!conversationOnly) return;
    }
    const events = session.buffer;
    // The edits made up to here. A memory from this batch can rest on these, not on what the agent writes while the batch is being extracted.
    const edits = new Map([...session.edits].map(([file, lines]) => [file, [...lines]]));
    session.buffer = [];
    session.bufferChars = 0;
    session.extractedPrompt = promptNumber;
    // Captured now as well: a later request starts a new turn before this batch runs.
    const turn = { startedAt: session.turnStartedAt, edited: session.turnEdited || session.turnWorkedOut };
    session.work = session.work.then(() => this.extract(session, events, promptNumber, prompt, closingMessage, inProgress, edits, turn));
  }

  private async extract(
    session: SessionState,
    events: ToolEvent[],
    promptNumber: number,
    prompt: string | undefined,
    closingMessage: string | undefined,
    inProgress: boolean,
    edits: ReadonlyMap<string, string[]>,
    turn: { startedAt: number; edited: boolean },
  ): Promise<void> {
    let extracted: ExtractedMemory[];
    try {
      if (session.off) return;
      const { trailing } = await this.attachAgentText(session, events, inProgress);
      // What the agent wrote after the turn's last reported call, before a call that was never reported, is read with its closing words.
      if (trailing.length > 0) closingMessage = [...trailing, ...(closingMessage?.trim() ? [closingMessage] : [])].join("\n\n");
      // Only a turn that edited a file, or got a failing command to work, is worth a model call. An edit is one made
      // with a file tool, or through the shell, which only the working tree shows.
      if (this.editsOnly) {
        if (!turn.edited && !this.changedSince(session.root, turn.startedAt)) {
          // The calls just before the first edit are what led to it, so one such batch waits for the next of its turn.
          session.held = inProgress ? events : [];
          this.log("nothing edited or worked out; not extracted", { session: session.id, calls: events.length, inProgress });
          return;
        }
        events.unshift(...session.held);
        session.held = [];
      }
      // Read when the batch runs, not when it was queued: earlier batches of this session have landed by now.
      const recorded = this.recordedSince(session);
      const recordedIds = new Set(recorded.map((m) => m.id));
      // What is known about the files the batch touched, then about the commands it ran.
      const byFile = this.store.knowledgeInScope(session.project, { files: eventPaths(events, session.root) });
      const byCommand = this.store.knowledgeForEntities(session.project, eventCommands(events).map((name) => ({ kind: "command" as const, name }))).map((item) => item.knowledge);
      const scoped = [...new Map([...byFile, ...byCommand].map((k) => [k.id, k])).values()].filter((k) => !recordedIds.has(k.id)).slice(0, MAX_KNOWN);
      const scopedIds = new Set(scoped.map((k) => k.id));
      // How things are run here is shown whatever files were touched: otherwise every session would write the test command down again.
      const setup = this.store
        .activeKnowledge(session.project, SETUP_POOL)
        .filter((k) => (k.kind === "environment" || k.kind === "procedure") && !recordedIds.has(k.id) && !scopedIds.has(k.id))
        .slice(0, MAX_KNOWN_SETUP);
      // A command that could not be run when last tried is shown as such, so that the session that finds what works replaces it.
      const known = [...scoped, ...setup].map((k) => ({ id: k.id, kind: k.kind, statement: k.lastRun && !k.lastRun.ok ? `${k.statement} (could not be run when last tried${k.lastRun.error ? `: ${k.lastRun.error}` : ""})` : k.statement }));
      // Only this session's own knowledge may be named as replaced: what the remember tool added came from the user.
      const alreadyRecorded: RecordedItem[] = recorded.map((m) => ({ ...(m.sessionId === session.id && m.status === "active" ? { id: m.id } : {}), line: `[${m.kind}] ${m.statement}` }));
      extracted = await this.extractor.extractMemories(
        {
          project: session.project,
          projectRoot: session.root,
          ...(prompt !== undefined ? { prompt } : {}),
          ...(closingMessage?.trim() ? { agentMessage: closingMessage } : {}),
          ...(alreadyRecorded.length > 0 ? { alreadyRecorded } : {}),
          ...(known.length > 0 ? { known } : {}),
          ...(inProgress ? { inProgress: true } : {}),
        },
        events,
      );
    } catch (err) {
      // A failed batch is dropped, not retried: memory must never stall or pile up behind an outage.
      this.log("extraction failed; batch dropped", { session: session.id, events: events.length, error: String(err) });
      return;
    }
    const shown = shownBy(events, session.root);
    const ran = whatRan(events);
    // The whole batch goes to placement together: its knowledge is compared with what is known in one judge call.
    const items: { memory: NewMemory; replaces?: number[] }[] = [];
    for (const memory of extracted) {
      try {
        const replaces = memory.replaces ?? [];
        items.push({ memory: this.toNewMemory(session, memory, promptNumber, edits, shown, ran), ...(replaces.length > 0 ? { replaces } : {}) });
      } catch (err) {
        this.log("memory rejected by store", { session: session.id, title: memory.title, error: String(err) });
      }
    }
    let results: Awaited<ReturnType<typeof this.placeBatch>> = [];
    try {
      results = await this.placeBatch(items);
    } catch (err) {
      this.log("placement failed; batch dropped", { session: session.id, memories: items.length, error: String(err) });
    }
    results.forEach((result, index) => {
      if ("error" in result) {
        this.log("memory rejected by store", { session: session.id, title: items[index]?.memory.title, error: String(result.error) });
        return;
      }
      const placed = result.placement;
      if (placed.stored) this.onMemoryStored(placed.memory);
      if (placed.actions.length > 0) this.log("memory placed", { id: placed.memory.id, actions: placed.actions });
    });
    this.log("batch extracted", { session: session.id, events: events.length, memories: extracted.length });
  }

  /**
   * Gives each call of a batch what the agent wrote before it, from the host's transcript. Read here,
   * when the batch is extracted, and not when a call is reported: by now the transcript has caught up
   * with all but perhaps the last call. A transcript that cannot be read leaves the batch as it was.
   *
   * Not every call in the transcript is reported: ignored tools are not, and a call the user or a
   * permission rule turned down fires no hook at all. What the agent wrote before such a call goes to
   * the next reported one. After the last reported call of a finished turn it is returned as `trailing`.
   */
  private async attachAgentText(session: SessionState, events: ToolEvent[], inProgress: boolean): Promise<{ read: boolean; trailing: string[] }> {
    const transcript = session.transcript;
    if (!this.agentText || !transcript) return { read: false, trailing: [] };
    let read = false;
    try {
      const found = await this.agentText(session.host, transcript.path, transcript.offset);
      if (found) {
        read = true;
        transcript.offset = found.offset;
        for (const [id, said] of found.byCall) session.said.set(id, said);
        session.order.push(...found.order);
        // A transcript read whole in advance (a replay) or calls that are never matched would pile up.
        if (session.order.length > MAX_UNMATCHED_CALLS) for (const id of session.order.splice(0, session.order.length - MAX_UNMATCHED_CALLS)) if (id !== null) session.said.delete(id);
      }
    } catch (err) {
      this.log("transcript not read", { session: session.id, error: String(err) });
    }
    const reported = new Map(events.flatMap((event) => (event.callId ? [[event.callId, event] as const] : [])));
    const take = (id: string): string[] => {
      const said = session.said.get(id);
      session.said.delete(id);
      return said ? [said] : [];
    };
    let last = -1;
    session.order.forEach((id, index) => {
      if (id !== null && reported.has(id)) last = index;
    });
    let carried: string[] = [];
    let next = 0;
    for (; next <= last; next++) {
      const id = session.order[next] as string | null;
      // The user spoke: what was carried belongs to a turn that is over.
      if (id === null) carried = [];
      else if (reported.has(id)) {
        const said = [...carried, ...take(id)];
        if (said.length > 0) (reported.get(id) as ToolEvent).agentText = said.join("\n\n");
        carried = [];
      } else carried.push(...take(id));
    }
    // Past the last reported call. While the turn runs, those calls may still be reported; once it is over they never will be.
    const trailing: string[] = [];
    if (!inProgress) {
      let began = last >= 0;
      for (; next < session.order.length; next++) {
        const id = session.order[next] as string | null;
        if (id === null) {
          // The request this turn began with is skipped; the next one ends the turn.
          if (began) break;
        } else {
          began = true;
          trailing.push(...take(id));
        }
      }
    }
    session.order.splice(0, next);
    this.log("agent text read", { session: session.id, calls: events.length, withText: events.filter((event) => event.agentText).length, ...(trailing.length > 0 ? { trailing: trailing.length } : {}) });
    return { read, trailing };
  }

  /**
   * What this session has produced so far, plus knowledge that entered the project while it ran.
   * The second part covers the remember tool, which writes without knowing which session called it.
   */
  private recordedSince(session: SessionState): Memory[] {
    const byId = new Map<number, Memory>();
    for (const memory of this.store.sessionMemories(session.id)) byId.set(memory.id, memory);
    for (const knowledge of this.store.activeKnowledge(session.project, MAX_ALREADY_RECORDED)) {
      if (knowledge.createdAt >= session.startedAt) byId.set(knowledge.id, knowledge);
    }
    return [...byId.values()].sort((a, b) => a.id - b.id).slice(-MAX_ALREADY_RECORDED);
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

  private toNewMemory(
    session: SessionState,
    memory: ExtractedMemory,
    promptNumber: number,
    edits: ReadonlyMap<string, string[]>,
    shown: (file: string) => string,
    ran: WhatRan,
  ): NewMemory {
    const rel = (p: string) => knownPath(normalizeFilePath(p, session.root), session.paths);
    const files: FileTouch[] = memory.files.map((f) => ({ path: rel(f.path), mode: f.mode }));
    let anchors = restsOn(memory, files, memory.appliesTo.files.map(rel), edits);
    // Knowledge tied to no edit rests on the lines it quoted from what the session saw.
    if (anchors.length === 0 && memory.evidence) {
      anchors = quotedAnchors(memory.evidence.map((e) => ({ file: rel(e.file), lines: e.lines })), shown);
    }
    const ents = (refs: EntityRef[]): EntityRef[] => refs.map((e) => ({ ...e, ...(e.definedIn ? { definedIn: rel(e.definedIn) } : {}) }));
    return {
      type: "knowledge",
      project: session.project,
      title: memory.title,
      narrative: memory.narrative,
      facts: memory.facts,
      sessionId: session.id,
      ...(promptNumber > 0 ? { promptNumber } : {}),
      files,
      entities: ents(memory.entities),
      ...(anchors.length > 0 ? { anchors } : {}),
      kind: memory.kind,
      statement: memory.statement,
      ...(memory.rationale !== undefined ? { rationale: memory.rationale } : {}),
      appliesTo: { files: memory.appliesTo.files.map(rel), entities: [...ents(memory.appliesTo.entities.filter((e) => e.kind !== "error" || errorWasPrinted(e.name, ran.outputs))), ...toolScope(memory, ran)] },
    };
  }
}
