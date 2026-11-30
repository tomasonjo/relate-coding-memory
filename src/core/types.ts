// Domain types for the memory graph. No I/O here.

/** Something that was done. Immutable history. */
export type EventKind = "bugfix" | "feature" | "refactor" | "change";
/** Something that holds until replaced. */
export type KnowledgeKind = "decision" | "fact" | "gotcha" | "convention";
export type KnowledgeStatus = "active" | "superseded" | "retracted";
export type EntityKind = "symbol" | "module" | "dependency" | "config" | "command" | "error";
/** How a link was made, so it can be weighted and audited. */
export type LinkSource = "extraction" | "heuristic" | "llm" | "user";
export type TouchMode = "read" | "modified";

export const EVENT_KINDS: readonly EventKind[] = ["bugfix", "feature", "refactor", "change"];
export const KNOWLEDGE_KINDS: readonly KnowledgeKind[] = ["decision", "fact", "gotcha", "convention"];

export interface Project {
  key: string;
  name: string;
  root?: string;
}

export interface Session {
  id: string;
  project: string;
  /** Which agent host produced it, e.g. "claude-code". */
  host: string;
  startedAt: number;
  endedAt?: number;
}

export interface Prompt {
  sessionId: string;
  number: number;
  text: string;
  createdAt: number;
}

export interface Summary {
  sessionId: string;
  request: string;
  learned: string;
  completed: string;
  nextSteps: string;
  createdAt: number;
}

/**
 * Lines of a file that a memory rests on, kept so a later session can tell
 * whether they are still in the code it is looking at. Either lines the session
 * wrote with a file tool, or lines it saw and extraction quoted as evidence.
 */
export interface CodeAnchor {
  /** Repo-relative path, see normalizeFilePath. */
  path: string;
  lines: string[];
  /** True when the lines were quoted from what the session saw of the file, not taken from an edit it made. */
  read?: boolean;
}

/** Whether the session showed a piece of work working: a test or reproduction run after the change. */
export type Verified = "yes" | "no" | "failed";
export const VERIFIED: readonly Verified[] = ["yes", "no", "failed"];

export interface FileTouch {
  /** Repo-relative path, see normalizeFilePath. */
  path: string;
  mode: TouchMode;
}

export interface EntityRef {
  kind: EntityKind;
  name: string;
  /** For symbols: the file that defines it. Makes the key unambiguous. */
  definedIn?: string;
}

export interface Entity {
  key: string;
  project: string;
  kind: EntityKind;
  name: string;
  /** For symbols whose defining file is known. */
  definedIn?: string;
}

interface MemoryBase {
  id: number;
  project: string;
  title: string;
  narrative: string;
  facts: string[];
  createdAt: number;
  sessionId?: string;
  promptNumber?: number;
  /** Set when the memory rests on edits its session made, or on lines it quoted from the code; see CodeAnchor. */
  anchors?: CodeAnchor[];
}

export interface EventMemory extends MemoryBase {
  type: "event";
  kind: EventKind;
  verified?: Verified;
}

export interface KnowledgeMemory extends MemoryBase {
  type: "knowledge";
  kind: KnowledgeKind;
  /** One sentence that states the decision, fact, gotcha or convention. */
  statement: string;
  rationale?: string;
  status: KnowledgeStatus;
  validFrom: number;
  validTo?: number;
  /** How many times this has been observed again instead of stored twice. */
  seenCount: number;
  lastSeen: number;
}

export type Memory = EventMemory | KnowledgeMemory;

interface NewMemoryBase {
  project: string;
  title: string;
  narrative: string;
  facts?: string[];
  createdAt?: number;
  sessionId?: string;
  promptNumber?: number;
  files?: FileTouch[];
  entities?: EntityRef[];
  anchors?: CodeAnchor[];
}

export interface NewEvent extends NewMemoryBase {
  type: "event";
  kind: EventKind;
  verified?: Verified;
}

export interface NewKnowledge extends NewMemoryBase {
  type: "knowledge";
  kind: KnowledgeKind;
  statement: string;
  rationale?: string;
  /** The code this knowledge governs. */
  appliesTo?: { files?: string[]; entities?: EntityRef[] };
}

export type NewMemory = NewEvent | NewKnowledge;

/**
 * Typed links between memories.
 * - SUPPORTED_BY: knowledge -> the memory that backs it
 * - CONTRADICTS: memory -> the knowledge it conflicts with (both stay current)
 * - IMPLEMENTS: event -> the knowledge it carried out
 * - REFINES: knowledge -> older knowledge it adds detail to (both stay current)
 */
export type EvidenceType = "SUPPORTED_BY" | "CONTRADICTS" | "IMPLEMENTS" | "REFINES";

export interface LinkMeta {
  confidence: number;
  source: LinkSource;
  reason?: string;
}

/** Active knowledge found through its scope. */
export interface ScopedKnowledge {
  knowledge: KnowledgeMemory;
  /** The file path or entity name in its scope that matched the lookup. */
  via: string;
}

/** Knowledge reached from a seed memory through a shared file or entity. */
export interface RelatedKnowledge {
  seedId: number;
  knowledge: KnowledgeMemory;
  /** The file path or entity name that connects them. */
  via: string;
}

export interface Evidence {
  type: EvidenceType;
  memory: Memory;
  confidence: number;
  source: LinkSource;
}

export interface Provenance {
  memory: Memory;
  prompt?: Prompt;
  evidence: Evidence[];
  files: FileTouch[];
  appliesTo: string[];
  entities: Entity[];
}

export interface HistoryEntry {
  knowledge: KnowledgeMemory;
  /** Why the next item in the chain replaced this one. */
  supersededBecause?: string;
}
