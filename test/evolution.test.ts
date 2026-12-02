import assert from "node:assert/strict";
import { test } from "node:test";
import type { ExtractedMemory, Extractor, KnowledgeRelation, RelationInput } from "../src/core/capture.ts";
import type { KnowledgeMemory, NewKnowledge } from "../src/core/types.ts";
import { parseRelations } from "../src/extract/schema.ts";
import { buildRelationPrompt } from "../src/extract/prompt.ts";
import { CaptureService } from "../src/pipeline/capture.ts";
import { effectiveRelation, EvolutionService } from "../src/pipeline/evolution.ts";
import type { Comparison } from "../src/pipeline/evolution.ts";
import { RecallService } from "../src/pipeline/recall.ts";
import { LexicalIndex } from "../src/search/lexical.ts";
import { RelateMemoryStore } from "../src/store/relate-store.ts";
import { parseRenames } from "../src/worker/git.ts";

const P = "shop";

/** Answers relation checks from a script, and records what it was asked. */
class ScriptedJudge implements Extractor {
  asked: RelationInput[] = [];
  verdict: (input: RelationInput) => KnowledgeRelation[] = () => [];
  fail = false;
  async extractMemories(): Promise<ExtractedMemory[]> {
    return [];
  }
  async summarize() {
    return null;
  }
  async relateKnowledge(input: RelationInput) {
    this.asked.push(input);
    if (this.fail) throw new Error("model unavailable");
    return this.verdict(input);
  }
}

function setup() {
  let clock = 1_000;
  const store = RelateMemoryStore.open(":memory:", { now: () => (clock += 10) });
  store.startSession({ id: "s1", project: P, host: "claude-code", startedAt: 1 });
  const judge = new ScriptedJudge();
  const recall = new RecallService(store, { lexical: new LexicalIndex() });
  const evolution = new EvolutionService(store, judge, recall, { now: () => 5_000 });
  const place = async (input: Parameters<typeof evolution.place>[0]) => {
    const placed = await evolution.place(input);
    if (placed.stored) recall.index(placed.memory);
    return placed;
  };
  return { store, judge, recall, evolution, place };
}

const k = (statement: string, extra: Partial<NewKnowledge> = {}): NewKnowledge => ({
  type: "knowledge", kind: "decision", project: P, title: statement, narrative: "", statement, ...extra,
});
/** Verdict helper: the same relation for every offered candidate. */
const all = (relation: KnowledgeRelation["relation"], confidence: number, reason = "because") => (input: RelationInput) =>
  input.existing.map((e) => ({ id: e.id, relation, confidence, reason }));

test("an explicit replacement is applied as given and the model is not asked about it", async () => {
  const { store, judge, evolution, recall } = setup();
  const file = "src/deploy.ts";
  const old = (await evolution.place(k("Deploys go out on Fridays", { kind: "convention", appliesTo: { files: [file] } }))).memory;
  recall.index(old);
  const other = (await evolution.place(k("Deploys need a green build", { kind: "convention", appliesTo: { files: [file] } }))).memory;
  recall.index(other);
  judge.asked = [];
  // Whatever the model would say about the others, the replaced item is settled.
  judge.verdict = all("contradicts", 0.9);
  const next = await evolution.place(k("Deploys go out on Tuesdays", { kind: "convention", appliesTo: { files: [file] } }), { replaces: [old.id] });

  assert.deepEqual(judge.asked[0].existing.map((e) => e.id), [other.id]);
  assert.deepEqual(next.actions, [`superseded #${old.id}`, `contradicts #${other.id}`]);
  assert.deepEqual(store.history(old.id).map((h) => [h.knowledge.id, h.knowledge.status, h.supersededBecause]), [
    [old.id, "superseded", "replaced explicitly"],
    [next.memory.id, "active", undefined],
  ]);
  assert.ok(!store.why(next.memory.id)?.evidence.some((e) => e.memory.id === old.id), "no conflict link to the item it replaced");

  // A replacement that turns out to repeat something known makes that known item the successor.
  const friday = (await evolution.place(k("Releases are cut on Fridays", { kind: "convention" }))).memory;
  judge.verdict = (input) => input.existing.filter((e) => e.id === next.memory.id).map((e) => ({ id: e.id, relation: "same", confidence: 0.95, reason: "repeat" }));
  const repeat = await evolution.place(k("We deploy on Tuesdays", { kind: "convention" }), { replaces: [friday.id] });
  assert.equal(repeat.stored, false);
  assert.deepEqual(repeat.actions, [`reinforced #${next.memory.id}`, `superseded #${friday.id}`]);
  assert.equal(store.currentVersion(friday.id)?.id, next.memory.id);
});

