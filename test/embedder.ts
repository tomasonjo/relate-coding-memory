// Embedders for tests: deterministic, instant, no model.
import type { Embedder } from "../src/core/search.ts";
import type { MemoryStore } from "../src/core/store.ts";
import { VectorIndex } from "../src/search/vectors.ts";

const STOP_WORDS = new Set(
  "a an and are as at be but by for from had has have if in into is it its not of on or so than that the their then there these they this to was were which will with".split(" "),
);

/** Folds common English endings so "retries", "retried" and "retry" meet. */
export function stem(word: string): string {
  if (word.length < 4 || /[\d_]/.test(word)) return word;
  let s = word;
  if (s.endsWith("ies") || s.endsWith("ied")) s = `${s.slice(0, -3)}y`;
  else if (s.endsWith("sses")) s = s.slice(0, -2);
  else if (s.endsWith("ing") && s.length >= 6) s = s.slice(0, -3);
  else if (s.endsWith("ed") && s.length >= 5) s = s.slice(0, -2);
  else if (s.endsWith("s") && !/(ss|us|is)$/.test(s)) s = s.slice(0, -1);
  if (s.length > 4 && s.endsWith("e")) s = s.slice(0, -1);
  return s;
}

/** Words of a text, lower-cased and stemmed. Identifiers are kept whole and also split into their parts. */
export function tokenize(text: string): string[] {
  const out: string[] = [];
  for (const raw of text.match(/[A-Za-z0-9_]+/g) ?? []) {
    const whole = raw.toLowerCase();
    if (whole.length < 2 || STOP_WORDS.has(whole)) continue;
    out.push(stem(whole));
    const parts = raw.split(/_|(?<=[a-z0-9])(?=[A-Z])/).map((p) => p.toLowerCase());
    if (parts.length > 1) for (const part of parts) if (part.length >= 2 && !STOP_WORDS.has(part)) out.push(stem(part));
  }
  return out;
}

function hash(word: string, buckets: number): number {
  let h = 2166136261;
  for (let i = 0; i < word.length; i++) h = Math.imul(h ^ word.charCodeAt(i), 16777619);
  return (h >>> 0) % buckets;
}

/**
 * Texts that share words come out similar: each word adds to one coordinate. Stands in for a
 * real model wherever a test only needs memories with the same words to find each other.
 */
export class WordEmbedder implements Embedder {
  readonly dimensions = 384;
  readonly model = "test-words";
  async embed(texts: string[]): Promise<Float32Array[]> {
    return texts.map((text) => {
      const v = new Float32Array(this.dimensions);
      for (const word of tokenize(text)) v[hash(word, this.dimensions)] += 1;
      const norm = Math.hypot(...v) || 1;
      return v.map((x) => x / norm);
    });
  }
}

export function wordIndex(store: MemoryStore): VectorIndex {
  return new VectorIndex(store, new WordEmbedder());
}
