import relate from "@relate/relate";
import type { Connection, Database, NodeValue, ParamValue } from "@relate/relate";
import { entityKey, fileKey } from "../core/keys.ts";
import { MemoryStoreError } from "../core/store.ts";
import type { SearchHit } from "../core/search.ts";
import type { MemoryStore, StoreStats } from "../core/store.ts";
import { KNOWLEDGE_KINDS } from "../core/types.ts";
import type {
  CodeAnchor,
  Entity,
  EntityKind,
  EntityRef,
  Evidence,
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
} from "../core/types.ts";

// 2: every memory is knowledge. A store written before that also holds events (what a session did)
// and session notes; opening it takes the events out of the memories, see `migrate`.
export const SCHEMA_VERSION = 2;

const SCHEMA: readonly string[] = [
  "CREATE CONSTRAINT meta_key IF NOT EXISTS FOR (x:Meta) REQUIRE x.key IS UNIQUE",
  "CREATE CONSTRAINT project_key IF NOT EXISTS FOR (p:Project) REQUIRE p.key IS UNIQUE",
  "CREATE CONSTRAINT session_id IF NOT EXISTS FOR (s:Session) REQUIRE s.id IS UNIQUE",
  "CREATE CONSTRAINT prompt_key IF NOT EXISTS FOR (p:Prompt) REQUIRE p.key IS UNIQUE",
  "CREATE CONSTRAINT memory_id IF NOT EXISTS FOR (m:Memory) REQUIRE m.id IS UNIQUE",
  "CREATE CONSTRAINT file_key IF NOT EXISTS FOR (f:File) REQUIRE f.key IS UNIQUE",
  "CREATE CONSTRAINT entity_key IF NOT EXISTS FOR (e:Entity) REQUIRE e.key IS UNIQUE",
  "CREATE INDEX memory_project IF NOT EXISTS FOR (m:Memory) ON (m.project)",
  "CREATE INDEX memory_created IF NOT EXISTS FOR (m:Memory) ON (m.created_at)",
  "CREATE INDEX entity_project IF NOT EXISTS FOR (e:Entity) ON (e.project)",
];

// Interpolated as literals after this check, never passed as $(type): a parameter type expands every relationship.
const EVIDENCE_TYPES: readonly EvidenceType[] = ["SUPPORTED_BY", "CONTRADICTS", "REFINES"];
// How many renames back a file's knowledge is followed.
const MAX_RENAMES = 5;
// Upper bound on supersession chain length that traversals follow.
const MAX_CHAIN = 50;
const VECTOR_INDEX = "memory_embedding";
const EMBEDDING_BATCH = 500;
const EXPORT_FORMAT = "relate-memory-export";
const EXPORT_PAGE = 2000;
// Labels and relationship types from an import file are interpolated into Cypher, so they must be plain identifiers.
const IDENTIFIER = /^[A-Za-z][A-Za-z0-9_]*$/;

type Params = { [name: string]: ParamValue };
type Row = Record<string, unknown>;

export interface RelateStoreOptions {
  /** Clock, injectable for tests. */
  now?: () => number;
  /**
   * For evaluations: "no-entities" writes no link from knowledge to an entity, "no-files" none to a file
   * (TOUCHES or APPLIES_TO). An entity's DEFINED_IN is the entity's own and stays. Default "all".
   */
  links?: "all" | "no-entities" | "no-files";
}

/**
 * MemoryStore on RelateDB.
 *
 * RelateDB allows one writer process per store and the Node client is
 * synchronous, so every method here runs to completion without interleaving.
 * Traversals are always anchored on an already-bound node: the spike measured
 * the same hop at 0.4 ms anchored and 463 ms unanchored.
 */
export class RelateMemoryStore implements MemoryStore {
  private readonly db: Database;
  private readonly conn: Connection;
  private readonly now: () => number;
  private readonly fileLinks: boolean;
  private readonly entityLinks: boolean;
  /** Size of the embeddings the vector index takes; 0 until useEmbeddings. */
  private dimensions = 0;

  private constructor(db: Database, now: () => number, links: RelateStoreOptions["links"] = "all") {
    this.db = db;
    this.conn = db.connect();
    this.now = now;
    this.fileLinks = links !== "no-files";
    this.entityLinks = links !== "no-entities";
  }

  /** Opens (and if needed creates) a store. `path` is a directory or ":memory:". */
  static open(path: string, options: RelateStoreOptions = {}): RelateMemoryStore {
    let db: Database;
    try {
      db = relate.Database.open(path);
    } catch (err) {
      // The client reports a held writer lock as an opaque internal error.
      throw new MemoryStoreError(
        "locked",
        `Could not open the memory store at ${path}. Another process may already have it open for writing. (${(err as Error).message})`,
      );
    }
    const store = new RelateMemoryStore(db, options.now ?? Date.now, options.links);
    store.bootstrap();
    return store;
  }

  private bootstrap(): void {
    for (const statement of SCHEMA) this.conn.query(statement);
    this.run("MERGE (x:Meta {key: 'schema_version'}) ON CREATE SET x.value = $v", { v: SCHEMA_VERSION });
    this.run("MERGE (x:Meta {key: 'memory_seq'}) ON CREATE SET x.value = 0");
    const found = this.schemaVersion();
    if (found > SCHEMA_VERSION) {
      throw new MemoryStoreError("invalid", `Store schema version ${found} is newer than this build supports (${SCHEMA_VERSION}).`);
    }
    if (found < SCHEMA_VERSION) this.migrate();
  }

  /**
   * Brings a store written by an earlier build up to this one. Events, which recorded what a session
   * did, are no longer memories: they lose that label and are read by nothing. They stay in the graph
   * with their links, as do the session notes, because nothing is deleted from it.
   */
  private migrate(): void {
    this.tx(() => {
      this.run("MATCH (m:Event) REMOVE m:Memory");
      this.run("MATCH (x:Meta {key: 'schema_version'}) SET x.value = $v", { v: SCHEMA_VERSION });
    });
  }

  // --- helpers ---

