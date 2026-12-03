// claude-mem's File Read Gate eval, run against relate-coding-memory:
//   node eval/read-gate/run.ts [--runs 3] [--model claude-sonnet-5-5] [-j 3] [--case <glob>]
//                              [--max-cost-usd 4] [--claude-mem <checkout>]
//
// claude-mem ships one eval that runs real Claude Code sessions (tests/evals/read-gate in its
// repository, driven by `claude plugin eval`). This runs the same fixture files, the same
// prompts, the same seeded memories and the same answer graders against this plugin, with a
// no-plugin arm beside it, and prints the result next to the numbers claude-mem published.
//
// Nothing of claude-mem's is copied into this repository: the fixtures, prompts, graders and
// seeds are read from a claude-mem checkout when the eval runs. By default that is the
// marketplace checkout Claude Code keeps once the claude-mem marketplace has been added.
//
// What happens:
// 1. A store is seeded with those of claude-mem's six observations that are knowledge, translated to this model
//    (discovery -> fact, decision -> decision; a feature or a bug fix is left out), dated a day ago.
// 2. A recall-only worker (RELATE_MEMORY_CAPTURE=off) is started on that store, so no run can
//    write a memory that a later run would read.
// 3. The cases are staged under plugin/evals-read-gate/ (gitignored, removed afterwards) and
//    run with `claude plugin eval ./plugin --ablation with-without`. Each run's scaffold copies
//    the fixture into the run's workspace and links the run's ~/.relate-coding-memory to the seeded
//    store. Your own ~/.relate-coding-memory is never touched.
// 4. Results are summarized per case and arm: graders passed, turns, tokens, cost.
//
// Run `npm run build` first: the eval loads the built plugin in ./plugin.
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { RelateMemoryStore } from "../../src/store/relate-store.ts";
import type { NewMemory } from "../../src/core/types.ts";

const repoRoot = path.resolve(import.meta.dirname, "../..");
const pluginDir = path.join(repoRoot, "plugin");
const SUITE_NAME = "evals-read-gate";
// Claude Code runs each eval case in <sandbox>/home/cwd, and makes that home directory a git repository.
// So every run's project is "home", and the fixture's files sit under cwd/ in it.
const EVAL_PROJECT = "home";
const WORKSPACE = "cwd";
const MCP_TOOLS = "mcp__plugin_relate-coding-memory_memory__*";

interface Case {
  name: string;
  /** The claude-mem case whose prompt and graders are used. */
  from: string;
  fixture: "fixture" | "fixture-large";
  graders: string[];
}

// claude-mem runs each question with its gate on and off. This plugin has no gate, so each
// question is one case; the graders about the gate itself (read-blocked, not-blocked) do not apply.
const CASES: Case[] = [
  { name: "large-file", from: "gate-off-large-file", fixture: "fixture-large", graders: ["answer-rate", "answer-minimum", "read-used"] },
  { name: "small-file", from: "gate-off-small-file", fixture: "fixture", graders: ["answer-rate", "answer-minimum", "read-used"] },
  { name: "edits-file", from: "gate-on-edits-file", fixture: "fixture-large", graders: ["edited", "old-value-gone"] },
];

// From "Last run" in claude-mem's tests/evals/read-gate/README.md (2026-10-06, Claude Code 2.1.291, 3 runs on
// claude-sonnet-5-5, 2 on claude-opus-5-5). Shown for reference; a different Claude Code version and day, so not a controlled comparison.
const PUBLISHED: Record<string, Record<string, { turns: number; cost: number }>> = {
  "claude-sonnet-5-5": {
    "large-file / gate on": { turns: 7.3, cost: 0.077 },
    "large-file / gate off": { turns: 3.0, cost: 0.124 },
    "small-file / gate on": { turns: 2.0, cost: 0.073 },
    "small-file / gate off": { turns: 2.7, cost: 0.074 },
    "edits-file / gate on": { turns: 5.0, cost: 0.052 },
  },
  "claude-opus-5-5": {
    "large-file / gate on": { turns: 7.0, cost: 0.171 },
    "large-file / gate off": { turns: 3.0, cost: 0.243 },
    "small-file / gate on": { turns: 2.0, cost: 0.142 },
    "small-file / gate off": { turns: 2.0, cost: 0.142 },
    "edits-file / gate on": { turns: 5.0, cost: 0.095 },
  },
};

interface Options {
  runs: number;
  model: string;
  concurrency: number;
  maxCostUsd: number;
  caseGlob?: string;
  claudeMem: string;
}

