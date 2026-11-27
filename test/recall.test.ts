import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import type { Embedder } from "../src/core/search.ts";
import type { NewKnowledge } from "../src/core/types.ts";
import { formatSessionContext } from "../src/pipeline/format.ts";
import { RecallService } from "../src/pipeline/recall.ts";
import { LexicalIndex, stem, tokenize } from "../src/search/lexical.ts";
import { VectorIndex } from "../src/search/vectors.ts";
import { RelateMemoryStore } from "../src/store/relate-store.ts";

const P = "shop";
const DAY = 86_400_000;
const NOW = 1_800_000_000_000;

/**
 * Deterministic stand-in for a sentence embedder: each word lights one of a
 * few "concept" dimensions, and listed synonyms share a dimension. That is
 * enough to test meaning-based matching without a model.
 */
class ConceptEmbedder implements Embedder {
  readonly dimensions = 8;
  readonly model = "fake";
  calls = 0;
  private readonly concepts: string[][] = [
    ["stale", "outdated", "expired", "invalidated"],
    ["cache", "memoize"],
    ["pnpm", "npm", "package", "install"],
    ["login", "auth", "session", "token"],
  ].map((words) => words.map(stem));
  async embed(texts: string[]): Promise<Float32Array[]> {
    this.calls++;
    return texts.map((text) => {
      const v = new Float32Array(this.dimensions);
      for (const word of tokenize(text)) {
        const concept = this.concepts.findIndex((c) => c.includes(word));
        if (concept >= 0) v[concept] += 1;
      }
      const norm = Math.hypot(...v) || 1;
      return v.map((x) => x / norm);
    });
  }
}

function setup(withVectors = true) {
  let clock = NOW;
  const store = RelateMemoryStore.open(":memory:", { now: () => (clock += 1000) });
  store.startSession({ id: "s1", project: P, host: "claude-code", startedAt: NOW });
  const embedder = new ConceptEmbedder();
  const lexical = new LexicalIndex();
  const vector = withVectors ? new VectorIndex(embedder) : undefined;
  const recall = new RecallService(store, { lexical, ...(vector ? { vector } : {}) }, { now: () => NOW + 10 * DAY });
  const add = (memory: Parameters<typeof store.addMemory>[0]) => {
    const stored = store.addMemory(memory);
    recall.index(stored);
    return stored;
  };
  return { store, recall, add, embedder, lexical, vector };
}

const knowledge = (statement: string, extra: Partial<NewKnowledge> = {}): NewKnowledge => ({
  type: "knowledge", kind: "decision", project: P, title: statement, narrative: "", statement, ...extra,
});
const ids = (results: { memory: { id: number } }[]) => results.map((r) => r.memory.id);

test("tokenizer keeps identifiers whole and also splits them", () => {
  assert.deepEqual(tokenize("cartTotal in src/cart/total_price.ts uses HTTPServer"), [
    "carttotal", "cart", "total", "src", "cart", "total_price", "total", "pric", "ts", "use", "httpserver", "http", "server",
  ]);
  assert.deepEqual(tokenize("the a of"), []);
  // Common endings fold together, so a query meets the stored text across inflections.
  for (const group of [["retry", "retries", "retried"], ["cache", "caches", "cached", "caching"], ["upload", "uploads", "uploaded"], ["invalidate", "invalidated", "invalidates"]]) {
    assert.equal(new Set(group.map(stem)).size, 1, group.join(" / "));
  }
  // Short words, identifiers and words that only look plural are left alone.
  assert.deepEqual(["css", "status", "v2s", "max_items", "this"].map(stem), ["css", "status", "v2s", "max_items", "this"]);
});

test("lexical search ranks by relevance, weights the statement, and stays inside the project", () => {
  const { add, lexical } = setup(false);
  const inTitle = add(knowledge("Retries use exponential backoff"));
  const inBody = add({ type: "event", kind: "change", project: P, title: "Tuned the uploader", narrative: "Changed backoff once." });
  add(knowledge("Unrelated logging rule"));
  add(knowledge("Backoff elsewhere", { project: "other" }));
  assert.deepEqual(lexical.search("backoff", { project: P, limit: 10 }).map((h) => h.id), [inTitle.id, inBody.id]);
  assert.deepEqual(lexical.search("nothing-matches", { project: P, limit: 10 }), []);
  assert.deepEqual(lexical.search("", { project: P, limit: 10 }), []);
});

