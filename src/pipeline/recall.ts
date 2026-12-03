import { goneFiles } from "../core/anchors.ts";
import type { CodeProbe } from "../core/anchors.ts";
import type { SearchHit, SearchIndex } from "../core/search.ts";
import type { MemoryStore } from "../core/store.ts";
import { commandNames, squashError } from "../core/keys.ts";
import type { KnowledgeMemory, Memory, Scope, ScopedKnowledge } from "../core/types.ts";
import { formatCommandContext, formatFailureContext, formatFileContext, formatSessionContext } from "./format.ts";
import type { Gone, SearchResult } from "./format.ts";

export interface RecallOptions {
  /** Reads project files, to tell whether the edits a memory rests on are still in the code. Without it nothing is ever reported gone. */
  probe?: CodeProbe;
  log?: (message: string, detail?: unknown) => void;
}

export interface SearchOptions {
  limit?: number;
}

// Reciprocal rank fusion constant. 60 is the value from the original RRF paper and the common default.
const RRF_K = 60;
const SEED_DEPTH = 30;
// Cosine similarity below this is treated as unrelated: a flat scan always returns
// its top k, so without a floor every query would drag in noise.
const MIN_SIMILARITY = 0.25;
const EXPAND_SEEDS = 8;
// Knowledge reached through the graph ranks below the memory that led to it.
const GRAPH_HOP_WEIGHT = 0.5;
const SUPERSEDED_WEIGHT = 0.3;
const RETRACTED_WEIGHT = 0.2;
// Claude Code truncates hook context at 10,000 characters; stay well under it.
const SESSION_CONTEXT_BUDGET = 8_000;
// Session start shows this many knowledge items, the most recently confirmed first, with room kept for conventions
// and for what it takes to run things: both apply whatever the task is.
const SESSION_KNOWLEDGE = 30;
const SESSION_CONVENTIONS = 15;
const SESSION_SETUP = 10;
const SESSION_KNOWLEDGE_POOL = 300;
// A shell command can name many files; context is given for the first few that have any.
const COMMAND_CONTEXT_FILES = 3;
const FILE_CONTEXT_ITEMS = 8;
// What is known about a command is shown before it runs, and what is known about an error after a call fails with it.
const COMMAND_CONTEXT_ITEMS = 5;
const FAILURE_CONTEXT_ITEMS = 4;
// An error is recognised by a part of its message. Anything shorter than this would match by accident.
const MIN_ERROR_NAME_CHARS = 8;

/** Whether a scope names commands and their errors and nothing else: no file, no symbol. */
const onlyCommands = (scope: Scope | undefined): boolean =>
  scope !== undefined && scope.files.length === 0 && scope.entities.length > 0 && scope.entities.every((e) => e.kind === "command" || e.kind === "error");

interface Candidate {
  memory: Memory;
  score: number;
  why: string[];
}

/**
 * Puts memories back in front of the agent.
 *
 * Search seeds from the text and vector indexes, then uses the graph to
 * reach knowledge that governs the same code and to resolve superseded
 * items to their current version. Every result says why it is there.
 */
export class RecallService {
  private readonly store: MemoryStore;
  private readonly lexical: SearchIndex;
  private readonly vector: SearchIndex | undefined;
  private readonly log: (message: string, detail?: unknown) => void;
  private readonly probe: CodeProbe | undefined;
  /** Per session: ids of the knowledge already given as file context, so one item is not repeated for every file it applies to. */
  private readonly injected = new Map<string, Set<number>>();
  /** Per session: ids already given after a failure. Kept apart: an item shown earlier is worth saying again once the failure it warns of has happened. */
  private readonly injectedOnFailure = new Map<string, Set<number>>();
  private vectorWork: Promise<void> = Promise.resolve();

  constructor(store: MemoryStore, indexes: { lexical: SearchIndex; vector?: SearchIndex }, options: RecallOptions = {}) {
    this.store = store;
    this.lexical = indexes.lexical;
    this.vector = indexes.vector;
    this.probe = options.probe;
    this.log = options.log ?? (() => {});
  }

