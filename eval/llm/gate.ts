// Could a local model stand in for some or all of the Haiku relation verdicts?
//   node eval/llm/gate.ts                 every model below
//   node eval/llm/gate.ts embed rerank    only those groups (embed, nli, rerank, llm)
//
// Runs local models over the hand-labelled pairs of the relation eval. No LLM API
// calls; each model is downloaded from the Hugging Face hub once (the two largest
// are about 1 GB each).
//
// Two questions:
//  - As a gate: a gate skips the Haiku call for a pair it finds unrelated. The mistake
//    that matters is skipping a pair of another kind, so the report says how many of
//    the unrelated pairs score below every pair that must not be skipped.
//  - As the judge (small generative models only): the five-way verdict itself, scored
//    like eval/llm/relations.ts.
import type { RelationKind } from "../../src/core/capture.ts";
import { buildRelationPrompt, RELATION_SYSTEM_PROMPT } from "../../src/extract/prompt.ts";
import { effectiveRelation } from "../../src/pipeline/evolution.ts";
import { CASES } from "./relation-cases.ts";

const EMBEDDERS: { model: string; pooling: "mean" | "cls" }[] = [
  { model: "Xenova/all-MiniLM-L6-v2", pooling: "mean" }, // what the plugin uses
  { model: "Xenova/gte-small", pooling: "mean" },
  { model: "Xenova/bge-small-en-v1.5", pooling: "cls" },
  { model: "Snowflake/snowflake-arctic-embed-s", pooling: "cls" },
  { model: "Xenova/all-mpnet-base-v2", pooling: "mean" },
  { model: "Xenova/bge-base-en-v1.5", pooling: "cls" },
];
const NLI = ["Xenova/nli-deberta-v3-xsmall", "Xenova/nli-deberta-v3-small"];
const RERANKERS = ["Xenova/ms-marco-MiniLM-L-6-v2", "mixedbread-ai/mxbai-rerank-xsmall-v1", "jinaai/jina-reranker-v1-turbo-en", "Xenova/bge-reranker-base"];
const LLMS = ["onnx-community/Qwen2.5-0.5B-Instruct", "onnx-community/Qwen2.5-1.5B-Instruct", "HuggingFaceTB/SmolLM2-1.7B-Instruct"];

const KINDS: RelationKind[] = ["same", "supersedes", "refines", "contradicts", "unrelated"];
const groups = new Set(process.argv.slice(2));
const wanted = (group: string) => groups.size === 0 || groups.has(group);
const hub = await import("@huggingface/transformers");

function softmax(logits: number[]): number[] {
  const max = Math.max(...logits);
  const exps = logits.map((l) => Math.exp(l - max));
  const sum = exps.reduce((a, b) => a + b, 0);
  return exps.map((e) => e / sum);
}

/** For a score where higher means "more related": how many unrelated pairs fall below every pair of the protected kinds, and by how much. */
function floorGate(score: number[], protect: readonly string[]) {
  const scored = CASES.map((c, i) => ({ truth: c.truth, score: score[i] as number }));
  const kept = scored.filter((r) => protect.includes(r.truth)).sort((a, b) => a.score - b.score);
  const unrelated = scored.filter((r) => r.truth === "unrelated");
  const floor = kept[0]?.score ?? 0;
  const ceiling = Math.max(...unrelated.map((u) => u.score));
  return {
    skipped: unrelated.filter((u) => u.score < floor).length,
    of: unrelated.length,
    // Positive: every unrelated pair is below every protected one, with this much room.
    margin: Number((floor - ceiling).toFixed(3)),
    lowest_protected: kept.slice(0, 2).map((r) => `${r.truth} ${r.score.toFixed(3)}`),
    highest_unrelated: Number(ceiling.toFixed(3)),
  };
}

function gate(score: number[]) {
  const refines = CASES.map((c, i) => ({ truth: c.truth, score: score[i] as number })).filter((r) => r.truth === "refines");
  const strict = floorGate(score, ["same", "supersedes", "contradicts"]);
  const floor = Math.min(...CASES.map((c, i) => (["same", "supersedes", "contradicts"].includes(c.truth) ? (score[i] as number) : Infinity)));
  return {
    // Every kind of link kept.
    protecting_all: floorGate(score, ["same", "supersedes", "refines", "contradicts"]),
    // REFINES given up: the kinds that change what the agent is shown are kept.
    protecting_same_supersedes_contradicts: { ...strict, refines_lost: `${refines.filter((r) => r.score < floor).length}/${refines.length}` },
  };
}

