#!/usr/bin/env node
import { createRequire as __createRequire } from 'node:module'; const require = __createRequire(import.meta.url);

// src/cli.ts
import { spawnSync } from "node:child_process";
import path5 from "node:path";

// src/config.ts
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
var VERSION = "0.0.1";
var TOKEN_HEADER = "x-relate-memory-token";
function defaultDataDir(home = os.homedir()) {
  const current = path.join(home, ".relate-coding-memory");
  const legacy = path.join(home, ".relate-memory");
  return !fs.existsSync(current) && fs.existsSync(legacy) ? legacy : current;
}
function loadConfig(env = process.env) {
  const dataDir = env.RELATE_MEMORY_DATA_DIR || defaultDataDir();
  return {
    dataDir,
    storePath: path.join(dataDir, "graph"),
    workerFile: path.join(dataDir, "worker.json"),
    logFile: path.join(dataDir, "worker.log"),
    port: env.RELATE_MEMORY_PORT ? Number(env.RELATE_MEMORY_PORT) : 0,
    model: env.RELATE_MEMORY_MODEL || "claude-haiku-5-5",
    judge: env.RELATE_MEMORY_JUDGE === "decisions" || env.RELATE_MEMORY_JUDGE === "decisions-first" ? env.RELATE_MEMORY_JUDGE : "extractor",
    ...env.OPENAI_API_KEY ? { openaiApiKey: env.OPENAI_API_KEY } : {},
    ...env.RELATE_MEMORY_COMPARISON_LOG ? { comparisonLog: env.RELATE_MEMORY_COMPARISON_LOG } : {},
    capture: env.RELATE_MEMORY_CAPTURE !== "off",
    agentText: env.RELATE_MEMORY_AGENT_TEXT !== "off",
    extract: env.RELATE_MEMORY_EXTRACT === "always" ? "always" : "edits",
    links: env.RELATE_MEMORY_LINKS === "no-entities" || env.RELATE_MEMORY_LINKS === "no-files" ? env.RELATE_MEMORY_LINKS : "all"
  };
}

// src/hosts/install.ts
import fs2 from "node:fs";
import os2 from "node:os";
import path2 from "node:path";

// src/hosts/shared.ts
var MCP_SERVER = "relate-coding-memory";
var isRecord = (value) => value !== null && typeof value === "object" && !Array.isArray(value);

