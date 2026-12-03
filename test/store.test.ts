import assert from "node:assert/strict";
import { test } from "node:test";
import { MemoryStoreError } from "../src/core/store.ts";
import type { KnowledgeMemory, NewKnowledge } from "../src/core/types.ts";
import { RelateMemoryStore, SCHEMA_VERSION } from "../src/store/relate-store.ts";

const PROJECT = "demo";
const SESSION = "s1";

function open() {
  let clock = 1_000;
  const store = RelateMemoryStore.open(":memory:", { now: () => (clock += 10) });
  store.startSession({ id: SESSION, project: PROJECT, host: "claude-code", startedAt: 1 });
  return store;
}

function decision(statement: string, extra: Partial<NewKnowledge> = {}): NewKnowledge {
  return { type: "knowledge", kind: "decision", project: PROJECT, title: statement, narrative: "", statement, ...extra };
}

function fact(statement: string, extra: Partial<NewKnowledge> = {}): NewKnowledge {
  return decision(statement, { kind: "fact", ...extra });
}

function isInvalid(err: unknown) {
  return err instanceof MemoryStoreError && err.code === "invalid";
}
function isNotFound(err: unknown) {
  return err instanceof MemoryStoreError && err.code === "not_found";
}

test("bootstrap is idempotent and records the schema version", () => {
  const store = open();
  assert.equal(store.schemaVersion(), SCHEMA_VERSION);
  // A second session start for the same id must not fail or duplicate.
  store.startSession({ id: SESSION, project: PROJECT, host: "claude-code", startedAt: 99 });
  store.endSession(SESSION, 500);
  assert.throws(() => store.endSession("nope", 1), isNotFound);
});

test("a memory round-trips with its session, prompt, files and entities", () => {
  const store = open();
  store.addPrompt({ sessionId: SESSION, number: 1, text: "fix the login bug", createdAt: 5 });
  const event = store.addMemory({
    type: "knowledge",
    kind: "procedure",
    project: PROJECT,
    title: "Running the auth tests",
    statement: "Run the auth tests with: node --test test/auth",
    narrative: "Two refreshes could overlap.",
    facts: ["refresh is now serialized"],
    sessionId: SESSION,
    promptNumber: 1,
    files: [
      { path: "src/auth/session.ts", mode: "read" },
      { path: "src/auth/session.ts", mode: "modified" },
      { path: "src/auth/token.ts", mode: "read" },
    ],
    entities: [
      { kind: "symbol", name: "refreshToken", definedIn: "src/auth/token.ts" },
      { kind: "dependency", name: "Jose" },
    ],
  });
  assert.equal(event.id, 1);
  assert.equal(event.kind, "procedure");
  assert.deepEqual(event.facts, ["refresh is now serialized"]);
  assert.equal(event.sessionId, SESSION);
  assert.equal(event.promptNumber, 1);

  const why = store.why(event.id);
  assert.ok(why);
  assert.equal(why.prompt?.text, "fix the login bug");
  // Read and modified on one file collapse to a single "modified" edge.
  assert.deepEqual(why.files, [
    { path: "src/auth/session.ts", mode: "modified" },
    { path: "src/auth/token.ts", mode: "read" },
  ]);
  assert.deepEqual(
    why.entities.map((e) => e.key),
    ["demo:dependency:jose", "demo:symbol:src/auth/token.ts#refreshToken"],
  );
});

test("ids increase and getMemories keeps the requested order and skips unknown ids", () => {
  const store = open();
  const a = store.addMemory(fact("a"));
  const b = store.addMemory(decision("b"));
  assert.deepEqual([a.id, b.id], [1, 2]);
  assert.deepEqual(store.getMemories([2, 999, 1]).map((m) => m.title), ["b", "a"]);
  assert.deepEqual(store.getMemories([]), []);
});

test("invalid memories are rejected and leave nothing behind", () => {
  const store = open();
  assert.throws(() => store.addMemory(decision("x", { kind: "nonsense" as never })), isInvalid);
  // What a session did is not a memory any more.
  assert.throws(() => store.addMemory({ ...decision("x"), type: "event", kind: "bugfix" } as never), isInvalid);
  assert.throws(() => store.addMemory(decision("  ")), isInvalid);
  // Unknown session: the whole write rolls back, including the id it took.
  assert.throws(() => store.addMemory(decision("orphan", { sessionId: "missing" })), isNotFound);
  assert.equal(store.recentMemories(PROJECT, 10).length, 0);
  assert.equal(store.addMemory(decision("first real one")).id, 1);
});

