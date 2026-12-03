import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import type { ExtractionContext, Extractor, ToolEvent } from "../src/core/capture.ts";
import type { HostAdapter } from "../src/core/host.ts";
import { codex, parsePatch } from "../src/hosts/codex/adapter.ts";
import { cursor } from "../src/hosts/cursor/adapter.ts";
import { gemini } from "../src/hosts/gemini/adapter.ts";
import { HOSTS } from "../src/hosts/index.ts";
import { defaultDataDir } from "../src/config.ts";
import { configFiles, configureHost, hookCommand, mergeFlatHooks, mergeGroupedHooks, mergeMcpServers, prepareRuntime, setCodexMcpTable, stableNodePath } from "../src/hosts/install.ts";
import { projectDirFrom } from "../src/mcp/project-dir.ts";
import { CaptureService } from "../src/pipeline/capture.ts";
import { EvolutionService } from "../src/pipeline/evolution.ts";
import { RecallService } from "../src/pipeline/recall.ts";
import { LexicalIndex } from "../src/search/lexical.ts";
import { RelateMemoryStore } from "../src/store/relate-store.ts";
import { olderThan } from "../src/worker/client.ts";
import { createServer } from "../src/worker/server.ts";

const TOKEN = "test-token";
const ROOT = "/work/shop";

/** A worker on the in-memory store whose extractor records what it was shown. */
async function start() {
  const batches: { context: ExtractionContext; events: ToolEvent[] }[] = [];
  const extractor: Extractor = {
    async extractMemories(context, events) {
      batches.push({ context, events });
      return [];
    },
    async relateKnowledge() {
      return [];
    },
  };
  const store = RelateMemoryStore.open(":memory:");
  const recall = new RecallService(store, { lexical: new LexicalIndex() });
  const capture = new CaptureService(store, extractor, { onMemoryStored: (m) => recall.index(m) });
  const evolution = new EvolutionService(store, extractor, recall);
  const server = createServer({ capture, store, recall, evolution, resolveProject: (cwd) => ({ root: cwd, project: path.basename(cwd) }), token: TOKEN, log: () => {} });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const call = async (route: string, body: unknown = {}) => {
    const res = await fetch(base + route, { method: "POST", headers: { "content-type": "application/json", "x-relate-memory-token": TOKEN }, body: JSON.stringify(body) });
    assert.equal(res.status, 200, route);
    return (await res.json()) as any;
  };
  /** One hook run, as hook.ts does it: record, then ask for context and format it for the host. */
  const hook = async (adapter: HostAdapter, event: string, payload: Record<string, unknown>) => {
    for (const request of adapter.capture(event, payload)) await call(request.path, request.body);
    const context = adapter.context(event, payload);
    const reply = context ? await call(context.path, context.body) : {};
    return adapter.output(event, typeof reply.text === "string" && reply.text ? { context: reply.text } : {});
  };
  return { call, hook, batches, close: () => server.close() };
}

const PATCH = `*** Begin Patch
*** Update File: src/cart/total.ts
@@ export function total(cart)
-  return sum(cart.lines);
+  return round(sum(cart.lines));
@@
 const TAX = 0.2;
+const ROUNDING = 2;
*** Add File: src/cart/round.ts
+export const round = (n: number) => Math.round(n * 100) / 100;
*** Delete File: src/cart/legacy.ts
*** End Patch`;

test("a Codex patch is read as one edit per file", () => {
  assert.deepEqual(parsePatch(PATCH), [
    {
      path: "src/cart/total.ts",
      kind: "update",
      hunks: [
        { before: "  return sum(cart.lines);", after: "  return round(sum(cart.lines));" },
        { before: "const TAX = 0.2;", after: "const TAX = 0.2;\nconst ROUNDING = 2;" },
      ],
    },
    { path: "src/cart/round.ts", kind: "add", hunks: [{ before: "", after: "export const round = (n: number) => Math.round(n * 100) / 100;" }] },
    { path: "src/cart/legacy.ts", kind: "delete", hunks: [] },
  ]);
  assert.deepEqual(parsePatch("*** Begin Patch\n*** Update File: a.ts\n*** Move to: b.ts\n@@\n-x\n+y\n*** End Patch")[0], { path: "a.ts", kind: "update", movedTo: "b.ts", hunks: [{ before: "x", after: "y" }] });
  assert.deepEqual(parsePatch("not a patch"), []);
});

