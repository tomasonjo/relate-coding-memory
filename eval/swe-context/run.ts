/**
 * SWE-ContextBench pilot: does memory of an earlier, linked task help Claude
 * Code solve a later one?
 *
 *   node eval/swe-context/run.ts solve --work <dir> --arm none|summary|relate|claude-mem [--set pilot|holdout] [--tasks id,id] [-j 3]
 *                                      [--label <name>] [--plugin <dir>] [--tasks-file tasks-all.json] [--slim]
 *   node eval/swe-context/run.ts memory --work <dir> --arm relate [--set ...] [--tasks ...] [--label <name>] [-j 3]
 *   node eval/swe-context/run.ts report --work <dir>
 *
 * `memory` stops after the replay: it builds the store, saves what the plugin
 * would put in front of a new session (context.md) and the store's contents
 * (export.jsonl), and solves nothing. verify.ts reads context.md, so a change
 * to what memory records or shows can be measured without paying for solves.
 *
 * `--tasks-file tasks-all.json` runs all 97 tasks (tools/all.py writes it; grade them with
 * tools/grade_each.py), and `--slim` deletes each run's checkout and environment once the patch is saved.
 *
 * `--label` names the run folder (default: the arm), so two versions of one
 * plugin can be compared; `--plugin` points the arm at another copy of it.
 *
 * For each task and arm: copy the repository at the task's commit, replay the
 * benchmark's recorded session of the linked earlier task through the plugin's
 * hooks into a fresh store, then run one headless Claude Code session on the
 * task and save its diff as a prediction for the benchmark's own grader.
 * See README.md for the layout of <dir> and how to grade.
 */
import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { replay, type ReplayReport } from "./replay.ts";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, "../..");
export const SOLVER_MODEL = "claude-sonnet-5-5";
export const MEMORY_MODEL = "claude-haiku-5-5";
export const MAX_COST_USD = 2.5;
const SOLVE_TIMEOUT_MS = 40 * 60_000;
const DONE_IDLE_MS = 5 * 60_000;
/** MCP servers the account loads on its own, hidden from the solver in every arm. */
export const HIDE_TOOLS = (process.env.EVAL_HIDE_TOOLS ?? "mcp__claude_ai_Claude_Docs,mcp__claude_ai_Gmail,mcp__claude_ai_Google_Calendar,mcp__claude_ai_Google_Drive,mcp__claude_ai_monday_com,mcp__plugin_semgrep_guardian").split(",").filter(Boolean);
/** Where the recorded sessions kept the repository, mapped onto this run's checkout. */
const RECORDED_ROOTS = ["~/desktop/swebench_9_15/testbed", "./swebench_9_15/testbed", "swebench_9_15/testbed", "testbed"];
const RECORDED_PARENTS = ["~/desktop/swebench_9_15", "./swebench_9_15"];

interface Task {
  id: string;
  repo: string;
  role?: string;
  exp: { id: string; transcript: string[]; shared: string[] | null }[];
}
export interface Case {
  instance_id: string;
  repo: string;
  base_commit: string;
  problem_statement: string;
}
export interface Workspace {
  dir: string;
  checkout: string;
  data: string;
}
export interface Arm {
  name: string;
  plugin?: string;
  tools: string[];
  env(ws: Workspace): Record<string, string>;
  /** Resolves when everything captured so far has been written to the store. */
  settle(ws: Workspace): Promise<void>;
  /** What the store holds, for the report. */
  snapshot(ws: Workspace): Promise<Record<string, unknown>>;
  /** Saves the session-start context and the store's contents into the run folder. Only for arms that can. */
  dump?(ws: Workspace): Promise<void>;
  stop(ws: Workspace): Promise<void>;
  /** Text added to the solver's system prompt, for arms that hand something over without a plugin. */
  systemPrompt?(work: string, task: Task): string;
}

export const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

async function post(url: string, body: unknown, headers: Record<string, string> = {}, timeoutMs = 600_000): Promise<unknown> {
  const response = await fetch(url, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body), signal: AbortSignal.timeout(timeoutMs) });
  return response.json();
}

