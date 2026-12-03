/**
 * Collects the knowledge comparisons a real store produces, for the judge benchmark.
 *
 *   node eval/judge-bench/collect.ts --work <dir> [--plan] [--repos a,b] [--sessions 16] [-j 3]
 *
 * SWE-ContextBench ships 300 recorded Claude Code sessions, each solving one
 * SWE-bench task, in 12 Python repositories. For each repository this replays a
 * number of them, in the order the tasks were filed, through relate-coding-memory's hooks
 * into ONE store, so the store grows as it would for someone working in that
 * repository. The worker runs with RELATE_MEMORY_COMPARISON_LOG set, which writes
 * down every new knowledge item with the candidates it was compared against.
 *
 * `<dir>` must sit outside this repository and hold a clone of
 * https://github.com/jiayuanz3/SWEContextBench in `<dir>/repo`. Makes real Haiku
 * calls through the Agent SDK: about $0.02 and two minutes a session.
 *
 * Which sessions: those that edit a source file another recorded session in the
 * repository also edits come first (most-shared file first), then the rest by id.
 * A developer's sessions in one repository overlap more than random tasks do, and
 * comparisons between unrelated tasks are the easy case.
 */
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { replay } from "../swe-context/replay.ts";

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const PLUGIN = path.join(REPO, "src/hosts/claude-code");
const MEMORY_MODEL = "claude-haiku-5-5";
// Where the recordings were made; mapped onto the folder a replay runs in.
const RECORDED_ROOTS = ["~/desktop/swebench_9_15/testbed", "./swebench_9_15/testbed", "swebench_9_15/testbed", "testbed"];
const RECORDED_PARENTS = ["~/desktop/swebench_9_15", "./swebench_9_15"];
const DEFAULT_SESSIONS: Record<string, number> = {
  django__django: 16, sympy__sympy: 16, matplotlib__matplotlib: 12, "pytest-dev__pytest": 10, "sphinx-doc__sphinx": 10, "scikit-learn__scikit-learn": 8, psf__requests: 6,
};

interface Recording {
  id: string;
  repo: string;
  number: number;
  file: string;
  calls: number;
  /** Source files the session edited, relative to the repository. */
  edits: string[];
}