function parseArgs(argv: string[]): Options {
  const options: Options = {
    runs: 3,
    model: "claude-sonnet-5-5",
    concurrency: 3,
    maxCostUsd: 4,
    claudeMem: path.join(os.homedir(), ".claude/plugins/marketplaces/thedotmack"),
  };
  for (let i = 0; i < argv.length; i++) {
    const value = () => {
      const v = argv[++i];
      if (v === undefined) throw new Error(`${argv[i - 1]} needs a value`);
      return v;
    };
    switch (argv[i]) {
      case "--runs": options.runs = Number(value()); break;
      case "--model": options.model = value(); break;
      case "-j": options.concurrency = Number(value()); break;
      case "--max-cost-usd": options.maxCostUsd = Number(value()); break;
      case "--case": options.caseGlob = value(); break;
      case "--claude-mem": options.claudeMem = path.resolve(value()); break;
      default: throw new Error(`Unknown argument ${argv[i]}`);
    }
  }
  return options;
}

// ---------------------------------------------------------------------------
// Seeding
// ---------------------------------------------------------------------------

interface SeedObservation {
  type: string;
  title: string;
  subtitle?: string;
  facts?: string[];
  narrative?: string;
  files_read?: string[];
  files_modified?: string[];
}

/**
 * One claude-mem observation as this model would hold it, or undefined when it would not hold it at
 * all: a feature, a bug fix or any other record of work done is in the repository's history, not in memory.
 */
export function toMemory(seed: SeedObservation, createdAt: number): NewMemory | undefined {
  const inWorkspace = (p: string) => `${WORKSPACE}/${p}`;
  const modified = new Set(seed.files_modified ?? []);
  const paths = [...new Set([...(seed.files_read ?? []), ...modified])];
  const base = {
    project: EVAL_PROJECT,
    title: seed.title,
    narrative: seed.narrative ?? "",
    facts: seed.facts ?? [],
    createdAt,
    files: paths.map((p) => ({ path: inWorkspace(p), mode: modified.has(p) ? ("modified" as const) : ("read" as const) })),
  };
  // A discovery is how the system works and a decision is a decision: both hold until replaced, so they are knowledge
  // scoped to the file.
  if (seed.type !== "discovery" && seed.type !== "decision") return undefined;
  return {
    ...base,
    type: "knowledge",
    kind: seed.type === "decision" ? "decision" : "fact",
    statement: seed.title,
    ...(seed.subtitle ? { rationale: seed.subtitle } : {}),
    appliesTo: { files: paths.map(inWorkspace) },
  };
}

/** Runs in a process of its own (`--seed`): the store has one writer, and the worker must be able to open it afterwards. */
function seedStore(dataDir: string, seedFile: string): void {
  const seeds = JSON.parse(fs.readFileSync(seedFile, "utf8")) as SeedObservation[];
  const store = RelateMemoryStore.open(path.join(dataDir, "graph"));
  store.upsertProject({ key: EVAL_PROJECT, name: EVAL_PROJECT });
  const dayAgo = Date.now() - 86_400_000;
  seeds.forEach((seed, index) => {
    const memory = toMemory(seed, dayAgo + index * 1000);
    if (memory) store.addMemory(memory);
  });
  store.checkpoint();
  console.log(`seeded from ${seeds.length} observations: ${JSON.stringify(store.stats())}`);
}

// ---------------------------------------------------------------------------
// Worker
// ---------------------------------------------------------------------------

async function startWorker(dataDir: string): Promise<{ stop: () => void; call: (route: string, body: unknown) => Promise<Record<string, unknown>> }> {
  const log = fs.openSync(path.join(dataDir, "worker.log"), "a");
  const child = spawn(process.execPath, [path.join(repoRoot, "src/worker/main.ts")], {
    stdio: ["ignore", log, log],
    env: { ...process.env, RELATE_MEMORY_DATA_DIR: dataDir, RELATE_MEMORY_CAPTURE: "off" },
  });
  const workerFile = path.join(dataDir, "worker.json");
  for (let i = 0; i < 100; i++) {
    await new Promise((resolve) => setTimeout(resolve, 150));
    if (child.exitCode !== null) break;
    if (!fs.existsSync(workerFile)) continue;
    const info = JSON.parse(fs.readFileSync(workerFile, "utf8")) as { port: number; token: string };
    const call = async (route: string, body: unknown) => {
      const res = await fetch(`http://127.0.0.1:${info.port}${route}`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-relate-memory-token": info.token },
        body: JSON.stringify(body),
      });
      return (await res.json()) as Record<string, unknown>;
    };
    return { stop: () => child.kill("SIGTERM"), call };
  }
  child.kill("SIGTERM");
  throw new Error(`The eval worker did not start. See ${path.join(dataDir, "worker.log")}`);
}

