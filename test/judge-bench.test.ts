import assert from "node:assert/strict";
import { test } from "node:test";
import type { RelationKind } from "../src/core/capture.ts";
import { balancedSet, buildBatchPrompt, f1ByKind, parseBatch, percentile, score, splitOf, toRelationInput } from "../eval/judge-bench/lib.ts";
import type { BenchComparison, JudgeAnswer, Labelled } from "../eval/judge-bench/lib.ts";

function pair(n: number, truth: RelationKind | undefined, sameSession = false): Labelled {
  const candidate = { id: n, kind: "fact", statement: `existing ${n}`, createdAt: 1, sameSession, via: "scope" as const };
  const comparison: BenchComparison = { id: `c${n}`, source: "replay", split: "holdout", incoming: { kind: "fact", statement: `new ${n}`, appliesTo: [] }, candidates: [candidate] };
  return { key: `c${n}/${n}`, comparison, candidate, ...(truth !== undefined ? { truth } : {}), references: {} };
}
const answer = (n: number, relation: RelationKind, confidence: number): [string, JudgeAnswer] => [`c${n}`, { comparison: `c${n}`, ms: 100, verdicts: [{ id: n, relation, confidence }] }];

test("judge bench: a judge is scored by what the worker would do with its answers", () => {
  const pairs = [
    pair(1, "supersedes"), // retired
    pair(2, "supersedes"), // called a replacement, but not sure enough: shown disputed
    pair(3, "supersedes"), // no answer for this item: missed with no warning
    pair(4, "contradicts"), // retired although it is only a conflict
    pair(5, "same"), // merged
    pair(6, "unrelated"), // dropped as a repeat although it is not one
    pair(7, "refines"), // a dispute that is not real
    pair(8, "supersedes", true), // from the same session, where the lower bar is enough
    pair(9, undefined), // the references disagree: not scored
    pair(10, "unrelated"), // the judge was never asked: not scored
  ];
  const answers = new Map<string, JudgeAnswer>([
    answer(1, "supersedes", 0.95),
    answer(2, "supersedes", 0.7),
    ["c3", { comparison: "c3", ms: 100, verdicts: [] }],
    answer(4, "supersedes", 0.95),
    answer(5, "same", 0.9),
    answer(6, "same", 0.9),
    answer(7, "contradicts", 0.8),
    answer(8, "supersedes", 0.7),
    answer(9, "supersedes", 0.99),
  ]);
  const s = score(pairs, answers);
  assert.equal(s.pairs, 8);
  assert.equal(s.right, 3);
  // Before thresholds: pairs 1, 2, 5 and 8 are named correctly.
  assert.equal(s.rightTopAnswer, 4);
  assert.equal(s.wronglyRetired, 1);
  assert.equal(s.wronglyDropped, 1);
  assert.deepEqual([s.replacements, s.replacementsRetired, s.replacementsDisputed, s.replacementsMissed], [4, 2, 1, 1]);
  assert.deepEqual([s.repeats, s.repeatsMerged], [1, 1]);
  assert.deepEqual([s.conflicts, s.conflictsFlagged], [1, 0]);
  assert.equal(s.falseDisputes, 1);
  assert.deepEqual(s.confusion.supersedes, { supersedes: 2, contradicts: 1, unrelated: 1 });

  // A filter that skips a pair turns its verdict into "unrelated", for better or worse.
  const filtered = score(pairs, answers, (p) => p.candidate.id === 4 || p.candidate.id === 1);
  assert.equal(filtered.wronglyRetired, 0);
  assert.equal(filtered.replacementsRetired, 1);
  assert.equal(filtered.replacementsMissed, 2);
});

test("judge bench: a task's comparisons stay in one half, and the halves are stable", () => {
  assert.equal(splitOf("django__django-11099"), splitOf("django__django-11099"));
  const tasks = Array.from({ length: 200 }, (_, i) => `sympy__sympy-${1000 + i}`);
  const tuning = tasks.filter((t) => splitOf(t) === "tuning").length;
  assert.ok(tuning > 70 && tuning < 130, `about half in each: ${tuning}`);
});

test("judge bench: a comparison becomes the judge's input, with same-session items marked", () => {
  const comparison: BenchComparison = {
    id: "x#1", source: "replay", split: "tuning", incoming: { kind: "decision", statement: "new", appliesTo: ["a.py"] },
    candidates: [
      { id: 4, kind: "fact", statement: "old", rationale: "why", createdAt: 10, sameSession: true, via: "scope" },
      { id: 9, kind: "gotcha", statement: "other", createdAt: 20, sameSession: false, via: "search" },
    ],
  };
  const input = toRelationInput(comparison);
  assert.deepEqual(input.sameSession, [4]);
  assert.deepEqual(input.existing.map((k) => [k.id, k.kind, k.statement, k.rationale, k.status]), [[4, "fact", "old", "why", "active"], [9, "gotcha", "other", undefined, "active"]]);
  assert.equal(percentile([5, 1, 9, 3], 50), 5);
  assert.equal(percentile([], 90), 0);
});

