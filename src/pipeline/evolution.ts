import type { Extractor, KnowledgeRelation, RelationKind } from "../core/capture.ts";
import { MemoryStoreError } from "../core/store.ts";
import type { MemoryStore } from "../core/store.ts";
import type { EntityRef, KnowledgeMemory, LinkMeta, Memory, NewKnowledge, NewMemory } from "../core/types.ts";
import type { SearchResult } from "./format.ts";

export interface EvolutionOptions {
  now?: () => number;
  log?: (message: string, detail?: unknown) => void;
}

/** Finds existing memories that resemble a statement. RecallService satisfies this. */
export interface CandidateSearch {
  search(project: string, query: string, options?: { limit?: number }): Promise<SearchResult[]>;
}

export interface Placement {
  /** The memory that now represents the input: newly stored, or the existing one it reinforced. */
  memory: Memory;
  /** False when the input was a repeat and only strengthened an existing memory. */
  stored: boolean;
  /** What was done, for logs and for telling the agent. */
  actions: string[];
}

// How sure the model must be before a verdict changes the graph. Dropping or
// replacing knowledge is harder to notice than an extra link, so those bars are higher.
// The supersedes bar comes from eval/llm/relations.ts: wrong "supersedes" verdicts
// scored 0.70 to 0.85 there, correct ones 0.93 and up.
const MIN_CONFIDENCE = { same: 0.8, supersedes: 0.9, refines: 0.6, contradicts: 0.6 } as const;

/**
 * What a verdict is allowed to do. A "supersedes" the model is not sure of is
 * still evidence of a conflict, so it is recorded as one instead of retiring anything.
 */
export function effectiveRelation(relation: RelationKind, confidence: number, sameSession = false): RelationKind {
  if (relation === "unrelated") return "unrelated";
  if (confidence >= MIN_CONFIDENCE[relation]) return relation;
  // Within one session the two items are a before and an after on one timeline, with nothing in
  // between that could make the earlier one right again, so the bar for a conflict is enough.
  if (relation === "supersedes" && sameSession && confidence >= MIN_CONFIDENCE.contradicts) return "supersedes";
  if (relation === "supersedes" && confidence >= MIN_CONFIDENCE.contradicts) return "contradicts";
  return "unrelated";
}
const MAX_CANDIDATES = 8;
const SEARCH_CANDIDATES = 5;
// Links inferred from co-occurrence alone are marked as weak.
const HEURISTIC_CONFIDENCE = 0.4;

/**
 * Decides where a new memory belongs among what is already known.
 *
 * A repeat strengthens the existing item instead of being stored twice; a
 * change of mind supersedes the old item; detail and conflict are linked.
 * Every inferred link carries its confidence and source, and nothing is
 * deleted, so each decision here can be audited and undone.
 */
export class EvolutionService {
  private readonly store: MemoryStore;
  private readonly extractor: Extractor;
  private readonly search: CandidateSearch | undefined;
  private readonly now: () => number;
  private readonly log: (message: string, detail?: unknown) => void;

  constructor(store: MemoryStore, extractor: Extractor, search?: CandidateSearch, options: EvolutionOptions = {}) {
    this.store = store;
    this.extractor = extractor;
    this.search = search;
    this.now = options.now ?? Date.now;
    this.log = options.log ?? (() => {});
  }

  /**
   * `replaces` names existing knowledge this one is known to take the place of: the user said so,
   * or the session that produced it changed the code. That is settled, so the model is not asked
   * about those items. `by` says who settled it; the default is the user.
   */
  async place(input: NewMemory, options: { replaces?: number[]; by?: LinkMeta } = {}): Promise<Placement> {
    const resolved = this.resolveEntities(input);
    if (resolved.type === "event") {
      const memory = this.store.addMemory(resolved);
      return { memory, stored: true, actions: this.linkImplements(memory) };
    }
    return this.placeKnowledge(resolved, options.replaces ?? [], options.by ?? { confidence: 1, source: "user", reason: "replaced explicitly" });
  }