test("the first knowledge in a project is stored without asking the model", async () => {
  const { judge, place } = setup();
  const placed = await place(k("Use pnpm", { kind: "convention" }));
  assert.deepEqual([placed.stored, placed.actions, judge.asked.length], [true, [], 0]);
});

test("a repeat strengthens the existing item, adds its scope, and stores nothing new", async () => {
  const { store, judge, place } = setup();
  const first = (await place(k("Always use pnpm, never npm", { kind: "convention" }))).memory;
  judge.verdict = all("same", 0.95);
  const again = await place(k("This project uses pnpm, not npm", { kind: "convention", appliesTo: { files: ["package.json"] } }));

  assert.equal(again.stored, false);
  assert.equal(again.memory.id, first.id);
  assert.deepEqual(again.actions, [`reinforced #${first.id}`]);
  const stored = store.getMemories([first.id])[0] as KnowledgeMemory;
  assert.deepEqual([stored.seenCount, stored.lastSeen], [2, 5_000]);
  assert.equal(store.recentMemories(P, 10).length, 1);
  assert.deepEqual(store.knowledgeForFile(P, "package.json").map((x) => x.knowledge.id), [first.id]);
  // The model saw the candidate found by text similarity.
  assert.deepEqual(judge.asked[0].existing.map((e) => e.id), [first.id]);
  assert.equal(judge.asked[0].incoming.statement, "This project uses pnpm, not npm");
});

test("a changed decision supersedes the old one, which stays in history with the reason", async () => {
  const { store, judge, place } = setup();
  const file = "src/db/client.ts";
  const old = (await place(k("Persist sessions in SQLite", { appliesTo: { files: [file] } }))).memory;
  judge.verdict = all("supersedes", 0.95, "the team moved to Postgres");
  const next = await place(k("Persist sessions in Postgres", { appliesTo: { files: [file] } }));

  assert.deepEqual(next.actions, [`superseded #${old.id}`]);
  assert.deepEqual(store.knowledgeForFile(P, file).map((x) => x.knowledge.statement), ["Persist sessions in Postgres"]);
  assert.equal(store.currentVersion(old.id)?.id, next.memory.id);
  assert.deepEqual(store.history(old.id).map((h) => [h.knowledge.status, h.supersededBecause]), [
    ["superseded", "the team moved to Postgres"],
    ["active", undefined],
  ]);
});

test("an unsure verdict changes nothing: both items stay current", async () => {
  const { store, judge, place } = setup();
  const old = (await place(k("Retries are capped at three"))).memory;
  judge.verdict = all("supersedes", 0.5);
  const next = await place(k("Retries are capped at five"));
  assert.deepEqual(next.actions, []);
  assert.deepEqual(store.activeKnowledge(P, 10).map((x) => x.id).sort(), [old.id, next.memory.id]);
  // Fairly sure it replaces, but not sure enough to retire anything: recorded as a conflict instead.
  judge.verdict = (input) => input.existing.filter((e) => e.id === old.id).map((e) => ({ id: e.id, relation: "supersedes", confidence: 0.75, reason: "newer" }));
  const likely = await place(k("Retries are capped at seven"));
  assert.deepEqual(likely.actions, [`contradicts #${old.id}`]);
  assert.equal((store.getMemories([old.id])[0] as KnowledgeMemory).status, "active");
  // The same holds for a hesitant "same": the new item is kept rather than dropped.
  judge.verdict = all("same", 0.6);
  assert.equal((await place(k("Retries are capped at five attempts"))).stored, true);
});

