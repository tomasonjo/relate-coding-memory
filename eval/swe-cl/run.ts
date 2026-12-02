/**
 * SWE-Bench-CL: does memory built up over a repository's history help Claude
 * Code on the repository's next task? claude-mem is the baseline.
 *
 *   node eval/swe-cl/run.ts prepare --work <dir> [--repos sphinx-doc/sphinx,pydata/xarray] [--limit N]
 *   node eval/swe-cl/run.ts solve --work <dir> --arm none|relate|claude-mem [--repos ...] [--tasks id,id]
 *                                 [--label <name>] [--history <label>] [--plugin <dir>] [-j 2]
 *   node eval/swe-cl/run.ts report --work <dir>
 *
 * Each repository's tasks are solved in the order their issues were filed.
 * The `none` arm solves every task with no plugin, and its sessions are the
 * shared history: before a memory arm solves task k, the `none` sessions of
 * tasks 1..k-1 have been replayed through that plugin's hooks into one store
 * per repository. Both plugins therefore learn from the same sessions, and
 * what differs is only what each keeps and shows. The memory arm's own solve
 * runs on a copy of the store, so it does not feed later tasks.
 *
 * See README.md for the layout of <dir>, grading and what this measures.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { replay, type ReplayReport } from "../swe-context/replay.ts";
import { ARMS, HIDE_TOOLS, MAX_COST_USD, SOLVER_MODEL, prompt, readTrace, runClaude, seed, sh, sleep, type Arm, type Case, type Workspace } from "../swe-context/run.ts";

const DEFAULT_REPOS = ["sphinx-doc/sphinx", "pydata/xarray"];
/** How long a memory arm waits for the history arm to finish an earlier task. */
const HISTORY_WAIT_MS = Number(process.env.SWECL_HISTORY_WAIT_MIN ?? 720) * 60_000;

export interface ClTask extends Case {
  created_at: string;
  /** Files the reference fix changes. Used only to score what memory surfaced, never shown to the solver. */
  files: string[];
  /** Earlier tasks in the same sequence whose reference fix changed one of the same files. */
  related: string[];
  position: number;
}
export interface Sequence {
  repo: string;
  tasks: ClTask[];
}

interface RawTask {
  metadata: { instance_id: string; repo: string; base_commit: string; created_at: string };
  task: { problem_statement: string };
  continual_learning: { modified_files: string[] };
}

/** Orders each repository's tasks by when the issue was filed and links each to earlier tasks that touched the same files. */
export function buildSequences(raw: { sequences: { repo: string; tasks: RawTask[] }[] }, repos: string[], limit?: number): Sequence[] {
  return repos.map((repo) => {
    const found = raw.sequences.find((s) => s.repo === repo);
    if (!found) throw new Error(`no sequence for ${repo}`);
    const ordered = [...found.tasks]
      .sort((a, b) => a.metadata.created_at.localeCompare(b.metadata.created_at) || a.metadata.instance_id.localeCompare(b.metadata.instance_id))
      .slice(0, limit);
    const tasks: ClTask[] = [];
    for (const [position, t] of ordered.entries()) {
      const files = t.continual_learning.modified_files;
      tasks.push({
        instance_id: t.metadata.instance_id,
        repo: t.metadata.repo,
        base_commit: t.metadata.base_commit,
        created_at: t.metadata.created_at,
        problem_statement: t.task.problem_statement,
        files,
        related: tasks.filter((earlier) => earlier.files.some((file) => files.includes(file))).map((earlier) => earlier.instance_id),
        position,
      });
    }
    return { repo, tasks };
  });
}

