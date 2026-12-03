/**
 * Memory Q&A: questions only the project's memory can answer, asked in a fresh
 * Claude Code session that reaches memory through the MCP tools alone.
 *
 *   node eval/memory-qa/run.ts run --work <dir> --arm plain|tools|skill --mode headless|interactive [--repeat 2] [--questions a,b] [-j 3]
 *   node eval/memory-qa/run.ts report --work <dir>
 *
 * The hooks are left out on purpose, so nothing reaches the session unless the
 * agent asks: what differs between arms is only what the MCP server offers.
 *
 * - plain: the eight tools as they were, no titles, hints, load hints, server
 *   instructions or skill (RELATE_MEMORY_MCP_FEATURES=plain)
 * - tools: titles, read-only hints, `search` and `decisions` loaded upfront, and
 *   server instructions (RELATE_MEMORY_MCP_FEATURES=tools)
 * - skill: all of that, plus the using-project-memory skill served over MCP
 *
 * MCP skills load only in interactive sessions, so `--mode interactive` types
 * each question into a real terminal session (drive.py); compare skill with
 * tools in that mode, and plain with tools in headless mode.
 */
import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { HIDE_TOOLS, SOLVER_MODEL, runClaude, sleep } from "../swe-context/run.ts";
import { buildFixture, grade, PROJECT, QUESTIONS, type Question } from "./fixture.ts";
import { judge } from "./judge.ts";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, "../..");
const FEATURES: Record<string, string> = { plain: "plain", tools: "tools", skill: "all" };
const PREFIX = "mcp__plugin_relate-coding-memory_memory__";
const MAX_COST_USD = 1;

function pluginFor(work: string, arm: string): string {
  const dir = path.join(work, "plugins", arm);
  fs.mkdirSync(path.join(dir, ".claude-plugin"), { recursive: true });
  fs.writeFileSync(path.join(dir, ".claude-plugin", "plugin.json"), JSON.stringify({ name: "relate-coding-memory", version: "0.0.0-eval", description: `memory Q&A arm ${arm}: MCP only, no hooks` }, null, 2));
  fs.writeFileSync(
    path.join(dir, ".mcp.json"),
    JSON.stringify({ mcpServers: { memory: { command: process.execPath, args: [path.join(REPO, "src/mcp/main.ts")], env: { RELATE_MEMORY_MCP_FEATURES: FEATURES[arm]! } } } }, null, 2),
  );
  return dir;
}

function prompt(q: Question): string {
  return `${q.prompt} Answer in a few sentences. Do not change any files.`;
}

function flags(plugin: string): string[] {
  return [
    "--model", SOLVER_MODEL,
    "--permission-mode", "acceptEdits",
    "--setting-sources", "project",
    "--allowedTools", "Read", "Grep", "Glob", `${PREFIX}*`,
    "--disallowedTools", "Bash", "Edit", "Write", "NotebookEdit", "WebFetch", "WebSearch", ...HIDE_TOOLS,
    "--plugin-dir", plugin,
  ];
}

interface Analysis {
  answer: string;
  memoryCalls: number;
  tools: Record<string, number>;
  toolSearch: number;
  /** The skill was in the listing the session showed the model. */
  skillOffered: boolean;
  /** The model loaded it (a Skill call naming it). */
  skillLoaded: boolean;
  tokens: { input: number; cacheRead: number; cacheWrite: number; output: number };
}

/** Reads what the session did and said from its transcript. */
export function analyse(transcript: string): Analysis {
  const a: Analysis = { answer: "", memoryCalls: 0, tools: {}, toolSearch: 0, skillOffered: false, skillLoaded: false, tokens: { input: 0, cacheRead: 0, cacheWrite: 0, output: 0 } };
  if (!fs.existsSync(transcript)) return a;
  const seen = new Set<string>();
  for (const raw of fs.readFileSync(transcript, "utf8").split("\n")) {
    let line: Record<string, unknown>;
    try {
      line = JSON.parse(raw) as Record<string, unknown>;
    } catch {
      continue;
    }
    if (line.isSidechain === true) continue;
    if (line.type === "attachment" && (line.attachment as { type?: string } | undefined)?.type === "skill_listing" && raw.includes("using-project-memory")) a.skillOffered = true;
    if (line.type !== "assistant") continue;
    const message = line.message as { id?: string; content?: { type: string; name?: string; text?: string; input?: Record<string, unknown> }[]; usage?: Record<string, number> };
    // One API message is written as several transcript lines; count its usage once.
    if (message.id && message.usage && !seen.has(message.id)) {
      seen.add(message.id);
      a.tokens.input += message.usage.input_tokens ?? 0;
      a.tokens.cacheRead += message.usage.cache_read_input_tokens ?? 0;
      a.tokens.cacheWrite += message.usage.cache_creation_input_tokens ?? 0;
      a.tokens.output += message.usage.output_tokens ?? 0;
    }
    for (const block of message.content ?? []) {
      if (block.type === "text" && block.text?.trim()) a.answer = block.text;
      if (block.type !== "tool_use" || !block.name) continue;
      a.tools[block.name] = (a.tools[block.name] ?? 0) + 1;
      if (block.name.startsWith(PREFIX)) a.memoryCalls++;
      if (block.name === "ToolSearch") a.toolSearch++;
      if (block.name === "Skill" && JSON.stringify(block.input ?? {}).includes("using-project-memory")) a.skillLoaded = true;
    }
  }
  return a;
}

