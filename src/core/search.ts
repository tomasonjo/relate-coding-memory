import type { Memory } from "./types.ts";

export interface SearchHit {
  id: number;
  /** Higher is better. Only comparable within one index and one query. */
  score: number;
}

export interface SearchFilter {
  project: string;
  limit: number;
}

/**
 * Finds memory ids by text or meaning.
 *
 * An index is derived data: everything in it can be rebuilt from the
 * MemoryStore, so losing it costs time, never memories.
 */
export interface SearchIndex {
  add(memory: Memory): void | Promise<void>;
  search(query: string, filter: SearchFilter): SearchHit[] | Promise<SearchHit[]>;
  has(id: number): boolean;
  size(): number;
}

/** Turns text into unit-length vectors. */
export interface Embedder {
  readonly dimensions: number;
  readonly model: string;
  embed(texts: string[]): Promise<Float32Array[]>;
}

/** The text a memory is searched by. Title and statement come first: they carry the most meaning per word. */
export function searchableText(memory: Memory): { lead: string; body: string } {
  const lead = memory.type === "knowledge" ? `${memory.title}. ${memory.statement}` : memory.title;
  const body = [memory.narrative, ...memory.facts, memory.type === "knowledge" ? (memory.rationale ?? "") : ""].filter(Boolean).join(" ");
  return { lead, body };
}
