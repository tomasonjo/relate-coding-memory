// Shared by the judge benchmark's scripts: the dataset, the judges, prices and scoring.
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { query } from "@anthropic-ai/claude-agent-sdk";
import { EXTRACTOR_ENV } from "../../src/config.ts";
import type { KnowledgeRelation, RelationInput, RelationKind } from "../../src/core/capture.ts";
import type { KnowledgeKind, KnowledgeMemory } from "../../src/core/types.ts";
import { AgentSdkExtractor } from "../../src/extract/agent-sdk.ts";
import { DecisionsJudge } from "../../src/extract/decisions.ts";
import { buildRelationBatchPrompt, buildRelationPrompt, RELATION_BATCH_SYSTEM_PROMPT, RELATION_RULES, RELATION_SYSTEM_PROMPT, relationIncoming, relationItem } from "../../src/extract/prompt.ts";
import { parseRelations, parseRelationsBatch, RELATIONS_BATCH_SCHEMA, RELATIONS_SCHEMA } from "../../src/extract/schema.ts";
import { effectiveRelation } from "../../src/pipeline/evolution.ts";
import type { ConfidenceBars } from "../../src/pipeline/evolution.ts";

export const HERE = path.dirname(fileURLToPath(import.meta.url));
export const DATASET = path.join(HERE, "data/dataset.json");
/** Comparisons written by construct.ts, one per line, kept apart so build.ts cannot overwrite them. */
export const CONSTRUCTED = path.join(HERE, "data/constructed.jsonl");
export const RESULTS = path.join(HERE, "results");
/** Which comparisons came out of the same extraction batch; written by batches.ts. */
export const BATCHES = path.join(HERE, "data/batches.json");
export const KINDS: RelationKind[] = ["same", "supersedes", "refines", "contradicts", "unrelated"];

export interface Candidate {
  id: number;
  kind: string;
  statement: string;
  rationale?: string;
  createdAt: number;
  sameSession: boolean;
  via: "scope" | "search" | "hand";
  /** Hand-written pairs carry their label. Collected pairs are labelled by the reference judges. */
  truth?: RelationKind;
}

/** One new knowledge item and everything it was compared with: the unit a judge is called on. */
export interface BenchComparison {
  id: string;
  source: "replay" | "hand" | "constructed";
  /** `hand` pairs are the 43 the prompt and thresholds were tuned on. Replayed sessions are split by task. */
  split: "tuning" | "holdout" | "hand" | "constructed";
  repo?: string;
  task?: string;
  /** Set by construct.ts: the new item was written to stand in `relation` to the candidate `target`. */
  constructed?: { target: number; relation: RelationKind; mode: "same-session" | "earlier-session"; generator: string; base: string };
  incoming: RelationInput["incoming"];
  candidates: Candidate[];
}

export interface Dataset {
  built: string;
  note: string;
  sessions: { task: string; repo: string; split: string; toolCalls: number; comparisons: number; pairs: number }[];
  comparisons: BenchComparison[];
}

/**
 * One extraction batch of a replayed session: the stretch of tool calls one extraction call read.
 * Its new knowledge items were compared with the store one after the other, a judge call each.
 */
export interface Batch {
  id: string;
  repo: string;
  task: string;
  /** Place of the batch in its session, from 0. */
  n: number;
  /** Tool calls in the batch, and memories it produced (events and knowledge). */
  events: number;
  memories: number;
  /** When the batch before it in the store finished: an existing item created after this was written by this batch. */
  since: number;
  /** Ids of the batch's comparisons in the dataset, in the order they were made. */
  comparisons: string[];
}

export function loadBatches(): Batch[] {
  if (!fs.existsSync(BATCHES)) throw new Error("data/batches.json is missing. Write it with: node eval/judge-bench/batches.ts --work <dir>");
  return JSON.parse(fs.readFileSync(BATCHES, "utf8")) as Batch[];
}

export function loadDataset(): Dataset {
  const dataset = JSON.parse(fs.readFileSync(DATASET, "utf8")) as Dataset;
  if (fs.existsSync(CONSTRUCTED)) dataset.comparisons.push(...readJsonl<BenchComparison>(CONSTRUCTED));
  return dataset;
}