async function embedGate(model: string, pooling: "mean" | "cls") {
  const extractor = (await hub.pipeline("feature-extraction", model, { dtype: "q8" })) as unknown as (texts: string[], options: object) => Promise<{ data: Float32Array; dims: number[] }>;
  const started = Date.now();
  const output = await extractor(CASES.flatMap((c) => [c.existing, c.incoming]), { pooling, normalize: true });
  const width = output.dims[1] as number;
  const cosine = CASES.map((_, i) => {
    let dot = 0;
    for (let k = 0; k < width; k++) dot += (output.data[2 * i * width + k] as number) * (output.data[(2 * i + 1) * width + k] as number);
    return dot;
  });
  return { ms_per_pair: Math.round((Date.now() - started) / CASES.length), ...gate(cosine) };
}

/** A sequence-classification model over a pair of texts; returns the raw logits. */
async function pairClassifier(model: string) {
  const tokenizer = await hub.AutoTokenizer.from_pretrained(model);
  const classifier = await hub.AutoModelForSequenceClassification.from_pretrained(model, { dtype: "q8" });
  const labels = (classifier.config as unknown as { id2label?: Record<string, string> }).id2label ?? {};
  const run = async (a: string, b: string): Promise<number[]> => {
    const { logits } = await classifier(tokenizer(a, { text_pair: b, truncation: true }));
    return Array.from(logits.data as Float32Array);
  };
  return { run, labels };
}

async function nliGate(model: string) {
  const { run, labels } = await pairClassifier(model);
  const neutral = Object.entries(labels).find(([, l]) => l.toLowerCase() === "neutral")?.[0];
  if (neutral === undefined) throw new Error("no neutral label");
  const started = Date.now();
  const score: number[] = [];
  for (const c of CASES) {
    const forward = softmax(await run(c.existing, c.incoming))[Number(neutral)] as number;
    const backward = softmax(await run(c.incoming, c.existing))[Number(neutral)] as number;
    // Related-ness: how far the more decided direction is from "neutral".
    score.push(Math.max(1 - forward, 1 - backward));
  }
  return { ms_per_pair: Math.round((Date.now() - started) / CASES.length), ...gate(score) };
}

async function rerankGate(model: string) {
  const { run } = await pairClassifier(model);
  const started = Date.now();
  const score: number[] = [];
  for (const c of CASES) {
    // A reranker scores a passage for a query; the pair has no such order, so take the better direction.
    const forward = (await run(c.existing, c.incoming))[0] as number;
    const backward = (await run(c.incoming, c.existing))[0] as number;
    score.push(1 / (1 + Math.exp(-Math.max(forward, backward))));
  }
  return { ms_per_pair: Math.round((Date.now() - started) / CASES.length), ...gate(score) };
}

const GATE_SYSTEM = "You compare two notes about a software project. Answer with one word: yes or no.";
const gateQuestion = (existing: string, incoming: string) =>
  `Note A: ${existing}\nNote B: ${incoming}\n\nIs note B about the same question as note A, so that it repeats, replaces, contradicts or adds detail to note A? Answer no when they only share a file, a term or a topic.`;
const JUDGE_SYSTEM = `${RELATION_SYSTEM_PROMPT.slice(0, RELATION_SYSTEM_PROMPT.lastIndexOf("\n\nGive a confidence"))}\n\nAnswer with one word: same, supersedes, refines, contradicts or unrelated.`;

