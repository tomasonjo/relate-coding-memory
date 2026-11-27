import assert from "node:assert/strict";
import { test } from "node:test";
import type { ExtractedMemory, ExtractionContext, Extractor, SummaryInput, ToolEvent } from "../src/core/capture.ts";
import type { KnowledgeMemory } from "../src/core/types.ts";
import { stripPrivate, stripPrivateDeep } from "../src/core/privacy.ts";
import { parseMemories, parseSummary } from "../src/extract/schema.ts";
import { buildExtractionPrompt } from "../src/extract/prompt.ts";
import { CaptureService } from "../src/pipeline/capture.ts";
import { RelateMemoryStore } from "../src/store/relate-store.ts";

const ROOT = "/work/shop";
const base = { sessionId: "s1", cwd: ROOT, host: "claude-code" };

/** Records what it was asked and replies with scripted memories. */
class FakeExtractor implements Extractor {
  batches: { context: ExtractionContext; events: ToolEvent[] }[] = [];
  summaries: SummaryInput[] = [];
  reply: (events: ToolEvent[]) => ExtractedMemory[] = () => [];
  failNext = false;

  async extractMemories(context: ExtractionContext, events: ToolEvent[]) {
    this.batches.push({ context, events });
    if (this.failNext) {
      this.failNext = false;
      throw new Error("model unavailable");
    }
    return this.reply(events);
  }
  async relateKnowledge() {
    return [];
  }
  async summarize(input: SummaryInput) {
    this.summaries.push(input);
    return { request: input.prompts.join(" / "), learned: "l", completed: `${input.memories.length} memories`, nextSteps: "" };
  }
}

function setup(batchSize = 3) {
  const store = RelateMemoryStore.open(":memory:");
  const extractor = new FakeExtractor();
  const logs: string[] = [];
  const capture = new CaptureService(store, extractor, { batchSize, ignoredToolPrefixes: ["mcp__memory__"], log: (m) => logs.push(m) });
  return { store, extractor, capture, logs };
}

const tool = (toolName: string, n = 0) => ({ ...base, toolName, toolInput: { n }, toolResponse: `out ${n}` });

const gotcha: ExtractedMemory = {
  type: "knowledge",
  kind: "gotcha",
  title: "Cart totals are cached",
  narrative: "Totals are memoized per cart id.",
  facts: ["cache key is cart id"],
  statement: "Cart totals must be invalidated after a price change.",
  files: [{ path: `${ROOT}/src/cart/total.ts`, mode: "modified" }],
  entities: [{ kind: "symbol", name: "cartTotal", definedIn: `${ROOT}/src/cart/total.ts` }],
  appliesTo: { files: ["./src/cart/total.ts"], entities: [] },
};

test("tool calls are extracted in batches and stored against the right prompt and project", async () => {
  const { store, extractor, capture } = setup(3);
  capture.prompt({ ...base, text: "fix cart totals" });
  extractor.reply = () => [gotcha];
  capture.toolUse(tool("Read", 1));
  capture.toolUse(tool("Edit", 2));
  assert.equal(extractor.batches.length, 0, "below the batch size nothing is sent yet");
  capture.toolUse(tool("Bash", 3));
  await capture.idle();

  assert.equal(extractor.batches.length, 1);
  assert.deepEqual(extractor.batches[0].events.map((e) => e.toolName), ["Read", "Edit", "Bash"]);
  // Cut by the batch size rather than by the end of the turn, so it is marked as work in progress.
  assert.deepEqual(extractor.batches[0].context, { project: "shop", projectRoot: ROOT, prompt: "fix cart totals", inProgress: true });

  const [memory] = store.recentMemories("shop", 10) as KnowledgeMemory[];
  assert.equal(memory.statement, "Cart totals must be invalidated after a price change.");
  assert.equal(memory.sessionId, "s1");
  assert.equal(memory.promptNumber, 1);
  // Absolute and ./-prefixed paths from the model both land on the same repo-relative file.
  assert.deepEqual(store.knowledgeForFile("shop", "src/cart/total.ts").map((k) => k.knowledge.id), [memory.id]);
  assert.deepEqual(store.entitiesIn("shop").map((e) => e.key), ["shop:symbol:src/cart/total.ts#cartTotal"]);
  assert.equal(store.why(memory.id)?.prompt?.text, "fix cart totals");
});

