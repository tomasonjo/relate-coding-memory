/**
 * Scores every judge and filter that has been run, and writes the report.
 *
 *   node eval/judge-bench/report.ts [--references a,b] [--judges a,b,c]
 *
 * Makes no model calls: it reads data/dataset.json and results/. Writes
 * results/report.json and results/report.md, and prints the latter.
 *
 * A collected pair's label is the relation both reference judges give it. Pairs
 * they disagree on have no label and are left out of the scores that need one.
 * Bars for the filters are set on the tuning half (and the hand-written pairs)
 * and tested on the holdout half.
 */
import fs from "node:fs";
import path from "node:path";
import type { RelationKind } from "../../src/core/capture.ts";
import { BATCH_MIN_CONFIDENCE, effectiveRelation } from "../../src/pipeline/evolution.ts";
import { balancedSet, f1ByKind, hasAnswers, judgeFile, KINDS, label, loadDataset, percentile, readAnswers, readJsonl, RESULTS, score } from "./lib.ts";
import type { BenchComparison, FilterScores, JudgeAnswer, Labelled, Scored } from "./lib.ts";

const argv = process.argv.slice(2);
const flag = (name: string): string | undefined => (argv.includes(name) ? argv[argv.indexOf(name) + 1] : undefined);
const REFERENCES = (flag("--references") ?? "sdk:claude-sonnet-5-5,chat:gpt-6.2-sol").split(",");
const ALL_JUDGES = [
  // The worker's "decisions-first": the Decisions API clears what is unrelated, Haiku judges the rest.
  "sdk:claude-haiku-5-5", "first:decisions+sdk:claude-haiku-5-5", "chat:gpt-6-luna", "decisions", "chat:gpt-5.4-nano", "chat:gpt-5.6-luna", "chat:gpt-5.4-mini", "chat:gpt-4.1-mini", "chat:gpt-6.1-terra",
  // One call for all the new items of an extraction batch, in place of a call an item (batch.ts).
  "batch:sdk:claude-haiku-5-5", "batch:chat:gpt-6-luna",
  // Asked without a confidence, so every verdict is acted on (the `noconf:` judges of judge.ts and batch.ts).
  "noconf:sdk:claude-haiku-5-5", "batch:noconf:sdk:claude-haiku-5-5",
  // Open decision models run on this machine: through Ollama, laya-serve, and py_judges.py.
  // `s1s:` and `-short` show a model only the two statements, for those that read about 500 tokens.
  "s1:nimble", "s1p:nimble", "s1:tev1", "s1p:tev1", "s1s:tev1", "s1:tev1:0.8b", "s1p:tev1:0.8b", "s1s:tev1:0.8b",
  "s1:laya@8765", "s1p:laya@8765", "s1s:laya@8765", "py:laya-vega", "py:gliner", "py:gliner-short",
];
const JUDGES = (flag("--judges")?.split(",") ?? ALL_JUDGES).filter(hasAnswers);
const IMPORTANT = ["same", "supersedes", "contradicts"];

const dataset = loadDataset();
const pairs = label(dataset, REFERENCES);
const replay = dataset.comparisons.filter((c) => c.source === "replay");
const inSplit = (split: string) => (pair: Labelled) => (split === "replay" ? pair.comparison.source === "replay" : pair.comparison.split === split);
const SPLITS = ["holdout", "tuning", "hand"];

const ratio = (n: number, d: number): string => (d === 0 ? "none" : `${n}/${d}`);
const pct = (n: number, d: number): string => (d === 0 ? "" : `${Math.round((100 * n) / d)}%`);
const count = <T>(list: T[], f: (x: T) => boolean): number => list.filter(f).length;

// --- the dataset ----------------------------------------------------------

function describe(list: BenchComparison[]) {
  const withCandidates = list.filter((c) => c.candidates.length > 0);
  const candidates = list.flatMap((c) => c.candidates);
  return {
    comparisons: list.length,
    comparisons_with_candidates: withCandidates.length,
    pairs: candidates.length,
    candidates_per_comparison: withCandidates.length ? Number((candidates.length / withCandidates.length).toFixed(1)) : 0,
    found_by_shared_file_or_entity: count(candidates, (k) => k.via === "scope"),
    found_by_search_only: count(candidates, (k) => k.via === "search"),
    from_the_same_session: count(candidates, (k) => k.sameSession),
  };
}

