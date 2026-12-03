import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import type { Embedder } from "../src/core/search.ts";
import type { KnowledgeKind, KnowledgeMemory, NewKnowledge } from "../src/core/types.ts";
import { formatSearchResults, formatSessionContext, SETUP_TITLE } from "../src/pipeline/format.ts";
import { RecallService } from "../src/pipeline/recall.ts";
import { importLegacyVectors, VectorIndex } from "../src/search/vectors.ts";
import { RelateMemoryStore } from "../src/store/relate-store.ts";
import { stem, tokenize, WordEmbedder } from "./embedder.ts";

const P = "shop";
const NOW = 1_800_000_000_000;

/**
 * Deterministic stand-in for a sentence embedder: each word lights one of a
 * few "concept" dimensions, and listed synonyms share a dimension. That is
 * enough to test meaning-based matching without a model.
 */
class ConceptEmbedder implements Embedder {
  readonly dimensions = 384;
  readonly model = "test-concepts";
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

/** "concepts" finds by meaning across synonyms; "words" finds what shares words, as a text search would. */
function setup(kind: "concepts" | "words" = "concepts") {
  let clock = NOW;
  const store = RelateMemoryStore.open(":memory:", { now: () => (clock += 1000) });
  store.startSession({ id: "s1", project: P, host: "claude-code", startedAt: NOW });
  const embedder: Embedder = kind === "concepts" ? new ConceptEmbedder() : new WordEmbedder();
  const vector = new VectorIndex(store, embedder);
  const recall = new RecallService(store, { vector });
  const add = (memory: Parameters<typeof store.addMemory>[0]) => {
    const stored = store.addMemory(memory);
    recall.index(stored);
    return stored;
  };
  return { store, recall, add, embedder, vector };
}

const knowledge = (statement: string, extra: Partial<NewKnowledge> = {}): NewKnowledge => ({
  type: "knowledge", kind: "decision", project: P, title: statement, narrative: "", statement, ...extra,
});
const ids = (results: { memory: { id: number } }[]) => results.map((r) => r.memory.id);

test("the vector index in the store ranks by cosine similarity and stays inside the project", async () => {
  const { store, add, vector, recall } = setup("words");
  const near = add(knowledge("Retries use exponential backoff"));
  const far = add(knowledge("The uploader sends files in chunks", { kind: "fact", narrative: "Its backoff was changed once." }));
  add(knowledge("Unrelated logging rule"));
  add(knowledge("Retries use exponential backoff", { project: "other" }));
  await recall.idle();
  const hits = await vector.search("retries backoff", { project: P, limit: 10 });
  assert.deepEqual(hits.slice(0, 2).map((h) => h.id), [near.id, far.id]);
  assert.ok(hits[0].score > 0.5 && hits[0].score <= 1, `cosine, not the index's (1 + cos) / 2: ${hits[0].score}`);
  assert.ok(hits.every((h) => store.getMemories([h.id])[0].project === P));
  assert.deepEqual(await vector.search("", { project: P, limit: 10 }), []);
  // An embedding of the wrong size would be stored and silently left out of the index, so it is refused.
  assert.throws(() => store.setEmbeddings([{ id: near.id, vector: new Float32Array(3) }]), /384/);
});

test("search finds by meaning what the words alone miss, and says why", async () => {
  const { add, recall } = setup();
  const k = add(knowledge("Totals are memoized per cart and must be invalidated on price change"));
  add(knowledge("Use pnpm to install packages"));

  // "outdated" and "cached" never appear in the stored text; only the concept vectors connect them.
  const results = await recall.search(P, "outdated cached values");
  assert.equal(results[0].memory.id, k.id);
  assert.deepEqual(results[0].why, ["similar in meaning"]);
  // An unrelated query does not drag in vector noise.
  assert.deepEqual(await recall.search(P, "kubernetes ingress"), []);
});

test("search follows the graph from a matching memory to the knowledge that governs its file", async () => {
  const { add, recall } = setup("words");
  const rule = add(knowledge("Never log request bodies", { kind: "convention", appliesTo: { files: ["src/http/server.ts"] } }));
  const seed = add(knowledge("The keepalive timeout is 65 seconds", {
    kind: "fact", narrative: "The listener dropped idle sockets before that.", files: [{ path: "src/http/server.ts", mode: "modified" }],
  }));
  add(knowledge("Billing rounds half up", { appliesTo: { files: ["src/billing/round.ts"] } }));

  const results = await recall.search(P, "keepalive timeout");
  assert.deepEqual(ids(results), [seed.id, rule.id]);
  assert.deepEqual(results[1].why, [`applies to src/http/server.ts, which #${seed.id} is about`]);
  assert.ok(results[1].score < results[0].score, "knowledge reached through the graph ranks below its seed");
});

test("a superseded match brings its current version to the top and stays, labelled", async () => {
  const { store, add, recall } = setup("words");
  const old = add(knowledge("Store sessions in Redis with a one hour expiry"));
  const current = add(knowledge("Keep login state in signed cookies"));
  store.supersede(current.id, old.id, { confidence: 0.9, source: "llm", reason: "dropped the Redis dependency" });

  // The query matches only the old wording.
  const results = await recall.search(P, "redis expiry");
  assert.deepEqual(ids(results), [current.id, old.id]);
  assert.ok(results[0].why.includes(`current version of #${old.id}`));
  assert.ok(results[1].why.includes(`superseded by #${current.id}`));
  assert.ok(results[1].score < results[0].score);
});

test("retracted knowledge is demoted and labelled", async () => {
  const { store, add, recall } = setup("words");
  const wrong = add(knowledge("Webhook retries are capped at three"));
  const right = add(knowledge("The webhook retries cap is configurable", { kind: "fact" }));
  store.retract(wrong.id, "the cap is configurable", NOW);
  const results = await recall.search(P, "webhook retries capped");
  assert.deepEqual(new Set(ids(results)), new Set([right.id, wrong.id]));
  assert.equal(results[0].memory.id, right.id);
  assert.ok(results[1].why.includes("retracted: recorded as wrong"));
});

test("a memory whose embedding failed is found once the store is caught up", async () => {
  const { add, recall, embedder } = setup("words");
  const embed = embedder.embed.bind(embedder);
  embedder.embed = async () => {
    throw new Error("model not available");
  };
  const k = add(knowledge("Feature flags live in flags.yaml"));
  await recall.idle();
  embedder.embed = embed;
  assert.deepEqual(await recall.search(P, "feature flags"), []);
  await recall.rebuild();
  assert.deepEqual(ids(await recall.search(P, "feature flags")), [k.id]);
});

test("embeddings are kept in the store, and another model's are replaced", async () => {
  const store = RelateMemoryStore.open(":memory:");
  const a = store.addMemory(knowledge("Cache entries expire after an hour"));
  const b = store.addMemory(knowledge("Use pnpm to install"));

  const first = new ConceptEmbedder();
  const recall1 = new RecallService(store, { vector: new VectorIndex(store, first) });
  await recall1.rebuild();
  assert.equal(first.calls, 1);
  assert.deepEqual(store.unembedded(0, 10), []);
  assert.deepEqual(ids(await recall1.search(P, "stale memoize")), [a.id]);

  // A new process with the same model: the embeddings are already on the nodes, so only the query is embedded.
  const second = new ConceptEmbedder();
  const recall2 = new RecallService(store, { vector: new VectorIndex(store, second) });
  await recall2.rebuild();
  assert.equal(second.calls, 0);
  assert.deepEqual(ids(await recall2.search(P, "npm package")), [b.id]);

  // Another model: vectors of two models cannot be compared, so every memory is embedded again.
  new VectorIndex(store, new WordEmbedder());
  assert.equal(store.unembedded(0, 10).length, 2);
});

test("embeddings from the file an earlier build kept are moved into the store, not computed again", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "vectors-"));
  const file = path.join(dir, "vectors.bin");
  try {
    const store = RelateMemoryStore.open(":memory:");
    const a = store.addMemory(knowledge("Cache entries expire after an hour"));
    const b = store.addMemory(knowledge("Use pnpm to install"));
    const embedder = new ConceptEmbedder();
    const vectors = await embedder.embed(["stale cache", "npm package"]);
    // The old format: "RMV1", the size, then an id and its floats per record; a torn last record is ignored.
    const header = Buffer.alloc(8);
    header.writeUInt32LE(0x524d5631, 0);
    header.writeUInt32LE(384, 4);
    const record = (id: number, v: Float32Array) => Buffer.concat([Buffer.from(new Uint32Array([id]).buffer), Buffer.from(v.buffer)]);
    writeFileSync(file, Buffer.concat([header, record(a.id, vectors[0]), record(b.id, vectors[1]), record(99, vectors[0]).subarray(0, 10)]));

    const recall = new RecallService(store, { vector: new VectorIndex(store, embedder) });
    assert.equal(importLegacyVectors(store, file, 384), 2);
    assert.equal(existsSync(file), false);
    const calls = embedder.calls;
    await recall.rebuild();
    assert.equal(embedder.calls, calls, "nothing left to embed");
    assert.deepEqual(ids(await recall.search(P, "outdated memoize")), [a.id]);

    // A file of another size is not trusted, and is removed all the same.
    writeFileSync(file, Buffer.concat([Buffer.from(new Uint32Array([0x524d5631, 8]).buffer), Buffer.alloc(36)]));
    assert.equal(importLegacyVectors(store, file, 384), 0);
    assert.equal(existsSync(file), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("session context lists conventions first and is null for an empty project", () => {
  const { store, add, recall } = setup();
  assert.equal(recall.sessionContext(P), null);
  add(knowledge("Sessions expire after one hour"));
  add(knowledge("Always use pnpm", { kind: "convention" }));
  const old = add(knowledge("Use SQLite"));
  const next = add(knowledge("Use RelateDB"));
  store.supersede(next.id, old.id, { confidence: 1, source: "user" });

  const text = recall.sessionContext(P) as string;
  const lines = text.split("\n");
  const at = (needle: string) => lines.findIndex((l) => l.includes(needle));
  assert.ok(at("Always use pnpm") < at("Sessions expire after one hour"), "conventions come first");
  assert.ok(at("Use RelateDB") > 0);
  assert.equal(at("Use SQLite"), -1, "superseded knowledge is not injected");
  // What a session did is not memory: there is nothing but knowledge to list.
  assert.deepEqual(lines.filter((l) => l.startsWith("## ")), ["## What currently holds"]);
});

test("session context lists what it takes to run things apart, the environment before the commands", () => {
  const { add, recall } = setup();
  const command = add(knowledge("Run the tests with: pnpm test", { kind: "procedure" }));
  const fact = add(knowledge("Sessions expire after one hour", { kind: "fact" }));
  const node = add(knowledge("The tests need Node 22 or later", { kind: "environment" }));
  const rule = add(knowledge("Always use pnpm", { kind: "convention" }));
  const build = add(knowledge("Build with: pnpm build", { kind: "procedure" }));
  const text = recall.sessionContext(P) as string;
  // Neither kind is listed with what holds about the code, and within a kind the most recently seen comes first.
  assert.deepEqual(text.split("\n").slice(2), [
    "",
    "## What currently holds",
    `- [convention #${rule.id}] Always use pnpm`,
    `- [fact #${fact.id}] Sessions expire after one hour`,
    "",
    SETUP_TITLE,
    `- [environment #${node.id}] The tests need Node 22 or later`,
    `- [procedure #${build.id}] Build with: pnpm build`,
    `- [procedure #${command.id}] Run the tests with: pnpm test`,
  ]);
  assert.equal(SETUP_TITLE, "## Running things here");
});

test("a gotcha about a command alone is listed with how things are run, without its reason", () => {
  const { add, recall } = setup();
  const command = add(knowledge("Run the tests with: pnpm test", { kind: "procedure" }));
  const pitfall = add(knowledge("python fails with 'No module named pytest'; use python3", {
    kind: "gotcha", rationale: "The bare python is 2.7 here.", appliesTo: { entities: [{ kind: "command", name: "python" }, { kind: "error", name: "No module named pytest" }] },
  }));
  const trap = add(knowledge("retry() must skip delivery ids it has handled", { kind: "gotcha", rationale: "Webhooks are redelivered.", appliesTo: { files: ["src/retry.ts"] } }));
  const mixed = add(knowledge("npm test hangs unless src/db.ts closes its pool", {
    kind: "gotcha", appliesTo: { files: ["src/db.ts"], entities: [{ kind: "command", name: "npm test" }] },
  }));
  const node = add(knowledge("The tests need Node 22 or later", { kind: "environment" }));
  const text = recall.sessionContext(P) as string;
  assert.deepEqual(text.split("\n").slice(2), [
    "",
    "## What currently holds",
    `- [gotcha #${mixed.id}] npm test hangs unless src/db.ts closes its pool`,
    `- [gotcha #${trap.id}] retry() must skip delivery ids it has handled Why: Webhooks are redelivered.`,
    "",
    SETUP_TITLE,
    `- [environment #${node.id}] The tests need Node 22 or later`,
    `- [gotcha #${pitfall.id}] python fails with 'No module named pytest'; use python3`,
    `- [procedure #${command.id}] Run the tests with: pnpm test`,
  ]);
});

test("a search result names the files it governs, or the ones it was learned from", async () => {
  const { add, recall } = setup("words");
  const governs = add(knowledge("The keepalive timeout is 65 seconds", { kind: "fact", appliesTo: { files: ["src/http/server.ts"] }, files: [{ path: "src/http/config.ts", mode: "read" }] }));
  const learned = add(knowledge("The keepalive probe runs every 10 seconds", { kind: "fact", files: [{ path: "src/http/probe.ts", mode: "read" }] }));
  const nowhere = add(knowledge("Keepalive is off in tests", { kind: "convention" }));
  await recall.idle();
  const results = await recall.search(P, "keepalive");
  const files = new Map(results.map((r) => [r.memory.id, r.files]));
  assert.deepEqual(files.get(governs.id), ["src/http/server.ts"]);
  assert.deepEqual(files.get(learned.id), ["src/http/probe.ts"]);
  assert.equal(files.get(nowhere.id), undefined);
  const text = formatSearchResults("keepalive", results);
  assert.match(text, /· files: src\/http\/server\.ts\n/);
  const lines = text.split("\n");
  assert.doesNotMatch(lines[lines.findIndex((l) => l.includes(`#${nowhere.id}`)) + 1] as string, /files:/);
});

test("a project that only knows how it is run still gets that at session start", () => {
  const { add, recall } = setup();
  add(knowledge("Run the tests with: pnpm test", { kind: "procedure" }));
  const text = recall.sessionContext(P) as string;
  assert.match(text, /\n\n## Running things here\n- \[procedure #1\] Run the tests with: pnpm test$/);
  assert.doesNotMatch(text, /What currently holds/);
});

test("an old convention stays in session context however many newer facts there are", () => {
  const { add, recall } = setup();
  add(knowledge("Always use pnpm", { kind: "convention" }));
  for (let n = 0; n < 40; n++) add(knowledge(`Fact number ${n} about the system`, { kind: "fact" }));
  const text = recall.sessionContext(P) as string;
  assert.match(text, /Always use pnpm/);
  assert.match(text, /Fact number 39 /);
  assert.doesNotMatch(text, /Fact number 5 /, "the oldest facts make room");
});

test("how things are run stays in session context however many newer facts there are", () => {
  const { add, recall } = setup();
  add(knowledge("The tests need Node 22 or later", { kind: "environment" }));
  add(knowledge("Run the tests with: pnpm test", { kind: "procedure" }));
  for (const n of [1, 2, 3]) add(knowledge(`Convention number ${n} of the project`, { kind: "convention" }));
  for (let n = 0; n < 40; n++) add(knowledge(`Fact number ${n} about the system`, { kind: "fact" }));
  const text = recall.sessionContext(P) as string;
  assert.match(text, /## Running things here\n- \[environment #1\] The tests need Node 22 or later\n- \[procedure #2\] Run the tests with: pnpm test$/);
  assert.match(text, /Fact number 39 /);
  // Thirty items in all: the setup items and the conventions take their places from the oldest facts.
  assert.equal(text.match(/^- \[fact #/gm)?.length, 25);
  assert.equal(text.match(/^- \[/gm)?.length, 30);
});

test("session context keeps room for at most ten items about running things", () => {
  const { add, recall } = setup();
  for (let n = 0; n < 12; n++) add(knowledge(`Run task ${n} with: pnpm task${n}`, { kind: "procedure" }));
  for (let n = 0; n < 40; n++) add(knowledge(`Fact number ${n} about the system`, { kind: "fact" }));
  const text = recall.sessionContext(P) as string;
  assert.equal(text.match(/^- \[procedure #/gm)?.length, 10);
  assert.match(text, /Run task 11 with/);
  assert.doesNotMatch(text, /Run task 1 with/, "the least recently seen make room");
  assert.equal(text.match(/^- \[fact #/gm)?.length, 20);
});

test("to fit its budget, session context drops what is not in the code first and how things are run last", () => {
  const k = (id: number, kind: KnowledgeKind = "decision"): KnowledgeMemory => ({ id, type: "knowledge", kind, project: P, title: "t", narrative: "", facts: [], createdAt: NOW, statement: `Item number ${id} ${"x".repeat(80)}`, status: "active", validFrom: NOW, seenCount: 1, lastSeen: NOW });
  const input = { project: P, knowledge: [k(1), k(2), k(3), k(4, "procedure"), k(5, "environment"), k(6), k(7)], gone: new Map([[6, ["a.ts"]], [7, ["a.ts"]]]) };
  const kept = (text: string) => [...text.matchAll(/Item number (\d)/g)].map((m) => Number(m[1]));
  const full = formatSessionContext({ ...input, budget: 10_000 }) as string;
  assert.deepEqual(kept(full), [1, 2, 3, 5, 4, 6, 7]);

  const tight = formatSessionContext({ ...input, budget: full.length - 150 }) as string;
  assert.ok(tight.length <= full.length - 150);
  assert.deepEqual(kept(tight), [1, 2, 3, 5, 4]);
  assert.doesNotMatch(tight, /Not in the code now/);

  // Tighter still: what holds about the code goes, from its tail, before anything about running things.
  const tighter = formatSessionContext({ ...input, budget: tight.length - 150 }) as string;
  assert.ok(tighter.length <= tight.length - 150);
  assert.deepEqual(kept(tighter), [1, 5, 4]);
  const tightest = formatSessionContext({ ...input, budget: tighter.length - 150 }) as string;
  assert.deepEqual(kept(tightest), [5]);
  assert.doesNotMatch(tightest, /What currently holds/);

  // Nothing known: nothing to say.
  assert.equal(formatSessionContext({ project: P, knowledge: [], budget: 10_000 }), null);
});

test("at session start a decision and a gotcha carry their reason, and reasons go before any line does", () => {
  const k = (id: number, kind: KnowledgeKind): KnowledgeMemory => ({ id, type: "knowledge", kind, project: P, title: "t", narrative: "", facts: [], createdAt: NOW, statement: `Item number ${id}`, rationale: `reason ${id} ${"y".repeat(60)}`, status: "active", validFrom: NOW, seenCount: 1, lastSeen: NOW });
  const input = { project: P, knowledge: [k(1, "decision"), k(2, "gotcha"), k(3, "convention"), k(4, "fact"), k(5, "procedure"), k(6, "decision")], gone: new Map([[6, ["a.ts"]]]) };
  const reasons = (text: string) => [...text.matchAll(/Why: reason (\d)/g)].map((m) => Number(m[1]));
  const items = (text: string) => [...text.matchAll(/Item number (\d)/g)].map((m) => Number(m[1]));
  const full = formatSessionContext({ ...input, budget: 10_000 }) as string;
  assert.match(full, /- \[decision #1\] Item number 1 Why: reason 1 y+\n/);
  // Not a rule, a fact or a command, and not an item whose lines are gone from the code.
  assert.deepEqual(reasons(full), [1, 2]);
  assert.deepEqual(items(full), [3, 1, 2, 4, 5, 6]);

  // Short of room: the last reason goes, then the other, and only then a line.
  const tight = formatSessionContext({ ...input, budget: full.length - 10 }) as string;
  assert.deepEqual(reasons(tight), [1]);
  assert.deepEqual(items(tight), [3, 1, 2, 4, 5, 6]);
  const tighter = formatSessionContext({ ...input, budget: tight.length - 10 }) as string;
  assert.deepEqual(reasons(tighter), []);
  assert.deepEqual(items(tighter), [3, 1, 2, 4, 5, 6]);
  assert.deepEqual(items(formatSessionContext({ ...input, budget: tighter.length - 10 }) as string), [3, 1, 2, 4, 5]);
});

test("file context is injected once per session and again when the knowledge changes", () => {
  const { store, add, recall } = setup();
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