test("a Codex session is recorded in the shared tool vocabulary and gets context back", async () => {
  const { call, hook, batches, close } = await start();
  const base = { session_id: "c1", cwd: ROOT, model: "gpt" };
  try {
    assert.equal(await hook(codex, "SessionStart", { ...base, source: "startup" }), null, "nothing remembered yet, nothing written");
    await hook(codex, "UserPromptSubmit", { ...base, prompt: "round the cart total to cents" });
    await hook(codex, "PostToolUse", { ...base, tool_name: "Bash", tool_input: { command: ["bash", "-lc", "cat src/cart/total.ts"] }, tool_response: "export function total" });
    await hook(codex, "PostToolUse", { ...base, tool_name: "apply_patch", tool_input: { command: PATCH }, tool_response: "Success" });
    // The plan list and this plugin's own tools are not work.
    await hook(codex, "PostToolUse", { ...base, tool_name: "update_plan", tool_input: {}, tool_response: "ok" });
    await hook(codex, "PostToolUse", { ...base, tool_name: "mcp__relate-coding-memory__search", tool_input: { query: "rounding" }, tool_response: "none" });
    await hook(codex, "Stop", { ...base, last_assistant_message: "Totals are rounded now." });
    await call("/v1/flush");

    assert.equal(batches.length, 1);
    assert.equal(batches[0]!.context.agentMessage, "Totals are rounded now.");
    assert.deepEqual(
      batches[0]!.events.map((e) => [e.toolName, (e.input as any).file_path ?? (e.input as any).command]),
      [
        ["Bash", "cat src/cart/total.ts"],
        ["MultiEdit", `${ROOT}/src/cart/total.ts`],
        ["Write", `${ROOT}/src/cart/round.ts`],
        ["Delete", `${ROOT}/src/cart/legacy.ts`],
      ],
    );
    assert.deepEqual((batches[0]!.events[1]!.input as any).edits[0], { old_string: "  return sum(cart.lines);", new_string: "  return round(sum(cart.lines));" });

    // Memory comes back at session start, before a shell command that names a file, and before a patch.
    await call("/v1/remember", { cwd: ROOT, statement: "Totals are rounded to cents in total()", kind: "decision", files: ["src/cart/total.ts"] });
    const started = (await hook(codex, "SessionStart", { ...base, session_id: "c2" })) as any;
    assert.equal(started.hookSpecificOutput.hookEventName, "SessionStart");
    assert.match(started.hookSpecificOutput.additionalContext, /Totals are rounded to cents/);
    const patching = (await hook(codex, "PreToolUse", { ...base, session_id: "c2", tool_name: "apply_patch", tool_input: { command: PATCH } })) as any;
    assert.equal(patching.hookSpecificOutput.hookEventName, "PreToolUse");
    assert.match(patching.hookSpecificOutput.additionalContext, /^Memory about src\/cart\/total\.ts/);
    assert.equal(await hook(codex, "PreToolUse", { ...base, session_id: "c2", tool_name: "Bash", tool_input: { command: "sed -n 1,9p src/cart/total.ts" } }), null, "a file is announced once per session");
    // A command that names no file is still looked up: memory may know something about the command itself.
    assert.deepEqual(codex.context("PreToolUse", { ...base, tool_name: "Bash", tool_input: { command: "git status" } }), { path: "/v1/context/command", body: { sessionId: "c1", cwd: "/work/shop", command: "git status" } });
    assert.equal(codex.context("PreToolUse", { ...base, tool_name: "Bash", tool_input: { command: "  " } }), null);
    assert.equal(codex.context("PreToolUse", { ...base, tool_name: "web_search", tool_input: {} }), null);

    assert.deepEqual(codex.output("SessionStart", { notice: "installing" }), { systemMessage: "installing" });
    assert.equal(codex.output("Stop", { notice: "installing" }), null);
    assert.deepEqual(codex.capture("PostToolUse", { cwd: ROOT, tool_name: "Bash" }), [], "no session id, nothing to record");
  } finally {
    close();
  }
});