test("knowledge is found through the files and entities it applies to", () => {
  const store = open();
  const direct = store.addMemory(decision("Sessions expire after 1h", { appliesTo: { files: ["src/auth/session.ts"] } }));
  const viaSymbol = store.addMemory(
    decision("refreshToken must be idempotent", {
      kind: "gotcha",
      appliesTo: { entities: [{ kind: "symbol", name: "refreshToken", definedIn: "src/auth/session.ts" }] },
    }),
  );
  store.addMemory(decision("Unrelated", { appliesTo: { files: ["src/billing/invoice.ts"] } }));

  const found = store.knowledgeForFile(PROJECT, "src/auth/session.ts");
  assert.deepEqual(found.map((f) => [f.knowledge.id, f.via]), [
    [viaSymbol.id, "refreshToken"],
    [direct.id, "src/auth/session.ts"],
  ]);
  assert.deepEqual(store.knowledgeForFile(PROJECT, "src/nothing.ts"), []);
  // Same path in another project is a different file.
  assert.deepEqual(store.knowledgeForFile("other", "src/auth/session.ts"), []);
});

test("superseding makes the newer decision current and keeps the older one, labelled", () => {
  const store = open();
  const file = "src/db/client.ts";
  const v1 = store.addMemory(decision("Use SQLite", { appliesTo: { files: [file] } }));
  const v2 = store.addMemory(decision("Use Postgres", { appliesTo: { files: [file] } }));
  const v3 = store.addMemory(decision("Use RelateDB", { appliesTo: { files: [file] } }));
  store.supersede(v2.id, v1.id, { confidence: 0.9, source: "llm", reason: "needed concurrency" });
  store.supersede(v3.id, v2.id, { confidence: 0.8, source: "llm", reason: "needed a graph" });

  assert.deepEqual(store.knowledgeForFile(PROJECT, file).map((f) => f.knowledge.statement), ["Use RelateDB"]);
  assert.deepEqual(store.activeKnowledge(PROJECT, 10).map((k) => k.id), [v3.id]);
  for (const id of [v1.id, v2.id, v3.id]) assert.equal(store.currentVersion(id)?.id, v3.id);

  const history = store.history(v2.id);
  assert.deepEqual(history.map((h) => [h.knowledge.statement, h.knowledge.status, h.supersededBecause]), [
    ["Use SQLite", "superseded", "needed concurrency"],
    ["Use Postgres", "superseded", "needed a graph"],
    ["Use RelateDB", "active", undefined],
  ]);
  const old = store.getMemories([v1.id])[0] as KnowledgeMemory;
  assert.ok(old.validTo !== undefined && old.validTo > old.validFrom);
});

test("supersession rules: same project, active target, no self", () => {
  const store = open();
  const a = store.addMemory(decision("a"));
  const b = store.addMemory(decision("b"));
  const c = store.addMemory(decision("c"));
  const foreign = store.addMemory(decision("x", { project: "other" }));
  const meta = { confidence: 1, source: "user" as const };

  assert.throws(() => store.supersede(a.id, a.id, meta), isInvalid);
  assert.throws(() => store.supersede(a.id, foreign.id, meta), isInvalid);
  assert.throws(() => store.supersede(a.id, 999, meta), isNotFound);
  store.supersede(b.id, a.id, meta);
  // a is no longer active: it can neither be superseded again (fork) nor supersede (cycle).
  assert.throws(() => store.supersede(c.id, a.id, meta), isInvalid);
  assert.throws(() => store.supersede(a.id, b.id, meta), isInvalid);
});

test("reinforcing counts a repeat sighting instead of storing a duplicate", () => {
  const store = open();
  const k = store.addMemory(decision("Always use pnpm", { kind: "convention" })) as KnowledgeMemory;
  assert.equal(k.seenCount, 1);
  const again = store.reinforce(k.id, 9_999);
  assert.equal(again.seenCount, 2);
  assert.equal(again.lastSeen, 9_999);
  assert.equal(store.recentMemories(PROJECT, 10).length, 1);
});