const replayPairs = pairs.filter(inSplit("replay"));
const labelled = replayPairs.filter((p) => p.truth !== undefined);
const distribution = (list: Labelled[]) => Object.fromEntries(KINDS.map((k) => [k, count(list, (p) => p.truth === k)]));
const disagreements: Record<string, number> = {};
for (const p of replayPairs) {
  const given = REFERENCES.map((r) => p.references[r]);
  if (given.some((g) => g === undefined) || given.every((g) => g === given[0])) continue;
  const key = given.join(" / ");
  disagreements[key] = (disagreements[key] ?? 0) + 1;
}
const referencesOnHand = Object.fromEntries(
  REFERENCES.map((r) => {
    const hand = pairs.filter((p) => p.comparison.source === "hand" && p.references[r] !== undefined);
    return [r, ratio(count(hand, (p) => p.references[r] === p.candidate.truth), hand.length)];
  }),
);

// --- judges ---------------------------------------------------------------

function timing(answers: Map<string, JudgeAnswer>, list: BenchComparison[]) {
  const mine = list.flatMap((c) => (answers.has(c.id) ? [answers.get(c.id) as JudgeAnswer] : []));
  const priced = mine.filter((a) => a.usd !== undefined);
  return {
    requests: mine.length,
    seconds_median: Number((percentile(mine.map((a) => a.ms), 50) / 1000).toFixed(2)),
    seconds_p90: Number((percentile(mine.map((a) => a.ms), 90) / 1000).toFixed(2)),
    usd_per_1000_requests: priced.length ? Number(((1000 * priced.reduce((a, x) => a + (x.usd ?? 0), 0)) / priced.length).toFixed(3)) : null,
    input_tokens_per_request: mine.some((a) => a.inputTokens) ? Math.round(mine.reduce((a, x) => a + (x.inputTokens ?? 0), 0) / mine.length) : null,
  };
}

// A judge is scored by what the worker would do with its answers. Asked about a whole batch, the worker acts
// on a replacement or a conflict at any confidence and keeps the bar for a repeat (BATCH_MIN_CONFIDENCE).
const barsOf = (name: string) => (name.startsWith("batch:") ? BATCH_MIN_CONFIDENCE : undefined);

const judges: Record<string, Record<string, unknown>> = {};
for (const name of JUDGES) {
  const answers = readAnswers(name);
  const failed = count(readJsonl<JudgeAnswer>(judgeFile(name)), (a) => a.error !== undefined && !answers.has(a.comparison));
  const bySplit: Record<string, Scored & ReturnType<typeof timing>> = {};
  for (const split of [...SPLITS, "replay"]) {
    const list = dataset.comparisons.filter((c) => c.candidates.length > 0 && (split === "replay" ? c.source === "replay" : c.split === split));
    bySplit[split] = { ...score(pairs.filter(inSplit(split)), answers, undefined, barsOf(name)), ...timing(answers, list) };
  }
  // Against each reference alone, on every collected pair, including those the references disagree on.
  const againstEach = Object.fromEntries(
    REFERENCES.map((r) => {
      const both = replayPairs.filter((p) => p.references[r] !== undefined && answers.has(p.comparison.id));
      const applied = (p: Labelled) => {
        const v = answers.get(p.comparison.id)?.verdicts.find((x) => x.id === p.candidate.id);
        return v ? effectiveRelation(v.relation, v.confidence, p.candidate.sameSession, barsOf(name)) : "unrelated";
      };
      return [r, { same_answer: ratio(count(both, (p) => applied(p) === p.references[r]), both.length), retired_where_reference_did_not: count(both, (p) => applied(p) === "supersedes" && p.references[r] !== "supersedes") }];
    }),
  );
  // What a session costs with this judge: one request for every new item that has candidates.
  const sessions = dataset.sessions.length;
  const asked = replay.flatMap((c) => (answers.has(c.id) ? [answers.get(c.id) as JudgeAnswer] : []));
  judges[name] = {
    unanswered_after_retries: failed,
    ...bySplit,
    against_each_reference: againstEach,
    per_session: {
      // A batched judge (batch.ts) answers several comparisons with one request, which each of its answers names.
      requests: Number((new Set(asked.map((a, i) => (a as JudgeAnswer & { call?: string }).call ?? String(i))).size / sessions).toFixed(1)),
      seconds: Number((asked.reduce((a, x) => a + x.ms, 0) / 1000 / sessions).toFixed(1)),
      usd: asked.some((a) => a.usd !== undefined) ? Number((asked.reduce((a, x) => a + (x.usd ?? 0), 0) / sessions).toFixed(5)) : null,
    },
  };
}