test("judge bench: F1 for a relation counts acting wrongly and failing to act", () => {
  const pairs = [pair(1, "supersedes"), pair(2, "supersedes"), pair(3, "supersedes"), pair(4, "unrelated"), pair(5, "same"), pair(6, "refines"), pair(7, undefined)];
  const answers = new Map<string, JudgeAnswer>([
    answer(1, "supersedes", 0.95), // retired
    answer(2, "supersedes", 0.7), // not sure enough: shown as a conflict, so missed here and a false warning there
    answer(3, "refines", 0.9), // missed
    answer(4, "supersedes", 0.95), // retired although unrelated
    answer(5, "same", 0.9), // merged
    answer(6, "same", 0.9), // dropped although it adds something
    answer(7, "supersedes", 0.99), // no label: not scored
  ]);
  const s = f1ByKind(pairs, answers);
  assert.equal(s.pairs, 6);
  assert.deepEqual([s.kinds.supersedes.positives, s.kinds.supersedes.hit, s.kinds.supersedes.typeOne, s.kinds.supersedes.typeTwo], [3, 1, 1, 2]);
  assert.equal(s.kinds.supersedes.f1, 2 / 5);
  assert.deepEqual([s.kinds.same.hit, s.kinds.same.typeOne, s.kinds.same.typeTwo], [1, 1, 0]);
  assert.deepEqual([s.kinds.contradicts.hit, s.kinds.contradicts.typeOne, s.kinds.contradicts.typeTwo, s.kinds.contradicts.f1], [0, 1, 0, 0]);
  assert.equal(s.actions, (2 / 5 + 2 / 3 + 0) / 3);
});

test("judge bench: the balanced set keeps every action pair, caps the rest, and leaves the hand-written pairs out", () => {
  const from = (source: "replay" | "constructed" | "hand", n: number, truth: RelationKind | undefined): Labelled => {
    const p = pair(n, truth);
    return { ...p, key: `${source}${n}/${n}`, comparison: { ...p.comparison, id: `${source}${n}`, source } };
  };
  const pairs = [
    ...Array.from({ length: 5 }, (_, i) => from("replay", i, "supersedes")),
    ...Array.from({ length: 7 }, (_, i) => from("constructed", 100 + i, "contradicts")),
    ...Array.from({ length: 9 }, (_, i) => from("replay", 200 + i, "refines")),
    ...Array.from({ length: 3 }, (_, i) => from("constructed", 300 + i, "unrelated")),
    ...Array.from({ length: 20 }, (_, i) => from("replay", 400 + i, "unrelated")),
    from("hand", 500, "supersedes"),
    from("replay", 600, undefined),
  ];
  const set = balancedSet(pairs, { refines: 4, unrelated: 10 });
  const counted = (truth: string, source?: string) => set.filter((p) => p.truth === truth && (!source || p.comparison.source === source)).length;
  assert.deepEqual([counted("supersedes"), counted("contradicts"), counted("refines")], [5, 7, 4]);
  // Half of the unrelated pairs come from constructed comparisons when there are that many; the rest are real.
  assert.deepEqual([counted("unrelated", "constructed"), counted("unrelated", "replay")], [3, 7]);
  assert.ok(set.every((p) => p.comparison.source !== "hand" && p.truth !== undefined));
  assert.deepEqual(balancedSet([...pairs].reverse(), { refines: 4, unrelated: 10 }).map((p) => p.key).sort(), set.map((p) => p.key).sort());
});

test("judge bench: one call for a batch lists each existing item once and keeps only verdicts on pairs it asked about", () => {
  const item = (id: number, sameSession = false) => ({ id, kind: "fact", statement: `existing ${id}`, createdAt: 1, sameSession, via: "scope" as const });
  const member = (n: number, ids: number[]): BenchComparison => ({
    id: `c${n}`, source: "replay", split: "holdout", incoming: { kind: "fact", statement: `new ${n}`, request: "fix the parser", appliesTo: [] },
    candidates: ids.map((id) => item(id, id === 7)),
  });
  const members = [member(1, [4, 7]), member(2, [7, 9])];
  const prompt = buildBatchPrompt(members);
  assert.equal(prompt.split('<item id="7"').length - 1, 1);
  assert.match(prompt, /<item id="7" kind="fact" recorded="earlier in the same session">/);
  assert.match(prompt, /<new number="1" compare_with="4, 7">\n\[fact\] new 1\n<\/new>/);
  assert.match(prompt, /<new number="2" compare_with="7, 9">/);
  // The request is the turn's, so it is given once.
  assert.equal(prompt.split("The user request being worked on: fix the parser").length - 1, 1);

  const verdicts = parseBatch(
    {
      verdicts: [
        { new: 1, id: 4, relation: "supersedes", confidence: 0.95, reason: "r" },
        { new: 1, id: 9, relation: "same", confidence: 0.9, reason: "not listed for the first" },
        { new: 2, id: 7, relation: "same", confidence: 2, reason: "r" },
        { new: 2, id: 7, relation: "unrelated", confidence: 0.5, reason: "a second answer for the pair" },
        { new: 3, id: 4, relation: "same", confidence: 0.9, reason: "no such new item" },
        { new: 2, id: 9, relation: "replaces", confidence: 0.9, reason: "not a relation" },
      ],
    },
    members,
  );
  assert.deepEqual(verdicts, [[{ id: 4, relation: "supersedes", confidence: 0.95 }], [{ id: 7, relation: "same", confidence: 1 }]]);
  assert.deepEqual(parseBatch("nonsense", members), [[], []]);
});
