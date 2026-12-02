import { createRequire as __createRequire } from 'node:module'; const require = __createRequire(import.meta.url);

// src/config.ts
import os from "node:os";
import path from "node:path";
var VERSION = "0.0.1";
var TOKEN_HEADER = "x-relate-memory-token";
var EXTRACTOR_ENV = "RELATE_MEMORY_EXTRACTOR";
function loadConfig(env = process.env) {
  const dataDir = env.RELATE_MEMORY_DATA_DIR || path.join(os.homedir(), ".relate-memory");
  return {
    dataDir,
    storePath: path.join(dataDir, "graph"),
    workerFile: path.join(dataDir, "worker.json"),
    logFile: path.join(dataDir, "worker.log"),
    vectorFile: path.join(dataDir, "vectors.bin"),
    port: env.RELATE_MEMORY_PORT ? Number(env.RELATE_MEMORY_PORT) : 0,
    model: env.RELATE_MEMORY_MODEL || "claude-haiku-5-5",
    judge: env.RELATE_MEMORY_JUDGE === "decisions" || env.RELATE_MEMORY_JUDGE === "decisions-first" ? env.RELATE_MEMORY_JUDGE : "extractor",
    ...env.OPENAI_API_KEY ? { openaiApiKey: env.OPENAI_API_KEY } : {},
    ...env.RELATE_MEMORY_COMPARISON_LOG ? { comparisonLog: env.RELATE_MEMORY_COMPARISON_LOG } : {},
    capture: env.RELATE_MEMORY_CAPTURE !== "off",
    agentText: env.RELATE_MEMORY_AGENT_TEXT !== "off",
    extract: env.RELATE_MEMORY_EXTRACT === "always" ? "always" : "edits"
  };
}

// src/worker/client.ts
import { spawn } from "node:child_process";
import fs2 from "node:fs";
import path3 from "node:path";

// src/worker/runtime.ts
import fs from "node:fs";
import path2 from "node:path";
var NATIVE_PACKAGES = ["@relate/relate", "@huggingface/transformers", "@anthropic-ai/claude-agent-sdk"];
var INSTALL_STALE_MS = 10 * 60 * 1e3;
function installPaths(scriptsDir) {
  const root = path2.resolve(scriptsDir, "..");
  return {
    root,
    lock: path2.join(root, ".installing"),
    error: path2.join(root, ".install-error"),
    log: path2.join(loadConfig().dataDir, "install.log")
  };
}
function missingPackages(fromDir) {
  return NATIVE_PACKAGES.filter((name) => {
    for (let dir = fromDir; ; dir = path2.dirname(dir)) {
      if (fs.existsSync(path2.join(dir, "node_modules", name, "package.json"))) return false;
      if (path2.dirname(dir) === dir) return true;
    }
  });
}
function resolveWorkerEntry(callerDir) {
  const bundled = path2.join(callerDir, "worker.js");
  if (!fs.existsSync(bundled)) return { state: "ready", entry: path2.resolve(callerDir, "main.ts") };
  if (missingPackages(callerDir).length === 0) return { state: "ready", entry: bundled };
  const paths = installPaths(callerDir);
  if (fs.existsSync(paths.lock) && Date.now() - fs.statSync(paths.lock).mtimeMs < INSTALL_STALE_MS) {
    return { state: "needs-install", installing: true, scriptsDir: callerDir };
  }
  if (fs.existsSync(paths.error)) return { state: "failed", message: fs.readFileSync(paths.error, "utf8").trim() };
  return { state: "needs-install", installing: false, scriptsDir: callerDir };
}

