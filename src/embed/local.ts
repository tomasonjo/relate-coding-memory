import type { Embedder } from "../core/search.ts";

const MODEL = "Xenova/all-MiniLM-L6-v2";

/**
 * Sentence embeddings computed on this machine with transformers.js.
 * The model (about 25 MB) is downloaded from the Hugging Face hub on first use
 * and cached; no memory text leaves the machine.
 */
export class LocalEmbedder implements Embedder {
  readonly dimensions = 384;
  readonly model = MODEL;
  private pipeline: Promise<(texts: string[], options: object) => Promise<{ data: Float32Array }>> | undefined;

  private load() {
    this.pipeline ??= import("@huggingface/transformers").then(
      ({ pipeline }) => pipeline("feature-extraction", MODEL, { dtype: "q8" }) as unknown as Promise<(texts: string[], options: object) => Promise<{ data: Float32Array }>>,
    );
    return this.pipeline;
  }

  async embed(texts: string[]): Promise<Float32Array[]> {
    if (texts.length === 0) return [];
    const extractor = await this.load();
    const output = await extractor(texts, { pooling: "mean", normalize: true });
    const vectors: Float32Array[] = [];
    for (let i = 0; i < texts.length; i++) vectors.push(output.data.slice(i * this.dimensions, (i + 1) * this.dimensions));
    return vectors;
  }
}
