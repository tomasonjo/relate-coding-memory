// Performance of the whole stack (RelateDB store + in-worker search indexes) at scale.
//
//   node eval/perf/bench.ts build <dir> <N>   load N synthetic memories, then time operations
//   node eval/perf/bench.ts cold  <dir>       time a worker-style cold start in a fresh process
//
// Embeddings here are deterministic pseudo-random unit vectors, so index cost is
// realistic but no model runs. Real embedding throughput is measured separately.
import fs from "node:fs";
import path from "node:path";
import { performance } from "node:perf_hooks";
import type { Embedder } from "../../src/core/search.ts";
import type { NewMemory } from "../../src/core/types.ts";
import { RecallService } from "../../src/pipeline/recall.ts";
import { LexicalIndex } from "../../src/search/lexical.ts";
import { VectorIndex } from "../../src/search/vectors.ts";
import { RelateMemoryStore } from "../../src/store/relate-store.ts";

const PROJECTS = ["alpha", "beta", "gamma", "delta", "epsilon"];
const SYL = "ka lo mi ter ven sor pa nu dex qui ra zo fen bal tor ish cu ma re gan pol vi sta nok lum".split(" ");

function rng(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
function vocab(n: number, rand: () => number): string[] {
  const out = new Set<string>();
  while (out.size < n) {
    let w = "";
    for (let i = 0, len = 2 + Math.floor(rand() * 3); i < len; i++) w += SYL[Math.floor(rand() * SYL.length)];
    out.add(w);
  }
  return [...out];
}

/** Unit vector derived from the text, so the same text always embeds the same way. */
class HashEmbedder implements Embedder {
  readonly dimensions = 384;
  readonly model = "hash";
  async embed(texts: string[]): Promise<Float32Array[]> {
    return texts.map((text) => {
      let seed = 2166136261;
      for (let i = 0; i < text.length; i++) seed = Math.imul(seed ^ text.charCodeAt(i), 16777619);
      const rand = rng(seed);
      const v = new Float32Array(this.dimensions);
      let norm = 0;
      for (let i = 0; i < v.length; i++) {
        v[i] = rand() * 2 - 1;
        norm += v[i] * v[i];
      }
      norm = Math.sqrt(norm);
      for (let i = 0; i < v.length; i++) v[i] /= norm;
      return v;
    });
  }
}

const pct = (xs: number[], p: number) => [...xs].sort((a, b) => a - b)[Math.min(xs.length - 1, Math.floor((p / 100) * xs.length))];
const round = (x: number) => Math.round(x * 100) / 100;
const rssMb = () => Math.round(process.memoryUsage().rss / 1048576);
async function timed(runs: number, fn: (i: number) => unknown): Promise<{ p50_ms: number; p95_ms: number }> {
  const ms: number[] = [];
  for (let i = 0; i < runs; i++) {
    const t = performance.now();
    await fn(i);
    ms.push(performance.now() - t);
  }
  return { p50_ms: round(pct(ms, 50)), p95_ms: round(pct(ms, 95)) };
}

async function build(dir: string, n: number) {
  const rand = rng(42);
  const words = vocab(8000, rand);
  const pick = () => words[Math.floor(Math.pow(rand(), 3) * words.length)];
  const text = (count: number) => Array.from({ length: count }, pick).join(" ");
  const filesPerProject = Math.max(200, Math.floor(n / 50));
  const file = (i: number) => `src/${words[i % 400]}/${words[(i * 7) % words.length]}_${i}.ts`;

  const store = RelateMemoryStore.open(path.join(dir, "graph"));
  const lexical = new LexicalIndex();
  const vector = new VectorIndex(new HashEmbedder(), path.join(dir, "vectors.bin"));
  const recall = new RecallService(store, { lexical, vector });

  const writeMs: number[] = [];
  const active: Record<string, number[]> = Object.fromEntries(PROJECTS.map((p) => [p, []]));
  const tLoad = performance.now();
  for (let i = 0; i < n; i++) {
    const project = PROJECTS[Math.floor(rand() * PROJECTS.length)];
    const base = {
      project,
      title: text(8),
      narrative: text(90),
      facts: [text(15), text(15), text(15)],
      files: Array.from({ length: 1 + Math.floor(rand() * 3) }, () => ({ path: file(Math.floor(rand() * filesPerProject)), mode: rand() < 0.5 ? ("read" as const) : ("modified" as const) })),
    };
    const input: NewMemory =
      rand() < 0.25
        ? { ...base, type: "knowledge", kind: "decision", statement: text(14), appliesTo: { files: [file(Math.floor(rand() * filesPerProject))] } }
        : { ...base, type: "event", kind: "change" };
    const t = performance.now();
    const memory = store.addMemory(input);
    writeMs.push(performance.now() - t);
    recall.index(memory);
    if (memory.type === "knowledge") {
      const pool = active[project];
      if (pool.length > 0 && rand() < 0.15) {
        const idx = Math.floor(rand() * pool.length);
        store.supersede(memory.id, pool[idx], { confidence: 0.9, source: "llm", reason: "synthetic" });
        pool.splice(idx, 1);
      }
      pool.push(memory.id);
    }
    // Keep the embedding queue from growing without bound during the load.
    if (i % 500 === 499) await recall.idle();
  }
  await recall.idle();
  const loadS = (performance.now() - tLoad) / 1000;
  const t0 = performance.now();
  store.checkpoint();
  const checkpointMs = performance.now() - t0;

  const q = rng(7);
  const mid = () => words[1500 + Math.floor(q() * 3000)];
  const project = () => PROJECTS[Math.floor(q() * PROJECTS.length)];
  const result = {
    memories: n,
    load_s: round(loadS),
    write_one_memory: { p50_ms: round(pct(writeMs, 50)), p95_ms: round(pct(writeMs, 95)) },
    checkpoint_ms: round(checkpointMs),
    knowledge_for_file: await timed(200, () => store.knowledgeForFile(project(), file(Math.floor(q() * filesPerProject)))),
    session_context: await timed(50, () => recall.sessionContext(project())),
    lexical_search: await timed(100, () => lexical.search(`${mid()} ${mid()} ${mid()}`, { project: project(), limit: 30 })),
    vector_search: await timed(100, () => vector.search(`${mid()} ${mid()} ${mid()}`, { project: project(), limit: 30 })),
    recall_search_end_to_end: await timed(100, () => recall.search(project(), `${mid()} ${mid()} ${mid()}`)),
    rss_mb: rssMb(),
    vectors_file_mb: round(fs.statSync(path.join(dir, "vectors.bin")).size / 1048576),
  };
  console.log(JSON.stringify(result, null, 2));
  process.exit(0);
}

/** What the worker does on start: open the store, load vectors, rebuild the text index. */
async function cold(dir: string) {
  const t0 = performance.now();
  const store = RelateMemoryStore.open(path.join(dir, "graph"));
  const openMs = performance.now() - t0;
  const t1 = performance.now();
  const context = store.activeKnowledge("alpha", 30).length;
  const firstContextMs = performance.now() - t1;

  const t2 = performance.now();
  const projects = new Map<number, string>();
  for (let after = 0; ; ) {
    const page = store.listMemories(after, 1000);
    if (page.length === 0) break;
    for (const m of page) projects.set(m.id, m.project);
    after = page[page.length - 1].id;
  }
  const vector = new VectorIndex(new HashEmbedder(), path.join(dir, "vectors.bin"));
  const loaded = vector.load((id) => projects.get(id));
  const recall = new RecallService(store, { lexical: new LexicalIndex(), vector });
  await recall.rebuild();
  const indexMs = performance.now() - t2;
  console.log(JSON.stringify({ memories: projects.size, store_open_ms: round(openMs), first_context_query_ms: round(firstContextMs), context_rows: context, index_rebuild_ms: round(indexMs), vectors_loaded: loaded, rss_mb: rssMb() }));
  process.exit(0);
}

const [mode, dir, nArg] = process.argv.slice(2);
if (mode === "build") await build(dir, Number(nArg));
else if (mode === "cold") await cold(dir);
else {
  console.error("usage: bench.ts build <dir> <N> | cold <dir>");
  process.exit(2);
}