  /** Retires each still-current item in `ids` in favour of `newerId`. An item already replaced or retracted is left as it is. */
  private replace(newerId: number, ids: number[], by: LinkMeta): string[] {
    const actions: string[] = [];
    for (const id of ids) {
      if (id === newerId) continue;
      try {
        this.store.supersede(newerId, id, by);
        actions.push(`superseded #${id}`);
      } catch (err) {
        if (!(err instanceof MemoryStoreError)) throw err;
        this.log("replacement skipped", { from: newerId, to: id, error: err.message });
      }
    }
    return actions;
  }

  private async placeKnowledge(input: NewKnowledge, replaces: number[], by: LinkMeta): Promise<Placement> {
    const candidates = (await this.candidates(input)).filter((k) => !replaces.includes(k.id));
    let relations: KnowledgeRelation[] = [];
    const request =
      candidates.length > 0 && input.sessionId !== undefined && input.promptNumber !== undefined
        ? this.store.sessionPrompts(input.sessionId).find((p) => p.number === input.promptNumber)?.text
        : undefined;
    // Items this same session recorded earlier: written before the work the new one reports.
    const sameSession = new Set(input.sessionId === undefined ? [] : candidates.filter((k) => k.sessionId === input.sessionId).map((k) => k.id));
    if (candidates.length > 0) {
      try {
        relations = await this.extractor.relateKnowledge({
          ...(sameSession.size > 0 ? { sameSession: [...sameSession] } : {}),
          incoming: {
            kind: input.kind,
            statement: input.statement,
            ...(input.rationale !== undefined ? { rationale: input.rationale } : {}),
            ...(input.narrative ? { narrative: input.narrative } : {}),
            ...(request ? { request } : {}),
            appliesTo: [...(input.appliesTo?.files ?? []), ...(input.appliesTo?.entities ?? []).map((e) => e.name)],
          },
          existing: candidates,
        });
      } catch (err) {
        // Without a verdict the safe move is to keep the new item as it is.
        this.log("relation check failed; stored without links", { error: String(err) });
      }
    }
    if (relations.length > 0) {
      // Every verdict is logged, including those too weak to act on: this is the audit trail for why an item was dropped, retired or kept.
      this.log("relation verdicts", { statement: input.statement.slice(0, 120), verdicts: relations.map((r) => ({ id: r.id, relation: r.relation, confidence: r.confidence })) });
    }
    const confident = relations.map((r) => ({ ...r, relation: effectiveRelation(r.relation, r.confidence, sameSession.has(r.id)) })).filter((r) => r.relation !== "unrelated");

    // A repeat: strengthen what exists, and keep any scope the repeat adds.
    const same = confident.filter((r) => r.relation === "same").sort((a, b) => b.confidence - a.confidence)[0];
    if (same) {
      const memory = this.store.reinforce(same.id, this.now());
      this.store.addScope(same.id, input.appliesTo ?? {});
      return { memory, stored: false, actions: [`reinforced #${same.id}`, ...this.replace(same.id, replaces, by)] };
    }

    const memory = this.store.addMemory(input);
    const actions: string[] = this.replace(memory.id, replaces, by);
    for (const relation of confident) {
      const meta = { confidence: relation.confidence, source: "llm" as const, reason: relation.reason };
      try {
        if (relation.relation === "supersedes") {
          this.store.supersede(memory.id, relation.id, meta);
          actions.push(`superseded #${relation.id}`);
        } else if (relation.relation === "refines") {
          this.store.linkEvidence(memory.id, "REFINES", relation.id, meta);
          actions.push(`refines #${relation.id}`);
        } else if (relation.relation === "contradicts") {
          this.store.linkEvidence(memory.id, "CONTRADICTS", relation.id, meta);
          actions.push(`contradicts #${relation.id}`);
        }
      } catch (err) {
        // For example the target was superseded by an earlier item in the same batch.
        if (!(err instanceof MemoryStoreError)) throw err;
        this.log("link skipped", { from: memory.id, to: relation.id, relation: relation.relation, error: err.message });
      }
    }
    actions.push(...this.linkSupport(memory as KnowledgeMemory));
    return { memory, stored: true, actions };
  }

