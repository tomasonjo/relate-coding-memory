import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { test } from "node:test";
import type { Extractor } from "../src/core/capture.ts";
import { compactToolResponse, toContextRequest, toWorkerRequest } from "../src/hosts/claude-code/adapter.ts";
import { runTool, serverInstructions, TOOLS } from "../src/mcp/tools.ts";
import { CaptureService } from "../src/pipeline/capture.ts";
import { EvolutionService } from "../src/pipeline/evolution.ts";
import { RecallService } from "../src/pipeline/recall.ts";
import { wordIndex } from "./embedder.ts";
import { RelateMemoryStore } from "../src/store/relate-store.ts";
import { createServer } from "../src/worker/server.ts";

const TOKEN = "test-token";

const extractor: Extractor = {
  async extractMemories(_context, events) {
    const seen = events.map((e) => e.toolName).join(",");
    return [{ type: "knowledge", kind: "fact", title: `saw ${seen}`, statement: `The turn called ${seen}.`, narrative: "", facts: [], files: [], entities: [], appliesTo: { files: [], entities: [] } }];
  },
  async relateKnowledge() {
    return [];
  },
};

async function start(options: { captureEnabled?: boolean; readsAgentText?: (host: string) => boolean } = {}) {
  const store = RelateMemoryStore.open(":memory:");
  const recall = new RecallService(store, { vector: wordIndex(store) });
  const capture = new CaptureService(store, extractor, { batchSize: 2, onMemoryStored: (m) => recall.index(m), onSessionEnd: (id) => recall.forgetSession(id) });
  const resolveProject = (cwd: string) => ({ root: cwd, project: path.basename(cwd) });
  const evolution = new EvolutionService(store, extractor, recall);
  const server = createServer({ capture, store, recall, evolution, resolveProject, token: TOKEN, log: () => {}, ...options });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const call = async (method: string, path: string, body?: unknown, token: string | null = TOKEN) => {
    const res = await fetch(base + path, {
      method,
      headers: { "content-type": "application/json", ...(token ? { "x-relate-memory-token": token } : {}) },
      ...(body !== undefined ? { body: typeof body === "string" ? body : JSON.stringify(body) } : {}),
    });
    return { status: res.status, json: (await res.json()) as any };
  };
  /** The MCP tools, wired to this worker the way mcp/main.ts wires them to the real one. */
  const tool = (name: string, args: Record<string, unknown>) =>
    runTool(name, args, "/work/shop", async (route, body) => {
      const res = await call("POST", route, body);
      if (res.status !== 200) throw new Error(res.json.error);
      return res.json;
    });
  return { call, tool, store, close: () => server.close() };
}

/** Sends a hook payload the way hook.ts does: through the adapter, then to the worker. */
function viaAdapter(call: Awaited<ReturnType<typeof start>>["call"], event: string, payload: Record<string, unknown>) {
  const request = toWorkerRequest(event, { session_id: "s1", cwd: "/work/shop", ...payload });
  assert.ok(request, `${event} should produce a request`);
  return call("POST", request.path, request.body);
}

test("hook payloads flow through the adapter and worker into stored memories", async () => {
  const { call, close } = await start();
  try {
    assert.equal((await viaAdapter(call, "SessionStart", { source: "startup" })).status, 200);
    await viaAdapter(call, "UserPromptSubmit", { prompt: "tidy the cart module" });
    await viaAdapter(call, "PostToolUse", { tool_name: "Read", tool_input: { file_path: "a.ts" }, tool_response: "contents" });
    await viaAdapter(call, "PostToolUseFailure", { tool_name: "Bash", tool_input: { command: "make" }, error: "exit 2" });
    await viaAdapter(call, "Stop", { last_assistant_message: "All tidy." });
    assert.equal((await call("POST", "/v1/flush")).status, 200);

    const recent = await call("GET", "/v1/memories/recent?project=shop");
    assert.deepEqual(recent.json.memories.map((m: any) => [m.title, m.promptNumber]), [["saw Read,Bash", 1]]);
    // Memories are all there is to list: no session note is written.
    assert.deepEqual(Object.keys(recent.json), ["memories"]);
  } finally {
    close();
  }
});