test("detail and conflict are linked, with confidence and source, and both stay current", async () => {
  const { store, judge, place } = setup();
  const base = (await place(k("Uploads are retried on failure", { kind: "fact" }))).memory;
  judge.verdict = all("refines", 0.8, "adds the backoff schedule");
  const detail = await place(k("Upload retries back off exponentially from 200 ms", { kind: "fact" }));
  assert.deepEqual(detail.actions, [`refines #${base.id}`]);

  judge.verdict = (input) => input.existing.map((e) => ({ id: e.id, relation: e.id === base.id ? "contradicts" : "unrelated", confidence: 0.7, reason: "says the opposite" }));
  const conflict = await place(k("Uploads are never retried", { kind: "fact" }));
  assert.deepEqual(conflict.actions, [`contradicts #${base.id}`]);

  assert.deepEqual(store.why(detail.memory.id)?.evidence.map((e) => [e.type, e.memory.id, e.confidence, e.source]), [["REFINES", base.id, 0.8, "llm"]]);
  assert.deepEqual(store.why(base.id)?.evidence.map((e) => [e.type, e.memory.id]), [["CONTRADICTS", conflict.memory.id]]);
  assert.equal(store.activeKnowledge(P, 10).length, 3);
});

test("if the relation check fails, the knowledge is still stored", async () => {
  const { store, judge, place } = setup();
  await place(k("Feature flags live in flags.yaml"));
  judge.fail = true;
  const placed = await place(k("Feature flags are read from flags.yaml at startup"));
  assert.deepEqual([placed.stored, placed.actions], [true, []]);
  assert.equal(store.activeKnowledge(P, 10).length, 2);
});

test("candidates come from shared scope even when the wording has nothing in common", async () => {
  const { judge, place } = setup();
  const scoped = (await place(k("Totals are memoized", { appliesTo: { files: ["src/cart/total.ts"] } }))).memory;
  const other = (await place(k("Billing rounds half up", { appliesTo: { files: ["src/billing/round.ts"] } }))).memory;
  judge.asked = [];
  await place(k("Never hold derived values across requests", { appliesTo: { files: ["src/cart/total.ts"] } }));
  assert.deepEqual(judge.asked[0].existing.map((e) => e.id), [scoped.id]);
  assert.ok(!judge.asked[0].existing.some((e) => e.id === other.id));
});

test("verdicts about items that were not offered are ignored", () => {
  const raw = {
    relations: [
      { id: 7, relation: "supersedes", confidence: 0.9, reason: "r" },
      { id: 99, relation: "supersedes", confidence: 1, reason: "not offered" },
      { id: 7, relation: "same", confidence: 1, reason: "duplicate verdict" },
      { id: 8, relation: "obliterates", confidence: 1, reason: "unknown relation" },
      { id: 8, relation: "refines", confidence: 7, reason: "confidence out of range" },
      "junk",
    ],
  };
  assert.deepEqual(parseRelations(raw, [7, 8]), [
    { id: 7, relation: "supersedes", confidence: 0.9, reason: "r" },
    { id: 8, relation: "refines", confidence: 1, reason: "confidence out of range" },
  ]);
  assert.deepEqual(parseRelations(null, [7]), []);
});

test("the relation prompt shows the new item, each candidate with its id, and the scope", async () => {
  const { store } = setup();
  const existing = store.addMemory(k("Persist sessions in SQLite", { rationale: "Zero setup." })) as KnowledgeMemory;
  const prompt = buildRelationPrompt({ incoming: { kind: "decision", statement: "Persist sessions in Postgres", appliesTo: ["src/db/client.ts"] }, existing: [existing] });
  assert.match(prompt, /New knowledge:\n\[decision\] Persist sessions in Postgres\nApplies to: src\/db\/client\.ts/);
  assert.match(prompt, new RegExp(`<item id="${existing.id}" kind="decision" recorded="\\d{4}-\\d\\d-\\d\\d">\\nPersist sessions in SQLite\\nRationale: Zero setup\\.\\n</item>`));
});