  private run(cypher: string, params: Params = {}): Row[] {
    return this.conn.query(cypher, params).rows;
  }

  private tx<T>(fn: () => T): T {
    this.conn.begin();
    try {
      const result = fn();
      this.conn.commit();
      return result;
    } catch (err) {
      try {
        this.conn.rollback();
      } catch {
        // The original error is the one worth reporting.
      }
      throw err;
    }
  }

  private requireKnowledge(id: number): KnowledgeMemory {
    const [memory] = this.getMemories([id]);
    if (!memory) throw new MemoryStoreError("not_found", `Memory ${id} does not exist.`);
    return memory;
  }

  // --- episodes ---

  upsertProject(project: Project): void {
    this.run("MERGE (p:Project {key: $key}) SET p.name = $name, p.root = $root", {
      key: project.key,
      name: project.name,
      root: project.root ?? null,
    });
  }

  projectMemory(key: string): "on" | "off" {
    const row = this.run("MATCH (p:Project {key: $key}) RETURN p.memory AS memory", { key })[0];
    return row?.memory === "off" ? "off" : "on";
  }

  setProjectMemory(key: string, memory: "on" | "off"): void {
    this.tx(() => {
      this.run("MERGE (p:Project {key: $key}) ON CREATE SET p.name = $key", { key });
      this.run("MATCH (p:Project {key: $key}) SET p.memory = $memory", { key, memory });
    });
  }

  startSession(session: Session): void {
    this.tx(() => {
      this.run("MERGE (p:Project {key: $key}) ON CREATE SET p.name = $key", { key: session.project });
      // Idempotent: a host may report the same session start more than once (resume, compact).
      this.run(
        `MERGE (s:Session {id: $id})
         ON CREATE SET s.project = $project, s.host = $host, s.started_at = $startedAt
         WITH s MATCH (p:Project {key: $project}) MERGE (s)-[:IN_PROJECT]->(p)`,
        { id: session.id, project: session.project, host: session.host, startedAt: session.startedAt },
      );
    });
  }

  endSession(id: string, endedAt: number): void {
    const rows = this.run("MATCH (s:Session {id: $id}) SET s.ended_at = $endedAt RETURN s.id AS id", { id, endedAt });
    if (rows.length === 0) throw new MemoryStoreError("not_found", `Session ${id} does not exist.`);
  }

  getSession(id: string): Session | undefined {
    const row = this.run("MATCH (s:Session {id: $id}) RETURN s", { id })[0];
    if (!row) return undefined;
    const p = (row.s as NodeValue).properties;
    return {
      id: p.id as string,
      project: p.project as string,
      host: p.host as string,
      startedAt: Number(p.started_at),
      ...(p.ended_at !== undefined && p.ended_at !== null ? { endedAt: Number(p.ended_at) } : {}),
    };
  }

  sessionPrompts(sessionId: string): Prompt[] {
    return this.run("MATCH (s:Session {id: $sessionId})-[:HAS_PROMPT]->(p:Prompt) RETURN p ORDER BY p.number", { sessionId }).map((row) => {
      const p = (row.p as NodeValue).properties;
      return { sessionId: p.session_id as string, number: Number(p.number), text: p.text as string, createdAt: Number(p.created_at) };
    });
  }

  addPrompt(prompt: Prompt): void {
    const rows = this.run(
      `MATCH (s:Session {id: $sessionId})
       MERGE (p:Prompt {key: $key})
       ON CREATE SET p.session_id = $sessionId, p.number = $number, p.text = $text, p.created_at = $createdAt
       MERGE (s)-[:HAS_PROMPT]->(p)
       RETURN p.key AS key`,
      { ...prompt, key: promptKey(prompt.sessionId, prompt.number) },
    );
    if (rows.length === 0) throw new MemoryStoreError("not_found", `Session ${prompt.sessionId} does not exist.`);
  }

  // --- memories ---

  addMemory(input: NewMemory): Memory {
    validateNewMemory(input);
    const createdAt = input.createdAt ?? this.now();
    const files = this.fileLinks ? dedupeTouches(input.files ?? []) : [];
    const mentioned = this.entityLinks ? (input.entities ?? []) : [];
    const scopeFiles = this.fileLinks ? [...new Set(input.appliesTo?.files ?? [])] : [];
    const scopeEntities = this.entityLinks ? (input.appliesTo?.entities ?? []) : [];

    const id = this.tx(() => {
      const id = Number(this.run("MATCH (x:Meta {key: 'memory_seq'}) SET x.value = x.value + 1 RETURN x.value AS id")[0].id);
      const props: Params = {
        id,
        project: input.project,
        kind: input.kind,
        title: input.title,
        narrative: input.narrative,
        facts: input.facts ?? [],
        created_at: createdAt,
      };
      if (input.sessionId !== undefined) props.session_id = input.sessionId;
      if (input.promptNumber !== undefined) props.prompt_number = input.promptNumber;
      // Stored as one JSON string: the lines are only ever read back whole.
      if (input.anchors && input.anchors.length > 0) props.anchors = JSON.stringify(input.anchors);

      props.statement = input.statement;
      if (input.rationale !== undefined) props.rationale = input.rationale;
      props.status = "active";
      props.valid_from = createdAt;
      props.seen_count = 1;
      props.last_seen = createdAt;
      this.run("CREATE (m:Memory:Knowledge) SET m = $props", { props });

      if (input.sessionId !== undefined) {
        const linked = this.run(
          "MATCH (m:Memory {id: $id}) MATCH (s:Session {id: $sessionId}) CREATE (m)-[:IN_SESSION]->(s) RETURN s.id AS id",
          { id, sessionId: input.sessionId },
        );
        if (linked.length === 0) throw new MemoryStoreError("not_found", `Session ${input.sessionId} does not exist.`);
        if (input.promptNumber !== undefined) {
          // A missing prompt is tolerated: the hook that records it can race with extraction.
          this.run("MATCH (m:Memory {id: $id}) MATCH (p:Prompt {key: $key}) CREATE (m)-[:FROM_PROMPT]->(p)", {
            id,
            key: promptKey(input.sessionId, input.promptNumber),
          });
        }
      }

      if (files.length > 0) {
        this.run(
          `MATCH (m:Memory {id: $id})
           UNWIND $files AS f
           MERGE (x:File {key: f.key}) ON CREATE SET x.project = $project, x.path = f.path
           CREATE (m)-[:TOUCHES {mode: f.mode}]->(x)`,
          { id, project: input.project, files: files.map((f) => ({ ...f, key: fileKey(input.project, f.path) })) },
        );
      }
      this.linkEntities(id, input.project, mentioned, "MENTIONS");
      if (scopeFiles.length > 0) {
        this.run(
          `MATCH (m:Memory {id: $id})
           UNWIND $files AS f
           MERGE (x:File {key: f.key}) ON CREATE SET x.project = $project, x.path = f.path
           CREATE (m)-[:APPLIES_TO]->(x)`,
          { id, project: input.project, files: scopeFiles.map((path) => ({ path, key: fileKey(input.project, path) })) },
        );
      }
      this.linkEntities(id, input.project, scopeEntities, "APPLIES_TO");
      return id;
    });
    return this.getMemories([id])[0];
  }

