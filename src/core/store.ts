import type {
  Entity,
  EntityKind,
  EntityRef,
  EvidenceType,
  FileTouch,
  HistoryEntry,
  KnowledgeKind,
  KnowledgeMemory,
  LinkMeta,
  Memory,
  NewMemory,
  Project,
  Prompt,
  Provenance,
  RelatedKnowledge,
  Scope,
  ScopedKnowledge,
  Session,
} from "./types.ts";
import type { SearchHit } from "./search.ts";

/**
 * The system of record for the memory graph, including each memory's
 * embedding. Turning text into an embedding is not part of it: SearchIndex
 * does that and stores the result here.
 */
export interface MemoryStore {
  // --- episodes ---
  upsertProject(project: Project): void;
  /** Whether sessions in the project are recorded. On unless it was switched off. */
  projectMemory(key: string): "on" | "off";
  /** Switches recording for a project, creating the project if it is not known yet. */
  setProjectMemory(key: string, memory: "on" | "off"): void;
  startSession(session: Session): void;
  endSession(id: string, endedAt: number): void;
  getSession(id: string): Session | undefined;
  addPrompt(prompt: Prompt): void;
  /** Prompts of a session, oldest first. */
  sessionPrompts(sessionId: string): Prompt[];

  // --- memories ---
  /** Writes the memory and all its edges atomically. Files and entities are created on first sight. */
  addMemory(memory: NewMemory): Memory;
  getMemories(ids: number[]): Memory[];
  /** The files each of these memories touched (TOUCHES), by memory id. Memories that touched none are left out. */
  touchedFiles(ids: number[]): Map<number, FileTouch[]>;
  /** What each of these memories governs (APPLIES_TO): the files, and the entities by kind. Memories that govern nothing are left out. */
  scopes(ids: number[]): Map<number, Scope>;
  /** Memories recorded in a session, oldest first. */
  sessionMemories(sessionId: string): Memory[];
  recentMemories(project: string, limit: number): Memory[];
  /** All memories with an id above `afterId`, in id order. */
  listMemories(afterId: number, limit: number): Memory[];

  // --- search by meaning ---
  /**
   * Prepares the vector index for embeddings of this model and size. If the store was embedded with
   * another model, its embeddings are removed: vectors of two models cannot be compared.
   */
  useEmbeddings(model: string, dimensions: number): void;
  /** Stores each memory's embedding on its node, in one transaction. */
  setEmbeddings(entries: { id: number; vector: Float32Array }[]): void;
  /** Memories with no embedding yet and an id above `afterId`, in id order. */
  unembedded(afterId: number, limit: number): Memory[];
  /** The project's memories nearest to this vector, most similar first, scored by cosine similarity. */
  nearest(project: string, vector: Float32Array, limit: number): SearchHit[];

  // --- knowledge ---
  activeKnowledge(project: string, limit: number): KnowledgeMemory[];
  /** The same items in the same order, as id and kind only: enough to choose from a large pool without reading every item. */
  activeKnowledgeHeads(project: string, limit: number): { id: number; kind: KnowledgeKind }[];
  /** Active knowledge whose scope includes one of these entities, with the entity that matched. For commands and errors. */
  knowledgeForEntities(project: string, refs: EntityRef[]): ScopedKnowledge[];
  /** The entities of one kind a project knows. */
  entitiesOfKind(project: string, kind: EntityKind): Entity[];
  /** Active knowledge whose scope includes this file. */
  knowledgeForFile(project: string, path: string): ScopedKnowledge[];
  /**
   * Active knowledge that applies to a file or entity the given memories are about.
   * This is the graph step of recall: from what matched, to what governs the same code.
   */
  relatedKnowledge(seedIds: number[], limit: number): RelatedKnowledge[];
  /** Active knowledge whose scope includes any of these files or entities. */
  knowledgeInScope(project: string, scope: { files?: string[]; entities?: EntityRef[] }): KnowledgeMemory[];
  /** The active head of the chain this item belongs to. Undefined if the chain ends in a retraction. */
  currentVersion(id: number): KnowledgeMemory | undefined;
  /**
   * For each of the given knowledge ids that something still standing contradicts: the ids of what contradicts it.
   * Such knowledge is current but in doubt, and is shown with that warning.
   */
  disputes(ids: number[]): Map<number, number[]>;
  /** Oldest to newest. */
  history(id: number): HistoryEntry[];
  why(id: number): Provenance | undefined;

  // --- knowledge evolution ---
  /** Marks `olderId` superseded by `newerId`. Both must be knowledge in the same project. */
  supersede(newerId: number, olderId: number, meta: LinkMeta): void;
  /** Records that existing knowledge was observed again. */
  reinforce(id: number, at: number): KnowledgeMemory;
  /** Records how the last run of a procedure's command went. A run that worked also counts as the item being seen again. */
  markRun(id: number, run: { ok: boolean; at: number; error?: string }): void;
  retract(id: number, reason: string, at: number): void;
  linkEvidence(fromId: number, type: EvidenceType, toId: number, meta: LinkMeta): void;
  /** Widens what a piece of knowledge applies to. Existing scope is kept. */
  addScope(id: number, scope: { files?: string[]; entities?: EntityRef[] }): void;

  // --- entities ---
  entitiesIn(project: string): Entity[];
  /** Entities of one kind with exactly this name. */
  findEntities(project: string, kind: EntityKind, name: string): Entity[];

  // --- files ---
  /** Records that a file moved. Knowledge scoped to the old path then also applies to the new one. */
  recordRename(project: string, from: string, to: string): void;

  // --- housekeeping ---
  /**
   * Writes the whole graph as JSON lines: a header, then every node, then every
   * relationship. The backup format, and the way out if the engine has to change.
   */
  exportGraph(write: (line: string) => void): { nodes: number; relationships: number };
  /** Loads an export into an empty store. Refuses if the store already holds memories. */
  importGraph(lines: Iterable<string>): { nodes: number; relationships: number };
  stats(): StoreStats;
  schemaVersion(): number;
  checkpoint(): void;
}

export interface StoreStats {
  projects: number;
  sessions: number;
  memories: number;
  activeKnowledge: number;
  supersededKnowledge: number;
  files: number;
  entities: number;
}

export class MemoryStoreError extends Error {
  readonly code: "not_found" | "invalid" | "locked";
  constructor(code: "not_found" | "invalid" | "locked", message: string) {
    super(message);
    this.name = "MemoryStoreError";
    this.code = code;
  }
}