// src/worker/client.ts
var HEALTH_TIMEOUT_MS = 400;
var START_WAIT_MS = 8e3;
var config = loadConfig();
function readWorker() {
  try {
    const info = JSON.parse(fs2.readFileSync(config.workerFile, "utf8"));
    return typeof info.port === "number" && typeof info.token === "string" ? info : null;
  } catch {
    return null;
  }
}
async function healthy(info) {
  try {
    const res = await fetch(`http://127.0.0.1:${info.port}/health`, { signal: AbortSignal.timeout(HEALTH_TIMEOUT_MS) });
    return res.ok;
  } catch {
    return false;
  }
}
function spawnDetached(script, logFile) {
  const log = fs2.openSync(logFile, "a", 384);
  const child = spawn(process.execPath, [script], { detached: true, stdio: ["ignore", log, log], env: process.env });
  child.unref();
}
function startWorker() {
  fs2.mkdirSync(config.dataDir, { recursive: true, mode: 448 });
  const entry = resolveWorkerEntry(import.meta.dirname);
  if (entry.state === "ready") {
    spawnDetached(entry.entry, config.logFile);
    return null;
  }
  if (entry.state === "failed") return `relate-memory could not install its dependencies: ${entry.message}`;
  if (!entry.installing) spawnDetached(path3.join(entry.scriptsDir, "setup.js"), installPaths(entry.scriptsDir).log);
  return "relate-memory is installing its dependencies in the background (first run, usually under two minutes). Memory starts once that finishes.";
}
function olderThan(a, b) {
  const parts = (version) => version.split(".").map((n) => Number.parseInt(n, 10) || 0);
  const x = parts(a);
  const y = parts(b);
  for (let i = 0; i < Math.max(x.length, y.length); i++) {
    const difference = (x[i] ?? 0) - (y[i] ?? 0);
    if (difference !== 0) return difference < 0;
  }
  return false;
}
var usable = (info) => info.version === void 0 || !olderThan(info.version, VERSION);
async function retireIfOutdated(info) {
  if (usable(info)) return false;
  try {
    if (info.pid) process.kill(info.pid, "SIGTERM");
  } catch {
  }
  for (let i = 0; i < 40 && await healthy(info); i++) await new Promise((resolve) => setTimeout(resolve, 150));
  return true;
}
async function ensureWorker() {
  const existing = readWorker();
  if (existing && !await retireIfOutdated(existing) && await healthy(existing)) return existing;
  const waiting = startWorker();
  if (waiting) throw new WorkerError(503, waiting);
  const deadline = Date.now() + START_WAIT_MS;
  while (Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 150));
    const info = readWorker();
    if (info && info.version !== void 0 && usable(info) && await healthy(info)) return info;
  }
  throw new WorkerError(503, `The relate-memory worker did not start. See ${config.logFile}`);
}
var WorkerError = class extends Error {
  status;
  constructor(status, message) {
    super(message);
    this.status = status;
  }
};
async function post(worker, path6, body, timeoutMs) {
  const res = await fetch(`http://127.0.0.1:${worker.port}${path6}`, {
    method: "POST",
    headers: { "content-type": "application/json", [TOKEN_HEADER]: worker.token },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(timeoutMs)
  });
  const json = await res.json();
  if (!res.ok) throw new WorkerError(res.status, typeof json.error === "string" ? json.error : `Worker replied ${res.status}.`);
  return json;
}
async function callWorker(path6, body, timeoutMs) {
  const known = readWorker();
  if (known && usable(known)) {
    try {
      return await post(known, path6, body, timeoutMs);
    } catch (err) {
      if (err instanceof WorkerError || err instanceof Error && err.name === "TimeoutError") throw err;
    }
  }
  return post(await ensureWorker(), path6, body, timeoutMs);
}

// src/core/clip.ts
function clipMiddle(text2, max) {
  if (text2.length <= max) return text2;
  const head = Math.ceil(max * 0.6);
  const tail = max - head;
  return `${text2.slice(0, head)} [truncated ${text2.length - max} chars] ${text2.slice(text2.length - tail)}`;
}