test("retracted knowledge stops being current but stays readable", () => {
  const store = open();
  const file = "src/cache.ts";
  const k = store.addMemory(decision("Cache TTL is 5 minutes", { kind: "fact", appliesTo: { files: [file] } }));
  store.retract(k.id, "was never true", 7_000);
  assert.deepEqual(store.knowledgeForFile(PROJECT, file), []);
  assert.equal(store.currentVersion(k.id), undefined);
  const stored = store.getMemories([k.id])[0] as KnowledgeMemory;
  assert.equal(stored.status, "retracted");
  assert.equal(stored.validTo, 7_000);
  assert.throws(() => store.retract(k.id, "again", 8_000), isInvalid);
});

test("evidence links are directional, deduplicated and show up in why()", () => {
  const store = open();
  const k = store.addMemory(decision("Serialize token refresh"));
  const finding = store.addMemory({ type: "knowledge", kind: "fact", project: PROJECT, title: "Refreshes overlap", narrative: "", statement: "Refreshes overlap" });
  const detail = store.addMemory(fact("The mutex is per session"));
  const objection = store.addMemory({ ...fact("The mutex deadlocks under load"), kind: "gotcha" });

  store.linkEvidence(k.id, "SUPPORTED_BY", finding.id, { confidence: 0.5, source: "heuristic" });
  store.linkEvidence(k.id, "SUPPORTED_BY", finding.id, { confidence: 0.9, source: "llm" });
  store.linkEvidence(k.id, "REFINES", detail.id, { confidence: 0.7, source: "llm" });
  store.linkEvidence(objection.id, "CONTRADICTS", k.id, { confidence: 0.6, source: "llm" });

  const evidence = store.why(k.id)!.evidence.map((e) => [e.type, e.memory.id, e.confidence, e.source]);
  assert.deepEqual(evidence, [
    ["SUPPORTED_BY", finding.id, 0.9, "llm"],
    ["CONTRADICTS", objection.id, 0.6, "llm"],
    ["REFINES", detail.id, 0.7, "llm"],
  ]);
  assert.throws(() => store.linkEvidence(k.id, "IMPLEMENTS" as never, finding.id, { confidence: 1, source: "user" }), isInvalid);
  assert.throws(() => store.linkEvidence(k.id, "SUPPORTED_BY", k.id, { confidence: 1, source: "user" }), isInvalid);
  assert.throws(() => store.linkEvidence(k.id, "SUPPORTED_BY", 999, { confidence: 1, source: "user" }), isNotFound);
  assert.equal(store.why(999), undefined);
});

test("recent memories and entities are scoped to a project", () => {
  const store = open();
  store.startSession({ id: "s2", project: "other", host: "claude-code", startedAt: 2 });
  store.addMemory(fact("old", { createdAt: 100 }));
  store.addMemory(fact("new", { createdAt: 200, entities: [{ kind: "config", name: "MAX_RETRIES" }] }));
  store.addMemory(fact("elsewhere", { project: "other", createdAt: 300 }));
  assert.deepEqual(store.recentMemories(PROJECT, 5).map((m) => m.title), ["new", "old"]);
  assert.deepEqual(store.recentMemories(PROJECT, 1).map((m) => m.title), ["new"]);

  assert.deepEqual(store.entitiesIn(PROJECT).map((e) => e.name), ["MAX_RETRIES"]);
  assert.deepEqual(store.entitiesIn("other"), []);
});