function transcriptDir(cwd: string): string {
  const projects = path.join(process.env.CLAUDE_CONFIG_DIR ?? path.join(os.homedir(), ".claude"), "projects");
  return path.join(projects, fs.realpathSync(cwd).replace(/[^A-Za-z0-9]/g, "-"));
}
function newestTranscript(cwd: string): string | undefined {
  const dir = transcriptDir(cwd);
  if (!fs.existsSync(dir)) return undefined;
  const files = fs.readdirSync(dir).filter((f) => f.endsWith(".jsonl")).map((f) => path.join(dir, f));
  return files.sort((a, b) => fs.statSync(b).mtimeMs - fs.statSync(a).mtimeMs)[0];
}

function stopWorker(data: string): void {
  try {
    const info = JSON.parse(fs.readFileSync(path.join(data, "worker.json"), "utf8")) as { pid: number };
    process.kill(info.pid, "SIGTERM");
  } catch {
    // Never started, or already gone.
  }
}

async function runOne(work: string, fixture: { repo: string; data: string }, arm: string, mode: string, q: Question, rep: number, log: (s: string) => void): Promise<void> {
  const label = `${arm}-${mode}`;
  const dir = path.join(work, "runs", label, `${q.id}-${rep}`);
  if (fs.existsSync(path.join(dir, "result.json"))) return;
  fs.rmSync(dir, { recursive: true, force: true });
  fs.mkdirSync(dir, { recursive: true });
  const checkout = path.join(dir, PROJECT);
  const data = path.join(dir, "data");
  execFileSync("cp", ["-Rc", fixture.repo, checkout]);
  execFileSync("cp", ["-Rc", fixture.data, data]);
  const plugin = pluginFor(work, arm);
  // A clean environment, as in a user's terminal. Started from inside the desktop app, a session inherits its
  // Claude Code variables (entrypoint, child-session marker, API base URL), and those turn MCP skills and
  // transcript saving off. Every arm gets the same environment.
  const keep = ["HOME", "USER", "LOGNAME", "PATH", "SHELL", "LANG", "TMPDIR"];
  const env: NodeJS.ProcessEnv = {
    ...Object.fromEntries(keep.filter((k) => process.env[k] !== undefined).map((k) => [k, process.env[k]])),
    TERM: "xterm-256color",
    RELATE_MEMORY_DATA_DIR: data,
    RELATE_MEMORY_PROJECT_DIR: checkout,
    CLAUDE_PROJECT_DIR: checkout,
    RELATE_MEMORY_CAPTURE: "off",
  };
  const result: Record<string, unknown> = { question: q.id, tests: q.tests, arm, mode, rep };
  const started = Date.now();
  try {
    if (mode === "headless") {
      const trace = path.join(dir, "session.jsonl");
      result.exit = await runClaude(["-p", prompt(q), ...flags(plugin), "--max-budget-usd", String(MAX_COST_USD), "--output-format", "stream-json", "--verbose"], checkout, env, trace);
      const resultLine = fs.readFileSync(trace, "utf8").trim().split("\n").map((l) => { try { return JSON.parse(l) as Record<string, unknown>; } catch { return {}; } }).filter((e) => e.type === "result").at(-1);
      result.costUsd = resultLine?.total_cost_usd;
    } else {
      const driver = spawn("python3", [path.join(HERE, "drive.py"), "--cwd", checkout, "--prompt", prompt(q), "--log", path.join(dir, "terminal.log"), "--timeout", "600", "--", "claude", ...flags(plugin)], { env, stdio: ["ignore", "pipe", "pipe"] });
      await new Promise((resolve) => driver.on("close", resolve));
    }
    const transcript = newestTranscript(checkout);
    if (transcript) fs.copyFileSync(transcript, path.join(dir, "transcript.jsonl"));
    const a = analyse(path.join(dir, "transcript.jsonl"));
    Object.assign(result, a, { correct: grade(a.answer, q) });
  } catch (error) {
    result.error = String(error).slice(0, 500);
  } finally {
    stopWorker(data);
    result.seconds = Math.round((Date.now() - started) / 1000);
    fs.writeFileSync(path.join(dir, "result.json"), JSON.stringify(result, null, 2));
  }
  log(`${label} ${q.id}-${rep}: ${result.correct ? "correct" : "WRONG"}, ${String(result.memoryCalls)} memory calls, skill offered ${String(result.skillOffered)}, loaded ${String(result.skillLoaded)}${result.error ? `, ERROR ${String(result.error)}` : ""}`);
}