// src/core/keys.ts
import path4 from "node:path";
function normalizeFilePath(filePath, root) {
  let p = filePath.trim().replaceAll("\\", "/");
  if (root) {
    const r = root.replaceAll("\\", "/").replace(/\/+$/, "");
    if (p === r) return ".";
    if (p.startsWith(r + "/")) p = p.slice(r.length + 1);
  }
  const absolute = p.startsWith("/");
  p = path4.posix.normalize(p);
  if (!absolute) p = p.replace(/^(\.\/)+/, "");
  return p;
}
var MAX_COMMAND_PATHS = 20;
function pathsInCommand(command, root) {
  const out = /* @__PURE__ */ new Set();
  for (const token of command.split(/[\s'"`;|&()<>=,:{}$*?]+/)) {
    if (token.length < 3 || token.length > 300 || token.startsWith("-")) continue;
    if (!token.includes("/") && !/[^./]\.[A-Za-z0-9]{1,6}$/.test(token)) continue;
    const normalized = normalizeFilePath(token, root);
    if (normalized && normalized !== ".") out.add(normalized);
    if (out.size >= MAX_COMMAND_PATHS) break;
  }
  return [...out];
}

// src/core/privacy.ts
var PRIVATE_BLOCK = /<private>[\s\S]*?<\/private>/gi;
var UNCLOSED_PRIVATE = /<private>[\s\S]*$/i;
function stripPrivate(text2) {
  return text2.replace(PRIVATE_BLOCK, "[private]").replace(UNCLOSED_PRIVATE, "[private]");
}
function stripPrivateDeep(value) {
  if (typeof value === "string") return stripPrivate(value);
  if (Array.isArray(value)) return value.map((v) => stripPrivateDeep(v));
  if (value !== null && typeof value === "object") {
    const out = {};
    for (const [key, v] of Object.entries(value)) out[key] = stripPrivateDeep(v);
    return out;
  }
  return value;
}

// src/hosts/shared.ts
var MCP_SERVER = "relate-memory";
var MAX_STRING_CHARS = 2e4;
function clipDeep(value) {
  if (typeof value === "string") return clipMiddle(value, MAX_STRING_CHARS);
  if (Array.isArray(value)) return value.map(clipDeep);
  if (value !== null && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, clipDeep(v)]));
  }
  return value;
}
var clean = (value) => clipDeep(stripPrivateDeep(value));
var isRecord = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
var text = (value) => typeof value === "string" && value ? value : void 0;
function sessionRef(host, sessionId, cwd) {
  const id2 = text(sessionId);
  const dir = text(cwd);
  return id2 && dir ? { sessionId: id2, cwd: dir, host } : null;
}
var startRequest = (session2, source) => ({ path: "/v1/session/start", body: { ...session2, source } });
function promptRequest(session2, prompt) {
  if (typeof prompt !== "string") return null;
  const stripped = stripPrivate(prompt).trim();
  if (!stripped || stripped === "[private]") return null;
  return { path: "/v1/prompt", body: { ...session2, text: clipDeep(stripped) } };
}
var toolRequest = (session2, call) => ({
  path: "/v1/tool",
  body: {
    ...session2,
    toolName: call.toolName,
    toolInput: clean(call.toolInput),
    toolResponse: clean(call.toolResponse),
    isError: call.isError === true,
    ...call.callId && call.transcript ? { callId: call.callId, transcript: call.transcript } : {}
  }
});
function stopRequest(session2, lastAssistantMessage) {
  const last = typeof lastAssistantMessage === "string" ? clean(lastAssistantMessage) : void 0;
  return { path: "/v1/session/stop", body: { ...session2, ...last ? { lastAssistantMessage: last } : {} } };
}
var endRequest = (session2, reason) => ({ path: "/v1/session/end", body: { ...session2, reason } });
var sessionContext = (session2) => ({ path: "/v1/context/session", body: { cwd: session2.cwd, host: session2.host } });
var fileContext = (session2, filePath) => ({
  path: "/v1/context/file",
  body: { sessionId: session2.sessionId, cwd: session2.cwd, filePath }
});
function commandContext(session2, command) {
  if (typeof command !== "string" || pathsInCommand(command).length === 0) return null;
  return { path: "/v1/context/command", body: { sessionId: session2.sessionId, cwd: session2.cwd, command: command.slice(0, 4e3) } };
}
function hookSpecificOutput(event2, reply) {
  if (reply.context) return { hookSpecificOutput: { hookEventName: event2, additionalContext: reply.context } };
  if (reply.notice && event2 === "SessionStart") return { systemMessage: reply.notice };
  return null;
}

// src/hosts/claude-code/transcript.ts
import fs3 from "node:fs/promises";
var MAX_READ_BYTES = 32 * 1024 * 1024;
var MAX_LINE_BYTES = 1024 * 1024;
var MAX_TEXT_CHARS = 8e3;
var NEWLINE = 10;
async function readAgentText(transcriptPath, from) {
  const byCall = /* @__PURE__ */ new Map();
  const order = [];
  const file = await fs3.open(transcriptPath, "r");
  let data;
  let base;
  try {
    const { size } = await file.stat();
    let start = from > size ? 0 : from;
    let partial = false;
    if (size - start > MAX_READ_BYTES) {
      start = size - MAX_READ_BYTES;
      partial = true;
    }
    data = Buffer.alloc(size - start);
    const { bytesRead } = await file.read(data, 0, data.length, start);
    data = data.subarray(0, bytesRead);
    base = start;
    if (partial) {
      const firstBreak = data.indexOf(NEWLINE);
      if (firstBreak === -1) return { byCall, order, offset: start + bytesRead };
      data = data.subarray(firstBreak + 1);
      base = start + firstBreak + 1;
    }
  } finally {
    await file.close();
  }
  let pending = [];
  let pendingStart;
  const drop = () => {
    pending = [];
    pendingStart = void 0;
  };
  let pos = 0;
  for (; ; ) {
    const end = data.indexOf(NEWLINE, pos);
    if (end === -1) break;
    const lineStart = pos;
    pos = end + 1;
    if (end - lineStart > MAX_LINE_BYTES) {
      drop();
      continue;
    }
    let row;
    try {
      row = JSON.parse(data.toString("utf8", lineStart, end));
    } catch {
      continue;
    }
    if (!isRecord(row) || row.isSidechain === true) continue;
    if (row.type === "user") {
      drop();
      const content = isRecord(row.message) ? row.message.content : void 0;
      if (!Array.isArray(content) || !content.some((block) => isRecord(block) && block.type === "tool_result")) order.push(null);
      continue;
    }
    if (row.type !== "assistant" || !isRecord(row.message) || !Array.isArray(row.message.content)) continue;
    for (const block of row.message.content) {
      if (!isRecord(block)) continue;
      const said = block.type === "text" ? block.text : block.type === "thinking" ? block.thinking : void 0;
      if (typeof said === "string" && said.trim()) {
        pendingStart ??= base + lineStart;
        pending.push(said.trim());
      } else if (block.type === "tool_use") {
        if (typeof block.id === "string" && block.id) {
          if (pending.length > 0) byCall.set(block.id, clipMiddle(stripPrivate(pending.join("\n\n")), MAX_TEXT_CHARS));
          order.push(block.id);
        }
        drop();
      }
    }
  }
  return { byCall, order, offset: pendingStart ?? base + pos };
}