  /** Brings both indexes up to date with the store. Safe to call repeatedly. */
  async rebuild(): Promise<void> {
    let after = 0;
    let total = 0;
    for (;;) {
      const page = this.store.listMemories(after, 500);
      if (page.length === 0) break;
      for (const memory of page) this.index(memory);
      after = page[page.length - 1].id;
      total += page.length;
    }
    await this.vectorWork;
    this.log("indexes ready", { memories: total, lexical: this.lexical.size(), vector: this.vector?.size() ?? 0 });
  }

  /** Called for every stored memory. Text search is immediate; embedding follows in the background. */
  index(memory: Memory): void {
    void this.lexical.add(memory);
    const vector = this.vector;
    if (!vector || vector.has(memory.id)) return;
    this.vectorWork = this.vectorWork
      .then(() => vector.add(memory))
      .catch((err) => this.log("embedding failed", { id: memory.id, error: String(err) }));
  }

  /** Resolves when background embedding has caught up. */
  async idle(): Promise<void> {
    await this.vectorWork;
  }

  async search(project: string, query: string, options: SearchOptions = {}): Promise<SearchResult[]> {
    const limit = options.limit ?? 10;
    const filter = { project, limit: SEED_DEPTH };
    const lexicalHits = await this.lexical.search(query, filter);
    let vectorHits: SearchHit[] = [];
    if (this.vector) {
      try {
        vectorHits = (await this.vector.search(query, filter)).filter((hit) => hit.score >= MIN_SIMILARITY);
      } catch (err) {
        // Meaning search is an enhancement; text search alone still answers.
        this.log("vector search failed", { error: String(err) });
      }
    }

    // 1. Seed: fuse the two rankings.
    const fused = new Map<number, { score: number; why: string[] }>();
    const fuse = (hits: SearchHit[], reason: string) =>
      hits.forEach((hit, rank) => {
        const entry = fused.get(hit.id) ?? { score: 0, why: [] };
        entry.score += 1 / (RRF_K + rank + 1);
        entry.why.push(reason);
        fused.set(hit.id, entry);
      });
    fuse(lexicalHits, "matches the words");
    fuse(vectorHits, "similar in meaning");

    const candidates = new Map<number, Candidate>();
    const seedIds = [...fused].sort((a, b) => b[1].score - a[1].score).map(([id]) => id);
    for (const memory of this.store.getMemories(seedIds)) {
      const seed = fused.get(memory.id) as { score: number; why: string[] };
      candidates.set(memory.id, { memory, score: seed.score, why: [...seed.why] });
    }

    // 2. Expand: knowledge that governs the same files and entities as the best seeds.
    const top = seedIds.filter((id) => candidates.has(id)).slice(0, EXPAND_SEEDS);
    for (const related of this.store.relatedKnowledge(top, 60)) {
      const seed = candidates.get(related.seedId) as Candidate;
      const score = seed.score * GRAPH_HOP_WEIGHT;
      const reason = `applies to ${related.via}, which #${related.seedId} is about`;
      const existing = candidates.get(related.knowledge.id);
      if (existing) {
        if (!existing.why.some((w) => w.startsWith("applies to"))) existing.why.push(reason);
      } else {
        candidates.set(related.knowledge.id, { memory: related.knowledge, score, why: [reason] });
      }
    }

    // 3. Resolve stale knowledge to what replaced it. The old item stays, demoted and labelled.
    for (const candidate of [...candidates.values()]) {
      const memory = candidate.memory;
      if (memory.status === "active") continue;
      const original = candidate.score;
      if (memory.status === "retracted") {
        candidate.score = original * RETRACTED_WEIGHT;
        candidate.why.push("retracted: recorded as wrong");
        continue;
      }
      candidate.score = original * SUPERSEDED_WEIGHT;
      const current = this.store.currentVersion(memory.id);
      if (!current) {
        candidate.why.push("superseded, and its replacement was later retracted");
        continue;
      }
      candidate.why.push(`superseded by #${current.id}`);
      const existing = candidates.get(current.id);
      const reason = `current version of #${memory.id}`;
      if (existing) {
        existing.score = Math.max(existing.score, original);
        existing.why.push(reason);
      } else {
        candidates.set(current.id, { memory: current, score: original, why: [reason] });
      }
    }

    // 4. Rank: knowledge confirmed again and again gets a small lift.
    for (const candidate of candidates.values()) candidate.score *= 1 + 0.05 * Math.min(candidate.memory.seenCount - 1, 5);
    const results: SearchResult[] = [...candidates.values()].sort((a, b) => b.score - a.score || b.memory.id - a.memory.id).slice(0, limit);
    // Where each result lives: the files it governs, or failing that the ones it was learned from. Without them the
    // agent can say what is known and not where, and has to ask again with `get`.
    const ids = results.map((r) => r.memory.id);
    const scopes = this.store.scopes(ids);
    const touched = this.store.touchedFiles(ids.filter((id) => (scopes.get(id)?.files.length ?? 0) === 0));
    for (const result of results) {
      const governed = scopes.get(result.memory.id)?.files ?? [];
      const files = governed.length > 0 ? governed : (touched.get(result.memory.id) ?? []).map((f) => f.path);
      if (files.length > 0) result.files = files;
    }
    return results;
  }