// src/hosts/install.ts
var INSTALLABLE_HOSTS = ["codex", "cursor", "gemini"];
var isInstallableHost = (name) => INSTALLABLE_HOSTS.includes(name);
var HOOKS = {
  codex: [
    { event: "SessionStart", seconds: 20 },
    { event: "UserPromptSubmit", seconds: 10 },
    { event: "PreToolUse", matcher: "^(Bash|apply_patch)$", seconds: 5 },
    { event: "PostToolUse", seconds: 10 },
    { event: "Stop", seconds: 10 },
    // Codex allows this event three seconds at most.
    { event: "SessionEnd", seconds: 3 }
  ],
  gemini: [
    { event: "SessionStart", seconds: 20 },
    { event: "BeforeAgent", seconds: 10 },
    { event: "AfterTool", matcher: "*", seconds: 10 },
    { event: "AfterAgent", seconds: 10 },
    { event: "SessionEnd", seconds: 10 }
  ],
  cursor: [
    { event: "sessionStart", seconds: 20 },
    { event: "beforeSubmitPrompt", seconds: 10 },
    { event: "postToolUse", seconds: 10 },
    { event: "postToolUseFailure", seconds: 10 },
    { event: "afterFileEdit", seconds: 10 },
    { event: "afterAgentResponse", seconds: 10 },
    { event: "stop", seconds: 10 },
    { event: "sessionEnd", seconds: 10 }
  ]
};
var MARKER = "--relate-coding-memory";
var LEGACY_MARKER = "--relate-memory";
var LEGACY_MCP_SERVER = "relate-memory";
var MCP_NAMES = [MCP_SERVER, LEGACY_MCP_SERVER];
var hookCommand = (runtime, host, event) => `"${runtime.node}" "${runtime.hook}" ${host} ${event} ${MARKER}`;
var isOurs = (entry) => isRecord(entry) && typeof entry.command === "string" && [MARKER, LEGACY_MARKER].some((marker) => entry.command.trimEnd().endsWith(` ${marker}`));
function hooksOf(document, file) {
  if (document.hooks === void 0) return {};
  if (!isRecord(document.hooks)) throw new Error(`${file}: "hooks" is not an object.`);
  return document.hooks;
}
function mergeGroupedHooks(document, ours, file = "hooks") {
  const merged = {};
  for (const [event, groups] of Object.entries(hooksOf(document, file))) {
    if (!Array.isArray(groups)) throw new Error(`${file}: hooks.${event} is not a list.`);
    const kept = groups.flatMap((group) => {
      if (!isRecord(group) || !Array.isArray(group.hooks) || !group.hooks.some(isOurs)) return [group];
      const others = group.hooks.filter((hook) => !isOurs(hook));
      return others.length > 0 ? [{ ...group, hooks: others }] : [];
    });
    if (kept.length > 0 || groups.length === 0) merged[event] = kept;
  }
  for (const [event, group] of Object.entries(ours)) merged[event] = [...merged[event] ?? [], group];
  return { ...document, hooks: merged };
}
function mergeFlatHooks(document, ours, file = "hooks") {
  const merged = {};
  for (const [event, entries] of Object.entries(hooksOf(document, file))) {
    if (!Array.isArray(entries)) throw new Error(`${file}: hooks.${event} is not a list.`);
    const kept = entries.filter((entry) => !isOurs(entry));
    if (kept.length > 0 || entries.length === 0) merged[event] = kept;
  }
  for (const [event, entry] of Object.entries(ours)) merged[event] = [...merged[event] ?? [], entry];
  return { ...document, version: document.version ?? 1, hooks: merged };
}
function ourHooks(host, runtime) {
  return Object.fromEntries(
    HOOKS[host].map(({ event, matcher, seconds }) => {
      const command = hookCommand(runtime, host, event);
      const match = matcher ? { matcher } : {};
      if (host === "cursor") return [event, { command, ...match, timeout: seconds }];
      if (host === "gemini") return [event, { ...match, hooks: [{ type: "command", name: `${MCP_SERVER}-${event}`, command, timeout: seconds * 1e3 }] }];
      return [event, { ...match, hooks: [{ type: "command", command, timeout: seconds }] }];
    })
  );
}
function mergeMcpServers(document, server, file = "mcpServers") {
  if (document.mcpServers !== void 0 && !isRecord(document.mcpServers)) throw new Error(`${file}: "mcpServers" is not an object.`);
  const others = Object.fromEntries(Object.entries(document.mcpServers ?? {}).filter(([name]) => !MCP_NAMES.includes(name)));
  if (server) return { ...document, mcpServers: { ...others, [MCP_SERVER]: server } };
  if (document.mcpServers === void 0) return document;
  return { ...document, mcpServers: others };
}
var TOML_TABLE = `[mcp_servers.${MCP_SERVER}]`;
function setCodexMcpTable(toml, runtime) {
  const kept = [];
  let inOurs = false;
  for (const line of toml.split("\n")) {
    const header = /^\s*\[\[?\s*([^\]]+?)\s*\]\]?\s*(#.*)?$/.exec(line)?.[1];
    if (header !== void 0) inOurs = MCP_NAMES.some((name) => header === `mcp_servers.${name}` || header.startsWith(`mcp_servers.${name}.`));
    if (!inOurs) kept.push(line);
  }
  const removed = kept.length !== toml.split("\n").length;
  if (!runtime && !removed) return toml;
  const rest = kept.join("\n").trimEnd();
  if (!runtime) return rest ? `${rest}
` : "";
  const table = `${TOML_TABLE}
command = ${JSON.stringify(runtime.node)}
args = [${JSON.stringify(runtime.mcp)}]
`;
  return rest ? `${rest}

${table}` : table;
}
function configFiles(host, env = process.env, home = os2.homedir()) {
  if (host === "codex") {
    const dir = env.CODEX_HOME || path2.join(home, ".codex");
    return { hooks: path2.join(dir, "hooks.json"), mcp: path2.join(dir, "config.toml") };
  }
  if (host === "gemini") {
    const settings = path2.join(env.GEMINI_CLI_HOME || home, ".gemini", "settings.json");
    return { hooks: settings, mcp: settings };
  }
  return { hooks: path2.join(home, ".cursor", "hooks.json"), mcp: path2.join(home, ".cursor", "mcp.json") };
}
function readJson(file) {
  if (!fs2.existsSync(file)) return {};
  const raw = fs2.readFileSync(file, "utf8").replace(/^﻿/, "");
  if (!raw.trim()) return {};
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    throw new Error(`${file} is not valid JSON (${err instanceof Error ? err.message : String(err)}). It was left untouched.`);
  }
  if (!isRecord(parsed)) throw new Error(`${file} does not hold a JSON object. It was left untouched.`);
  return parsed;
}
function write(file, content) {
  const existing = fs2.existsSync(file) ? fs2.readFileSync(file, "utf8") : void 0;
  fs2.mkdirSync(path2.dirname(file), { recursive: true });
  const backup = `${file}.relate-coding-memory.bak`;
  if (existing !== void 0 && !fs2.existsSync(backup)) fs2.writeFileSync(backup, existing, { mode: 384 });
  const temporary = `${file}.${process.pid}.tmp`;
  fs2.writeFileSync(temporary, content, { mode: existing !== void 0 ? fs2.statSync(file).mode & 511 : 384 });
  fs2.renameSync(temporary, file);
}
function changedJson(file, change) {
  const before = readJson(file);
  const after = change(before);
  return JSON.stringify(after) === JSON.stringify(before) ? null : JSON.stringify(after, null, 2) + "\n";
}
function changedText(file, change) {
  const before = fs2.existsSync(file) ? fs2.readFileSync(file, "utf8") : "";
  const after = change(before);
  return after === before ? null : after;
}
var NEXT_STEP = {
  codex: "Start Codex and run /hooks to review and trust the new hooks: Codex does not run a hook until it has been approved.",
  cursor: "Restart Cursor. The hooks are listed under Settings, Hooks, and the tools under MCP.",
  gemini: "Start a new Gemini CLI session. /hooks lists the hooks and /mcp the tools."
};
function configureHost(host, runtime, files = configFiles(host)) {
  const ours = runtime ? ourHooks(host, runtime) : {};
  const mcpServer = runtime && { command: runtime.node, args: [runtime.mcp] };
  const planned = [];
  if (host === "gemini") {
    planned.push([files.hooks, changedJson(files.hooks, (doc) => mergeMcpServers(mergeGroupedHooks(doc, ours, files.hooks), mcpServer, files.hooks))]);
  } else if (host === "codex") {
    planned.push([files.hooks, changedJson(files.hooks, (doc) => mergeGroupedHooks(doc, ours, files.hooks))]);
    planned.push([files.mcp, changedText(files.mcp, (toml) => setCodexMcpTable(toml, runtime))]);
  } else {
    const server = mcpServer && { ...mcpServer, env: { RELATE_MEMORY_PROJECT_DIR: "${workspaceFolder}" } };
    planned.push([files.hooks, changedJson(files.hooks, (doc) => mergeFlatHooks(doc, ours, files.hooks))]);
    planned.push([files.mcp, changedJson(files.mcp, (doc) => mergeMcpServers(doc, server, files.mcp))]);
  }
  const lines = planned.map(([file, content]) => {
    if (content === null) return `unchanged ${file}`;
    write(file, content);
    return `${runtime ? "updated  " : "cleaned  "} ${file}`;
  });
  if (runtime) lines.push(NEXT_STEP[host]);
  return lines;
}
function stableNodePath(env = process.env, running = process.execPath) {
  const real = (file) => {
    try {
      return fs2.realpathSync(file);
    } catch {
      return void 0;
    }
  };
  const target = real(running);
  for (const dir of (env.PATH ?? "").split(path2.delimiter)) {
    if (!dir || !path2.isAbsolute(dir)) continue;
    const candidate = path2.join(dir, path2.basename(running));
    if (target !== void 0 && real(candidate) === target) return candidate;
  }
  return running;
}
function prepareRuntime(cliDir, dataDir, node = stableNodePath()) {
  if (!fs2.existsSync(path2.join(cliDir, "worker.js"))) {
    return { node, hook: path2.join(cliDir, "hosts", "hook.ts"), mcp: path2.join(cliDir, "mcp", "main.ts") };
  }
  const source = path2.dirname(cliDir);
  const target = path2.join(dataDir, "plugin");
  const runtime = { node, hook: path2.join(target, "scripts", "hook.js"), mcp: path2.join(target, "scripts", "mcp.js") };
  if (path2.resolve(source) === path2.resolve(target)) return runtime;
  fs2.mkdirSync(path2.join(target, "scripts"), { recursive: true, mode: 448 });
  for (const file of fs2.readdirSync(cliDir)) {
    if (file.endsWith(".js")) fs2.copyFileSync(path2.join(cliDir, file), path2.join(target, "scripts", file));
  }
  for (const file of ["package.json", "package-lock.json"]) {
    if (fs2.existsSync(path2.join(source, file))) fs2.copyFileSync(path2.join(source, file), path2.join(target, file));
  }
  fs2.rmSync(path2.join(target, ".install-error"), { force: true });
  return { ...runtime, copiedTo: target };
}