// src/hosts/claude-code/adapter.ts
var HOST = "claude-code";
function compactToolResponse(toolName, response) {
  if (!isRecord(response)) return response;
  switch (toolName) {
    case "Read": {
      const file = response.file;
      if (!isRecord(file) || typeof file.content !== "string") return response;
      const from = typeof file.startLine === "number" ? file.startLine : 1;
      const count = typeof file.numLines === "number" ? file.numLines : void 0;
      const total = typeof file.totalLines === "number" ? file.totalLines : void 0;
      const partial = count !== void 0 && total !== void 0 && count < total;
      return partial ? `[lines ${from} to ${from + count - 1} of ${total}]
${file.content}` : file.content;
    }
    case "Edit":
    case "MultiEdit":
    case "NotebookEdit":
      if (typeof response.filePath !== "string" && typeof response.notebook_path !== "string") return response;
      return response.userModified === true ? "File updated. The user changed the edit before accepting it." : "File updated.";
    case "Write":
      if (typeof response.filePath !== "string") return response;
      return response.type === "create" ? "File created." : "File overwritten.";
    case "Bash": {
      if (typeof response.stdout !== "string") return response;
      const parts = [response.stdout];
      if (typeof response.stderr === "string" && response.stderr.trim()) parts.push(`[stderr]
${response.stderr}`);
      if (response.interrupted === true) parts.push("[interrupted]");
      return parts.join("\n").trim() || "(no output)";
    }
    default:
      return response;
  }
}
function toWorkerRequest(event2, raw) {
  if (!isRecord(raw)) return null;
  const session2 = sessionRef(HOST, raw.session_id, raw.cwd);
  if (!session2) return null;
  switch (event2) {
    case "SessionStart":
      return startRequest(session2, raw.source);
    case "UserPromptSubmit":
      return promptRequest(session2, raw.prompt);
    case "PostToolUse":
    case "PostToolUseFailure": {
      if (typeof raw.tool_name !== "string" || !raw.tool_name) return null;
      const failed = event2 === "PostToolUseFailure";
      return toolRequest(session2, {
        toolName: raw.tool_name,
        toolInput: raw.tool_input,
        toolResponse: failed ? { error: raw.error, interrupted: raw.is_interrupt === true } : compactToolResponse(raw.tool_name, raw.tool_response),
        isError: failed,
        // Where the worker can read what the agent wrote before this call. A subagent's calls are in a transcript of its own.
        ...raw.agent_id === void 0 ? { callId: text(raw.tool_use_id), transcript: text(raw.transcript_path) } : {}
      });
    }
    case "Stop":
      return stopRequest(session2, raw.last_assistant_message);
    case "SessionEnd":
      return endRequest(session2, raw.reason);
    default:
      return null;
  }
}
function toContextRequest(event2, raw) {
  if (!isRecord(raw)) return null;
  const session2 = sessionRef(HOST, raw.session_id, raw.cwd);
  if (!session2) return null;
  if (event2 === "SessionStart") return { hookEventName: "SessionStart", ...sessionContext(session2) };
  if (event2 === "PreToolUse") {
    const input = isRecord(raw.tool_input) ? raw.tool_input : {};
    if (raw.tool_name === "Bash") {
      const request = commandContext(session2, input.command);
      return request && { hookEventName: "PreToolUse", ...request };
    }
    const filePath = typeof input.file_path === "string" ? input.file_path : typeof input.notebook_path === "string" ? input.notebook_path : void 0;
    if (!filePath) return null;
    return { hookEventName: "PreToolUse", ...fileContext(session2, filePath) };
  }
  return null;
}
var claudeCode = {
  host: HOST,
  capture(event2, raw) {
    const request = toWorkerRequest(event2, raw);
    return request ? [request] : [];
  },
  context(event2, raw) {
    const request = toContextRequest(event2, raw);
    return request && { path: request.path, body: request.body };
  },
  output: (event2, reply) => hookSpecificOutput(event2, reply),
  agentText: readAgentText
};