export const pairKey = (comparison: string, candidate: number): string => `${comparison}/${candidate}`;

export function toRelationInput(c: BenchComparison): RelationInput {
  const sameSession = c.candidates.filter((k) => k.sameSession).map((k) => k.id);
  return {
    ...(sameSession.length > 0 ? { sameSession } : {}),
    incoming: c.incoming,
    existing: c.candidates.map(
      (k): KnowledgeMemory => ({
        id: k.id, type: "knowledge", kind: k.kind as KnowledgeKind, project: "bench", title: k.statement, narrative: "", facts: [], createdAt: k.createdAt,
        statement: k.statement, ...(k.rationale !== undefined ? { rationale: k.rationale } : {}), status: "active", validFrom: k.createdAt, seenCount: 1, lastSeen: k.createdAt,
      }),
    ),
  };
}

// --- prices ---------------------------------------------------------------

/** USD per million tokens, standard tier, from https://developers.openai.com/api/docs/pricing on 2026-12-01. */
export const OPENAI_PRICES: Record<string, { input: number; output: number }> = {
  "gpt-6.2-astra": { input: 8, output: 40 },
  "gpt-6.2-sol": { input: 2, output: 10 },
  "gpt-6.1-terra": { input: 1, output: 5 },
  "gpt-6-luna": { input: 0.1, output: 0.5 },
  "gpt-5.6-luna": { input: 0.2, output: 1.2 },
  "gpt-5.4-mini": { input: 0.75, output: 4.5 },
  "gpt-5.4-nano": { input: 0.2, output: 1.25 },
  "gpt-4.1-mini": { input: 0.4, output: 1.6 },
  "text-embedding-3-small": { input: 0.02, output: 0 },
};
/** The Decisions endpoint charges input only (its guide, same date). */
export const DECISIONS_PRICE = { input: 0.1, output: 0 };

// --- judges ---------------------------------------------------------------

export interface JudgeAnswer {
  comparison: string;
  ms: number;
  inputTokens?: number;
  outputTokens?: number;
  usd?: number;
  verdicts: { id: number; relation: RelationKind; confidence: number }[];
  error?: string;
}

export interface Judge {
  name: string;
  /** How many requests may run at once. The Agent SDK starts a process per call. */
  parallel: number;
  ask(input: RelationInput): Promise<Omit<JudgeAnswer, "comparison" | "ms">>;
}

const slim = (relations: KnowledgeRelation[]) => relations.map((r) => ({ id: r.id, relation: r.relation, confidence: r.confidence }));

function openaiKey(): string {
  const key = process.env.OPENAI_API_KEY;
  if (!key) throw new Error("OPENAI_API_KEY is not set. Run with: node --env-file=.env ...");
  return key;
}

export async function openai(pathname: string, body: object): Promise<Record<string, unknown>> {
  for (let attempt = 0; ; attempt++) {
    const response = await fetch(`https://api.openai.com/v1/${pathname}`, {
      method: "POST",
      headers: { Authorization: `Bearer ${openaiKey()}`, "Content-Type": "application/json" },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(180_000),
    });
    const json = (await response.json()) as Record<string, unknown>;
    if (response.ok) return json;
    if ((response.status === 429 || response.status >= 500) && attempt < 5) {
      await new Promise((r) => setTimeout(r, 1000 * 2 ** attempt));
      continue;
    }
    throw new Error(`${response.status}: ${(json.error as { message?: string } | undefined)?.message ?? "request failed"}`);
  }
}

/**
 * One completion with a JSON schema for the answer, from `sdk:<claude model>` (the Agent SDK, isolated
 * as the worker's extractor is, src/extract/agent-sdk.ts) or `chat:<openai model>` (chat completions).
 * For the measurements whose prompt is not the worker's relation prompt.
 */