function relateWorker(ws: Workspace): { url: string; headers: Record<string, string>; pid: number } {
  const info = JSON.parse(fs.readFileSync(path.join(ws.data, "worker.json"), "utf8")) as { port: number; token: string; pid: number };
  return { url: `http://127.0.0.1:${info.port}`, headers: { "x-relate-memory-token": info.token }, pid: info.pid };
}

const relate: Arm = {
  name: "relate",
  plugin: path.join(REPO, "src/hosts/claude-code"),
  tools: ["mcp__plugin_relate-coding-memory_memory__*"],
  // A replay does not touch the working tree, so an edit made through the shell would not be seen: every turn is extracted, as when the sessions were recorded.
  env: (ws) => ({ RELATE_MEMORY_DATA_DIR: ws.data, RELATE_MEMORY_MODEL: MEMORY_MODEL, RELATE_MEMORY_EXTRACT: "always" }),
  async settle(ws) {
    const worker = relateWorker(ws);
    // fetch gives up on a response after five minutes whatever the timeout says, and a long replay through an older
    // version can take longer to extract. Waiting again is safe: a flush only waits for what is queued.
    for (let attempt = 1; ; attempt++) {
      try {
        await post(`${worker.url}/v1/flush`, {}, worker.headers);
        return;
      } catch (error) {
        if (attempt >= 6) throw error;
      }
    }
  },
  async snapshot(ws) {
    const worker = relateWorker(ws);
    const status = (await post(`${worker.url}/v1/status`, {}, worker.headers)) as { stats: Record<string, number> };
    const context = (await post(`${worker.url}/v1/context/session`, { cwd: ws.checkout }, worker.headers)) as { text?: string };
    return { ...status.stats, sessionContextChars: context.text?.length ?? 0 };
  },
  async dump(ws) {
    const worker = relateWorker(ws);
    const context = (await post(`${worker.url}/v1/context/session`, { cwd: ws.checkout }, worker.headers)) as { text?: string };
    fs.writeFileSync(path.join(ws.dir, "context.md"), context.text ?? "");
    await post(`${worker.url}/v1/export`, { path: path.join(ws.dir, "export.jsonl") }, worker.headers);
  },
  async stop(ws) {
    try {
      process.kill(relateWorker(ws).pid, "SIGTERM");
    } catch {
      // Already gone.
    }
    await sleep(1500);
  },
};

const CLAUDE_MEM_PLUGIN = process.env.CLAUDE_MEM_PLUGIN ?? path.join(process.env.HOME ?? "", ".claude/plugins/cache/thedotmack/claude-mem/17.0.0");

/** A port per workspace, away from claude-mem's default so the user's own worker is never touched. */
function claudeMemPort(ws: Workspace): number {
  let hash = 0;
  for (const char of ws.dir) hash = (hash * 31 + char.charCodeAt(0)) >>> 0;
  return 38_100 + (hash % 800);
}

/**
 * claude-mem's hooks.json calls a `claude-mem` launcher binary that its first
 * session compiles into ~/.local/bin, and that launcher does nothing while the
 * plugin is switched off in ~/.claude/settings.json. The eval leaves both
 * alone: this builds a copy of the plugin whose hooks call the same hook
 * service through claude-mem's own bun-runner.js, and CLAUDE_MEM_QODER_HOOK
 * (which only skips the "switched off" check) is set for the run.
 */