// --- filters --------------------------------------------------------------

const filters: Record<string, Record<string, unknown>> = {};
const filterDir = path.join(RESULTS, "filters");
for (const file of fs.existsSync(filterDir) ? fs.readdirSync(filterDir).filter((f) => f.endsWith(".json")).sort() : []) {
  const filter = JSON.parse(fs.readFileSync(path.join(filterDir, file), "utf8")) as FilterScores;
  const scoreOf = (p: Labelled): number => filter.scores[p.key] ?? 1;
  // The bar: the lowest score of any repeat, replacement or conflict seen while tuning. Pairs below it are skipped.
  const tuningImportant = pairs.filter((p) => p.comparison.source !== "constructed" && p.comparison.split !== "holdout" && p.truth !== undefined && IMPORTANT.includes(p.truth));
  const bar = tuningImportant.length ? Math.min(...tuningImportant.map(scoreOf)) : 0;
  const holdout = pairs.filter(inSplit("holdout"));
  const holdoutLabelled = holdout.filter((p) => p.truth !== undefined);
  const skipped = (p: Labelled) => scoreOf(p) < bar;
  const holdoutComparisons = dataset.comparisons.filter((c) => c.split === "holdout" && c.candidates.length > 0);
  const needsNoRequest = count(holdoutComparisons, (c) => c.candidates.every((k) => (filter.scores[`${c.id}/${k.id}`] ?? 1) < bar));
  const cascades: Record<string, unknown> = {};
  for (const name of JUDGES) {
    const answers = readAnswers(name);
    const alone = score(holdout, answers, undefined, barsOf(name));
    const filtered = score(holdout, answers, skipped, barsOf(name));
    cascades[name] = {
      requests: `${holdoutComparisons.length - needsNoRequest} of ${holdoutComparisons.length}`,
      right: `${ratio(filtered.right, filtered.pairs)} (alone ${ratio(alone.right, alone.pairs)})`,
      wrongly_retired: `${filtered.wronglyRetired} (alone ${alone.wronglyRetired})`,
      wrongly_dropped: `${filtered.wronglyDropped} (alone ${alone.wronglyDropped})`,
      replacements_retired: `${ratio(filtered.replacementsRetired, filtered.replacements)} (alone ${ratio(alone.replacementsRetired, alone.replacements)})`,
      false_disputes: `${filtered.falseDisputes} (alone ${alone.falseDisputes})`,
    };
  }
  filters[filter.name] = {
    ms_per_comparison: filter.msPerComparison,
    usd_per_1000_comparisons: Number((1000 * filter.usdPerComparison).toFixed(4)),
    bar: Number(bar.toFixed(3)),
    bar_set_on_pairs: tuningImportant.length,
    holdout: {
      pairs_skipped: `${ratio(count(holdout, skipped), holdout.length)} (${pct(count(holdout, skipped), holdout.length)})`,
      comparisons_needing_no_request: `${ratio(needsNoRequest, holdoutComparisons.length)} (${pct(needsNoRequest, holdoutComparisons.length)})`,
      unrelated_skipped: ratio(count(holdoutLabelled, (p) => p.truth === "unrelated" && skipped(p)), count(holdoutLabelled, (p) => p.truth === "unrelated")),
      lost: Object.fromEntries(["same", "supersedes", "contradicts", "refines"].map((k) => [k, ratio(count(holdoutLabelled, (p) => p.truth === k && skipped(p)), count(holdoutLabelled, (p) => p.truth === k))])),
    },
    with_each_judge_on_holdout: cascades,
  };
}

const report = {
  references: REFERENCES,
  dataset: {
    sessions: { all: dataset.sessions.length, tuning: count(dataset.sessions, (s) => s.split === "tuning"), holdout: count(dataset.sessions, (s) => s.split === "holdout") },
    tool_calls_replayed: dataset.sessions.reduce((a, s) => a + s.toolCalls, 0),
    collected: describe(replay),
    tuning: describe(replay.filter((c) => c.split === "tuning")),
    holdout: describe(replay.filter((c) => c.split === "holdout")),
    hand_written_pairs: count(pairs, (p) => p.comparison.source === "hand"),
  },
  labels: {
    collected_pairs: replayPairs.length,
    both_references_agree: `${ratio(labelled.length, replayPairs.length)} (${pct(labelled.length, replayPairs.length)})`,
    labelled_all: distribution(labelled),
    labelled_tuning: distribution(labelled.filter(inSplit("tuning"))),
    labelled_holdout: distribution(labelled.filter(inSplit("holdout"))),
    disagreements: Object.fromEntries(Object.entries(disagreements).sort((a, b) => b[1] - a[1])),
    references_against_the_hand_labels: referencesOnHand,
  },
  judges,
  filters,
};
fs.mkdirSync(RESULTS, { recursive: true });
fs.writeFileSync(path.join(RESULTS, "report.json"), JSON.stringify(report, null, 1) + "\n");