test("the worker rejects requests without the token, bad bodies and unknown routes", async () => {
  const { call, close } = await start();
  try {
    assert.equal((await call("GET", "/health", undefined, null)).json.ok, true);
    assert.equal((await call("POST", "/v1/prompt", { sessionId: "s", cwd: "/x", host: "h", text: "t" }, null)).status, 401);
    assert.equal((await call("POST", "/v1/prompt", { sessionId: "s", cwd: "/x", host: "h", text: "t" }, "wrong")).status, 401);
    assert.equal((await call("POST", "/v1/prompt", { sessionId: "s" })).status, 400);
    assert.equal((await call("POST", "/v1/prompt", "{not json")).status, 400);
    assert.equal((await call("POST", "/v1/prompt", "[1]")).status, 400);
    assert.equal((await call("GET", "/v1/memories/recent")).status, 400);
    assert.equal((await call("POST", "/v1/nope", {})).status, 404);
    // There is no timeline of work any more: its route went with the tool.
    assert.equal((await call("POST", "/v1/timeline", { id: 1 })).status, 404);
    // Nothing above created anything.
    assert.deepEqual((await call("GET", "/v1/memories/recent?project=x")).json, { memories: [] });
  } finally {
    close();
  }
});

test("the adapter strips private text, clips huge payloads and ignores what it cannot use", () => {
  const base = { session_id: "s1", cwd: "/w" };
  assert.equal(toWorkerRequest("UserPromptSubmit", { ...base, prompt: "<private>all secret</private>" }), null);
  assert.deepEqual(toWorkerRequest("UserPromptSubmit", { ...base, prompt: "deploy with <private>tok_123</private> please" })?.body.text, "deploy with [private] please");

  const tool = toWorkerRequest("PostToolUse", { ...base, tool_name: "Read", tool_input: { note: "<private>x</private>" }, tool_response: { text: "y".repeat(25_000) } });
  assert.deepEqual(tool?.body.toolInput, { note: "[private]" });
  // The middle is cut: the start and the end of a long result are both kept.
  assert.match((tool?.body.toolResponse as any).text, /^y{12000} \[truncated 5000 chars\] y{8000}$/);
  assert.equal(tool?.body.isError, false);

  const failed = toWorkerRequest("PostToolUseFailure", { ...base, tool_name: "Bash", error: "boom", is_interrupt: true });
  assert.deepEqual([failed?.body.isError, failed?.body.toolResponse], [true, { error: "boom", interrupted: true }]);

  assert.equal(toWorkerRequest("PostToolUse", { ...base }), null);
  assert.equal(toWorkerRequest("PostToolUse", { cwd: "/w", tool_name: "Read" }), null);
  assert.equal(toWorkerRequest("Notification", { ...base }), null);
  assert.equal(toWorkerRequest("Stop", null), null);
  assert.deepEqual(toWorkerRequest("Stop", { ...base })?.body, { sessionId: "s1", cwd: "/w", host: "claude-code" });
});

