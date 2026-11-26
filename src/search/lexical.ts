import { searchableText } from "../core/search.ts";
import type { SearchFilter, SearchHit, SearchIndex } from "../core/search.ts";
import type { Memory } from "../core/types.ts";

const K1 = 1.2;
const B = 0.75;
// Words from the title and statement count this many times.
const LEAD_WEIGHT = 3;

const STOP_WORDS = new Set(
  "a an and are as at be but by for from had has have if in into is it its not of on or so than that the their then there these they this to was were which will with".split(" "),
);

/**
 * Folds common English endings so "retries", "retried" and "retry" meet, as do
 * "cache", "cached" and "caching". Deliberately crude: it only has to be
 * applied the same way to stored text and to queries.
 */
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

/**
 * Splits text into search terms. Code identifiers are kept whole and also
 * broken into their parts, so "cartTotal" is found by "cartTotal", "cart" or "total".
 */
export function tokenize(text: string): string[] {
  const out: string[] = [];
  for (const raw of text.match(/[A-Za-z0-9_]+/g) ?? []) {
    const whole = raw.toLowerCase();
    if (whole.length < 2 || STOP_WORDS.has(whole)) continue;
    out.push(stem(whole));
    const parts = raw
      .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
      .replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2")
      .split(/[\s_]+/)
      .map((p) => p.toLowerCase())
      .filter((p) => p.length >= 2 && !STOP_WORDS.has(p));
    if (parts.length > 1) out.push(...parts.map(stem));
  }
  return out;
}

interface Doc {
  project: string;
  length: number;
}

/** In-memory BM25 index over memory text, rebuilt from the store when the worker starts. */
export class LexicalIndex implements SearchIndex {
  private readonly docs = new Map<number, Doc>();
  private readonly postings = new Map<string, Map<number, number>>();
  private totalLength = 0;

  add(memory: Memory): void {
    if (this.docs.has(memory.id)) return;
    const { lead, body } = searchableText(memory);
    const counts = new Map<string, number>();
    for (const term of tokenize(lead)) counts.set(term, (counts.get(term) ?? 0) + LEAD_WEIGHT);
    for (const term of tokenize(body)) counts.set(term, (counts.get(term) ?? 0) + 1);
    let length = 0;
    for (const [term, count] of counts) {
      length += count;
      let posting = this.postings.get(term);
      if (!posting) this.postings.set(term, (posting = new Map()));
      posting.set(memory.id, count);
    }
    this.docs.set(memory.id, { project: memory.project, length });
    this.totalLength += length;
  }

  search(query: string, filter: SearchFilter): SearchHit[] {
    const terms = [...new Set(tokenize(query))];
    if (terms.length === 0 || this.docs.size === 0) return [];
    const averageLength = this.totalLength / this.docs.size;
    const scores = new Map<number, number>();
    for (const term of terms) {
      const posting = this.postings.get(term);
      if (!posting) continue;
      const idf = Math.log(1 + (this.docs.size - posting.size + 0.5) / (posting.size + 0.5));
      for (const [id, tf] of posting) {
        const doc = this.docs.get(id) as Doc;
        if (doc.project !== filter.project) continue;
        const norm = tf + K1 * (1 - B + (B * doc.length) / averageLength);
        scores.set(id, (scores.get(id) ?? 0) + (idf * tf * (K1 + 1)) / norm);
      }
    }
    return [...scores].map(([id, score]) => ({ id, score })).sort((a, b) => b.score - a.score || b.id - a.id).slice(0, filter.limit);
  }

  has(id: number): boolean {
    return this.docs.has(id);
  }

  size(): number {
    return this.docs.size;
  }
}
