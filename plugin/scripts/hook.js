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
    capture: env.RELATE_MEMORY_CAPTURE !== "off"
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
async function retireIfOutdated(info) {
  if (info.version === void 0 || info.version === VERSION) return false;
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
    if (info && info.version === VERSION && await healthy(info)) return info;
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
async function post(worker, path5, body, timeoutMs) {
  const res = await fetch(`http://127.0.0.1:${worker.port}${path5}`, {
    method: "POST",
    headers: { "content-type": "application/json", [TOKEN_HEADER]: worker.token },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(timeoutMs)
  });
  const json = await res.json();
  if (!res.ok) throw new WorkerError(res.status, typeof json.error === "string" ? json.error : `Worker replied ${res.status}.`);
  return json;
}
async function callWorker(path5, body, timeoutMs) {
  const known = readWorker();
  if (known && (known.version === void 0 || known.version === VERSION)) {
    try {
      return await post(known, path5, body, timeoutMs);
    } catch (err) {
      if (err instanceof WorkerError || err instanceof Error && err.name === "TimeoutError") throw err;
    }
  }
  return post(await ensureWorker(), path5, body, timeoutMs);
}

// src/core/clip.ts
function clipMiddle(text, max) {
  if (text.length <= max) return text;
  const head = Math.ceil(max * 0.6);
  const tail = max - head;
  return `${text.slice(0, head)} [truncated ${text.length - max} chars] ${text.slice(text.length - tail)}`;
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
function stripPrivate(text) {
  return text.replace(PRIVATE_BLOCK, "[private]").replace(UNCLOSED_PRIVATE, "[private]");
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

// src/hosts/claude-code/adapter.ts
var HOST = "claude-code";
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
function toWorkerRequest(event, raw) {
  if (raw === null || typeof raw !== "object") return null;
  const r = raw;
  const sessionId = r.session_id;
  const cwd = r.cwd;
  if (typeof sessionId !== "string" || !sessionId || typeof cwd !== "string" || !cwd) return null;
  const base = { sessionId, cwd, host: HOST };
  switch (event) {
    case "SessionStart":
      return { path: "/v1/session/start", body: { ...base, source: r.source } };
    case "UserPromptSubmit": {
      if (typeof r.prompt !== "string") return null;
      const text = stripPrivate(r.prompt).trim();
      if (!text || text === "[private]") return null;
      return { path: "/v1/prompt", body: { ...base, text: clipDeep(text) } };
    }
    case "PostToolUse":
    case "PostToolUseFailure": {
      if (typeof r.tool_name !== "string" || !r.tool_name) return null;
      const failed = event === "PostToolUseFailure";
      return {
        path: "/v1/tool",
        body: {
          ...base,
          toolName: r.tool_name,
          toolInput: clean(r.tool_input),
          toolResponse: clean(failed ? { error: r.error, interrupted: r.is_interrupt === true } : compactToolResponse(r.tool_name, r.tool_response)),
          isError: failed
        }
      };
    }
    case "Stop": {
      const last = typeof r.last_assistant_message === "string" ? clean(r.last_assistant_message) : void 0;
      return { path: "/v1/session/stop", body: { ...base, ...last ? { lastAssistantMessage: last } : {} } };
    }
    case "SessionEnd":
      return { path: "/v1/session/end", body: { ...base, reason: r.reason } };
    default:
      return null;
  }
}
function toContextRequest(event, raw) {
  if (raw === null || typeof raw !== "object") return null;
  const r = raw;
  if (typeof r.session_id !== "string" || !r.session_id || typeof r.cwd !== "string" || !r.cwd) return null;
  if (event === "SessionStart") {
    return { hookEventName: "SessionStart", path: "/v1/context/session", body: { cwd: r.cwd } };
  }
  if (event === "PreToolUse") {
    const input = r.tool_input ?? {};
    if (r.tool_name === "Bash") {
      if (typeof input.command !== "string" || pathsInCommand(input.command).length === 0) return null;
      return { hookEventName: "PreToolUse", path: "/v1/context/command", body: { sessionId: r.session_id, cwd: r.cwd, command: input.command.slice(0, 4e3) } };
    }
    const filePath = typeof input.file_path === "string" ? input.file_path : typeof input.notebook_path === "string" ? input.notebook_path : void 0;
    if (!filePath) return null;
    return { hookEventName: "PreToolUse", path: "/v1/context/file", body: { sessionId: r.session_id, cwd: r.cwd, filePath } };
  }
  return null;
}

// src/hosts/claude-code/hook.ts
var CAPTURE_TIMEOUT_MS = 2500;
var CONTEXT_TIMEOUT_MS = 3e3;
async function readStdin() {
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  return Buffer.concat(chunks).toString("utf8");
}
async function main() {
  if (process.env[EXTRACTOR_ENV] === "1") return;
  const event = process.argv[2] ?? "";
  const payload = JSON.parse(await readStdin());
  const capture = toWorkerRequest(event, payload);
  if (capture) await callWorker(capture.path, capture.body, CAPTURE_TIMEOUT_MS);
  const context = toContextRequest(event, payload);
  if (!context) return;
  const reply = await callWorker(context.path, context.body, CONTEXT_TIMEOUT_MS);
  if (typeof reply.text !== "string" || !reply.text) return;
  process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: context.hookEventName, additionalContext: reply.text } }));
}
main().catch((err) => {
  if (process.env.RELATE_MEMORY_DEBUG) process.stderr.write(`relate-memory hook ${process.argv[2] ?? ""} failed: ${err instanceof Error ? err.stack ?? err.message : String(err)}
HOME=${process.env.HOME ?? ""}
`);
  if (process.argv[2] === "SessionStart" && err instanceof WorkerError && err.status === 503) {
    process.stdout.write(JSON.stringify({ systemMessage: err.message }));
  }
}).finally(() => process.exit(0));