test("a new prompt flushes pending calls under the previous prompt", async () => {
  const { store, extractor, capture } = setup(10);
  extractor.reply = (events) => [{ type: "event", kind: "change", title: `did ${events.length}`, narrative: "", facts: [], files: [], entities: [] }];
  capture.prompt({ ...base, text: "first" });
  capture.toolUse(tool("Edit", 1));
  capture.prompt({ ...base, text: "second" });
  capture.toolUse(tool("Edit", 2));
  capture.toolUse(tool("Edit", 3));
  await capture.stop({ ...base });

  assert.deepEqual(extractor.batches.map((b) => [b.context.prompt, b.events.length]), [["first", 1], ["second", 2]]);
  assert.deepEqual(store.sessionMemories("s1").map((m) => [m.title, m.promptNumber]), [["did 1", 1], ["did 2", 2]]);
});

test("noise tools and the plugin's own tools are never sent for extraction", async () => {
  const { extractor, capture } = setup(1);
  capture.toolUse(tool("TodoWrite"));
  capture.toolUse(tool("mcp__memory__search"));
  await capture.idle();
  assert.equal(extractor.batches.length, 0);
  capture.toolUse(tool("Grep"));
  await capture.idle();
  assert.equal(extractor.batches.length, 1);
});

test("a failed extraction drops that batch and the next one still works", async () => {
  const { store, extractor, capture, logs } = setup(1);
  extractor.reply = () => [gotcha];
  extractor.failNext = true;
  capture.toolUse(tool("Edit", 1));
  capture.toolUse(tool("Edit", 2));
  await capture.idle();
  assert.equal(extractor.batches.length, 2);
  assert.equal(store.recentMemories("shop", 10).length, 1);
  assert.ok(logs.includes("extraction failed; batch dropped"));
});

test("stop writes one session note and does not repeat it when nothing changed", async () => {
  const { store, extractor, capture } = setup(10);
  extractor.reply = () => [gotcha];
  capture.prompt({ ...base, text: "fix cart totals" });
  capture.toolUse(tool("Edit", 1));
  await capture.stop({ ...base, lastAssistantMessage: "Done." });
  assert.equal(extractor.summaries.length, 1);
  assert.equal(extractor.summaries[0].lastAssistantMessage, "Done.");
  assert.deepEqual(store.latestSummaries("shop", 5).map((s) => s.completed), ["1 memories"]);

  await capture.stop({ ...base });
  assert.equal(extractor.summaries.length, 1, "an unchanged session is not summarized again");

  capture.prompt({ ...base, text: "also the tax line" });
  await capture.stop({ ...base });
  assert.equal(extractor.summaries.length, 2);
  assert.deepEqual(store.latestSummaries("shop", 5).map((s) => s.request), ["fix cart totals / also the tax line"]);
});

test("a session with no prompt and no memories gets no note; end closes the session", async () => {
  const { store, extractor, capture } = setup();
  capture.sessionStart(base);
  await capture.stop({ ...base });
  assert.equal(extractor.summaries.length, 0);
  await capture.end({ sessionId: "s1" });
  assert.ok(store.getSession("s1")?.endedAt !== undefined);
  await capture.end({ sessionId: "never-seen" });
});

test("after a restart, a known session continues its prompt numbering", async () => {
  const { store, extractor } = setup();
  const first = new CaptureService(store, extractor);
  first.prompt({ ...base, text: "one" });
  first.prompt({ ...base, text: "two" });
  // A fresh service over the same store stands in for a restarted worker.
  const second = new CaptureService(store, extractor);
  second.prompt({ ...base, text: "three" });
  assert.deepEqual(store.sessionPrompts("s1").map((p) => [p.number, p.text]), [[1, "one"], [2, "two"], [3, "three"]]);
});

test("model output is validated item by item", () => {
  const parsed = parseMemories({
    memories: [
      { type: "event", kind: "bugfix", title: " Fixed it ", narrative: "n", facts: ["a", 3, ""], files: [{ path: "a.ts", mode: "weird" }, { mode: "read" }], entities: [{ kind: "symbol", name: "f" }, { kind: "planet", name: "x" }] },
      { type: "knowledge", kind: "decision", title: "No statement", narrative: "" },
      { type: "knowledge", kind: "bugfix", title: "Kind from the wrong family", statement: "s" },
      { type: "event", kind: "change", title: "" },
      "garbage",
      { type: "knowledge", kind: "convention", title: "Use pnpm", narrative: "", statement: "Always use pnpm.", applies_to_files: ["package.json"] },
    ],
  });
  assert.deepEqual(parsed.map((m) => m.title), ["Fixed it", "Use pnpm"]);
  assert.deepEqual(parsed[0].facts, ["a"]);
  assert.deepEqual(parsed[0].files, [{ path: "a.ts", mode: "read" }]);
  assert.deepEqual(parsed[0].entities, [{ kind: "symbol", name: "f" }]);
  assert.deepEqual(parsed[1].type === "knowledge" && parsed[1].appliesTo, { files: ["package.json"], entities: [] });
  // Replacement ids are honoured only for knowledge that was shown.
  const replacing = { type: "knowledge", kind: "fact", title: "t", narrative: "", statement: "s", replaces: [7, 7, 99, "8"] };
  assert.deepEqual((parseMemories({ memories: [replacing] }, [7, 8])[0] as { replaces?: number[] }).replaces, [7]);
  assert.equal((parseMemories({ memories: [replacing] })[0] as { replaces?: number[] }).replaces, undefined);
  assert.deepEqual(parseMemories(null), []);
  assert.deepEqual(parseMemories({ memories: "no" }), []);

  assert.equal(parseSummary({ skip: true, request: "r" }), null);
  assert.equal(parseSummary({ skip: false, request: "", learned: "", completed: "", next_steps: "x" }), null);
  assert.deepEqual(parseSummary({ skip: false, request: "r", learned: "l", completed: "c", next_steps: "n" }), { request: "r", learned: "l", completed: "c", nextSteps: "n" });
});

