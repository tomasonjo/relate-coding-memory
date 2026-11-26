// Phase 0 spike: how does RelateDB behave at memory-store scale?
//
//   node eval/spike/bench.ts load  <dir> <N>   build a synthetic store, then time queries
//   node eval/spike/bench.ts cold  <dir>       time a cold open plus first queries
//   node eval/spike/bench.ts crash <dir>       write single statements forever, print each ack
//   node eval/spike/bench.ts count <dir>       count crash markers after reopen
//
// Synthetic data only. Embeddings are random unit vectors, so this measures
// cost, not relevance.
import { createRequire } from "node:module";
import { performance } from "node:perf_hooks";

const require = createRequire(import.meta.url);
const { Database, CypherVector } = require("@relate/relate");

const DIM = 384;
const PROJECTS = ["alpha", "beta", "gamma", "delta", "epsilon"];
const EVENT_KINDS = ["bugfix", "feature", "refactor", "change"];
const KNOWLEDGE_KINDS = ["decision", "fact", "gotcha", "convention"];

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

const SYL = "ka lo mi ter ven sor pa nu dex qui ra zo fen bal tor ish cu ma re gan pol vi sta nok lum".split(" ");
function makeVocab(n: number, rand: () => number): string[] {
  const out = new Set<string>();
  while (out.size < n) {
    const len = 2 + Math.floor(rand() * 3);
    let w = "";
    for (let i = 0; i < len; i++) w += SYL[Math.floor(rand() * SYL.length)];
    out.add(w);
  }
  return [...out];
}

// Zipf-like pick: low ranks are common, the tail is rare.
function pickWord(vocab: string[], rand: () => number): string {
  return vocab[Math.floor(Math.pow(rand(), 3) * vocab.length)];
}
function words(vocab: string[], rand: () => number, n: number): string {
  const w: string[] = [];
  for (let i = 0; i < n; i++) w.push(pickWord(vocab, rand));
  return w.join(" ");
}
function unitVector(rand: () => number): number[] {
  const v = new Array<number>(DIM);
  let norm = 0;
  for (let i = 0; i < DIM; i++) {
    v[i] = rand() * 2 - 1;
    norm += v[i] * v[i];
  }
  norm = Math.sqrt(norm);
  // The client refuses FLOAT32 coordinates that are not exact float32 values.
  for (let i = 0; i < DIM; i++) v[i] = Math.fround(v[i] / norm);
  return v;
}
const vec = (v: number[]) => new CypherVector("FLOAT32", v);

function pct(xs: number[], p: number): number {
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.floor((p / 100) * s.length))];
}
function time<T>(fn: () => T): [T, number] {
  const t = performance.now();
  const r = fn();
  return [r, performance.now() - t];
}
const round = (x: number) => Math.round(x * 100) / 100;
const rssMb = () => Math.round(process.memoryUsage().rss / 1048576);

function schema(c: any) {
  for (const q of [
    "CREATE CONSTRAINT memory_id IF NOT EXISTS FOR (m:Memory) REQUIRE m.id IS UNIQUE",
    "CREATE CONSTRAINT file_key IF NOT EXISTS FOR (f:File) REQUIRE f.key IS UNIQUE",
    "CREATE INDEX memory_project IF NOT EXISTS FOR (m:Memory) ON (m.project)",
    "CREATE INDEX memory_created IF NOT EXISTS FOR (m:Memory) ON (m.created_at)",
    "CREATE FULLTEXT INDEX memory_text IF NOT EXISTS FOR (m:Memory) ON EACH [m.title, m.statement, m.narrative, m.facts_text]",
    `CREATE VECTOR INDEX memory_vec IF NOT EXISTS FOR (m:Memory) ON (m.embedding) WITH [m.project, m.kind, m.status, m.created_at] OPTIONS {indexConfig: {\`vector.dimensions\`: ${DIM}, \`vector.similarity_function\`: 'cosine'}}`,
  ]) c.query(q);
}

