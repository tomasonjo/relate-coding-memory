/**
 * Sets the worker's confidence bars for each judge on the tuning half and scores them on the holdout half.
 *
 *   node eval/judge-bench/tune.ts [--judges a,b] [--bars same=0.8,supersedes=0.8,contradicts=0.6]
 *
 * No model calls: it rereads the answers judge.ts saved. A setting is the three bars a verdict
 * has to clear to change the graph (src/pipeline/evolution.ts). The search takes the setting
 * with the best F1 on the tuning half of the balanced set, among those that retire and drop no
 * more real items wrongly than the bars in use do, on the tuning half of every real pair. The
 * balanced set is half action pairs and a store is 1%, so F1 alone would buy recall with
 * mistakes a store pays far more for. With --bars it scores that setting and searches nothing.
 */
import { MIN_CONFIDENCE } from "../../src/pipeline/evolution.ts";
import type { ConfidenceBars } from "../../src/pipeline/evolution.ts";
import { balancedSet, f1ByKind, halfOf, hasAnswers, label, loadDataset, readAnswers, score } from "./lib.ts";
import type { JudgeAnswer, Labelled } from "./lib.ts";

const argv = process.argv.slice(2);
const flag = (name: string): string | undefined => (argv.includes(name) ? argv[argv.indexOf(name) + 1] : undefined);
const REFERENCES = ["sdk:claude-sonnet-5-5", "chat:gpt-6.2-sol"];
const JUDGES = (flag("--judges") ?? "sdk:claude-haiku-5-5,first:decisions+sdk:claude-haiku-5-5,chat:gpt-6-luna,decisions,chat:gpt-5.6-luna,chat:gpt-4.1-mini,chat:gpt-5.4-mini,chat:gpt-5.4-nano,s1:nimble,s1:tev1").split(",").filter(hasAnswers);
const given = flag("--bars");

const pairs = label(loadDataset(), REFERENCES);
const balanced = balancedSet(pairs);
const real = pairs.filter((p) => p.comparison.source === "replay" && p.truth !== undefined);
const half = (list: Labelled[], which: string) => list.filter((p) => halfOf(p.comparison) === which);

const steps = (from: number, to: number): number[] => Array.from({ length: Math.round((to - from) / 0.05) + 1 }, (_, i) => Number((from + i * 0.05).toFixed(2)));
const GRID: ConfidenceBars[] = steps(0.5, 0.95).flatMap((supersedes) => steps(0.5, 0.95).flatMap((same) => steps(0.3, 0.8).filter((contradicts) => contradicts <= supersedes).map((contradicts) => ({ same, supersedes, contradicts, refines: MIN_CONFIDENCE.refines }))));

function measure(answers: Map<string, JudgeAnswer>, bars: ConfidenceBars, which: string) {
  const f = f1ByKind(half(balanced, which), answers, bars);
  const r = score(half(real, which), answers, () => false, bars);
  return { f1: f.actions, retire: f.kinds.supersedes.f1, merge: f.kinds.same.f1, warn: f.kinds.contradicts.f1, wronglyRetired: r.wronglyRetired, wronglyDropped: r.wronglyDropped, falseDisputes: r.falseDisputes, found: r.replacementsRetired + r.repeatsMerged + r.conflictsFlagged, toFind: r.replacements + r.repeats + r.conflicts };
}

const show = (b: ConfidenceBars) => `same ${b.same}, supersedes ${b.supersedes}, contradicts ${b.contradicts}`;
const row = (m: ReturnType<typeof measure>) => `${m.f1.toFixed(2)} | ${m.retire.toFixed(2)} | ${m.merge.toFixed(2)} | ${m.warn.toFixed(2)} | ${m.wronglyRetired} | ${m.wronglyDropped} | ${m.falseDisputes} | ${m.found}/${m.toFind}`;
console.log(`Balanced set: ${half(balanced, "tuning").length} pairs in the tuning half, ${half(balanced, "holdout").length} in the holdout half. Real pairs: ${half(real, "tuning").length} and ${half(real, "holdout").length}.`, "");
console.log("| Judge | Bars | Half | F1, actions | Retire: F1 | Merge: F1 | Warn: F1 | Real items wrongly retired | Real items wrongly dropped | False warnings on real pairs | Real action pairs acted on rightly |");
console.log("| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |");
for (const name of JUDGES) {
  const answers = readAnswers(name);
  if (!balanced.every((p) => answers.has(p.comparison.id))) continue;
  let best = MIN_CONFIDENCE;
  if (given) best = { ...MIN_CONFIDENCE, ...Object.fromEntries(given.split(",").map((part) => [part.split("=")[0], Number(part.split("=")[1])])) };
  else {
    const now = measure(answers, MIN_CONFIDENCE, "tuning");
    let bestScore = now;
    for (const bars of GRID) {
      const m = measure(answers, bars, "tuning");
      if (m.wronglyRetired > now.wronglyRetired || m.wronglyDropped > now.wronglyDropped) continue;
      // Better F1 first; then fewer false warnings; then the higher bars, which act less.
      const better = m.f1 > bestScore.f1 + 1e-9 || (Math.abs(m.f1 - bestScore.f1) <= 1e-9 && (m.falseDisputes < bestScore.falseDisputes || (m.falseDisputes === bestScore.falseDisputes && bars.supersedes + bars.same + bars.contradicts > best.supersedes + best.same + best.contradicts)));
      if (better) [best, bestScore] = [bars, m];
    }
  }
  for (const which of ["tuning", "holdout"]) {
    console.log(`| \`${name}\` | in use: ${show(MIN_CONFIDENCE)} | ${which} | ${row(measure(answers, MIN_CONFIDENCE, which))} |`);
    console.log(`| \`${name}\` | ${given ? "given" : "tuned"}: ${show(best)} | ${which} | ${row(measure(answers, best, which))} |`);
  }
}
