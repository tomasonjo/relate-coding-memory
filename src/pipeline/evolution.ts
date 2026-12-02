import type { Extractor, KnowledgeRelation, RelationInput, RelationKind } from "../core/capture.ts";
import { entityKey } from "../core/keys.ts";
import { MemoryStoreError } from "../core/store.ts";
import type { MemoryStore } from "../core/store.ts";
import type { EntityRef, KnowledgeMemory, LinkMeta, Memory, NewKnowledge, NewMemory } from "../core/types.ts";
import type { SearchResult } from "./format.ts";

export interface EvolutionOptions {
  now?: () => number;
  log?: (message: string, detail?: unknown) => void;
  /** Told about every comparison of new knowledge with what exists, including those with nothing to compare against. */
  onComparison?: (comparison: Comparison) => void;
}

/** One new knowledge item, the existing items it was compared with, and what the judge said. For measuring judges on real pairs. */
export interface Comparison {
  at: number;
  project: string;
  sessionId?: string;
  incoming: { kind: string; statement: string; rationale?: string; narrative?: string; request?: string; appliesTo: string[] };
  candidates: {
    id: number;
    kind: string;
    statement: string;
    rationale?: string;
    createdAt: number;
    sameSession: boolean;
    /** Found through a shared file or entity, or only because it reads alike. */
    via: "scope" | "search";
  }[];
  verdicts: { id: number; relation: RelationKind; confidence: number }[];
  /** The judge gave no answer, so the item was stored without links. */
  judgeFailed: boolean;
  /** How many new items the judge was asked about in the same call. Absent when it was asked about this one alone. */
  judgedWith?: number;
}

/** Finds existing memories that resemble a statement. RecallService satisfies this. */
export interface CandidateSearch {
  search(project: string, query: string, options?: { limit?: number }): Promise<SearchResult[]>;
}

/** One memory of an extraction batch, with what extraction said it replaces. */
export interface BatchItem {
  memory: NewMemory;
  replaces?: number[];
  by?: LinkMeta;
}

/** What became of one item of a batch: placed, or refused by the store. */
export type BatchPlacement = { placement: Placement } | { error: unknown };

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
// The supersedes bar comes from eval/judge-bench/tune.ts: with the bar at 0.9, set on 13 hand-written
// replacements, a quarter of the replacements in the balanced set were only shown as disputed. At 0.8,
// set on one half of that set and checked on the other, nothing that still holds was retired there or
// on the 2,447 pairs from replayed sessions.
export const MIN_CONFIDENCE: ConfidenceBars = { same: 0.8, supersedes: 0.8, refines: 0.6, contradicts: 0.6 };
export interface ConfidenceBars { same: number; supersedes: number; refines: number; contradicts: number }
// The bars when the judge is asked about a whole batch in one call. Asked that way Haiku names
// replacements and conflicts as well as before but is less sure of them: of 69 real replacements it
// named, 15 came with a confidence under 0.8, against 5 of 67 with a call an item. Acting on those two
// verdicts whatever the confidence retired nothing that still holds on the 2,447 pairs from replayed
// sessions, at three more false warnings. The bar for a repeat stays: without it 21 new items were
// thrown away as repeats where it lets 8 through (eval/RESULTS.md, "Fewer judge calls").
export const BATCH_MIN_CONFIDENCE: ConfidenceBars = { same: 0.8, supersedes: 0, refines: 0.6, contradicts: 0 };

/**
 * What a verdict is allowed to do. A "supersedes" the model is not sure of is
 * still evidence of a conflict, so it is recorded as one instead of retiring anything.
 */
export function effectiveRelation(relation: RelationKind, confidence: number, sameSession = false, bars: ConfidenceBars = MIN_CONFIDENCE): RelationKind {
  if (relation === "unrelated") return "unrelated";
  if (confidence >= bars[relation]) return relation;
  // Within one session the two items are a before and an after on one timeline, with nothing in
  // between that could make the earlier one right again, so the bar for a conflict is enough.
  if (relation === "supersedes" && sameSession && confidence >= bars.contradicts) return "supersedes";
  if (relation === "supersedes" && confidence >= bars.contradicts) return "contradicts";
  return "unrelated";
}

/** A new knowledge item and what it is to be compared with, gathered before the judge is asked. */
interface Prepared {
  input: NewKnowledge;
  replaces: number[];
  by: LinkMeta;
  candidates: KnowledgeMemory[];
  /** Candidates found through a shared file or entity; the rest only read alike. */
  scoped: Set<number>;
  /** Candidates this same session recorded earlier: written before the work the new one reports. */
  sameSession: Set<number>;
  request: string | undefined;
}

