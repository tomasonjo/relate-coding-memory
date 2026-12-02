/**
 * Writes the pairs the replayed sessions have too few of: repeats, replacements and conflicts.
 *
 *   node --env-file=.env eval/judge-bench/construct.ts [--same 50] [--supersedes 64] [--contradicts 80] [--mode same-session] [--plan]
 *
 * 78 replayed sessions gave 17 repeats, 9 replacements and 1 conflict, which is too few to
 * rank judges on. Each constructed comparison starts from a real one: one of its existing
 * items is the target, up to three of its other items stay as they are, and a model writes a
 * new item that stands in the wanted relation to the target, in the style of the real new
 * item it replaces. Half are written by each reference model.
 *
 * A constructed pair is not labelled by what it was meant to be. The two reference judges
 * judge it like any other comparison (`judge.ts`), and the target pair counts only when both
 * give the intended relation. Appends to data/constructed.jsonl; a run adds what is missing,
 * so raising a count later keeps what is there.
 */
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import { query } from "@anthropic-ai/claude-agent-sdk";
import { EXTRACTOR_ENV } from "../../src/config.ts";
import type { RelationKind } from "../../src/core/capture.ts";
import { RELATION_RULES } from "../../src/extract/prompt.ts";
import { CONSTRUCTED, loadDataset, OPENAI_PRICES, openai } from "./lib.ts";
import type { BenchComparison, Candidate } from "./lib.ts";

const argv = process.argv.slice(2);
const flag = (name: string, fallback: number): number => (argv.includes(name) ? Number(argv[argv.indexOf(name) + 1]) : fallback);
const WANTED: [RelationKind, number][] = [["same", flag("--same", 50)], ["supersedes", flag("--supersedes", 64)], ["contradicts", flag("--contradicts", 80)]];
const GENERATORS = ["sdk:claude-sonnet-5-5", "chat:gpt-6.2-sol"];
const DISTRACTORS = 3;

const hash = (text: string): string => createHash("sha256").update(text).digest("hex");
const clip = (text: string, max: number): string => (text.length > max ? `${text.slice(0, max)}…` : text);

const SYSTEM = `You write test cases for the judge of a coding agent's memory. The memory holds knowledge about a code base: facts, decisions, gotchas and conventions, each recorded by a model at the end of a turn of a coding session. When a new item is recorded, a judge decides how each existing item stands now that the new one exists, by these definitions:

${RELATION_RULES.slice(RELATION_RULES.indexOf("- same:"))}

You are given one existing item, the TARGET, a few other existing items, and a real new item from the same session as an example of how new items read. Write one new item whose relation to the TARGET is the one asked for, so that two careful reviewers would both choose it and no other.

- Stay on the TARGET's subject: the same function, class, option or rule, with the identifiers it uses. Invent a detail only where you must, and keep it plausible for that code base.
- Write it as the recording model would: a statement of one or two sentences, a rationale of one sentence, and a narrative of two to four sentences on how the session came to know it. The statement stands alone: it does not mention the TARGET, the memory, an earlier note or an earlier state. The narrative may say what the session did.
- Toward every other existing item the new item is unrelated.
- applies_to: one to three file paths or symbols the item is about.`;

const ASK: Record<string, string> = {
  same: "Relation wanted: same. The new item says what the TARGET says, or only a part of it, in different words and a different sentence structure. It adds no fact, condition, cause or detail the TARGET lacks: dropping it would lose nothing.",
  "supersedes/same-session": "Relation wanted: supersedes. The TARGET was recorded earlier in this same session and describes how the code behaved before the session's work. The new item describes how the same thing behaves now that the session has changed it on purpose. Both cannot hold. The narrative says what the session edited.",
  "supersedes/earlier-session": "Relation wanted: supersedes. The TARGET was recorded in an earlier session. In this session the decision, rule or behaviour it describes was changed on purpose: the user asked for it, or the session rewrote the code. The new item states the new state of affairs, and both cannot hold. The narrative makes the deliberate change plain.",
  contradicts: "Relation wanted: contradicts. The new item is about the same question as the TARGET and cannot hold together with it, but nothing shows a deliberate change: this session did not edit that code or change that rule. It is what the session read, ran or concluded, as if one of the two were a mistake or came from another context. The narrative reports reading or running something, never changing it.",
};

const SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["kind", "statement", "rationale", "narrative", "applies_to"],
  properties: {
    kind: { type: "string", enum: ["decision", "fact", "gotcha", "convention"] },
    statement: { type: "string" },
    rationale: { type: "string" },
    narrative: { type: "string" },
    applies_to: { type: "array", items: { type: "string" } },
  },
};

interface Written { kind: string; statement: string; rationale: string; narrative: string; applies_to: string[] }

function prompt(relation: RelationKind, mode: string, base: BenchComparison, target: Candidate, others: Candidate[]): string {
  const item = (k: Candidate) => `[${k.kind}, recorded ${k.sameSession ? "earlier in this same session" : "in an earlier session"}] ${k.statement}${k.rationale ? `\nRationale: ${clip(k.rationale, 400)}` : ""}`;
  return [
    ASK[relation === "supersedes" ? `supersedes/${mode}` : relation],
    "",
    "TARGET:",
    item(target),
    "",
    "Other existing items:",
    ...others.map((k) => `- ${item(k)}`),
    "",
    "A real new item from this session, for style only:",
    `[${base.incoming.kind}] ${base.incoming.statement}`,
    ...(base.incoming.rationale ? [`Rationale: ${clip(base.incoming.rationale, 400)}`] : []),
    ...(base.incoming.narrative ? [`Narrative: ${clip(base.incoming.narrative, 600)}`] : []),
    "",
    `The request the session was working on: ${clip(base.incoming.request ?? "(not recorded)", 600)}`,
  ].join("\n");
}

async function write(generator: string, user: string): Promise<{ written: Written; usd: number }> {
  const model = generator.slice(generator.indexOf(":") + 1);
  if (generator.startsWith("chat:")) {
    const answer = await openai("chat/completions", {
      model,
      messages: [{ role: "system", content: SYSTEM }, { role: "user", content: user }],
      response_format: { type: "json_schema", json_schema: { name: "item", strict: true, schema: SCHEMA } },
    });
    const usage = (answer.usage ?? {}) as { prompt_tokens?: number; completion_tokens?: number };
    const price = OPENAI_PRICES[model] ?? { input: 0, output: 0 };
    return { written: JSON.parse((answer.choices as { message: { content: string } }[])[0]?.message.content ?? "{}") as Written, usd: ((usage.prompt_tokens ?? 0) * price.input + (usage.completion_tokens ?? 0) * price.output) / 1e6 };
  }
  // The same isolated completion the worker's extractor makes (src/extract/agent-sdk.ts).
  const run = query({
    prompt: user,
    options: { model, systemPrompt: SYSTEM, outputFormat: { type: "json_schema", schema: SCHEMA }, tools: [], settingSources: [], strictMcpConfig: true, persistSession: false, maxTurns: 4, cwd: os.tmpdir(), env: { ...process.env, [EXTRACTOR_ENV]: "1" } },
  });
  for await (const message of run) {
    if (message.type !== "result") continue;
    if (message.subtype !== "success" || message.is_error || message.structured_output === undefined) throw new Error(`generation failed: ${message.subtype}`);
    return { written: message.structured_output as Written, usd: message.total_cost_usd };
  }
  throw new Error("generation ended without a result");
}

// --- which real comparison each constructed one starts from -----------------------------

const dataset = loadDataset();
const written = dataset.comparisons.filter((c) => c.source === "constructed");
const done = new Set(written.map((c) => c.id));
// Every real comparison with enough items, in an order that does not depend on the counts asked for.
// A real comparison is the start of one constructed comparison at most.
const used = new Set(written.map((c) => c.constructed?.base));
const bases = dataset.comparisons.filter((c) => c.source === "replay" && c.candidates.length >= 3).sort((a, b) => hash(a.id).localeCompare(hash(b.id)));
// --mode same-session|earlier-session: what every pair still to write is, for topping up the kind that came out short.
const forced = argv.includes("--mode") ? argv[argv.indexOf("--mode") + 1] : undefined;