// --- markdown -------------------------------------------------------------

const lines: string[] = [];
const table = (head: string[], rows: (string | number | null)[][]): void => {
  lines.push(`| ${head.join(" | ")} |`, `| ${head.map(() => "---").join(" | ")} |`, ...rows.map((r) => `| ${r.map((c) => c ?? "").join(" | ")} |`), "");
};
const d = report.dataset;
lines.push("## Dataset", "");
table(["", "Sessions", "New knowledge items", "of which had candidates", "Pairs", "Candidates per item", "Pairs from the same session", "Found by shared file or entity"], [
  ["Tuning", d.sessions.tuning, d.tuning.comparisons, d.tuning.comparisons_with_candidates, d.tuning.pairs, d.tuning.candidates_per_comparison, d.tuning.from_the_same_session, d.tuning.found_by_shared_file_or_entity],
  ["Holdout", d.sessions.holdout, d.holdout.comparisons, d.holdout.comparisons_with_candidates, d.holdout.pairs, d.holdout.candidates_per_comparison, d.holdout.from_the_same_session, d.holdout.found_by_shared_file_or_entity],
  ["Hand-written", "", d.hand_written_pairs, d.hand_written_pairs, d.hand_written_pairs, 1, "", ""],
]);
lines.push("## Labels", "", `References: ${REFERENCES.map((r) => `\`${r}\``).join(" and ")}. They agree on ${report.labels.both_references_agree} of the collected pairs.`, "");
table(["Labelled pairs", ...KINDS], [
  ["Tuning", ...KINDS.map((k) => report.labels.labelled_tuning[k] ?? 0)],
  ["Holdout", ...KINDS.map((k) => report.labels.labelled_holdout[k] ?? 0)],
]);
table(["Reference", "Matches the hand label, of 43"], Object.entries(referencesOnHand));
if (Object.keys(report.labels.disagreements).length) table([`Where they disagree (${REFERENCES.join(" / ")})`, "Pairs"], Object.entries(report.labels.disagreements).slice(0, 8));

// No judge was tuned on the collected pairs, so all of them count; the halves matter for the filters' bars.
for (const split of ["replay", "hand", "holdout", "tuning"]) {
  lines.push(`## Judges on ${split === "replay" ? "all collected pairs" : split === "hand" ? "the hand-written pairs" : `the ${split} half`}`, "");
  const all = pairs.filter(inSplit(split)).filter((p) => p.truth !== undefined);
  lines.push(`A judge that answered "unrelated" every time would be right on ${ratio(count(all, (p) => p.truth === "unrelated"), all.length)} (${pct(count(all, (p) => p.truth === "unrelated"), all.length)}).`, "");
  // A judge that was not asked about a part (the batched judges and the hand-written pairs) is left out of it.
  const here = JUDGES.filter((name) => ((judges[name] as Record<string, Scored>)[split] as Scored).pairs > 0);
  table(["Judge", "Right", "Right, top answer", "Wrongly retired", "Wrongly dropped", "Replacements retired", "…shown disputed", "…missed", "Repeats merged", "Conflicts flagged", "False disputes", "Seconds, median", "Seconds, p90", "$ per 1,000 requests"],
    here.map((name) => {
      const s = (judges[name] as Record<string, Scored & ReturnType<typeof timing>>)[split] as Scored & ReturnType<typeof timing>;
      return [`\`${name}\``, `${ratio(s.right, s.pairs)} ${pct(s.right, s.pairs)}`, `${ratio(s.rightTopAnswer, s.pairs)} ${pct(s.rightTopAnswer, s.pairs)}`, s.wronglyRetired, s.wronglyDropped, ratio(s.replacementsRetired, s.replacements), s.replacementsDisputed, s.replacementsMissed, ratio(s.repeatsMerged, s.repeats), ratio(s.conflictsFlagged, s.conflicts), s.falseDisputes, s.seconds_median, s.seconds_p90, s.usd_per_1000_requests];
    }));
  // "Right" is mostly the unrelated pairs, which a judge gets right by doing nothing. The three things the
  // judge is there to do, each with its two ways to fail: acting where it should not (type I) and not
  // acting where it should (type II).
  lines.push("Mistakes by task, best F1 first. Type I: it acted on a pair where it should not have. Type II: it did not act on a pair where it should have. F1 counts a pair acted on rightly against both kinds of mistake; \"F1, all\" pools the three tasks.", "");
  const f1 = (hit: number, typeOne: number, typeTwo: number): number => (hit + typeOne + typeTwo === 0 ? 0 : (2 * hit) / (2 * hit + typeOne + typeTwo));
  const byTask = here.map((name) => {
    const s = (judges[name] as Record<string, Scored>)[split] as Scored;
    const tasks = [
      { hit: s.replacementsRetired, typeOne: s.wronglyRetired, typeTwo: s.replacements - s.replacementsRetired, negatives: s.pairs - s.replacements, positives: s.replacements },
      { hit: s.repeatsMerged, typeOne: s.wronglyDropped, typeTwo: s.repeats - s.repeatsMerged, negatives: s.pairs - s.repeats, positives: s.repeats },
      { hit: s.conflictsFlagged, typeOne: s.falseDisputes, typeTwo: s.conflicts - s.conflictsFlagged, negatives: s.pairs - s.replacements - s.conflicts, positives: s.conflicts },
    ];
    const sum = (key: "hit" | "typeOne" | "typeTwo") => tasks.reduce((a, t) => a + t[key], 0);
    return { name, tasks, all: f1(sum("hit"), sum("typeOne"), sum("typeTwo")) };
  }).sort((a, b) => b.all - a.all);
  table(["Judge", "F1, all", "Retire: F1", "Retire: type I", "Retire: type II", "Merge a repeat: F1", "Merge a repeat: type I", "Merge a repeat: type II", "Warn of a conflict: type I", "Warn of a conflict: type II"],
    byTask.map(({ name, tasks, all }) => {
      const [retire, merge, warn] = tasks as [typeof tasks[number], typeof tasks[number], typeof tasks[number]];
      return [`\`${name}\``, all.toFixed(2), f1(retire.hit, retire.typeOne, retire.typeTwo).toFixed(2), ratio(retire.typeOne, retire.negatives), ratio(retire.typeTwo, retire.positives),
        f1(merge.hit, merge.typeOne, merge.typeTwo).toFixed(2), ratio(merge.typeOne, merge.negatives), ratio(merge.typeTwo, merge.positives), ratio(warn.typeOne, warn.negatives), ratio(warn.typeTwo, warn.positives)];
    }));
}
// --- the balanced set: what judges are ranked on ----------------------------