async function llm(model: string) {
  const tokenizer = await hub.AutoTokenizer.from_pretrained(model);
  const lm = await hub.AutoModelForCausalLM.from_pretrained(model, { dtype: "q4" });
  /** Probability of each option as the model's next word, over the options only. */
  const choose = async (system: string, user: string, options: string[]): Promise<number[]> => {
    const first = options.map((o) => (tokenizer.encode(o, { add_special_tokens: false }) as number[])[0] as number);
    if (new Set(first).size !== options.length) throw new Error(`options share a first token: ${options.join(", ")}`);
    const inputs = tokenizer.apply_chat_template([{ role: "system", content: system }, { role: "user", content: user }], { add_generation_prompt: true, return_dict: true }) as Record<string, unknown>;
    let captured: Float32Array | undefined;
    const capture = Object.assign(
      (_ids: unknown, logits: { data: Float32Array }) => {
        captured ??= Float32Array.from(logits.data);
        return logits;
      },
      { _call: (_ids: unknown, logits: { data: Float32Array }) => logits },
    );
    await (lm as unknown as { generate: (o: object) => Promise<unknown> }).generate({ ...inputs, max_new_tokens: 1, do_sample: false, logits_processor: [capture] });
    if (!captured) throw new Error("no logits captured");
    const logits = captured;
    return softmax(first.map((id) => logits[id] as number));
  };

  let started = Date.now();
  const score: number[] = [];
  for (const c of CASES) score.push((await choose(GATE_SYSTEM, gateQuestion(c.existing, c.incoming), ["yes", "no"]))[0] as number);
  const gateMs = Math.round((Date.now() - started) / CASES.length);

  started = Date.now();
  const verdicts: { truth: RelationKind; raw: RelationKind; confidence: number; applied: RelationKind }[] = [];
  for (const [i, c] of CASES.entries()) {
    const id = 100 + i;
    const prompt = buildRelationPrompt({
      ...(c.sameSession ? { sameSession: [id] } : {}),
      incoming: { kind: c.kind, statement: c.incoming, appliesTo: c.scope ? [c.scope] : [], ...(c.narrative ? { narrative: c.narrative } : {}), ...(c.request ? { request: c.request } : {}) },
      existing: [{ id, type: "knowledge", kind: c.kind, project: "shop", title: c.existing, narrative: "", facts: [], createdAt: Date.UTC(2026, 5, 1), statement: c.existing, status: "active", validFrom: Date.UTC(2026, 5, 1), seenCount: 1, lastSeen: Date.UTC(2026, 5, 1) }],
    });
    const p = await choose(JUDGE_SYSTEM, prompt, KINDS);
    const best = p.indexOf(Math.max(...p));
    const raw = KINDS[best] as RelationKind;
    verdicts.push({ truth: c.truth, raw, confidence: p[best] as number, applied: effectiveRelation(raw, p[best] as number, c.sameSession === true) });
  }
  const count = (f: (v: (typeof verdicts)[number]) => boolean) => verdicts.filter(f).length;
  return {
    as_gate: { ms_per_pair: gateMs, ...gate(score) },
    as_judge: {
      ms_per_pair: Math.round((Date.now() - started) / CASES.length),
      correct_top_answer: `${count((v) => v.raw === v.truth)}/${CASES.length}`,
      // With the worker's thresholds, taking the answer's probability as its confidence.
      correct_after_thresholds: `${count((v) => v.applied === v.truth)}/${CASES.length}`,
      wrongly_dropped: count((v) => v.applied === "same" && v.truth !== "same"),
      wrongly_retired: count((v) => v.applied === "supersedes" && v.truth !== "supersedes"),
      supersedes_found: `${count((v) => v.applied === "supersedes" && v.truth === "supersedes")}/${count((v) => v.truth === "supersedes")}`,
      top_answer_by_truth: Object.fromEntries(KINDS.map((t) => [t, Object.fromEntries(KINDS.map((p) => [p, count((v) => v.truth === t && v.raw === p)]).filter(([, n]) => n !== 0))])),
    },
  };
}

const report: Record<string, unknown> = { cases: CASES.length, kinds: Object.fromEntries(KINDS.map((k) => [k, CASES.filter((c) => c.truth === k).length])) };
async function measure(group: string, model: string, run: () => Promise<unknown>) {
  if (!wanted(group)) return;
  process.stderr.write(`${group} ${model}\n`);
  try {
    report[`${group}: ${model}`] = await run();
  } catch (err) {
    report[`${group}: ${model}`] = { error: String(err).slice(0, 300) };
  }
}
for (const e of EMBEDDERS) await measure("embed", e.model, () => embedGate(e.model, e.pooling));
for (const m of NLI) await measure("nli", m, () => nliGate(m));
for (const m of RERANKERS) await measure("rerank", m, () => rerankGate(m));
for (const m of LLMS) await measure("llm", m, () => llm(m));

console.log(JSON.stringify(report, null, 2));
process.exit(0);
