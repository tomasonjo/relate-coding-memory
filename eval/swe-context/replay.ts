/**
 * Replays a recorded Claude Code session through a plugin's hooks, as if the
 * session were happening now in `--cwd`. It reads the plugin's own hooks.json
 * and runs each hook command with the payload Claude Code would send, so any
 * plugin that captures through hooks can be fed the same recorded sessions.
 *
 *   node eval/swe-context/replay.ts --transcript <file.jsonl> --plugin <dir> \
 *     --cwd <checkout> --out <dir> [--session <uuid>] [--pre] [--map from=to ...]
 *
 * `--map` rewrites path prefixes found in the recording (first match wins,
 * given in order). `--pre` also fires PreToolUse hooks, which plugins use for
 * injection rather than capture.
 */
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

interface HookCommand {
  type: string;
  command: string;
  timeout?: number;
}
interface HookGroup {
  matcher?: string;
  hooks: HookCommand[];
}
type HookFile = { hooks: Record<string, HookGroup[]> };

export interface ToolCall {
  id: string;
  name: string;
  input: unknown;
  response: unknown;
  failed: boolean;
}
export interface Turn {
  prompt: string;
  calls: ToolCall[];
  closing: string;
}

export interface ReplayOptions {
  transcript: string;
  plugin: string;
  cwd: string;
  out: string;
  session?: string;
  pre?: boolean;
  maps?: [string, string][];
  env?: NodeJS.ProcessEnv;
}

export interface ReplayReport {
  session: string;
  turns: number;
  calls: number;
  failedCalls: number;
  hooksRun: number;
  hookErrors: { event: string; code: number | null; stderr: string }[];
  filePaths: number;
  filePathsFound: number;
  ms: number;
}

/** Rewrites every string in a JSON value. */
function mapStrings(value: unknown, fn: (text: string) => string): unknown {
  if (typeof value === "string") return fn(value);
  if (Array.isArray(value)) return value.map((item) => mapStrings(item, fn));
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, mapStrings(item, fn)]));
  }
  return value;
}

function rewriter(maps: [string, string][]): (text: string) => string {
  if (maps.length === 0) return (text) => text;
  const escaped = maps.map(([from]) => from.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
  // A prefix only counts at the start of a path, not in the middle of a word.
  const pattern = new RegExp(`(?<![\\w/.~-])(?:${escaped.join("|")})(?![\\w.-])`, "g");
  const lookup = new Map(maps);
  return (text) => text.replace(pattern, (match) => lookup.get(match) ?? match);
}

/** The turns of a recorded session: each request, its tool calls with their results, and the closing message. */
export function parse(file: string, rewrite: (text: string) => string = (text) => text): { lines: Record<string, unknown>[]; turns: Turn[] } {
  const lines: Record<string, unknown>[] = [];
  for (const raw of fs.readFileSync(file, "utf8").split("\n")) {
    if (!raw.trim()) continue;
    try {
      lines.push(mapStrings(JSON.parse(raw), rewrite) as Record<string, unknown>);
    } catch {
      // A truncated line in a recording is skipped.
    }
  }
  const turns: Turn[] = [];
  const pending = new Map<string, ToolCall>();
  for (const line of lines) {
    const message = line.message as { content?: unknown } | undefined;
    if (line.isSidechain === true || !message) continue;
    if (line.type === "user" && typeof message.content === "string") {
      turns.push({ prompt: message.content, calls: [], closing: "" });
      continue;
    }
    const turn = turns.at(-1);
    if (!turn || !Array.isArray(message.content)) continue;
    for (const block of message.content as Record<string, unknown>[]) {
      if (line.type === "assistant" && block.type === "tool_use") {
        const call: ToolCall = { id: String(block.id), name: String(block.name), input: block.input, response: undefined, failed: false };
        pending.set(call.id, call);
        turn.calls.push(call);
      } else if (line.type === "assistant" && block.type === "text" && typeof block.text === "string" && block.text.trim()) {
        turn.closing = block.text;
      } else if (line.type === "user" && block.type === "tool_result") {
        const call = pending.get(String(block.tool_use_id));
        if (!call) continue;
        call.failed = block.is_error === true;
        call.response = line.toolUseResult ?? block.content;
      }
    }
  }
  return { lines, turns };
}

function matches(matcher: string | undefined, value: string | undefined): boolean {
  if (!matcher || matcher === "*") return true;
  if (value === undefined) return true;
  try {
    return new RegExp(`^(?:${matcher})$`).test(value);
  } catch {
    return matcher === value;
  }
}

function run(command: string, payload: unknown, env: NodeJS.ProcessEnv, cwd: string, timeoutS: number): Promise<{ code: number | null; stderr: string }> {
  return new Promise((resolve) => {
    const child = spawn("/bin/sh", ["-c", command], { cwd, env, stdio: ["pipe", "ignore", "pipe"] });
    let stderr = "";
    child.stderr.on("data", (chunk: Buffer) => (stderr += chunk.toString()));
    const timer = setTimeout(() => child.kill("SIGKILL"), timeoutS * 1000);
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ code, stderr: stderr.slice(-500) });
    });
    child.on("error", (error) => {
      clearTimeout(timer);
      resolve({ code: null, stderr: String(error) });
    });
    child.stdin.on("error", () => {});
    child.stdin.end(JSON.stringify(payload));
  });
}