async function run(work: string, arm: string, mode: string, repeat: number, only: string[] | undefined, jobs: number): Promise<void> {
  if (!FEATURES[arm]) throw new Error(`unknown arm ${arm}`);
  if (mode !== "headless" && mode !== "interactive") throw new Error(`unknown mode ${mode}`);
  const fixture = await buildFixture(path.join(work, "fixture"));
  const queue = QUESTIONS.filter((q) => !only || only.includes(q.id)).flatMap((q) => Array.from({ length: repeat }, (_, rep) => ({ q, rep: rep + 1 })));
  const log = (s: string) => console.log(`${new Date().toISOString().slice(11, 19)} ${s}`);
  await Promise.all(
    Array.from({ length: jobs }, async () => {
      for (let item = queue.shift(); item; item = queue.shift()) {
        await runOne(work, fixture, arm, mode, item.q, item.rep, log).catch((e: unknown) => log(`FAILED ${item?.q.id}: ${String(e)}`));
        await sleep(200);
      }
    }),
  );
}

async function report(work: string): Promise<void> {
  const runs = path.join(work, "runs");
  const rows: Record<string, unknown>[] = [];
  for (const label of fs.readdirSync(runs)) {
    for (const run of fs.readdirSync(path.join(runs, label))) {
      const file = path.join(runs, label, run, "result.json");
      if (!fs.existsSync(file)) continue;
      const result = JSON.parse(fs.readFileSync(file, "utf8")) as Record<string, unknown>;
      // Judged once, then kept with the run.
      const q = QUESTIONS.find((x) => x.id === result.question);
      if (q && result.judged === undefined && result.error === undefined) {
        result.judged = await judge(q, String(result.answer ?? "")).catch((e: unknown) => ({ correct: false, reason: `judge error: ${String(e)}` }));
        fs.writeFileSync(file, JSON.stringify(result, null, 2));
      }
      rows.push({ label, ...result });
    }
  }
  fs.writeFileSync(path.join(work, "report.json"), JSON.stringify(rows, null, 2));
  for (const label of [...new Set(rows.map((r) => String(r.label)))].sort()) {
    const mine = rows.filter((r) => r.label === label);
    const n = mine.length;
    const judged = (r: Record<string, unknown>) => (r.judged as { correct?: boolean } | undefined)?.correct === true;
    const count = (f: (r: Record<string, unknown>) => boolean) => mine.filter(f).length;
    const sum = (k: string) => mine.reduce((t, r) => t + Number(r[k] ?? 0), 0);
    const tokens = mine.reduce((t, r) => t + Object.values((r.tokens as Record<string, number> | undefined) ?? {}).reduce((x, y) => x + y, 0), 0);
    console.log(
      `${label}: ${count(judged)}/${n} correct (${count((r) => r.correct === true)} by keywords), used memory in ${count((r) => Number(r.memoryCalls) > 0)}/${n}, ` +
        `${sum("memoryCalls")} memory calls, ${sum("toolSearch")} tool searches, skill offered in ${count((r) => r.skillOffered === true)}/${n} and loaded in ${count((r) => r.skillLoaded === true)}/${n}, ` +
        `${Math.round(tokens / n)} tokens per session${sum("costUsd") ? `, $${sum("costUsd").toFixed(2)}` : ""}`,
    );
    for (const q of QUESTIONS) {
      const per = mine.filter((r) => r.question === q.id);
      if (per.length) console.log(`   ${q.id.padEnd(8)} ${per.map((r) => (judged(r) ? "✓" : "✗")).join("")}  ${q.tests}`);
    }
  }
}

const argv = process.argv.slice(2);
const flag = (name: string): string | undefined => {
  const at = argv.indexOf(name);
  return at >= 0 ? argv[at + 1] : undefined;
};
const work = path.resolve(flag("--work") ?? "");
if (process.argv[1] !== fileURLToPath(import.meta.url)) {
  // Imported.
} else if (argv[0] === "run") {
  await run(work, flag("--arm") ?? "tools", flag("--mode") ?? "headless", Number(flag("--repeat") ?? 2), flag("--questions")?.split(","), Number(flag("-j") ?? 3));
} else if (argv[0] === "report") {
  await report(work);
} else {
  console.error("usage: run.ts run --work <dir> --arm plain|tools|skill --mode headless|interactive [--repeat 2] [--questions a,b] [-j 3] | report --work <dir>");
  process.exitCode = 2;
}