test("tool results are reduced to what the input does not already say", () => {
  const file = "/w/src/a.ts";
  // Shapes as Claude Code sends them.
  assert.equal(compactToolResponse("Read", { type: "text", file: { filePath: file, content: "const a = 1;\n", numLines: 1, startLine: 1, totalLines: 1 } }), "const a = 1;\n");
  assert.equal(compactToolResponse("Read", { type: "text", file: { filePath: file, content: "x\ny", numLines: 2, startLine: 10, totalLines: 400 } }), "[lines 10 to 11 of 400]\nx\ny");
  const edit = { filePath: file, oldString: "a = 1", newString: "a = 2", originalFile: "the whole file ".repeat(500), structuredPatch: [], userModified: false, replaceAll: false };
  assert.equal(compactToolResponse("Edit", edit), "File updated.");
  assert.match(compactToolResponse("Edit", { ...edit, userModified: true }) as string, /user changed the edit/);
  assert.equal(compactToolResponse("Write", { type: "create", filePath: file, content: "big", structuredPatch: [], originalFile: null }), "File created.");
  assert.equal(compactToolResponse("Write", { type: "update", filePath: file, content: "big", structuredPatch: [], originalFile: "old" }), "File overwritten.");
  assert.equal(compactToolResponse("Bash", { stdout: "ok\n", stderr: "", interrupted: false, isImage: false }), "ok");
  assert.equal(compactToolResponse("Bash", { stdout: "", stderr: "warn", interrupted: true }), "[stderr]\nwarn\n[interrupted]");
  assert.equal(compactToolResponse("Bash", { stdout: "", stderr: "", interrupted: false }), "(no output)");
  // Unknown tools and unexpected shapes pass through untouched.
  const grep = { mode: "files_with_matches", filenames: ["a.ts"], numFiles: 1 };
  assert.equal(compactToolResponse("Grep", grep), grep);
  assert.deepEqual(compactToolResponse("Read", { type: "image" }), { type: "image" });
  assert.equal(compactToolResponse("Edit", "plain text"), "plain text");

  const sent = toWorkerRequest("PostToolUse", { session_id: "s1", cwd: "/w", tool_name: "Edit", tool_input: { file_path: file, old_string: "a = 1", new_string: "a = 2" }, tool_response: edit });
  assert.equal(sent?.body.toolResponse, "File updated.");
});