  private linkEntities(memoryId: number, project: string, refs: EntityRef[], type: "MENTIONS" | "APPLIES_TO"): void {
    if (refs.length === 0) return;
    const byKey = new Map<string, { key: string; kind: string; name: string; definedIn: string | null }>();
    for (const ref of refs) {
      const key = entityKey(project, ref);
      byKey.set(key, { key, kind: ref.kind, name: ref.name.trim(), definedIn: ref.definedIn ?? null });
    }
    const entities = [...byKey.values()];
    this.run(
      `MATCH (m:Memory {id: $id})
       UNWIND $entities AS e
       MERGE (x:Entity {key: e.key}) ON CREATE SET x.project = $project, x.kind = e.kind, x.name = e.name, x.defined_in = e.definedIn
       MERGE (m)-[:${type}]->(x)`,
      { id: memoryId, project, entities },
    );
    const defined = entities.filter((e) => e.definedIn !== null).map((e) => ({ key: e.key, path: e.definedIn, fileKey: fileKey(project, e.definedIn as string) }));
    if (defined.length > 0) {
      this.run(
        `UNWIND $defined AS d
         MATCH (x:Entity {key: d.key})
         MERGE (f:File {key: d.fileKey}) ON CREATE SET f.project = $project, f.path = d.path
         MERGE (x)-[:DEFINED_IN]->(f)`,
        { project, defined },
      );
    }
  }

  getMemories(ids: number[]): Memory[] {
    if (ids.length === 0) return [];
    const byId = new Map<number, Memory>();
    for (const row of this.run("MATCH (m:Memory) WHERE m.id IN $ids RETURN m {.*, embedding: null} AS m", { ids })) {
      const memory = toMemory(row.m as Row);
      byId.set(memory.id, memory);
    }
    return ids.map((id) => byId.get(id)).filter((m): m is Memory => m !== undefined);
  }

  touchedFiles(ids: number[]): Map<number, FileTouch[]> {
    const out = new Map<number, FileTouch[]>();
    if (ids.length === 0) return out;
    const rows = this.run("MATCH (m:Memory) WHERE m.id IN $ids MATCH (m)-[r:TOUCHES]->(f:File) RETURN m.id AS id, f.path AS path, r.mode AS mode ORDER BY id, path", { ids });
    for (const row of rows) {
      const id = Number(row.id);
      out.set(id, [...(out.get(id) ?? []), { path: row.path as string, mode: row.mode as FileTouch["mode"] }]);
    }
    return out;
  }

  scopes(ids: number[]): Map<number, Scope> {
    const out = new Map<number, Scope>();
    if (ids.length === 0) return out;
    // Anchored on the memories; no label on x, which is a File (it has a path) or an Entity (a kind and a name).
    const rows = this.run("MATCH (m:Memory) WHERE m.id IN $ids MATCH (m)-[:APPLIES_TO]->(x) RETURN m.id AS id, x.path AS path, x.kind AS kind, x.name AS name ORDER BY id", { ids });
    for (const row of rows) {
      const id = Number(row.id);
      const scope = out.get(id) ?? { files: [], entities: [] };
      if (typeof row.path === "string") scope.files.push(row.path);
      else if (typeof row.name === "string") scope.entities.push({ kind: row.kind as EntityKind, name: row.name });
      out.set(id, scope);
    }
    return out;
  }

  sessionMemories(sessionId: string): Memory[] {
    return this.run("MATCH (s:Session {id: $sessionId})<-[:IN_SESSION]-(m:Memory) RETURN m {.*, embedding: null} AS m ORDER BY m.id", { sessionId }).map((row) =>
      toMemory(row.m as Row),
    );
  }

  recentMemories(project: string, limit: number): Memory[] {
    return this.run(
      "MATCH (m:Memory) WHERE m.project = $project RETURN m {.*, embedding: null} AS m ORDER BY m.created_at DESC, m.id DESC LIMIT $limit",
      { project, limit },
    ).map((row) => toMemory(row.m as Row));
  }

  listMemories(afterId: number, limit: number): Memory[] {
    return this.run("MATCH (m:Memory) WHERE m.id > $afterId RETURN m {.*, embedding: null} AS m ORDER BY m.id LIMIT $limit", { afterId, limit }).map((row) =>
      toMemory(row.m as Row),
    );
  }

  // --- search by meaning ---