function load(dir: string, n: number) {
  const rand = rng(42);
  const vocab = makeVocab(8000, rand);
  const [db, openMs] = time(() => Database.open(dir));
  const c = db.connect();
  schema(c);

  const filesPerProject = Math.max(200, Math.floor(n / 50));
  const fileKey = (p: string, i: number) => `${p}:src/${vocab[i % 400]}/${vocab[(i * 7) % vocab.length]}_${i}.ts`;
  const tFiles = performance.now();
  for (const p of PROJECTS) {
    const rows = [];
    for (let i = 0; i < filesPerProject; i++) rows.push({ key: fileKey(p, i), project: p, path: fileKey(p, i).slice(p.length + 1) });
    c.query("UNWIND $rows AS row CREATE (f:File) SET f = row", { rows });
  }
  const filesMs = performance.now() - tFiles;

  const BATCH = 1000;
  const activeKnowledge: Record<string, number[]> = Object.fromEntries(PROJECTS.map((p) => [p, []]));
  const tLoad = performance.now();
  let edges = 0;
  for (let start = 1; start <= n; start += BATCH) {
    const events: any[] = [];
    const knowledge: any[] = [];
    const touches: any[] = [];
    const applies: any[] = [];
    const supersedes: any[] = [];
    for (let id = start; id < Math.min(start + BATCH, n + 1); id++) {
      const project = PROJECTS[Math.floor(rand() * PROJECTS.length)];
      const isKnowledge = rand() < 0.25;
      const props: any = {
        id,
        project,
        kind: isKnowledge ? KNOWLEDGE_KINDS[Math.floor(rand() * 4)] : EVENT_KINDS[Math.floor(rand() * 4)],
        title: words(vocab, rand, 8),
        narrative: words(vocab, rand, 90),
        facts_text: words(vocab, rand, 45),
        created_at: 1_700_000_000_000 + id * 60_000,
        embedding: vec(unitVector(rand)),
      };
      const nTouch = 1 + Math.floor(rand() * 3);
      for (let k = 0; k < nTouch; k++) {
        touches.push({ m: id, f: fileKey(project, Math.floor(rand() * filesPerProject)), mode: rand() < 0.5 ? "read" : "modified" });
      }
      if (isKnowledge) {
        props.statement = words(vocab, rand, 14);
        props.status = "active";
        props.seen_count = 1;
        applies.push({ m: id, f: fileKey(project, Math.floor(rand() * filesPerProject)) });
        const pool = activeKnowledge[project];
        if (pool.length > 0 && rand() < 0.15) {
          const idx = Math.floor(rand() * pool.length);
          supersedes.push({ newer: id, older: pool[idx] });
          pool.splice(idx, 1);
        }
        pool.push(id);
        knowledge.push(props);
      } else {
        events.push(props);
      }
    }
    c.query("UNWIND $rows AS row CREATE (m:Memory:Event) SET m = row", { rows: events });
    c.query("UNWIND $rows AS row CREATE (m:Memory:Knowledge) SET m = row", { rows: knowledge });
    c.query("UNWIND $rows AS e MATCH (m:Memory {id: e.m}) MATCH (f:File {key: e.f}) CREATE (m)-[:TOUCHES {mode: e.mode}]->(f)", { rows: touches });
    c.query("UNWIND $rows AS e MATCH (m:Memory {id: e.m}) MATCH (f:File {key: e.f}) CREATE (m)-[:APPLIES_TO]->(f)", { rows: applies });
    if (supersedes.length) {
      c.query(
        "UNWIND $rows AS e MATCH (a:Memory {id: e.newer}) MATCH (b:Memory {id: e.older}) CREATE (a)-[:SUPERSEDES]->(b) SET b.status = 'superseded'",
        { rows: supersedes },
      );
    }
    edges += touches.length + applies.length + supersedes.length;
  }
  const loadMs = performance.now() - tLoad;
  const rssAfterLoad = rssMb();
  const [, checkpointMs] = time(() => db.checkpoint());

  const result: any = {
    n,
    files: filesPerProject * PROJECTS.length,
    edges,
    open_empty_ms: round(openMs),
    files_ms: round(filesMs),
    load_s: round(loadMs / 1000),
    load_rows_per_s: Math.round(n / (loadMs / 1000)),
    checkpoint_ms: round(checkpointMs),
    rss_after_load_mb: rssAfterLoad,
    queries: queries(c, n, vocab, filesPerProject, fileKey),
    rss_after_queries_mb: rssMb(),
  };
  console.log(JSON.stringify(result, null, 2));
}