const balanced = balancedSet(pairs);
if (balanced.some((p) => p.comparison.source === "constructed")) {
  const ACTIONS: RelationKind[] = ["supersedes", "same", "contradicts"];
  const NAMES: Record<string, string> = { supersedes: "Retire", same: "Merge a repeat", contradicts: "Warn of a conflict" };
  lines.push("## Balanced set", "", "Every labelled repeat, replacement and conflict from the replayed and the constructed comparisons, 50 refinements and 150 unrelated pairs. Judges are ranked on this set, by F1.", "");
  table(["Pairs", ...KINDS], ["replay", "constructed"].map((source) => [source === "replay" ? "From replayed sessions" : "Constructed", ...KINDS.map((k) => count(balanced, (p) => p.comparison.source === source && p.truth === k))]));
  const targets = pairs.filter((p) => p.comparison.constructed?.target === p.candidate.id);
  const generators = [...new Set(targets.map((p) => p.comparison.constructed?.generator ?? ""))].sort();
  lines.push("Constructed pairs written, and how many both references judged to be what was intended:", "");
  table(["Intended", "Written", "Kept", ...generators.map((g) => `Kept of those \`${g}\` wrote`), "Kept, same session", "Kept, earlier session"], ACTIONS.map((kind) => {
    const mine = targets.filter((p) => p.comparison.constructed?.relation === kind);
    const kept = (list: Labelled[]) => ratio(count(list, (p) => p.truth === kind), list.length);
    return [kind, mine.length, kept(mine), ...generators.map((g) => kept(mine.filter((p) => p.comparison.constructed?.generator === g))), kept(mine.filter((p) => p.candidate.sameSession)), kept(mine.filter((p) => !p.candidate.sameSession))];
  }));
  const ranked = JUDGES.map((name) => ({ name, answers: readAnswers(name) }))
    .filter(({ answers }) => balanced.every((p) => answers.has(p.comparison.id)))
    .map(({ name, answers }) => ({ name, answers, score: f1ByKind(balanced, answers, barsOf(name)) }))
    .sort((a, b) => b.score.actions - a.score.actions);
  const skipped = JUDGES.filter((name) => !ranked.some((r) => r.name === name));
  lines.push("Type I: the judge acted this way on a pair that is something else. Type II: the pair called for it and the judge did something else, or nothing. \"F1, actions\" is the mean of the three F1s. A `batch:` judge is scored with the bars the worker uses for one call a batch: a replacement or a conflict is acted on at any confidence, a repeat at 0.8.", "");
  table(["Judge", "F1, actions", ...ACTIONS.flatMap((kind) => [`${NAMES[kind]}: F1`, `type I, of ${balanced.length - count(balanced, (p) => p.truth === kind)}`, `type II, of ${count(balanced, (p) => p.truth === kind)}`]), "Refinement: F1"],
    ranked.map(({ name, score }) => [`\`${name}\``, score.actions.toFixed(2), ...ACTIONS.flatMap((kind) => [score.kinds[kind].f1.toFixed(2), score.kinds[kind].typeOne, score.kinds[kind].typeTwo]), score.kinds.refines.f1.toFixed(2)]));
  if (skipped.length) lines.push(`Not ranked, because they have not answered every comparison of the set: ${skipped.map((n) => `\`${n}\``).join(", ")}.`, "");
  // Whether a judge finds constructed pairs more easily than real ones, or one writer's more easily than the other's.
  const found = (list: Labelled[], answers: Map<string, JudgeAnswer>, name: string) => {
    const s = f1ByKind(list, answers, barsOf(name));
    return ratio(ACTIONS.reduce((a, k) => a + s.kinds[k].hit, 0), ACTIONS.reduce((a, k) => a + s.kinds[k].positives, 0));
  };
  const positives = balanced.filter((p) => ACTIONS.includes(p.truth as RelationKind));
  lines.push("Repeats, replacements and conflicts acted on rightly, by where the pair comes from:", "");
  const replaced = positives.filter((p) => p.truth === "supersedes");
  table(["Judge", "Real", "Constructed", ...generators.map((g) => `Written by \`${g}\``), "Replacements retired, same session", "Replacements retired, earlier session"], ranked.map(({ name, answers }) => [
    `\`${name}\``, found(positives.filter((p) => p.comparison.source === "replay"), answers, name), found(positives.filter((p) => p.comparison.source === "constructed"), answers, name),
    ...generators.map((g) => found(positives.filter((p) => p.comparison.constructed?.generator === g && p.comparison.constructed.target === p.candidate.id), answers, name)),
    found(replaced.filter((p) => p.candidate.sameSession), answers, name), found(replaced.filter((p) => !p.candidate.sameSession), answers, name),
  ]));
  (report as Record<string, unknown>).balanced = { pairs: balanced.length, judges: Object.fromEntries(ranked.map(({ name, score }) => [name, score])) };
  fs.writeFileSync(path.join(RESULTS, "report.json"), JSON.stringify(report, null, 1) + "\n");
}

