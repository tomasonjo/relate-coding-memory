/**
 * Runs judges over the benchmark's comparisons and saves what each one answers.
 *
 *   node --env-file=.env eval/judge-bench/judge.ts <judge> [<judge> ...] [--limit n] [--split tuning,hand]
 *
 * A judge is `sdk:<claude model>` (through the Agent SDK, as the worker does by
 * default), `chat:<openai model>` (chat completions, same prompt and schema),
 * `decisions` (the worker's optional judge), or `s1:<model>[@port]` (a decision
 * model served on this machine over /v1/systemone). One request per comparison, with
 * every candidate in it, as the worker sends them. Answers go to
 * results/judges/<judge>.jsonl; a run picks up where the last one stopped.
 */
import fs from "node:fs";
import path from "node:path";
import { judgeFile, loadDataset, makeJudge, readAnswers, toRelationInput } from "./lib.ts";
import type { JudgeAnswer } from "./lib.ts";

const argv = process.argv.slice(2);
const limit = argv.includes("--limit") ? Number(argv[argv.indexOf("--limit") + 1]) : Infinity;
// --split tuning,hand asks only those parts: for trying a change before the holdout half is touched.
const splits = argv.includes("--split") ? (argv[argv.indexOf("--split") + 1] ?? "").split(",") : undefined;
const names = argv.filter((a, i) => !a.startsWith("--") && argv[i - 1] !== "--limit" && argv[i - 1] !== "--split");
if (names.length === 0) throw new Error("usage: judge.ts <judge> [<judge> ...] [--limit n]");

const dataset = loadDataset();
const askable = dataset.comparisons.filter((c) => c.candidates.length > 0 && (!splits || splits.includes(c.split)));

for (const name of names) {
  const judge = makeJudge(name);
  const file = judgeFile(name);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const done = readAnswers(name);
  const todo = askable.filter((c) => !done.has(c.id)).slice(0, limit);
  process.stderr.write(`${name}: ${done.size} answered, ${todo.length} to ask\n`);
  let next = 0;
  let failed = 0;
  await Promise.all(Array.from({ length: judge.parallel }, async () => {
    for (let i = next++; i < todo.length; i = next++) {
      const comparison = todo[i];
      if (!comparison) continue;
      const started = Date.now();
      let answer: JudgeAnswer;
      try {
        answer = { comparison: comparison.id, ms: 0, ...(await judge.ask(toRelationInput(comparison))) };
      } catch (err) {
        failed++;
        answer = { comparison: comparison.id, ms: 0, verdicts: [], error: String(err).slice(0, 300) };
      }
      answer.ms = Date.now() - started;
      fs.appendFileSync(file, JSON.stringify(answer) + "\n");
      if ((i + 1) % 25 === 0) process.stderr.write(`${name}: ${i + 1}/${todo.length}\n`);
    }
  }));
  process.stderr.write(`${name}: done${failed ? `, ${failed} failed (run again to retry)` : ""}\n`);
}
process.exit(0);