// src/hosts/codex/adapter.ts
import path5 from "node:path";
var HOST2 = "codex";
var IGNORED_TOOLS = /* @__PURE__ */ new Set(["update_plan"]);
var OWN_TOOLS = `mcp__${MCP_SERVER}__`;
function parsePatch(patch) {
  const files = [];
  let file;
  let before = [];
  let after = [];
  const closeHunk = () => {
    if (file && (before.length > 0 || after.length > 0)) file.hunks.push({ before: before.join("\n"), after: after.join("\n") });
    before = [];
    after = [];
  };
  for (const line of patch.split(/\r?\n/)) {
    const header = /^\*\*\* (Add|Update|Delete) File: (.+)$/.exec(line);
    if (header) {
      closeHunk();
      file = { path: header[2].trim(), kind: header[1].toLowerCase(), hunks: [] };
      files.push(file);
      continue;
    }
    if (!file) continue;
    const move = /^\*\*\* Move to: (.+)$/.exec(line);
    if (move) file.movedTo = move[1].trim();
    else if (line.startsWith("***")) closeHunk();
    else if (line.startsWith("@@")) closeHunk();
    else if (line.startsWith("+")) after.push(line.slice(1));
    else if (line.startsWith("-")) before.push(line.slice(1));
    else if (line.startsWith(" ")) {
      before.push(line.slice(1));
      after.push(line.slice(1));
    }
  }
  closeHunk();
  return files;
}
function patchText(input) {
  if (!isRecord(input)) return void 0;
  const command = input.command;
  if (typeof command === "string") return command;
  if (Array.isArray(command)) return command.find((part) => typeof part === "string" && part.includes("*** Begin Patch"));
  return void 0;
}
function shellCommand(input) {
  if (!isRecord(input)) return void 0;
  const command = input.command;
  if (typeof command === "string") return command;
  if (!Array.isArray(command) || !command.every((part) => typeof part === "string")) return void 0;
  return command.length === 3 && /^-l?c$/.test(command[1]) ? command[2] : command.join(" ");
}
function patchCalls(files, cwd, response) {
  return files.map((file) => {
    const file_path = path5.resolve(cwd, file.path);
    const moved = file.movedTo ? { moved_to: path5.resolve(cwd, file.movedTo) } : {};
    if (file.kind === "delete") return { toolName: "Delete", toolInput: { file_path }, toolResponse: response };
    if (file.kind === "add") return { toolName: "Write", toolInput: { file_path, content: file.hunks.map((h) => h.after).join("\n") }, toolResponse: response };
    const edits = file.hunks.map((h) => ({ old_string: h.before, new_string: h.after }));
    if (edits.length === 1) return { toolName: "Edit", toolInput: { file_path, ...edits[0], ...moved }, toolResponse: response };
    return { toolName: "MultiEdit", toolInput: { file_path, edits, ...moved }, toolResponse: response };
  });
}
function toolCalls(session2, raw) {
  const toolName = raw.tool_name;
  if (typeof toolName !== "string" || !toolName || IGNORED_TOOLS.has(toolName) || toolName.startsWith(OWN_TOOLS)) return [];
  if (toolName === "apply_patch") {
    const files = parsePatch(patchText(raw.tool_input) ?? "");
    if (files.length > 0) return patchCalls(files, session2.cwd, raw.tool_response);
  }
  if (toolName === "Bash") {
    const command = shellCommand(raw.tool_input);
    if (command !== void 0) return [{ toolName, toolInput: { ...raw.tool_input, command }, toolResponse: raw.tool_response }];
  }
  return [{ toolName, toolInput: raw.tool_input, toolResponse: raw.tool_response }];
}
var codex = {
  host: HOST2,
  capture(event2, raw) {
    if (!isRecord(raw)) return [];
    const session2 = sessionRef(HOST2, raw.session_id, raw.cwd);
    if (!session2) return [];
    switch (event2) {
      case "SessionStart":
        return [startRequest(session2, raw.source)];
      case "UserPromptSubmit": {
        const request = promptRequest(session2, raw.prompt);
        return request ? [request] : [];
      }
      // Codex has no event for a failed call: a command that exits non-zero arrives here too, with its output.
      case "PostToolUse":
        return toolCalls(session2, raw).map((call) => toolRequest(session2, call));
      case "Stop":
        return [stopRequest(session2, raw.last_assistant_message)];
      case "SessionEnd":
        return [endRequest(session2, raw.reason)];
      default:
        return [];
    }
  },
  context(event2, raw) {
    if (!isRecord(raw)) return null;
    const session2 = sessionRef(HOST2, raw.session_id, raw.cwd);
    if (!session2) return null;
    if (event2 === "SessionStart") return sessionContext(session2);
    if (event2 !== "PreToolUse") return null;
    if (raw.tool_name === "Bash") return commandContext(session2, shellCommand(raw.tool_input));
    if (raw.tool_name === "apply_patch") {
      const filePaths = parsePatch(patchText(raw.tool_input) ?? "").map((file) => path5.resolve(session2.cwd, file.path));
      if (filePaths.length === 0) return null;
      return { path: "/v1/context/files", body: { sessionId: session2.sessionId, cwd: session2.cwd, filePaths } };
    }
    return null;
  },
  // Plain text on stdout is an error for Codex's Stop hook, so nothing is written unless there is something to say.
  output: hookSpecificOutput
};