  /** Existing active knowledge worth comparing: what shares the new item's scope, then what reads alike. */
  private async candidates(input: NewKnowledge): Promise<KnowledgeMemory[]> {
    const byId = new Map<number, KnowledgeMemory>();
    for (const k of this.store.knowledgeInScope(input.project, input.appliesTo ?? {})) byId.set(k.id, k);
    if (this.search) {
      try {
        const results = await this.search.search(input.project, input.statement, { limit: SEARCH_CANDIDATES * 2 });
        let taken = 0;
        for (const { memory } of results) {
          if (memory.type !== "knowledge" || memory.status !== "active" || byId.has(memory.id)) continue;
          byId.set(memory.id, memory);
          if (++taken >= SEARCH_CANDIDATES) break;
        }
      } catch (err) {
        this.log("candidate search failed", { error: String(err) });
      }
    }
    return [...byId.values()].slice(0, MAX_CANDIDATES);
  }

  /**
   * A symbol mentioned without its file is tied to the one known symbol of
   * that name, when there is exactly one. Anything ambiguous is left alone.
   */
  private resolveEntities<T extends NewMemory>(input: T): T {
    const resolve = (refs: EntityRef[] | undefined): EntityRef[] | undefined =>
      refs?.map((ref) => {
        if (ref.kind !== "symbol" || ref.definedIn) return ref;
        const known = this.store.findEntities(input.project, "symbol", ref.name.trim()).filter((e) => e.definedIn);
        return known.length === 1 ? { ...ref, definedIn: known[0].definedIn as string } : ref;
      });
    const entities = resolve(input.entities);
    const out = { ...input, ...(entities ? { entities } : {}) };
    if (out.type === "knowledge" && out.appliesTo?.entities) {
      out.appliesTo = { ...out.appliesTo, entities: resolve(out.appliesTo.entities) as EntityRef[] };
    }
    return out;
  }

  /** Files a memory is about: touched, plus its scope if it is knowledge. */
  private filesOf(id: number): Set<string> {
    const provenance = this.store.why(id);
    return new Set([...(provenance?.files.map((f) => f.path) ?? []), ...(provenance?.appliesTo ?? [])]);
  }

  /** A decision made after findings about the same files in the same session is taken to rest on them. */
  private linkSupport(memory: KnowledgeMemory): string[] {
    if (memory.kind !== "decision" || memory.sessionId === undefined) return [];
    const files = this.filesOf(memory.id);
    if (files.size === 0) return [];
    const actions: string[] = [];
    for (const earlier of this.store.sessionMemories(memory.sessionId)) {
      if (earlier.id >= memory.id || earlier.type !== "knowledge" || earlier.status !== "active") continue;
      if (earlier.kind !== "fact" && earlier.kind !== "gotcha") continue;
      if (![...this.filesOf(earlier.id)].some((f) => files.has(f))) continue;
      this.store.linkEvidence(memory.id, "SUPPORTED_BY", earlier.id, { confidence: HEURISTIC_CONFIDENCE, source: "heuristic", reason: "same session, same files" });
      actions.push(`supported by #${earlier.id}`);
    }
    return actions;
  }

  /** Work that modifies a file right after a decision about it, in the same session, is taken to carry that decision out. */
  private linkImplements(memory: Memory): string[] {
    if (memory.type !== "event" || memory.sessionId === undefined) return [];
    const modified = new Set((this.store.why(memory.id)?.files ?? []).filter((f) => f.mode === "modified").map((f) => f.path));
    if (modified.size === 0) return [];
    const actions: string[] = [];
    for (const earlier of this.store.sessionMemories(memory.sessionId)) {
      if (earlier.id >= memory.id || earlier.type !== "knowledge" || earlier.kind !== "decision" || earlier.status !== "active") continue;
      const scope = this.store.why(earlier.id)?.appliesTo ?? [];
      if (!scope.some((f) => modified.has(f))) continue;
      this.store.linkEvidence(memory.id, "IMPLEMENTS", earlier.id, { confidence: HEURISTIC_CONFIDENCE, source: "heuristic", reason: "same session, modified a file the decision applies to" });
      actions.push(`implements #${earlier.id}`);
    }
    return actions;
  }
}
