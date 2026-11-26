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
  assert.deepEqual(extractor.batches[0].context, { project: "shop", projectRoot: ROOT, prompt: "fix cart totals" });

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
  assert.match(prompt, /\[truncated 1000 chars\]/);
  assert.match(prompt, /\{"command":"ls"\}/);
});

test("private blocks are removed, and an unclosed tag hides the rest", () => {
  assert.equal(stripPrivate("key is <private>hunter2</private> ok"), "key is [private] ok");
  assert.equal(stripPrivate("a <PRIVATE>x</PRIVATE> b <private>y\nz</private> c"), "a [private] b [private] c");
  assert.equal(stripPrivate("visible <private>never closed"), "visible [private]");
  assert.deepEqual(stripPrivateDeep({ a: ["<private>s</private>", 1], b: { c: "ok" } }), { a: ["[private]", 1], b: { c: "ok" } });
});
