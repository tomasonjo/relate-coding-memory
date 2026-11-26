import type { SearchHit, SearchIndex } from "../core/search.ts";
import type { MemoryStore } from "../core/store.ts";
import type { KnowledgeMemory, Memory } from "../core/types.ts";
import { formatFileContext, formatSessionContext } from "./format.ts";
import type { SearchResult } from "./format.ts";

export interface RecallOptions {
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
  /** Per session: file path -> signature of what was last injected for it. */
  private readonly injected = new Map<string, Map<string, string>>();
  private vectorWork: Promise<void> = Promise.resolve();

  constructor(store: MemoryStore, indexes: { lexical: SearchIndex; vector?: SearchIndex }, options: RecallOptions = {}) {
    this.store = store;
    this.lexical = indexes.lexical;
    this.vector = indexes.vector;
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

  /** What a new session should know before the first prompt. Null when the project has no memory yet. */
  sessionContext(project: string): string | null {
    const knowledge: KnowledgeMemory[] = this.store.activeKnowledge(project, 30);
    const summaries = this.store.latestSummaries(project, 3);
    const events = this.store.recentMemories(project, 30).filter((m) => m.type === "event").slice(0, 8);
    return formatSessionContext({ project, knowledge, summaries, events, budget: SESSION_CONTEXT_BUDGET });
  }

  /**
   * Active knowledge that applies to a file the agent is about to touch.
   * Returns null when there is none, or when this session was already shown the same set for this file.
   */
  fileContext(sessionId: string, project: string, path: string): string | null {
    const items = this.store.knowledgeForFile(project, path).slice(0, 8);
    if (items.length === 0) return null;
    const signature = items.map((i) => i.knowledge.id).join(",");
    let files = this.injected.get(sessionId);
    if (!files) this.injected.set(sessionId, (files = new Map()));
    if (files.get(path) === signature) return null;
    files.set(path, signature);
    return formatFileContext(path, items);
  }

  forgetSession(sessionId: string): void {
    this.injected.delete(sessionId);
  }
}
