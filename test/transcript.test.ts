import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import type { ExtractedMemory, ExtractedSummary, ExtractionContext, Extractor, ToolEvent } from "../src/core/capture.ts";
import { buildExtractionPrompt } from "../src/extract/prompt.ts";
import { claudeCode, toWorkerRequest } from "../src/hosts/claude-code/adapter.ts";
import { readAgentText } from "../src/hosts/claude-code/transcript.ts";
import { HOSTS } from "../src/hosts/index.ts";
import { CaptureService } from "../src/pipeline/capture.ts";
import { RelateMemoryStore } from "../src/store/relate-store.ts";
import { changedSince } from "../src/worker/git.ts";

// Lines as Claude Code 2.1 writes them: one content block a line, with other kinds of line in between.
const assistant = (block: Record<string, unknown>, extra: Record<string, unknown> = {}) => JSON.stringify({ type: "assistant", isSidechain: false, message: { role: "assistant", content: [block] }, ...extra });
const said = (text: string) => assistant({ type: "text", text });
const thought = (thinking: string) => assistant({ type: "thinking", thinking, signature: "sig" });
const call = (id: string, name = "Read") => assistant({ type: "tool_use", id, name, input: {} });
const result = (id: string, content = "ok") => JSON.stringify({ type: "user", isSidechain: false, message: { role: "user", content: [{ type: "tool_result", tool_use_id: id, content }] } });
const user = (text: string) => JSON.stringify({ type: "user", isSidechain: false, message: { role: "user", content: text } });

function transcript(lines: string[], tail = ""): string {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "relate-transcript-")), "session.jsonl");
  fs.writeFileSync(file, lines.map((line) => `${line}\n`).join("") + tail);
  return file;
}

test("the agent's text goes to the tool call that follows it", async () => {
  const file = transcript([
    user("fix the totals"),
    thought(""),
    thought("The cache is keyed by cart id, so a price change leaves it stale."),
    said("I'll read the cache first."),
    call("t1"),
    // A call made alongside the first shares its text, and gets none of its own.
    call("t2"),
    result("t1"),
    JSON.stringify({ type: "attachment", note: "not a message" }),
    result("t2"),
    // A copy of the request the host keeps: it repeats the blocks and must not count twice.
    JSON.stringify({ type: "api-request-blob", message: { content: [{ type: "text", text: "copy" }, { type: "tool_use", id: "t9" }] } }),
    "not json at all",
    said("Invalidating on write is simpler than a TTL. <private>tok_123</private>"),
    // A subagent's lines are not this session's.
    assistant({ type: "text", text: "subagent chatter" }, { isSidechain: true }),
    assistant({ type: "tool_use", id: "sub1", name: "Grep", input: {} }, { isSidechain: true }),
    call("t3", "Edit"),
    result("t3"),
    said("Done: totals are invalidated when a price changes."),
  ]);
  const read = await readAgentText(file, 0);
  assert.deepEqual([...read.byCall], [
    ["t1", "The cache is keyed by cart id, so a price change leaves it stale.\n\nI'll read the cache first."],
    ["t3", "Invalidating on write is simpler than a TTL. [private]"],
  ]);
  // The closing words have no call after them yet, so the next read starts before them.
  assert.ok(read.offset < fs.statSync(file).size);
  assert.deepEqual([...(await readAgentText(file, read.offset)).byCall], []);
});

test("text whose call is not written yet is read again, and a half-written line is left for later", async () => {
  const lines = [user("go"), said("Checking the config.")];
  const file = transcript(lines, call("t1").slice(0, 40));
  const first = await readAgentText(file, 0);
  assert.equal(first.byCall.size, 0);

  fs.writeFileSync(file, [...lines, call("t1"), result("t1"), said("Now the tests."), call("t2")].map((line) => `${line}\n`).join(""));
  const second = await readAgentText(file, first.offset);
  assert.deepEqual([...second.byCall], [["t1", "Checking the config."], ["t2", "Now the tests."]]);
  assert.equal(second.offset, fs.statSync(file).size);

  // A transcript shorter than the offset was replaced: it is read from the start.
  assert.equal((await readAgentText(file, 10_000_000)).byCall.size, 2);
});