function readRecordings(work: string): Recording[] {
  const dir = path.join(work, "repo/cases/SWEContextBench Lite Past Experience");
  const out: Recording[] = [];
  for (const name of fs.readdirSync(dir).filter((f) => f.endsWith(".jsonl")).sort()) {
    let id: string | undefined;
    let calls = 0;
    const edits = new Set<string>();
    for (const raw of fs.readFileSync(path.join(dir, name), "utf8").split("\n")) {
      if (!raw.trim()) continue;
      let line: { type?: string; message?: { content?: unknown } };
      try {
        line = JSON.parse(raw);
      } catch {
        continue;
      }
      const content = line.message?.content;
      if (line.type === "user" && typeof content === "string" && id === undefined) id = /instance_id: (\S+)/.exec(content)?.[1];
      if (line.type !== "assistant" || !Array.isArray(content)) continue;
      for (const block of content as { type?: string; name?: string; input?: { file_path?: unknown } }[]) {
        if (block.type !== "tool_use") continue;
        calls++;
        const file = block.input?.file_path;
        if (typeof file !== "string" || !["Edit", "Write", "MultiEdit"].includes(block.name ?? "")) continue;
        const at = file.lastIndexOf("testbed/");
        // Scratch scripts next to the checkout, and tests, are not what sessions have in common.
        if (at < 0) continue;
        const relative = file.slice(at + "testbed/".length);
        if (relative.endsWith(".py") && !/(^|\/)(tests?|testing)\//.test(relative) && !/(^|\/)test_[^/]*$/.test(relative)) edits.add(relative);
      }
    }
    if (!id) continue;
    const at = id.lastIndexOf("-");
    out.push({ id, repo: id.slice(0, at), number: Number(id.slice(at + 1)), file: path.join(dir, name), calls, edits: [...edits].sort() });
  }
  return out;
}

/** Sessions sharing an edited file first, most-shared file first; then by id. Returned in the order the tasks were filed. */
function choose(recordings: Recording[], count: number): Recording[] {
  const byNumber = [...recordings].sort((a, b) => a.number - b.number);
  const sessionsOf = new Map<string, Recording[]>();
  for (const r of byNumber) for (const f of r.edits) sessionsOf.set(f, [...(sessionsOf.get(f) ?? []), r]);
  const shared = [...sessionsOf.entries()].filter(([, rs]) => rs.length > 1).sort((a, b) => b[1].length - a[1].length || a[0].localeCompare(b[0]));
  const chosen = new Map<string, Recording>();
  for (const [, rs] of shared) {
    // A file's sessions go in together or not at all, so no session is left without its partners.
    if (chosen.size + rs.filter((r) => !chosen.has(r.id)).length > count) continue;
    for (const r of rs) chosen.set(r.id, r);
  }
  for (const r of byNumber) if (chosen.size < count) chosen.set(r.id, r);
  return [...chosen.values()].sort((a, b) => a.number - b.number);
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

async function collect(work: string, repo: string, recordings: Recording[]): Promise<void> {
  const dir = path.join(work, "collect", repo);
  const checkout = path.join(dir, repo.split("__")[1] ?? repo);
  const data = path.join(dir, "data");
  fs.mkdirSync(checkout, { recursive: true });
  // The worker takes the project from the git top level.
  if (!fs.existsSync(path.join(checkout, ".git"))) execFileSync("git", ["init", "-q", checkout]);
  const done = path.join(dir, "sessions.jsonl");
  const finished = new Set(fs.existsSync(done) ? fs.readFileSync(done, "utf8").split("\n").filter(Boolean).map((l) => (JSON.parse(l) as { id: string }).id) : []);
  const env: NodeJS.ProcessEnv = { ...process.env, RELATE_MEMORY_DATA_DIR: data, RELATE_MEMORY_MODEL: MEMORY_MODEL, RELATE_MEMORY_EXTRACT: "always", RELATE_MEMORY_COMPARISON_LOG: path.join(dir, "comparisons.jsonl") };
  // The store is built with the default judge, as a store in normal use is.
  delete env.RELATE_MEMORY_JUDGE;
  const maps: [string, string][] = [...RECORDED_ROOTS.map((from): [string, string] => [from, checkout]), ...RECORDED_PARENTS.map((from): [string, string] => [from, dir])];
  maps.sort((a, b) => b[0].length - a[0].length);
  const worker = (): { port: number; token: string; pid: number } => JSON.parse(fs.readFileSync(path.join(data, "worker.json"), "utf8"));

  for (const recording of recordings) {
    if (finished.has(recording.id)) continue;
    const started = Date.now();
    const report = await replay({ transcript: recording.file, plugin: PLUGIN, cwd: checkout, out: path.join(dir, "replay"), maps, env });
    // Extraction and the comparisons run behind the hooks; wait until the store has everything.
    for (let attempt = 0; ; attempt++) {
      try {
        const { port, token } = worker();
        await fetch(`http://127.0.0.1:${port}/v1/flush`, { method: "POST", headers: { "content-type": "application/json", "x-relate-memory-token": token }, body: "{}", signal: AbortSignal.timeout(900_000) });
        break;
      } catch (err) {
        if (attempt >= 5) throw err;
        await sleep(2000);
      }
    }
    fs.appendFileSync(done, JSON.stringify({ id: recording.id, session: report.session, calls: report.calls, hookErrors: report.hookErrors.length, seconds: Math.round((Date.now() - started) / 1000) }) + "\n");
    process.stderr.write(`${repo}: ${recording.id} replayed (${report.calls} calls, ${Math.round((Date.now() - started) / 1000)} s)\n`);
  }
  try {
    process.kill(worker().pid);
  } catch {
    // Already gone.
  }
}

const argv = process.argv.slice(2);
const flag = (name: string): string | undefined => (argv.includes(name) ? argv[argv.indexOf(name) + 1] : undefined);
const work = flag("--work");
if (!work) {
  console.error("usage: collect.ts --work <dir outside this repository> [--plan] [--repos a,b] [--sessions n] [-j 3]");
  process.exit(1);
}
if (path.resolve(work).startsWith(REPO + path.sep)) throw new Error("--work must be outside this repository.");
const all = readRecordings(path.resolve(work));
const repos = flag("--repos")?.split(",") ?? Object.keys(DEFAULT_SESSIONS);
const plan = repos.map((repo) => ({ repo, recordings: choose(all.filter((r) => r.repo === repo), Number(flag("--sessions") ?? DEFAULT_SESSIONS[repo] ?? 8)) }));
for (const { repo, recordings } of plan) {
  const files = new Map<string, number>();
  for (const r of recordings) for (const f of r.edits) files.set(f, (files.get(f) ?? 0) + 1);
  const shared = recordings.filter((r) => r.edits.some((f) => (files.get(f) ?? 0) > 1)).length;
  console.log(`${repo}: ${recordings.length} sessions, ${recordings.reduce((a, r) => a + r.calls, 0)} tool calls, ${shared} edit a file another chosen session edits`);
}
fs.mkdirSync(path.join(path.resolve(work), "collect"), { recursive: true });
fs.writeFileSync(path.join(path.resolve(work), "collect/plan.json"), JSON.stringify(plan.map((p) => ({ repo: p.repo, sessions: p.recordings.map((r) => ({ id: r.id, calls: r.calls, edits: r.edits })) })), null, 1));
if (argv.includes("--plan")) process.exit(0);

const jobs = Number(flag("-j") ?? 3);
const queue = [...plan];
await Promise.all(Array.from({ length: jobs }, async () => {
  for (let next = queue.shift(); next; next = queue.shift()) {
    try {
      await collect(path.resolve(work), next.repo, next.recordings);
    } catch (err) {
      process.stderr.write(`${next.repo}: stopped: ${String(err)}\n`);
    }
  }
}));
process.exit(0);