test("memory tools work end to end against the worker", async () => {
  const { tool, call, store, close } = await start();
  try {
    assert.deepEqual(await tool("decisions", {}), { text: 'No knowledge is recorded for "shop" yet.', isError: false });

    const saved = await tool("remember", { statement: "Cart totals are cached per price version", kind: "gotcha", rationale: "Prices change.", files: ["/work/shop/src/cart/total.ts"] });
    assert.match(saved.text, /^Saved as \[gotcha #1\] Cart totals are cached per price version$/);
    await tool("remember", { statement: "Always use pnpm", kind: "convention" });

    const found = await tool("search", { query: "cached totals" });
    assert.match(found.text, /^1 memories for "cached totals"/);
    assert.match(found.text, /\[gotcha #1\] Cart totals are cached per price version\n  \d{4}-\d\d-\d\d · similar in meaning/);
    assert.equal((await tool("search", { query: "kubernetes" })).text, 'No memories found for "kubernetes".');

    assert.match((await tool("get", { ids: [1] })).text, /Rationale: Prices change\./);
    // get names the files a memory touched, so it says where it was learned.
    const retries = store.addMemory({ type: "knowledge", kind: "fact", project: "shop", title: "Webhook retries", statement: "A webhook retry skips ids that were already handled.", narrative: "Otherwise the email is sent again.", files: [{ path: "src/webhooks/retry.ts", mode: "modified" }, { path: "src/webhooks/log.ts", mode: "read" }] });
    assert.match((await tool("get", { ids: [retries.id] })).text, /\nFiles: src\/webhooks\/log\.ts \(read\), src\/webhooks\/retry\.ts \(modified\)\n/);
    assert.doesNotMatch((await tool("get", { ids: [1] })).text, /Files:/);
    assert.match((await tool("decisions", { file: "src/cart/total.ts" })).text, /^Memory about src\/cart\/total\.ts .*\n- \[gotcha #1\]/);
    assert.equal((await tool("decisions", { file: "src/other.ts" })).text, "No current knowledge is recorded for src/other.ts.");
    assert.match((await tool("decisions", {})).text, /\[gotcha #1\][\s\S]*\[convention #2\]|\[convention #2\][\s\S]*\[gotcha #1\]/);
    assert.match((await tool("why", { id: 1 })).text, /Applies to: src\/cart\/total\.ts[\s\S]*No linked evidence recorded\./);
    assert.match((await tool("history", { id: 1 })).text, /No earlier or later versions recorded\./);

    assert.match((await tool("retract", { id: 1, reason: "caching was removed" })).text, /#1 is now marked retracted/);
    assert.equal((await tool("decisions", { file: "src/cart/total.ts" })).text, "No current knowledge is recorded for src/cart/total.ts.");
    assert.match((await tool("search", { query: "cached totals" })).text, /\[gotcha #1\] \(RETRACTED\).*\n.*retracted: recorded as wrong/);

    // Errors reach the agent as readable text, not a crash.
    assert.deepEqual(await tool("why", { id: 999 }), { text: "Memory 999 does not exist.", isError: true });
    assert.match((await tool("history", { id: 1 })).text, /\(RETRACTED\).*\n  retracted because: caching was removed\nNo earlier or later versions recorded\./);
    assert.deepEqual(await tool("retract", { id: 1, reason: "again" }), { text: "Memory 1 is already retracted.", isError: true });
    assert.equal((await tool("remember", { statement: "x", kind: "rumour" })).isError, true);
    assert.equal((await tool("get", { ids: [] })).isError, true);
    assert.deepEqual(await tool("nope", {}), { text: 'Unknown tool "nope".', isError: true });
    assert.equal((await call("POST", "/v1/search", { cwd: "/work/shop", query: "x", limit: -1 })).status, 400);
  } finally {
    close();
  }
});

test("hooks get session context and one-time file context from the worker", async () => {
  const { tool, call, close } = await start();
  try {
    const session = toContextRequest("SessionStart", { session_id: "s9", cwd: "/work/shop" });
    assert.ok(session);
    assert.deepEqual((await call("POST", session.path, session.body)).json, { text: null });

    await tool("remember", { statement: "Cache key must include priceVersion", kind: "gotcha", files: ["src/cart/total.ts"] });
    assert.match((await call("POST", session.path, session.body)).json.text, /^# Memory for project "shop"[\s\S]*\[gotcha #1\] Cache key must include priceVersion/);

    const read = toContextRequest("PreToolUse", { session_id: "s9", cwd: "/work/shop", tool_name: "Read", tool_input: { file_path: "/work/shop/src/cart/total.ts" } });
    assert.ok(read);
    assert.equal(read.hookEventName, "PreToolUse");
    assert.match((await call("POST", read.path, read.body)).json.text, /^Memory about src\/cart\/total\.ts/);
    assert.deepEqual((await call("POST", read.path, read.body)).json, { text: null }, "the same file is not announced twice in a session");

    // A shell command that names files gets the same context, once, and shared knowledge is not repeated per file.
    await tool("remember", { statement: "Tax is rounded on the order total", kind: "decision", files: ["src/cart/tax.ts", "src/cart/total.ts"] });
    const shell = (command: string) => toContextRequest("PreToolUse", { session_id: "s10", cwd: "/work/shop", tool_name: "Bash", tool_input: { command } });
    const cat = shell("cat src/cart/total.ts ./src/cart/tax.ts | head -50 && sed -n 1,5p /work/shop/README.md");
    assert.equal(cat?.path, "/v1/context/command");
    const text = (await call("POST", cat!.path, cat!.body)).json.text as string;
    assert.match(text, /^Memory about src\/cart\/total\.ts[\s\S]*Tax is rounded[\s\S]*priceVersion/);
    assert.equal(text.match(/Tax is rounded/g)?.length, 1);
    assert.doesNotMatch(text, /Memory about src\/cart\/tax\.ts/, "nothing new to say about the second file");
    assert.deepEqual((await call("POST", cat!.path, cat!.body)).json, { text: null });

    // A command that names no file is looked up for what is known about the command itself, and usually gets nothing.
    const status = shell("ls -la && git status");
    assert.equal(status?.path, "/v1/context/command");
    assert.deepEqual((await call("POST", status!.path, status!.body)).json, { text: null });
    // Tools without a file path and events that carry no context ask for nothing.
    assert.equal(shell("   "), null);
    assert.equal(toContextRequest("PreToolUse", { session_id: "s9", cwd: "/w", tool_name: "Grep", tool_input: { pattern: "x" } }), null);
    assert.equal(toContextRequest("Stop", { session_id: "s9", cwd: "/w" }), null);
    assert.equal(toContextRequest("SessionStart", { cwd: "/w" }), null);
  } finally {
    close();
  }
});

const SAY_WHY = "For relate-coding-memory: when you choose between approaches, run into a trap or a surprise, or get a failing command to work, say why or what fixed it in one short line before moving on.";

test("a session is asked to say why only where what the agent writes between tool calls is read", async () => {
  const { tool, call, close } = await start({ readsAgentText: (host) => host === "claude-code" });
  try {
    const context = async (host: string) => (await call("POST", "/v1/context/session", { cwd: "/work/shop", host })).json.text;
    assert.equal(await context("claude-code"), SAY_WHY);
    assert.equal(await context("codex"), null);

    await tool("remember", { statement: "Cache key must include priceVersion", kind: "gotcha", files: ["src/cart/total.ts"] });
    const later = await context("claude-code");
    assert.match(later, /^# Memory for project "shop"/);
    assert.ok(later.endsWith(`\n\n${SAY_WHY}`));
    assert.match(await context("codex"), /priceVersion[^\n]*$/, "memory alone");
  } finally {
    close();
  }
});

test("a project switched off is not recorded and gets no context, until it is switched on again", async () => {
  const { call, store, close } = await start({ readsAgentText: () => true });
  try {
    const notes = { sessionId: "s1", cwd: "/work/notes", host: "claude-code" };
    assert.deepEqual((await call("POST", "/v1/project/memory", { cwd: "/work/notes" })).json, { project: "notes", memory: "on" });
    assert.deepEqual((await call("POST", "/v1/project/memory", { cwd: "/work/notes", memory: "off" })).json, { project: "notes", memory: "off" });
    assert.equal((await call("POST", "/v1/project/memory", { cwd: "/work/notes", memory: "maybe" })).status, 400);
    await call("POST", "/v1/session/start", notes);
    await call("POST", "/v1/prompt", { ...notes, text: "draft a birthday message for my sister" });
    await call("POST", "/v1/tool", { ...notes, toolName: "Read", toolInput: {}, toolResponse: "x" });
    await call("POST", "/v1/session/stop", { ...notes, lastAssistantMessage: "Done." });
    await call("POST", "/v1/flush");
    assert.deepEqual([store.getSession("s1"), store.stats().memories], [undefined, 0]);
    assert.deepEqual((await call("POST", "/v1/context/session", { cwd: "/work/notes", host: "claude-code" })).json, { text: null });

    // Switched on, the running session is recorded from its next event.
    await call("POST", "/v1/project/memory", { cwd: "/work/notes", memory: "on" });
    await call("POST", "/v1/prompt", { ...notes, text: "now fix the build script" });
    await call("POST", "/v1/tool", { ...notes, toolName: "Read", toolInput: {}, toolResponse: "x" });
    await call("POST", "/v1/session/stop", { ...notes, lastAssistantMessage: "Fixed." });
    await call("POST", "/v1/flush");
    assert.deepEqual([store.sessionPrompts("s1").map((p) => p.text), store.stats().memories], [["now fix the build script"], 1]);
  } finally {
    close();
  }
});

test("a recall-only worker serves memory but records nothing", async () => {
  const { tool, call, store, close } = await start({ captureEnabled: false });
  try {
    const session = { sessionId: "s1", cwd: "/work/shop", host: "claude-code" };
    for (const [route, extra] of [
      ["/v1/session/start", {}],
      ["/v1/prompt", { text: "fix the cart totals please" }],
      ["/v1/tool", { toolName: "Read", toolInput: {}, toolResponse: "x" }],
      ["/v1/session/stop", { lastAssistantMessage: "Done." }],
      ["/v1/session/end", {}],
    ] as const) {
      assert.equal((await call("POST", route, { ...session, ...extra })).status, 200, route);
    }
    assert.deepEqual([store.stats().sessions, store.stats().memories], [0, 0]);
    // Nothing is recorded, so the session is not asked to say why.
    assert.deepEqual((await call("POST", "/v1/context/session", { cwd: "/work/shop", host: "claude-code" })).json, { text: null });

    // Explicit writes and every read still work.
    await tool("remember", { statement: "Cache key must include priceVersion", kind: "gotcha", files: ["src/cart/total.ts"] });
    const read = toContextRequest("PreToolUse", { session_id: "s1", cwd: "/work/shop", tool_name: "Read", tool_input: { file_path: "/work/shop/src/cart/total.ts" } });
    assert.match((await call("POST", read!.path, read!.body)).json.text, /priceVersion/);
  } finally {
    close();
  }
});

test("every tool has a route the worker serves", async () => {
  const { call, close } = await start();
  try {
    assert.deepEqual(TOOLS.map((t) => t.name), ["search", "get", "decisions", "why", "history", "remember", "retract"]);
    for (const t of TOOLS) {
      const res = await call("POST", t.route, {});
      assert.notEqual(res.status, 404, `${t.name} -> ${t.route}`);
    }
  } finally {
    close();
  }
});

test("remember takes how things are run here, and the next session is given it under its own heading", async () => {
  const { tool, call, close } = await start();
  try {
    const command = await tool("remember", { statement: "Run the tests with: pnpm test", kind: "procedure", rationale: "npm test does not see the workspace." });
    assert.deepEqual(command, { text: "Saved as [procedure #1] Run the tests with: pnpm test", isError: false });
    assert.equal((await tool("remember", { statement: "The tests need Node 22 or later", kind: "environment" })).text, "Saved as [environment #2] The tests need Node 22 or later");
    await tool("remember", { statement: "Always use pnpm", kind: "convention" });

    assert.match((await tool("decisions", {})).text, /\[procedure #1\] Run the tests with: pnpm test/);
    assert.match((await tool("search", { query: "run the tests" })).text, /\[procedure #1\] Run the tests with: pnpm test/);
    const context = (await call("POST", "/v1/context/session", { cwd: "/work/shop", host: "codex" })).json.text as string;
    assert.match(context, /## What currently holds\n- \[convention #3\] Always use pnpm\n\n## Running things here\n- \[environment #2\] The tests need Node 22 or later\n- \[procedure #1\] Run the tests with: pnpm test$/);

    // It is replaced like any other knowledge.
    const replaced = await tool("remember", { statement: "Run the tests with: pnpm vitest run", kind: "procedure", supersedes: 1 });
    assert.equal(replaced.text, "Saved as [procedure #4] Run the tests with: pnpm vitest run (superseded #1)");
    assert.doesNotMatch((await call("POST", "/v1/context/session", { cwd: "/work/shop", host: "codex" })).json.text, /pnpm test/);
  } finally {
    close();
  }
});

test("remember replaces knowledge on request and refuses a replacement of something that does not exist", async () => {
  const { tool, close } = await start();
  try {
    await tool("remember", { statement: "Deploys go out on Fridays", kind: "convention" });
    const missing = await tool("remember", { statement: "Deploys go out on Tuesdays", kind: "convention", supersedes: 42 });
    assert.deepEqual(missing, { text: "Memory 42 does not exist.", isError: true });
    assert.doesNotMatch((await tool("decisions", {})).text, /Tuesdays/, "nothing was written by the failed call");

    const replaced = await tool("remember", { statement: "Deploys go out on Tuesdays", kind: "convention", supersedes: 1 });
    assert.equal(replaced.text, "Saved as [convention #2] Deploys go out on Tuesdays (superseded #1)");
    assert.match((await tool("history", { id: 2 })).text, /\[convention #1\] \(SUPERSEDED\) Deploys go out on Fridays\n  replaced because: replaced explicitly\n.*\[convention #2\] Deploys go out on Tuesdays/);
    const current = (await tool("decisions", {})).text;
    assert.match(current, /Tuesdays/);
    assert.doesNotMatch(current, /Fridays/);

    // Replacing something that was already replaced points at what is current instead of writing a second successor.
    const stale = await tool("remember", { statement: "Deploys go out on Mondays", kind: "convention", supersedes: 1 });
    assert.deepEqual(stale, { text: "Memory 1 is already superseded; its current version is #2.", isError: true });
    assert.doesNotMatch((await tool("decisions", {})).text, /Mondays/);
  } finally {
    close();
  }
});

test("the worker exports to a file and a fresh worker imports it", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "export-"));
  const file = path.join(dir, "backup.jsonl");
  const first = await start();
  const second = await start();
  try {
    await first.tool("remember", { statement: "Deploys go out on Tuesdays", kind: "convention" });
    await first.tool("remember", { statement: "Cache key includes priceVersion", kind: "gotcha", files: ["src/cart/total.ts"] });

    assert.equal((await first.call("POST", "/v1/export", { path: "relative.jsonl" })).status, 400);
    const exported = await first.call("POST", "/v1/export", { path: file });
    assert.equal(exported.status, 200);
    assert.ok(existsSync(file) && !existsSync(`${file}.partial`));
    assert.equal(statSync(file).mode & 0o077, 0, "the backup is readable only by its owner");

    assert.equal((await second.call("POST", "/v1/import", { path: path.join(dir, "missing.jsonl") })).status, 404);
    const imported = await second.call("POST", "/v1/import", { path: file });
    assert.deepEqual([imported.json.nodes, imported.json.relationships], [exported.json.nodes, exported.json.relationships]);
    assert.deepEqual((await second.call("POST", "/v1/status", {})).json.stats, (await first.call("POST", "/v1/status", {})).json.stats);
    // Search works on the imported data without any further step.
    assert.match((await second.tool("search", { query: "priceVersion" })).text, /\[gotcha #2\] Cache key includes priceVersion/);
    // Importing again into the now non-empty store is refused.
    assert.equal((await second.call("POST", "/v1/import", { path: file })).status, 400);
  } finally {
    first.close();
    second.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("what is known about a command is shown before it runs, and what is known about an error after a call fails with it", async () => {
  const { tool, call, store, close } = await start();
  try {
    // A pitfall the user states, tied to the command.
    await tool("remember", { statement: "npm test must be run with --runInBand: parallel runs share one Redis and fail at random.", kind: "gotcha", commands: ["npm test"] });
    // One a session found, tied to the command and to the error it shows as.
    store.addMemory({
      type: "knowledge", kind: "environment", project: "shop", title: "The order tests need the database", narrative: "",
      statement: "The order tests need the Postgres container: start it with docker compose up -d db.",
      rationale: "DATABASE_URL points at localhost:5433.",
      appliesTo: { entities: [{ kind: "command", name: "pnpm test" }, { kind: "error", name: "ECONNREFUSED 127.0.0.1:5433" }] },
    });

    const before = (session: string, command: string) => toContextRequest("PreToolUse", { session_id: session, cwd: "/work/shop", tool_name: "Bash", tool_input: { command } });
    const run = before("t1", "cd /work/shop && CI=1 npm test -- test/cart.test.js 2>&1 | tail -20");
    const text = (await call("POST", run!.path, run!.body)).json.text as string;
    assert.match(text, /^Memory about running `npm test` \(recorded in earlier sessions; verify before relying on it\):\n- \[gotcha #1\] npm test must be run with --runInBand/);
    assert.doesNotMatch(text, /Postgres/, "what is known about another command is not shown");
    assert.deepEqual((await call("POST", run!.path, run!.body)).json, { text: null }, "once per session");
    assert.match((await call("POST", before("t2", "npm test")!.path, before("t2", "npm test")!.body)).json.text, /runInBand/, "and again in the next session");
    assert.deepEqual((await call("POST", before("t1", "npm run build")!.path, before("t1", "npm run build")!.body)).json, { text: null });

    // A failure whose message holds the recorded error brings the fix, whatever tool failed.
    const failed = (session: string, payload: Record<string, unknown>) => toContextRequest("PostToolUseFailure", { session_id: session, cwd: "/work/shop", ...payload });
    const refused = failed("t1", { tool_name: "Bash", tool_input: { command: "node scripts/seed.js" }, error: "Exit code 1\nError: connect   ECONNREFUSED 127.0.0.1:5433\n    at TCPConnectWrap.afterConnect" });
    assert.equal(refused?.hookEventName, "PostToolUseFailure");
    assert.equal(refused?.path, "/v1/context/failure");
    const fix = (await call("POST", refused!.path, refused!.body)).json.text as string;
    assert.match(fix, /^Memory about this failure \(recorded in earlier sessions; it may be a different cause, so check\):\n- \[environment #2\] The order tests need the Postgres container/);
    assert.match(fix, /seen with: ECONNREFUSED 127\.0\.0\.1:5433\) Why: DATABASE_URL points at localhost:5433\./);
    assert.deepEqual((await call("POST", refused!.path, refused!.body)).json, { text: null }, "said once per session");

    // A failed command with an unknown error still gets what is known about the command, even if it was shown before the run.
    const flaky = failed("t1", { tool_name: "Bash", tool_input: { command: "npm test" }, error: "Exit code 1\n3 failing" });
    assert.match((await call("POST", flaky!.path, flaky!.body)).json.text, /Memory about this failure[\s\S]*runInBand[\s\S]*seen with: npm test/);

    // Nothing known, no error text, or a call the user stopped: nothing is said.
    const unknown = failed("t3", { tool_name: "Read", tool_input: { file_path: "/work/shop/nope.ts" }, error: "File does not exist." });
    assert.deepEqual((await call("POST", unknown!.path, unknown!.body)).json, { text: null });
    assert.equal(failed("t3", { tool_name: "Bash", tool_input: { command: "npm test" } }), null);
    assert.equal(failed("t3", { tool_name: "Bash", tool_input: { command: "npm test" }, error: "Interrupted", is_interrupt: true }), null);

    // Private text never leaves the hook, in the command or in the error.
    const secret = failed("t3", { tool_name: "Bash", tool_input: { command: "deploy <private>--token abc</private>" }, error: "denied for <private>abc</private>" });
    assert.doesNotMatch(JSON.stringify(secret), /abc/);

    // A project that is switched off is told nothing.
    await call("POST", "/v1/project/memory", { cwd: "/work/shop", memory: "off" });
    const again = failed("t4", { tool_name: "Bash", tool_input: { command: "x" }, error: "connect ECONNREFUSED 127.0.0.1:5433" });
    assert.deepEqual((await call("POST", again!.path, again!.body)).json, { text: null });
  } finally {
    close();
  }
});

test("the server tells the agent to ask about a file only where no hook hands it over", () => {
  assert.match(serverInstructions(false), /Before changing a file, `decisions` with `file`/);
  assert.doesNotMatch(serverInstructions(true), /Before changing a file/);
  assert.match(serverInstructions(true), /added by itself when you open or run it/);
  for (const hooks of [true, false]) assert.match(serverInstructions(hooks), /search memory/);
});