test("a tool result ends the text before it, however long, and a missing file is an error for the caller", async () => {
  const file = transcript([said("About to read a big file."), result("t0", "x".repeat(1_200_000)), call("t1"), said("y".repeat(20_000)), call("t2")]);
  const read = await readAgentText(file, 0);
  assert.equal(read.byCall.has("t1"), false);
  assert.match(read.byCall.get("t2") ?? "", /^y+ \[truncated 12000 chars\] y+$/);
  await assert.rejects(readAgentText(path.join(os.tmpdir(), "no-such-transcript.jsonl"), 0));
});

test("the Claude Code adapter says where a call can be found, and only for the main agent", () => {
  const base = { session_id: "s1", cwd: "/w", tool_name: "Read", tool_input: {}, tool_response: "x", transcript_path: "/t/s1.jsonl" };
  const body = toWorkerRequest("PostToolUse", { ...base, tool_use_id: "t1" })?.body;
  assert.deepEqual([body?.callId, body?.transcript], ["t1", "/t/s1.jsonl"]);
  assert.equal("callId" in (toWorkerRequest("PostToolUse", base)?.body ?? {}), false, "without an id there is nothing to look up");
  assert.equal("callId" in (toWorkerRequest("PostToolUse", { ...base, tool_use_id: "t1", agent_id: "a1" })?.body ?? {}), false, "a subagent's call is in its own transcript");
  assert.equal(claudeCode.agentText, readAgentText);
  assert.deepEqual(Object.keys(HOSTS).filter((host) => HOSTS[host]?.agentText), ["claude-code"]);
});

class Recorder implements Extractor {
  batches: { context: ExtractionContext; events: ToolEvent[] }[] = [];
  async extractMemories(context: ExtractionContext, events: ToolEvent[]): Promise<ExtractedMemory[]> {
    this.batches.push({ context, events });
    return [];
  }
  async relateKnowledge() {
    return [];
  }
  async summarize(): Promise<ExtractedSummary | null> {
    return null;
  }
}

test("a batch is extracted with what the agent wrote before each call", async () => {
  const file = transcript([
    user("fix the totals"),
    said("Plan: read, then edit."),
    call("p1", "TodoWrite"),
    result("p1"),
    said("Reading the cache."),
    call("t1"),
    result("t1"),
    said("Invalidate on write, not a TTL: prices change rarely."),
    call("t2", "Edit"),
    result("t2"),
    call("t3", "Bash"),
  ]);
  const extractor = new Recorder();
  const logs: string[] = [];
  const reads: number[] = [];
  const capture = new CaptureService(RelateMemoryStore.open(":memory:"), extractor, {
    batchSize: 2,
    log: (message) => logs.push(message),
    agentText: async (host, transcriptPath, from) => {
      reads.push(from);
      return HOSTS[host]?.agentText?.(transcriptPath, from);
    },
  });
  const base = { sessionId: "s1", cwd: "/work/shop", host: "claude-code", toolInput: {}, toolResponse: "ok", transcript: file };
  capture.prompt({ ...base, text: "fix the totals" });
  // An ignored call is not extracted, but what the agent wrote before it is kept for the next call.
  capture.toolUse({ ...base, toolName: "TodoWrite", callId: "p1" });
  capture.toolUse({ ...base, toolName: "Read", callId: "t1" });
  capture.toolUse({ ...base, toolName: "Edit", callId: "t2" });
  await capture.idle();
  capture.toolUse({ ...base, toolName: "Bash", callId: "t3" });
  // A call the host gave no id for is extracted as before.
  capture.toolUse({ ...base, toolName: "Grep" });
  await capture.idle();

  assert.deepEqual(extractor.batches.map((b) => b.events.map((e) => [e.toolName, e.agentText])), [
    [["Read", "Plan: read, then edit.\n\nReading the cache."], ["Edit", "Invalidate on write, not a TTL: prices change rarely."]],
    [["Bash", undefined], ["Grep", undefined]],
  ]);
  // The second batch reads on from where the first stopped.
  assert.equal(reads[0], 0);
  assert.ok((reads[1] ?? 0) > 0);

  const prompt = buildExtractionPrompt(extractor.batches[0]?.context as ExtractionContext, extractor.batches[0]?.events as ToolEvent[]);
  assert.match(prompt, /<agent>\nInvalidate on write, not a TTL: prices change rarely\.\n<\/agent>\n\n<tool_call index="2" tool="Edit">/);
  assert.deepEqual(logs.filter((l) => l === "transcript not read"), []);
});