export async function complete(model: string, system: string, user: string, schema: object, schemaName = "answer"): Promise<{ output: unknown; usd: number }> {
  const [route, id] = [model.slice(0, model.indexOf(":")), model.slice(model.indexOf(":") + 1)];
  if (route === "chat") {
    const price = OPENAI_PRICES[id];
    if (!price) throw new Error(`No price recorded for ${id}; add it to OPENAI_PRICES.`);
    const answer = await openai("chat/completions", {
      model: id,
      messages: [{ role: "system", content: system }, { role: "user", content: user }],
      response_format: { type: "json_schema", json_schema: { name: schemaName, strict: true, schema } },
    });
    const usage = (answer.usage ?? {}) as { prompt_tokens?: number; completion_tokens?: number };
    const content = (answer.choices as { message: { content: string } }[])[0]?.message.content ?? "{}";
    return { output: JSON.parse(content), usd: ((usage.prompt_tokens ?? 0) * price.input + (usage.completion_tokens ?? 0) * price.output) / 1e6 };
  }
  if (route !== "sdk") throw new Error(`Unknown model "${model}". Use sdk:<claude model> or chat:<openai model>.`);
  const abort = new AbortController();
  const timer = setTimeout(() => abort.abort(), 240_000);
  try {
    const run = query({
      prompt: user,
      options: {
        model: id, systemPrompt: system, outputFormat: { type: "json_schema", schema: schema as Record<string, unknown> },
        tools: [], settingSources: [], strictMcpConfig: true, persistSession: false, maxTurns: 4, cwd: os.tmpdir(),
        env: { ...process.env, [EXTRACTOR_ENV]: "1" }, abortController: abort,
      },
    });
    for await (const message of run) {
      if (message.type !== "result") continue;
      if (message.subtype !== "success" || message.is_error || message.structured_output === undefined) throw new Error(`call failed: ${message.subtype}`);
      return { output: message.structured_output, usd: message.total_cost_usd };
    }
    throw new Error("call ended without a result");
  } finally {
    clearTimeout(timer);
  }
}

/** The worker's relation prompt with the confidence left out: the judge names a relation and that is the answer. */
export const NO_CONFIDENCE_SYSTEM_PROMPT = `${RELATION_RULES}\n\nGive one sentence of reason for each. Return one entry per existing item, using its id.`;

const { confidence: _confidence, ...NO_CONFIDENCE_PROPERTIES } = RELATIONS_SCHEMA.properties.relations.items.properties;
export const NO_CONFIDENCE_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["relations"],
  properties: {
    relations: {
      type: "array",
      items: { type: "object", additionalProperties: false, required: ["id", "relation", "reason"], properties: NO_CONFIDENCE_PROPERTIES },
    },
  },
};

/**
 * `noconf:<sdk:… or chat:…>`  the same prompt and schema without a confidence (NO_CONFIDENCE_SYSTEM_PROMPT)
 * `sdk:<model>`   a Claude model through the Agent SDK, as the worker calls its judge by default
 * `chat:<model>`  an OpenAI model through chat completions, same prompt and output schema
 * `decisions`     the worker's optional judge: OpenAI's Decisions API with gpt-6-luna
 * `s1:<model>@<port>`   an open decision model behind a local `/v1/systemone` server (Ollama on 11434,
 *                 `laya.serve` on 8000): the new item is the state, each existing item a choice question
 * `s1p:<model>@<port>`  the same model, with each question carrying the whole pair, as `decisions` asks
 */