  useEmbeddings(model: string, dimensions: number): void {
    if (!Number.isInteger(dimensions) || dimensions <= 0) throw new MemoryStoreError("invalid", `Invalid embedding size ${dimensions}.`);
    const wanted = `${model}/${dimensions}`;
    const found = this.run("MATCH (x:Meta {key: 'embedding_model'}) RETURN x.value AS v")[0]?.v;
    if (found !== wanted) {
      // The index's size is fixed when it is created, and SHOW INDEXES does not report it: the Meta node records it.
      this.conn.query(`DROP INDEX ${VECTOR_INDEX} IF EXISTS`);
      this.tx(() => {
        this.run("MATCH (m:Memory) WHERE m.embedding IS NOT NULL REMOVE m.embedding");
        this.run("MERGE (x:Meta {key: 'embedding_model'}) SET x.value = $v", { v: wanted });
      });
    }
    // Project and status are carried in the index, so the filter is applied inside the search, not after it.
    this.conn.query(
      `CREATE VECTOR INDEX ${VECTOR_INDEX} IF NOT EXISTS FOR (m:Memory) ON (m.embedding) WITH [m.project, m.status]
       OPTIONS {indexConfig: {\`vector.dimensions\`: ${dimensions}, \`vector.similarity_function\`: 'cosine'}}`,
    );
    this.dimensions = dimensions;
  }

  setEmbeddings(entries: { id: number; vector: Float32Array }[]): void {
    // RelateDB stores a vector of the wrong size, or of zeros, without complaint and leaves it out of the index.
    for (const { vector } of entries) {
      if (vector.length !== this.dimensions) throw new MemoryStoreError("invalid", `Expected an embedding of ${this.dimensions} values, got ${vector.length}.`);
    }
    for (let i = 0; i < entries.length; i += EMBEDDING_BATCH) {
      const rows = entries.slice(i, i + EMBEDDING_BATCH).map(({ id, vector }) => ({ id, v: toVector(vector) }));
      this.run("UNWIND $rows AS row MATCH (m:Memory {id: row.id}) SET m.embedding = row.v", { rows });
    }
  }

  unembedded(afterId: number, limit: number): Memory[] {
    return this.run("MATCH (m:Memory) WHERE m.id > $afterId AND m.embedding IS NULL RETURN m {.*, embedding: null} AS m ORDER BY m.id LIMIT $limit", { afterId, limit }).map((row) =>
      toMemory(row.m as Row),
    );
  }

  nearest(project: string, vector: Float32Array, limit: number): SearchHit[] {
    if (this.dimensions === 0 || vector.length !== this.dimensions) return [];
    const rows = this.run(
      `MATCH (m:Memory) SEARCH m IN (VECTOR INDEX ${VECTOR_INDEX} FOR $v WHERE m.project = $project LIMIT $limit) SCORE AS s
       RETURN m.id AS id, s ORDER BY s DESC, id DESC`,
      { v: toVector(vector), project, limit },
    );
    // The index scores cosine similarity as (1 + cos) / 2; callers get the cosine back.
    return rows.map((row) => ({ id: Number(row.id), score: 2 * Number(row.s) - 1 }));
  }

  // --- knowledge ---

  activeKnowledge(project: string, limit: number): KnowledgeMemory[] {
    return this.run(
      `MATCH (k:Knowledge) WHERE k.project = $project AND k.status = 'active'
       RETURN k {.*, embedding: null} AS k ORDER BY k.last_seen DESC, k.id DESC LIMIT $limit`,
      { project, limit },
    ).map((row) => toMemory(row.k as Row));
  }

  activeKnowledgeHeads(project: string, limit: number): { id: number; kind: KnowledgeKind }[] {
    return this.run(
      `MATCH (k:Knowledge) WHERE k.project = $project AND k.status = 'active'
       RETURN k.id AS id, k.kind AS kind ORDER BY k.last_seen DESC, k.id DESC LIMIT $limit`,
      { project, limit },
    ).map((row) => ({ id: Number(row.id), kind: row.kind as KnowledgeKind }));
  }

  knowledgeForFile(project: string, path: string): ScopedKnowledge[] {
    const key = fileKey(project, path);
    // No label on k in these three: only knowledge has APPLIES_TO, and a label on the far node makes the planner
    // scan that label (4.8 ms against 0.9 at 50k memories, once every memory is knowledge).
    const direct = this.run(
      "MATCH (f:File {key: $key})<-[:APPLIES_TO]-(k) WHERE k.status = 'active' RETURN k {.*, embedding: null} AS k, f.path AS via",
      { key },
    );
    const viaEntity = this.run(
      `MATCH (f:File {key: $key})<-[:DEFINED_IN]-(e)<-[:APPLIES_TO]-(k)
       WHERE k.status = 'active' RETURN k {.*, embedding: null} AS k, e.name AS via`,
      { key },
    );
    // Knowledge recorded against a path this file used to have still applies.
    const viaRename = this.run(
      `MATCH (f:File {key: $key})<-[:RENAMED_TO*1..${MAX_RENAMES}]-(old)<-[:APPLIES_TO]-(k)
       WHERE k.status = 'active' RETURN k {.*, embedding: null} AS k, old.path AS via`,
      { key },
    );
    const seen = new Set<number>();
    const out: ScopedKnowledge[] = [];
    for (const row of [...direct, ...viaEntity, ...viaRename]) {
      const knowledge = toMemory(row.k as Row);
      if (seen.has(knowledge.id)) continue;
      seen.add(knowledge.id);
      out.push({ knowledge, via: row.via as string });
    }
    return out.sort((a, b) => b.knowledge.lastSeen - a.knowledge.lastSeen || b.knowledge.id - a.knowledge.id);
  }

  knowledgeForEntities(project: string, refs: EntityRef[]): ScopedKnowledge[] {
    const keys = [...new Set(refs.map((ref) => entityKey(project, ref)))];
    if (keys.length === 0) return [];
    // Anchored on the entities (a key-index lookup), then in along APPLIES_TO. No label on k: only knowledge has that link.
    const rows = this.run(
      `MATCH (e:Entity) WHERE e.key IN $keys
       MATCH (e)<-[:APPLIES_TO]-(k)
       WHERE k.status = 'active'
       RETURN k {.*, embedding: null} AS k, e.name AS via`,
      { keys },
    );
    const seen = new Set<number>();
    const out: ScopedKnowledge[] = [];
    for (const row of rows) {
      const knowledge = toMemory(row.k as Row);
      if (seen.has(knowledge.id)) continue;
      seen.add(knowledge.id);
      out.push({ knowledge, via: row.via as string });
    }
    return out.sort((a, b) => b.knowledge.lastSeen - a.knowledge.lastSeen || b.knowledge.id - a.knowledge.id);
  }