// src/worker/client.ts
import { spawn } from "node:child_process";
import fs4 from "node:fs";
import path4 from "node:path";

// src/worker/runtime.ts
import fs3 from "node:fs";
import path3 from "node:path";
var NATIVE_PACKAGES = ["@relate/relate", "@huggingface/transformers", "@anthropic-ai/claude-agent-sdk"];
var INSTALL_STALE_MS = 10 * 60 * 1e3;
function installPaths(scriptsDir) {
  const root = path3.resolve(scriptsDir, "..");
  return {
    root,
    lock: path3.join(root, ".installing"),
    error: path3.join(root, ".install-error"),
    log: path3.join(loadConfig().dataDir, "install.log")
  };
}
function missingPackages(fromDir) {
  return NATIVE_PACKAGES.filter((name) => {
    for (let dir = fromDir; ; dir = path3.dirname(dir)) {
      if (fs3.existsSync(path3.join(dir, "node_modules", name, "package.json"))) return false;
      if (path3.dirname(dir) === dir) return true;
    }
  });
}
function resolveWorkerEntry(callerDir) {
  const bundled = path3.join(callerDir, "worker.js");
  if (!fs3.existsSync(bundled)) return { state: "ready", entry: path3.resolve(callerDir, "main.ts") };
  if (missingPackages(callerDir).length === 0) return { state: "ready", entry: bundled };
  const paths = installPaths(callerDir);
  if (fs3.existsSync(paths.lock) && Date.now() - fs3.statSync(paths.lock).mtimeMs < INSTALL_STALE_MS) {
    return { state: "needs-install", installing: true, scriptsDir: callerDir };
  }
  if (fs3.existsSync(paths.error)) return { state: "failed", message: fs3.readFileSync(paths.error, "utf8").trim() };
  return { state: "needs-install", installing: false, scriptsDir: callerDir };
}