test("search finds by meaning what the words alone miss, and says why", async () => {
  const { add, recall } = setup();
  const k = add(knowledge("Totals are memoized per cart and must be invalidated on price change"));
  add(knowledge("Use pnpm to install packages"));
  await recall.idle();

  // "outdated" and "cached" never appear in the stored text; only the concept vectors connect them.
  const results = await recall.search(P, "outdated cached values");
  assert.equal(results[0].memory.id, k.id);
  assert.deepEqual(results[0].why, ["similar in meaning"]);
  // A query sharing words reports both signals.
  const both = await recall.search(P, "invalidated totals");
  assert.deepEqual(both[0].why, ["matches the words", "similar in meaning"]);
  // An unrelated query does not drag in vector noise.
  assert.deepEqual(await recall.search(P, "kubernetes ingress"), []);
});

test("search follows the graph from a matching event to the knowledge that governs its file", async () => {
  const { add, recall } = setup();
  const rule = add(knowledge("Never log request bodies", { kind: "convention", appliesTo: { files: ["src/http/server.ts"] } }));
  const event = add({
    type: "event", kind: "bugfix", project: P, title: "Fixed keepalive timeout",
    narrative: "The listener dropped idle sockets.", files: [{ path: "src/http/server.ts", mode: "modified" }],
  });
  add(knowledge("Billing rounds half up", { appliesTo: { files: ["src/billing/round.ts"] } }));
  await recall.idle();

  const results = await recall.search(P, "keepalive timeout");
  assert.deepEqual(ids(results), [event.id, rule.id]);
  assert.deepEqual(results[1].why, [`applies to src/http/server.ts, which #${event.id} is about`]);
  assert.ok(results[1].score < results[0].score, "knowledge reached through the graph ranks below its seed");
});

test("a superseded match brings its current version to the top and stays, labelled", async () => {
  const { store, add, recall } = setup();
  const old = add(knowledge("Store sessions in Redis with a one hour expiry"));
  const current = add(knowledge("Keep login state in signed cookies"));
  store.supersede(current.id, old.id, { confidence: 0.9, source: "llm", reason: "dropped the Redis dependency" });
  await recall.idle();

  // The query matches only the old wording.
  const results = await recall.search(P, "redis expiry");
  assert.deepEqual(ids(results), [current.id, old.id]);
  assert.ok(results[0].why.includes(`current version of #${old.id}`));
  assert.ok(results[1].why.includes(`superseded by #${current.id}`));
  assert.ok(results[1].score < results[0].score);
});

test("retracted knowledge is demoted and labelled", async () => {
  const { store, add, recall } = setup(false);
  const wrong = add(knowledge("Webhook retries are capped at three"));
  const right = add({ type: "event", kind: "change", project: P, title: "Raised webhook retries cap", narrative: "" });
  store.retract(wrong.id, "the cap is configurable", NOW);
  const results = await recall.search(P, "webhook retries capped");
  assert.deepEqual(ids(results), [right.id, wrong.id]);
  assert.ok(results[1].why.includes("retracted: recorded as wrong"));
});

test("search still works when the embedder fails", async () => {
  const { add, recall, embedder } = setup();
  const k = add(knowledge("Feature flags live in flags.yaml"));
  await recall.idle();
  embedder.embed = async () => {
    throw new Error("model not available");
  };
  assert.deepEqual(ids(await recall.search(P, "feature flags")), [k.id]);
});

