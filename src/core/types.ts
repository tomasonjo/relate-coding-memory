// Domain types for the memory graph. No I/O here.

/**
 * Something that holds until replaced. The first four say how the code and the project are;
 * `environment` is what must be in place to run things here, and `procedure` is how a task is done here.
 */
export type KnowledgeKind = "decision" | "fact" | "gotcha" | "convention" | "environment" | "procedure";
export type KnowledgeStatus = "active" | "superseded" | "retracted";
export type EntityKind = "symbol" | "module" | "dependency" | "config" | "command" | "error";
/** How a link was made, so it can be weighted and audited. */
export type LinkSource = "extraction" | "heuristic" | "llm" | "user";
export type TouchMode = "read" | "modified";

export const KNOWLEDGE_KINDS: readonly KnowledgeKind[] = ["decision", "fact", "gotcha", "convention", "environment", "procedure"];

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

export interface KnowledgeMemory extends MemoryBase {
  type: "knowledge";
  kind: KnowledgeKind;
  /** One sentence that states it. */
  statement: string;
  rationale?: string;
  status: KnowledgeStatus;
  validFrom: number;
  validTo?: number;
  /** How many times this has been observed again instead of stored twice. */
  seenCount: number;
  lastSeen: number;
  /**
   * For a procedure: how the last run of its command went, as far as a session showed. `ok` false
   * means the command could not be run at all (not installed, script gone), with the line that said so.
   */
  lastRun?: { ok: boolean; at: number; error?: string };
}

/** Every memory is knowledge. What a session did is in the repository's history, and is not recorded again here. */
export type Memory = KnowledgeMemory;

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

export interface NewKnowledge extends NewMemoryBase {
  type: "knowledge";
  kind: KnowledgeKind;
  statement: string;
  rationale?: string;
  /** The code this knowledge governs. */
  appliesTo?: { files?: string[]; entities?: EntityRef[] };
}

export type NewMemory = NewKnowledge;

/**
 * Typed links between memories.
 * - SUPPORTED_BY: knowledge -> the knowledge that backs it
 * - CONTRADICTS: knowledge -> the knowledge it conflicts with (both stay current)
 * - REFINES: knowledge -> older knowledge it adds detail to (both stay current)
 */
export type EvidenceType = "SUPPORTED_BY" | "CONTRADICTS" | "REFINES";

export interface LinkMeta {
  confidence: number;
  source: LinkSource;
  reason?: string;
}

/** Active knowledge found through its scope. */
/** What a piece of knowledge governs: the files, and the entities by kind and name. */
export interface Scope {
  files: string[];
  entities: { kind: EntityKind; name: string }[];
}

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
  /** The reason given when this item was retracted. */
  retractedBecause?: string;
}