test("the extraction prompt marks truncation and failed calls", () => {
  const prompt = buildExtractionPrompt({ project: "shop", prompt: "do it" }, [
    { sessionId: "s", toolName: "Bash", input: { command: "ls" }, output: "x".repeat(7000), isError: true, at: 1 },
  ]);
  assert.match(prompt, /tool="Bash" failed="true"/);
  assert.match(prompt, /x{3600} \[truncated 1000 chars\] x{2400}\n<\/result>/);
  assert.match(prompt, /<input>\ncommand: ls\n<\/input>/);
  assert.doesNotMatch(prompt, /Already recorded|closing message/);
});

test("the extraction prompt shows code as written, what is already recorded, and the agent's closing message", () => {
  const prompt = buildExtractionPrompt(
    { project: "shop", prompt: "use pnpm from now on", agentMessage: "Understood, pnpm it is.", alreadyRecorded: [{ id: 7, line: "[fact] Totals are cached per cart" }, { line: "[bugfix] Rounding in totals" }] },
    [{ sessionId: "s", toolName: "Edit", input: { file_path: "/w/a.ts", old_string: "a\nb", new_string: "c", replace_all: false }, output: "File updated.", isError: false, at: 1 }],
  );
  // Multi-line strings keep their line breaks instead of arriving JSON-escaped.
  assert.match(prompt, /file_path: \/w\/a\.ts\nold_string:\na\nb\nnew_string: c\nreplace_all: false/);
  assert.match(prompt, /Already recorded in this session \(do not repeat\):\n- #7 \[fact\] Totals are cached per cart\n- \[bugfix\] Rounding in totals/);
  assert.doesNotMatch(prompt, /Current knowledge about the files involved/);
  assert.match(
    buildExtractionPrompt({ project: "shop", known: [{ id: 11, kind: "gotcha", statement: "package.json has no bin field." }] }, []),
    /Current knowledge about the files involved, from earlier sessions:\n- #11 \[gotcha\] package\.json has no bin field\./,
  );
  assert.match(prompt, /<agent_message>\nUnderstood, pnpm it is\.\n<\/agent_message>/);

  const talk = buildExtractionPrompt({ project: "shop", prompt: "use pnpm from now on", agentMessage: "ok" }, []);
  assert.match(talk, /Tool calls: none in this turn\./);
  assert.doesNotMatch(talk, /still working/);
  assert.match(buildExtractionPrompt({ project: "shop", inProgress: true }, [{ sessionId: "s", toolName: "Read", input: {}, output: "", isError: false, at: 1 }]), /still working on this request/);
});

test("a turn is extracted once at its end unless it grows past the batch limits", async () => {
  const { extractor, capture } = setup(50);
  capture.prompt({ ...base, text: "fix cart totals" });
  for (let n = 0; n < 12; n++) capture.toolUse(tool("Read", n));
  await capture.idle();
  assert.equal(extractor.batches.length, 0);
  await capture.stop({ ...base, lastAssistantMessage: "Done." });
  assert.deepEqual(extractor.batches.map((b) => [b.events.length, b.context.inProgress]), [[12, undefined]]);

  // Size counts too: a few very large results are cut into a batch of their own.
  const big = new CaptureService(RelateMemoryStore.open(":memory:"), extractor, { batchSize: 50, batchChars: 15_000 });
  for (let n = 0; n < 3; n++) big.toolUse({ ...base, toolName: "Read", toolInput: { n }, toolResponse: "x".repeat(50_000) });
  await big.idle();
  assert.deepEqual(extractor.batches.slice(1).map((b) => [b.events.length, b.context.inProgress]), [[2, true]]);
});

test("extraction is shown what is known about the touched files, and what it says was replaced is retired", async () => {
  const { store, extractor, capture } = setup(10);
  store.upsertProject({ key: "shop", name: "shop", root: ROOT });
  const old = store.addMemory({ type: "knowledge", kind: "gotcha", project: "shop", title: "t", narrative: "", statement: "package.json has no bin field.", appliesTo: { files: ["package.json"] } });
  const other = store.addMemory({ type: "knowledge", kind: "fact", project: "shop", title: "t", narrative: "", statement: "Billing rounds half up.", appliesTo: { files: ["src/billing.ts"] } });
  extractor.reply = () => [{ ...gotcha, kind: "fact", statement: "package.json exposes the CLI as the shop command.", appliesTo: { files: ["package.json"], entities: [] }, replaces: [old.id] }];
  capture.prompt({ ...base, text: "make the CLI installable" });
  capture.toolUse({ ...base, toolName: "Bash", toolInput: { command: "cat package.json" }, toolResponse: "{}" });
  capture.toolUse({ ...base, toolName: "Edit", toolInput: { file_path: `${ROOT}/package.json`, old_string: "a", new_string: "b" }, toolResponse: "File updated." });
  await capture.stop({ ...base, lastAssistantMessage: "Done." });

  // Only knowledge about files this stretch touched is shown.
  assert.deepEqual(extractor.batches[0].context.known, [{ id: old.id, kind: "gotcha", statement: "package.json has no bin field." }]);
  assert.deepEqual(store.history(old.id).map((h) => [h.knowledge.status, h.knowledge.statement, h.supersededBecause]), [
    ["superseded", "package.json has no bin field.", "changed by the work of the session that recorded this"],
    ["active", "package.json exposes the CLI as the shop command.", undefined],
  ]);
  assert.equal((store.getMemories([other.id])[0] as KnowledgeMemory).status, "active");
});

test("a turn of conversation alone is extracted once, with the agent's reply", async () => {
  const { store, extractor, capture } = setup(10);
  extractor.reply = (events) => (events.length === 0 ? [{ ...gotcha, kind: "convention", title: "pnpm only", statement: "Always use pnpm, never npm.", files: [], entities: [], appliesTo: { files: [], entities: [] } }] : []);
  capture.prompt({ ...base, text: "From now on we always use pnpm here, never npm." });
  await capture.stop({ ...base, lastAssistantMessage: "Understood." });
  assert.equal(extractor.batches.length, 1);
  assert.deepEqual(extractor.batches[0].events, []);
  assert.equal(extractor.batches[0].context.agentMessage, "Understood.");
  assert.deepEqual((store.activeKnowledge("shop", 5)).map((k) => k.statement), ["Always use pnpm, never npm."]);

  // Stop firing again for the same prompt does not extract it again; neither does a reply too short to hold anything.
  await capture.stop({ ...base, lastAssistantMessage: "Understood." });
  capture.prompt({ ...base, text: "yes" });
  await capture.stop({ ...base, lastAssistantMessage: "Done." });
  assert.equal(extractor.batches.length, 1);

  // Without a closing message there was no finished turn to read (for example a flush caused by the next prompt).
  capture.prompt({ ...base, text: "another long enough request without tools" });
  capture.prompt({ ...base, text: "and one more request that is long enough" });
  await capture.idle();
  assert.equal(extractor.batches.length, 1);
});

test("later batches are told what the session already recorded, and the last one gets the closing message", async () => {
  const { extractor, capture } = setup(2);
  extractor.reply = () => [gotcha];
  capture.prompt({ ...base, text: "fix cart totals" });
  capture.toolUse(tool("Read", 1));
  capture.toolUse(tool("Edit", 2));
  capture.toolUse(tool("Bash", 3));
  await capture.stop({ ...base, lastAssistantMessage: "Fixed: the cache key now includes the price version." });
  assert.equal(extractor.batches.length, 2);
  assert.equal(extractor.batches[0].context.alreadyRecorded, undefined);
  assert.equal(extractor.batches[0].context.agentMessage, undefined);
  assert.deepEqual([extractor.batches[0].context.inProgress, extractor.batches[1].context.inProgress], [true, undefined]);
  assert.deepEqual(extractor.batches[1].context.alreadyRecorded, [{ id: 1, line: "[gotcha] Cart totals must be invalidated after a price change." }]);
  assert.match(extractor.batches[1].context.agentMessage ?? "", /price version/);
});

test("private blocks are removed, and an unclosed tag hides the rest", () => {
  assert.equal(stripPrivate("key is <private>hunter2</private> ok"), "key is [private] ok");
  assert.equal(stripPrivate("a <PRIVATE>x</PRIVATE> b <private>y\nz</private> c"), "a [private] b [private] c");
  assert.equal(stripPrivate("visible <private>never closed"), "visible [private]");
  assert.deepEqual(stripPrivateDeep({ a: ["<private>s</private>", 1], b: { c: "ok" } }), { a: ["[private]", 1], b: { c: "ok" } });
});