  /** Memories among these whose lines (written or quoted, see CodeAnchor) are no longer in the code under `root`, with the files concerned. */
  gone(memories: readonly Memory[], root: string | undefined): Gone {
    const out = new Map<number, string[]>();
    const probe = this.probe;
    if (!probe || !root) return out;
    for (const memory of memories) {
      const files = goneFiles(memory.anchors, root, probe);
      if (files.length > 0) out.set(memory.id, files);
    }
    return out;
  }

  /**
   * What a new session should know before the first prompt. Null when the project has no memory yet.
   * `root` is the checkout the session works in: memories whose edits are not in it are listed apart.
   */
  sessionContext(project: string, where: { root?: string } = {}): string | null {
    // Conventions and how things are run apply to every task, so they are not allowed to scroll out behind newer facts.
    // The pool is read as id and kind only, and the items are read once chosen: reading 300 whole items cost more than the rest.
    const pool = this.store.activeKnowledgeHeads(project, SESSION_KNOWLEDGE_POOL);
    // A gotcha that governs only commands and their errors is a pitfall of running something. It is listed with how
    // things are run, whatever the model called it, so that it does not crowd out what holds about the code.
    const scopes = this.store.scopes(pool.filter((k) => k.kind === "gotcha").map((k) => k.id));
    const pitfalls = new Set(pool.filter((k) => k.kind === "gotcha" && onlyCommands(scopes.get(k.id))).map((k) => k.id));
    const isSetup = (k: { id: number; kind: string }) => k.kind === "environment" || k.kind === "procedure" || pitfalls.has(k.id);
    const conventions = pool.filter((k) => k.kind === "convention").slice(0, SESSION_CONVENTIONS);
    const setup = pool.filter(isSetup).slice(0, SESSION_SETUP);
    const others = pool.filter((k) => k.kind !== "convention" && !isSetup(k)).slice(0, Math.max(0, SESSION_KNOWLEDGE - conventions.length - setup.length));
    const knowledge = this.store.getMemories([...conventions, ...setup, ...others].map((k) => k.id)) as KnowledgeMemory[];
    const disputes = this.store.disputes(knowledge.map((k) => k.id));
    const gone = this.gone(knowledge, where.root);
    const text = formatSessionContext({ project, knowledge, pitfalls, disputes, gone, budget: SESSION_CONTEXT_BUDGET });
    if (gone.size > 0) this.log("session context: lines not in the code", { project, ids: [...gone.keys()] });
    return text;
  }

  /**
   * Active knowledge that applies to a file the agent is about to touch.
   * Each item is given to a session once: null when there is nothing for the file that the session has not been shown.
   */
  fileContext(sessionId: string, project: string, path: string, root?: string): string | null {
    const items = this.freshItems(sessionId, project, path);
    if (!items) return null;
    this.log("file context served", { session: sessionId, path, ids: items.map((i) => i.knowledge.id) });
    const knowledge = items.map((i) => i.knowledge);
    return formatFileContext(path, items, this.store.disputes(knowledge.map((k) => k.id)), this.gone(knowledge, root));
  }

