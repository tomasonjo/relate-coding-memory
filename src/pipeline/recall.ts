import { goneFiles } from "../core/anchors.ts";
import type { CodeProbe } from "../core/anchors.ts";
import type { SearchHit, SearchIndex } from "../core/search.ts";
import type { MemoryStore } from "../core/store.ts";
import type { KnowledgeMemory, Memory, ScopedKnowledge } from "../core/types.ts";
import { formatFileContext, formatSessionContext } from "./format.ts";
import type { Gone, SearchResult } from "./format.ts";

export interface RecallOptions {
  /** Reads project files, to tell whether the edits a memory rests on are still in the code. Without it nothing is ever reported gone. */
  probe?: CodeProbe;
  now?: () => number;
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
const DAY_MS = 86_400_000;
// Claude Code truncates hook context at 10,000 characters; stay well under it.
const SESSION_CONTEXT_BUDGET = 8_000;
// Session start shows this many knowledge items, the most recently confirmed first, with room kept for conventions.
const SESSION_KNOWLEDGE = 30;
const SESSION_CONVENTIONS = 15;
const SESSION_KNOWLEDGE_POOL = 300;
// A shell command can name many files; context is given for the first few that have any.
const COMMAND_CONTEXT_FILES = 3;
const FILE_CONTEXT_ITEMS = 8;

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
  private readonly now: () => number;
  private readonly log: (message: string, detail?: unknown) => void;
  private readonly probe: CodeProbe | undefined;
  /** Per session: ids of the knowledge already given as file context, so one item is not repeated for every file it applies to. */
  private readonly injected = new Map<string, Set<number>>();
  private vectorWork: Promise<void> = Promise.resolve();

  constructor(store: MemoryStore, indexes: { lexical: SearchIndex; vector?: SearchIndex }, options: RecallOptions = {}) {
    this.store = store;
    this.lexical = indexes.lexical;
    this.vector = indexes.vector;
    this.probe = options.probe;
    this.now = options.now ?? Date.now;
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
      if (memory.type !== "knowledge" || memory.status === "active") continue;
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

    // 4. Rank: recent events and repeatedly confirmed knowledge get a small lift.
    const now = this.now();
    for (const candidate of candidates.values()) candidate.score *= this.freshness(candidate.memory, now);
    return [...candidates.values()].sort((a, b) => b.score - a.score || b.memory.id - a.memory.id).slice(0, limit);
  }

  private freshness(memory: Memory, now: number): number {
    if (memory.type === "event") {
      const ageDays = Math.max(0, (now - memory.createdAt) / DAY_MS);
      return 0.7 + 0.3 * Math.exp(-ageDays / 90);
    }
    return 1 + 0.05 * Math.min(memory.seenCount - 1, 5);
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
    // Conventions apply to every task, so they are not allowed to scroll out behind newer facts.
    const active = this.store.activeKnowledge(project, SESSION_KNOWLEDGE_POOL);
    const conventions = active.filter((k) => k.kind === "convention").slice(0, SESSION_CONVENTIONS);
    const others = active.filter((k) => k.kind !== "convention").slice(0, SESSION_KNOWLEDGE - conventions.length);
    const knowledge: KnowledgeMemory[] = [...conventions, ...others];
    const summaries = this.store.latestSummaries(project, 3);
    const events = this.store.recentMemories(project, 30).filter((m) => m.type === "event").slice(0, 8);
    const disputes = this.store.disputes(knowledge.map((k) => k.id));
    const gone = this.gone([...knowledge, ...events], where.root);
    // A session whose every memory that rests on an edit is gone left nothing of its edits in this checkout.
    const goneSessions = new Set<string>();
    if (this.probe && where.root) {
      for (const summary of summaries) {
        const anchored = this.store.sessionMemories(summary.sessionId).filter((m) => m.anchors?.some((anchor) => !anchor.read));
        if (anchored.length > 0 && this.gone(anchored, where.root).size === anchored.length) goneSessions.add(summary.sessionId);
      }
    }
    const text = formatSessionContext({ project, knowledge, summaries, events, disputes, gone, goneSessions, budget: SESSION_CONTEXT_BUDGET });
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
   * The same, for the files a shell command names: agents often read and edit through
   * the shell rather than the file tools.
   */
  commandContext(sessionId: string, project: string, paths: string[], root?: string): string | null {
    const blocks: string[] = [];
    for (const path of paths) {
      const text = this.fileContext(sessionId, project, path, root);
      if (text) blocks.push(text);
      if (blocks.length >= COMMAND_CONTEXT_FILES) break;
    }
    return blocks.length > 0 ? blocks.join("\n\n") : null;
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
  }
}
