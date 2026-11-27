import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { anchorGone, editOf, goneFiles, mergeAnchors, squash } from "../src/core/anchors.ts";
import type { ExtractedMemory, Extractor, RelationInput, SummaryInput, ToolEvent, ExtractionContext } from "../src/core/capture.ts";
import type { EventMemory } from "../src/core/types.ts";
import { parseMemories } from "../src/extract/schema.ts";
import { CaptureService } from "../src/pipeline/capture.ts";
import { EvolutionService } from "../src/pipeline/evolution.ts";
import { formatSessionContext, memoryLine } from "../src/pipeline/format.ts";
import { RecallService } from "../src/pipeline/recall.ts";
import { LexicalIndex } from "../src/search/lexical.ts";
import { RelateMemoryStore } from "../src/store/relate-store.ts";
import { createCodeProbe } from "../src/worker/code.ts";

const FIX = "    except (TypeError, ValueError):\n        return self.fallback_digits(data)";

test("an edit's anchors are the distinctive lines it added, not what was already there or what proves nothing", () => {
  const edit = editOf("Edit", { file_path: "/w/lib/artist.py", old_string: "    neighbors = self.norm.inverse(x)\n    return None", new_string: `    try:\n        neighbors = self.norm.inverse(x)\n${FIX}\n    return None` });
  assert.equal(edit?.path, "/w/lib/artist.py");
  assert.deepEqual(edit?.added, ["except (TypeError, ValueError):", "return self.fallback_digits(data)"]);
  assert.deepEqual(editOf("Write", { file_path: "/w/a.py", content: "import os\n\ndef main():\n    return os.environ.get('RELATE_HOME', '')\n" })?.added, ["return os.environ.get('RELATE_HOME', '')"]);
  assert.deepEqual(editOf("MultiEdit", { file_path: "/w/a.py", edits: [{ old_string: "a", new_string: "configure_logging(level=DEBUG)" }, { old_string: "b", new_string: "c" }] })?.added, ["configure_logging(level=DEBUG)"]);
  assert.equal(editOf("Bash", { command: "sed -i s/a/b/ lib/artist.py" }), null);
  assert.equal(editOf("Edit", "not an object"), null);
});

test("later edits in a session replace the anchors they overwrite", () => {
  const first = editOf("Edit", { file_path: "a.py", old_string: "x", new_string: "result = compute_total(items, tax)" });
  const second = editOf("Edit", { file_path: "a.py", old_string: "result = compute_total(items, tax)", new_string: "result = compute_total(items, tax, rounding=ROUND_HALF_UP)" });
  const lines = mergeAnchors(mergeAnchors([], first!), second!);
  assert.deepEqual(lines, ["result = compute_total(items, tax, rounding=ROUND_HALF_UP)"]);
});

test("anchors survive reformatting and count as gone only when most of them are", () => {
  const anchor = { path: "a.ts", lines: ["const total = sum(items, { tax: 'incl' });", "if (total > LIMIT) throw new RangeError('too large');", "return formatMoney(total, currency);"] };
  const reformatted = squash('const total = sum(\n  items,\n  { tax: "incl", },\n)\nif (total > LIMIT) throw new RangeError("too large")\nreturn formatMoney(total, currency)\n');
  assert.equal(anchorGone(anchor, reformatted), false);
  assert.equal(anchorGone(anchor, squash("return formatMoney(total, currency);\nsomething else entirely")), false, "one of three still there");
  assert.equal(anchorGone(anchor, squash("export const nothing = 1;")), true);
  assert.equal(anchorGone(anchor, undefined), true, "the file does not exist");
  assert.equal(anchorGone(anchor, null), false, "a file that cannot be judged is not reported");
  // A memory is reported only when every file it rests on has lost the edit.
  const probe = (_root: string, file: string) => (file === "a.ts" ? "" : squash(anchor.lines.join("\n")));
  assert.deepEqual(goneFiles([anchor], "/w", probe), ["a.ts"]);
  assert.deepEqual(goneFiles([anchor, { ...anchor, path: "b.ts" }], "/w", probe), []);
  assert.deepEqual(goneFiles(undefined, "/w", probe), []);
});