test("the judge is told the request and how the new item came about; a conflict left open is shown as a dispute", async () => {
  const { store, judge, recall, place } = setup();
  const file = "src/queue.js";
  store.addPrompt({ sessionId: "s1", number: 1, text: "Make retrying jobs give up their slot.", createdAt: 1 });
  const old = (await place(k("A retrying job keeps its concurrency slot", { kind: "gotcha", appliesTo: { files: [file] } }))).memory;
  judge.verdict = all("supersedes", 0.7);
  const next = await place(k("A retrying job releases its slot while it waits", { kind: "fact", narrative: "#run now makes one attempt per slot.", sessionId: "s1", promptNumber: 1, appliesTo: { files: [file] } }));

  assert.equal(judge.asked.at(-1)?.incoming.request, "Make retrying jobs give up their slot.");
  assert.equal(judge.asked.at(-1)?.incoming.narrative, "#run now makes one attempt per slot.");
  assert.match(buildRelationPrompt(judge.asked.at(-1) as RelationInput), /How it was recorded: #run now makes one attempt per slot\.\nThe user request being worked on: Make retrying jobs give up their slot\./);

  // Not sure enough to retire the old item, so both stay current and the old one carries a warning wherever it is shown.
  assert.deepEqual(next.actions, [`contradicts #${old.id}`]);
  assert.deepEqual([...store.disputes([old.id, next.memory.id])], [[old.id, [next.memory.id]]]);
  const warning = new RegExp(`\\[gotcha #${old.id}\\] \\(DISPUTED by #${next.memory.id}: check before relying on it\\) A retrying job keeps`);
  assert.match(recall.fileContext("s2", P, file) as string, warning);
  assert.match(recall.sessionContext(P) as string, warning);

  // Once the disputing item is itself retracted, the warning goes.
  store.retract(next.memory.id, "wrong", 9_000);
  assert.equal(store.disputes([old.id]).size, 0);
});

test("within a session, findings support a later decision and later edits implement it", async () => {
  const { store, place } = setup();
  const file = "src/auth/session.ts";
  const finding = (await place(k("Token refreshes can overlap", { kind: "gotcha", sessionId: "s1", appliesTo: { files: [file] } }))).memory;
  const elsewhere = (await place(k("Invoices round half up", { kind: "fact", sessionId: "s1", appliesTo: { files: ["src/billing.ts"] } }))).memory;
  const decision = await place(k("Serialize token refresh behind a mutex", { sessionId: "s1", appliesTo: { files: [file] } }));
  assert.deepEqual(decision.actions, [`supported by #${finding.id}`]);

  const edit = await place({ type: "event", kind: "bugfix", project: P, title: "Added refresh mutex", narrative: "", sessionId: "s1", files: [{ path: file, mode: "modified" }] });
  assert.deepEqual(edit.actions, [`implements #${decision.memory.id}`]);
  const readOnly = await place({ type: "event", kind: "change", project: P, title: "Reviewed session code", narrative: "", sessionId: "s1", files: [{ path: file, mode: "read" }] });
  assert.deepEqual(readOnly.actions, []);

  const evidence = store.why(decision.memory.id)?.evidence.map((e) => [e.type, e.memory.id, e.confidence, e.source]);
  assert.deepEqual(evidence, [["SUPPORTED_BY", finding.id, 0.4, "heuristic"], ["IMPLEMENTS", edit.memory.id, 0.4, "heuristic"]]);
  assert.ok(!evidence?.some((e) => e[1] === elsewhere.id));
});

test("a symbol named without its file resolves to the one known symbol of that name", async () => {
  const { store, place } = setup();
  await place({ type: "event", kind: "change", project: P, title: "a", narrative: "", entities: [{ kind: "symbol", name: "cartTotal", definedIn: "src/cart/total.ts" }] });
  await place({ type: "event", kind: "change", project: P, title: "b", narrative: "", entities: [{ kind: "symbol", name: "cartTotal" }] });
  assert.deepEqual(store.entitiesIn(P).map((e) => e.key), ["shop:symbol:src/cart/total.ts#cartTotal"]);

  // Two definitions of one name: a bare mention is ambiguous and stays separate.
  await place({ type: "event", kind: "change", project: P, title: "c", narrative: "", entities: [{ kind: "symbol", name: "init", definedIn: "a.ts" }, { kind: "symbol", name: "init", definedIn: "b.ts" }] });
  await place({ type: "event", kind: "change", project: P, title: "d", narrative: "", entities: [{ kind: "symbol", name: "init" }] });
  assert.deepEqual(store.findEntities(P, "symbol", "init").map((e) => e.definedIn), ["a.ts", "b.ts", undefined]);

  // Knowledge scoped to the bare name is found from the defining file.
  const scoped = await place(k("cartTotal must stay pure", { appliesTo: { entities: [{ kind: "symbol", name: "cartTotal" }] } }));
  assert.deepEqual(store.knowledgeForFile(P, "src/cart/total.ts").map((x) => [x.knowledge.id, x.via]), [[scoped.memory.id, "cartTotal"]]);
});

test("knowledge follows a file through renames", () => {
  const { store } = setup();
  const rule = store.addMemory(k("Cache key must include priceVersion", { appliesTo: { files: ["src/cart/total.ts"] } }));
  store.recordRename(P, "src/cart/total.ts", "src/cart/pricing.ts");
  store.recordRename(P, "src/cart/pricing.ts", "src/pricing/cart.ts");
  store.recordRename(P, "src/cart/total.ts", "src/cart/pricing.ts"); // recorded twice: no duplicate edge
  assert.deepEqual(store.knowledgeForFile(P, "src/pricing/cart.ts").map((x) => [x.knowledge.id, x.via]), [[rule.id, "src/cart/total.ts"]]);
  assert.deepEqual(store.knowledgeForFile(P, "src/cart/pricing.ts").map((x) => x.knowledge.id), [rule.id]);
  assert.deepEqual(store.knowledgeInScope(P, { files: ["src/pricing/cart.ts"] }).map((x) => x.id), [rule.id]);
  assert.throws(() => store.recordRename(P, "a.ts", "a.ts"));

  assert.deepEqual(parseRenames("R100\tsrc/a.ts\tsrc/b.ts\nM\tsrc/c.ts\n\nR087\told name.ts\tnew name.ts\nR100\tsame.ts\tsame.ts\nA\tx.ts\n"), [
    { from: "src/a.ts", to: "src/b.ts" },
    { from: "old name.ts", to: "new name.ts" },
  ]);
});

test("capture routes memories through placement: repeats are not indexed, renames are recorded on stop", async () => {
  const { store, judge, evolution, recall } = setup();
  const indexed: number[] = [];
  const renamesAsked: [string, number][] = [];
  judge.extractMemories = async () => [
    { type: "knowledge", kind: "convention", title: "pnpm", narrative: "", facts: [], statement: "Always use pnpm", files: [], entities: [], appliesTo: { files: ["old.ts"], entities: [] } },
  ];
  const capture = new CaptureService(store, judge, {
    batchSize: 1,
    now: () => 9_000,
    place: (memory) => evolution.place(memory),
    onMemoryStored: (memory) => {
      indexed.push(memory.id);
      recall.index(memory);
    },
    detectRenames: (root, since) => {
      renamesAsked.push([root, since]);
      return [{ from: "old.ts", to: "new.ts" }];
    },
  });
  const base = { sessionId: "s1", cwd: "/work/shop", host: "claude-code" };
  capture.toolUse({ ...base, toolName: "Edit", toolInput: {}, toolResponse: "" });
  await capture.idle();
  judge.verdict = all("same", 0.9);
  capture.toolUse({ ...base, toolName: "Edit", toolInput: {}, toolResponse: "" });
  await capture.stop(base);

  assert.equal(indexed.length, 1, "the repeat was not stored or indexed again");
  assert.equal((store.getMemories(indexed)[0] as KnowledgeMemory).seenCount, 2);
  assert.deepEqual(renamesAsked, [["/work/shop", 1]]);
  assert.deepEqual(store.knowledgeForFile(P, "new.ts").map((x) => x.via), ["old.ts"]);
});

test("thresholds: what each verdict is allowed to do at a given confidence", () => {
  assert.equal(effectiveRelation("supersedes", 0.95), "supersedes");
  assert.equal(effectiveRelation("supersedes", 0.8), "supersedes");
  assert.equal(effectiveRelation("supersedes", 0.79), "contradicts");
  // The bars can be given, which is how eval/judge-bench/tune.ts tries others.
  assert.equal(effectiveRelation("supersedes", 0.85, false, { same: 0.8, supersedes: 0.9, refines: 0.6, contradicts: 0.6 }), "contradicts");
  assert.equal(effectiveRelation("supersedes", 0.5), "unrelated");
  assert.equal(effectiveRelation("same", 0.8), "same");
  assert.equal(effectiveRelation("same", 0.79), "unrelated");
  assert.equal(effectiveRelation("refines", 0.6), "refines");
  assert.equal(effectiveRelation("contradicts", 0.59), "unrelated");
  assert.equal(effectiveRelation("unrelated", 1), "unrelated");
});

test("every comparison is reported with how each candidate was found and what the judge said", async () => {
  const store = RelateMemoryStore.open(":memory:");
  store.startSession({ id: "s1", project: P, host: "claude-code", startedAt: 1 });
  const judge = new ScriptedJudge();
  const recall = new RecallService(store, { lexical: new LexicalIndex() });
  const seen: Comparison[] = [];
  const evolution = new EvolutionService(store, judge, recall, { now: () => 5_000, onComparison: (c) => seen.push(c) });
  const place = async (input: NewKnowledge) => {
    const placed = await evolution.place(input);
    if (placed.stored) recall.index(placed.memory);
    return placed.memory;
  };

  const scoped = await place(k("Deploys go out on Fridays", { appliesTo: { files: ["src/deploy.ts"] }, sessionId: "s1" }));
  const alike = await place(k("Deploys need a green build first"));
  judge.verdict = (input) => input.existing.map((e) => ({ id: e.id, relation: e.id === scoped.id ? "supersedes" : "unrelated", confidence: 0.95, reason: "r" }));
  await place(k("Deploys go out on Tuesdays", { appliesTo: { files: ["src/deploy.ts"] }, sessionId: "s1", rationale: "Fridays were risky" }));

  // The first item had nothing to compare with, and that is reported too.
  assert.deepEqual(seen.map((c) => c.candidates.length), [0, 1, 2]);
  const last = seen[2];
  assert.ok(last);
  assert.equal(last.project, P);
  assert.equal(last.incoming.statement, "Deploys go out on Tuesdays");
  assert.equal(last.incoming.rationale, "Fridays were risky");
  assert.deepEqual(last.incoming.appliesTo, ["src/deploy.ts"]);
  assert.deepEqual(last.candidates.map((c) => [c.id, c.via, c.sameSession]), [[scoped.id, "scope", true], [alike.id, "search", false]]);
  assert.deepEqual(last.verdicts, [{ id: scoped.id, relation: "supersedes", confidence: 0.95 }, { id: alike.id, relation: "unrelated", confidence: 0.95 }]);
  assert.equal(last.judgeFailed, false);

  judge.fail = true;
  await place(k("Deploys go out on Wednesdays", { appliesTo: { files: ["src/deploy.ts"] } }));
  assert.equal(seen.at(-1)?.judgeFailed, true);
  assert.deepEqual(seen.at(-1)?.verdicts, []);
});

/** A judge that can take a whole batch, answering each comparison from the same script. */
class BatchJudge extends ScriptedJudge {
  batches: RelationInput[][] = [];
  async relateKnowledgeBatch(inputs: RelationInput[]) {
    this.batches.push(inputs);
    if (this.fail) throw new Error("model unavailable");
    return inputs.map((input) => this.verdict(input));
  }
}

function batchSetup() {
  let clock = 1_000;
  const store = RelateMemoryStore.open(":memory:", { now: () => (clock += 10) });
  store.startSession({ id: "s1", project: P, host: "claude-code", startedAt: 1 });
  const judge = new BatchJudge();
  const seen: Comparison[] = [];
  const evolution = new EvolutionService(store, judge, new RecallService(store, { lexical: new LexicalIndex() }), { now: () => 5_000, onComparison: (c) => seen.push(c) });
  const placed = (result: Awaited<ReturnType<typeof evolution.placeBatch>>[number] | undefined) => {
    assert.ok(result && "placement" in result);
    return result.placement;
  };
  return { store, judge, evolution, seen, placed };
}
const about = (file: string) => ({ appliesTo: { files: [file] } });

test("a batch is judged in one call; a replacement or a conflict is acted on at any confidence, a repeat only when the judge is sure", async () => {
  const { store, judge, evolution, placed } = batchSetup();
  const friday = (await evolution.place(k("Deploys go out on Fridays", about("deploy.ts")))).memory;
  const three = (await evolution.place(k("Retries are capped at three", about("retry.ts")))).memory;
  const pnpm = (await evolution.place(k("Always use pnpm", about("package.json")))).memory;
  const lockfile = (await evolution.place(k("The lockfile is committed", about("pnpm-lock.yaml")))).memory;
  judge.asked = [];
  const answers: Record<string, [KnowledgeRelation["relation"], number]> = {
    "Deploys go out on Tuesdays": ["supersedes", 0.5],
    "Retries are capped at five": ["contradicts", 0.3],
    "pnpm is the package manager": ["same", 0.7],
    "pnpm-lock.yaml is checked in": ["same", 0.9],
  };
  judge.verdict = (input) => input.existing.map((e) => ({ id: e.id, relation: answers[input.incoming.statement]?.[0] ?? "unrelated", confidence: answers[input.incoming.statement]?.[1] ?? 0.9, reason: "r" }));

  const results = await evolution.placeBatch([
    { memory: k("Deploys go out on Tuesdays", about("deploy.ts")) },
    { memory: { type: "event", kind: "change", project: P, title: "Moved the deploy day", narrative: "" } },
    { memory: k("Retries are capped at five", about("retry.ts")) },
    { memory: k("pnpm is the package manager", about("package.json")) },
    { memory: k("pnpm-lock.yaml is checked in", about("pnpm-lock.yaml")) },
    { memory: k("Logs go to stderr", about("log.ts")) },
  ]);

  // One call for the four items that had something to compare with; the event and the item with no candidate were not sent.
  assert.equal(judge.batches.length, 1);
  assert.equal(judge.asked.length, 0);
  assert.deepEqual(judge.batches[0]?.map((input) => [input.incoming.statement, input.existing.map((e) => e.id)]), [
    ["Deploys go out on Tuesdays", [friday.id]],
    ["Retries are capped at five", [three.id]],
    ["pnpm is the package manager", [pnpm.id]],
    ["pnpm-lock.yaml is checked in", [lockfile.id]],
  ]);
  const [tuesday, event, five, manager, checkedIn, logs] = results.map(placed);
  assert.deepEqual(tuesday?.actions, [`superseded #${friday.id}`]);
  assert.equal((store.getMemories([friday.id])[0] as KnowledgeMemory).status, "superseded");
  assert.equal(event?.memory.type, "event");
  assert.deepEqual(five?.actions, [`contradicts #${three.id}`]);
  // A "same" the judge is not sure of keeps the new item.
  assert.deepEqual([manager?.stored, manager?.actions], [true, []]);
  assert.deepEqual([checkedIn?.stored, checkedIn?.memory.id, checkedIn?.actions], [false, lockfile.id, [`reinforced #${lockfile.id}`]]);
  assert.deepEqual([logs?.stored, logs?.actions], [true, []]);
});

test("an earlier item of a batch is compared with a later one that shares its scope, and the verdict lands on the stored memory", async () => {
  const { store, judge, evolution, seen, placed } = batchSetup();
  const old = (await evolution.place(k("The cache is keyed by user id", { ...about("cache.ts"), sessionId: "s1" }))).memory;
  judge.verdict = (input) =>
    input.existing.map((e) => ({ id: e.id, relation: input.incoming.statement.includes("tenant") && e.statement.includes("request path") ? "supersedes" : "unrelated", confidence: 0.6, reason: "changed in this session" }));

  const results = await evolution.placeBatch([
    { memory: k("The cache is keyed by request path", { ...about("cache.ts"), sessionId: "s1" }) },
    { memory: k("Billing rounds half up", { ...about("round.ts"), sessionId: "s1" }) },
    { memory: k("The cache is keyed by tenant and request path", { ...about("cache.ts"), sessionId: "s1" }) },
  ]);
  const [path, rounding, tenant] = results.map(placed);

  const asked = judge.batches[0] ?? [];
  // The item about another file has nothing to be compared with. The third is shown the first, under an id that stands in for it.
  assert.deepEqual(asked.map((input) => input.incoming.statement), ["The cache is keyed by request path", "The cache is keyed by tenant and request path"]);
  const standIn = asked[1]?.existing.find((e) => e.statement === "The cache is keyed by request path");
  assert.ok(standIn && standIn.id > old.id);
  assert.deepEqual(asked[1]?.existing.map((e) => e.statement), ["The cache is keyed by user id", "The cache is keyed by request path"]);
  assert.deepEqual(asked[1]?.sameSession?.sort(), [old.id, standIn.id].sort());

  assert.deepEqual(tenant?.actions, [`superseded #${path?.memory.id}`]);
  assert.equal(store.currentVersion(path?.memory.id as number)?.id, tenant?.memory.id);
  assert.equal(rounding?.stored, true);
  // The comparison is reported with the id the earlier item was stored under, and with how many were judged together.
  const last = seen.at(-1);
  assert.deepEqual(last?.candidates.map((c) => [c.id, c.via, c.sameSession]), [[old.id, "scope", true], [path?.memory.id, "scope", true]]);
  assert.deepEqual(last?.verdicts.map((v) => [v.id, v.relation]), [[old.id, "unrelated"], [path?.memory.id, "supersedes"]]);
  assert.equal(last?.judgedWith, 2);
});

test("in a batch, a repeat of an earlier item strengthens it, and nothing is done to an item an earlier piece retired", async () => {
  const { store, judge, evolution, placed } = batchSetup();
  const old = (await evolution.place(k("Sessions live in SQLite", about("db.ts")))).memory;
  judge.verdict = (input) =>
    input.existing.map((e) => {
      if (input.incoming.statement === "Sessions live in Postgres") return { id: e.id, relation: "supersedes" as const, confidence: 0.9, reason: "moved" };
      // The second piece repeats the first, and is also (wrongly) called a repeat of the item the first one retired.
      return { id: e.id, relation: "same" as const, confidence: e.id === old.id ? 0.99 : 0.9, reason: "says the same" };
    });
  const [first, second] = (await evolution.placeBatch([
    { memory: k("Sessions live in Postgres", about("db.ts")) },
    { memory: k("The session store is Postgres", about("db.ts")) },
  ])).map(placed);

  assert.deepEqual(first?.actions, [`superseded #${old.id}`]);
  assert.deepEqual([second?.stored, second?.memory.id, second?.actions], [false, first?.memory.id, [`reinforced #${first?.memory.id}`]]);
  assert.equal((store.getMemories([old.id])[0] as KnowledgeMemory).seenCount, 1);
  assert.deepEqual(store.activeKnowledge(P, 10).map((x) => x.statement), ["Sessions live in Postgres"]);
});

test("if the batched check fails everything is stored without links; a judge that cannot take a batch is asked item by item", async () => {
  const { store, judge, evolution, seen, placed } = batchSetup();
  await evolution.place(k("Feature flags live in flags.yaml", about("flags.yaml")));
  judge.fail = true;
  const failed = (await evolution.placeBatch([{ memory: k("Flags are read at startup", about("flags.yaml")) }, { memory: k("Flags are cached", about("flags.yaml")) }])).map(placed);
  assert.deepEqual(failed.map((p) => [p.stored, p.actions]), [[true, []], [true, []]]);
  assert.deepEqual(seen.slice(-2).map((c) => c.judgeFailed), [true, true]);
  assert.equal(store.activeKnowledge(P, 10).length, 3);

  const single = setup();
  const base = (await single.place(k("Uploads are retried", about("upload.ts")))).memory;
  single.judge.asked = [];
  // Asked one at a time, the bars are the single judge's: an unsure replacement is only recorded as a conflict.
  single.judge.verdict = all("supersedes", 0.7);
  const results = await single.evolution.placeBatch([{ memory: k("Uploads are never retried", about("upload.ts")) }, { memory: k("Uploads time out after 30 s", about("upload.ts")) }]);
  assert.equal(single.judge.asked.length, 2);
  assert.deepEqual("placement" in (results[0] as object) ? (results[0] as { placement: { actions: string[] } }).placement.actions : [], [`contradicts #${base.id}`]);
});

test("capture hands a whole extraction batch to placement at once, with what extraction said each item replaces", async () => {
  const { store, judge, evolution } = batchSetup();
  const old = (await evolution.place(k("Totals are memoized", { ...about("total.ts"), sessionId: "s1" }))).memory;
  const item = (statement: string, replaces?: number[]): ExtractedMemory => ({
    type: "knowledge", kind: "fact", title: statement, narrative: "", facts: [], statement, files: [], entities: [], appliesTo: { files: ["total.ts"], entities: [] }, ...(replaces ? { replaces } : {}),
  });
  judge.extractMemories = async () => [item("Totals are computed on every request", [old.id]), item("Totals include tax")];
  const batches: number[] = [];
  const indexed: number[] = [];
  const capture = new CaptureService(store, judge, {
    now: () => 9_000,
    placeBatch: (items) => {
      batches.push(items.length);
      return evolution.placeBatch(items);
    },
    onMemoryStored: (memory) => indexed.push(memory.id),
  });
  const base = { sessionId: "s1", cwd: "/work/shop", host: "claude-code" };
  capture.toolUse({ ...base, toolName: "Edit", toolInput: {}, toolResponse: "" });
  await capture.stop(base);

  assert.deepEqual(batches, [2]);
  assert.equal(indexed.length, 2);
  assert.equal((store.getMemories([old.id])[0] as KnowledgeMemory).status, "superseded");
  // What extraction already settled is not put to the judge, for that item or a later one: the second is compared with the first only.
  assert.deepEqual(judge.batches.map((b) => b.map((input) => input.existing.map((e) => e.statement))), [[["Totals are computed on every request"]]]);
});
