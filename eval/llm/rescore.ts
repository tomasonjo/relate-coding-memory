// Re-applies the current thresholds to verdicts saved by relations.ts, without new LLM calls:
//   node eval/llm/rescore.ts eval/llm/results/relations-haiku.json
import fs from "node:fs";
import type { RelationKind } from "../../src/core/capture.ts";
import { effectiveRelation } from "../../src/pipeline/evolution.ts";

const file = process.argv[2];
const saved = JSON.parse(fs.readFileSync(file, "utf8")) as { model: string; verdicts: { truth: RelationKind; raw: RelationKind | "error"; confidence: number }[] };
const rows = saved.verdicts.map((v) => ({ ...v, applied: v.raw === "error" ? ("unrelated" as RelationKind) : effectiveRelation(v.raw, v.confidence) }));
const count = (fn: (r: (typeof rows)[number]) => boolean) => rows.filter(fn).length;
const precision = (label: RelationKind) => `${count((r) => r.applied === label && r.truth === label)}/${count((r) => r.applied === label)}`;
const recall = (label: RelationKind) => `${count((r) => r.applied === label && r.truth === label)}/${count((r) => r.truth === label)}`;
console.log(JSON.stringify({
  model: saved.model,
  cases: rows.length,
  accuracy: `${count((r) => r.applied === r.truth)}/${rows.length}`,
  same: { precision: precision("same"), recall: recall("same") },
  supersedes: { precision: precision("supersedes"), recall: recall("supersedes") },
  refines: { precision: precision("refines"), recall: recall("refines") },
  contradicts: { precision: precision("contradicts"), recall: recall("contradicts") },
  wrongly_dropped_as_repeat: count((r) => r.applied === "same" && r.truth !== "same"),
  wrongly_retired: count((r) => r.applied === "supersedes" && r.truth !== "supersedes"),
}, null, 2));