function prepare(work: string, repos: string[], limit?: number): void {
  const raw = JSON.parse(fs.readFileSync(path.join(work, "repo/data/SWE-Bench-CL-Curriculum.json"), "utf8")) as Parameters<typeof buildSequences>[0];
  const sequences = buildSequences(raw, repos, limit);
  fs.writeFileSync(path.join(work, "sequences.json"), JSON.stringify(sequences, null, 1));
  for (const s of sequences) {
    const related = s.tasks.filter((t) => t.related.length > 0).length;
    console.log(`${s.repo}: ${s.tasks.length} tasks, ${s.tasks[0]?.created_at.slice(0, 10)} to ${s.tasks.at(-1)?.created_at.slice(0, 10)}, ${related} share a file with an earlier task`);
  }
}

function loadSequences(work: string, repos?: string[]): Sequence[] {
  const all = JSON.parse(fs.readFileSync(path.join(work, "sequences.json"), "utf8")) as Sequence[];
  return repos ? all.filter((s) => repos.includes(s.repo)) : all;
}

/** Where Claude Code kept a session's transcript. */
function transcriptOf(sessionId: string): string | undefined {
  const projects = path.join(process.env.CLAUDE_CONFIG_DIR ?? path.join(os.homedir(), ".claude"), "projects");
  if (!fs.existsSync(projects)) return undefined;
  for (const dir of fs.readdirSync(projects)) {
    const file = path.join(projects, dir, `${sessionId}.jsonl`);
    if (fs.existsSync(file)) return file;
  }
  return undefined;
}

export interface Injected {
  /** The hook event that handed it over: SessionStart, PreToolUse, ... */
  event: string;
  text: string;
}

/**
 * Every piece of context a hook handed the solver, in order, read from the
 * session transcript. The stream-json trace is not enough: it reports
 * SessionStart hooks only, while the transcript also keeps the context a
 * PreToolUse hook added when a file was opened.
 */
export function injectedContext(transcript: string): Injected[] {
  if (!fs.existsSync(transcript)) return [];
  const out: Injected[] = [];
  for (const raw of fs.readFileSync(transcript, "utf8").split("\n")) {
    if (!raw.includes("additionalContext")) continue;
    try {
      const line = JSON.parse(raw) as { type?: string; attachment?: { type?: string; hookEvent?: string; stdout?: string } };
      if (line.type !== "attachment" || !line.attachment?.stdout) continue;
      const text = (JSON.parse(line.attachment.stdout) as { hookSpecificOutput?: { additionalContext?: string } }).hookSpecificOutput?.additionalContext;
      if (text) out.push({ event: line.attachment.hookEvent ?? "unknown", text });
    } catch {
      // Not context.
    }
  }
  return out;
}

/** What the plugin showed the solver, and whether any of it named a file the reference fix changes. */
export function injectedSummary(transcript: string, fixFiles: string[]): { pieces: number; chars: number; atStart: number; onFiles: number; mentionsFixFile: boolean; mentionsFixFileAtStart: boolean } {
  const pieces = injectedContext(transcript);
  const names = (items: Injected[]): boolean => fixFiles.some((file) => items.some((p) => p.text.includes(file)));
  const start = pieces.filter((p) => p.event === "SessionStart");
  return {
    pieces: pieces.length,
    chars: pieces.reduce((total, p) => total + p.text.length, 0),
    atStart: start.length,
    onFiles: pieces.filter((p) => p.event === "PreToolUse").length,
    mentionsFixFile: names(pieces),
    mentionsFixFileAtStart: names(start),
  };
}

function sessionIdOf(traceFile: string): string | undefined {
  for (const raw of fs.readFileSync(traceFile, "utf8").split("\n")) {
    try {
      const event = JSON.parse(raw) as { session_id?: string };
      if (event.session_id) return event.session_id;
    } catch {
      // Keep looking.
    }
  }
  return undefined;
}

interface Run {
  work: string;
  arm: Arm;
  label: string;
  history: string;
  log: (text: string) => void;
}

function taskDir(run: Run, label: string, task: ClTask): string {
  return path.join(run.work, "runs", label, task.instance_id);
}