export function makeJudge(name: string): Judge {
  if (name === "decisions") {
    return {
      name,
      parallel: 6,
      async ask(input) {
        let inputTokens = 0;
        const judge = new DecisionsJudge({ apiKey: openaiKey(), timeoutMs: 60_000, log: (_m, d) => (inputTokens = Number((d as { input_tokens?: number }).input_tokens ?? 0)) });
        const verdicts = slim(await judge.relateKnowledge(input));
        return { verdicts, inputTokens, outputTokens: 0, usd: (inputTokens * DECISIONS_PRICE.input) / 1e6 };
      },
    };
  }
  if (name.startsWith("s1:") || name.startsWith("s1p:") || name.startsWith("s1s:")) return systemOneJudge(name);
  if (name.startsWith("noconf:")) {
    const inner = name.slice("noconf:".length);
    return {
      name,
      parallel: inner.startsWith("sdk:") ? 4 : 6,
      async ask(input) {
        const { output, usd } = await complete(inner, NO_CONFIDENCE_SYSTEM_PROMPT, buildRelationPrompt(input), NO_CONFIDENCE_SCHEMA, "relations");
        // A verdict given without a confidence is acted on as it stands, so it is saved as fully sure.
        return { verdicts: slim(parseRelations(output, input.existing.map((k) => k.id))).map((v) => ({ ...v, confidence: 1 })), usd };
      },
    };
  }
  const [route, model] = name.split(":");
  if (route === "sdk" && model) {
    return {
      name,
      parallel: 4,
      async ask(input) {
        let usd: number | undefined;
        const extractor = new AgentSdkExtractor({ model, timeoutMs: 180_000, log: (_m, d) => (usd = (d as { cost_usd?: number }).cost_usd) });
        const verdicts = slim(await extractor.relateKnowledge(input));
        return { verdicts, ...(usd !== undefined ? { usd } : {}) };
      },
    };
  }
  if (route === "chat" && model) {
    const price = OPENAI_PRICES[model];
    if (!price) throw new Error(`No price recorded for ${model}; add it to OPENAI_PRICES.`);
    return {
      name,
      parallel: 6,
      async ask(input) {
        const answer = await openai("chat/completions", {
          model,
          messages: [{ role: "system", content: RELATION_SYSTEM_PROMPT }, { role: "user", content: buildRelationPrompt(input) }],
          response_format: { type: "json_schema", json_schema: { name: "relations", strict: true, schema: RELATIONS_SCHEMA } },
        });
        const content = (answer.choices as { message: { content: string } }[])[0]?.message.content ?? "{}";
        const usage = (answer.usage ?? {}) as { prompt_tokens?: number; completion_tokens?: number };
        const inputTokens = usage.prompt_tokens ?? 0;
        const outputTokens = usage.completion_tokens ?? 0;
        return { verdicts: slim(parseRelations(JSON.parse(content), input.existing.map((k) => k.id))), inputTokens, outputTokens, usd: (inputTokens * price.input + outputTokens * price.output) / 1e6 };
      },
    };
  }
  throw new Error(`Unknown judge "${name}". Use sdk:<claude model>, chat:<openai model>, decisions or s1:<local model>[@port].`);
}

const S1_CRITERIA: Record<RelationKind, string> = {
  same: "The new one says what the existing one already says, or only a part of it. Nothing added.",
  supersedes: "The new one replaces the existing one: same question, both cannot hold, and the new one is the later state after a deliberate change.",
  refines: "The new one adds detail, a condition or an exception. Both still hold.",
  contradicts: "They conflict, but nothing shows the new one is a deliberate change.",
  unrelated: "About different things, even if they mention the same file or term.",
};
const S1_QUESTION = "How does the existing item stand now that the new knowledge exists?";

// For models that read about 500 tokens: the two statements and answers of one line each.
const S1_SHORT_CRITERIA: Record<RelationKind, string> = {
  same: "The new one repeats the existing one and adds nothing.",
  supersedes: "The new one replaces the existing one. Both cannot hold.",
  refines: "The new one adds detail to the existing one. Both hold.",
  contradicts: "They conflict, and it is not clear which holds.",
  unrelated: "They are about different things.",
};
const S1_SHORT_QUESTION = "How does the new knowledge relate to the existing knowledge?";
const clip = (text: string, max: number) => (text.length > max ? `${text.slice(0, max)}…` : text);

/**
 * A decision model behind the `/v1/systemone` wire format TypeSafe's Jev introduced: a state,
 * named questions with fixed answers, and a probability for every answer back. The probability
 * of the chosen relation is the confidence, as for `decisions`. Local, so no cost is recorded.
 *
 * `s1:` sends the rules and the new item as the state and one question per existing item.
 * `s1p:` puts the whole pair in each question. `s1s:` is for models with a window of about 500
 * tokens: one request per pair, with only the two statements and one-line answers.
 */