test("Gemini CLI events and tools are translated, and file context rides on the tool result", async () => {
  const { call, hook, batches, close } = await start();
  const base = { session_id: "g1", cwd: ROOT };
  try {
    await call("/v1/remember", { cwd: ROOT, statement: "Cache key must include priceVersion", kind: "gotcha", files: ["src/cart/total.ts"] });
    const started = (await hook(gemini, "SessionStart", { ...base, source: "startup" })) as any;
    assert.match(started.hookSpecificOutput.additionalContext, /priceVersion/);
    await hook(gemini, "BeforeAgent", { ...base, prompt: "cache the cart total" });
    const read = (await hook(gemini, "AfterTool", {
      ...base,
      tool_name: "read_file",
      tool_input: { file_path: `${ROOT}/src/cart/total.ts` },
      tool_response: { llmContent: "export function total() {}", returnDisplay: "Read 1 line" },
    })) as any;
    assert.equal(read.hookSpecificOutput.hookEventName, "AfterTool");
    assert.match(read.hookSpecificOutput.additionalContext, /^Memory about src\/cart\/total\.ts/);
    await hook(gemini, "AfterTool", { ...base, tool_name: "replace", tool_input: { file_path: `${ROOT}/src/cart/total.ts`, old_string: "a", new_string: "b" }, tool_response: { llmContent: "Replaced" } });
    await hook(gemini, "AfterTool", { ...base, tool_name: "run_shell_command", tool_input: { command: "npm test" }, tool_response: { llmContent: "", error: { message: "exit 1" } } });
    await hook(gemini, "AfterTool", { ...base, tool_name: "mcp_relate-coding-memory_search", tool_input: { query: "cache" }, tool_response: { llmContent: "..." } });
    await hook(gemini, "AfterTool", { ...base, tool_name: "write_todos", tool_input: { todos: [] }, tool_response: { llmContent: "ok" } });
    await hook(gemini, "AfterAgent", { ...base, prompt: "cache the cart total", prompt_response: "Cached per price version." });
    await call("/v1/flush");

    assert.equal(batches[0]!.context.agentMessage, "Cached per price version.");
    assert.deepEqual(
      batches[0]!.events.map((e) => [e.toolName, e.isError]),
      [
        ["Read", false],
        ["Edit", false],
        ["Bash", true],
      ],
    );
    assert.equal(gemini.context("BeforeTool", { ...base, tool_name: "read_file", tool_input: { file_path: "a.ts" } }), null, "Gemini cannot add context before a tool");
    assert.equal(gemini.output("AfterAgent", {}), null);
  } finally {
    close();
  }
});