/** Makes a fresh workspace in `dir`: the repository at the task's commit and an empty virtual environment. */
function workspace(run: Run, task: ClTask, dir: string): Workspace {
  fs.rmSync(dir, { recursive: true, force: true });
  fs.mkdirSync(dir, { recursive: true });
  const source = seed(run.work, task);
  const ws: Workspace = { dir, checkout: path.join(dir, path.basename(source)), data: path.join(dir, "data") };
  sh("cp", ["-Rc", source, ws.checkout], dir);
  sh("uv", ["venv", "--seed", "-q", path.join(dir, "venv")], dir);
  return ws;
}

function envFor(arm: Arm, ws: Workspace): NodeJS.ProcessEnv {
  return {
    ...process.env,
    ...arm.env(ws),
    VIRTUAL_ENV: path.join(ws.dir, "venv"),
    PATH: `${path.join(ws.dir, "venv", "bin")}:${process.env.PATH ?? ""}`,
    PIP_REQUIRE_VIRTUALENV: "1",
  };
}

/** One headless session on the task; writes the prediction and returns what the trace says. */
async function solveIn(run: Run, task: ClTask, ws: Workspace, result: Record<string, unknown>): Promise<void> {
  const args = [
    "-p", prompt(task),
    "--model", SOLVER_MODEL,
    "--permission-mode", "acceptEdits",
    "--setting-sources", "project",
    "--tools", "Bash,Read,Edit,Write,Glob,Grep",
    "--allowedTools", "Bash", "Read", "Edit", "Write", "Glob", "Grep", ...run.arm.tools,
    "--disallowedTools", "WebFetch", "WebSearch", ...HIDE_TOOLS,
    "--max-budget-usd", String(MAX_COST_USD),
    "--output-format", "stream-json", "--verbose",
    ...(run.arm.plugin ? ["--plugin-dir", run.arm.plugin] : []),
  ];
  const trace = path.join(ws.dir, "solve.jsonl");
  run.log(`${task.instance_id}: solving`);
  result.exit = await runClaude(args, ws.checkout, envFor(run.arm, ws), trace);
  Object.assign(result, readTrace(trace));

  // The session's own transcript is what later memory arms replay, and where hook context is read from.
  const sessionId = sessionIdOf(trace);
  const transcript = sessionId ? transcriptOf(sessionId) : undefined;
  const copy = path.join(ws.dir, "transcript.jsonl");
  if (transcript) fs.copyFileSync(transcript, copy);
  result.transcript = Boolean(transcript);
  fs.writeFileSync(path.join(ws.dir, "injected.md"), injectedContext(copy).map((p) => `<!-- ${p.event} -->\n${p.text}`).join("\n\n---\n\n"));
  result.injected = injectedSummary(copy, task.files);

  sh("git", ["add", "-A"], ws.checkout);
  const patch = sh("git", ["diff", "--cached", "HEAD"], ws.checkout);
  fs.writeFileSync(path.join(ws.dir, "model.patch"), patch);
  result.patchFiles = [...patch.matchAll(/^diff --git a\/(\S+)/gm)].map((m) => m[1]);
  const predictions = path.join(run.work, "runs", run.label, "predictions");
  fs.mkdirSync(predictions, { recursive: true });
  fs.writeFileSync(path.join(predictions, `${task.instance_id}.json`), JSON.stringify({ instance_id: task.instance_id, model_name_or_path: run.label, model_patch: patch }));
}

async function solveNone(run: Run, task: ClTask): Promise<void> {
  const resultFile = path.join(taskDir(run, run.label, task), "result.json");
  if (fs.existsSync(resultFile)) return run.log(`${task.instance_id}: already done`);
  const ws = workspace(run, task, taskDir(run, run.label, task));
  const result: Record<string, unknown> = { task: task.instance_id, repo: task.repo, position: task.position, related: task.related, arm: run.arm.name, label: run.label };
  try {
    await solveIn(run, task, ws, result);
  } catch (error) {
    result.error = String(error).slice(0, 600);
  } finally {
    fs.writeFileSync(resultFile, JSON.stringify(result, null, 2));
  }
  run.log(`${task.instance_id}: done, $${Number(result.costUsd ?? 0).toFixed(2)}, ${String(result.turns)} turns${result.error ? `, ERROR ${String(result.error)}` : ""}`);
}