test("the probe reads files inside the project only, and sees a file change", () => {
  const root = mkdtempSync(path.join(tmpdir(), "relate-probe-"));
  try {
    const probe = createCodeProbe();
    writeFileSync(path.join(root, "a.py"), "value = compute( 1 )\n");
    assert.equal(probe(root, "a.py"), "value=compute(1)");
    writeFileSync(path.join(root, "a.py"), "value = compute( 22 )\n");
    assert.equal(probe(root, "a.py"), "value=compute(22)");
    assert.equal(probe(root, "missing.py"), undefined);
    assert.equal(probe(root, "../outside.py"), null);
    assert.equal(probe(root, "/etc/hosts"), null);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

/** Replies with scripted memories; relation checks say nothing. */
class Scripted implements Extractor {
  batches: { context: ExtractionContext; events: ToolEvent[] }[] = [];
  relations: RelationInput[] = [];
  reply: (events: ToolEvent[], batch: number) => ExtractedMemory[] = () => [];
  verdict: (input: RelationInput) => ReturnType<Extractor["relateKnowledge"]> = async () => [];
  async extractMemories(context: ExtractionContext, events: ToolEvent[]) {
    this.batches.push({ context, events });
    return this.reply(events, this.batches.length);
  }
  async relateKnowledge(input: RelationInput) {
    this.relations.push(input);
    return this.verdict(input);
  }
  async summarize(input: SummaryInput) {
    return { request: input.prompts.join(" / "), learned: "", completed: "Wrapped the inverse call.", nextSteps: "" };
  }
}

const ROOT_KEY = "/work/mpl";
const base = { sessionId: "s1", cwd: ROOT_KEY, host: "claude-code" };
const bugfix: ExtractedMemory = {
  type: "event", kind: "bugfix", title: "format_cursor_data crash on BoundaryNorm", narrative: "Wrapped norm.inverse.", facts: [], verified: "no",
  files: [{ path: `${ROOT_KEY}/lib/artist.py`, mode: "modified" }, { path: `${ROOT_KEY}/lib/colors.py`, mode: "read" }], entities: [],
};
const decision: ExtractedMemory = {
  type: "knowledge", kind: "decision", title: "Fallback digits", narrative: "", facts: [], statement: "When norm.inverse raises, the cursor string uses 3 significant digits.",
  files: [{ path: "lib/artist.py", mode: "modified" }], entities: [], appliesTo: { files: ["lib/artist.py"], entities: [] },
};
const readOnlyFact: ExtractedMemory = {
  type: "knowledge", kind: "fact", title: "BoundaryNorm", narrative: "", facts: [], statement: "BoundaryNorm.inverse always raises ValueError.",
  files: [{ path: "lib/colors.py", mode: "read" }], entities: [], appliesTo: { files: ["lib/colors.py"], entities: [] },
};

test("memories that rest on a session's edits carry its lines, and a checkout without them lists that work apart", async () => {
  const root = mkdtempSync(path.join(tmpdir(), "relate-anchors-"));
  try {
    const store = RelateMemoryStore.open(":memory:");
    const extractor = new Scripted();
    extractor.reply = () => [bugfix, decision, readOnlyFact];
    const capture = new CaptureService(store, extractor, { resolveProject: () => ({ root: ROOT_KEY, project: "mpl" }) });
    capture.prompt({ ...base, text: "fix the BoundaryNorm crash" });
    capture.toolUse({ ...base, toolName: "Edit", toolInput: { file_path: `${ROOT_KEY}/lib/artist.py`, old_string: "x", new_string: FIX }, toolResponse: "File updated." });
    // A failed edit wrote nothing.
    capture.toolUse({ ...base, toolName: "Edit", toolInput: { file_path: `${ROOT_KEY}/lib/colors.py`, old_string: "x", new_string: "raise NotImplementedError('never written')" }, toolResponse: { error: "no match" }, isError: true });
    await capture.stop(base);

    const [event, rule, fact] = store.sessionMemories("s1");
    assert.deepEqual(event.anchors, [{ path: "lib/artist.py", lines: ["return self.fallback_digits(data)", "except (TypeError, ValueError):"] }]);
    assert.deepEqual(rule.anchors, event.anchors);
    assert.equal(fact.anchors, undefined, "a fact learned by reading rests on no edit");
    assert.equal((event as EventMemory).verified, "no");

    const recall = new RecallService(store, { lexical: new LexicalIndex() }, { probe: createCodeProbe() });
    // The checkout has the file, but without the edit.
    writeFileSync(path.join(root, "artist.py"), "");
    const absent = recall.sessionContext("mpl", { root }) ?? "";
    assert.match(absent, /## What currently holds\n- \[fact #3\] BoundaryNorm\.inverse always raises ValueError\.\n\n## Earlier work that is not in the code now\n/);
    assert.match(absent, /- \d{4}-\d\d-\d\d \[bugfix #1\] format_cursor_data crash on BoundaryNorm \(not verified by a run\) — lib\/artist\.py\n- \[decision #2\] When norm\.inverse raises.* — lib\/artist\.py/);
    assert.match(absent, /Done: Wrapped the inverse call\. \(Its edits are not in the code now\.\)/);
    assert.doesNotMatch(absent, /## Recent work/);
    assert.match(recall.fileContext("s2", "mpl", "lib/artist.py", root) ?? "", /\[decision #2\] \(NOT IN THE CODE NOW: the edit this rests on is gone from lib\/artist\.py\) When norm/);

    // With the edit in place the same memories are ordinary.
    const present = mkdtempSync(path.join(tmpdir(), "relate-anchors-"));
    try {
      const fs = await import("node:fs");
      fs.mkdirSync(path.join(present, "lib"));
      writeFileSync(path.join(present, "lib", "artist.py"), `def f(self, data):\n    try:\n        pass\n${FIX}\n`);
      const text = recall.sessionContext("mpl", { root: present }) ?? "";
      assert.doesNotMatch(text, /not in the code now/i);
      assert.match(text, /## What currently holds\n- \[decision #2\]/);
      assert.match(text, /## Recent work\n- \d{4}-\d\d-\d\d \[bugfix #1\] .* \(not verified by a run\)$/m);
      assert.doesNotMatch(recall.fileContext("s3", "mpl", "lib/artist.py", present) ?? "", /NOT IN THE CODE/);
    } finally {
      rmSync(present, { recursive: true, force: true });
    }
    // Without a checkout to look at, nothing is claimed.
    assert.doesNotMatch(recall.sessionContext("mpl") ?? "", /not in the code now/i);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("what a session wrote down before changing the code is replaced by what it wrote after", async () => {
  const store = RelateMemoryStore.open(":memory:");
  const extractor = new Scripted();
  const before: ExtractedMemory = { type: "knowledge", kind: "fact", title: "No Abs rewrite", narrative: "", facts: [], statement: "sign(x).rewrite(Abs) returns sign(x) unchanged.", files: [], entities: [], appliesTo: { files: ["complexes.py"], entities: [] } };
  const after: ExtractedMemory = { ...before, title: "Abs rewrite", statement: "sign(x).rewrite(Abs) returns x/Abs(x)." };
  const third: ExtractedMemory = { ...before, title: "Zero", statement: "sign(0).rewrite(Abs) is nan." };
  const evolution = new EvolutionService(store, extractor);
  const capture = new CaptureService(store, extractor, { batchSize: 1, place: (memory, options) => evolution.place(memory, options?.replaces ? { replaces: options.replaces } : {}) });
  // Batch 2 names the earlier item itself; batch 3 leaves it to the judge, who is only fairly sure.
  extractor.reply = (_events, batch) => (batch === 1 ? [before] : batch === 2 ? [{ ...after, replaces: [1] } as ExtractedMemory] : [third]);
  extractor.verdict = async (input) => input.existing.map((e) => ({ id: e.id, relation: "supersedes" as const, confidence: 0.65, reason: "later state" }));
  capture.prompt({ ...base, text: "add an Abs rewrite for sign" });
  for (const n of [1, 2, 3]) capture.toolUse({ ...base, toolName: "Bash", toolInput: { command: `step ${n}` }, toolResponse: "ok" });
  await capture.idle();

  // The session's own knowledge is offered with its id, and only ids that were offered can be replaced.
  assert.deepEqual(extractor.batches[1].context.alreadyRecorded, [{ id: 1, line: "[fact] sign(x).rewrite(Abs) returns sign(x) unchanged." }]);
  const raw = { type: "knowledge", kind: "fact", title: "t", narrative: "", facts: [], files: [], entities: [], statement: "s.", replaces: [1, 99] };
  assert.deepEqual((parseMemories({ memories: [raw] }, [1])[0] as { replaces?: number[] }).replaces, [1]);
  assert.deepEqual(extractor.relations.at(-1)?.sameSession, [2]);
  assert.deepEqual(store.sessionMemories("s1").map((m) => [m.id, m.type === "knowledge" ? m.status : ""]), [[1, "superseded"], [2, "superseded"], [3, "active"]]);
  // The same verdict about an item from another session only records a conflict.
  store.startSession({ id: "s9", project: path.basename(ROOT_KEY), host: "claude-code", startedAt: 1 });
  const other = await evolution.place({ type: "knowledge", kind: "fact", project: path.basename(ROOT_KEY), title: "t", narrative: "", statement: "sign(0).rewrite(Abs) is 0.", sessionId: "s9", appliesTo: { files: ["complexes.py"] } });
  assert.deepEqual(other.actions, ["contradicts #3"]);
});

test("context lines end at a sentence or a word, and work says whether it was shown working", () => {
  const event = (verified?: "yes" | "no" | "failed"): EventMemory => ({ id: 4, project: "p", type: "event", kind: "bugfix", title: "Retry storm", narrative: "", facts: [], createdAt: 0, ...(verified ? { verified } : {}) });
  assert.equal(memoryLine(event("yes")), "[bugfix #4] Retry storm");
  assert.equal(memoryLine(event()), "[bugfix #4] Retry storm");
  assert.equal(memoryLine(event("no")), "[bugfix #4] Retry storm (not verified by a run)");
  assert.equal(memoryLine(event("failed")), "[bugfix #4] Retry storm (still failing when recorded)");
  const summary = (completed: string) => ({ sessionId: "s", request: "r.", learned: "", completed, nextSteps: "", createdAt: 0 });
  const text = (completed: string, index = 0) =>
    formatSessionContext({ project: "p", knowledge: [], events: [], summaries: [...Array.from({ length: index }, () => summary("x.")), summary(completed)], budget: 9_000 }) ?? "";
  const sentences = `${"Changed the except clause to catch both errors. ".repeat(9)}And then a last sentence that will not fit in the room there is.`;
  // The latest session gets 480 characters and is cut after a full sentence; older ones get 220.
  assert.match(text(sentences), /Done: (Changed the except clause to catch both errors\. ){8}Changed the except clause to catch both errors\.$/m);
  assert.match(text(sentences, 1), /Done: (Changed the except clause to catch both errors\. ){3}Changed the except clause to catch both errors\.$/m);
  assert.match(text(`${"word ".repeat(200)}`), /Done: (word )+word…$/m);
});

test("only what was learned after an edit rests on it", async () => {
  const store = RelateMemoryStore.open(":memory:");
  const extractor = new Scripted();
  const about = (statement: string, extra: Partial<ExtractedMemory> = {}): ExtractedMemory =>
    ({ type: "knowledge", kind: "fact", title: statement, narrative: "", facts: [], statement, files: [{ path: "lib/artist.py", mode: "read" }], entities: [], appliesTo: { files: [], entities: [] }, fromChange: true, ...extra }) as ExtractedMemory;
  extractor.reply = (_events, batch) =>
    batch === 1
      ? [about("format_cursor_data formats with g_sig_digits.")]
      : [
          about("format_cursor_data falls back to 3 digits when the norm cannot be inverted."),
          // Already true before the session changed anything, though it is about the edited file.
          about("format_cursor_data is called on every mouse move.", { fromChange: false, files: [{ path: "lib/artist.py", mode: "modified" }] }),
          // Comes from the change but names no file: tied to what the session edited.
          about("Cursor readouts never raise for a norm that cannot be inverted.", { files: [] }),
        ];
  const capture = new CaptureService(store, extractor, { batchSize: 1, resolveProject: () => ({ root: ROOT_KEY, project: "mpl" }) });
  capture.prompt({ ...base, text: "fix the BoundaryNorm crash" });
  // Both calls arrive before the first batch has been extracted, as they do when the agent works on while memory catches up.
  capture.toolUse({ ...base, toolName: "Read", toolInput: { file_path: `${ROOT_KEY}/lib/artist.py` }, toolResponse: "..." });
  capture.toolUse({ ...base, toolName: "Edit", toolInput: { file_path: `${ROOT_KEY}/lib/artist.py`, old_string: "x", new_string: FIX }, toolResponse: "File updated." });
  await capture.idle();
  const [before, after, already, unnamed] = store.sessionMemories("s1");
  assert.equal(before.anchors, undefined, "recorded before the edit was made");
  assert.deepEqual(after.anchors?.map((a) => a.path), ["lib/artist.py"]);
  assert.equal(already.anchors, undefined);
  assert.deepEqual(unnamed.anchors?.map((a) => a.path), ["lib/artist.py"]);
});

test("a path extraction got slightly wrong is matched to the file the session actually touched", async () => {
  const { knownPath } = await import("../src/pipeline/capture.ts");
  const seen = new Set(["django/forms/formsets.py", "django/forms/forms.py", "tests/forms_tests/tests/test_formsets.py", "setup.py", "docs/setup.py"]);
  assert.equal(knownPath("django/forms/formsets.py", seen), "django/forms/formsets.py");
  assert.equal(knownPath("django/django/forms/formsets.py", seen), "django/forms/formsets.py", "the project folder's name in front");
  assert.equal(knownPath("test_formsets.py", seen), "tests/forms_tests/tests/test_formsets.py", "leading directories dropped");
  assert.equal(knownPath("x/setup.py", seen), "setup.py");
  assert.equal(knownPath("forms.py", seen), "django/forms/forms.py");
  assert.equal(knownPath("new_module.py", seen), "new_module.py", "a file the tools never named is left alone");
  assert.equal(knownPath("/abs/django/forms/forms.py", seen), "/abs/django/forms/forms.py");
  // Two candidates: no guess.
  assert.equal(knownPath("pkg/docs/setup.py", new Set(["setup.py", "docs/setup.py"])), "pkg/docs/setup.py");

  const store = RelateMemoryStore.open(":memory:");
  const extractor = new Scripted();
  extractor.reply = () => [{ ...bugfix, files: [{ path: "mpl/lib/artist.py", mode: "modified" }] }];
  const capture = new CaptureService(store, extractor, { resolveProject: () => ({ root: ROOT_KEY, project: "mpl" }) });
  capture.prompt({ ...base, text: "fix the BoundaryNorm crash" });
  capture.toolUse({ ...base, toolName: "Edit", toolInput: { file_path: `${ROOT_KEY}/lib/artist.py`, old_string: "x", new_string: FIX }, toolResponse: "File updated." });
  await capture.stop(base);
  const [event] = store.sessionMemories("s1");
  assert.deepEqual(store.why(event.id)?.files, [{ path: "lib/artist.py", mode: "modified" }]);
  assert.deepEqual(event.anchors?.map((a) => a.path), ["lib/artist.py"]);
});
