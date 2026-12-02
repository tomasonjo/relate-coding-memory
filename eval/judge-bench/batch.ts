/**
 * Measures one judge call for all the new knowledge of an extraction batch, in place of one call an item.
 *
 *   node --env-file=.env eval/judge-bench/batch.ts sdk:claude-haiku-5-5 [chat:<openai model> ...] [--limit n]
 *
 * `noconf:<model>` asks without a confidence: the relation the judge names is the answer.
 *
 * The pairs are the benchmark's own: every new item keeps the candidates it had. Only the
 * request changes. One prompt lists the batch's existing items once, then each new item with
 * the ids to compare it with, and the answer has a verdict for every pair.
 *
 * A constructed comparison (construct.ts) was written from a real one. It is judged inside
 * that real comparison's batch, in its place, and only its own pairs are kept from the call.
 * A hand-written comparison is a call of its own.
 *
 * Answers go to results/judges/batch_<model>.jsonl in the format judge.ts writes, one line a
 * comparison, so report.ts scores `batch:<model>` like any judge. A call's seconds and cost
 * are shared equally among the comparisons kept from it; `call` names the call.
 */
import fs from "node:fs";
import path from "node:path";
import { BATCH_NO_CONFIDENCE_SCHEMA, BATCH_NO_CONFIDENCE_SYSTEM_PROMPT, BATCH_SCHEMA, BATCH_SYSTEM_PROMPT, buildBatchPrompt, complete, judgeFile, loadBatches, loadDataset, parseBatch, readAnswers } from "./lib.ts";
import type { BenchComparison, JudgeAnswer } from "./lib.ts";

const argv = process.argv.slice(2);
const limit = argv.includes("--limit") ? Number(argv[argv.indexOf("--limit") + 1]) : Infinity;
const models = argv.filter((a, i) => !a.startsWith("--") && argv[i - 1] !== "--limit");
if (models.length === 0) throw new Error("usage: batch.ts <sdk:claude model | chat:openai model> ... [--limit n]");

interface Call { id: string; members: BenchComparison[]; keep: BenchComparison[] }

const dataset = loadDataset();
const byId = new Map(dataset.comparisons.map((c) => [c.id, c]));
const batchOf = new Map<string, string[]>();
const calls: Call[] = [];
for (const batch of loadBatches()) {
  // An item with nothing to compare with needs no judge.
  const members = batch.comparisons.map((id) => byId.get(id)).filter((c): c is BenchComparison => c !== undefined && c.candidates.length > 0);
  for (const id of batch.comparisons) batchOf.set(id, batch.comparisons);
  if (members.length > 0) calls.push({ id: batch.id, members, keep: members });
}
for (const c of dataset.comparisons) {
  if (c.source !== "constructed" || !c.constructed) continue;
  const base = c.constructed.base;
  const members = (batchOf.get(base) ?? [base]).map((id) => (id === base ? c : byId.get(id))).filter((m): m is BenchComparison => m !== undefined && m.candidates.length > 0);
  calls.push({ id: c.id, members, keep: [c] });
}

// A hand-written comparison belongs to no batch: it is a call of its own, which is what a batch of one new item is.
for (const c of dataset.comparisons) if (c.split === "hand" && c.candidates.length > 0) calls.push({ id: c.id, members: [c], keep: [c] });

for (const model of models) {
  const name = `batch:${model}`;
  const plain = model.startsWith("noconf:");
  const asked = plain ? model.slice("noconf:".length) : model;
  const file = judgeFile(name);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const done = readAnswers(name);
  const open = calls.filter((call) => call.keep.some((c) => !done.has(c.id)));
  const todo = open.slice(0, limit);
  process.stderr.write(`${name}: ${calls.length - open.length} calls answered, ${todo.length} to make\n`);
  let next = 0;
  let failed = 0;
  let usd = 0;
  await Promise.all(Array.from({ length: asked.startsWith("sdk:") ? 4 : 6 }, async () => {
    for (let i = next++; i < todo.length; i = next++) {
      const call = todo[i] as Call;
      const started = Date.now();
      let verdicts: JudgeAnswer["verdicts"][] | undefined;
      let cost = 0;
      let error: string | undefined;
      try {
        const answer = await complete(asked, plain ? BATCH_NO_CONFIDENCE_SYSTEM_PROMPT : BATCH_SYSTEM_PROMPT, buildBatchPrompt(call.members), plain ? BATCH_NO_CONFIDENCE_SCHEMA : BATCH_SCHEMA, "verdicts");
        verdicts = parseBatch(answer.output, call.members);
        // A verdict given without a confidence is acted on as it stands, so it is saved as fully sure.
        if (plain) verdicts = verdicts.map((list) => list.map((v) => ({ ...v, confidence: 1 })));
        cost = answer.usd;
        usd += cost;
      } catch (err) {
        failed++;
        error = String(err).slice(0, 300);
      }
      const ms = Date.now() - started;
      for (const c of call.keep) {
        const answer: JudgeAnswer & { call: string; members: number } = {
          comparison: c.id, ms: Math.round(ms / call.keep.length), usd: cost / call.keep.length,
          verdicts: verdicts?.[call.members.indexOf(c)] ?? [], call: call.id, members: call.members.length, ...(error ? { error } : {}),
        };
        fs.appendFileSync(file, JSON.stringify(answer) + "\n");
      }
      if ((i + 1) % 25 === 0) process.stderr.write(`${name}: ${i + 1}/${todo.length}\n`);
    }
  }));
  process.stderr.write(`${name}: done${failed ? `, ${failed} failed (run again to retry)` : ""}, $${usd.toFixed(2)}\n`);
}
process.exit(0);
