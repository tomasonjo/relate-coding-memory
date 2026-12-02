/**
 * Scores every pair with cheap signals that could decide, before any judge is
 * asked, that two items are unrelated.
 *
 *   node --env-file=.env eval/judge-bench/filters.ts [minilm] [embed-small] [predicate]
 *
 *  - minilm       cosine of the plugin's own local embeddings (all-MiniLM-L6-v2)
 *  - embed-small  cosine of OpenAI's text-embedding-3-small
 *  - predicate    OpenAI's Decisions API asked yes or no: are the two about the same question?
 *
 * A higher score means more related. Scores go to results/filters/<name>.json;
 * report.ts picks the bar on the tuning half and tests it on the holdout half.
 */
import fs from "node:fs";
import path from "node:path";
import { LocalEmbedder } from "../../src/embed/local.ts";
import { RELATION_RULES, relationIncoming, relationItem } from "../../src/extract/prompt.ts";
import { DECISIONS_PRICE, loadDataset, openai, OPENAI_PRICES, pairKey, RESULTS, toRelationInput } from "./lib.ts";
import type { FilterScores } from "./lib.ts";

const wanted = process.argv.slice(2).length > 0 ? process.argv.slice(2) : ["minilm", "embed-small", "predicate"];
const dataset = loadDataset();
const comparisons = dataset.comparisons.filter((c) => c.candidates.length > 0);
fs.mkdirSync(path.join(RESULTS, "filters"), { recursive: true });

function save(result: FilterScores): void {
  fs.writeFileSync(path.join(RESULTS, "filters", `${result.name}.json`), JSON.stringify(result, null, 1) + "\n");
  process.stderr.write(`${result.name}: ${Object.keys(result.scores).length} pairs, ${result.msPerComparison} ms and $${result.usdPerComparison.toFixed(7)} a comparison\n`);
}

function cosineOf(a: ArrayLike<number>, b: ArrayLike<number>): number {
  let sum = 0;
  let na = 0;
  let nb = 0;
  for (let i = 0; i < a.length; i++) {
    sum += (a[i] as number) * (b[i] as number);
    na += (a[i] as number) ** 2;
    nb += (b[i] as number) ** 2;
  }
  return sum / Math.sqrt(na * nb);
}

/** Cosine of the two statements, embedded by `embed`. */
async function cosine(name: string, embed: (texts: string[]) => Promise<ArrayLike<number>[]>, usdPerToken: number): Promise<void> {
  const texts = [...new Set(comparisons.flatMap((c) => [c.incoming.statement, ...c.candidates.map((k) => k.statement)]))];
  const started = Date.now();
  const vectors = new Map<string, ArrayLike<number>>();
  for (let i = 0; i < texts.length; i += 200) {
    const batch = texts.slice(i, i + 200);
    (await embed(batch)).forEach((v, j) => vectors.set(batch[j] as string, v));
  }
  const ms = Date.now() - started;
  const scores: Record<string, number> = {};
  for (const c of comparisons) {
    for (const k of c.candidates) {
      scores[pairKey(c.id, k.id)] = Number(cosineOf(vectors.get(c.incoming.statement) as ArrayLike<number>, vectors.get(k.statement) as ArrayLike<number>).toFixed(4));
    }
  }
  // A stored item is embedded once, when it is written, so a comparison only pays for the new statement.
  const tokens = texts.reduce((a, t) => a + t.length / 4, 0) / texts.length;
  save({ name, msPerComparison: Math.round(ms / texts.length), usdPerComparison: tokens * usdPerToken, scores });
}

if (wanted.includes("minilm")) {
  const embedder = new LocalEmbedder();
  await cosine("minilm", (texts) => embedder.embed(texts), 0);
}

if (wanted.includes("embed-small")) {
  const model = "text-embedding-3-small";
  const embed = async (texts: string[]) => ((await openai("embeddings", { model, input: texts })) as { data: { embedding: number[] }[] }).data.map((d) => d.embedding);
  await cosine("embed-small", embed, (OPENAI_PRICES[model]?.input ?? 0) / 1e6);
}

if (wanted.includes("predicate")) {
  const QUESTION = "Is the new knowledge about the same question as the existing item, so that it repeats, replaces, contradicts or adds detail to it? Answer no when they only share a file, a term or a topic.";
  const developer = RELATION_RULES + "\n\nEach question shows the new piece of knowledge and one existing item.";
  const scores: Record<string, number> = {};
  let ms = 0;
  let tokens = 0;
  let next = 0;
  const worker = async (): Promise<void> => {
    for (let i = next++; i < comparisons.length; i = next++) {
      const c = comparisons[i];
      if (!c) continue;
      const input = toRelationInput(c);
      const sameSession = new Set(input.sameSession ?? []);
      const incoming = relationIncoming(input.incoming);
      const started = Date.now();
      const answer = (await openai("decisions", {
        model: "gpt-6-luna",
        input: [{ role: "developer", content: [{ type: "input_text", text: developer }] }],
        questions: input.existing.map((k) => ({
          type: "predicate",
          name: "item_" + k.id,
          instructions: [...incoming, "", "Existing knowledge:", ...relationItem(k, sameSession.has(k.id)), "", QUESTION].join("\n"),
        })),
      })) as { answers: { name: string; probability?: number }[]; usage?: { input_tokens?: number } };
      ms += Date.now() - started;
      tokens += answer.usage?.input_tokens ?? 0;
      // A refusal or a missing answer keeps the pair: the judge is asked.
      for (const k of c.candidates) scores[pairKey(c.id, k.id)] = Number((answer.answers.find((a) => a.name === "item_" + k.id)?.probability ?? 1).toFixed(4));
    }
  };
  await Promise.all(Array.from({ length: 6 }, worker));
  save({ name: "predicate", msPerComparison: Math.round(ms / comparisons.length), usdPerComparison: ((tokens / comparisons.length) * DECISIONS_PRICE.input) / 1e6, scores });
}
process.exit(0);