test("Cursor payloads are read by their own field names", async () => {
  const { call, hook, batches, close } = await start();
  const base = { conversation_id: "u1", generation_id: "gen", workspace_roots: [ROOT], hook_event_name: "x" };
  try {
    await call("/v1/remember", { cwd: ROOT, statement: "Cache key must include priceVersion", kind: "gotcha", files: ["src/cart/total.ts"] });
    assert.match(((await hook(cursor, "sessionStart", { ...base, session_id: "u1" })) as any).additional_context, /priceVersion/);
    assert.deepEqual(await hook(cursor, "beforeSubmitPrompt", { ...base, prompt: "cache the cart total" }), { continue: true });

    const read = (await hook(cursor, "postToolUse", { ...base, cwd: ROOT, tool_name: "Read", tool_input: { target_file: "src/cart/total.ts" }, tool_output: '{"content":"export function total() {}"}' })) as any;
    assert.match(read.additional_context, /^Memory about src\/cart\/total\.ts/);
    await hook(cursor, "postToolUse", { ...base, cwd: ROOT, tool_name: "Shell", tool_input: { command: "npm test", working_directory: ROOT }, tool_output: "ok" });
    // The write itself arrives twice; the copy with the changed lines is the one kept.
    await hook(cursor, "postToolUse", { ...base, cwd: ROOT, tool_name: "Write", tool_input: { file_path: `${ROOT}/src/cart/total.ts` }, tool_output: "{}" });
    await hook(cursor, "afterFileEdit", { ...base, file_path: `${ROOT}/src/cart/total.ts`, edits: [{ old_string: "sum(lines)", new_string: "cached(sum(lines))" }] });
    await hook(cursor, "postToolUseFailure", { ...base, cwd: ROOT, tool_name: "Write", tool_input: { file_path: `${ROOT}/x.ts` }, error_message: "denied", failure_type: "permission_denied" });
    await hook(cursor, "postToolUse", { ...base, cwd: ROOT, tool_name: "MCP:search", tool_input: "{}", tool_output: "{}" });
    // What the agent said arrives apart from the end of the turn; the last message is the closing one.
    await hook(cursor, "afterAgentResponse", { ...base, text: "Looking at the cart." });
    await hook(cursor, "afterAgentResponse", { ...base, text: "Cached per price version." });
    assert.equal(await hook(cursor, "stop", { ...base, status: "completed" }), null);
    await call("/v1/flush");

    assert.equal(batches[0]!.context.agentMessage, "Cached per price version.");
    assert.deepEqual(
      batches[0]!.events.map((e) => [e.toolName, e.isError, (e.input as any).file_path ?? (e.input as any).command]),
      [
        ["Read", false, "src/cart/total.ts"],
        ["Bash", false, "npm test"],
        ["Edit", false, `${ROOT}/src/cart/total.ts`],
        ["Write", true, `${ROOT}/x.ts`],
      ],
    );
    // The result arrives as a JSON string and is handed on decoded.
    assert.deepEqual(cursor.capture("postToolUse", { ...base, cwd: ROOT, tool_name: "Grep", tool_input: { pattern: "x" }, tool_output: '{"matches":2}' })[0]?.body.toolResponse, { matches: 2 });
    assert.deepEqual(cursor.capture("postToolUse", { conversation_id: "u1", tool_name: "Read" }), [], "no workspace, nothing to record");

    // The kept message belongs to its turn: a later turn that ends without one has none.
    await hook(cursor, "beforeSubmitPrompt", { ...base, prompt: "now do the same for the tax line" });
    await hook(cursor, "postToolUse", { ...base, cwd: ROOT, tool_name: "Shell", tool_input: { command: "npm test" }, tool_output: "ok" });
    await hook(cursor, "stop", { ...base, status: "aborted" });
    await call("/v1/flush");
    assert.equal(batches[1]!.context.agentMessage, undefined);
  } finally {
    close();
  }
});

test("every host has an adapter under the name its hooks are installed with", () => {
  assert.deepEqual(Object.keys(HOSTS).sort(), ["claude-code", "codex", "cursor", "gemini"]);
  for (const [name, adapter] of Object.entries(HOSTS)) {
    assert.equal(adapter.host, name);
    assert.deepEqual(adapter.capture("SessionStart", null), []);
    assert.equal(adapter.context("SessionStart", "text"), null);
  }
});

const RUNTIME = { node: "/usr/bin/node", hook: "/opt/rm/scripts/hook.js", mcp: "/opt/rm/scripts/mcp.js" };