function systemOneJudge(name: string): Judge {
  const pairInQuestion = name.startsWith("s1p:");
  const short = name.startsWith("s1s:");
  const rest = name.slice(name.indexOf(":") + 1);
  const at = rest.lastIndexOf("@");
  const model = at < 0 ? rest : rest.slice(0, at);
  const port = at < 0 ? "11434" : rest.slice(at + 1);
  type Answer = { choice?: string; probabilities?: Record<string, number> };
  const post = async (request: object): Promise<Record<string, Answer | undefined>> => {
    const response = await fetch(`http://localhost:${port}/v1/systemone`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(request),
      signal: AbortSignal.timeout(300_000),
    });
    const body = (await response.json()) as { answers?: Record<string, Answer>; error?: unknown };
    if (!response.ok || !body.answers) throw new Error(`${response.status}: ${JSON.stringify(body.error ?? body).slice(0, 200)}`);
    return body.answers;
  };
  const verdictOf = (id: number, answer: Answer | undefined): JudgeAnswer["verdicts"][number] | undefined => {
    const relation = KINDS.find((kind) => kind === answer?.choice);
    if (!answer || !relation) return undefined;
    const probability = answer.probabilities?.[relation];
    return { id, relation, confidence: typeof probability === "number" && Number.isFinite(probability) ? Math.min(1, Math.max(0, probability)) : 0 };
  };
  return {
    name,
    // One at a time: these run on this machine, and seconds a request are part of what is measured.
    parallel: 1,
    async ask(input) {
      const sameSession = new Set(input.sameSession ?? []);
      if (short) {
        const verdicts: JudgeAnswer["verdicts"] = [];
        for (const k of input.existing) {
          const state = {
            new_knowledge: clip(input.incoming.statement, 500),
            existing_knowledge: clip(k.statement, 500),
            existing_recorded: sameSession.has(k.id) ? "earlier in the same session" : "in an earlier session",
          };
          const answers = await post({ model, state, questions: { relation: { type: "choice", instructions: S1_SHORT_QUESTION, criteria: S1_SHORT_CRITERIA } } });
          const verdict = verdictOf(k.id, answers.relation);
          if (verdict) verdicts.push(verdict);
        }
        return { verdicts, usd: 0 };
      }
      const incoming = relationIncoming(input.incoming).join("\n");
      const questions = Object.fromEntries(
        input.existing.map((k) => {
          const item = relationItem(k, sameSession.has(k.id)).join("\n");
          const instructions = pairInQuestion ? `${incoming}\n\nExisting knowledge:\n${item}\n\n${S1_QUESTION}` : `Existing knowledge:\n${item}\n\n${S1_QUESTION}`;
          return [`item_${k.id}`, { type: "choice", instructions, criteria: S1_CRITERIA }];
        }),
      );
      const state = pairInQuestion ? { guidance: RELATION_RULES } : { guidance: RELATION_RULES, new_knowledge: incoming };
      const answers = await post({ model, state, questions });
      const verdicts: JudgeAnswer["verdicts"] = [];
      for (const k of input.existing) {
        const verdict = verdictOf(k.id, answers[`item_${k.id}`]);
        if (verdict) verdicts.push(verdict);
      }
      return { verdicts, usd: 0 };
    },
  };
}

// --- one judge call for a whole extraction batch (batch.ts) ---------------------------------

/** The batched judge's prompt and answer format are the worker's (src/extract). */
export const BATCH_SYSTEM_PROMPT = RELATION_BATCH_SYSTEM_PROMPT;
export const BATCH_SCHEMA = RELATIONS_BATCH_SCHEMA;

/** The batched judge without a confidence, as NO_CONFIDENCE_SYSTEM_PROMPT is to the worker's prompt. */
export const BATCH_NO_CONFIDENCE_SYSTEM_PROMPT = BATCH_SYSTEM_PROMPT.replace("Give a confidence from 0 to 1 and one sentence of reason for each.", "Give one sentence of reason for each.");

