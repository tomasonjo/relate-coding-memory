// The relation eval through OpenAI's Decisions API (POST /v1/decisions, gpt-6-luna).
//   node --env-file=.env eval/llm/relations-decisions.ts [runs]
//
// The verdict is a "choice" question over the five relations, which returns a
// probability for each instead of generated text. Same 43 hand-labelled pairs and
// the worker's thresholds as eval/llm/relations.ts. Four ways of asking:
//  - worker: the worker's own judge (src/extract/decisions.ts), one request per pair.
//  - worker_among_four: the same judge with three other existing items in the request,
//    as when a new item has several candidates. Only the labelled pair is scored.
//  - single: one request per pair with the existing item in the shared input. Each
//    request also asks a yes-or-no "predicate" question, scored as a gate.
//  - batch: all 43 pairs as 43 questions in one request.
// Needs OPENAI_API_KEY. A run is 130 requests and about 110,000 input tokens.
import type { RelationKind } from "../../src/core/capture.ts";
import type { KnowledgeMemory } from "../../src/core/types.ts";
import { DecisionsJudge } from "../../src/extract/decisions.ts";
import { buildRelationPrompt, RELATION_RULES } from "../../src/extract/prompt.ts";
import { effectiveRelation } from "../../src/pipeline/evolution.ts";
import { CASES } from "./relation-cases.ts";
import type { Case } from "./relation-cases.ts";

const key = process.env.OPENAI_API_KEY;
if (!key) throw new Error("OPENAI_API_KEY is not set. Run with: node --env-file=.env eval/llm/relations-decisions.ts");
const RUNS = Number(process.argv[2] ?? 1);
const MODEL = "gpt-6-luna";
const USD_PER_INPUT_TOKEN = 0.1 / 1_000_000; // output is not charged on this endpoint
const KINDS: RelationKind[] = ["same", "supersedes", "refines", "contradicts", "unrelated"];

const RULES = RELATION_RULES;
const CHOICES = [
  { value: "same", description: "The new one says what the existing one already says, or only a part of it. Nothing added." },
  { value: "supersedes", description: "The new one replaces the existing one: same question, both cannot hold, and the new one is the later state after a deliberate change." },
  { value: "refines", description: "The new one adds detail, a condition or an exception. Both still hold." },
  { value: "contradicts", description: "They conflict, but nothing shows the new one is a deliberate change." },
  { value: "unrelated", description: "About different things, even if they mention the same file or term." },
];
const VERDICT = "How does the existing item stand now that the new knowledge exists?";
const GATE = "Is the new knowledge about the same question as the existing item, so that it repeats, replaces, contradicts or adds detail to it? Answer no when they only share a file, a term or a topic.";

interface Answer {
  type: string;
  name: string;
  choice?: string;
  probability?: number;
  confidence?: number;
  probabilities?: { value: string; probability: number }[];
}

async function decide(input: object[], questions: object[]): Promise<{ answers: Answer[]; ms: number; inputTokens: number }> {
  for (let attempt = 0; ; attempt++) {
    const started = Date.now();
    const response = await fetch("https://api.openai.com/v1/decisions", {
      method: "POST",
      headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
      body: JSON.stringify({ model: MODEL, input, questions }),
    });
    const json = (await response.json()) as { answers?: Answer[]; usage?: { input_tokens?: number }; error?: { message?: string } };
    if (response.ok && json.answers) return { answers: json.answers, ms: Date.now() - started, inputTokens: json.usage?.input_tokens ?? 0 };
    if ((response.status === 429 || response.status >= 500) && attempt < 4) {
      await new Promise((r) => setTimeout(r, 1000 * 2 ** attempt));
      continue;
    }
    throw new Error(`${response.status}: ${json.error?.message ?? "request failed"}`);
  }
}

const text = (role: string, content: string) => ({ role, content: [{ type: "input_text", text: content }] });

function pairPrompt(c: Case, index: number): string {
  const id = 100 + index;
  return buildRelationPrompt({
    ...(c.sameSession ? { sameSession: [id] } : {}),
    incoming: { kind: c.kind, statement: c.incoming, appliesTo: c.scope ? [c.scope] : [], ...(c.narrative ? { narrative: c.narrative } : {}), ...(c.request ? { request: c.request } : {}) },
    existing: [{ id, type: "knowledge", kind: c.kind, project: "shop", title: c.existing, narrative: "", facts: [], createdAt: Date.UTC(2026, 5, 1), statement: c.existing, status: "active", validFrom: Date.UTC(2026, 5, 1), seenCount: 1, lastSeen: Date.UTC(2026, 5, 1) }],
  }).replace(/\n\nClassify each existing item against the new knowledge\.$/, "");
}