interface Job { id: string; relation: RelationKind; mode: "same-session" | "earlier-session"; generator: string; base: BenchComparison; target: Candidate; others: Candidate[] }
const jobs: Job[] = [];
for (let k = 0; k < Math.max(...WANTED.map(([, wanted]) => wanted)); k++) {
  WANTED.forEach(([relation, wanted], r) => {
    const id = `constructed#${relation}-${k}`;
    if (k >= wanted || done.has(id)) return;
    // Replacements are half a before and an after within one session, as most real ones are. Conflicts are mostly across sessions.
    const wantSameSession = forced ? forced === "same-session" : relation === "contradicts" ? k % 4 === 0 : k % 2 === 0;
    const base = bases.find((c) => !used.has(c.id) && c.candidates.some((x) => x.sameSession === wantSameSession));
    if (!base) throw new Error(`No real comparison left for ${id}.`);
    used.add(base.id);
    const byHash = [...base.candidates].sort((a, b) => hash(`${base.id}/${a.id}`).localeCompare(hash(`${base.id}/${b.id}`)));
    const target = byHash.find((c) => c.sameSession === wantSameSession) as Candidate;
    jobs.push({
      id, relation, mode: target.sameSession ? "same-session" : "earlier-session", generator: GENERATORS[(k + r) % GENERATORS.length] as string,
      base, target, others: byHash.filter((c) => c !== target).slice(0, DISTRACTORS),
    });
  });
}

const todo = jobs;
const tally = (mode: string) => Object.fromEntries(WANTED.map(([relation]) => [relation, written.filter((c) => c.constructed?.relation === relation && c.constructed.mode === mode).length + jobs.filter((j) => j.relation === relation && j.mode === mode).length]));
process.stderr.write(`${done.size} written, ${todo.length} to write\nsame session: ${JSON.stringify(tally("same-session"))}\nearlier session: ${JSON.stringify(tally("earlier-session"))}\n`);
if (argv.includes("--plan")) process.exit(0);

let next = 0;
let usd = 0;
let failed = 0;
await Promise.all(Array.from({ length: 6 }, async () => {
  for (let i = next++; i < todo.length; i = next++) {
    const job = todo[i] as Job;
    try {
      const { written, usd: cost } = await write(job.generator, prompt(job.relation, job.mode, job.base, job.target, job.others));
      usd += cost;
      if (!written.statement?.trim()) throw new Error("empty statement");
      const comparison: BenchComparison = {
        id: job.id, source: "constructed", split: "constructed", ...(job.base.repo ? { repo: job.base.repo } : {}), ...(job.base.task ? { task: job.base.task } : {}),
        constructed: { target: job.target.id, relation: job.relation, mode: job.mode, generator: job.generator, base: job.base.id },
        incoming: {
          kind: written.kind as BenchComparison["incoming"]["kind"], statement: written.statement, rationale: written.rationale, narrative: written.narrative,
          appliesTo: (written.applies_to ?? []).slice(0, 3), ...(job.base.incoming.request ? { request: job.base.incoming.request } : {}),
        },
        candidates: [job.target, ...job.others].sort((a, b) => a.id - b.id),
      };
      fs.appendFileSync(CONSTRUCTED, JSON.stringify(comparison) + "\n");
    } catch (err) {
      failed++;
      process.stderr.write(`${job.id}: ${String(err).slice(0, 200)}\n`);
    }
    if ((i + 1) % 25 === 0) process.stderr.write(`${i + 1}/${todo.length}\n`);
  }
}));
process.stderr.write(`done: ${todo.length - failed} written${failed ? `, ${failed} failed (run again to retry)` : ""}, $${usd.toFixed(2)}\n`);
process.exit(0);