function claudeMemWrapper(): string {
  const dir = path.join(path.dirname(fileURLToPath(import.meta.url)), ".claude-mem-plugin");
  const marker = path.join(dir, "hooks", "hooks.json");
  if (fs.existsSync(marker)) return dir;
  fs.mkdirSync(path.join(dir, "hooks"), { recursive: true });
  for (const entry of fs.readdirSync(CLAUDE_MEM_PLUGIN)) {
    if (entry === "hooks" || entry === "hooks.json") continue;
    fs.symlinkSync(path.join(CLAUDE_MEM_PLUGIN, entry), path.join(dir, entry));
  }
  const runner = `node "${CLAUDE_MEM_PLUGIN}/scripts/bun-runner.js"`;
  const hook = (event: string, timeout: number, async = false): HookEntry => ({
    type: "command",
    command: `${runner} "${CLAUDE_MEM_PLUGIN}/scripts/hook-service.cjs" hook claude-code ${event}`,
    timeout,
    ...(async ? { async: true } : {}),
  });
  // Same events, matchers, timeouts and sync/async split as claude-mem 17.0.0's hooks.json,
  // without Setup (dependency check) and ensure-launcher (compiles the binary).
  const hooks = {
    SessionStart: [
      { matcher: "startup|resume|clear|compact", hooks: [{ type: "command", command: `${runner} "${CLAUDE_MEM_PLUGIN}/scripts/worker-service.cjs" start`, timeout: 60, async: true }] },
      { matcher: "startup|clear|compact", hooks: [hook("context", 60)] },
    ],
    UserPromptSubmit: [{ hooks: [hook("session-init", 15)] }],
    PostToolUse: [{ matcher: "*", hooks: [hook("observation", 120, true)] }],
    PostToolUseFailure: [{ matcher: "*", hooks: [hook("observation", 120, true)] }],
    PreToolUse: [{ matcher: "Read|^read_file$|^Bash$|^Grep$|^Glob$|^memory_search$|^memory$|^mcp__.+__memory_search$", hooks: [hook("file-context", 15)] }],
    Stop: [{ hooks: [hook("summarize", 120, true)] }],
    SubagentStop: [{ hooks: [hook("subagent-stop", 30, true)] }],
    SessionEnd: [{ hooks: [hook("session-end", 60, true)] }],
  };
  fs.writeFileSync(marker, JSON.stringify({ hooks }, null, 2));
  return dir;
}
interface HookEntry {
  type: string;
  command: string;
  timeout: number;
  async?: boolean;
}

function claudeMemStatus(ws: Workspace): Promise<Record<string, unknown>> {
  return fetch(`http://127.0.0.1:${claudeMemPort(ws)}/api/processing-status`, { signal: AbortSignal.timeout(5000) }).then((r) => r.json() as Promise<Record<string, unknown>>);
}

const claudeMem: Arm = {
  name: "claude-mem",
  get plugin() {
    return claudeMemWrapper();
  },
  tools: ["mcp__plugin_claude-mem_mcp-search__*"],
  env: (ws) => ({
    CLAUDE_MEM_DATA_DIR: ws.data,
    CLAUDE_MEM_WORKER_PORT: String(claudeMemPort(ws)),
    CLAUDE_MEM_WORKER_SCRIPT_PATH: path.join(CLAUDE_MEM_PLUGIN, "scripts/worker-service.cjs"),
    CLAUDE_MEM_QODER_HOOK: "1",
    // Same memory model as the other arm; claude-mem's default is the "haiku" alias.
    CLAUDE_MEM_MODEL: MEMORY_MODEL,
    CLAUDE_MEM_TIER_SIMPLE_MODEL: MEMORY_MODEL,
    // Not part of what is measured: self-update, usage reporting, watching the user's other transcripts.
    DISABLE_AUTOUPDATER: "1",
    DO_NOT_TRACK: "1",
    CLAUDE_MEM_TELEMETRY: "0",
    CLAUDE_MEM_TRANSCRIPTS_ENABLED: "false",
  }),
  async settle(ws) {
    const spool = path.join(ws.data, "state", "hook-spool");
    const spooled = (): number => (fs.existsSync(spool) ? fs.readdirSync(spool).filter((name) => name.endsWith(".json")).length : 0);
    // Quiet for three checks in a row counts as done.
    let quiet = 0;
    for (let i = 0; i < 240 && quiet < 3; i++) {
      await sleep(5000);
      try {
        const status = await claudeMemStatus(ws);
        quiet = status.isProcessing === false && Number(status.queueDepth ?? 0) === 0 && spooled() === 0 ? quiet + 1 : 0;
      } catch {
        quiet = 0;
      }
    }
  },
  async snapshot(ws) {
    const db = path.join(ws.data, "claude-mem.db");
    if (!fs.existsSync(db)) return { error: "no database" };
    const count = (table: string): number | string => {
      try {
        return Number(execFileSync("sqlite3", ["-readonly", db, `select count(*) from ${table}`], { encoding: "utf8" }).trim());
      } catch (error) {
        return String(error).slice(0, 80);
      }
    };
    const status = await claudeMemStatus(ws).catch(() => ({}) as Record<string, unknown>);
    return { observations: count("observations"), summaries: count("session_summaries"), sessions: count("sdk_sessions"), expiredObserverInputs: status.expiredObserverInputs };
  },
  async stop(ws) {
    try {
      await fetch(`http://127.0.0.1:${claudeMemPort(ws)}/api/admin/shutdown`, { method: "POST", signal: AbortSignal.timeout(5000) });
    } catch {
      // Already gone.
    }
    await sleep(1500);
  },
};