test("without a reader, or with a transcript that cannot be read, extraction goes on without the agent's text", async () => {
  const base = { sessionId: "s1", cwd: "/work/shop", host: "claude-code", toolName: "Read", toolInput: {}, toolResponse: "ok", callId: "t1" };
  const plain = new Recorder();
  const off = new CaptureService(RelateMemoryStore.open(":memory:"), plain, { batchSize: 1 });
  off.toolUse({ ...base, transcript: "/t/s1.jsonl" });
  await off.idle();
  assert.deepEqual(plain.batches[0]?.events.map((e) => [e.callId, e.agentText]), [[undefined, undefined]]);

  for (const transcriptPath of [path.join(os.tmpdir(), "no-such-transcript.jsonl"), "relative.jsonl", "/etc/hosts"]) {
    const extractor = new Recorder();
    const logs: string[] = [];
    const opened: string[] = [];
    const capture = new CaptureService(RelateMemoryStore.open(":memory:"), extractor, {
      batchSize: 1,
      log: (message) => logs.push(message),
      agentText: (_host, file, from) => {
        opened.push(file);
        return readAgentText(file, from);
      },
    });
    capture.toolUse({ ...base, transcript: transcriptPath });
    await capture.idle();
    assert.equal(extractor.batches.length, 1, transcriptPath);
    assert.equal(extractor.batches[0]?.events[0]?.agentText, undefined);
    // Only an absolute path to a .jsonl file is ever opened.
    assert.deepEqual(opened, transcriptPath.startsWith("/") && transcriptPath.endsWith(".jsonl") ? [transcriptPath] : []);
    assert.equal(logs.includes("transcript not read"), opened.length > 0);
  }
});

test("what the agent wrote before a call no hook reported is not lost", async () => {
  // A call the user or a permission rule turns down is in the transcript, but fires no hook.
  const denied = (id: string) => JSON.stringify({ type: "user", isSidechain: false, message: { role: "user", content: [{ type: "tool_result", tool_use_id: id, is_error: true, content: "This command requires approval" }] } });
  const file = transcript([
    user("make totals exact"),
    said("Summing in integer cents and rounding once, because float euros drift."),
    call("d1", "Bash"),
    denied("d1"),
    call("t1", "Edit"),
    result("t1"),
    said("Checking the old behaviour against a stash."),
    call("d2", "Bash"),
    denied("d2"),
    said("Fixed."),
    user("now the retries"),
    said("Reading the uploader."),
    call("u1"),
    result("u1"),
    said("Retries back off with jitter so clients do not retry in lockstep."),
    call("d3", "Bash"),
    denied("d3"),
  ]);
  const extractor = new Recorder();
  const capture = new CaptureService(RelateMemoryStore.open(":memory:"), extractor, { agentText: (_host, transcriptPath, from) => readAgentText(transcriptPath, from) });
  const base = { sessionId: "s1", cwd: "/work/shop", host: "claude-code", toolInput: {}, toolResponse: "ok", transcript: file };

  // Before a reported call: the text goes to that call. The whole transcript is there already, as in a replay,
  // and what belongs to the second request is left alone.
  capture.prompt({ ...base, text: "make the cart totals exact" });
  capture.toolUse({ ...base, toolName: "Edit", callId: "t1" });
  await capture.stop({ ...base, lastAssistantMessage: "Fixed." });
  assert.deepEqual(extractor.batches[0]?.events.map((e) => e.agentText), ["Summing in integer cents and rounding once, because float euros drift."]);
  // After the last reported call: it is read with the closing message.
  assert.equal(extractor.batches[0]?.context.agentMessage, "Checking the old behaviour against a stash.\n\nFixed.");

  capture.prompt({ ...base, text: "now make the retries gentler" });
  capture.toolUse({ ...base, toolName: "Read", callId: "u1" });
  await capture.stop({ ...base, lastAssistantMessage: "Retries back off now." });
  assert.deepEqual(extractor.batches[1]?.events.map((e) => e.agentText), ["Reading the uploader."]);
  assert.equal(extractor.batches[1]?.context.agentMessage, "Retries back off with jitter so clients do not retry in lockstep.\n\nRetries back off now.");
});