test("an export loads into an empty store with everything intact, and ids continue", () => {
  const source = open();
  source.addPrompt({ sessionId: SESSION, number: 1, text: "pick a database", createdAt: 5 });
  const file = "src/db/client.ts";
  const finding = source.addMemory({ type: "knowledge", kind: "fact", project: PROJECT, title: "Writes contend", narrative: "n", facts: ["a", "b"], statement: "Writes contend under load", sessionId: SESSION, promptNumber: 1 });
  const v1 = source.addMemory(decision("Use SQLite", { appliesTo: { files: [file], entities: [{ kind: "dependency", name: "sqlite" }] } }));
  const v2 = source.addMemory(decision("Use Postgres", { rationale: "Concurrency.", appliesTo: { files: [file] } }));
  source.supersede(v2.id, v1.id, { confidence: 0.9, source: "llm", reason: "needed concurrency" });
  source.linkEvidence(v2.id, "SUPPORTED_BY", finding.id, { confidence: 0.4, source: "heuristic" });
  source.addMemory({ ...fact("The client is created once"), kind: "environment", files: [{ path: file, mode: "modified" }] });
  source.recordRename(PROJECT, file, "src/db/pg.ts");
  source.reinforce(v2.id, 9_999);

  const lines: string[] = [];
  const exported = source.exportGraph((line) => lines.push(line));
  assert.equal(lines.length, 1 + exported.nodes + exported.relationships);
  assert.equal(JSON.parse(lines[0]).format, "relate-memory-export");

  const target = RelateMemoryStore.open(":memory:");
  const imported = target.importGraph(lines);
  assert.deepEqual(imported, exported);
  assert.deepEqual(target.stats(), source.stats());
  assert.deepEqual(target.getMemories([finding.id, v1.id, v2.id]), source.getMemories([finding.id, v1.id, v2.id]));
  assert.deepEqual(target.history(v1.id), source.history(v1.id));
  assert.deepEqual(target.why(v2.id), source.why(v2.id));
  assert.deepEqual(target.knowledgeForFile(PROJECT, "src/db/pg.ts"), source.knowledgeForFile(PROJECT, "src/db/pg.ts"));
  assert.deepEqual(target.sessionPrompts(SESSION), source.sessionPrompts(SESSION));
  // The id counter came across: the next memory does not collide.
  assert.equal(target.addMemory(decision("Next")).id, source.addMemory(decision("Next")).id);
  // No import scaffolding is left behind: a second export has the same shape.
  const again: string[] = [];
  assert.deepEqual(target.exportGraph((l) => again.push(l)).nodes, source.exportGraph(() => {}).nodes);
  assert.ok(!again.some((l) => l.includes("import_id") || l.includes("ImportTmp")));
});

test("import refuses a non-empty store, a foreign file and unsafe labels", () => {
  const source = open();
  source.addMemory(decision("x"));
  const lines: string[] = [];
  source.exportGraph((l) => lines.push(l));

  assert.throws(() => source.importGraph(lines), isInvalid, "the store already holds memories");
  const empty = () => RelateMemoryStore.open(":memory:");
  assert.throws(() => empty().importGraph(['{"t":"node","id":"1","labels":["Memory"],"props":{}}']), isInvalid, "no header");
  assert.throws(() => empty().importGraph(['{"t":"header","format":"something-else"}']), isInvalid);
  assert.throws(() => empty().importGraph([lines[0].replace(`"schema":${SCHEMA_VERSION}`, '"schema":99')]), isInvalid);
  const evilLabel = '{"t":"node","id":"1","labels":["Memory) DETACH DELETE n //"],"props":{}}';
  const guarded = empty();
  assert.throws(() => guarded.importGraph([lines[0], evilLabel]), isInvalid);
  assert.throws(() => empty().importGraph([lines[0], '{"t":"rel","type":"X]->() DELETE r //","from":"1","to":"2","props":{}}']), isInvalid);
  assert.equal(guarded.stats().memories, 0);
});

