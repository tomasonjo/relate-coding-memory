// The relation eval with OpenAI models as the judge, and OpenAI embeddings as a gate.
//   node --env-file=.env eval/llm/relations-openai.ts [model ...]
//   node --env-file=.env eval/llm/relations-openai.ts --list      the models the key can use
//
// Same 43 hand-labelled pairs, the same prompt and output schema as the Haiku judge
// (eval/llm/relations.ts), and the worker's thresholds. One real API call per pair
// and model, and one embeddings call per embedding model. Needs OPENAI_API_KEY.
import type { RelationKind } from "../../src/core/capture.ts";
import { buildRelationPrompt, RELATION_SYSTEM_PROMPT } from "../../src/extract/prompt.ts";
import { parseRelations, RELATIONS_SCHEMA } from "../../src/extract/schema.ts";
import { effectiveRelation } from "../../src/pipeline/evolution.ts";
import { CASES } from "./relation-cases.ts";
import type { Case } from "./relation-cases.ts";

const key = process.env.OPENAI_API_KEY;
if (!key) throw new Error("OPENAI_API_KEY is not set. Run with: node --env-file=.env eval/llm/relations-openai.ts");
const args = process.argv.slice(2);
const JUDGES = args.filter((a) => !a.startsWith("--") && !a.startsWith("text-embedding"));
const EMBEDDERS = args.filter((a) => a.startsWith("text-embedding"));
const KINDS: RelationKind[] = ["same", "supersedes", "refines", "contradicts", "unrelated"];