/** Waits until the history arm has finished `task`; returns its transcript, or undefined if that session left none. */
async function historyOf(run: Run, task: ClTask): Promise<string | undefined> {
  const dir = taskDir(run, run.history, task);
  const deadline = Date.now() + HISTORY_WAIT_MS;
  let said = false;
  while (!fs.existsSync(path.join(dir, "result.json"))) {
    if (Date.now() > deadline) throw new Error(`history arm "${run.history}" has not finished ${task.instance_id}`);
    if (!said) run.log(`waiting for ${run.history} to finish ${task.instance_id}`);
    said = true;
    await sleep(30_000);
  }
  const transcript = path.join(dir, "transcript.jsonl");
  return fs.existsSync(transcript) ? transcript : undefined;
}

/** Copies a stopped store so a solve can use it without adding to it. Files naming the running worker stay behind. */
export function copyStore(from: string, to: string): void {
  fs.rmSync(to, { recursive: true, force: true });
  fs.mkdirSync(path.dirname(to), { recursive: true });
  if (!fs.existsSync(from)) {
    fs.mkdirSync(to, { recursive: true });
    return;
  }
  sh("cp", ["-Rc", from, to], path.dirname(to));
  for (const name of ["worker.json", "worker.log", "worker.pid", ".worker.pid"]) fs.rmSync(path.join(to, name), { force: true });
}

async function solveSequence(run: Run, sequence: Sequence, only?: string[]): Promise<void> {
  if (!run.arm.plugin) throw new Error("solveSequence is for memory arms");
  const storeDir = path.join(run.work, "runs", run.label, "_store", sequence.repo.replace("/", "__"));
  fs.mkdirSync(storeDir, { recursive: true });
  const replayedFile = path.join(storeDir, "replayed.json");
  const replayed = new Set<string>(fs.existsSync(replayedFile) ? (JSON.parse(fs.readFileSync(replayedFile, "utf8")) as string[]) : []);

  for (const task of sequence.tasks) {
    const resultFile = path.join(taskDir(run, run.label, task), "result.json");
    const skip = fs.existsSync(resultFile) || (only !== undefined && !only.includes(task.instance_id));
    // The store has to hold every earlier session before task k, solved or not, so later tasks see the same history.
    const earlier = sequence.tasks.slice(0, task.position).filter((t) => !replayed.has(t.instance_id));
    if (skip && earlier.length === 0) continue;

    // A task that is not solved now still needs a checkout to replay into; it gets a scratch one, so a finished result is never touched.
    const ws = workspace(run, task, skip ? path.join(storeDir, "scratch") : taskDir(run, run.label, task));
    const store: Workspace = { dir: storeDir, checkout: ws.checkout, data: path.join(storeDir, "data") };
    const result: Record<string, unknown> = { task: task.instance_id, repo: task.repo, position: task.position, related: task.related, arm: run.arm.name, label: run.label, history: run.history };
    const replays: (ReplayReport | { task: string; missing: true })[] = [];
    try {
      for (const prior of earlier) {
        const transcript = await historyOf(run, prior);
        if (!transcript) {
          replays.push({ task: prior.instance_id, missing: true });
        } else {
          const from = taskDir(run, run.history, prior);
          const checkout = path.join(from, task.repo.split("/")[1]!);
          // The recorded paths are the history arm's checkout; they are mapped onto this task's checkout.
          const maps: [string, string][] = [[checkout, ws.checkout], [from, ws.dir]];
          run.log(`${task.instance_id}: replaying ${prior.instance_id}`);
          replays.push(await replay({ transcript, plugin: run.arm.plugin, cwd: ws.checkout, out: path.join(storeDir, "replay", prior.instance_id), maps, env: envFor(run.arm, store) }));
          await run.arm.settle(store);
        }
        replayed.add(prior.instance_id);
        fs.writeFileSync(replayedFile, JSON.stringify([...replayed]));
      }
      if (earlier.length > 0) result.memory = await run.arm.snapshot(store).catch((error: unknown) => ({ error: String(error) }));
      await run.arm.stop(store);
      if (skip) {
        fs.rmSync(ws.dir, { recursive: true, force: true });
        continue;
      }
      result.replays = replays.map((r) => ("missing" in r ? r : { ...r, hookErrors: r.hookErrors.length, firstHookError: r.hookErrors[0] }));
      result.historyInStore = replayed.size;
      copyStore(store.data, ws.data);
      await solveIn(run, task, ws, result);
    } catch (error) {
      result.error = String(error).slice(0, 600);
    } finally {
      await run.arm.stop(ws).catch(() => {});
      await run.arm.stop(store).catch(() => {});
      if (!skip) fs.writeFileSync(resultFile, JSON.stringify(result, null, 2));
    }
    if (!skip) run.log(`${task.instance_id}: done, $${Number(result.costUsd ?? 0).toFixed(2)}, ${String(result.turns)} turns, ${replayed.size} earlier sessions in memory${result.error ? `, ERROR ${String(result.error)}` : ""}`);
    if (result.error) throw new Error(`stopping ${sequence.repo}: ${String(result.error)}`);
  }
}