const none: Arm = { name: "none", tools: [], env: () => ({}), settle: async () => {}, snapshot: async () => ({}), stop: async () => {} };
/**
 * No plugin: the solver is handed a summary of the linked earlier session (summarize.ts writes them). The benchmark's
 * "oracle summary": the ceiling for recalling what an earlier session did, not a test of a memory plugin.
 */
const summary: Arm = {
  ...none,
  name: "summary",
  systemPrompt(work, task) {
    const notes = task.exp.map((e) => fs.readFileSync(path.join(work, "summaries", `${e.id}.md`), "utf8").trim());
    return ["A summary of an earlier session in this repository, on a related task. Its changes may not be in this checkout.", "", ...notes].join("\n");
  },
};
/** relate-coding-memory with one kind of scope switched off in the store: knowledge links to no entities, or to no files. */
const relateLinks = (links: "no-entities" | "no-files"): Arm => ({ ...relate, name: `relate-${links}`, env: (ws) => ({ ...relate.env(ws), RELATE_MEMORY_LINKS: links }) });
export const ARMS: Record<string, Arm> = {
  none,
  summary,
  relate,
  "relate-no-entities": relateLinks("no-entities"),
  "relate-no-files": relateLinks("no-files"),
  "claude-mem": claudeMem,
};

export function prompt(task: Case): string {
  return [
    `You are in a checkout of ${task.repo} at commit ${task.base_commit}.`,
    "Resolve the issue below by editing the source code in this repository.",
    "Do not add or change tests: hidden tests will check the fix. Work offline: do not fetch anything from the network and do not install packages outside the active virtual environment.",
    "When you are done, say in a few lines what you changed.",
    "",
    "<issue>",
    task.problem_statement.trim(),
    "</issue>",
  ].join("\n");
}

export function sh(command: string, args: string[], cwd: string): string {
  return execFileSync(command, args, { cwd, encoding: "utf8", maxBuffer: 256 * 1024 * 1024, stdio: ["ignore", "pipe", "pipe"] });
}

/** The repository at the task's commit with no history and no remote, so the fix cannot be looked up. */
export function seed(work: string, task: Case): string {
  const name = task.repo.split("/")[1]!;
  const dir = path.join(work, "seeds", task.instance_id, name);
  const seeded = (): boolean => fs.existsSync(path.join(dir, ".git", "eval-seeded"));
  if (seeded()) return dir;
  // Built beside the final place and moved in whole, so two arms seeding one task at once cannot see each other's half-made checkout.
  const building = `${dir}.${process.pid}`;
  fs.mkdirSync(building, { recursive: true });
  sh("git", ["init", "-q"], building);
  sh("git", ["fetch", "-q", "--depth", "1", `https://github.com/${task.repo}.git`, task.base_commit], building);
  sh("git", ["checkout", "-q", "FETCH_HEAD"], building);
  sh("git", ["checkout", "-q", "-b", "task"], building);
  fs.writeFileSync(path.join(building, ".git", "eval-seeded"), task.base_commit);
  try {
    fs.renameSync(building, dir);
  } catch {
    // Another arm finished first, and its checkout is the same commit. Anything else in the way is a leftover of a stopped run.
    if (seeded()) {
      fs.rmSync(building, { recursive: true, force: true });
    } else {
      fs.rmSync(dir, { recursive: true, force: true });
      fs.renameSync(building, dir);
    }
  }
  return dir;
}