  /**
   * What applies to a shell command that is about to run: what is known about the command itself
   * (a pitfall, the way it has to be run here), and the same as file context for the files it names,
   * since agents often read and edit through the shell rather than the file tools.
   */
  commandContext(sessionId: string, project: string, paths: string[], root?: string, command?: string): string | null {
    const blocks: string[] = [];
    if (command) {
      const shown = this.shownIn(this.injected, sessionId);
      const items = this.store
        .knowledgeForEntities(project, commandNames(command).map((name) => ({ kind: "command" as const, name })))
        .filter((item) => !shown.has(item.knowledge.id))
        .slice(0, COMMAND_CONTEXT_ITEMS);
      if (items.length > 0) {
        for (const item of items) shown.add(item.knowledge.id);
        this.log("command context served", { session: sessionId, commands: [...new Set(items.map((i) => i.via))], ids: items.map((i) => i.knowledge.id) });
        const knowledge = items.map((i) => i.knowledge);
        blocks.push(formatCommandContext(items, this.store.disputes(knowledge.map((k) => k.id)), this.gone(knowledge, root)));
      }
    }
    let files = 0;
    for (const path of paths) {
      const text = this.fileContext(sessionId, project, path, root);
      if (text) {
        blocks.push(text);
        files += 1;
      }
      if (files >= COMMAND_CONTEXT_FILES) break;
    }
    return blocks.length > 0 ? blocks.join("\n\n") : null;
  }

  /**
   * What is known about a failure that just happened: knowledge tied to an error whose recorded
   * message occurs in this one, then what is known about the command that failed. Each item is
   * given once per session in this way. Null when memory has nothing on it, which is the usual case.
   */
  failureContext(sessionId: string, project: string, failure: { error: string; command?: string }, root?: string): string | null {
    const message = squashError(failure.error);
    const errors = this.store
      .entitiesOfKind(project, "error")
      .filter((entity) => entity.name.trim().length >= MIN_ERROR_NAME_CHARS && message.includes(squashError(entity.name)));
    const byError = this.store.knowledgeForEntities(project, errors.map((entity) => ({ kind: "error" as const, name: entity.name })));
    const byCommand = failure.command ? this.store.knowledgeForEntities(project, commandNames(failure.command).map((name) => ({ kind: "command" as const, name }))) : [];
    const shown = this.shownIn(this.injectedOnFailure, sessionId);
    const seen = new Set<number>();
    const items: ScopedKnowledge[] = [];
    for (const item of [...byError, ...byCommand]) {
      if (shown.has(item.knowledge.id) || seen.has(item.knowledge.id)) continue;
      seen.add(item.knowledge.id);
      items.push(item);
      if (items.length >= FAILURE_CONTEXT_ITEMS) break;
    }
    if (items.length === 0) return null;
    for (const item of items) shown.add(item.knowledge.id);
    this.log("failure context served", { session: sessionId, ids: items.map((i) => i.knowledge.id), errors: errors.length });
    const knowledge = items.map((i) => i.knowledge);
    return formatFailureContext(items, this.store.disputes(knowledge.map((k) => k.id)), this.gone(knowledge, root));
  }

  private shownIn(sets: Map<string, Set<number>>, sessionId: string): Set<number> {
    let shown = sets.get(sessionId);
    if (!shown) sets.set(sessionId, (shown = new Set()));
    return shown;
  }

  /** Knowledge for a file that this session has not yet been shown through file context. */
  private freshItems(sessionId: string, project: string, path: string): ScopedKnowledge[] | null {
    let shown = this.injected.get(sessionId);
    if (!shown) this.injected.set(sessionId, (shown = new Set()));
    const items = this.store
      .knowledgeForFile(project, path)
      .filter((item) => !(shown as Set<number>).has(item.knowledge.id))
      .slice(0, FILE_CONTEXT_ITEMS);
    if (items.length === 0) return null;
    for (const item of items) shown.add(item.knowledge.id);
    return items;
  }

  forgetSession(sessionId: string): void {
    this.injected.delete(sessionId);
    this.injectedOnFailure.delete(sessionId);
  }
}