test("rebuild indexes an existing store, and saved vectors are reused instead of re-embedded", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "vectors-"));
  const file = path.join(dir, "vectors.bin");
  try {
    const store = RelateMemoryStore.open(":memory:");
    const a = store.addMemory(knowledge("Cache entries expire after an hour"));
    const b = store.addMemory(knowledge("Use pnpm to install"));

    const first = new ConceptEmbedder();
    const recall1 = new RecallService(store, { lexical: new LexicalIndex(), vector: new VectorIndex(first, file) });
    await recall1.rebuild();
    assert.deepEqual(ids(await recall1.search(P, "stale memoize")), [a.id]);

    // A new process: vectors come from the file, so the embedder is only used for the query.
    const second = new ConceptEmbedder();
    const vector2 = new VectorIndex(second, file);
    const projects = new Map(store.listMemories(0, 100).map((m) => [m.id, m.project]));
    assert.equal(vector2.load((id) => projects.get(id)), 2);
    const recall2 = new RecallService(store, { lexical: new LexicalIndex(), vector: vector2 });
    await recall2.rebuild();
    assert.equal(second.calls, 0);
    assert.deepEqual(ids(await recall2.search(P, "npm package")), [b.id]);

    // A file from another model or format is discarded, not trusted.
    writeFileSync(file, Buffer.from("not a vector file at all"));
    assert.equal(new VectorIndex(new ConceptEmbedder(), file).load(() => P), 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("session context lists conventions first and is null for an empty project", () => {
  const { store, add, recall } = setup(false);
  assert.equal(recall.sessionContext(P), null);
  add(knowledge("Sessions expire after one hour"));
  add(knowledge("Always use pnpm", { kind: "convention" }));
  const old = add(knowledge("Use SQLite"));
  const next = add(knowledge("Use RelateDB"));
  store.supersede(next.id, old.id, { confidence: 1, source: "user" });
  add({ type: "event", kind: "bugfix", project: P, title: "Fixed token refresh race", narrative: "" });
  store.saveSummary({ sessionId: "s1", request: "Harden login", learned: "", completed: "Serialized refresh", nextSteps: "Add tests", createdAt: NOW });

  const text = recall.sessionContext(P) as string;
  const lines = text.split("\n");
  const at = (needle: string) => lines.findIndex((l) => l.includes(needle));
  assert.ok(at("Always use pnpm") < at("Sessions expire after one hour"), "conventions come first");
  assert.ok(at("Use RelateDB") > 0);
  assert.equal(at("Use SQLite"), -1, "superseded knowledge is not injected");
  assert.match(text, /## Recent sessions\n- \d{4}-\d\d-\d\d: Harden login Done: Serialized refresh Next: Add tests/);
  assert.match(text, /## Recent work\n- \d{4}-\d\d-\d\d \[bugfix #\d+\] Fixed token refresh race/);
});

test("an old convention stays in session context however many newer facts there are", () => {
  const { add, recall } = setup(false);
  add(knowledge("Always use pnpm", { kind: "convention" }));
  for (let n = 0; n < 40; n++) add(knowledge(`Fact number ${n} about the system`, { kind: "fact" }));
  const text = recall.sessionContext(P) as string;
  assert.match(text, /Always use pnpm/);
  assert.match(text, /Fact number 39 /);
  assert.doesNotMatch(text, /Fact number 5 /, "the oldest facts make room");
});

test("session context drops old work first to fit its budget", () => {
  const k = (id: number) => ({ id, type: "knowledge" as const, kind: "decision" as const, project: P, title: "t", narrative: "", facts: [], createdAt: NOW, statement: `Decision number ${id} ${"x".repeat(80)}`, status: "active" as const, validFrom: NOW, seenCount: 1, lastSeen: NOW });
  const e = (id: number) => ({ id, type: "event" as const, kind: "change" as const, project: P, title: `Event number ${id} ${"y".repeat(80)}`, narrative: "", facts: [], createdAt: NOW });
  const input = { project: P, knowledge: [1, 2, 3].map(k), summaries: [], events: [10, 11, 12, 13].map(e) };
  const full = formatSessionContext({ ...input, budget: 10_000 }) as string;
  assert.match(full, /Event number 13/);
  const tight = formatSessionContext({ ...input, budget: full.length - 150 }) as string;
  assert.ok(tight.length <= full.length - 150);
  assert.match(tight, /Decision number 3/);
  assert.doesNotMatch(tight, /Event number 13/);
});

test("file context is injected once per session and again when the knowledge changes", () => {
  const { store, add, recall } = setup(false);
  const file = "src/cart/total.ts";
  assert.equal(recall.fileContext("s1", P, file), null);
  const k = add(knowledge("Cache key must include priceVersion", { kind: "gotcha", rationale: "Totals go stale otherwise.", appliesTo: { files: [file] } }));

  const first = recall.fileContext("s1", P, file) as string;
  assert.match(first, new RegExp(`^Memory about ${file} .*\\n- \\[gotcha #${k.id}\\] Cache key must include priceVersion Why: Totals go stale otherwise\\.$`));
  assert.equal(recall.fileContext("s1", P, file), null, "not repeated within the session");
  assert.ok(recall.fileContext("s2", P, file), "another session still gets it");

  const k2 = add(knowledge("Evict entries for old price versions", { appliesTo: { files: [file] } }));
  assert.match(recall.fileContext("s1", P, file) as string, new RegExp(`#${k2.id}`));
  recall.forgetSession("s1");
  assert.ok(recall.fileContext("s1", P, file));
  store.retract(k.id, "wrong", NOW);
  store.retract(k2.id, "wrong", NOW);
  assert.equal(recall.fileContext("s3", P, file), null);
});