export function runClaude(args: string[], cwd: string, env: NodeJS.ProcessEnv, out: string): Promise<number | null> {
  return new Promise((resolve) => {
    const child = spawn("claude", args, { cwd, env, stdio: ["ignore", fs.openSync(out, "w"), fs.openSync(`${out}.err`, "w")] });
    const timer = setTimeout(() => child.kill("SIGTERM"), SOLVE_TIMEOUT_MS);
    // A session can report its result and still not exit, kept open by something it started (a shell
    // left waiting for input). Once the trace ends in a result and has been still for a while, it is ended.
    const watch = setInterval(() => {
      try {
        if (Date.now() - fs.statSync(out).mtimeMs < DONE_IDLE_MS) return;
        const text = fs.readFileSync(out, "utf8").trimEnd();
        if ((JSON.parse(text.slice(text.lastIndexOf("\n") + 1)) as { type?: string }).type === "result") child.kill("SIGTERM");
      } catch {
        // No trace yet, or its last line is still being written.
      }
    }, 15_000);
    child.on("close", (code) => {
      clearTimeout(timer);
      clearInterval(watch);
      resolve(code);
    });
  });
}

export interface Trace {
  costUsd?: number;
  turns?: number;
  durationMs?: number;
  stop?: string;
  tools: Record<string, number>;
  plugins: string[];
  /** MCP tools the solver could see that do not belong to the arm's plugin; should be empty. */
  strayMcpTools: string[];
  /** What the plugin put in front of the solver at session start. The line counts are of relate-coding-memory's sections. */
  startContext?: { chars: number; holds: number; disputed: number; absent: number };
}

