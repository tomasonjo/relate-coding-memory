import fs from "node:fs";
import { searchableText } from "../core/search.ts";
import type { Embedder, SearchFilter, SearchHit, SearchIndex } from "../core/search.ts";
import type { MemoryStore } from "../core/store.ts";
import type { Memory } from "../core/types.ts";

// The embedding model reads roughly the first 256 tokens; sending more only costs time.
const MAX_EMBED_CHARS = 1_500;
const CATCH_UP_PAGE = 64;

/**
 * Search by meaning, inside RelateDB.
 *
 * Each memory's embedding is a property of its node, and the store's vector
 * index answers the query, filtered to the project. This class only turns text
 * into vectors: the embedding model runs on this machine.
 */
export class VectorIndex implements SearchIndex {
  private readonly store: MemoryStore;
  private readonly embedder: Embedder;

  constructor(store: MemoryStore, embedder: Embedder) {
    this.store = store;
    this.embedder = embedder;
    // A store embedded by another model has its embeddings dropped here, and catchUp writes them again.
    store.useEmbeddings(embedder.model, embedder.dimensions);
  }

  async add(memories: Memory[]): Promise<void> {
    if (memories.length === 0) return;
    const vectors = await this.embedder.embed(memories.map(embedText));
    this.store.setEmbeddings(memories.map((memory, i) => ({ id: memory.id, vector: vectors[i] })));
  }

  async catchUp(): Promise<number> {
    let added = 0;
    for (let after = 0; ; ) {
      const page = this.store.unembedded(after, CATCH_UP_PAGE);
      if (page.length === 0) return added;
      await this.add(page);
      added += page.length;
      after = page[page.length - 1].id;
    }
  }

  async search(query: string, filter: SearchFilter): Promise<SearchHit[]> {
    if (!query.trim()) return [];
    const [q] = await this.embedder.embed([query.slice(0, MAX_EMBED_CHARS)]);
    return this.store.nearest(filter.project, q, filter.limit);
  }
}

const LEGACY_MAGIC = 0x524d5631; // "RMV1"
const LEGACY_HEADER_BYTES = 8;

/**
 * Moves the embeddings an earlier build kept in a file beside the store onto the memories' nodes, so
 * an upgrade does not embed every memory again. Only memories that have none yet take one, and only
 * when the file holds vectors of the size the store expects; the file is removed either way.
 * Returns how many were moved.
 */
export function importLegacyVectors(store: MemoryStore, file: string, dimensions: number): number {
  if (!fs.existsSync(file)) return 0;
  let moved = 0;
  try {
    const buffer = fs.readFileSync(file);
    const recordBytes = 4 + dimensions * 4;
    if (buffer.length >= LEGACY_HEADER_BYTES && buffer.readUInt32LE(0) === LEGACY_MAGIC && buffer.readUInt32LE(4) === dimensions) {
      const waiting = new Set<number>();
      for (let after = 0; ; ) {
        const page = store.unembedded(after, 1000);
        if (page.length === 0) break;
        for (const memory of page) waiting.add(memory.id);
        after = page[page.length - 1].id;
      }
      // A torn final record (a crash mid-append) is left out by the floor.
      const records = Math.floor((buffer.length - LEGACY_HEADER_BYTES) / recordBytes);
      const found: { id: number; vector: Float32Array }[] = [];
      for (let i = 0; i < records; i++) {
        const offset = LEGACY_HEADER_BYTES + i * recordBytes;
        const id = buffer.readUInt32LE(offset);
        if (!waiting.delete(id)) continue;
        const vector = new Float32Array(dimensions);
        for (let j = 0; j < dimensions; j++) vector[j] = buffer.readFloatLE(offset + 4 + j * 4);
        found.push({ id, vector });
      }
      store.setEmbeddings(found);
      moved = found.length;
    }
  } finally {
    fs.rmSync(file, { force: true });
  }
  return moved;
}

function embedText(memory: Memory): string {
  const { lead, body } = searchableText(memory);
  return `${lead}\n${body}`.slice(0, MAX_EMBED_CHARS);
}