interface SolveOptions {
  arm: string;
  label?: string;
  history: string;
  plugin?: string;
  repos?: string[];
  only?: string[];
  jobs: number;
}

async function solve(work: string, options: SolveOptions): Promise<void> {
  const base = ARMS[options.arm];
  if (!base) throw new Error(`unknown arm ${options.arm}`);
  const arm: Arm = options.plugin ? { ...base, plugin: path.resolve(options.plugin) } : base;
  const label = options.label ?? arm.name;
  const run: Run = { work, arm, label, history: options.history, log: (text) => console.log(`${new Date().toISOString().slice(11, 19)} [${label}] ${text}`) };
  const sequences = loadSequences(work, options.repos);
  const pool = async <T>(items: T[], each: (item: T) => Promise<void>): Promise<void> => {
    const queue = [...items];
    await Promise.all(
      Array.from({ length: options.jobs }, async () => {
        for (let item = queue.shift(); item !== undefined; item = queue.shift()) await each(item);
      }),
    );
  };
  if (!arm.plugin) {
    // No memory: tasks are independent.
    const tasks = sequences.flatMap((s) => s.tasks).filter((t) => !options.only || options.only.includes(t.instance_id));
    await pool(tasks, (task) => solveNone(run, task).catch((error: unknown) => run.log(`${task.instance_id}: FAILED ${String(error).slice(0, 300)}`)));
  } else {
    // One store per repository, filled in order: repositories run side by side, tasks within one in sequence.
    await pool(sequences, (sequence) => solveSequence(run, sequence, options.only).catch((error: unknown) => run.log(`FAILED ${String(error).slice(0, 300)}`)));
  }
}