function lineCount(text: string, title: string): number {
  const section = text.split(/\n(?=## )/).find((part) => part.startsWith(title));
  return section ? section.split("\n").filter((line) => line.startsWith("- ")).length : 0;
}

export function readTrace(file: string): Trace {
  const trace: Trace = { tools: {}, plugins: [], strayMcpTools: [] };
  if (!fs.existsSync(file)) return trace;
  for (const raw of fs.readFileSync(file, "utf8").split("\n")) {
    if (!raw.trim()) continue;
    let event: Record<string, unknown>;
    try {
      event = JSON.parse(raw) as Record<string, unknown>;
    } catch {
      continue;
    }
    if (event.type === "system" && event.subtype === "init") {
      trace.plugins = ((event.plugins as { name: string; path: string }[]) ?? []).filter((p) => p.path !== "builtin").map((p) => p.name);
      trace.strayMcpTools = ((event.tools as string[]) ?? []).filter((tool) => tool.startsWith("mcp__") && !/^mcp__plugin_(relate-coding-memory|claude-mem)_/.test(tool));
    } else if (event.type === "system" && event.subtype === "hook_response" && trace.startContext === undefined) {
      let text = "";
      try {
        text = (JSON.parse(String(event.output ?? event.stdout ?? "")) as { hookSpecificOutput?: { additionalContext?: string } }).hookSpecificOutput?.additionalContext ?? "";
      } catch {
        // A hook that printed nothing, or something that is not context.
      }
      if (text) {
        trace.startContext = {
          chars: text.length,
          holds: lineCount(text, "## What currently holds"),
          disputed: (text.match(/\(DISPUTED by /g) ?? []).length,
          absent: lineCount(text, "## Not in the code now") + lineCount(text, "## Earlier work that is not in the code now"),
        };
      }
    } else if (event.type === "assistant") {
      const content = (event.message as { content?: { type: string; name?: string }[] }).content ?? [];
      for (const block of content) if (block.type === "tool_use" && block.name) trace.tools[block.name] = (trace.tools[block.name] ?? 0) + 1;
    } else if (event.type === "result") {
      // A session can end more than once (it is woken when a background command finishes):
      // the cost is cumulative, turns and time are per ending.
      trace.costUsd = event.total_cost_usd as number;
      trace.turns = (trace.turns ?? 0) + (event.num_turns as number);
      trace.durationMs = (trace.durationMs ?? 0) + (event.duration_ms as number);
      trace.stop = String(event.subtype);
    }
  }
  return trace;
}

class Unusable extends Error {}

async function solveOne(work: string, arm: Arm, label: string, task: Task, log: (text: string) => void, memoryOnly = false, slim = false): Promise<void> {
  const spec = JSON.parse(fs.readFileSync(path.join(work, "gold/instances", `${task.id}.json`), "utf8")) as Case;
  const dir = path.join(work, "runs", label, task.id);
  const resultFile = path.join(dir, memoryOnly ? "memory.json" : "result.json");
  if (fs.existsSync(resultFile)) return log(`${task.id}: already done`);
  fs.rmSync(dir, { recursive: true, force: true });
  fs.mkdirSync(dir, { recursive: true });
  const source = seed(work, spec);
  const ws: Workspace = { dir, checkout: path.join(dir, path.basename(source)), data: path.join(dir, "data") };
  sh("cp", ["-Rc", source, ws.checkout], dir);
  if (!memoryOnly) sh("uv", ["venv", "--seed", "-q", path.join(dir, "venv")], dir);
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    ...arm.env(ws),
    VIRTUAL_ENV: path.join(dir, "venv"),
    PATH: `${path.join(dir, "venv", "bin")}:${process.env.PATH ?? ""}`,
    PIP_REQUIRE_VIRTUALENV: "1",
  };
  const result: Record<string, unknown> = { task: task.id, arm: arm.name, label, set: task.role ?? "pilot", experiences: task.exp.map((e) => e.id), sharesGoldFile: task.exp.some((e) => (e.shared?.length ?? 0) > 0) };

  try {
    if (arm.plugin) {
      const maps: [string, string][] = [...RECORDED_ROOTS.map((from): [string, string] => [from, ws.checkout]), ...RECORDED_PARENTS.map((from): [string, string] => [from, dir])];
      // Longest prefix first, so the repository root wins over its parent.
      maps.sort((a, b) => b[0].length - a[0].length);
      const replays: ReplayReport[] = [];
      for (const experience of task.exp) {
        const transcript = path.join(work, "repo/cases/SWEContextBench Lite Past Experience", experience.transcript[0]!);
        log(`${task.id}: replaying ${experience.id}`);
        replays.push(await replay({ transcript, plugin: arm.plugin, cwd: ws.checkout, out: path.join(dir, "replay"), maps, env }));
        await arm.settle(ws);
      }
      result.replay = replays.map(({ hookErrors, ...rest }) => ({ ...rest, hookErrors: hookErrors.length, firstHookError: hookErrors[0] }));
      result.memory = await arm.snapshot(ws);
      // Anything a plugin wrote into the checkout while building memory stays; it is part of what the plugin does.
      result.replayLeftInCheckout = sh("git", ["status", "--porcelain"], ws.checkout).trim().split("\n").filter(Boolean);
      log(`${task.id}: memory ${JSON.stringify(result.memory)}`);
    }
    if (memoryOnly) {
      if (!arm.dump) throw new Error(`arm ${arm.name} cannot save its memory`);
      await arm.dump(ws);
      return;
    }

    const args = [
      "-p", prompt(spec),
      "--model", SOLVER_MODEL,
      "--permission-mode", "acceptEdits",
      "--setting-sources", "project",
      "--tools", "Bash,Read,Edit,Write,Glob,Grep",
      "--allowedTools", "Bash", "Read", "Edit", "Write", "Glob", "Grep", ...arm.tools,
      // --strict-mcp-config would also drop the plugin's own MCP server, so the
      // account's other servers are removed by name instead (EVAL_HIDE_TOOLS, same in every arm).
      "--disallowedTools", "WebFetch", "WebSearch", ...HIDE_TOOLS,
      "--max-budget-usd", String(MAX_COST_USD),
      "--output-format", "stream-json", "--verbose",
      ...(arm.plugin ? ["--plugin-dir", arm.plugin] : []),
      ...(arm.systemPrompt ? ["--append-system-prompt", arm.systemPrompt(work, task)] : []),
    ];
    log(`${task.id}: solving`);
    result.exit = await runClaude(args, ws.checkout, env, path.join(dir, "solve.jsonl"));
    Object.assign(result, readTrace(path.join(dir, "solve.jsonl")));

    sh("git", ["add", "-A"], ws.checkout);
    const patch = sh("git", ["diff", "--cached", "HEAD"], ws.checkout);
    fs.writeFileSync(path.join(dir, "model.patch"), patch);
    result.patchFiles = [...patch.matchAll(/^diff --git a\/(\S+)/gm)].map((m) => m[1]);
    const predictions = path.join(work, "runs", label, "predictions");
    fs.mkdirSync(predictions, { recursive: true });
    fs.writeFileSync(path.join(predictions, `${task.id}_preds.json`), JSON.stringify({ [task.id]: { model_name_or_path: label, instance_id: task.id, model_patch: patch } }));
    if (arm.plugin) {
      await arm.settle(ws).catch(() => {});
      result.memoryAfter = await arm.snapshot(ws).catch((error: unknown) => ({ error: String(error) }));
    }
  } catch (error) {
    result.error = String(error).slice(0, 600);
  } finally {
    await arm.stop(ws).catch(() => {});
    // A session that ended at once, at no cost and with an error exit, never ran: the account's usage limit, or the CLI
    // failing to start. Its result is kept aside, so a rerun solves the task, and the run stops taking new tasks.
    const unusable = !memoryOnly && result.error === undefined && result.exit !== 0 && Number(result.costUsd ?? 0) === 0;
    fs.writeFileSync(unusable ? path.join(dir, "result.unusable.json") : resultFile, JSON.stringify(result, null, 2));
    if (unusable) throw new Unusable(`${task.id}: the session did not run (exit ${String(result.exit)}, no cost)`);
    // The patch, the trace and the store are kept; the checkout and the environment can be made again from the seed.
    if (slim && !memoryOnly) for (const name of [path.basename(ws.checkout), "venv"]) fs.rmSync(path.join(dir, name), { recursive: true, force: true });
  }
  if (memoryOnly) return;
  log(`${task.id}: done, $${Number(result.costUsd ?? 0).toFixed(2)}, ${String(result.turns)} turns, ${(result.patchFiles as string[] | undefined)?.length ?? 0} files changed${result.error ? `, ERROR ${String(result.error)}` : ""}`);
}

interface SolveOptions {
  arm: string;
  label?: string;
  plugin?: string;
  set?: string;
  only?: string[];
  jobs: number;
  memoryOnly?: boolean;
  /** The task list in the work folder: tasks.json (the 20 of the pilot and holdout sets) or tasks-all.json (tools/all.py). */
  tasksFile?: string;
  /** Delete each run's checkout and environment once its patch is saved. */
  slim?: boolean;
}

async function solve(work: string, options: SolveOptions): Promise<void> {
  const base = ARMS[options.arm];
  if (!base) throw new Error(`unknown arm ${options.arm}`);
  const arm: Arm = options.plugin ? { ...base, plugin: path.resolve(options.plugin) } : base;
  const label = options.label ?? arm.name;
  const all = JSON.parse(fs.readFileSync(path.join(work, options.tasksFile ?? "tasks.json"), "utf8")) as Task[];
  const queue = all.filter((task) => (!options.only || options.only.includes(task.id)) && (!options.set || (task.role ?? "pilot") === options.set));
  const log = (text: string): void => console.log(`${new Date().toISOString().slice(11, 19)} [${label}] ${text}`);
  await Promise.all(
    Array.from({ length: options.jobs }, async () => {
      for (let task = queue.shift(); task; task = queue.shift()) {
        // One task failing to set up must not take the others down with it; it has no result.json, so a rerun picks it up.
        await solveOne(work, arm, label, task, log, options.memoryOnly, options.slim).catch((error: unknown) => {
          log(`${task?.id ?? ""}: FAILED ${String(error).slice(0, 300)}`);
          // Every later session would fail the same way: stop here, and rerun the same command later.
          if (error instanceof Unusable) queue.length = 0;
        });
      }
    }),
  );
}

function report(work: string, tasksFile = "tasks.json"): void {
  const tasks = JSON.parse(fs.readFileSync(path.join(work, tasksFile), "utf8")) as Task[];
  const runs = path.join(work, "runs");
  const labels = fs.readdirSync(runs).filter((name) => fs.statSync(path.join(runs, name)).isDirectory());
  const rows: Record<string, unknown>[] = [];
  for (const label of labels) {
    const gradeFile = path.join(runs, label, `${label}.json`);
    const grade = fs.existsSync(gradeFile) ? (JSON.parse(fs.readFileSync(gradeFile, "utf8")) as { resolved_ids: string[]; unresolved_ids: string[] }) : undefined;
    for (const task of tasks) {
      const file = path.join(runs, label, task.id, "result.json");
      if (!fs.existsSync(file)) continue;
      const workerLog = path.join(path.dirname(file), "data", "worker.log");
      const fileContexts = fs.existsSync(workerLog) ? fs.readFileSync(workerLog, "utf8").split("\n").filter((line) => line.includes("file context served")).length : undefined;
      const result = { ...(JSON.parse(fs.readFileSync(file, "utf8")) as Record<string, unknown>), ...readTrace(path.join(path.dirname(file), "solve.jsonl")), ...(fileContexts !== undefined ? { fileContexts } : {}) };
      rows.push({ ...result, label, set: task.role ?? "pilot", resolved: grade ? (grade.resolved_ids.includes(task.id) ? true : grade.unresolved_ids.includes(task.id) ? false : null) : null });
    }
  }
  fs.writeFileSync(path.join(work, "report.json"), JSON.stringify(rows, null, 2));
  for (const set of [...new Set(rows.map((row) => String(row.set)))]) {
    for (const label of labels) {
      const mine = rows.filter((row) => row.label === label && row.set === set);
      if (mine.length === 0) continue;
      const sum = (key: string): number => mine.reduce((total, row) => total + Number(row[key] ?? 0), 0);
      const graded = mine.filter((row) => row.resolved !== null);
      const resolved = graded.length === 0 ? "not graded" : `${graded.filter((row) => row.resolved === true).length}/${graded.length} resolved`;
      const start = mine.map((row) => row.startContext as Trace["startContext"]).filter((c) => c !== undefined);
      const of = (key: "chars" | "holds" | "disputed" | "absent"): number => start.reduce((total, c) => total + c[key], 0);
      const context = start.length > 0 ? `, start context ${of("chars")} chars (${of("holds")} current, ${of("disputed")} disputed, ${of("absent")} not in code)` : "";
      console.log(`${set} ${label}: ${mine.length} tasks, ${resolved}, $${sum("costUsd").toFixed(2)}, ${sum("turns")} turns, ${(sum("durationMs") / 60_000).toFixed(1)} min${context}`);
    }
  }
}

// Run as a script; eval/swe-cl imports the arms and helpers above.
const main = process.argv[1] === fileURLToPath(import.meta.url);
const argv = main ? process.argv.slice(2) : [];
const flag = (name: string): string | undefined => {
  const at = argv.indexOf(name);
  return at >= 0 ? argv[at + 1] : undefined;
};
const work = path.resolve(flag("--work") ?? "");
if (!main) {
  // Imported: nothing to run.
} else if (argv[0] === "solve" || argv[0] === "memory") {
  await solve(work, { memoryOnly: argv[0] === "memory", arm: flag("--arm") ?? "none", label: flag("--label"), plugin: flag("--plugin"), set: flag("--set"), only: flag("--tasks")?.split(","), jobs: Number(flag("-j") ?? 3), tasksFile: flag("--tasks-file"), slim: argv.includes("--slim") });
} else if (argv[0] === "report") {
  report(work, flag("--tasks-file"));
} else {
  console.error("usage: run.ts solve|memory|report --work <dir> [--arm none|summary|relate|claude-mem] [--set pilot|holdout] [--tasks a,b] [--label name] [--plugin dir] [-j 3]");
  process.exitCode = 2;
}