export async function replay(options: ReplayOptions): Promise<ReplayReport> {
  const started = Date.now();
  const session = options.session ?? randomUUID();
  const { lines, turns } = parse(options.transcript, rewriter(options.maps ?? []));
  fs.mkdirSync(options.out, { recursive: true });

  // The plugin may read the transcript at Stop, so it gets the rewritten one.
  const transcriptPath = path.join(options.out, `${session}.jsonl`);
  fs.writeFileSync(
    transcriptPath,
    lines.map((line) => JSON.stringify({ ...line, ...(line.sessionId ? { sessionId: session } : {}), ...(line.cwd ? { cwd: options.cwd } : {}) })).join("\n") + "\n",
  );

  const hookFile = JSON.parse(fs.readFileSync(path.join(options.plugin, "hooks", "hooks.json"), "utf8")) as HookFile;
  const env: NodeJS.ProcessEnv = { ...process.env, ...options.env, CLAUDE_PLUGIN_ROOT: options.plugin, CLAUDE_PROJECT_DIR: options.cwd };
  const base = { session_id: session, transcript_path: transcriptPath, cwd: options.cwd, permission_mode: "acceptEdits" };
  const report: ReplayReport = { session, turns: turns.length, calls: 0, failedCalls: 0, hooksRun: 0, hookErrors: [], filePaths: 0, filePathsFound: 0, ms: 0 };

  const fire = async (event: string, matchOn: string | undefined, extra: Record<string, unknown>): Promise<void> => {
    for (const group of hookFile.hooks[event] ?? []) {
      if (!matches(group.matcher, matchOn)) continue;
      for (const hook of group.hooks) {
        if (hook.type !== "command") continue;
        const result = await run(hook.command, { ...base, hook_event_name: event, ...extra }, env, options.cwd, hook.timeout ?? 60);
        report.hooksRun++;
        if (result.code !== 0) report.hookErrors.push({ event, code: result.code, stderr: result.stderr });
      }
    }
  };

  await fire("SessionStart", "startup", { source: "startup" });
  for (const turn of turns) {
    await fire("UserPromptSubmit", undefined, { prompt: turn.prompt });
    for (const call of turn.calls) {
      report.calls++;
      const filePath = (call.input as { file_path?: unknown } | null)?.file_path;
      if (typeof filePath === "string") {
        report.filePaths++;
        if (fs.existsSync(path.resolve(options.cwd, filePath))) report.filePathsFound++;
      }
      const tool = { tool_name: call.name, tool_input: call.input, tool_use_id: call.id };
      if (options.pre) await fire("PreToolUse", call.name, tool);
      if (call.failed) {
        report.failedCalls++;
        const error = typeof call.response === "string" ? call.response : JSON.stringify(call.response ?? "");
        await fire("PostToolUseFailure", call.name, { ...tool, error, is_interrupt: false });
      } else {
        await fire("PostToolUse", call.name, { ...tool, tool_response: call.response ?? "" });
      }
    }
    await fire("Stop", undefined, { stop_hook_active: false, last_assistant_message: turn.closing });
  }
  await fire("SessionEnd", "other", { reason: "other" });
  report.ms = Date.now() - started;
  return report;
}

function args(argv: string[]): ReplayOptions {
  const get = (name: string): string | undefined => {
    const at = argv.indexOf(`--${name}`);
    return at >= 0 ? argv[at + 1] : undefined;
  };
  const need = (name: string): string => {
    const value = get(name);
    if (!value) throw new Error(`--${name} is required`);
    return value;
  };
  const maps: [string, string][] = [];
  argv.forEach((arg, at) => {
    if (arg !== "--map") return;
    const [from, to] = (argv[at + 1] ?? "").split("=");
    if (from && to !== undefined) maps.push([from, to]);
  });
  return {
    transcript: need("transcript"),
    plugin: path.resolve(need("plugin")),
    cwd: path.resolve(need("cwd")),
    out: path.resolve(need("out")),
    session: get("session"),
    pre: argv.includes("--pre"),
    maps,
  };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  replay(args(process.argv.slice(2))).then(
    (report) => console.log(JSON.stringify(report, null, 2)),
    (error: unknown) => {
      console.error(String(error));
      process.exitCode = 1;
    },
  );
}
