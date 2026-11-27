import type { ExtractedMemory, ExtractedSummary, KnowledgeRelation, RelationKind } from "../core/capture.ts";
import { EVENT_KINDS, KNOWLEDGE_KINDS, VERIFIED } from "../core/types.ts";
import type { EntityKind, EntityRef, EventKind, FileTouch, KnowledgeKind, Verified } from "../core/types.ts";

const ENTITY_KINDS: readonly EntityKind[] = ["symbol", "module", "dependency", "config", "command", "error"];

const entitySchema = {
  type: "object",
  additionalProperties: false,
  required: ["kind", "name"],
  properties: {
    kind: { type: "string", enum: ENTITY_KINDS },
    name: { type: "string" },
    defined_in: { type: "string", description: "For symbols: repo-relative path of the defining file, if known." },
  },
} as const;

/** JSON Schema the model's memory extraction must match. */
export const MEMORIES_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["memories"],
  properties: {
    memories: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        required: ["type", "kind", "title", "narrative", "facts", "files", "entities"],
        properties: {
          type: { type: "string", enum: ["event", "knowledge"] },
          kind: { type: "string", enum: [...EVENT_KINDS, ...KNOWLEDGE_KINDS] },
          title: { type: "string" },
          narrative: { type: "string" },
          facts: { type: "array", items: { type: "string" } },
          statement: { type: "string", description: "Knowledge only: one sentence stating what holds." },
          rationale: { type: "string", description: "Knowledge only: why it holds or was chosen." },
          files: {
            type: "array",
            items: {
              type: "object",
              additionalProperties: false,
              required: ["path", "mode"],
              properties: { path: { type: "string" }, mode: { type: "string", enum: ["read", "modified"] } },
            },
          },
          entities: { type: "array", items: entitySchema },
          applies_to_files: { type: "array", items: { type: "string" }, description: "Knowledge only: files it governs." },
          applies_to_entities: { type: "array", items: entitySchema, description: "Knowledge only: entities it governs." },
          replaces: { type: "array", items: { type: "integer" }, description: "Knowledge only: ids of listed knowledge that this session's work made no longer true." },
          from_change: { type: "boolean", description: "Knowledge only: true when this holds only because of code this session wrote or changed, false when it was already so before the session changed anything." },
          verified: { type: "string", enum: VERIFIED, description: "Events only: yes when a test or reproduction was run after the change and passed, failed when it was run and still fails, no when nothing was run after the change or it could not be run." },
        },
      },
    },
  },
} as const;

export const SUMMARY_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["skip", "request", "learned", "completed", "next_steps"],
  properties: {
    skip: { type: "boolean", description: "True when the session did nothing worth summarizing." },
    request: { type: "string" },
    learned: { type: "string" },
    completed: { type: "string" },
    next_steps: { type: "string" },
  },
} as const;

const MAX_TITLE = 200;
const MAX_TEXT = 4000;
const MAX_FACTS = 12;
const MAX_LINKS = 30;

function text(value: unknown, max: number): string {
  return typeof value === "string" ? value.trim().slice(0, max) : "";
}

function strings(value: unknown, maxItems: number, maxLength: number): string[] {
  if (!Array.isArray(value)) return [];
  return value.map((v) => text(v, maxLength)).filter((v) => v.length > 0).slice(0, maxItems);
}

function entities(value: unknown): EntityRef[] {
  if (!Array.isArray(value)) return [];
  const out: EntityRef[] = [];
  for (const item of value) {
    if (item === null || typeof item !== "object") continue;
    const raw = item as Record<string, unknown>;
    const name = text(raw.name, MAX_TITLE);
    if (!name || !ENTITY_KINDS.includes(raw.kind as EntityKind)) continue;
    const ref: EntityRef = { kind: raw.kind as EntityKind, name };
    const definedIn = text(raw.defined_in, 1000);
    if (definedIn) ref.definedIn = definedIn;
    out.push(ref);
  }
  return out.slice(0, MAX_LINKS);
}

function files(value: unknown): FileTouch[] {
  if (!Array.isArray(value)) return [];
  const out: FileTouch[] = [];
  for (const item of value) {
    if (item === null || typeof item !== "object") continue;
    const raw = item as Record<string, unknown>;
    const path = text(raw.path, 1000);
    if (!path) continue;
    out.push({ path, mode: raw.mode === "modified" ? "modified" : "read" });
  }
  return out.slice(0, MAX_LINKS);
}

