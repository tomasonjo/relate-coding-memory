import type { EntityRef, EventKind, FileTouch, KnowledgeKind, KnowledgeMemory, Memory, Verified } from "./types.ts";

/** One tool call the agent made, as reported by a host. */
export interface ToolEvent {
  sessionId: string;
  toolName: string;
  input: unknown;
  output: unknown;
  isError: boolean;
  at: number;
  /** The user prompt this happened under, if known. */
  promptNumber?: number;
  /** The host's id for the call, when it gives one. Used to find the call in the host's transcript. */
  callId?: string;
  /**
   * What the agent wrote before making this call, since the call before it: its text to the user and,
   * where the host records it, its thinking. Filled in from the host's transcript when the batch is extracted.
   */
  agentText?: string;
}

export interface ExtractionContext {
  project: string;
  /** Absolute path of the project root; file paths in memories are relative to it. */
  projectRoot?: string;
  /** What the user asked for in the turn these events belong to. */
  prompt?: string;
  /** What the agent said when it finished the turn. Often the only place its reasoning is stated. */
  agentMessage?: string;
  /**
   * What is currently held true about the files this stretch touched. Shown so it is not written
   * again, and so that work which makes an item false can say which item it replaces.
   */
  known?: { id: number; kind: KnowledgeKind; statement: string }[];
  /** True when the batch was cut in the middle of a turn: the agent is still working and more calls follow. */
  inProgress?: boolean;
  /**
   * The memories this session has already produced, so the same thing is not written twice.
   * Knowledge carries its id: when later work in the session makes it untrue, extraction can say which item it replaces.
   */
  alreadyRecorded?: RecordedItem[];
}

export interface RecordedItem {
  /** Present for knowledge, which can be replaced; absent for events, which are history. */
  id?: number;
  line: string;
}

interface ExtractedBase {
  title: string;
  narrative: string;
  facts: string[];
  files: FileTouch[];
  entities: EntityRef[];
}

export interface ExtractedEvent extends ExtractedBase {
  type: "event";
  kind: EventKind;
  /** Whether the session showed the work working; absent when extraction did not say. */
  verified?: Verified;
}

export interface ExtractedKnowledge extends ExtractedBase {
  type: "knowledge";
  kind: KnowledgeKind;
  statement: string;
  rationale?: string;
  appliesTo: { files: string[]; entities: EntityRef[] };
  /**
   * True when it holds only because of code the session wrote or changed, false when it was already
   * so before; absent when extraction did not say. Decides whether the memory is tied to the session's edits.
   */
  fromChange?: boolean;
  /** Ids of knowledge shown to extraction (ExtractionContext.known or alreadyRecorded) that the session's work made untrue. */
  replaces?: number[];
  /** Lines of code the statement rests on, as extraction quoted them. Untrusted until checked against the tool calls. */
  evidence?: QuotedLines[];
}

/** Lines quoted from one file. */
export interface QuotedLines {
  file: string;
  lines: string[];
}

export type ExtractedMemory = ExtractedEvent | ExtractedKnowledge;

export interface ExtractedSummary {
  request: string;
  learned: string;
  completed: string;
  nextSteps: string;
}

export interface SummaryInput {
  project: string;
  prompts: string[];
  memories: Memory[];
  lastAssistantMessage?: string;
}

/**
 * How an existing piece of knowledge stands once a new one arrives.
 * - same: the new one says nothing the existing one does not
 * - supersedes: the new one replaces it; the existing one no longer holds
 * - refines: the new one adds detail; both hold
 * - contradicts: they conflict and it is not clear the new one wins
 */
export type RelationKind = "same" | "supersedes" | "refines" | "contradicts" | "unrelated";

export interface KnowledgeRelation {
  /** Id of the existing knowledge. */
  id: number;
  relation: RelationKind;
  confidence: number;
  reason: string;
}

export interface RelationInput {
  /** Ids among `existing` that the same session recorded earlier, before the work the new item reports. */
  sameSession?: number[];
  incoming: {
    kind: KnowledgeKind;
    statement: string;
    rationale?: string;
    appliesTo: string[];
    /** How the new item came about, which is what tells a deliberate change from a slip. */
    narrative?: string;
    /** The user request the agent was working on when it was recorded. */
    request?: string;
  };
  existing: KnowledgeMemory[];
}

/** Turns raw activity into memories. The only component that calls an LLM during capture. */
export interface Extractor {
  /**
   * Returns an empty list when nothing in the batch is worth remembering.
   * `events` may be empty for a turn that was only conversation; the request and closing message are then the source.
   */
  extractMemories(context: ExtractionContext, events: ToolEvent[]): Promise<ExtractedMemory[]>;
  /** Returns null when the session did nothing worth summarizing. */
  summarize(input: SummaryInput): Promise<ExtractedSummary | null>;
  /** Classifies each existing item against the incoming one. Items left out count as unrelated. */
  relateKnowledge(input: RelationInput): Promise<KnowledgeRelation[]>;
  /**
   * The same for several incoming items in one call: the answer's entry i holds the verdicts for
   * `inputs[i]`. Every input has at least one existing item. An extractor without this is asked
   * about one item at a time.
   */
  relateKnowledgeBatch?(inputs: RelationInput[]): Promise<KnowledgeRelation[][]>;
}