// src/mcp/tools.ts
var id = { type: "integer", description: "Memory id, the number after # in other results." };
var TOOLS = [
  {
    name: "search",
    title: "Search project memory",
    readOnly: true,
    alwaysLoad: true,
    description: "Search this project's memory from earlier sessions: decisions, conventions, gotchas, facts about the system, and past work. Returns a short list with ids and the reason each result matched. Superseded knowledge is labelled and its current version is listed above it. Use before re-investigating something that may already be known.",
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string", description: "What to look for, in natural language or exact names." },
        limit: { type: "integer", description: "Maximum results, default 10." }
      },
      required: ["query"],
      additionalProperties: false
    },
    route: "/v1/search",
    needsCwd: true
  },
  {
    name: "get",
    title: "Read memories by id",
    readOnly: true,
    description: "Full detail (narrative, facts, rationale) for memories by id. Use after search to read the ones that matter.",
    inputSchema: { type: "object", properties: { ids: { type: "array", items: { type: "integer" }, description: "Up to 20 memory ids." } }, required: ["ids"], additionalProperties: false },
    route: "/v1/get",
    needsCwd: false
  },
  {
    name: "decisions",
    title: "What currently holds",
    readOnly: true,
    alwaysLoad: true,
    description: "What currently holds: active decisions, conventions, gotchas and facts. With `file`, only those that apply to that file. Without it, everything current for the project. Superseded and retracted knowledge is left out.",
    inputSchema: { type: "object", properties: { file: { type: "string", description: "Optional file path, absolute or relative to the project root." } }, additionalProperties: false },
    route: "/v1/decisions",
    needsCwd: true
  },
  {
    name: "why",
    title: "Why a memory holds",
    readOnly: true,
    description: "The reasoning behind a memory: its rationale, the user request it came from, the code it applies to, and the memories that support, contradict or implement it.",
    inputSchema: { type: "object", properties: { id }, required: ["id"], additionalProperties: false },
    route: "/v1/why",
    needsCwd: false
  },
  {
    name: "history",
    title: "Versions of a piece of knowledge",
    readOnly: true,
    description: "How a piece of knowledge changed over time: the chain of versions that replaced one another, oldest to newest, with the reason for each replacement.",
    inputSchema: { type: "object", properties: { id }, required: ["id"], additionalProperties: false },
    route: "/v1/history",
    needsCwd: false
  },
  {
    name: "timeline",
    title: "Memories around another",
    readOnly: true,
    description: "What was recorded just before and after a memory in this project, in order. Use to reconstruct the context around a past change.",
    inputSchema: {
      type: "object",
      properties: { id, before: { type: "integer", description: "How many earlier memories, default 5." }, after: { type: "integer", description: "How many later memories, default 5." } },
      required: ["id"],
      additionalProperties: false
    },
    route: "/v1/timeline",
    needsCwd: false
  },
  {
    name: "remember",
    title: "Remember something",
    readOnly: false,
    description: "Record something that should hold in future sessions, when the user asks to remember it or states a lasting rule. Memories from normal work are captured automatically; use this only for an explicit request. A repeat of something already known strengthens the existing memory instead of adding a copy.",
    inputSchema: {
      type: "object",
      properties: {
        statement: { type: "string", description: "One sentence stating what holds." },
        kind: { type: "string", enum: ["decision", "fact", "gotcha", "convention"], description: "Default fact." },
        rationale: { type: "string", description: "Why it holds or was chosen." },
        files: { type: "array", items: { type: "string" }, description: "Files it applies to." },
        supersedes: { type: "integer", description: "Id of existing knowledge this replaces, when the user is changing an earlier decision or rule." }
      },
      required: ["statement"],
      additionalProperties: false
    },
    route: "/v1/remember",
    needsCwd: true
  },
  {
    name: "retract",
    title: "Retract a memory",
    readOnly: false,
    description: "Mark a piece of knowledge as wrong so it is no longer presented as current. Use when the code or the user shows a recorded memory is false. It stays in history with the reason.",
    inputSchema: { type: "object", properties: { id, reason: { type: "string", description: "Why it is wrong." } }, required: ["id", "reason"], additionalProperties: false },
    route: "/v1/retract",
    needsCwd: false
  }
];