const BY_USER: LinkMeta = { confidence: 1, source: "user", reason: "replaced explicitly" };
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
  private readonly onComparison: ((comparison: Comparison) => void) | undefined;

  constructor(store: MemoryStore, extractor: Extractor, search?: CandidateSearch, options: EvolutionOptions = {}) {
    this.store = store;
    this.extractor = extractor;
    this.search = search;
    this.now = options.now ?? Date.now;
    this.log = options.log ?? (() => {});
    this.onComparison = options.onComparison;
  }

  /**
   * `replaces` names existing knowledge this one is known to take the place of: the user said so,
   * or the session that produced it changed the code. That is settled, so the model is not asked
   * about those items. `by` says who settled it; the default is the user.
   */
  async place(input: NewMemory, options: { replaces?: number[]; by?: LinkMeta } = {}): Promise<Placement> {
    const resolved = this.resolveEntities(input);
    if (resolved.type === "event") return this.placeEvent(resolved);
    return this.placeKnowledge(resolved, options.replaces ?? [], options.by ?? BY_USER);
  }

  private placeEvent(input: NewMemory): Placement {
    const memory = this.store.addMemory(input);
    return { memory, stored: true, actions: this.linkImplements(memory) };
  }

  /**
   * Places the memories of one extraction batch, in order, with one judge call for all the knowledge
   * in it. Entry i of the answer is for item i.
   *
   * Everything new is compared with what existed before the batch, and with the earlier items of
   * the batch that share a file or an entity with it. Those are not stored yet, so they are shown
   * to the judge under ids that stand in for them until they are.
   *
   * With an extractor that cannot judge a batch, each item is placed by itself.
   */
  async placeBatch(items: BatchItem[]): Promise<BatchPlacement[]> {
    if (!this.extractor.relateKnowledgeBatch) {
      const out: BatchPlacement[] = [];
      for (const item of items) {
        try {
          out.push({ placement: await this.place(item.memory, { ...(item.replaces ? { replaces: item.replaces } : {}), ...(item.by ? { by: item.by } : {}) }) });
        } catch (error) {
          out.push({ error });
        }
      }
      return out;
    }

    // What each knowledge item finds in the store, before anything of the batch is written.
    const failed = new Map<number, unknown>();
    const found = new Map<number, { input: NewKnowledge; scoped: KnowledgeMemory[]; alike: KnowledgeMemory[] }>();
    for (const [index, item] of items.entries()) {
      try {
        const input = this.resolveEntities(item.memory);
        if (input.type === "knowledge") found.set(index, { input, ...(await this.candidates(input)) });
      } catch (error) {
        failed.set(index, error);
      }
    }
    // An earlier item of the batch stands in under an id above every id in the call, as it will have once stored.
    const highest = Math.max(0, ...[...found.values()].flatMap((f) => [...f.scoped, ...f.alike].map((k) => k.id)));
    const standIn = new Map<number, KnowledgeMemory>();
    const prepared = new Map<number, Prepared>();
    // What earlier items of the batch are known to replace is settled, and will be retired before a later item is written.
    const replaced = new Set<number>();
    for (const [index, { input, scoped, alike }] of found) {
      const earlier = [...standIn].filter(([other]) => sharesScope(input, (found.get(other) as { input: NewKnowledge }).input)).map(([, memory]) => memory);
      const item = items[index] as BatchItem;
      prepared.set(index, this.prepare(input, item.replaces ?? [], item.by ?? BY_USER, [...scoped, ...earlier], alike, replaced));
      for (const id of item.replaces ?? []) replaced.add(id);
      standIn.set(index, asExisting(input, highest + 1 + standIn.size, this.now()));
    }

    const asked = [...prepared].filter(([, p]) => p.candidates.length > 0);
    const verdicts = new Map<number, KnowledgeRelation[]>();
    let judgeFailed = false;
    if (asked.length > 0) {
      try {
        const answer = await this.extractor.relateKnowledgeBatch(asked.map(([, p]) => relationInput(p)));
        asked.forEach(([index], n) => verdicts.set(index, answer[n] ?? []));
        this.log("batch judged", { items: asked.length, pairs: asked.reduce((sum, [, p]) => sum + p.candidates.length, 0) });
      } catch (err) {
        // Without a verdict the safe move is to keep every new item as it is.
        this.log("relation check failed; stored without links", { items: asked.length, error: String(err) });
        judgeFailed = true;
      }
    }

    const out: BatchPlacement[] = [];
    // What each stand-in turned out to be: the stored memory, or nothing when the item was a repeat or was refused.
    const stored = new Map<number, KnowledgeMemory>();
    for (const [index, item] of items.entries()) {
      try {
        if (failed.has(index)) throw failed.get(index);
        const before = prepared.get(index);
        if (!before) {
          out.push({ placement: this.placeEvent(this.resolveEntities(item.memory)) });
          continue;
        }
        const { prepared: now, relations } = settleStandIns(before, verdicts.get(index) ?? [], new Set([...standIn.values()].map((m) => m.id)), stored);
        this.report(now, relations, judgeFailed && now.candidates.length > 0, asked.length);
        // An existing item an earlier piece of this batch retired is no longer there to repeat, refine or dispute.
        const active = new Set(this.store.getMemories(relations.map((r) => r.id)).filter((m) => m.type === "knowledge" && m.status === "active").map((m) => m.id));
        // A symbol an earlier item of the batch defined can be resolved now that it is stored.
        const placement = this.settle({ ...now, input: this.resolveEntities(now.input) }, relations.filter((r) => active.has(r.id)), BATCH_MIN_CONFIDENCE);
        if (placement.stored && placement.memory.type === "knowledge") stored.set((standIn.get(index) as KnowledgeMemory).id, placement.memory);
        out.push({ placement });
      } catch (error) {
        out.push({ error });
      }
    }
    return out;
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
    const { scoped, alike } = await this.candidates(input);
    const prepared = this.prepare(input, replaces, by, scoped, alike);
    let relations: KnowledgeRelation[] = [];
    let judgeFailed = false;
    if (prepared.candidates.length > 0) {
      try {
        relations = await this.extractor.relateKnowledge(relationInput(prepared));
      } catch (err) {
        // Without a verdict the safe move is to keep the new item as it is.
        this.log("relation check failed; stored without links", { error: String(err) });
        judgeFailed = true;
      }
    }
    this.report(prepared, relations, judgeFailed);
    return this.settle(prepared, relations, MIN_CONFIDENCE);
  }

  /** What a new item is compared with: what shares its scope first, then what only reads alike, without what it is already known to replace. */
  private prepare(input: NewKnowledge, replaces: number[], by: LinkMeta, scoped: KnowledgeMemory[], alike: KnowledgeMemory[], gone: ReadonlySet<number> = new Set()): Prepared {
    const candidates = [...scoped, ...alike].filter((k) => !replaces.includes(k.id) && !gone.has(k.id)).slice(0, MAX_CANDIDATES);
    const request =
      candidates.length > 0 && input.sessionId !== undefined && input.promptNumber !== undefined
        ? this.store.sessionPrompts(input.sessionId).find((p) => p.number === input.promptNumber)?.text
        : undefined;
    return {
      input,
      replaces,
      by,
      candidates,
      scoped: new Set(scoped.map((k) => k.id)),
      sameSession: new Set(input.sessionId === undefined ? [] : candidates.filter((k) => k.sessionId === input.sessionId).map((k) => k.id)),
      request,
    };
  }

  /** Tells the comparison log and the worker log what was compared and what the judge said. */
  private report(prepared: Prepared, relations: KnowledgeRelation[], judgeFailed: boolean, judgedWith?: number): void {
    const { input, candidates } = prepared;
    if (this.onComparison) {
      try {
        this.onComparison({
          at: this.now(),
          project: input.project,
          ...(input.sessionId !== undefined ? { sessionId: input.sessionId } : {}),
          incoming: relationInput(prepared).incoming,
          candidates: candidates.map((k) => ({
            id: k.id,
            kind: k.kind,
            statement: k.statement,
            ...(k.rationale !== undefined ? { rationale: k.rationale } : {}),
            createdAt: k.createdAt,
            sameSession: prepared.sameSession.has(k.id),
            via: prepared.scoped.has(k.id) ? ("scope" as const) : ("search" as const),
          })),
          verdicts: relations.map((r) => ({ id: r.id, relation: r.relation, confidence: r.confidence })),
          judgeFailed,
          ...(judgedWith !== undefined && candidates.length > 0 ? { judgedWith } : {}),
        });
      } catch (err) {
        this.log("comparison log failed", { error: String(err) });
      }
    }
    if (relations.length > 0) {
      // Every verdict is logged, including those too weak to act on: this is the audit trail for why an item was dropped, retired or kept.
      this.log("relation verdicts", { statement: input.statement.slice(0, 120), verdicts: relations.map((r) => ({ id: r.id, relation: r.relation, confidence: r.confidence })) });
    }
  }

  /** Writes the item and what the verdicts that clear `bars` say about it. */
  private settle(prepared: Prepared, relations: KnowledgeRelation[], bars: ConfidenceBars): Placement {
    const { input, replaces, by } = prepared;
    const confident = relations.map((r) => ({ ...r, relation: effectiveRelation(r.relation, r.confidence, prepared.sameSession.has(r.id), bars) })).filter((r) => r.relation !== "unrelated");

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

  /** Existing active knowledge worth comparing: what shares the new item's scope, and what reads alike. */
  private async candidates(input: NewKnowledge): Promise<{ scoped: KnowledgeMemory[]; alike: KnowledgeMemory[] }> {
    const scoped = this.store.knowledgeInScope(input.project, input.appliesTo ?? {});
    const seen = new Set(scoped.map((k) => k.id));
    const alike: KnowledgeMemory[] = [];
    if (this.search) {
      try {
        const results = await this.search.search(input.project, input.statement, { limit: SEARCH_CANDIDATES * 2 });
        for (const { memory } of results) {
          if (memory.type !== "knowledge" || memory.status !== "active" || seen.has(memory.id)) continue;
          seen.add(memory.id);
          alike.push(memory);
          if (alike.length >= SEARCH_CANDIDATES) break;
        }
      } catch (err) {
        this.log("candidate search failed", { error: String(err) });
      }
    }
    return { scoped, alike };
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

/** What the judge is shown for one comparison. */
function relationInput(prepared: Prepared): RelationInput {
  const { input, request, sameSession } = prepared;
  return {
    ...(sameSession.size > 0 ? { sameSession: [...sameSession] } : {}),
    incoming: {
      kind: input.kind,
      statement: input.statement,
      ...(input.rationale !== undefined ? { rationale: input.rationale } : {}),
      ...(input.narrative ? { narrative: input.narrative } : {}),
      ...(request ? { request } : {}),
      appliesTo: [...(input.appliesTo?.files ?? []), ...(input.appliesTo?.entities ?? []).map((e) => e.name)],
    },
    existing: prepared.candidates,
  };
}

/** Whether two new items name a file or an entity in common, which is how items already stored become candidates through scope. */
function sharesScope(a: NewKnowledge, b: NewKnowledge): boolean {
  const files = new Set(a.appliesTo?.files ?? []);
  if ((b.appliesTo?.files ?? []).some((f) => files.has(f))) return true;
  const entities = new Set((a.appliesTo?.entities ?? []).map((e) => entityKey(a.project, e)));
  return (b.appliesTo?.entities ?? []).some((e) => entities.has(entityKey(b.project, e)));
}

/** A new item of a batch as the judge sees it among the existing ones, before it has an id of its own. */
function asExisting(input: NewKnowledge, id: number, at: number): KnowledgeMemory {
  return {
    id,
    type: "knowledge",
    kind: input.kind,
    project: input.project,
    title: input.title,
    narrative: input.narrative,
    facts: input.facts ?? [],
    createdAt: input.createdAt ?? at,
    ...(input.sessionId !== undefined ? { sessionId: input.sessionId } : {}),
    statement: input.statement,
    ...(input.rationale !== undefined ? { rationale: input.rationale } : {}),
    status: "active",
    validFrom: at,
    seenCount: 1,
    lastSeen: at,
  };
}

/**
 * Swaps the stand-ins among an item's candidates for the memories they were stored as. A stand-in
 * that was never stored, because that item was a repeat or was refused, is dropped with its verdict.
 */
function settleStandIns(prepared: Prepared, relations: KnowledgeRelation[], standIns: ReadonlySet<number>, stored: ReadonlyMap<number, KnowledgeMemory>): { prepared: Prepared; relations: KnowledgeRelation[] } {
  if (!prepared.candidates.some((k) => standIns.has(k.id))) return { prepared, relations };
  const real = (id: number): number | undefined => (standIns.has(id) ? stored.get(id)?.id : id);
  const ids = (set: Set<number>) => new Set([...set].map(real).filter((id): id is number => id !== undefined));
  return {
    prepared: {
      ...prepared,
      candidates: prepared.candidates.flatMap((k) => (standIns.has(k.id) ? (stored.has(k.id) ? [stored.get(k.id) as KnowledgeMemory] : []) : [k])),
      scoped: ids(prepared.scoped),
      sameSession: ids(prepared.sameSession),
    },
    relations: relations.flatMap((r) => {
      const id = real(r.id);
      return id === undefined ? [] : [{ ...r, id }];
    }),
  };
}