test("installing into a host keeps what is there, is repeatable, and uninstalls cleanly", () => {
  const home = mkdtempSync(path.join(tmpdir(), "relate-hosts-"));
  const read = (file: string) => JSON.parse(readFileSync(file, "utf8"));
  try {
    // Codex: another tool's hooks and MCP servers are already there.
    const codexFiles = configFiles("codex", { CODEX_HOME: path.join(home, "codex") }, home);
    mkdirSync(path.dirname(codexFiles.hooks), { recursive: true });
    const theirs = { hooks: { Stop: [{ hooks: [{ type: "command", command: "notify-done" }] }], PreCompact: [] } };
    writeFileSync(codexFiles.hooks, JSON.stringify(theirs));
    const toml = 'model = "gpt"\n\n[mcp_servers.neo4j]\ncommand = "uvx"\n\n[features]\nhooks = true\n';
    writeFileSync(codexFiles.mcp, toml);

    const lines = configureHost("codex", RUNTIME, codexFiles);
    assert.match(lines.join("\n"), /updated\s+.*hooks\.json\nupdated\s+.*config\.toml\n.*\/hooks/);
    const installed = read(codexFiles.hooks);
    assert.deepEqual(Object.keys(installed.hooks), ["Stop", "PreCompact", "SessionStart", "UserPromptSubmit", "PreToolUse", "PostToolUse", "SessionEnd"]);
    assert.deepEqual(installed.hooks.Stop[0], theirs.hooks.Stop[0], "their hook stays first");
    assert.deepEqual(installed.hooks.Stop[1], { hooks: [{ type: "command", command: '"/usr/bin/node" "/opt/rm/scripts/hook.js" codex Stop --relate-coding-memory', timeout: 10 }] });
    assert.equal(installed.hooks.PreToolUse[0].matcher, "^(Bash|apply_patch)$");
    assert.equal(readFileSync(codexFiles.mcp, "utf8"), `${toml}\n[mcp_servers.relate-coding-memory]\ncommand = "/usr/bin/node"\nargs = ["/opt/rm/scripts/mcp.js"]\n`);
    assert.equal(readFileSync(`${codexFiles.hooks}.relate-coding-memory.bak`, "utf8"), JSON.stringify(theirs), "the original is kept beside it");

    assert.match(configureHost("codex", RUNTIME, codexFiles).slice(0, 2).join("\n"), /^unchanged .*\nunchanged /, "a second install changes nothing");
    // Installed from somewhere else: the old entries are replaced, not doubled.
    configureHost("codex", { ...RUNTIME, hook: "/new/hook.js", mcp: "/new/mcp.js" }, codexFiles);
    assert.equal(read(codexFiles.hooks).hooks.Stop.length, 2);
    assert.match(read(codexFiles.hooks).hooks.Stop[1].hooks[0].command, /"\/new\/hook\.js" codex Stop/);
    assert.equal(readFileSync(codexFiles.mcp, "utf8").match(/\[mcp_servers\.relate-coding-memory\]/g)?.length, 1);

    configureHost("codex", null, codexFiles);
    assert.deepEqual(read(codexFiles.hooks), theirs);
    assert.equal(readFileSync(codexFiles.mcp, "utf8"), toml);

    // Gemini CLI: hooks and MCP server share settings.json; timeouts are in milliseconds.
    const geminiFiles = configFiles("gemini", { GEMINI_CLI_HOME: home }, home);
    configureHost("gemini", RUNTIME, geminiFiles);
    const settings = read(geminiFiles.hooks);
    assert.deepEqual(settings.hooks.AfterTool, [
      { matcher: "*", hooks: [{ type: "command", name: "relate-coding-memory-AfterTool", command: hookCommand(RUNTIME, "gemini", "AfterTool"), timeout: 10_000 }] },
    ]);
    assert.deepEqual(settings.mcpServers, { "relate-coding-memory": { command: "/usr/bin/node", args: ["/opt/rm/scripts/mcp.js"] } });
    configureHost("gemini", null, geminiFiles);
    assert.deepEqual(read(geminiFiles.hooks), { hooks: {}, mcpServers: {} });

    // Cursor: a flat list per event, and the workspace folder handed to the MCP server.
    const cursorFiles = configFiles("cursor", {}, home);
    mkdirSync(path.dirname(cursorFiles.mcp), { recursive: true });
    writeFileSync(cursorFiles.mcp, JSON.stringify({ mcpServers: { other: { url: "https://example.test/mcp" } } }));
    configureHost("cursor", RUNTIME, cursorFiles);
    const cursorHooks = read(cursorFiles.hooks);
    assert.equal(cursorHooks.version, 1);
    assert.deepEqual(cursorHooks.hooks.afterFileEdit, [{ command: hookCommand(RUNTIME, "cursor", "afterFileEdit"), timeout: 10 }]);
    assert.deepEqual(Object.keys(read(cursorFiles.mcp).mcpServers), ["other", "relate-coding-memory"]);
    assert.deepEqual(read(cursorFiles.mcp).mcpServers["relate-coding-memory"].env, { RELATE_MEMORY_PROJECT_DIR: "${workspaceFolder}" });

    // A file that cannot be read as JSON stops the install before anything is written.
    writeFileSync(cursorFiles.mcp, "{ not json");
    writeFileSync(cursorFiles.hooks, "{}");
    assert.throws(() => configureHost("cursor", RUNTIME, cursorFiles), /mcp\.json is not valid JSON.*left untouched/);
    assert.equal(readFileSync(cursorFiles.hooks, "utf8"), "{}");
    assert.throws(() => mergeGroupedHooks({ hooks: { Stop: "x" } }, {}), /hooks\.Stop is not a list/);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("the Codex MCP table is replaced in place of the old one, sub-tables included", () => {
  const before = '[mcp_servers.relate-coding-memory]\ncommand = "old"\n\n[mcp_servers.relate-coding-memory.env]\nA = "1"\n\n[mcp_servers.relate-coding-memory-other]\ncommand = "keep"\n';
  assert.equal(setCodexMcpTable(before, RUNTIME), '[mcp_servers.relate-coding-memory-other]\ncommand = "keep"\n\n[mcp_servers.relate-coding-memory]\ncommand = "/usr/bin/node"\nargs = ["/opt/rm/scripts/mcp.js"]\n');
  assert.equal(setCodexMcpTable(before, null), '[mcp_servers.relate-coding-memory-other]\ncommand = "keep"\n');
  assert.equal(setCodexMcpTable("", RUNTIME), '[mcp_servers.relate-coding-memory]\ncommand = "/usr/bin/node"\nargs = ["/opt/rm/scripts/mcp.js"]\n');
  assert.equal(setCodexMcpTable("", null), "");
});

test("entries written under the plugin's old name are replaced, and its store is kept in use", () => {
  const legacyHook = { command: '"/usr/bin/node" "/old/hook.js" cursor stop --relate-memory' };
  const other = { command: "echo other" };
  const merged = mergeFlatHooks({ hooks: { stop: [legacyHook, other] } }, { stop: { command: "new --relate-coding-memory" } });
  assert.deepEqual(merged.hooks, { stop: [other, { command: "new --relate-coding-memory" }] });
  const grouped = mergeGroupedHooks({ hooks: { Stop: [{ hooks: [{ type: "command", command: "x --relate-memory" }] }] } }, {});
  assert.deepEqual(grouped.hooks, {});
  assert.deepEqual(mergeMcpServers({ mcpServers: { "relate-memory": { command: "old" }, keep: { command: "k" } } }, null), { mcpServers: { keep: { command: "k" } } });
  assert.equal(setCodexMcpTable('[mcp_servers.relate-memory]\ncommand = "old"\n\n[mcp_servers.keep]\ncommand = "k"\n', null), '[mcp_servers.keep]\ncommand = "k"\n');

  const home = mkdtempSync(path.join(tmpdir(), "relate-home-"));
  try {
    assert.equal(defaultDataDir(home), path.join(home, ".relate-coding-memory"));
    mkdirSync(path.join(home, ".relate-memory"));
    assert.equal(defaultDataDir(home), path.join(home, ".relate-memory"));
    mkdirSync(path.join(home, ".relate-coding-memory"));
    assert.equal(defaultDataDir(home), path.join(home, ".relate-coding-memory"));
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("hosts run the source from a checkout and a stable copy from a built plugin", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "relate-runtime-"));
  try {
    assert.deepEqual(prepareRuntime("/repo/src", path.join(dir, "data"), "/usr/bin/node"), { node: "/usr/bin/node", hook: "/repo/src/hosts/hook.ts", mcp: "/repo/src/mcp/main.ts" });

    // A built plugin in a folder named after its version, as Claude Code keeps it.
    const scripts = path.join(dir, "cache", "0.0.1", "scripts");
    mkdirSync(scripts, { recursive: true });
    for (const file of ["hook.js", "mcp.js", "worker.js", "setup.js", "cli.js"]) writeFileSync(path.join(scripts, file), `// ${file}`);
    writeFileSync(path.join(dir, "cache", "0.0.1", "package.json"), "{}");
    const data = path.join(dir, "data");
    const runtime = prepareRuntime(scripts, data, "/usr/bin/node");
    assert.deepEqual(runtime, { node: "/usr/bin/node", hook: path.join(data, "plugin/scripts/hook.js"), mcp: path.join(data, "plugin/scripts/mcp.js"), copiedTo: path.join(data, "plugin") });
    assert.equal(readFileSync(runtime.hook, "utf8"), "// hook.js");
    assert.ok(existsSync(path.join(data, "plugin/scripts/worker.js")) && existsSync(path.join(data, "plugin/package.json")));
    // The node on PATH that leads to the running binary is preferred over the binary's own, versioned, path.
    const bin = path.join(dir, "bin");
    mkdirSync(bin);
    symlinkSync(process.execPath, path.join(bin, path.basename(process.execPath)));
    assert.equal(stableNodePath({ PATH: ["/nowhere", bin].join(path.delimiter) }), path.join(bin, path.basename(process.execPath)));
    assert.equal(stableNodePath({ PATH: "/nowhere" }), process.execPath);
    // Run again from the copy itself: nothing to copy.
    assert.equal(prepareRuntime(path.join(data, "plugin/scripts"), data, "/usr/bin/node").copiedTo, undefined);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the MCP server finds the project from the host's config, the client's roots, or its own directory", () => {
  assert.equal(projectDirFrom({ RELATE_MEMORY_PROJECT_DIR: "/a" }, ["file:///b"], "/c"), "/a");
  assert.equal(projectDirFrom({ RELATE_MEMORY_PROJECT_DIR: "${workspaceFolder}", CLAUDE_PROJECT_DIR: "/claude" }, [], "/c"), "/claude");
  assert.equal(projectDirFrom({ RELATE_MEMORY_PROJECT_DIR: "${workspaceFolder}" }, ["https://x.test", "file:///work/my%20shop"], "/c"), "/work/my shop");
  assert.equal(projectDirFrom({}, [], "/c"), "/c");
});

test("a worker from a newer build is used; only an older one is replaced", () => {
  assert.equal(olderThan("0.0.1", "0.0.2"), true);
  assert.equal(olderThan("0.9.0", "0.10.0"), true);
  assert.equal(olderThan("0.0.2", "0.0.2"), false);
  assert.equal(olderThan("1.0.0", "0.9.9"), false);
  assert.equal(olderThan("1.0", "1.0.1"), true);
});