async function openai(path: string, body?: object): Promise<Record<string, unknown>> {
  for (let attempt = 0; ; attempt++) {
    const response = await fetch(`https://api.openai.com/v1/${path}`, {
      method: body ? "POST" : "GET",
      headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    const json = (await response.json()) as Record<string, unknown>;
    if (response.ok) return json;
    if ((response.status === 429 || response.status >= 500) && attempt < 4) {
      await new Promise((r) => setTimeout(r, 1000 * 2 ** attempt));
      continue;
    }
    throw new Error(`${response.status}: ${(json.error as { message?: string } | undefined)?.message ?? "request failed"}`);
  }
}

if (args.includes("--list")) {
  const { data } = (await openai("models")) as { data: { id: string; created: number }[] };
  for (const m of data.sort((a, b) => b.created - a.created)) console.log(`${new Date(m.created * 1000).toISOString().slice(0, 10)} ${m.id}`);
  process.exit(0);
}

async function judge(model: string, c: Case, index: number) {
  const id = 100 + index;
  const prompt = buildRelationPrompt({
    ...(c.sameSession ? { sameSession: [id] } : {}),
    incoming: { kind: c.kind, statement: c.incoming, appliesTo: c.scope ? [c.scope] : [], ...(c.narrative ? { narrative: c.narrative } : {}), ...(c.request ? { request: c.request } : {}) },
    existing: [{ id, type: "knowledge", kind: c.kind, project: "shop", title: c.existing, narrative: "", facts: [], createdAt: Date.UTC(2026, 5, 1), statement: c.existing, status: "active", validFrom: Date.UTC(2026, 5, 1), seenCount: 1, lastSeen: Date.UTC(2026, 5, 1) }],
  });
  const started = Date.now();
  try {
    const answer = await openai("chat/completions", {
      model,
      messages: [{ role: "system", content: RELATION_SYSTEM_PROMPT }, { role: "user", content: prompt }],
      response_format: { type: "json_schema", json_schema: { name: "relations", strict: true, schema: RELATIONS_SCHEMA } },
    });
    const ms = Date.now() - started;
    const content = (answer.choices as { message: { content: string } }[])[0]?.message.content ?? "{}";
    const usage = (answer.usage ?? {}) as { prompt_tokens?: number; completion_tokens?: number; completion_tokens_details?: { reasoning_tokens?: number } };
    const [verdict] = parseRelations(JSON.parse(content), [id]);
    const raw = verdict?.relation ?? "unrelated";
    return {
      ...c, raw: raw as string, confidence: verdict?.confidence ?? 0, applied: effectiveRelation(raw, verdict?.confidence ?? 0, c.sameSession === true), reason: verdict?.reason ?? "",
      ms, input: usage.prompt_tokens ?? 0, output: usage.completion_tokens ?? 0, reasoning: usage.completion_tokens_details?.reasoning_tokens ?? 0,
    };
  } catch (err) {
    return { ...c, raw: "error", confidence: 0, applied: "unrelated" as RelationKind, reason: String(err).slice(0, 200), ms: Date.now() - started, input: 0, output: 0, reasoning: 0 };
  }
}

const report: Record<string, unknown> = { cases: CASES.length };
const PARALLEL = 6;
for (const model of JUDGES) {
  process.stderr.write(`${model}\n`);
  const results: Awaited<ReturnType<typeof judge>>[] = [];
  for (let i = 0; i < CASES.length; i += PARALLEL) results.push(...(await Promise.all(CASES.slice(i, i + PARALLEL).map((c, j) => judge(model, c, i + j)))));
  const count = (f: (r: (typeof results)[number]) => boolean) => results.filter(f).length;
  const sorted = results.map((r) => r.ms).sort((a, b) => a - b);
  const mean = (f: (r: (typeof results)[number]) => number) => Math.round(results.reduce((a, r) => a + f(r), 0) / results.length);
  report[model] = {
    errors: count((r) => r.raw === "error"),
    first_error: results.find((r) => r.raw === "error")?.reason,
    accuracy_after_thresholds: `${count((r) => r.applied === r.truth)}/${results.length}`,
    accuracy_top_answer: `${count((r) => r.raw === r.truth)}/${results.length}`,
    // The costly mistakes: dropping a new item as a repeat, or retiring an item that still holds.
    wrongly_dropped: count((r) => r.applied === "same" && r.truth !== "same"),
    wrongly_retired: count((r) => r.applied === "supersedes" && r.truth !== "supersedes"),
    same_found: `${count((r) => r.applied === "same" && r.truth === "same")}/${count((r) => r.truth === "same")}`,
    supersedes_found: `${count((r) => r.applied === "supersedes" && r.truth === "supersedes")}/${count((r) => r.truth === "supersedes")}`,
    seconds_median: Number(((sorted[Math.floor(sorted.length / 2)] ?? 0) / 1000).toFixed(1)),
    seconds_slowest: Number(((sorted.at(-1) ?? 0) / 1000).toFixed(1)),
    tokens_mean: { input: mean((r) => r.input), output: mean((r) => r.output), of_which_reasoning: mean((r) => r.reasoning) },
    confusion_truth_then_applied: Object.fromEntries(KINDS.map((t) => [t, Object.fromEntries(KINDS.map((p) => [p, count((r) => r.truth === t && r.applied === p)]).filter(([, n]) => n !== 0))])),
    verdicts: results.map((r) => ({ truth: r.truth, raw: r.raw, confidence: r.confidence })),
    mistakes: results.filter((r) => r.applied !== r.truth).map((r) => ({ truth: r.truth, raw: r.raw, confidence: r.confidence, applied: r.applied, existing: r.existing.slice(0, 90), incoming: r.incoming.slice(0, 90) })),
  };
}

// As a gate: the cosine of the two statements, by kind. A gate skips the judge below a bar.
for (const model of EMBEDDERS) {
  process.stderr.write(`${model}\n`);
  try {
    const { data } = (await openai("embeddings", { model, input: CASES.flatMap((c) => [c.existing, c.incoming]) })) as { data: { embedding: number[] }[] };
    const cosine = CASES.map((_, i) => {
      const a = data[2 * i]?.embedding ?? [];
      const b = data[2 * i + 1]?.embedding ?? [];
      let dot = 0, na = 0, nb = 0;
      for (let k = 0; k < a.length; k++) { dot += (a[k] as number) * (b[k] as number); na += (a[k] as number) ** 2; nb += (b[k] as number) ** 2; }
      return dot / Math.sqrt(na * nb);
    });
    const of = (kinds: string[]) => CASES.map((c, i) => ({ truth: c.truth as string, score: cosine[i] as number })).filter((r) => kinds.includes(r.truth)).map((r) => r.score);
    const floor = Math.min(...of(["same", "supersedes", "contradicts"]));
    report[model] = {
      cosine_by_kind: Object.fromEntries(KINDS.map((k) => [k, of([k]).sort((a, b) => a - b).map((s) => Number(s.toFixed(2)))])),
      unrelated_below_every_same_supersedes_contradicts: `${of(["unrelated"]).filter((s) => s < floor).length}/${of(["unrelated"]).length}`,
      margin: Number((floor - Math.max(...of(["unrelated"]))).toFixed(3)),
      refines_lost: `${of(["refines"]).filter((s) => s < floor).length}/${of(["refines"]).length}`,
    };
  } catch (err) {
    report[model] = { error: String(err).slice(0, 200) };
  }
}

console.log(JSON.stringify(report, null, 2));