const { confidence: _batchConfidence, ...BATCH_NO_CONFIDENCE_PROPERTIES } = BATCH_SCHEMA.properties.verdicts.items.properties;
export const BATCH_NO_CONFIDENCE_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["verdicts"],
  properties: {
    verdicts: {
      type: "array",
      items: { type: "object", additionalProperties: false, required: ["new", "id", "relation", "reason"], properties: BATCH_NO_CONFIDENCE_PROPERTIES },
    },
  },
};

export const buildBatchPrompt = (members: BenchComparison[]): string => buildRelationBatchPrompt(members.map(toRelationInput));

/** Per member, the verdicts about ids that member was shown. Anything else the model returns is dropped. */
export const parseBatch = (raw: unknown, members: BenchComparison[]): JudgeAnswer["verdicts"][] =>
  parseRelationsBatch(raw, members.map((m) => m.candidates.map((c) => c.id))).map(slim);

export const judgeFile = (name: string): string => path.join(RESULTS, "judges", `${name.replace(/[:/@]/g, "_")}.jsonl`);

export function readJsonl<T>(file: string): T[] {
  if (!fs.existsSync(file)) return [];
  return fs.readFileSync(file, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line) as T);
}

/** `first:<a>+<b>` is two judges in a row, scored from the answers each gave by itself. */
const twoStep = (name: string): [string, string] | undefined => {
  if (!name.startsWith("first:")) return undefined;
  const plus = name.indexOf("+");
  return [name.slice("first:".length, plus), name.slice(plus + 1)];
};

/** Whether a judge has been run: its answer file is there, or both are for a `first:<a>+<b>`. */
export const hasAnswers = (name: string): boolean => (twoStep(name) ?? [name]).every((part) => fs.existsSync(judgeFile(part)));

/**
 * A judge's answers, latest per comparison, answers that failed left out.
 *
 * `first:<a>+<b>` is what the worker's `decisions-first` does (src/extract/decisions.ts): `a`
 * answers, and where it calls every item unrelated that is the answer; otherwise `b`'s verdicts
 * are used, and the request costs both judges' seconds and dollars.
 */
export function readAnswers(name: string): Map<string, JudgeAnswer> {
  const parts = twoStep(name);
  if (parts) {
    const [first, second] = [readAnswers(parts[0]), readAnswers(parts[1])];
    const both = new Map<string, JudgeAnswer>();
    for (const [id, a] of first) {
      const b = second.get(id);
      if (!b) continue;
      const cleared = a.verdicts.length > 0 && a.verdicts.every((v) => v.relation === "unrelated");
      both.set(id, cleared ? a : { ...b, ms: a.ms + b.ms, ...(a.usd !== undefined || b.usd !== undefined ? { usd: (a.usd ?? 0) + (b.usd ?? 0) } : {}) });
    }
    return both;
  }
  const out = new Map<string, JudgeAnswer>();
  for (const answer of readJsonl<JudgeAnswer>(judgeFile(name))) if (!answer.error) out.set(answer.comparison, answer);
  return out;
}

/** A cheap signal's score for every pair; higher means more related. */
export interface FilterScores {
  name: string;
  /** What a comparison's scores cost to get, so a filter can be weighed against the call it saves. */
  msPerComparison: number;
  usdPerComparison: number;
  scores: Record<string, number>;
}

// --- scoring --------------------------------------------------------------

export interface Labelled {
  key: string;
  comparison: BenchComparison;
  candidate: Candidate;
  /** What the pair is taken to be; undefined when the reference judges disagree. */
  truth?: RelationKind;
  /** Each reference judge's answer, by judge name. */
  references: Record<string, RelationKind>;
}

/**
 * Hand-written pairs keep their label. A collected pair is labelled when every
 * reference judge gives it the same relation; otherwise it has no label and is
 * left out of the scores that need one. A constructed pair is labelled the same
 * way, and its target also has to come out as what it was written to be.
 */