// src/hosts/cursor/adapter.ts
var HOST3 = "cursor";
var OWN_TOOLS2 = new Set(TOOLS.map((tool) => `MCP:${tool.name}`));
function session(raw) {
  const roots = Array.isArray(raw.workspace_roots) ? raw.workspace_roots : [];
  return sessionRef(HOST3, raw.conversation_id ?? raw.session_id, text(raw.cwd) ?? roots.find((root) => typeof root === "string" && root));
}
function filePathOf(input) {
  if (!isRecord(input)) return void 0;
  return text(input.file_path) ?? text(input.path) ?? text(input.target_file);
}
function decoded(value) {
  if (typeof value !== "string") return value;
  try {
    return JSON.parse(value);
  } catch {
    return value;
  }
}
function toolCall(raw, failed) {
  const native = text(raw.tool_name);
  if (!native || OWN_TOOLS2.has(native)) return null;
  if (native === "Write" && !failed) return null;
  const toolResponse = failed ? { error: raw.error_message, failure: raw.failure_type } : decoded(raw.tool_output);
  if (native === "Shell" && isRecord(raw.tool_input)) return { toolName: "Bash", toolInput: raw.tool_input, toolResponse, isError: failed };
  const filePath = filePathOf(raw.tool_input);
  const toolInput = filePath && isRecord(raw.tool_input) ? { ...raw.tool_input, file_path: filePath } : raw.tool_input;
  return { toolName: native, toolInput, toolResponse, isError: failed };
}
function editCall(raw) {
  const file_path = text(raw.file_path);
  if (!file_path) return null;
  const edits = (Array.isArray(raw.edits) ? raw.edits : []).filter(isRecord).map((edit) => ({ old_string: text(edit.old_string) ?? "", new_string: text(edit.new_string) ?? "" }));
  if (edits.length === 1) return { toolName: "Edit", toolInput: { file_path, ...edits[0] }, toolResponse: "File updated." };
  return { toolName: "MultiEdit", toolInput: { file_path, edits }, toolResponse: "File updated." };
}
var cursor = {
  host: HOST3,
  capture(event2, raw) {
    if (!isRecord(raw)) return [];
    const ref = session(raw);
    if (!ref) return [];
    const one = (call) => call ? [toolRequest(ref, call)] : [];
    switch (event2) {
      case "sessionStart":
        return [startRequest(ref)];
      case "beforeSubmitPrompt": {
        const request = promptRequest(ref, raw.prompt);
        return request ? [request] : [];
      }
      case "postToolUse":
        return one(toolCall(raw, false));
      case "postToolUseFailure":
        return one(toolCall(raw, true));
      case "afterFileEdit":
        return one(editCall(raw));
      // The stop hook does not carry what the agent said, so each message is handed over as it is finished
      // and the worker keeps the latest for the end of the turn.
      case "afterAgentResponse":
        return typeof raw.text === "string" && raw.text.trim() ? [{ path: "/v1/response", body: { ...ref, text: clean(raw.text) } }] : [];
      case "stop":
        return [stopRequest(ref)];
      case "sessionEnd":
        return [endRequest(ref, raw.reason)];
      default:
        return [];
    }
  },
  context(event2, raw) {
    if (!isRecord(raw)) return null;
    const ref = session(raw);
    if (!ref) return null;
    if (event2 === "sessionStart") return sessionContext(ref);
    if (event2 !== "postToolUse") return null;
    if (raw.tool_name === "Shell") return commandContext(ref, isRecord(raw.tool_input) ? raw.tool_input.command : void 0);
    if (raw.tool_name !== "Read" && raw.tool_name !== "Write") return null;
    const filePath = filePathOf(raw.tool_input);
    return filePath ? fileContext(ref, filePath) : null;
  },
  output(event2, reply) {
    if (reply.context) return { additional_context: reply.context };
    return event2 === "beforeSubmitPrompt" ? { continue: true } : null;
  }
};