// src/worker/client.ts
var HEALTH_TIMEOUT_MS = 400;
var START_WAIT_MS = 8e3;
var config = loadConfig();
function readWorker() {
  try {
    const info = JSON.parse(fs4.readFileSync(config.workerFile, "utf8"));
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
  const log = fs4.openSync(logFile, "a", 384);
  const child = spawn(process.execPath, [script], { detached: true, stdio: ["ignore", log, log], env: process.env });
  child.unref();
}
function startWorker() {
  fs4.mkdirSync(config.dataDir, { recursive: true, mode: 448 });
  const entry = resolveWorkerEntry(import.meta.dirname);
  if (entry.state === "ready") {
    spawnDetached(entry.entry, config.logFile);
    return null;
  }
  if (entry.state === "failed") return `relate-coding-memory could not install its dependencies: ${entry.message}`;
  if (!entry.installing) spawnDetached(path4.join(entry.scriptsDir, "setup.js"), installPaths(entry.scriptsDir).log);
  return "relate-coding-memory is installing its dependencies in the background (first run, usually under two minutes). Memory starts once that finishes.";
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
  throw new WorkerError(503, `The relate-coding-memory worker did not start. See ${config.logFile}`);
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

// src/cli.ts
var USAGE = `relate-coding-memory <command>

  status           what the store holds and where it lives
  project [on|off] whether sessions in this directory's project are recorded, and the switch for it
  export <file>    write the whole memory graph to a JSON-lines file (backup)
  import <file>    load an export into an empty store
  install <host>   set up memory in another agent: ${INSTALLABLE_HOSTS.join(", ")},
                   or "mcp" for the tools alone, to register by hand anywhere else
  uninstall <host> take it out again; the store is kept

Data directory: ${loadConfig().dataDir} (override with RELATE_MEMORY_DATA_DIR)`;
function runtimeForHosts() {
  const runtime = prepareRuntime(import.meta.dirname, loadConfig().dataDir);
  const scriptsDir = path5.dirname(runtime.hook);
  if (runtime.hook.endsWith(".js") && missingPackages(scriptsDir).length > 0) {
    console.log(`Installing the worker's packages into ${path5.dirname(scriptsDir)} (once, usually under two minutes)...`);
    spawnSync(process.execPath, [path5.join(scriptsDir, "setup.js")], { stdio: "ignore" });
    if (missingPackages(scriptsDir).length > 0) console.log(`They are not in place yet; the first session retries. Details in ${installPaths(scriptsDir).log}`);
  }
  return runtime;
}
function install(host) {
  if (host === "mcp") {
    const runtime = runtimeForHosts();
    console.log("Register this MCP server in the agent's configuration. It gives the agent the memory tools; its sessions are not recorded.\n");
    console.log(JSON.stringify({ mcpServers: { [MCP_SERVER]: { command: runtime.node, args: [runtime.mcp] } } }, null, 2));
    console.log("\nIf the agent starts MCP servers outside the project, set RELATE_MEMORY_PROJECT_DIR to the project directory in the server's env.");
    return 0;
  }
  if (!isInstallableHost(host)) return 2;
  for (const line of configureHost(host, runtimeForHosts())) console.log(line);
  return 0;
}
async function main() {
  const [command, file] = process.argv.slice(2);
  if (command === "install" && file) {
    const code = install(file);
    if (code !== 0) console.error(`Unknown host "${file}". Known: ${INSTALLABLE_HOSTS.join(", ")}, mcp.`);
    return code;
  }
  if (command === "uninstall" && file) {
    if (!isInstallableHost(file)) {
      console.error(`Unknown host "${file}". Known: ${INSTALLABLE_HOSTS.join(", ")}.`);
      return 2;
    }
    for (const line of configureHost(file, null)) console.log(line);
    return 0;
  }
  if (command === "status") {
    const reply = await callWorker("/v1/status", {}, 1e4);
    console.log(`relate-coding-memory ${String(reply.version)}, schema ${String(reply.schema)}`);
    console.log(`data: ${loadConfig().dataDir}`);
    for (const [key, value] of Object.entries(reply.stats)) console.log(`${key.replace(/[A-Z]/g, (c) => ` ${c.toLowerCase()}`)}: ${value}`);
    return 0;
  }
  if (command === "project" && (file === void 0 || file === "on" || file === "off")) {
    const reply = await callWorker("/v1/project/memory", { cwd: process.cwd(), ...file ? { memory: file } : {} }, 1e4);
    console.log(`Memory for project "${String(reply.project)}" is ${String(reply.memory)}.${reply.memory === "off" ? " Its sessions are not recorded." : ""}`);
    return 0;
  }
  if ((command === "export" || command === "import") && file) {
    const reply = await callWorker(`/v1/${command}`, { path: path5.resolve(file) }, 3e5);
    console.log(`${command === "export" ? "Exported" : "Imported"} ${String(reply.nodes)} nodes and ${String(reply.relationships)} relationships${command === "export" ? ` to ${String(reply.path)}` : ""}.`);
    return 0;
  }
  console.error(USAGE);
  return command === void 0 || command === "help" || command === "--help" ? 0 : 2;
}
main().then((code) => process.exit(code)).catch((err) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
});