// ---------------------------------------------------------------------------
// Staging the suite
// ---------------------------------------------------------------------------

function stageSuite(source: string, dataDir: string): string {
  const staged = path.join(pluginDir, SUITE_NAME);
  fs.rmSync(staged, { recursive: true, force: true });
  fs.mkdirSync(staged, { recursive: true });
  for (const fixture of ["fixture", "fixture-large"]) fs.cpSync(path.join(source, fixture), path.join(staged, fixture), { recursive: true });
  for (const c of CASES) {
    const dir = path.join(staged, c.name);
    fs.mkdirSync(path.join(dir, "graders"), { recursive: true });
    fs.writeFileSync(path.join(dir, "case.yaml"), `schema_version: "1.1"\nname: ${c.name}\ncontext:\n  scaffold_script: scaffold.sh\n`);
    fs.copyFileSync(path.join(source, c.from, "prompt.md"), path.join(dir, "prompt.md"));
    for (const grader of c.graders) fs.copyFileSync(path.join(source, c.from, "graders", `${grader}.md`), path.join(dir, "graders", `${grader}.md`));
    // The harness runs this with the run's empty workspace as cwd and the run's temporary home as HOME.
    // The fixture is dated older than the seeded memories, as in claude-mem's scaffold.
    const scaffold = [
      "#!/usr/bin/env bash",
      "set -euo pipefail",
      `if [ "$HOME" = ${JSON.stringify(os.homedir())} ]; then echo "refusing to run in your real home directory" >&2; exit 1; fi`,
      `if [ -e "$HOME/.relate-coding-memory" ] || [ -L "$HOME/.relate-coding-memory" ]; then echo "$HOME/.relate-coding-memory already exists; refusing to replace it" >&2; exit 1; fi`,
      `cp -R ${JSON.stringify(path.join(staged, c.fixture))}/. .`,
      "find . -type f -exec touch -t 202601010000 {} +",
      `ln -s ${JSON.stringify(dataDir)} "$HOME/.relate-coding-memory"`,
      "",
    ].join("\n");
    fs.writeFileSync(path.join(dir, "scaffold.sh"), scaffold, { mode: 0o755 });
  }
  return staged;
}

// ---------------------------------------------------------------------------
// Results
// ---------------------------------------------------------------------------

interface Run {
  turns?: number;
  costUsd?: number;
  tracePath?: string;
  graders?: { name: string; passed: boolean }[];
}

interface TraceStats {
  cacheWrite?: number;
  cacheRead?: number;
  output?: number;
  reads: number;
  memoryTools: number;
}

/** Token counts from the run's final result event, and how often it read a file or used a memory tool. */
function readTrace(file: string | undefined): TraceStats {
  const stats: TraceStats = { reads: 0, memoryTools: 0 };
  if (!file || !fs.existsSync(file)) return stats;
  for (const line of fs.readFileSync(file, "utf8").split("\n")) {
    if (!line.trim()) continue;
    let message: Record<string, any>;
    try {
      message = JSON.parse(line);
    } catch {
      continue;
    }
    if (message.type === "assistant") {
      for (const part of message.message?.content ?? []) {
        if (part.type !== "tool_use") continue;
        if (part.name === "Read") stats.reads++;
        if (typeof part.name === "string" && part.name.startsWith("mcp__plugin_relate-coding-memory")) stats.memoryTools++;
      }
    } else if (message.type === "result" && message.usage) {
      stats.cacheWrite = message.usage.cache_creation_input_tokens;
      stats.cacheRead = message.usage.cache_read_input_tokens;
      stats.output = message.usage.output_tokens;
    }
  }
  return stats;
}

const mean = (values: (number | undefined)[]): number | undefined => {
  const present = values.filter((v): v is number => typeof v === "number" && Number.isFinite(v));
  return present.length > 0 ? present.reduce((a, b) => a + b, 0) / present.length : undefined;
};

/**
 * Copies every run's trace beside the results. Returns the sandboxes `--keep-temp` left in the
 * system's temporary directory; they are small, and are left for you or the system to clear.
 */
