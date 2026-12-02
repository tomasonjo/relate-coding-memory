// How often does the model judge the relation between two pieces of knowledge
// correctly, and how often would a wrong verdict damage the graph?
//   node eval/llm/relations.ts            (uses RELATE_MEMORY_MODEL, default Haiku)
//
// Makes one real LLM call per case. Labels were written by hand.
import { loadConfig } from "../../src/config.ts";
import type { RelationKind } from "../../src/core/capture.ts";
import type { KnowledgeMemory } from "../../src/core/types.ts";
import { AgentSdkExtractor } from "../../src/extract/agent-sdk.ts";
import { effectiveRelation } from "../../src/pipeline/evolution.ts";
import { CASES } from "./relation-cases.ts";
import type { Case } from "./relation-cases.ts";

const config = loadConfig();
const extractor = new AgentSdkExtractor({ model: config.model });

async function judge(c: Case, index: number) {
  const existing: KnowledgeMemory = {
    id: 100 + index, type: "knowledge", kind: c.kind, project: "shop", title: c.existing, narrative: "", facts: [],
    createdAt: Date.UTC(2026, 5, 1), statement: c.existing, status: "active", validFrom: Date.UTC(2026, 5, 1), seenCount: 1, lastSeen: Date.UTC(2026, 5, 1),
  };
  try {
    const [verdict] = await extractor.relateKnowledge({ ...(c.sameSession ? { sameSession: [existing.id] } : {}), incoming: { kind: c.kind, statement: c.incoming, appliesTo: c.scope ? [c.scope] : [], ...(c.narrative ? { narrative: c.narrative } : {}), ...(c.request ? { request: c.request } : {}) }, existing: [existing] });
    const raw = verdict?.relation ?? "unrelated";
    // The same rule the worker applies before a verdict changes the graph.
    const applied = effectiveRelation(raw, verdict?.confidence ?? 0, c.sameSession === true);
    return { ...c, raw, confidence: verdict?.confidence ?? 0, applied, reason: verdict?.reason ?? "" };
  } catch (err) {
    return { ...c, raw: "error", confidence: 0, applied: "unrelated", reason: String(err) };
  }
}

const results: Awaited<ReturnType<typeof judge>>[] = [];
const PARALLEL = 4;
for (let i = 0; i < CASES.length; i += PARALLEL) {
  results.push(...(await Promise.all(CASES.slice(i, i + PARALLEL).map((c, j) => judge(c, i + j)))));
  process.stderr.write(`${Math.min(i + PARALLEL, CASES.length)}/${CASES.length}\n`);
}

const labels: RelationKind[] = ["same", "supersedes", "refines", "contradicts", "unrelated"];
const confusion = Object.fromEntries(labels.map((t) => [t, Object.fromEntries(labels.map((p) => [p, results.filter((r) => r.truth === t && r.applied === p).length]))]));
const correct = results.filter((r) => r.applied === r.truth).length;
// The costly mistakes: dropping a new item as a repeat, or retiring an item that still holds.
const wrongDrop = results.filter((r) => r.applied === "same" && r.truth !== "same");
const wrongRetire = results.filter((r) => r.applied === "supersedes" && r.truth !== "supersedes");
const appliedSame = results.filter((r) => r.applied === "same").length;
const appliedSupersedes = results.filter((r) => r.applied === "supersedes").length;

console.log(JSON.stringify({
  model: config.model,
  cases: results.length,
  errors: results.filter((r) => r.raw === "error").length,
  accuracy_after_thresholds: `${correct}/${results.length}`,
  same_precision: `${appliedSame - wrongDrop.length}/${appliedSame}`,
  supersedes_precision: `${appliedSupersedes - wrongRetire.length}/${appliedSupersedes}`,
  confusion_truth_then_applied: confusion,
  // Every verdict with its confidence, so thresholds can be re-examined without new calls.
  verdicts: results.map((r) => ({ truth: r.truth, raw: r.raw, confidence: r.confidence })),
  mistakes: results.filter((r) => r.applied !== r.truth).map((r) => ({ truth: r.truth, raw: r.raw, confidence: r.confidence, applied: r.applied, existing: r.existing, incoming: r.incoming, reason: r.reason })),
}, null, 2));
process.exit(0);