function report(work: string): void {
  const sequences = loadSequences(work);
  const runs = path.join(work, "runs");
  const labels = fs.readdirSync(runs).filter((name) => fs.statSync(path.join(runs, name)).isDirectory());
  const rows: Record<string, unknown>[] = [];
  for (const label of labels) {
    const gradeFile = path.join(runs, label, "grade.json");
    const grade = fs.existsSync(gradeFile) ? (JSON.parse(fs.readFileSync(gradeFile, "utf8")) as { resolved_ids?: string[]; unresolved_ids?: string[]; error_ids?: string[]; empty_patch_ids?: string[] }) : undefined;
    for (const sequence of sequences) {
      for (const task of sequence.tasks) {
        const file = path.join(runs, label, task.instance_id, "result.json");
        if (!fs.existsSync(file)) continue;
        const result = JSON.parse(fs.readFileSync(file, "utf8")) as Record<string, unknown>;
        // Recomputed from the transcript, so runs scored by an older rule are counted the same way.
        result.injected = injectedSummary(path.join(path.dirname(file), "transcript.jsonl"), task.files);
        const id = task.instance_id;
        const resolved = !grade ? null : grade.resolved_ids?.includes(id) ? true : [grade.unresolved_ids, grade.error_ids, grade.empty_patch_ids].some((ids) => ids?.includes(id)) ? false : null;
        rows.push({ ...result, label, repo: sequence.repo, position: task.position, related: task.related.length, resolved });
      }
    }
  }
  fs.writeFileSync(path.join(work, "report.json"), JSON.stringify(rows, null, 2));
  for (const sequence of sequences) {
    for (const label of labels) {
      const mine = rows.filter((row) => row.label === label && row.repo === sequence.repo);
      if (mine.length === 0) continue;
      const graded = mine.filter((row) => row.resolved !== null);
      const count = (rs: Record<string, unknown>[]): string => (graded.length === 0 ? "not graded" : `${rs.filter((r) => r.resolved === true).length}/${rs.filter((r) => r.resolved !== null).length}`);
      const withRelated = mine.filter((row) => Number(row.related) > 0);
      const named = (row: Record<string, unknown>, key: "mentionsFixFile" | "mentionsFixFileAtStart"): boolean => Boolean((row.injected as Record<string, unknown> | undefined)?.[key]);
      const surfaced = withRelated.filter((row) => named(row, "mentionsFixFile")).length;
      const atStart = withRelated.filter((row) => named(row, "mentionsFixFileAtStart")).length;
      const fileContexts = mine.reduce((total, row) => total + Number((row.injected as { onFiles?: number } | undefined)?.onFiles ?? 0), 0);
      const sum = (key: string): number => mine.reduce((total, row) => total + Number(row[key] ?? 0), 0);
      console.log(
        `${sequence.repo} ${label}: ${mine.length} tasks, resolved ${count(mine)}, of those with a related earlier task ${count(withRelated)}, ` +
          `memory named a file of the fix in ${surfaced}/${withRelated.length} of those (${atStart} at session start), ${fileContexts} file contexts, $${sum("costUsd").toFixed(2)}, ${sum("turns")} turns`,
      );
    }
  }
}

// Run as a script; the tests import buildSequences.
const main = process.argv[1] === fileURLToPath(import.meta.url);
const argv = main ? process.argv.slice(2) : [];
const flag = (name: string): string | undefined => {
  const at = argv.indexOf(name);
  return at >= 0 ? argv[at + 1] : undefined;
};
const list = (name: string): string[] | undefined => flag(name)?.split(",").filter(Boolean);
const work = path.resolve(flag("--work") ?? "");
if (!main) {
  // Imported: nothing to run.
} else if (argv[0] === "prepare") {
  prepare(work, list("--repos") ?? DEFAULT_REPOS, flag("--limit") ? Number(flag("--limit")) : undefined);
} else if (argv[0] === "solve") {
  await solve(work, { arm: flag("--arm") ?? "none", label: flag("--label"), history: flag("--history") ?? "none", plugin: flag("--plugin"), repos: list("--repos"), only: list("--tasks"), jobs: Number(flag("-j") ?? 2) });
} else if (argv[0] === "report") {
  report(work);
} else {
  console.error("usage: run.ts prepare|solve|report --work <dir> [--arm none|relate|claude-mem] [--repos a/b,c/d] [--tasks id,id] [--label name] [--history label] [--plugin dir] [-j 2] [--limit N]");
  process.exitCode = 2;
}