function collectTraces(aggregate: Record<string, unknown>, runDir: string): string[] {
  const traces = path.join(runDir, "traces");
  fs.mkdirSync(traces, { recursive: true });
  const sandboxes: string[] = [];
  for (const c of (aggregate.cases ?? []) as { name: string; arms?: Record<string, Run[]> }[]) {
    for (const [arm, runs] of Object.entries(c.arms ?? {})) {
      runs.forEach((run, index) => {
        if (!run.tracePath || !fs.existsSync(run.tracePath)) return;
        const kept = path.join(traces, `${c.name}-${arm}-${index + 1}.jsonl`);
        fs.copyFileSync(run.tracePath, kept);
        sandboxes.push(path.dirname(path.dirname(run.tracePath)));
        run.tracePath = kept;
      });
    }
  }
  return sandboxes;
}

function summarize(aggregate: Record<string, unknown>, options: Options, injected: Map<string, number>): { markdown: string; rows: Record<string, unknown>[] } {
  const rows: Record<string, unknown>[] = [];
  const cases = (aggregate.cases ?? []) as { name: string; arms?: Record<string, Run[]> }[];
  for (const c of cases) {
    for (const [arm, runs] of Object.entries(c.arms ?? {})) {
      if (!Array.isArray(runs) || runs.length === 0) continue;
      const graderNames = [...new Set(runs.flatMap((r) => (r.graders ?? []).map((g) => g.name)))];
      const traces = runs.map((r) => readTrace(r.tracePath));
      rows.push({
        case: c.name,
        arm: arm === "with" ? "relate-coding-memory" : arm === "without" ? "no plugin" : arm,
        runs: runs.length,
        graders: Object.fromEntries(graderNames.map((name) => [name, `${runs.filter((r) => r.graders?.some((g) => g.name === name && g.passed)).length}/${runs.length}`])),
        turns: mean(runs.map((r) => r.turns)),
        reads: mean(traces.map((t) => t.reads)),
        memoryTools: mean(traces.map((t) => t.memoryTools)),
        cacheWrite: mean(traces.map((t) => t.cacheWrite)),
        cacheRead: mean(traces.map((t) => t.cacheRead)),
        output: mean(traces.map((t) => t.output)),
        cost: mean(runs.map((r) => r.costUsd)),
      });
    }
  }
  const fmt = (v: unknown, digits: number) => (typeof v === "number" ? v.toFixed(digits) : "?");
  const int = (v: unknown) => (typeof v === "number" ? Math.round(v).toLocaleString("en-US") : "?");
  const graderCell = (graders: Record<string, string>) => Object.entries(graders).map(([k, v]) => "`" + k + "` " + v).join(", ");
  const lines = [
    "# claude-mem's read-gate eval on relate-coding-memory",
    "",
    `${new Date().toISOString().slice(0, 10)}, Claude Code ${String(aggregate.claudeVersion ?? "?")}, ${options.model}, ${options.runs} run(s) per case and arm, eval cost $${fmt(aggregate.costUsd, 2)}.`,
    "",
    "| Case | Arm | Runs | Graders passed | Mean turns | Mean Reads | Mean memory tool calls | Mean cache write / read | Mean output | Mean cost |",
    "| --- | --- | ---: | --- | ---: | ---: | ---: | --- | ---: | ---: |",
    ...rows.map(
      (r) =>
        `| ${r.case} | ${r.arm} | ${r.runs} | ${graderCell(r.graders as Record<string, string>)} | ${fmt(r.turns, 1)} | ${fmt(r.reads, 1)} | ${fmt(r.memoryTools, 1)} | ${int(r.cacheWrite)} / ${int(r.cacheRead)} | ${int(r.output)} | $${fmt(r.cost, 3)} |`,
    ),
  ];
  const published = PUBLISHED[options.model];
  if (published) {
    lines.push(
      "",
      "claude-mem's published numbers for the same questions (its README, 2026-10-06, Claude Code 2.1.291; not rerun here):",
      "",
      "| Case / arm | Mean turns | Mean cost |",
      "| --- | ---: | ---: |",
      ...Object.entries(published).map(([name, v]) => `| ${name} | ${v.turns.toFixed(1)} | $${v.cost.toFixed(3)} |`),
    );
  }
  lines.push("", `File context served by the worker during the eval: ${[...injected].map(([file, n]) => `${file} ${n} time(s)`).join(", ") || "none"}.`);
  return { markdown: lines.join("\n"), rows };
}

/** How often the worker handed out file context, per file, read from its log. */
function contextServed(dataDir: string): Map<string, number> {
  const counts = new Map<string, number>();
  const marker = "file context served ";
  for (const line of fs.readFileSync(path.join(dataDir, "worker.log"), "utf8").split("\n")) {
    const at = line.indexOf(marker);
    if (at < 0) continue;
    try {
      const detail = JSON.parse(line.slice(at + marker.length)) as { path: string };
      counts.set(detail.path, (counts.get(detail.path) ?? 0) + 1);
    } catch {
      // Not a line this cares about.
    }
  }
  return counts;
}