test("an export from before memory was knowledge only loads with its events set aside", () => {
  // What a store of schema 1 exported: one piece of knowledge, one event, a session note, and the links between them.
  const lines = [
    '{"t":"header","format":"relate-memory-export","version":1,"schema":1,"exported_at":1}',
    '{"t":"node","id":"m","labels":["Meta"],"props":{"key":"schema_version","value":1}}',
    '{"t":"node","id":"q","labels":["Meta"],"props":{"key":"memory_seq","value":2}}',
    '{"t":"node","id":"p","labels":["Project"],"props":{"key":"demo","name":"demo"}}',
    '{"t":"node","id":"s","labels":["Session"],"props":{"id":"s1","project":"demo","host":"claude-code","started_at":1}}',
    '{"t":"node","id":"k","labels":["Memory","Knowledge"],"props":{"id":1,"project":"demo","kind":"decision","title":"Use Postgres","narrative":"","facts":[],"created_at":5,"statement":"Use Postgres","status":"active","valid_from":5,"seen_count":1,"last_seen":5,"session_id":"s1"}}',
    '{"t":"node","id":"e","labels":["Memory","Event"],"props":{"id":2,"project":"demo","kind":"bugfix","title":"Moved the client","narrative":"","facts":[],"created_at":6,"verified":"yes","session_id":"s1"}}',
    '{"t":"node","id":"n","labels":["Summary"],"props":{"session_id":"s1","project":"demo","request":"r","learned":"l","completed":"c","next_steps":"","created_at":7}}',
    '{"t":"rel","type":"IN_SESSION","from":"k","to":"s","props":{}}',
    '{"t":"rel","type":"IN_SESSION","from":"e","to":"s","props":{}}',
    '{"t":"rel","type":"IMPLEMENTS","from":"e","to":"k","props":{"confidence":0.4,"source":"heuristic"}}',
    '{"t":"rel","type":"SUMMARIZES","from":"n","to":"s","props":{}}',
  ];
  const store = RelateMemoryStore.open(":memory:");
  store.importGraph(lines);
  assert.equal(store.schemaVersion(), SCHEMA_VERSION);
  assert.equal(store.stats().memories, 1);
  assert.deepEqual(store.listMemories(0, 10).map((m) => m.statement), ["Use Postgres"]);
  assert.deepEqual(store.sessionMemories("s1").map((m) => m.id), [1]);
  assert.deepEqual(store.getMemories([1, 2]).map((m) => m.id), [1]);
  assert.deepEqual(store.why(1)?.evidence, []);
  // Nothing was deleted: the event and the note are still in the graph, and a later export carries them.
  const again: string[] = [];
  store.exportGraph((line) => again.push(line));
  assert.ok(again.some((line) => line.includes("Moved the client")) && again.some((line) => line.includes('"Summary"')));
  // Ids go on from where the old store stopped, past the event's.
  assert.equal(store.addMemory(decision("Next")).id, 3);
});

test("a project is recorded unless switched off, and recording it again keeps the switch", () => {
  const store = RelateMemoryStore.open(":memory:");
  assert.equal(store.projectMemory("shop"), "on");
  store.setProjectMemory("notes", "off");
  assert.deepEqual([store.projectMemory("notes"), store.projectMemory("shop")], ["off", "on"]);
  store.upsertProject({ key: "notes", name: "notes", root: "/work/notes" });
  assert.equal(store.projectMemory("notes"), "off");
  store.setProjectMemory("notes", "on");
  assert.equal(store.projectMemory("notes"), "on");
});

test("an evaluation store can leave out the links to entities, or to files", () => {
  const item = (store: RelateMemoryStore) =>
    store.addMemory(
      decision("Coupons are applied before tax", {
        files: [{ path: "src/cart.ts", mode: "modified" }],
        entities: [{ kind: "symbol", name: "applyCoupon", definedIn: "src/coupons.ts" }],
        appliesTo: { files: ["src/cart.ts"], entities: [{ kind: "symbol", name: "applyCoupon", definedIn: "src/coupons.ts" }, { kind: "command", name: "npm test" }] },
      }),
    ).id;
  const open = (links: "all" | "no-entities" | "no-files") => {
    const store = RelateMemoryStore.open(":memory:", { links });
    store.startSession({ id: SESSION, project: PROJECT, host: "claude-code", startedAt: 1 });
    return store;
  };
  const seen = (store: RelateMemoryStore, id: number) => ({
    cart: store.knowledgeForFile(PROJECT, "src/cart.ts").some((k) => k.knowledge.id === id),
    // Reached through the symbol, which is defined in this file.
    coupons: store.knowledgeForFile(PROJECT, "src/coupons.ts").some((k) => k.knowledge.id === id),
    command: store.knowledgeForEntities(PROJECT, [{ kind: "command", name: "npm test" }]).some((k) => k.knowledge.id === id),
  });

  const all = open("all");
  assert.deepEqual(seen(all, item(all)), { cart: true, coupons: true, command: true });

  const noEntities = open("no-entities");
  const a = item(noEntities);
  assert.deepEqual(seen(noEntities, a), { cart: true, coupons: false, command: false });
  noEntities.addScope(a, { entities: [{ kind: "command", name: "npm test" }] });
  assert.equal(seen(noEntities, a).command, false);

  const noFiles = open("no-files");
  const b = item(noFiles);
  assert.deepEqual(seen(noFiles, b), { cart: false, coupons: true, command: true });
  noFiles.addScope(b, { files: ["src/cart.ts"] });
  assert.equal(seen(noFiles, b).cart, false);
  assert.deepEqual(noFiles.touchedFiles([b]).get(b) ?? [], []);
});
