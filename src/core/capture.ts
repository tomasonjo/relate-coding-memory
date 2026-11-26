import type { EntityRef, EventKind, FileTouch, KnowledgeKind, KnowledgeMemory, Memory } from "./types.ts";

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
}

export interface ExtractionContext {
  project: string;
  /** Absolute path of the project root; file paths in memories are relative to it. */
  projectRoot?: string;
  /** What the user asked for in the turn these events belong to. */
  prompt?: string;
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
}

export interface ExtractedKnowledge extends ExtractedBase {
  type: "knowledge";
  kind: KnowledgeKind;
  statement: string;
  rationale?: string;
  appliesTo: { files: string[]; entities: EntityRef[] };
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
  incoming: { kind: KnowledgeKind; statement: string; rationale?: string; appliesTo: string[] };
  existing: KnowledgeMemory[];
}

/** Turns raw activity into memories. The only component that calls an LLM during capture. */
export interface Extractor {
  /** Returns an empty list when nothing in the batch is worth remembering. */
  extractMemories(context: ExtractionContext, events: ToolEvent[]): Promise<ExtractedMemory[]>;
  /** Returns null when the session did nothing worth summarizing. */
  summarize(input: SummaryInput): Promise<ExtractedSummary | null>;
  /** Classifies each existing item against the incoming one. Items left out count as unrelated. */
  relateKnowledge(input: RelationInput): Promise<KnowledgeRelation[]>;
}
