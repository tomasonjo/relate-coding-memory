// Sets relate-coding-memory up in hosts that have no plugin marketplace: registers the
// hook commands and the MCP server in the host's own configuration files.
//
// Those files belong to the user and to other tools. Only entries this
// installer wrote are ever replaced or removed, a file that cannot be parsed is
// left untouched, and the first change to a file keeps a copy beside it.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { isRecord, MCP_SERVER } from "./shared.ts";

export const INSTALLABLE_HOSTS = ["codex", "cursor", "gemini"] as const;
export type InstallableHost = (typeof INSTALLABLE_HOSTS)[number];

export const isInstallableHost = (name: string): name is InstallableHost => (INSTALLABLE_HOSTS as readonly string[]).includes(name);

/** The programs a host is told to run, as absolute paths: hooks run with whatever PATH the host has. */
export interface Runtime {
  node: string;
  hook: string;
  mcp: string;
}

interface HookSpec {
  event: string;
  /** Which tools or sources the hook runs for; absent runs it for all. */
  matcher?: string;
  seconds: number;
}

// Capture hooks answer in milliseconds once the worker is up; the timeouts leave room for starting it.
// Codex runs hooks marked async only in newer builds and skips them in older ones, so none is.
const HOOKS: Record<InstallableHost, HookSpec[]> = {
  codex: [
    { event: "SessionStart", seconds: 20 },
    { event: "UserPromptSubmit", seconds: 10 },
    { event: "PreToolUse", matcher: "^(Bash|apply_patch)$", seconds: 5 },
    { event: "PostToolUse", seconds: 10 },
    { event: "Stop", seconds: 10 },
    // Codex allows this event three seconds at most.
    { event: "SessionEnd", seconds: 3 },
  ],
  gemini: [
    { event: "SessionStart", seconds: 20 },
    { event: "BeforeAgent", seconds: 10 },
    { event: "AfterTool", matcher: "*", seconds: 10 },
    { event: "AfterAgent", seconds: 10 },
    { event: "SessionEnd", seconds: 10 },
  ],
  cursor: [
    { event: "sessionStart", seconds: 20 },
    { event: "beforeSubmitPrompt", seconds: 10 },
    { event: "postToolUse", seconds: 10 },
    { event: "postToolUseFailure", seconds: 10 },
    { event: "afterFileEdit", seconds: 10 },
    { event: "afterAgentResponse", seconds: 10 },
    { event: "stop", seconds: 10 },
    { event: "sessionEnd", seconds: 10 },
  ],
};

// The last argument of every hook command this installer writes. The hook ignores it;
// it is how an entry is recognised as ours wherever the files are installed.
const MARKER = "--relate-coding-memory";
// What the plugin was called before: entries written then are recognised too, so installing again replaces them.
const LEGACY_MARKER = "--relate-memory";
const LEGACY_MCP_SERVER = "relate-memory";
const MCP_NAMES = [MCP_SERVER, LEGACY_MCP_SERVER];

export const hookCommand = (runtime: Runtime, host: InstallableHost, event: string): string => `"${runtime.node}" "${runtime.hook}" ${host} ${event} ${MARKER}`;

const isOurs = (entry: unknown): boolean =>
  isRecord(entry) && typeof entry.command === "string" && [MARKER, LEGACY_MARKER].some((marker) => (entry.command as string).trimEnd().endsWith(` ${marker}`));

type Json = Record<string, unknown>;

function hooksOf(document: Json, file: string): Json {
  if (document.hooks === undefined) return {};
  if (!isRecord(document.hooks)) throw new Error(`${file}: "hooks" is not an object.`);
  return document.hooks;
}

/**
 * Codex and Gemini CLI: { hooks: { Event: [{ matcher?, hooks: [{ type, command, ... }] }] } }.
 * Our hooks are taken out wherever they are and `ours` is appended; everything else keeps its place.
 */
export function mergeGroupedHooks(document: Json, ours: Record<string, Json>, file = "hooks"): Json {
  const merged: Json = {};
  for (const [event, groups] of Object.entries(hooksOf(document, file))) {
    if (!Array.isArray(groups)) throw new Error(`${file}: hooks.${event} is not a list.`);
    const kept = groups.flatMap((group) => {
      if (!isRecord(group) || !Array.isArray(group.hooks) || !group.hooks.some(isOurs)) return [group];
      const others = group.hooks.filter((hook) => !isOurs(hook));
      return others.length > 0 ? [{ ...group, hooks: others }] : [];
    });
    // An event is dropped only when removing our hook emptied it.
    if (kept.length > 0 || groups.length === 0) merged[event] = kept;
  }
  for (const [event, group] of Object.entries(ours)) merged[event] = [...((merged[event] as unknown[] | undefined) ?? []), group];
  return { ...document, hooks: merged };
}