export function label(dataset: Dataset, references: string[]): Labelled[] {
  const answers = references.map((name) => [name, readAnswers(name)] as const);
  const out: Labelled[] = [];
  for (const comparison of dataset.comparisons) {
    for (const candidate of comparison.candidates) {
      const refs: Record<string, RelationKind> = {};
      let complete = true;
      for (const [name, byComparison] of answers) {
        const answer = byComparison.get(comparison.id);
        if (!answer) {
          complete = false;
          continue;
        }
        // An item a judge leaves out counts as unrelated, as it does in the worker.
        refs[name] = answer.verdicts.find((v) => v.id === candidate.id)?.relation ?? "unrelated";
      }
      const given = Object.values(refs);
      const agreed = complete && given.length > 0 && given.every((r) => r === given[0]) ? given[0] : undefined;
      const intended = comparison.constructed?.target === candidate.id ? comparison.constructed.relation : undefined;
      const truth = candidate.truth ?? (intended !== undefined && agreed !== intended ? undefined : agreed);
      out.push({ key: pairKey(comparison.id, candidate.id), comparison, candidate, ...(truth !== undefined ? { truth } : {}), references: refs });
    }
  }
  return out;
}

export interface Scored {
  pairs: number;
  right: number;
  /** The judge's first answer before any threshold: what it thinks, not what the worker does with it. */
  rightTopAnswer: number;
  /** Applied "supersedes" on a pair that is not a replacement: knowledge that still holds is hidden. */
  wronglyRetired: number;
  /** Applied "same" on a pair that is not a repeat: a new item is thrown away. */
  wronglyDropped: number;
  replacements: number;
  replacementsRetired: number;
  /** A replacement recorded as a conflict: the old item stays, shown with a warning. */
  replacementsDisputed: number;
  /** A replacement with no link at all: the old item stays current with nothing to say so. */
  replacementsMissed: number;
  repeats: number;
  repeatsMerged: number;
  conflicts: number;
  conflictsFlagged: number;
  /** Applied "contradicts" on a pair that is unrelated, a refinement or a repeat: a warning that is not real. */
  falseDisputes: number;
  confusion: Record<string, Record<string, number>>;
}

/** What the worker would do with a judge's answers on labelled pairs, under its thresholds. */
export function score(pairs: Labelled[], answers: Map<string, JudgeAnswer>, skip: (pair: Labelled) => boolean = () => false, bars?: ConfidenceBars): Scored {
  const s: Scored = {
    pairs: 0, right: 0, rightTopAnswer: 0, wronglyRetired: 0, wronglyDropped: 0, replacements: 0, replacementsRetired: 0, replacementsDisputed: 0, replacementsMissed: 0,
    repeats: 0, repeatsMerged: 0, conflicts: 0, conflictsFlagged: 0, falseDisputes: 0, confusion: {},
  };
  for (const pair of pairs) {
    if (pair.truth === undefined) continue;
    const answer = answers.get(pair.comparison.id);
    if (!answer) continue;
    const verdict = skip(pair) ? undefined : answer.verdicts.find((v) => v.id === pair.candidate.id);
    const applied = verdict ? effectiveRelation(verdict.relation, verdict.confidence, pair.candidate.sameSession, bars) : "unrelated";
    const truth = pair.truth;
    s.pairs++;
    if (applied === truth) s.right++;
    if ((verdict?.relation ?? "unrelated") === truth) s.rightTopAnswer++;
    ((s.confusion[truth] ??= {})[applied] = (s.confusion[truth]?.[applied] ?? 0) + 1);
    if (applied === "supersedes" && truth !== "supersedes") s.wronglyRetired++;
    if (applied === "same" && truth !== "same") s.wronglyDropped++;
    if (applied === "contradicts" && (truth === "unrelated" || truth === "refines" || truth === "same")) s.falseDisputes++;
    if (truth === "supersedes") {
      s.replacements++;
      if (applied === "supersedes") s.replacementsRetired++;
      else if (applied === "contradicts") s.replacementsDisputed++;
      else s.replacementsMissed++;
    }
    if (truth === "same") {
      s.repeats++;
      if (applied === "same") s.repeatsMerged++;
    }
    if (truth === "contradicts") {
      s.conflicts++;
      if (applied === "contradicts") s.conflictsFlagged++;
    }
  }
  return s;
}

const ACTIONS: RelationKind[] = ["supersedes", "same", "contradicts"];