/**
 * Validates model output into memories. The model's output is untrusted:
 * anything malformed is dropped item by item rather than failing the batch.
 * `offeredIds` are the ids of the knowledge the model was shown and may name as replaced.
 */
export function parseMemories(raw: unknown, offeredIds: readonly number[] = []): ExtractedMemory[] {
  const offered = new Set(offeredIds);
  const list = raw !== null && typeof raw === "object" ? (raw as Record<string, unknown>).memories : undefined;
  if (!Array.isArray(list)) return [];
  const out: ExtractedMemory[] = [];
  for (const item of list) {
    if (item === null || typeof item !== "object") continue;
    const m = item as Record<string, unknown>;
    const title = text(m.title, MAX_TITLE);
    if (!title) continue;
    const base = {
      title,
      narrative: text(m.narrative, MAX_TEXT),
      facts: strings(m.facts, MAX_FACTS, 500),
      files: files(m.files),
      entities: entities(m.entities),
    };
    if (m.type === "event" && EVENT_KINDS.includes(m.kind as EventKind)) {
      out.push({ ...base, type: "event", kind: m.kind as EventKind, ...(VERIFIED.includes(m.verified as Verified) ? { verified: m.verified as Verified } : {}) });
    } else if (m.type === "knowledge" && KNOWLEDGE_KINDS.includes(m.kind as KnowledgeKind)) {
      const statement = text(m.statement, 500);
      if (!statement) continue;
      const rationale = text(m.rationale, MAX_TEXT);
      // Only ids that were shown can be replaced; the model must not be able to retire anything else.
      const replaces = Array.isArray(m.replaces) ? [...new Set(m.replaces.filter((id): id is number => typeof id === "number" && offered.has(id)))] : [];
      out.push({
        ...base,
        type: "knowledge",
        kind: m.kind as KnowledgeKind,
        statement,
        ...(rationale ? { rationale } : {}),
        appliesTo: { files: strings(m.applies_to_files, MAX_LINKS, 1000), entities: entities(m.applies_to_entities) },
        ...(typeof m.from_change === "boolean" ? { fromChange: m.from_change } : {}),
        ...(replaces.length > 0 ? { replaces } : {}),
      });
    }
  }
  return out;
}

export function parseSummary(raw: unknown): ExtractedSummary | null {
  if (raw === null || typeof raw !== "object") return null;
  const s = raw as Record<string, unknown>;
  if (s.skip === true) return null;
  const summary = {
    request: text(s.request, MAX_TEXT),
    learned: text(s.learned, MAX_TEXT),
    completed: text(s.completed, MAX_TEXT),
    nextSteps: text(s.next_steps, MAX_TEXT),
  };
  return summary.request || summary.learned || summary.completed ? summary : null;
}

const RELATION_KINDS: readonly RelationKind[] = ["same", "supersedes", "refines", "contradicts", "unrelated"];

export const RELATIONS_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["relations"],
  properties: {
    relations: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        required: ["id", "relation", "confidence", "reason"],
        properties: {
          id: { type: "integer", description: "Id of the existing item." },
          relation: { type: "string", enum: RELATION_KINDS },
          confidence: { type: "number", description: "0 to 1." },
          reason: { type: "string", description: "One sentence." },
        },
      },
    },
  },
} as const;

/** Keeps only well-formed verdicts about ids that were actually offered; the model must not be able to touch other memories. */
export function parseRelations(raw: unknown, offeredIds: readonly number[]): KnowledgeRelation[] {
  const list = raw !== null && typeof raw === "object" ? (raw as Record<string, unknown>).relations : undefined;
  if (!Array.isArray(list)) return [];
  const offered = new Set(offeredIds);
  const seen = new Set<number>();
  const out: KnowledgeRelation[] = [];
  for (const item of list) {
    if (item === null || typeof item !== "object") continue;
    const r = item as Record<string, unknown>;
    if (typeof r.id !== "number" || !offered.has(r.id) || seen.has(r.id)) continue;
    if (!RELATION_KINDS.includes(r.relation as RelationKind)) continue;
    const confidence = typeof r.confidence === "number" && Number.isFinite(r.confidence) ? Math.min(1, Math.max(0, r.confidence)) : 0;
    seen.add(r.id);
    out.push({ id: r.id, relation: r.relation as RelationKind, confidence, reason: text(r.reason, 500) });
  }
  return out;
}