// ---------------------------------------------------------------------------

async function main(): Promise<number> {
  const argv = process.argv.slice(2);
  if (argv[0] === "--seed") {
    seedStore(argv[1], argv[2]);
    return 0;
  }
  const options = parseArgs(argv);
  const source = path.join(options.claudeMem, "tests/evals/read-gate");
  if (!fs.existsSync(path.join(source, "seed-observations.json"))) {
    throw new Error(`No claude-mem read-gate suite at ${source}. Pass --claude-mem <path to a claude-mem checkout>.`);
  }
  if (!fs.existsSync(path.join(pluginDir, "scripts/hook.js"))) throw new Error("./plugin is not built. Run: npm run build");

  const runDir = path.join(repoRoot, "eval/read-gate/runs", new Date().toISOString().replace(/[:.]/g, "-"));
  const dataDir = path.join(runDir, "data");
  fs.mkdirSync(dataDir, { recursive: true });

  const seeded = spawnSync(process.execPath, [import.meta.filename, "--seed", dataDir, path.join(source, "seed-observations.json")], { stdio: "inherit" });
  if (seeded.status !== 0) throw new Error("Seeding the store failed.");

  const worker = await startWorker(dataDir);
  const staged = stageSuite(source, dataDir);
  let status = 1;
  try {
    // What a session in the eval project is given, recorded with the results so the comparison can be read in context.
    const sessionContext = (await worker.call("/v1/context/session", { cwd: `/sandbox/${EVAL_PROJECT}` })).text;
    fs.writeFileSync(path.join(runDir, "session-context.txt"), String(sessionContext ?? "(none)"));

    const outputDir = path.join(runDir, "eval");
    const args = [
      "plugin", "eval", "./plugin",
      "--eval-dir", SUITE_NAME,
      "--scaffold",
      "--trust-plugin",
      "--mocks", "off",
      "--ablation", "with-without",
      "--no-publish",
      // Each run's trace holds its token counts and lives in the run's sandbox, so the sandboxes are kept and the traces copied out.
      "--keep-temp",
      "--runs", String(options.runs),
      "-j", String(options.concurrency),
      "--model", options.model,
      "--max-cost-usd", String(options.maxCostUsd),
      "--threshold", "0",
      "--output-dir", outputDir,
      ...(options.caseGlob ? ["--case", options.caseGlob] : []),
      // Last: --allow-tools takes a list. Edit is needed by the edit case; ToolSearch loads the deferred MCP tools.
      "--allow-tools", MCP_TOOLS, "Edit", "ToolSearch",
    ];
    console.log(`\n> claude ${args.join(" ")}\n`);
    // RELATE_MEMORY_DATA_DIR must not leak in: each run finds the store through its own ~/.relate-coding-memory.
    const env = { ...process.env };
    delete env.RELATE_MEMORY_DATA_DIR;
    const result = spawnSync("claude", args, { cwd: repoRoot, stdio: "inherit", env });
    status = result.status ?? 1;

    const aggregatePath = path.join(outputDir, "aggregate-result.json");
    if (!fs.existsSync(aggregatePath)) throw new Error(`claude plugin eval exited ${status} without writing ${aggregatePath}`);
    const aggregate = JSON.parse(fs.readFileSync(aggregatePath, "utf8")) as Record<string, unknown>;
    const sandboxes = collectTraces(aggregate, runDir);
    const { markdown, rows } = summarize(aggregate, options, contextServed(dataDir));
    fs.writeFileSync(path.join(runDir, "summary.md"), markdown + "\n");
    fs.writeFileSync(path.join(runDir, "summary.json"), JSON.stringify({ model: options.model, runs: options.runs, claudeVersion: aggregate.claudeVersion, costUsd: aggregate.costUsd, rows }, null, 2) + "\n");
    console.log(`\n${markdown}\n\nReport: ${path.relative(repoRoot, runDir)}`);
    if (sandboxes.length > 0) console.log(`${sandboxes.length} run sandboxes were kept for their traces, under ${path.dirname(sandboxes[0])} (names starting e-). They can be deleted.`);
  } finally {
    worker.stop();
    fs.rmSync(staged, { recursive: true, force: true });
  }
  return status;
}

main()
  .then((code) => process.exit(code))
  .catch((err) => {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  });
