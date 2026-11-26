import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { test } from "node:test";
import type { Extractor } from "../src/core/capture.ts";
import { toContextRequest, toWorkerRequest } from "../src/hosts/claude-code/adapter.ts";
import { runTool, TOOLS } from "../src/mcp/tools.ts";
import { CaptureService } from "../src/pipeline/capture.ts";
import { EvolutionService } from "../src/pipeline/evolution.ts";
import { RecallService } from "../src/pipeline/recall.ts";
import { LexicalIndex } from "../src/search/lexical.ts";
import { RelateMemoryStore } from "../src/store/relate-store.ts";
import { createServer } from "../src/worker/server.ts";

const TOKEN = "test-token";

const extractor: Extractor = {
  async extractMemories(_context, events) {
    return [{ type: "event", kind: "change", title: `saw ${events.map((e) => e.toolName).join(",")}`, narrative: "", facts: [], files: [], entities: [] }];
  },
  async relateKnowledge() {
    return [];
  },
  async summarize(input) {
    return { request: input.prompts[0] ?? "", learned: "", completed: "done", nextSteps: "" };
  },
};

async function start() {
  const store = RelateMemoryStore.open(":memory:");
  const recall = new RecallService(store, { lexical: new LexicalIndex() });
  const capture = new CaptureService(store, extractor, { batchSize: 2, onMemoryStored: (m) => recall.index(m), onSessionEnd: (id) => recall.forgetSession(id) });
  const resolveProject = (cwd: string) => ({ root: cwd, project: path.basename(cwd) });
  const evolution = new EvolutionService(store, extractor, recall);
  const server = createServer({ capture, store, recall, evolution, resolveProject, token: TOKEN, log: () => {} });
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
    assert.deepEqual(recent.json.summaries.map((s: any) => [s.request, s.completed]), [["tidy the cart module", "done"]]);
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
    // Nothing above created anything.
    assert.deepEqual((await call("GET", "/v1/memories/recent?project=x")).json, { memories: [], summaries: [] });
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
  assert.match((tool?.body.toolResponse as any).text, /^y{20000} \[truncated 5000 chars\]$/);
  assert.equal(tool?.body.isError, false);

  const failed = toWorkerRequest("PostToolUseFailure", { ...base, tool_name: "Bash", error: "boom", is_interrupt: true });
  assert.deepEqual([failed?.body.isError, failed?.body.toolResponse], [true, { error: "boom", interrupted: true }]);

  assert.equal(toWorkerRequest("PostToolUse", { ...base }), null);
  assert.equal(toWorkerRequest("PostToolUse", { cwd: "/w", tool_name: "Read" }), null);
  assert.equal(toWorkerRequest("Notification", { ...base }), null);
  assert.equal(toWorkerRequest("Stop", null), null);
  assert.deepEqual(toWorkerRequest("Stop", { ...base })?.body, { sessionId: "s1", cwd: "/w", host: "claude-code" });
});

test("memory tools work end to end against the worker", async () => {
  const { tool, call, close } = await start();
  try {
    assert.deepEqual(await tool("decisions", {}), { text: 'No knowledge is recorded for "shop" yet.', isError: false });

    const saved = await tool("remember", { statement: "Cart totals are cached per price version", kind: "gotcha", rationale: "Prices change.", files: ["/work/shop/src/cart/total.ts"] });
    assert.match(saved.text, /^Saved as \[gotcha #1\] Cart totals are cached per price version$/);
    await tool("remember", { statement: "Always use pnpm", kind: "convention" });

    const found = await tool("search", { query: "cached totals" });
    assert.match(found.text, /^1 memories for "cached totals"/);
    assert.match(found.text, /\[gotcha #1\] Cart totals are cached per price version\n  \d{4}-\d\d-\d\d · matches the words/);
    assert.equal((await tool("search", { query: "kubernetes" })).text, 'No memories found for "kubernetes".');

    assert.match((await tool("get", { ids: [1] })).text, /Rationale: Prices change\./);
    assert.match((await tool("decisions", { file: "src/cart/total.ts" })).text, /^Memory about src\/cart\/total\.ts .*\n- \[gotcha #1\]/);
    assert.equal((await tool("decisions", { file: "src/other.ts" })).text, "No current knowledge is recorded for src/other.ts.");
    assert.match((await tool("decisions", {})).text, /\[gotcha #1\][\s\S]*\[convention #2\]|\[convention #2\][\s\S]*\[gotcha #1\]/);
    assert.match((await tool("why", { id: 1 })).text, /Applies to: src\/cart\/total\.ts[\s\S]*No linked evidence recorded\./);
    assert.match((await tool("history", { id: 1 })).text, /No earlier or later versions recorded\./);
    assert.match((await tool("timeline", { id: 1, before: 2, after: 2 })).text, /^> \d{4}-\d\d-\d\d \[gotcha #1\].*\n- \d{4}-\d\d-\d\d \[convention #2\]/);

    assert.match((await tool("retract", { id: 1, reason: "caching was removed" })).text, /#1 is now marked retracted/);
    assert.equal((await tool("decisions", { file: "src/cart/total.ts" })).text, "No current knowledge is recorded for src/cart/total.ts.");
    assert.match((await tool("search", { query: "cached totals" })).text, /\[gotcha #1\] \(RETRACTED\).*\n.*retracted: recorded as wrong/);

    // Errors reach the agent as readable text, not a crash.
    assert.deepEqual(await tool("why", { id: 999 }), { text: "Memory 999 does not exist.", isError: true });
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

    // Tools without a file path, and events that carry no context, ask for nothing.
    assert.equal(toContextRequest("PreToolUse", { session_id: "s9", cwd: "/w", tool_name: "Bash", tool_input: { command: "ls" } }), null);
    assert.equal(toContextRequest("Stop", { session_id: "s9", cwd: "/w" }), null);
    assert.equal(toContextRequest("SessionStart", { cwd: "/w" }), null);
  } finally {
    close();
  }
});

test("every tool has a route the worker serves", async () => {
  const { call, close } = await start();
  try {
    for (const t of TOOLS) {
      const res = await call("POST", t.route, {});
      assert.notEqual(res.status, 404, `${t.name} -> ${t.route}`);
    }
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
    assert.match((await tool("history", { id: 2 })).text, /\[convention #1\] \(SUPERSEDED\) Deploys go out on Fridays\n  replaced because: replaced explicitly with the remember tool\n.*\[convention #2\] Deploys go out on Tuesdays/);
    const current = (await tool("decisions", {})).text;
    assert.match(current, /Tuesdays/);
    assert.doesNotMatch(current, /Fridays/);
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