  entitiesOfKind(project: string, kind: EntityKind): Entity[] {
    return this.run("MATCH (e:Entity) WHERE e.project = $project AND e.kind = $kind RETURN e ORDER BY e.key", { project, kind }).map((row) => toEntity(row.e as NodeValue));
  }

  knowledgeInScope(project: string, scope: { files?: string[]; entities?: EntityRef[] }): KnowledgeMemory[] {
    const byId = new Map<number, KnowledgeMemory>();
    for (const path of scope.files ?? []) {
      for (const item of this.knowledgeForFile(project, path)) byId.set(item.knowledge.id, item.knowledge);
    }
    const keys = (scope.entities ?? []).map((ref) => entityKey(project, ref));
    if (keys.length > 0) {
      for (const row of this.run(
        "MATCH (e:Entity) WHERE e.key IN $keys MATCH (e)<-[:APPLIES_TO]-(k) WHERE k.status = 'active' RETURN k {.*, embedding: null} AS k",
        { keys },
      )) {
        const knowledge = toMemory(row.k as Row);
        byId.set(knowledge.id, knowledge);
      }
    }
    return [...byId.values()].sort((a, b) => b.lastSeen - a.lastSeen || b.id - a.id);
  }

  relatedKnowledge(seedIds: number[], limit: number): RelatedKnowledge[] {
    if (seedIds.length === 0) return [];
    // Anchored on the seeds (an id-index lookup), then out to what they touch and back in along APPLIES_TO.
    // No label on k: only knowledge has APPLIES_TO, and a label on the far node costs a label scan (10 ms against 3).
    return this.run(
      `MATCH (m:Memory) WHERE m.id IN $ids
       MATCH (m)-[:TOUCHES|APPLIES_TO|MENTIONS]->(x)<-[:APPLIES_TO]-(k)
       WHERE k.id <> m.id AND k.status = 'active'
       RETURN DISTINCT m.id AS seed, k {.*, embedding: null} AS k, coalesce(x.path, x.name) AS via
       LIMIT $limit`,
      { ids: seedIds, limit },
    ).map((row) => ({ seedId: Number(row.seed), knowledge: toMemory(row.k as Row), via: row.via as string }));
  }

  disputes(ids: number[]): Map<number, number[]> {
    const out = new Map<number, number[]>();
    if (ids.length === 0) return out;
    // Anchored on the knowledge (an id-index lookup), then in along CONTRADICTS. No label on m: in a second
    // MATCH a label on the far node makes the planner scan that label (331 ms against 0.11 ms at 50k memories),
    // and CONTRADICTS only ever comes from a memory.
    const rows = this.run(
      `MATCH (k:Knowledge) WHERE k.id IN $ids
       MATCH (k)<-[:CONTRADICTS]-(m)
       RETURN k.id AS id, m.id AS by, m.status AS status`,
      { ids },
    );
    for (const row of rows) {
      // A conflict raised by something since replaced or retracted no longer counts.
      if (row.status !== "active") continue;
      const id = Number(row.id);
      out.set(id, [...(out.get(id) ?? []), Number(row.by)]);
    }
    return out;
  }

  currentVersion(id: number): KnowledgeMemory | undefined {
    const start = this.requireKnowledge(id);
    // supersede() only accepts an active target, so each item has at most one successor and the head is unique.
    const rows = this.run(
      `MATCH (k:Knowledge {id: $id})<-[:SUPERSEDES*1..${MAX_CHAIN}]-(h:Knowledge)
       WHERE h.status <> 'superseded' RETURN h {.*, embedding: null} AS h`,
      { id },
    );
    const head = rows.length > 0 ? toMemory(rows[0].h as Row) : start;
    return head.status === "active" ? head : undefined;
  }

  history(id: number): HistoryEntry[] {
    this.requireKnowledge(id);
    const older = this.run(`MATCH (k:Knowledge {id: $id})-[:SUPERSEDES*1..${MAX_CHAIN}]->(x:Knowledge) RETURN x.id AS id`, { id });
    const newer = this.run(`MATCH (k:Knowledge {id: $id})<-[:SUPERSEDES*1..${MAX_CHAIN}]-(x:Knowledge) RETURN x.id AS id`, { id });
    const ids = [...new Set([id, ...older.map((r) => Number(r.id)), ...newer.map((r) => Number(r.id))])];
    const reasons = new Map<number, string>();
    for (const row of this.run(
      "MATCH (x:Knowledge) WHERE x.id IN $ids MATCH (x)<-[r:SUPERSEDES]-(:Knowledge) RETURN x.id AS id, r.reason AS reason",
      { ids },
    )) {
      if (typeof row.reason === "string") reasons.set(Number(row.id), row.reason);
    }
    const retracted = new Map<number, string>();
    for (const row of this.run("MATCH (x:Knowledge) WHERE x.id IN $ids AND x.status = 'retracted' RETURN x.id AS id, x.retracted_reason AS reason", { ids })) {
      if (typeof row.reason === "string") retracted.set(Number(row.id), row.reason);
    }
    return this.getMemories(ids)
      .sort((a, b) => a.validFrom - b.validFrom || a.id - b.id)
      .map((knowledge) => {
        const entry: HistoryEntry = { knowledge };
        const reason = reasons.get(knowledge.id);
        if (reason !== undefined) entry.supersededBecause = reason;
        const retractedBecause = retracted.get(knowledge.id);
        if (retractedBecause !== undefined) entry.retractedBecause = retractedBecause;
        return entry;
      });
  }