interface Verdict {
  truth: RelationKind;
  raw: RelationKind;
  /** The probability of the chosen relation, and the endpoint's own confidence field. */
  probability: number;
  confidence: number;
  sameSession: boolean;
  refused: boolean;
}

function toVerdict(c: Case, answer: Answer | undefined): Verdict {
  const refused = !answer || answer.type !== "choice" || !KINDS.includes(answer.choice as RelationKind);
  const raw = refused ? "unrelated" : (answer?.choice as RelationKind);
  const probability = answer?.probabilities?.find((p) => p.value === raw)?.probability ?? 0;
  return { truth: c.truth, raw, probability: refused ? 0 : probability, confidence: refused ? 0 : (answer?.confidence ?? 0), sameSession: c.sameSession === true, refused };
}

/** Scored like relations.ts, taking `by` as the confidence the worker's thresholds are applied to. */
function score(verdicts: Verdict[], by: "probability" | "confidence") {
  const applied = verdicts.map((v) => ({ ...v, applied: effectiveRelation(v.raw, v[by], v.sameSession) }));
  const count = (f: (v: (typeof applied)[number]) => boolean) => applied.filter(f).length;
  return {
    right: `${count((v) => v.applied === v.truth)}/${applied.length}`,
    // The costly mistakes: dropping a new item as a repeat, or retiring an item that still holds.
    wrongly_dropped: count((v) => v.applied === "same" && v.truth !== "same"),
    wrongly_retired: count((v) => v.applied === "supersedes" && v.truth !== "supersedes"),
    same_found: `${count((v) => v.applied === "same" && v.truth === "same")}/${count((v) => v.truth === "same")}`,
    supersedes_found: `${count((v) => v.applied === "supersedes" && v.truth === "supersedes")}/${count((v) => v.truth === "supersedes")}`,
    mistakes: applied.filter((v) => v.applied !== v.truth).map((v) => `${v.truth} -> ${v.raw} ${v[by].toFixed(2)}${v.applied === v.raw ? "" : `, applied ${v.applied}`}`),
  };
}

function summary(verdicts: Verdict[]) {
  return {
    refused: verdicts.filter((v) => v.refused).length,
    right_top_answer: `${verdicts.filter((v) => v.raw === v.truth).length}/${verdicts.length}`,
    with_thresholds_on_probability: score(verdicts, "probability"),
    with_thresholds_on_confidence_field: score(verdicts, "confidence"),
    // To re-examine the thresholds without new calls.
    verdicts: verdicts.map((v) => ({ truth: v.truth, raw: v.raw, probability: Number(v.probability.toFixed(3)), confidence: Number(v.confidence.toFixed(3)) })),
  };
}

const existingOf = (c: Case, id: number): KnowledgeMemory => ({
  id, type: "knowledge", kind: c.kind, project: "shop", title: c.existing, narrative: "", facts: [], createdAt: Date.UTC(2026, 5, 1), statement: c.existing, status: "active", validFrom: Date.UTC(2026, 5, 1), seenCount: 1, lastSeen: Date.UTC(2026, 5, 1),
});

/** The worker's judge over every pair, with `others` further existing items in each request. */
async function throughWorker(others: number) {
  const calls: { ms: number; tokens: number }[] = [];
  const judge = new DecisionsJudge({ apiKey: key as string, log: (_m, d) => calls.push({ ms: (d as { ms: number }).ms, tokens: Number((d as { input_tokens?: number }).input_tokens ?? 0) }) });
  const verdicts: Verdict[] = [];
  const PARALLEL = 6;
  for (let i = 0; i < CASES.length; i += PARALLEL) {
    verdicts.push(...(await Promise.all(CASES.slice(i, i + PARALLEL).map(async (c, j) => {
      const index = i + j;
      const id = 100 + index;
      // Existing items of pairs further along the list, about other things.
      const extra = Array.from({ length: others }, (_, n) => (index + 7 * (n + 1)) % CASES.length).map((k) => existingOf(CASES[k] as Case, 100 + k));
      const existing = [existingOf(c, id), ...extra.filter((e) => e.id !== id)];
      // The labelled item is not always first.
      if (index % 2 === 1) existing.reverse();
      const relations = await judge.relateKnowledge({
        ...(c.sameSession ? { sameSession: [id] } : {}),
        incoming: { kind: c.kind, statement: c.incoming, appliesTo: c.scope ? [c.scope] : [], ...(c.narrative ? { narrative: c.narrative } : {}), ...(c.request ? { request: c.request } : {}) },
        existing,
      });
      const mine = relations.find((r) => r.id === id);
      return { truth: c.truth, raw: mine?.relation ?? "unrelated", probability: mine?.confidence ?? 0, confidence: mine?.confidence ?? 0, sameSession: c.sameSession === true, refused: mine === undefined };
    }))));
  }
  const ms = calls.map((c) => c.ms).sort((a, b) => a - b);
  const tokens = calls.reduce((a, c) => a + c.tokens, 0) / calls.length;
  const { with_thresholds_on_confidence_field: _same, ...rest } = summary(verdicts);
  return {
    requests: calls.length,
    questions_per_request: others + 1,
    seconds_median: Number(((ms[Math.floor(ms.length / 2)] ?? 0) / 1000).toFixed(2)),
    seconds_slowest: Number(((ms.at(-1) ?? 0) / 1000).toFixed(2)),
    input_tokens_per_request: Math.round(tokens),
    usd_per_request: Number((tokens * USD_PER_INPUT_TOKEN).toFixed(6)),
    ...rest,
  };
}