/** Cursor: { version: 1, hooks: { event: [{ command, matcher?, timeout? }] } }. */
export function mergeFlatHooks(document: Json, ours: Record<string, Json>, file = "hooks"): Json {
  const merged: Json = {};
  for (const [event, entries] of Object.entries(hooksOf(document, file))) {
    if (!Array.isArray(entries)) throw new Error(`${file}: hooks.${event} is not a list.`);
    const kept = entries.filter((entry) => !isOurs(entry));
    if (kept.length > 0 || entries.length === 0) merged[event] = kept;
  }
  for (const [event, entry] of Object.entries(ours)) merged[event] = [...((merged[event] as unknown[] | undefined) ?? []), entry];
  return { ...document, version: document.version ?? 1, hooks: merged };
}

function ourHooks(host: InstallableHost, runtime: Runtime): Record<string, Json> {
  return Object.fromEntries(
    HOOKS[host].map(({ event, matcher, seconds }) => {
      const command = hookCommand(runtime, host, event);
      const match = matcher ? { matcher } : {};
      if (host === "cursor") return [event, { command, ...match, timeout: seconds }];
      // Gemini CLI counts in milliseconds and lists hooks by name in its /hooks panel.
      if (host === "gemini") return [event, { ...match, hooks: [{ type: "command", name: `${MCP_SERVER}-${event}`, command, timeout: seconds * 1000 }] }];
      return [event, { ...match, hooks: [{ type: "command", command, timeout: seconds }] }];
    }),
  );
}

/** Cursor and Gemini CLI: { mcpServers: { name: { command, args, env? } } }. `server` null removes ours. */
export function mergeMcpServers(document: Json, server: Json | null, file = "mcpServers"): Json {
  if (document.mcpServers !== undefined && !isRecord(document.mcpServers)) throw new Error(`${file}: "mcpServers" is not an object.`);
  const others = Object.fromEntries(Object.entries((document.mcpServers ?? {}) as Json).filter(([name]) => !MCP_NAMES.includes(name)));
  if (server) return { ...document, mcpServers: { ...others, [MCP_SERVER]: server } };
  if (document.mcpServers === undefined) return document;
  return { ...document, mcpServers: others };
}

const TOML_TABLE = `[mcp_servers.${MCP_SERVER}]`;

/**
 * Codex keeps MCP servers in config.toml. Our table (and its sub-tables) is cut out wherever it
 * is, and the new one, if any, is added at the end, where a new table cannot land inside another.
 */
export function setCodexMcpTable(toml: string, runtime: Runtime | null): string {
  const kept: string[] = [];
  let inOurs = false;
  for (const line of toml.split("\n")) {
    const header = /^\s*\[\[?\s*([^\]]+?)\s*\]\]?\s*(#.*)?$/.exec(line)?.[1];
    if (header !== undefined) inOurs = MCP_NAMES.some((name) => header === `mcp_servers.${name}` || header.startsWith(`mcp_servers.${name}.`));
    if (!inOurs) kept.push(line);
  }
  const removed = kept.length !== toml.split("\n").length;
  if (!runtime && !removed) return toml;
  const rest = kept.join("\n").trimEnd();
  if (!runtime) return rest ? `${rest}\n` : "";
  // JSON string syntax is also valid for a TOML basic string.
  const table = `${TOML_TABLE}\ncommand = ${JSON.stringify(runtime.node)}\nargs = [${JSON.stringify(runtime.mcp)}]\n`;
  return rest ? `${rest}\n\n${table}` : table;
}

export interface ConfigFiles {
  hooks: string;
  mcp: string;
}

/** Where each host reads its configuration, honouring the variables the hosts themselves honour. */
export function configFiles(host: InstallableHost, env: NodeJS.ProcessEnv = process.env, home = os.homedir()): ConfigFiles {
  if (host === "codex") {
    const dir = env.CODEX_HOME || path.join(home, ".codex");
    return { hooks: path.join(dir, "hooks.json"), mcp: path.join(dir, "config.toml") };
  }
  if (host === "gemini") {
    // GEMINI_CLI_HOME names the parent of .gemini.
    const settings = path.join(env.GEMINI_CLI_HOME || home, ".gemini", "settings.json");
    return { hooks: settings, mcp: settings };
  }
  return { hooks: path.join(home, ".cursor", "hooks.json"), mcp: path.join(home, ".cursor", "mcp.json") };
}

function readJson(file: string): Json {
  if (!fs.existsSync(file)) return {};
  const raw = fs.readFileSync(file, "utf8").replace(/^﻿/, "");
  if (!raw.trim()) return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    throw new Error(`${file} is not valid JSON (${err instanceof Error ? err.message : String(err)}). It was left untouched.`);
  }
  if (!isRecord(parsed)) throw new Error(`${file} does not hold a JSON object. It was left untouched.`);
  return parsed;
}

