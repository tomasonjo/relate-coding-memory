import type { Memory } from "./types.ts";

export interface SearchHit {
  id: number;
  /** Cosine similarity between the query and the memory, from -1 to 1. */
  score: number;
}

export interface SearchFilter {
  project: string;
  limit: number;
}

/**
 * Finds memory ids by meaning.
 *
 * What it searches is derived from the MemoryStore, so losing it costs time,
 * never memories.
 */
export interface SearchIndex {
  /** Makes these memories searchable. */
  add(memories: Memory[]): Promise<void>;
  /** Makes every stored memory searchable that is not yet. Returns how many that was. */
  catchUp(): Promise<number>;
  search(query: string, filter: SearchFilter): Promise<SearchHit[]>;
}

/** Turns text into unit-length vectors. */
export interface Embedder {
  readonly dimensions: number;
  readonly model: string;
  embed(texts: string[]): Promise<Float32Array[]>;
}

/** The text a memory is searched by. Title and statement come first: they carry the most meaning per word. */
export function searchableText(memory: Memory): { lead: string; body: string } {
  const lead = `${memory.title}. ${memory.statement}`;
  const body = [memory.narrative, ...memory.facts, memory.rationale ?? ""].filter(Boolean).join(" ");
  return { lead, body };
}