  why(id: number): Provenance | undefined {
    const [memory] = this.getMemories([id]);
    if (!memory) return undefined;
    const provenance: Provenance = { memory, evidence: [], files: [], appliesTo: [], entities: [] };

    const prompt = this.run("MATCH (m:Memory {id: $id})-[:FROM_PROMPT]->(p:Prompt) RETURN p", { id })[0];
    if (prompt) {
      const p = (prompt.p as NodeValue).properties;
      provenance.prompt = { sessionId: p.session_id as string, number: Number(p.number), text: p.text as string, createdAt: Number(p.created_at) };
    }
    const evidenceRows = [
      ...this.run("MATCH (m:Memory {id: $id})-[r:SUPPORTED_BY]->(x:Memory) RETURN 'SUPPORTED_BY' AS type, x {.*, embedding: null} AS x, r", { id }),
      ...this.run("MATCH (m:Memory {id: $id})<-[r:CONTRADICTS]-(x:Memory) RETURN 'CONTRADICTS' AS type, x {.*, embedding: null} AS x, r", { id }),
      ...this.run("MATCH (m:Memory {id: $id})-[r:REFINES]->(x:Memory) RETURN 'REFINES' AS type, x {.*, embedding: null} AS x, r", { id }),
    ];
    provenance.evidence = evidenceRows.map((row): Evidence => {
      const rel = (row.r as { properties: Record<string, unknown> }).properties;
      return {
        type: row.type as EvidenceType,
        memory: toMemory(row.x as Row),
        confidence: Number(rel.confidence),
        source: rel.source as Evidence["source"],
      };
    });
    provenance.files = this.run("MATCH (m:Memory {id: $id})-[r:TOUCHES]->(f:File) RETURN f.path AS path, r.mode AS mode ORDER BY path", { id }).map(
      (row) => ({ path: row.path as string, mode: row.mode as FileTouch["mode"] }),
    );
    provenance.appliesTo = this.run(
      "MATCH (m:Memory {id: $id})-[:APPLIES_TO]->(x) RETURN coalesce(x.path, x.name) AS target ORDER BY target",
      { id },
    ).map((row) => row.target as string);
    provenance.entities = this.run("MATCH (m:Memory {id: $id})-[:MENTIONS]->(e:Entity) RETURN e ORDER BY e.key", { id }).map((row) =>
      toEntity(row.e as NodeValue),
    );
    return provenance;
  }

  // --- knowledge evolution ---

  supersede(newerId: number, olderId: number, meta: LinkMeta): void {
    if (newerId === olderId) throw new MemoryStoreError("invalid", "Knowledge cannot supersede itself.");
    const newer = this.requireKnowledge(newerId);
    const older = this.requireKnowledge(olderId);
    if (newer.project !== older.project) throw new MemoryStoreError("invalid", "Supersession must stay within one project.");
    if (newer.status !== "active") throw new MemoryStoreError("invalid", `Memory ${newerId} is ${newer.status} and cannot supersede anything.`);
    // Requiring an active target keeps chains free of forks and cycles.
    if (older.status !== "active") throw new MemoryStoreError("invalid", `Memory ${olderId} is already ${older.status}.`);
    const at = this.now();
    this.run(
      `MATCH (a:Knowledge {id: $newerId}) MATCH (b:Knowledge {id: $olderId})
       CREATE (a)-[:SUPERSEDES {confidence: $confidence, source: $source, reason: $reason, created_at: $at}]->(b)
       SET b.status = 'superseded', b.valid_to = $at`,
      { newerId, olderId, confidence: meta.confidence, source: meta.source, reason: meta.reason ?? null, at },
    );
  }

  reinforce(id: number, at: number): KnowledgeMemory {
    this.requireKnowledge(id);
    this.run("MATCH (k:Knowledge {id: $id}) SET k.seen_count = k.seen_count + 1, k.last_seen = $at", { id, at });
    return this.getMemories([id])[0];
  }

  markRun(id: number, run: { ok: boolean; at: number; error?: string }): void {
    this.requireKnowledge(id);
    this.run(
      `MATCH (k:Knowledge {id: $id})
       SET k.last_run = $outcome, k.last_run_at = $at, k.last_run_error = $error, k.last_seen = CASE WHEN $ok THEN $at ELSE k.last_seen END`,
      { id, outcome: run.ok ? "ok" : "failed", at: run.at, error: run.ok ? null : (run.error ?? null), ok: run.ok },
    );
  }

  retract(id: number, reason: string, at: number): void {
    const knowledge = this.requireKnowledge(id);
    if (knowledge.status !== "active") throw new MemoryStoreError("invalid", `Memory ${id} is already ${knowledge.status}.`);
    this.run("MATCH (k:Knowledge {id: $id}) SET k.status = 'retracted', k.valid_to = $at, k.retracted_reason = $reason", { id, at, reason });
  }

  linkEvidence(fromId: number, type: EvidenceType, toId: number, meta: LinkMeta): void {
    if (!EVIDENCE_TYPES.includes(type)) throw new MemoryStoreError("invalid", `Unknown evidence type ${String(type)}.`);
    if (fromId === toId) throw new MemoryStoreError("invalid", "A memory cannot be evidence for itself.");
    const [from, to] = [this.getMemories([fromId])[0], this.getMemories([toId])[0]];
    if (!from) throw new MemoryStoreError("not_found", `Memory ${fromId} does not exist.`);
    if (!to) throw new MemoryStoreError("not_found", `Memory ${toId} does not exist.`);
    // Direction: knowledge -SUPPORTED_BY-> what backs it, knowledge -CONTRADICTS-> what it conflicts with, knowledge -REFINES-> the older item.
    this.run(
      `MATCH (a:Memory {id: $fromId}) MATCH (b:Memory {id: $toId})
       MERGE (a)-[r:${type}]->(b)
       SET r.confidence = $confidence, r.source = $source, r.reason = $reason, r.created_at = $at`,
      { fromId, toId, confidence: meta.confidence, source: meta.source, reason: meta.reason ?? null, at: this.now() },
    );
  }

  addScope(id: number, scope: { files?: string[]; entities?: EntityRef[] }): void {
    const knowledge = this.requireKnowledge(id);
    const files = this.fileLinks ? [...new Set(scope.files ?? [])] : [];
    const entities = this.entityLinks ? (scope.entities ?? []) : [];
    this.tx(() => {
      if (files.length > 0) {
        this.run(
          `MATCH (m:Memory {id: $id})
           UNWIND $files AS f
           MERGE (x:File {key: f.key}) ON CREATE SET x.project = $project, x.path = f.path
           MERGE (m)-[:APPLIES_TO]->(x)`,
          { id, project: knowledge.project, files: files.map((path) => ({ path, key: fileKey(knowledge.project, path) })) },
        );
      }
      this.linkEntities(id, knowledge.project, entities, "APPLIES_TO");
    });
  }