test("in a long turn, text before an unreported call goes to the next batch's first call", async () => {
  const file = transcript([user("go"), call("a1"), result("a1"), call("a2"), result("a2"), said("The export dedupes with a Set."), call("x1", "TodoWrite"), result("x1"), call("a3"), result("a3"), call("a4")]);
  const extractor = new Recorder();
  const capture = new CaptureService(RelateMemoryStore.open(":memory:"), extractor, { batchSize: 2, agentText: (_host, transcriptPath, from) => readAgentText(transcriptPath, from) });
  const base = { sessionId: "s1", cwd: "/work/shop", host: "claude-code", toolInput: {}, toolResponse: "ok", transcript: file };
  capture.prompt({ ...base, text: "speed up the export job" });
  for (const [id, toolName] of [["a1", "Read"], ["a2", "Read"], ["x1", "TodoWrite"], ["a3", "Read"], ["a4", "Read"]] as const) {
    capture.toolUse({ ...base, toolName, callId: id });
    await capture.idle();
  }
  assert.deepEqual(extractor.batches.map((b) => b.events.map((e) => [e.callId, e.agentText])), [[["a1", undefined], ["a2", undefined]], [["a3", "The export dedupes with a Set."], ["a4", undefined]]]);
});

class Counting extends Recorder {
  notes = 0;
  override async extractMemories(context: ExtractionContext, events: ToolEvent[]): Promise<ExtractedMemory[]> {
    this.batches.push({ context, events });
    return [{ type: "event", kind: "bugfix", title: `fix ${this.batches.length}`, narrative: "", facts: [], files: [], entities: [] }];
  }
  override async summarize(): Promise<ExtractedSummary | null> {
    this.notes++;
    return { request: "r", learned: "", completed: "c", nextSteps: "" };
  }
}

test("where only turns that edited are extracted, a turn that only read or talked costs no model call", async () => {
  const extractor = new Counting();
  const logs: string[] = [];
  let shellEdited = false;
  const capture = new CaptureService(RelateMemoryStore.open(":memory:"), extractor, { editsOnly: true, changedSince: () => shellEdited, log: (m) => logs.push(m) });
  const base = { sessionId: "s1", cwd: "/work/shop", host: "codex", toolResponse: "ok" };
  const edit = { file_path: "/work/shop/src/cart.js", old_string: "sum * 1.2", new_string: "Math.round(sum * 120) / 100" };

  capture.prompt({ ...base, text: "fix the cart totals" });
  capture.toolUse({ ...base, toolName: "Read", toolInput: { file_path: "/work/shop/src/cart.js" } });
  capture.toolUse({ ...base, toolName: "Edit", toolInput: edit });
  capture.toolUse({ ...base, toolName: "Bash", toolInput: { command: "npm test" } });
  await capture.stop({ ...base, lastAssistantMessage: "Fixed." });
  assert.deepEqual([extractor.batches.length, extractor.batches[0]?.events.length, extractor.notes], [1, 3, 1], "the turn that edited is extracted whole and gets its note");

  // Looking around, running the tests, a failed edit, and talking: none of them changed a file.
  capture.prompt({ ...base, text: "what else is in src?" });
  capture.toolUse({ ...base, toolName: "Glob", toolInput: { pattern: "src/*" } });
  capture.toolUse({ ...base, toolName: "Bash", toolInput: { command: "npm test" } });
  capture.toolUse({ ...base, toolName: "Edit", toolInput: edit, isError: true });
  await capture.stop({ ...base, lastAssistantMessage: "Three files, and the tests pass." });
  capture.prompt({ ...base, text: "from now on always use pnpm in this repo" });
  await capture.stop({ ...base, lastAssistantMessage: "Understood." });
  assert.deepEqual([extractor.batches.length, extractor.notes], [1, 1], "no extraction and no note");
  assert.equal(logs.filter((l) => l === "no file edited; not extracted").length, 2);

  // An edit made through the shell is not a file tool's, but the working tree shows it.
  shellEdited = true;
  capture.prompt({ ...base, text: "regenerate the lockfile" });
  capture.toolUse({ ...base, toolName: "Bash", toolInput: { command: "pnpm install" } });
  await capture.stop({ ...base, lastAssistantMessage: "Regenerated." });
  assert.equal(extractor.batches.length, 2);

  // Without the option every turn is extracted, as before.
  const always = new Counting();
  const plain = new CaptureService(RelateMemoryStore.open(":memory:"), always);
  plain.prompt({ ...base, text: "what else is in src?" });
  plain.toolUse({ ...base, toolName: "Glob", toolInput: { pattern: "src/*" } });
  await plain.stop({ ...base, lastAssistantMessage: "Three files." });
  assert.equal(always.batches.length, 1);
});

