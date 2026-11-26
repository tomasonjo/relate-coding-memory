import fs from "node:fs";
import { searchableText } from "../core/search.ts";
import type { Embedder, SearchFilter, SearchHit, SearchIndex } from "../core/search.ts";
import type { Memory } from "../core/types.ts";

const MAGIC = 0x524d5631; // "RMV1"
const HEADER_BYTES = 8;
// The embedding model reads roughly the first 256 tokens; sending more only costs time.
const MAX_EMBED_CHARS = 1_500;

/**
 * Exact nearest-neighbour search over one Float32Array matrix.
 *
 * Embeddings are kept outside RelateDB (the spike measured 30 to 60 KB of RAM
 * per vector inside the engine against 1.5 KB here) in an append-only sidecar
 * file. A missing or damaged file only means re-embedding.
 */
export class VectorIndex implements SearchIndex {
  private readonly embedder: Embedder;
  private readonly file: string | undefined;
  private readonly dim: number;
  private matrix: Float32Array;
  private ids: number[] = [];
  private projects: string[] = [];
  private readonly rowOf = new Map<number, number>();

  /** `file` is optional: without it the index lives only in memory. */
  constructor(embedder: Embedder, file?: string) {
    this.embedder = embedder;
    this.file = file;
    this.dim = embedder.dimensions;
    this.matrix = new Float32Array(this.dim * 256);
  }

  /**
   * Loads saved vectors for memories that still exist. `projectOf` supplies
   * each memory's project, since the file stores only ids and vectors.
   * Returns how many rows were loaded.
   */
  load(projectOf: (id: number) => string | undefined): number {
    if (!this.file || !fs.existsSync(this.file)) return 0;
    const buffer = fs.readFileSync(this.file);
    const recordBytes = 4 + this.dim * 4;
    if (buffer.length < HEADER_BYTES || buffer.readUInt32LE(0) !== MAGIC || buffer.readUInt32LE(4) !== this.dim) {
      // Written by a different model or format: start over rather than search with wrong vectors.
      fs.rmSync(this.file);
      return 0;
    }
    // A torn final record (crash mid-append) is ignored by the floor.
    const records = Math.floor((buffer.length - HEADER_BYTES) / recordBytes);
    for (let i = 0; i < records; i++) {
      const offset = HEADER_BYTES + i * recordBytes;
      const id = buffer.readUInt32LE(offset);
      const project = projectOf(id);
      if (project === undefined || this.rowOf.has(id)) continue;
      const vector = new Float32Array(this.dim);
      for (let j = 0; j < this.dim; j++) vector[j] = buffer.readFloatLE(offset + 4 + j * 4);
      this.put(id, project, vector);
    }
    return this.ids.length;
  }

  async add(memory: Memory): Promise<void> {
    await this.addMany([memory]);
  }

  async addMany(memories: Memory[]): Promise<void> {
    const fresh = memories.filter((m) => !this.rowOf.has(m.id));
    if (fresh.length === 0) return;
    const vectors = await this.embedder.embed(fresh.map(embedText));
    const records: Buffer[] = [];
    fresh.forEach((memory, i) => {
      if (this.rowOf.has(memory.id)) return;
      this.put(memory.id, memory.project, vectors[i]);
      const record = Buffer.alloc(4 + this.dim * 4);
      record.writeUInt32LE(memory.id, 0);
      Buffer.from(vectors[i].buffer, vectors[i].byteOffset, this.dim * 4).copy(record, 4);
      records.push(record);
    });
    if (this.file && records.length > 0) {
      if (!fs.existsSync(this.file)) {
        const header = Buffer.alloc(HEADER_BYTES);
        header.writeUInt32LE(MAGIC, 0);
        header.writeUInt32LE(this.dim, 4);
        fs.writeFileSync(this.file, header, { mode: 0o600 });
      }
      fs.appendFileSync(this.file, Buffer.concat(records));
    }
  }

  async search(query: string, filter: SearchFilter): Promise<SearchHit[]> {
    if (this.ids.length === 0 || !query.trim()) return [];
    const [q] = await this.embedder.embed([query.slice(0, MAX_EMBED_CHARS)]);
    const hits: SearchHit[] = [];
    for (let row = 0; row < this.ids.length; row++) {
      if (this.projects[row] !== filter.project) continue;
      let dot = 0;
      const offset = row * this.dim;
      for (let j = 0; j < this.dim; j++) dot += this.matrix[offset + j] * q[j];
      hits.push({ id: this.ids[row], score: dot });
    }
    return hits.sort((a, b) => b.score - a.score || b.id - a.id).slice(0, filter.limit);
  }

  has(id: number): boolean {
    return this.rowOf.has(id);
  }

  size(): number {
    return this.ids.length;
  }

  private put(id: number, project: string, vector: Float32Array): void {
    const row = this.ids.length;
    if ((row + 1) * this.dim > this.matrix.length) {
      const grown = new Float32Array(this.matrix.length * 2);
      grown.set(this.matrix);
      this.matrix = grown;
    }
    this.matrix.set(vector, row * this.dim);
    this.ids.push(id);
    this.projects.push(project);
    this.rowOf.set(id, row);
  }
}

function embedText(memory: Memory): string {
  const { lead, body } = searchableText(memory);
  return `${lead}\n${body}`.slice(0, MAX_EMBED_CHARS);
}
