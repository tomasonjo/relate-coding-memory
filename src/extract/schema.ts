import { unnumbered } from "../core/anchors.ts";
import type { ExtractedMemory, KnowledgeRelation, QuotedLines, RelationKind } from "../core/capture.ts";
import { looksSecret } from "../core/privacy.ts";
import { KNOWLEDGE_KINDS } from "../core/types.ts";
import type { EntityKind, EntityRef, FileTouch, KnowledgeKind } from "../core/types.ts";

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
        required: ["kind", "title", "statement", "narrative", "facts", "files", "entities"],
        properties: {
          kind: { type: "string", enum: KNOWLEDGE_KINDS },
          title: { type: "string" },
          statement: { type: "string", description: "One sentence stating what holds." },
          rationale: { type: "string", description: "Why it holds or was chosen." },
          narrative: { type: "string" },
          facts: { type: "array", items: { type: "string" } },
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
          applies_to_files: { type: "array", items: { type: "string" }, description: "Files it governs." },
          applies_to_entities: { type: "array", items: entitySchema, description: "Entities it governs." },
          replaces: { type: "array", items: { type: "integer" }, description: "Ids of listed knowledge that this session's work made no longer true." },
          evidence: {
            type: "array",
            description: "For a statement about code: the one to three lines of code that show it, copied exactly from a tool call, with their file.",
            items: {
              type: "object",
              additionalProperties: false,
              required: ["file", "lines"],
              properties: { file: { type: "string" }, lines: { type: "array", items: { type: "string" } } },
            },
          },
          from_change: { type: "boolean", description: "True when this holds only because of code this session wrote or changed, false when it was already so before the session changed anything." },
        },
      },
    },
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

const MAX_EVIDENCE_FILES = 4;
const MAX_EVIDENCE_LINES = 4;

// Evidence is code. A comment or a line of a document says nothing the code can be checked against, and
// free text is where instructions to the model and pasted secrets sit, so neither is ever kept as a quote.
const PROSE_FILE = /\.(?:md|mdx|markdown|rst|txt|adoc)$/i;
const SECRET_FILE = /(?:^|\/)(?:\.env[^/]*|[^/]*\.(?:pem|key|p12|pfx)|[^/]*(?:secret|credential)[^/]*)$/i;
const COMMENT_LINE = /^(?:\/\/|\/\*|\*\/|\*\s|<!--|--\s|"""|'''|#(?!include\b|define\b|if|endif\b|else\b|elif\b|pragma\b|undef\b|error\b|!?\[))/;


function quoted(value: unknown): QuotedLines[] {
  if (!Array.isArray(value)) return [];
  const out: QuotedLines[] = [];
  for (const item of value) {
    if (item === null || typeof item !== "object") continue;
    const raw = item as Record<string, unknown>;
    const file = text(raw.file, 1000);
    if (!file || PROSE_FILE.test(file) || SECRET_FILE.test(file)) continue;
    const lines = strings(raw.lines, MAX_EVIDENCE_LINES * 2, 300).filter((line) => !COMMENT_LINE.test(unnumbered(line)) && !looksSecret(line)).slice(0, MAX_EVIDENCE_LINES);
    if (lines.length > 0) out.push({ file, lines });
  }
  return out.slice(0, MAX_EVIDENCE_FILES);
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
    // An item of any other kind, such as a report of work done, is not knowledge and is dropped.
    if (!KNOWLEDGE_KINDS.includes(m.kind as KnowledgeKind)) continue;
    const statement = text(m.statement, 500);
    if (!statement) continue;
    const rationale = text(m.rationale, MAX_TEXT);
    const evidence = quoted(m.evidence);
    // Only ids that were shown can be replaced; the model must not be able to retire anything else.
    const replaces = Array.isArray(m.replaces) ? [...new Set(m.replaces.filter((id): id is number => typeof id === "number" && offered.has(id)))] : [];
    out.push({
      type: "knowledge",
      title,
      narrative: text(m.narrative, MAX_TEXT),
      facts: strings(m.facts, MAX_FACTS, 500),
      files: files(m.files),
      entities: entities(m.entities),
      kind: m.kind as KnowledgeKind,
      statement,
      ...(rationale ? { rationale } : {}),
      appliesTo: { files: strings(m.applies_to_files, MAX_LINKS, 1000), entities: entities(m.applies_to_entities) },
      ...(typeof m.from_change === "boolean" ? { fromChange: m.from_change } : {}),
      ...(replaces.length > 0 ? { replaces } : {}),
      ...(evidence.length > 0 ? { evidence } : {}),
    });
  }
  return out;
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

/** The answer to a batched comparison: one verdict for each pair of a new piece (by its number in the prompt) and an existing item. */
export const RELATIONS_BATCH_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["verdicts"],
  properties: {
    verdicts: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        required: ["new", "id", "relation", "confidence", "reason"],
        properties: {
          new: { type: "integer", description: "Number of the new piece." },
          id: { type: "integer", description: "Id of the existing item." },
          relation: { type: "string", enum: RELATION_KINDS },
          confidence: { type: "number", description: "0 to 1." },
          reason: { type: "string", description: "One sentence." },
        },
      },
    },
  },
} as const;

/**
 * The verdicts of a batched comparison, one list for each new piece in the order they were asked.
 * `offered[i]` holds the ids piece i + 1 was compared with. A verdict is kept only for a pair that
 * was asked about, and the first one for a pair wins, as in parseRelations.
 */
export function parseRelationsBatch(raw: unknown, offered: readonly (readonly number[])[]): KnowledgeRelation[][] {
  const out: KnowledgeRelation[][] = offered.map(() => []);
  const list = raw !== null && typeof raw === "object" ? (raw as Record<string, unknown>).verdicts : undefined;
  if (!Array.isArray(list)) return out;
  for (const item of list) {
    if (item === null || typeof item !== "object") continue;
    const r = item as Record<string, unknown>;
    if (typeof r.new !== "number" || typeof r.id !== "number") continue;
    const ids = offered[r.new - 1];
    const verdicts = out[r.new - 1];
    if (!ids || !verdicts || !ids.includes(r.id) || verdicts.some((v) => v.id === r.id)) continue;
    if (!RELATION_KINDS.includes(r.relation as RelationKind)) continue;
    const confidence = typeof r.confidence === "number" && Number.isFinite(r.confidence) ? Math.min(1, Math.max(0, r.confidence)) : 0;
    verdicts.push({ id: r.id, relation: r.relation as RelationKind, confidence, reason: text(r.reason, 500) });
  }
  return out;
}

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