  // --- entities ---

  entitiesIn(project: string): Entity[] {
    return this.run("MATCH (e:Entity) WHERE e.project = $project RETURN e ORDER BY e.key", { project }).map((row) => toEntity(row.e as NodeValue));
  }

  findEntities(project: string, kind: EntityKind, name: string): Entity[] {
    return this.run("MATCH (e:Entity) WHERE e.project = $project AND e.kind = $kind AND e.name = $name RETURN e ORDER BY e.key", { project, kind, name }).map(
      (row) => toEntity(row.e as NodeValue),
    );
  }

  // --- files ---

  recordRename(project: string, from: string, to: string): void {
    if (from === to) throw new MemoryStoreError("invalid", "A file cannot be renamed to itself.");
    this.run(
      `MERGE (a:File {key: $fromKey}) ON CREATE SET a.project = $project, a.path = $from
       MERGE (b:File {key: $toKey}) ON CREATE SET b.project = $project, b.path = $to
       MERGE (a)-[:RENAMED_TO]->(b)`,
      { project, from, to, fromKey: fileKey(project, from), toKey: fileKey(project, to) },
    );
  }

  // --- housekeeping ---

  exportGraph(write: (line: string) => void): { nodes: number; relationships: number } {
    write(JSON.stringify({ t: "header", format: EXPORT_FORMAT, version: 1, schema: this.schemaVersion(), exported_at: this.now() }));
    let nodes = 0;
    for (let skip = 0; ; skip += EXPORT_PAGE) {
      const rows = this.run("MATCH (n) RETURN n ORDER BY id(n) SKIP $skip LIMIT $limit", { skip, limit: EXPORT_PAGE });
      for (const row of rows) {
        const n = row.n as NodeValue;
        // Embeddings are left out: they are derived from the text, and the store that imports them embeds again.
        // The model's Meta record goes with them, or the importing store would think its missing vectors current.
        if (n.labels.includes("Meta") && n.properties.key === "embedding_model") continue;
        const { embedding: _, ...props } = n.properties;
        write(JSON.stringify({ t: "node", id: n.elementId, labels: n.labels, props }));
        nodes++;
      }
      if (rows.length < EXPORT_PAGE) break;
    }
    let relationships = 0;
    for (let skip = 0; ; skip += EXPORT_PAGE) {
      const rows = this.run("MATCH ()-[r]->() RETURN r ORDER BY id(r) SKIP $skip LIMIT $limit", { skip, limit: EXPORT_PAGE });
      for (const row of rows) {
        const r = row.r as { type: string; startElementId: string; endElementId: string; properties: Record<string, unknown> };
        write(JSON.stringify({ t: "rel", type: r.type, from: r.startElementId, to: r.endElementId, props: r.properties }));
      }
      relationships += rows.length;
      if (rows.length < EXPORT_PAGE) break;
    }
    return { nodes, relationships };
  }

  importGraph(lines: Iterable<string>): { nodes: number; relationships: number } {
    const existing = this.stats();
    if (existing.memories > 0 || existing.sessions > 0 || existing.projects > 0) {
      throw new MemoryStoreError("invalid", "Import needs an empty store; this one already holds memories.");
    }
    const nodesByLabels = new Map<string, { id: string; props: Params }[]>();
    const relsByType = new Map<string, { from: string; to: string; props: Params }[]>();
    const meta: { key: string; value: ParamValue }[] = [];
    let sawHeader = false;
    for (const line of lines) {
      if (!line.trim()) continue;
      const record = JSON.parse(line) as Record<string, unknown>;
      if (record.t === "header") {
        if (record.format !== EXPORT_FORMAT) throw new MemoryStoreError("invalid", "This file is not a relate-coding-memory export.");
        if (Number(record.schema) > SCHEMA_VERSION) throw new MemoryStoreError("invalid", `The export uses schema ${String(record.schema)}, newer than this build supports (${SCHEMA_VERSION}).`);
        sawHeader = true;
      } else if (record.t === "node") {
        const labels = record.labels as string[];
        if (!Array.isArray(labels) || labels.length === 0 || !labels.every((l) => IDENTIFIER.test(l))) throw new MemoryStoreError("invalid", "The export contains a node with an invalid label.");
        const props = record.props as Params;
        if (labels.includes("Meta")) meta.push({ key: props.key as string, value: props.value });
        else {
          const key = [...labels].sort().join(":");
          if (!nodesByLabels.has(key)) nodesByLabels.set(key, []);
          (nodesByLabels.get(key) as { id: string; props: Params }[]).push({ id: record.id as string, props });
        }
      } else if (record.t === "rel") {
        const type = record.type as string;
        if (typeof type !== "string" || !IDENTIFIER.test(type)) throw new MemoryStoreError("invalid", "The export contains a relationship with an invalid type.");
        if (!relsByType.has(type)) relsByType.set(type, []);
        (relsByType.get(type) as { from: string; to: string; props: Params }[]).push({ from: record.from as string, to: record.to as string, props: (record.props ?? {}) as Params });
      }
    }
    if (!sawHeader) throw new MemoryStoreError("invalid", "This file is not a relate-coding-memory export (no header line).");

    const batches = <T>(items: T[]): T[][] => {
      const out: T[][] = [];
      for (let i = 0; i < items.length; i += EXPORT_PAGE) out.push(items.slice(i, i + EXPORT_PAGE));
      return out;
    };
    // Imported nodes carry their old id under a temporary label so relationships can find their ends through an index.
    this.conn.query("CREATE INDEX import_tmp_id IF NOT EXISTS FOR (n:ImportTmp) ON (n.import_id)");
    let nodes = 0;
    let relationships = 0;
    try {
      for (const [labels, rows] of nodesByLabels) {
        for (const batch of batches(rows)) {
          this.run(`UNWIND $rows AS row CREATE (n:${labels}:ImportTmp) SET n = row.props SET n.import_id = row.id`, { rows: batch });
          nodes += batch.length;
        }
      }
      for (const [type, rows] of relsByType) {
        for (const batch of batches(rows)) {
          const created = this.run(
            `UNWIND $rows AS row
             MATCH (a:ImportTmp {import_id: row.from}) MATCH (b:ImportTmp {import_id: row.to})
             CREATE (a)-[r:${type}]->(b) SET r = row.props RETURN count(r) AS n`,
            { rows: batch },
          );
          relationships += Number(created[0]?.n ?? 0);
        }
      }
      // Counters and schema version come last, so ids continue from where the exported store stopped.
      for (const entry of meta) this.run("MERGE (x:Meta {key: $key}) SET x.value = $value", entry);
    } finally {
      this.run("MATCH (n:ImportTmp) REMOVE n.import_id REMOVE n:ImportTmp");
      this.conn.query("DROP INDEX import_tmp_id IF EXISTS");
    }
    // An export of an older store arrives with that store's schema version, and its events.
    if (this.schemaVersion() < SCHEMA_VERSION) this.migrate();
    return { nodes: nodes + meta.length, relationships };
  }

