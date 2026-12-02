import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import type { ExtractedMemory, ExtractionContext, Extractor, ToolEvent } from "../src/core/capture.ts";
import { buildExtractionPrompt } from "../src/extract/prompt.ts";
import { claudeCode, toWorkerRequest } from "../src/hosts/claude-code/adapter.ts";
import { readAgentText } from "../src/hosts/claude-code/transcript.ts";
import { HOSTS } from "../src/hosts/index.ts";
import { CaptureService } from "../src/pipeline/capture.ts";
import { RelateMemoryStore } from "../src/store/relate-store.ts";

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
  async summarize() {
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

test("a new project is declined by what the agent wrote before a call, and a long first turn is still recorded until then", async () => {
  const extractor = new Recorder();
  const make = (file: string) => {
    const store = RelateMemoryStore.open(":memory:");
    const capture = new CaptureService(store, extractor, { batchSize: 2, agentText: (host, transcriptPath, from) => readAgentText(transcriptPath, from) });
    return { store, capture, base: { sessionId: "s1", cwd: "/work/notes", host: "claude-code", toolInput: {}, toolResponse: "ok", transcript: file } };
  };

  // Declined before the first call: the batch is dropped when it is read, and the request with it.
  const declined = make(transcript([user("plan my trip"), said("This is trip planning, not code.\n\n`relate-memory: off`"), call("t1"), result("t1"), call("t2")]));
  declined.capture.prompt({ ...declined.base, text: "plan my trip to Lisbon" });
  declined.capture.toolUse({ ...declined.base, toolName: "Read", callId: "t1" });
  declined.capture.toolUse({ ...declined.base, toolName: "Read", callId: "t2" });
  await declined.capture.idle();
  assert.equal(declined.store.projectMemory("notes"), "off");
  assert.deepEqual([extractor.batches.length, declined.store.sessionPrompts("s1")], [0, []]);

  // Not declined: a batch cut mid-turn is extracted with its request stored, and the reply still closes the question.
  const kept = make(transcript([user("fix it"), said("Reading the module."), call("t1"), result("t1"), call("t2")]));
  kept.capture.prompt({ ...kept.base, text: "fix the flaky upload test" });
  assert.deepEqual(kept.store.sessionPrompts("s1"), [], "held until the agent has had its say");
  kept.capture.toolUse({ ...kept.base, toolName: "Read", callId: "t1" });
  kept.capture.toolUse({ ...kept.base, toolName: "Read", callId: "t2" });
  await kept.capture.idle();
  assert.deepEqual([extractor.batches.length, kept.store.sessionPrompts("s1").length], [1, 1]);
  await kept.capture.stop({ ...kept.base, lastAssistantMessage: "Fixed the race in the upload test." });
  assert.equal(kept.store.projectMemory("notes"), "on");
});
