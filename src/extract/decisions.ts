import type { Extractor, KnowledgeRelation, RelationInput, RelationKind } from "../core/capture.ts";
import { RELATION_RULES, relationIncoming, relationItem } from "./prompt.ts";

const ENDPOINT = "https://api.openai.com/v1/decisions";
/** The only model the endpoint accepts at the time of writing. */
export const DECISIONS_MODEL = "gpt-6-luna";

// The choices are part of the prompt: the model sees each value and its description.
const CHOICES: { value: RelationKind; description: string }[] = [
  { value: "same", description: "The new one says what the existing one already says, or only a part of it. Nothing added." },
  { value: "supersedes", description: "The new one replaces the existing one: same question, both cannot hold, and the new one is the later state after a deliberate change." },
  { value: "refines", description: "The new one adds detail, a condition or an exception. Both still hold." },
  { value: "contradicts", description: "They conflict, but nothing shows the new one is a deliberate change." },
  { value: "unrelated", description: "About different things, even if they mention the same file or term." },
];
const QUESTION = "How does the existing item stand now that the new knowledge exists?";

export interface DecisionsJudgeOptions {
  apiKey: string;
  model?: string;
  timeoutMs?: number;
  /** Replaced in tests; the worker uses the global fetch. */
  fetch?: typeof fetch;
  log?: (message: string, detail?: unknown) => void;
}

/**
 * Relation verdicts from OpenAI's Decisions API: one request per new item, one
 * "choice" question per existing item. The endpoint returns a probability for
 * each relation instead of generated text, so a verdict has no written reason,
 * and its confidence is the probability of the relation chosen.
 *
 * Opt-in: it sends the statements being compared, and the user's request when
 * there is one, to a second provider.
 */
export class DecisionsJudge {
  private readonly apiKey: string;
  private readonly model: string;
  private readonly timeoutMs: number;
  private readonly fetch: typeof fetch;
  private readonly log: (message: string, detail?: unknown) => void;

  constructor(options: DecisionsJudgeOptions) {
    this.apiKey = options.apiKey;
    this.model = options.model ?? DECISIONS_MODEL;
    this.timeoutMs = options.timeoutMs ?? 15_000;
    this.fetch = options.fetch ?? fetch;
    this.log = options.log ?? (() => {});
  }

  async relateKnowledge(input: RelationInput): Promise<KnowledgeRelation[]> {
    if (input.existing.length === 0) return [];
    const sameSession = new Set(input.sameSession ?? []);
    const text = (role: string, content: string) => ({ role, content: [{ type: "input_text", text: content }] });
    const incoming = relationIncoming(input.incoming);
    const started = Date.now();
    const response = await this.fetch(ENDPOINT, {
      method: "POST",
      headers: { Authorization: `Bearer ${this.apiKey}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        model: this.model,
        input: [text("developer", `${RELATION_RULES}\n\nEach question shows the new piece of knowledge and one existing item.`)],
        // Each question carries the whole pair. That measured better than sharing the new item
        // across questions (eval/RESULTS.md), and a question is answered the same whatever else is asked.
        questions: input.existing.map((k) => ({
          type: "choice",
          name: questionName(k.id),
          instructions: [...incoming, "", "Existing knowledge:", ...relationItem(k, sameSession.has(k.id)), "", QUESTION].join("\n"),
          choices: CHOICES,
        })),
      }),
      signal: AbortSignal.timeout(this.timeoutMs),
    });
    if (!response.ok) throw new Error(`Decisions call failed: ${response.status}`);
    const body: unknown = await response.json();
    const relations = parseDecisions(body, input.existing.map((k) => k.id));
    const usage = body !== null && typeof body === "object" ? (body as { usage?: { input_tokens?: unknown } }).usage : undefined;
    this.log("decisions call", { model: this.model, questions: input.existing.length, ms: Date.now() - started, input_tokens: usage?.input_tokens });
    return relations;
  }
}

function questionName(id: number): string {
  return `item_${id}`;
}

/**
 * Keeps only well-formed answers about ids that were offered. A refusal, an
 * unknown choice or a missing answer leaves that item out, which counts as unrelated.
 */
export function parseDecisions(raw: unknown, offeredIds: readonly number[]): KnowledgeRelation[] {
  const answers = raw !== null && typeof raw === "object" ? (raw as Record<string, unknown>).answers : undefined;
  if (!Array.isArray(answers)) throw new Error("Decisions call returned no answers.");
  const byName = new Map(offeredIds.map((id) => [questionName(id), id]));
  const seen = new Set<number>();
  const out: KnowledgeRelation[] = [];
  for (const item of answers) {
    if (item === null || typeof item !== "object") continue;
    const a = item as Record<string, unknown>;
    const id = typeof a.name === "string" ? byName.get(a.name) : undefined;
    if (id === undefined || seen.has(id) || a.type !== "choice") continue;
    const relation = CHOICES.find((c) => c.value === a.choice)?.value;
    if (!relation) continue;
    const listed = Array.isArray(a.probabilities) ? a.probabilities.find((p) => p !== null && typeof p === "object" && (p as Record<string, unknown>).value === relation) : undefined;
    const probability = (listed as { probability?: unknown } | undefined)?.probability;
    const confidence = typeof probability === "number" && Number.isFinite(probability) ? Math.min(1, Math.max(0, probability)) : 0;
    seen.add(id);
    // The endpoint writes no text; the link is stored without a reason.
    out.push({ id, relation, confidence, reason: "" });
  }
  return out;
}

/**
 * An extractor that asks `first` before `base` judges a comparison: when `first` calls every
 * existing item unrelated, that is the answer, and `base` is asked only about the rest.
 *
 * Most comparisons in a real store are between unrelated items, and the fast judge is good at
 * seeing that: on the judge benchmark it cleared 46% of the comparisons from replayed sessions
 * and none that held a repeat, a replacement or a conflict (0 of 242). What it is poor at is
 * telling a replacement from a refinement, and that is left to `base`.
 */
export function withFirstPass(base: Extractor, first: Pick<Extractor, "relateKnowledge">, log: (message: string, detail?: unknown) => void = () => {}): Extractor {
  return {
    extractMemories: (context, events) => base.extractMemories(context, events),
    summarize: (input) => base.summarize(input),
    relateKnowledge: async (input) => {
      try {
        const verdicts = await first.relateKnowledge(input);
        // An item the first judge left out is not cleared: only an explicit "unrelated" for every item is.
        const given = new Map(verdicts.map((v) => [v.id, v.relation]));
        if (input.existing.every((k) => given.get(k.id) === "unrelated")) return verdicts;
      } catch (err) {
        log("first-pass judge failed; asking the extraction model", { error: String(err) });
      }
      return base.relateKnowledge(input);
    },
  };
}

/**
 * An extractor whose relation verdicts come from `judge`, with everything else,
 * and any verdict the judge fails to give, left to `base`.
 */
export function withJudge(base: Extractor, judge: Pick<Extractor, "relateKnowledge">, log: (message: string, detail?: unknown) => void = () => {}): Extractor {
  return {
    extractMemories: (context, events) => base.extractMemories(context, events),
    summarize: (input) => base.summarize(input),
    relateKnowledge: async (input) => {
      try {
        return await judge.relateKnowledge(input);
      } catch (err) {
        log("judge failed; falling back to the extraction model", { error: String(err) });
        return base.relateKnowledge(input);
      }
    },
  };
}