  stats(): StoreStats {
    const count = (cypher: string) => Number(this.run(cypher)[0].n);
    return {
      projects: count("MATCH (n:Project) RETURN count(n) AS n"),
      sessions: count("MATCH (n:Session) RETURN count(n) AS n"),
      memories: count("MATCH (n:Memory) RETURN count(n) AS n"),
      activeKnowledge: count("MATCH (n:Knowledge) WHERE n.status = 'active' RETURN count(n) AS n"),
      supersededKnowledge: count("MATCH (n:Knowledge) WHERE n.status = 'superseded' RETURN count(n) AS n"),
      files: count("MATCH (n:File) RETURN count(n) AS n"),
      entities: count("MATCH (n:Entity) RETURN count(n) AS n"),
    };
  }

  schemaVersion(): number {
    return Number(this.run("MATCH (x:Meta {key: 'schema_version'}) RETURN x.value AS v")[0].v);
  }

  checkpoint(): void {
    this.db.checkpoint();
  }
}

/** The client takes only coordinates that are exact float32 values. */
function toVector(vector: Float32Array): InstanceType<typeof relate.CypherVector> {
  return new relate.CypherVector("FLOAT32", Array.from(vector, (x) => Math.fround(x)));
}

function promptKey(sessionId: string, number: number): string {
  return `${sessionId}#${number}`;
}

function validateNewMemory(input: NewMemory): void {
  const fail = (message: string): never => {
    throw new MemoryStoreError("invalid", message);
  };
  if (!input.project) fail("A memory needs a project.");
  if (!input.title.trim()) fail("A memory needs a title.");
  if ((input as { type?: unknown }).type !== "knowledge") fail("A memory must be knowledge.");
  if (!KNOWLEDGE_KINDS.includes(input.kind)) fail(`Unknown knowledge kind ${String(input.kind)}.`);
  if (!input.statement.trim()) fail("Knowledge needs a statement.");
  if (input.promptNumber !== undefined && input.sessionId === undefined) fail("A prompt number needs a session.");
}

/** One edge per file. If a file was both read and modified, "modified" wins. */
function dedupeTouches(files: FileTouch[]): FileTouch[] {
  const byPath = new Map<string, FileTouch>();
  for (const f of files) {
    const existing = byPath.get(f.path);
    if (!existing || f.mode === "modified") byPath.set(f.path, { path: f.path, mode: existing?.mode === "modified" ? "modified" : f.mode });
  }
  return [...byPath.values()];
}

function toEntity(node: NodeValue): Entity {
  const p = node.properties;
  return {
    key: p.key as string,
    project: p.project as string,
    kind: p.kind as Entity["kind"],
    name: p.name as string,
    ...(typeof p.defined_in === "string" ? { definedIn: p.defined_in } : {}),
  };
}

/** A memory's properties, read without its embedding: `RETURN m {.*, embedding: null} AS m` takes half the time of `RETURN m`. */
function toMemory(p: Row): KnowledgeMemory {
  return {
    type: "knowledge",
    id: Number(p.id),
    project: p.project as string,
    title: p.title as string,
    narrative: p.narrative as string,
    facts: (p.facts as string[] | undefined) ?? [],
    createdAt: Number(p.created_at),
    ...(p.session_id !== undefined && p.session_id !== null ? { sessionId: p.session_id as string } : {}),
    ...(p.prompt_number !== undefined && p.prompt_number !== null ? { promptNumber: Number(p.prompt_number) } : {}),
    ...(typeof p.anchors === "string" ? { anchors: parseAnchors(p.anchors) } : {}),
    kind: p.kind as KnowledgeMemory["kind"],
    statement: p.statement as string,
    ...(typeof p.rationale === "string" ? { rationale: p.rationale } : {}),
    status: p.status as KnowledgeMemory["status"],
    validFrom: Number(p.valid_from),
    ...(p.valid_to !== undefined && p.valid_to !== null ? { validTo: Number(p.valid_to) } : {}),
    seenCount: Number(p.seen_count),
    lastSeen: Number(p.last_seen),
    ...(p.last_run === "ok" || p.last_run === "failed"
      ? { lastRun: { ok: p.last_run === "ok", at: Number(p.last_run_at), ...(typeof p.last_run_error === "string" ? { error: p.last_run_error } : {}) } }
      : {}),
  };
}

function parseAnchors(raw: string): CodeAnchor[] {
  try {
    const value: unknown = JSON.parse(raw);
    if (!Array.isArray(value)) return [];
    return value.filter((a): a is CodeAnchor => a !== null && typeof a === "object" && typeof (a as CodeAnchor).path === "string" && Array.isArray((a as CodeAnchor).lines));
  } catch {
    return [];
  }
}