test("in a long turn, the calls that led to the first edit are extracted with it, and what follows it is extracted too", async () => {
  const extractor = new Counting();
  const capture = new CaptureService(RelateMemoryStore.open(":memory:"), extractor, { batchSize: 2, editsOnly: true });
  const base = { sessionId: "s1", cwd: "/work/shop", host: "claude-code", toolResponse: "ok" };
  const read = (n: number) => ({ ...base, toolName: "Read", toolInput: { file_path: `/work/shop/src/f${n}.js` } });
  capture.prompt({ ...base, text: "speed up the export job" });
  capture.toolUse(read(1));
  capture.toolUse(read(2));
  await capture.idle();
  capture.toolUse(read(3));
  capture.toolUse(read(4));
  await capture.idle();
  assert.equal(extractor.batches.length, 0, "nothing edited yet");
  capture.toolUse({ ...base, toolName: "Edit", toolInput: { file_path: "/work/shop/src/orders.js", old_string: "out.some(", new_string: "seen.has(" } });
  capture.toolUse({ ...base, toolName: "Bash", toolInput: { command: "npm test" } });
  await capture.idle();
  // One batch back is kept: the two reads just before the edit, not the first two.
  assert.deepEqual(extractor.batches.map((b) => b.events.map((e) => e.toolName)), [["Read", "Read", "Edit", "Bash"]]);
  capture.toolUse({ ...base, toolName: "Bash", toolInput: { command: "npm run lint" } });
  await capture.stop({ ...base, lastAssistantMessage: "The export is fast now." });
  assert.deepEqual(extractor.batches[1]?.events.map((e) => e.toolName), ["Bash"], "the rest of a turn that edited is extracted: it holds the check of the work");

  // The next turn starts clean.
  capture.prompt({ ...base, text: "and what does orders.js export?" });
  capture.toolUse(read(5));
  await capture.stop({ ...base, lastAssistantMessage: "One function." });
  assert.equal(extractor.batches.length, 2);
});

test("a working tree counts as changed when a file was written or a commit made since a time", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "relate-changed-"));
  const git = (...args: string[]) => execFileSync("git", ["-C", dir, "-c", "user.name=t", "-c", "user.email=t@example.com", ...args], { stdio: "ignore" });
  try {
    assert.equal(changedSince(dir, 0), false, "not a repository");
    git("init", "-q");
    fs.writeFileSync(path.join(dir, "a.js"), "export const a = 1;\n");
    fs.writeFileSync(path.join(dir, ".gitignore"), "build/\n");
    git("add", "-A");
    git("commit", "-q", "-m", "init");
    const later = Date.now() + 5_000;
    assert.equal(changedSince(dir, later), false, "nothing since");
    assert.equal(changedSince(dir, Date.now() - 60_000), true, "the commit");

    const stamp = (file: string, ms: number) => fs.utimesSync(path.join(dir, file), ms / 1000, ms / 1000);
    fs.writeFileSync(path.join(dir, "a.js"), "export const a = 2;\n");
    stamp("a.js", later + 1_000);
    assert.equal(changedSince(dir, later), true, "a tracked file was modified");
    git("checkout", "--", "a.js");
    fs.writeFileSync(path.join(dir, "b.js"), "export const b = 1;\n");
    stamp("b.js", later + 1_000);
    assert.equal(changedSince(dir, later), true, "a new file was written");
    fs.rmSync(path.join(dir, "b.js"));
    fs.mkdirSync(path.join(dir, "build"));
    fs.writeFileSync(path.join(dir, "build/out.js"), "x");
    stamp("build/out.js", later + 1_000);
    assert.equal(changedSince(dir, later), false, "an ignored file does not count");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