lines.push("## What a session costs", "");
table(["Judge", "Requests per session", "Judge seconds per session", "$ per session"], JUDGES.map((name) => {
  const s = (judges[name] as { per_session: { requests: number; seconds: number; usd: number | null } }).per_session;
  return [`\`${name}\``, s.requests, s.seconds, s.usd];
}));
lines.push("## Filters, bar set on the tuning half, tested on the holdout half", "");
table(["Filter", "Bar", "Pairs skipped", "Items needing no request", "Unrelated skipped", "Repeats lost", "Replacements lost", "Conflicts lost", "Refinements lost", "ms per item", "$ per 1,000 items"],
  Object.entries(filters).map(([name, f]) => {
    const h = f.holdout as { pairs_skipped: string; comparisons_needing_no_request: string; unrelated_skipped: string; lost: Record<string, string> };
    return [name, f.bar as number, h.pairs_skipped, h.comparisons_needing_no_request, h.unrelated_skipped, h.lost.same ?? "", h.lost.supersedes ?? "", h.lost.contradicts ?? "", h.lost.refines ?? "", f.ms_per_comparison as number, f.usd_per_1000_comparisons as number];
  }));
fs.writeFileSync(path.join(RESULTS, "report.md"), lines.join("\n"));
console.log(lines.join("\n"));
