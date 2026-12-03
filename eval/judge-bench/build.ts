/**
 * Builds the benchmark's dataset from what collect.ts logged, plus the 43 hand-written pairs.
 *
 *   node eval/judge-bench/build.ts --work <dir>
 *
 * Writes eval/judge-bench/data/dataset.json. Paths of the machine the replays ran on
 * are replaced with /work, so the file can be committed and sent to a judge.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { Comparison } from "../../src/pipeline/evolution.ts";
import { CASES } from "../llm/relation-cases.ts";
import { DATASET, splitOf } from "./lib.ts";
import type { BenchComparison, Dataset } from "./lib.ts";

const argv = process.argv.slice(2);
const work = argv.includes("--work") ? path.resolve(argv[argv.indexOf("--work") + 1] ?? "") : undefined;
if (!work) throw new Error("usage: build.ts --work <dir>");

const comparisons: BenchComparison[] = [];
const sessions: Dataset["sessions"] = [];
const collectDir = path.join(work, "collect");
const plan = JSON.parse(fs.readFileSync(path.join(collectDir, "plan.json"), "utf8")) as { repo: string; sessions: { id: string; calls: number }[] }[];

for (const { repo, sessions: planned } of plan) {
  const dir = path.join(collectDir, repo);
  if (!fs.existsSync(path.join(dir, "sessions.jsonl"))) continue;
  const lines = (file: string) => fs.readFileSync(path.join(dir, file), "utf8").split("\n").filter(Boolean);
  const taskOf = new Map(lines("sessions.jsonl").map((l) => JSON.parse(l) as { id: string; session: string }).map((s) => [s.session, s.id]));
  const perTask = new Map<string, { comparisons: number; pairs: number }>();
  // The id is the line's place in the log, so it does not move when later sessions are added.
  for (const [index, line] of (fs.existsSync(path.join(dir, "comparisons.jsonl")) ? lines("comparisons.jsonl") : []).entries()) {
    const c = JSON.parse(line) as Comparison;
    const task = c.sessionId !== undefined ? taskOf.get(c.sessionId) : undefined;
    // A session whose replay did not finish is left out whole.
    if (!task) continue;
    const count = perTask.get(task) ?? { comparisons: 0, pairs: 0 };
    count.comparisons++;
    count.pairs += c.candidates.length;
    perTask.set(task, count);
    comparisons.push({ id: `${repo}#${index}`, source: "replay", split: splitOf(task), repo, task, incoming: c.incoming as BenchComparison["incoming"], candidates: c.candidates });
  }
  for (const s of planned) {
    const count = perTask.get(s.id);
    if (![...taskOf.values()].includes(s.id)) continue;
    sessions.push({ task: s.id, repo, split: splitOf(s.id), toolCalls: s.calls, comparisons: count?.comparisons ?? 0, pairs: count?.pairs ?? 0 });
  }
}

CASES.forEach((c, i) => {
  comparisons.push({
    id: `hand#${i}`,
    source: "hand",
    split: "hand",
    incoming: { kind: c.kind, statement: c.incoming, appliesTo: c.scope ? [c.scope] : [], ...(c.narrative ? { narrative: c.narrative } : {}), ...(c.request ? { request: c.request } : {}) },
    candidates: [{ id: 100 + i, kind: c.kind, statement: c.existing, createdAt: Date.UTC(2026, 5, 1), sameSession: c.sameSession === true, via: "hand", truth: c.truth }],
  });
});

const dataset: Dataset = {
  built: new Date().toISOString().slice(0, 10),
  note: "Comparisons logged by relate-coding-memory's worker while SWE-ContextBench's recorded sessions were replayed into one store per repository (eval/judge-bench/collect.ts), and the hand-written pairs of eval/llm/relation-cases.ts. Statements were written by claude-haiku-5-5 from those sessions.",
  sessions,
  comparisons,
};
// Nothing of the machine the replays ran on goes into the file.
let text = JSON.stringify(dataset, null, 1);
for (const [from, to] of [[work, "/work"], [os.homedir(), "/home"], [os.userInfo().username, "user"]] as const) text = text.split(from).join(to);
fs.mkdirSync(path.dirname(DATASET), { recursive: true });
fs.writeFileSync(DATASET, text + "\n");

const replayed = comparisons.filter((c) => c.source === "replay");
const pairs = (list: BenchComparison[]) => list.reduce((a, c) => a + c.candidates.length, 0);
console.log(JSON.stringify({
  sessions: sessions.length,
  comparisons: replayed.length,
  comparisons_with_candidates: replayed.filter((c) => c.candidates.length > 0).length,
  pairs: pairs(replayed),
  by_split: Object.fromEntries(["tuning", "holdout"].map((s) => [s, { sessions: sessions.filter((x) => x.split === s).length, comparisons: replayed.filter((c) => c.split === s).length, pairs: pairs(replayed.filter((c) => c.split === s)) }])),
  hand_written_pairs: pairs(comparisons.filter((c) => c.source === "hand")),
}, null, 1));