function queries(c: any, n: number, vocab: string[], filesPerProject: number, fileKey: (p: string, i: number) => string) {
  const rand = rng(7);
  const RUNS = 25;
  const midWord = () => vocab[1500 + Math.floor(rand() * 3000)];
  const project = () => PROJECTS[Math.floor(rand() * PROJECTS.length)];
  const out: Record<string, any> = {};
  const run = (name: string, fn: () => any) => {
    const ms: number[] = [];
    let rows = 0;
    for (let i = 0; i < RUNS; i++) {
      const [r, t] = time(fn);
      ms.push(t);
      rows += r.rows.length;
    }
    out[name] = { p50_ms: round(pct(ms, 50)), p95_ms: round(pct(ms, 95)), avg_rows: round(rows / RUNS) };
  };

  run("fulltext_all", () =>
    c.query("MATCH (m:Memory) SEARCH m IN (FULLTEXT INDEX memory_text FOR $q LIMIT 10) SCORE AS s RETURN m.id AS id, m.title AS title, s", {
      q: `${midWord()} ${midWord()} ${midWord()}`,
    }));
  run("fulltext_project", () =>
    c.query(
      "MATCH (m:Memory) SEARCH m IN (FULLTEXT INDEX memory_text FOR $q WHERE m.project = $p LIMIT 10) SCORE AS s RETURN m.id AS id, m.title AS title, s",
      { q: `${midWord()} ${midWord()} ${midWord()}`, p: project() },
    ));
  run("vector_all", () =>
    c.query("MATCH (m:Memory) SEARCH m IN (VECTOR INDEX memory_vec FOR $v LIMIT 10) SCORE AS s RETURN m.id AS id, m.title AS title, s", {
      v: vec(unitVector(rand)),
    }));
  run("vector_project_active", () =>
    c.query(
      "MATCH (m:Memory) SEARCH m IN (VECTOR INDEX memory_vec FOR $v WHERE m.project = $p AND m.status = 'active' LIMIT 10) SCORE AS s RETURN m.id AS id, m.title AS title, s",
      { v: vec(unitVector(rand)), p: project() },
    ));
  run("file_context", () => {
    const p = project();
    return c.query(
      "MATCH (f:File {key: $key})<-[:APPLIES_TO]-(k:Knowledge) WHERE k.status = 'active' RETURN k.id AS id, k.kind AS kind, k.statement AS statement ORDER BY k.created_at DESC LIMIT 20",
      { key: fileKey(p, Math.floor(rand() * filesPerProject)) },
    );
  });
  run("expand_two_hops", () => {
    const ids = Array.from({ length: 10 }, () => 1 + Math.floor(rand() * n));
    return c.query(
      `MATCH (m:Memory) WHERE m.id IN $ids
       MATCH (m)-[:TOUCHES]->(f:File)<-[:APPLIES_TO]-(k:Knowledge)
       OPTIONAL MATCH (head:Knowledge)-[:SUPERSEDES*1..5]->(k) WHERE head.status = 'active'
       RETURN DISTINCT k.id AS id, k.status AS status, head.id AS current, f.path AS via LIMIT 50`,
      { ids },
    );
  });
  run("get_by_ids", () => {
    const ids = Array.from({ length: 10 }, () => 1 + Math.floor(rand() * n));
    return c.query("MATCH (m:Memory) WHERE m.id IN $ids RETURN m.id AS id, m.title AS title, m.narrative AS narrative, m.facts_text AS facts", { ids });
  });
  run("recent_in_project", () =>
    c.query("MATCH (m:Memory) WHERE m.project = $p RETURN m.id AS id, m.title AS title ORDER BY m.created_at DESC LIMIT 50", { p: project() }));
  run("active_knowledge_in_project", () =>
    c.query(
      "MATCH (k:Knowledge) WHERE k.project = $p AND k.status = 'active' RETURN k.id AS id, k.statement AS statement ORDER BY k.created_at DESC LIMIT 30",
      { p: project() },
    ));
  let nextId = n + 1_000_000;
  run("write_one_memory", () => {
    const p = project();
    const id = nextId++;
    return c.query(
      `CREATE (m:Memory:Event) SET m = $props
       WITH m UNWIND $files AS key MATCH (f:File {key: key}) CREATE (m)-[:TOUCHES {mode: 'modified'}]->(f)
       RETURN count(*) AS linked`,
      {
        props: { id, project: p, kind: "change", title: words(vocab, rand, 8), narrative: words(vocab, rand, 90), facts_text: words(vocab, rand, 45), created_at: Date.now(), embedding: vec(unitVector(rand)) },
        files: [fileKey(p, 1), fileKey(p, 2)],
      },
    );
  });
  return out;
}

function cold(dir: string) {
  const rand = rng(99);
  const [db, openMs] = time(() => Database.open(dir));
  const c = db.connect();
  const [cnt, countMs] = time(() => c.query("MATCH (m:Memory) RETURN count(m) AS n"));
  const [, ftsMs] = time(() => c.query("MATCH (m:Memory) SEARCH m IN (FULLTEXT INDEX memory_text FOR 'kalomi terven' LIMIT 10) SCORE AS s RETURN m.id, s"));
  const [, vecMs] = time(() => c.query("MATCH (m:Memory) SEARCH m IN (VECTOR INDEX memory_vec FOR $v LIMIT 10) SCORE AS s RETURN m.id, s", { v: vec(unitVector(rand)) }));
  console.log(JSON.stringify({ memories: Number(cnt.rows[0].n), cold_open_ms: round(openMs), first_count_ms: round(countMs), first_fulltext_ms: round(ftsMs), first_vector_ms: round(vecMs), rss_mb: rssMb() }));
}

function crash(dir: string) {
  const db = Database.open(dir);
  const c = db.connect();
  for (let i = 1; ; i++) {
    c.query("CREATE (:CrashMarker {n: $i})", { i });
    process.stdout.write(`ACK ${i}\n`);
  }
}

function count(dir: string) {
  const c = Database.open(dir).connect();
  const r = c.query("MATCH (x:CrashMarker) RETURN count(x) AS n, max(x.n) AS max");
  console.log(JSON.stringify({ markers: Number(r.rows[0].n), max: Number(r.rows[0].max) }));
}

const [mode, dir, nArg] = process.argv.slice(2);
if (mode === "load") load(dir, Number(nArg));
else if (mode === "cold") cold(dir);
else if (mode === "crash") crash(dir);
else if (mode === "count") count(dir);
else {
  console.error("usage: bench.ts load <dir> <N> | cold <dir> | crash <dir> | count <dir>");
  process.exit(2);
}