// src/hosts/gemini/adapter.ts
var HOST4 = "gemini";
var OWN_TOOLS3 = `mcp_${MCP_SERVER}_`;
var IGNORED_TOOLS2 = /* @__PURE__ */ new Set(["write_todos", "ask_user", "enter_plan_mode", "exit_plan_mode", "update_topic", "activate_skill", "get_internal_docs"]);
var TOOL_NAMES = { read_file: "Read", write_file: "Write", replace: "Edit", run_shell_command: "Bash" };
function toolCall2(raw) {
  const native = text(raw.tool_name);
  if (!native || IGNORED_TOOLS2.has(native) || native.startsWith(OWN_TOOLS3)) return null;
  const toolName = Object.hasOwn(TOOL_NAMES, native) ? TOOL_NAMES[native] : native;
  const response = raw.tool_response;
  if (!isRecord(response)) return { toolName, toolInput: raw.tool_input, toolResponse: response };
  if (response.error !== void 0 && response.error !== null) return { toolName, toolInput: raw.tool_input, toolResponse: { error: response.error }, isError: true };
  return { toolName, toolInput: raw.tool_input, toolResponse: response.llmContent ?? response.returnDisplay ?? response };
}
function toolContext(session2, raw) {
  const input = isRecord(raw.tool_input) ? raw.tool_input : {};
  if (raw.tool_name === "run_shell_command") return commandContext(session2, input.command);
  if (raw.tool_name !== "read_file" && raw.tool_name !== "write_file" && raw.tool_name !== "replace") return null;
  const filePath = text(input.file_path);
  return filePath ? fileContext(session2, filePath) : null;
}
var gemini = {
  host: HOST4,
  capture(event2, raw) {
    if (!isRecord(raw)) return [];
    const session2 = sessionRef(HOST4, raw.session_id, raw.cwd);
    if (!session2) return [];
    switch (event2) {
      case "SessionStart":
        return [startRequest(session2, raw.source)];
      case "BeforeAgent": {
        const request = promptRequest(session2, raw.prompt);
        return request ? [request] : [];
      }
      case "AfterTool": {
        const call = toolCall2(raw);
        return call ? [toolRequest(session2, call)] : [];
      }
      // The end of a turn; prompt_response is what the agent said.
      case "AfterAgent":
        return [stopRequest(session2, raw.prompt_response)];
      case "SessionEnd":
        return [endRequest(session2, raw.reason)];
      default:
        return [];
    }
  },
  context(event2, raw) {
    if (!isRecord(raw)) return null;
    const session2 = sessionRef(HOST4, raw.session_id, raw.cwd);
    if (!session2) return null;
    if (event2 === "SessionStart") return sessionContext(session2);
    if (event2 === "AfterTool") return toolContext(session2, raw);
    return null;
  },
  // Gemini CLI reads stdout as JSON and nothing else: any other text there is shown to the user as a message.
  output: hookSpecificOutput
};

// src/hosts/index.ts
var HOSTS = Object.fromEntries([claudeCode, codex, cursor, gemini].map((adapter) => [adapter.host, adapter]));

// src/hosts/hook.ts
var CAPTURE_TIMEOUT_MS = 2500;
var CONTEXT_TIMEOUT_MS = 3e3;
var [hostName = "", event = ""] = process.argv.slice(2);
async function readStdin() {
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  return Buffer.concat(chunks).toString("utf8");
}
async function run(adapter) {
  const payload = JSON.parse(await readStdin());
  for (const capture of adapter.capture(event, payload)) await callWorker(capture.path, capture.body, CAPTURE_TIMEOUT_MS);
  const context = adapter.context(event, payload);
  if (!context) return {};
  const reply = await callWorker(context.path, context.body, CONTEXT_TIMEOUT_MS);
  return typeof reply.text === "string" && reply.text ? { context: reply.text } : {};
}
async function main() {
  if (process.env[EXTRACTOR_ENV] === "1") return;
  const adapter = HOSTS[hostName];
  if (!adapter) return;
  let reply = {};
  try {
    reply = await run(adapter);
  } catch (err) {
    if (process.env.RELATE_MEMORY_DEBUG) process.stderr.write(`relate-memory hook ${hostName} ${event} failed: ${err instanceof Error ? err.stack ?? err.message : String(err)}
HOME=${process.env.HOME ?? ""}
`);
    if (err instanceof WorkerError && err.status === 503) reply = { notice: err.message };
  }
  const output = adapter.output(event, reply);
  if (output !== null && output !== void 0) process.stdout.write(JSON.stringify(output));
}
main().catch(() => {
}).finally(() => process.exit(0));