/**
 * The pairs judges are ranked on: every labelled repeat, replacement and conflict from the
 * replayed and constructed comparisons, 50 refinements and 150 unrelated pairs. Half of the
 * unrelated pairs are the untouched items of constructed comparisons, where a judge can act
 * on the wrong item of a request that does call for an action. Which pairs are drawn depends
 * only on their keys. The hand-written pairs stay out: the prompt was tuned on them.
 */
export function balancedSet(pairs: Labelled[], sizes = { refines: 50, unrelated: 150 }): Labelled[] {
  const order = (p: Labelled) => createHash("sha256").update(p.key).digest("hex");
  const pool = pairs.filter((p) => p.truth !== undefined && p.comparison.source !== "hand").sort((a, b) => order(a).localeCompare(order(b)));
  const of = (truth: RelationKind, source?: string) => pool.filter((p) => p.truth === truth && (source === undefined || p.comparison.source === source));
  const fromConstructed = of("unrelated", "constructed").slice(0, Math.floor(sizes.unrelated / 2));
  return [
    ...ACTIONS.flatMap((kind) => of(kind)),
    ...of("refines").slice(0, sizes.refines),
    ...fromConstructed,
    ...of("unrelated", "replay").slice(0, sizes.unrelated - fromConstructed.length),
  ];
}

export interface KindScore { positives: number; hit: number; typeOne: number; typeTwo: number; precision: number; recall: number; f1: number }

/**
 * Precision, recall and F1 for each relation, on what the worker would do with the judge's
 * answers. Type I: the judge acted this way on a pair that is something else. Type II: the
 * pair is this, and the judge did something else or nothing. `actions` is the mean F1 of
 * retiring, merging and warning, the three verdicts that change what the agent is shown.
 */
export function f1ByKind(pairs: Labelled[], answers: Map<string, JudgeAnswer>, bars?: ConfidenceBars): { pairs: number; kinds: Record<RelationKind, KindScore>; actions: number } {
  const kinds = Object.fromEntries(KINDS.map((kind) => [kind, { positives: 0, hit: 0, typeOne: 0, typeTwo: 0, precision: 0, recall: 0, f1: 0 }])) as Record<RelationKind, KindScore>;
  let scored = 0;
  for (const pair of pairs) {
    const answer = answers.get(pair.comparison.id);
    if (pair.truth === undefined || !answer) continue;
    const verdict = answer.verdicts.find((v) => v.id === pair.candidate.id);
    const applied = verdict ? effectiveRelation(verdict.relation, verdict.confidence, pair.candidate.sameSession, bars) : "unrelated";
    scored++;
    kinds[pair.truth].positives++;
    if (applied === pair.truth) kinds[applied].hit++;
    else {
      kinds[applied].typeOne++;
      kinds[pair.truth].typeTwo++;
    }
  }
  for (const k of Object.values(kinds)) {
    k.precision = k.hit + k.typeOne === 0 ? 0 : k.hit / (k.hit + k.typeOne);
    k.recall = k.positives === 0 ? 0 : k.hit / k.positives;
    k.f1 = 2 * k.hit + k.typeOne + k.typeTwo === 0 ? 0 : (2 * k.hit) / (2 * k.hit + k.typeOne + k.typeTwo);
  }
  return { pairs: scored, kinds, actions: ACTIONS.reduce((a, kind) => a + kinds[kind].f1, 0) / ACTIONS.length };
}

export function percentile(values: number[], p: number): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length))] as number;
}

/** Deterministic half of the tasks, by a hash of the task id, so a session's comparisons stay together. */
/** Which half a comparison is in: a replayed one by its session's task, a constructed one by the task of the real comparison it started from. */
export const halfOf = (c: BenchComparison): "tuning" | "holdout" | "hand" => (c.split === "constructed" ? splitOf(c.task ?? c.id) : c.split);

export function splitOf(task: string): "tuning" | "holdout" {
  let h = 2166136261;
  for (let i = 0; i < task.length; i++) h = Math.imul(h ^ task.charCodeAt(i), 16777619);
  return (h >>> 0) % 2 === 0 ? "tuning" : "holdout";
}