/** Replaces the file's content. Keeps the first original beside it. */
function write(file: string, content: string): void {
  const existing = fs.existsSync(file) ? fs.readFileSync(file, "utf8") : undefined;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const backup = `${file}.relate-coding-memory.bak`;
  // These files can hold tokens for other MCP servers, so the copy is readable by the owner only.
  if (existing !== undefined && !fs.existsSync(backup)) fs.writeFileSync(backup, existing, { mode: 0o600 });
  // Written beside the target and renamed, so the host never reads half a file.
  const temporary = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(temporary, content, { mode: existing !== undefined ? fs.statSync(file).mode & 0o777 : 0o600 });
  fs.renameSync(temporary, file);
}

/** The file's new content, or null when the change leaves it as it is. */
function changedJson(file: string, change: (document: Json) => Json): string | null {
  const before = readJson(file);
  const after = change(before);
  return JSON.stringify(after) === JSON.stringify(before) ? null : JSON.stringify(after, null, 2) + "\n";
}

function changedText(file: string, change: (content: string) => string): string | null {
  const before = fs.existsSync(file) ? fs.readFileSync(file, "utf8") : "";
  const after = change(before);
  return after === before ? null : after;
}

const NEXT_STEP: Record<InstallableHost, string> = {
  codex: "Start Codex and run /hooks to review and trust the new hooks: Codex does not run a hook until it has been approved.",
  cursor: "Restart Cursor. The hooks are listed under Settings, Hooks, and the tools under MCP.",
  gemini: "Start a new Gemini CLI session. /hooks lists the hooks and /mcp the tools.",
};

/**
 * Registers the hooks and the MCP server for one host, or with `runtime` null removes them.
 * Returns the lines to show the user. Throws, with nothing half-written, on a file it cannot read.
 */
export function configureHost(host: InstallableHost, runtime: Runtime | null, files: ConfigFiles = configFiles(host)): string[] {
  const ours = runtime ? ourHooks(host, runtime) : {};
  const mcpServer = runtime && { command: runtime.node, args: [runtime.mcp] };
  // Every file is read and merged before any is written, so a problem in one leaves them all as they were.
  const planned: [file: string, content: string | null][] = [];
  if (host === "gemini") {
    planned.push([files.hooks, changedJson(files.hooks, (doc) => mergeMcpServers(mergeGroupedHooks(doc, ours, files.hooks), mcpServer, files.hooks))]);
  } else if (host === "codex") {
    planned.push([files.hooks, changedJson(files.hooks, (doc) => mergeGroupedHooks(doc, ours, files.hooks))]);
    planned.push([files.mcp, changedText(files.mcp, (toml) => setCodexMcpTable(toml, runtime))]);
  } else {
    // Cursor starts MCP servers outside the project; it fills in the workspace folder here.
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

/**
 * The node that is running this, by the most durable path to it. A package manager's own path
 * carries the version (Homebrew's Cellar, nvm) and is gone after an upgrade; the entry on PATH
 * that leads to the same binary stays.
 */
export function stableNodePath(env: NodeJS.ProcessEnv = process.env, running = process.execPath): string {
  const real = (file: string): string | undefined => {
    try {
      return fs.realpathSync(file);
    } catch {
      return undefined;
    }
  };
  const target = real(running);
  for (const dir of (env.PATH ?? "").split(path.delimiter)) {
    if (!dir || !path.isAbsolute(dir)) continue;
    const candidate = path.join(dir, path.basename(running));
    if (target !== undefined && real(candidate) === target) return candidate;
  }
  return running;
}

/**
 * Decides what the hosts are told to run, given the directory of the running CLI.
 *
 * From a source checkout that is the TypeScript itself. From a built plugin the scripts are first
 * copied to `<data dir>/plugin`: Claude Code keeps its copy in a folder named after the version,
 * which is gone after the next update, and a host's configuration is written once.
 */
export function prepareRuntime(cliDir: string, dataDir: string, node = stableNodePath()): Runtime & { copiedTo?: string } {
  if (!fs.existsSync(path.join(cliDir, "worker.js"))) {
    return { node, hook: path.join(cliDir, "hosts", "hook.ts"), mcp: path.join(cliDir, "mcp", "main.ts") };
  }
  const source = path.dirname(cliDir);
  const target = path.join(dataDir, "plugin");
  const runtime = { node, hook: path.join(target, "scripts", "hook.js"), mcp: path.join(target, "scripts", "mcp.js") };
  if (path.resolve(source) === path.resolve(target)) return runtime;
  fs.mkdirSync(path.join(target, "scripts"), { recursive: true, mode: 0o700 });
  for (const file of fs.readdirSync(cliDir)) {
    if (file.endsWith(".js")) fs.copyFileSync(path.join(cliDir, file), path.join(target, "scripts", file));
  }
  // The package list the worker's native packages are installed from; node_modules is installed, not copied.
  for (const file of ["package.json", "package-lock.json"]) {
    if (fs.existsSync(path.join(source, file))) fs.copyFileSync(path.join(source, file), path.join(target, file));
  }
  fs.rmSync(path.join(target, ".install-error"), { force: true });
  return { ...runtime, copiedTo: target };
}