const runs: unknown[] = [];
for (let run = 0; run < RUNS; run++) {
  process.stderr.write(`run ${run + 1}/${RUNS}: worker\n`);
  const worker = await throughWorker(0);
  const workerAmongFour = await throughWorker(3);
  process.stderr.write(`run ${run + 1}/${RUNS}: single\n`);
  const single: { verdict: Verdict; gate: number; ms: number; tokens: number }[] = [];
  const PARALLEL = 6;
  for (let i = 0; i < CASES.length; i += PARALLEL) {
    single.push(...(await Promise.all(CASES.slice(i, i + PARALLEL).map(async (c, j) => {
      const r = await decide([text("developer", RULES), text("user", pairPrompt(c, i + j))], [
        { type: "choice", name: "relation", instructions: VERDICT, choices: CHOICES },
        { type: "predicate", name: "related", instructions: GATE },
      ]);
      return { verdict: toVerdict(c, r.answers.find((a) => a.name === "relation")), gate: r.answers.find((a) => a.name === "related")?.probability ?? 1, ms: r.ms, tokens: r.inputTokens };
    }))));
  }
  const ms = single.map((s) => s.ms).sort((a, b) => a - b);
  const gateOf = (kinds: string[]) => single.filter((s) => kinds.includes(s.verdict.truth)).map((s) => s.gate);
  const floor = Math.min(...gateOf(["same", "supersedes", "contradicts"]));

  process.stderr.write(`run ${run + 1}/${RUNS}: batch\n`);
  const batch = await decide([text("developer", `${RULES}\n\nEach question shows one new piece of knowledge and one existing item.`)], CASES.map((c, i) => ({
    type: "choice", name: `pair_${i}`, instructions: `${pairPrompt(c, i)}\n\n${VERDICT}`, choices: CHOICES,
  })));
  const batchVerdicts = CASES.map((c, i) => toVerdict(c, batch.answers.find((a) => a.name === `pair_${i}`)));

  runs.push({
    worker,
    worker_among_four: workerAmongFour,
    single: {
      requests: single.length,
      seconds_median: Number(((ms[Math.floor(ms.length / 2)] ?? 0) / 1000).toFixed(2)),
      seconds_slowest: Number(((ms.at(-1) ?? 0) / 1000).toFixed(2)),
      input_tokens_per_request: Math.round(single.reduce((a, s) => a + s.tokens, 0) / single.length),
      usd_per_request: Number(((single.reduce((a, s) => a + s.tokens, 0) / single.length) * USD_PER_INPUT_TOKEN).toFixed(6)),
      ...summary(single.map((s) => s.verdict)),
      gate: {
        unrelated_below_every_same_supersedes_contradicts: `${gateOf(["unrelated"]).filter((p) => p < floor).length}/${gateOf(["unrelated"]).length}`,
        margin: Number((floor - Math.max(...gateOf(["unrelated"]))).toFixed(3)),
        refines_lost: `${gateOf(["refines"]).filter((p) => p < floor).length}/${gateOf(["refines"]).length}`,
        probability_by_kind: Object.fromEntries(KINDS.map((k) => [k, gateOf([k]).sort((a, b) => a - b).map((p) => Number(p.toFixed(2)))])),
      },
    },
    batch: {
      requests: 1,
      questions: CASES.length,
      seconds: Number((batch.ms / 1000).toFixed(2)),
      input_tokens: batch.inputTokens,
      usd: Number((batch.inputTokens * USD_PER_INPUT_TOKEN).toFixed(6)),
      ...summary(batchVerdicts),
    },
  });
}

console.log(JSON.stringify({ model: MODEL, cases: CASES.length, runs }, null, 2));
