# Judge benchmark: who should decide how new knowledge relates to old

Every new piece of knowledge is compared with the existing knowledge it might
repeat, replace, refine or contradict (`src/pipeline/evolution.ts`). A model
gives the verdict, and that call is most of the model calls a session makes.
This benchmark measures the judges that could give it, and the cheap signals
that could decide a pair needs no verdict at all, on comparisons a real store
produces.

It replaces the 43 hand-written pairs of `eval/llm/relations.ts` as the place
to compare judges. Those pairs are still here, as a third set: they are the
hard cases, and the set the prompt and thresholds were tuned on.

## Where the pairs come from

[SWE-ContextBench](https://github.com/jiayuanz3/SWEContextBench) ships 300
recorded Claude Code sessions, each solving one SWE-bench task, in 12 Python
repositories. `collect.ts` replays a number of them per repository, in the
order the tasks were filed, through relate-memory's hooks into **one store per
repository**, so the store grows as it would for someone working there. The
worker runs with `RELATE_MEMORY_COMPARISON_LOG` set and writes down every new
knowledge item with the candidates it was compared against: what shared a file
or an entity with it, and what only read alike.

Sessions that edit a source file another recorded session also edits are taken
first. A developer's sessions in one repository overlap more than random tasks
do, and a comparison between unrelated tasks is the easy case.

`build.ts` turns the logs into `data/dataset.json` and splits the sessions in
two by a hash of the task id: a **tuning** half for setting bars, a **holdout**
half that is only scored. A session's comparisons stay together.

## Constructed pairs

78 sessions gave 17 repeats, 9 replacements and 1 conflict: too few to rank
judges by F1. `construct.ts` writes more of those three. It starts from a real
comparison, keeps one existing item as the target and up to three others
untouched, and has one of the two reference models write a new item that
repeats, replaces or conflicts with the target, in the style of the real new
item it takes the place of. The result is `data/constructed.jsonl`. A
constructed pair is labelled like a collected one, by the references agreeing,
and the target is kept only when they agree on what it was written to be.

The report's **balanced set** is what judges are ranked on, by F1: every
labelled repeat, replacement and conflict from both sources, 50 refinements and
150 unrelated pairs. The hand-written pairs are not in it.

## Labels

Nobody labelled the collected pairs by hand. Two stronger models from different
providers judge every comparison with the same prompt the judges get, and a
pair's label is the relation both give it. Pairs they disagree on have no label
and are left out of the scores that need one; the report says how many there
are and where the two differ. The same two models are also scored against the
43 hand labels, which says how far to trust them.

## What is measured

A judge is scored by what the worker would do with its answers, under the
worker's thresholds:

| Measure | What it means for the agent |
| --- | --- |
| Wrongly retired | Knowledge that still holds is hidden |
| Wrongly dropped | A new item is thrown away as a repeat |
| Replacements retired, shown disputed, missed | Whether stale knowledge leaves, stays with a warning, or stays with none |
| Repeats merged | Whether the store fills with duplicates |
| False disputes | Warnings on knowledge that is fine |
| Seconds a request, $ per 1,000 requests | What a verdict costs |
| Requests, seconds and $ a session | What that adds up to |

A filter is scored by how many pairs, and how many whole comparisons, it rules
out on the holdout half with its bar set on the tuning half, and by which
links it loses doing so.

## Running it

```bash
export JB_WORK=$HOME/judge-bench-work          # outside this repository
git clone --depth 1 https://github.com/jiayuanz3/SWEContextBench.git $JB_WORK/repo
node eval/judge-bench/collect.ts --work $JB_WORK --plan      # which sessions; no model calls
node eval/judge-bench/collect.ts --work $JB_WORK             # the replays
node eval/judge-bench/build.ts --work $JB_WORK               # writes data/dataset.json

# references, then the judges and filters to compare
node --env-file=.env eval/judge-bench/judge.ts sdk:claude-sonnet-5-5 chat:gpt-6.2-sol
node --env-file=.env eval/judge-bench/judge.ts sdk:claude-haiku-5-5 chat:gpt-6-luna decisions chat:gpt-5.4-nano
node --env-file=.env eval/judge-bench/filters.ts
node eval/judge-bench/report.ts

# more repeats, replacements and conflicts; then every judge again, which asks only what is new
node --env-file=.env eval/judge-bench/construct.ts --plan
node --env-file=.env eval/judge-bench/construct.ts
node --env-file=.env eval/judge-bench/judge.ts sdk:claude-sonnet-5-5 chat:gpt-6.2-sol --split constructed
```

`tune.ts` searches the worker's confidence bars for each judge on the tuning
half of the balanced set and scores them on the holdout half, from the saved
answers. A judge named `first:<a>+<b>` is two in a row, also put together from
saved answers: `a` clears a comparison when it calls every item unrelated, and
`b` judges the rest. `first:decisions+sdk:claude-haiku-5-5` is the worker's
`RELATE_MEMORY_JUDGE=decisions-first`.

`data/dataset.json` and `results/` are committed, so a new judge can be added
with the last three commands alone. A judge is `sdk:<claude model>` (through
the Agent SDK, as the worker calls its judge by default), `chat:<openai model>`
(chat completions, same prompt and output schema) or `decisions` (the worker's
optional judge, `src/extract/decisions.ts`). Runs pick up where they stopped.

Decision models that run on this machine are judges too. They answer a fixed
question with a probability for each answer and write no text:

```bash
ollama pull tev1 && ollama pull tev1:0.8b && ollama pull nimble     # Ollama 0.35 or later
node eval/judge-bench/judge.ts s1:tev1 s1:tev1:0.8b s1:nimble

# Laya and GLiNER2.5-Decide are Python packages; keep the environment outside this repository
uv venv $JB_WORK/py/.venv && uv pip install --python $JB_WORK/py/.venv/bin/python "laya[serve]" "gliner2[local]"
LAYA_PORT=8765 LAYA_MODELS=english $JB_WORK/py/.venv/bin/laya-serve &
node eval/judge-bench/judge.ts s1:laya@8765
$JB_WORK/py/.venv/bin/python eval/judge-bench/py_judges.py gliner
$JB_WORK/py/.venv/bin/python eval/judge-bench/py_judges.py laya-vega
```

`s1:<model>[@port]` calls a server that speaks `/v1/systemone` (Ollama on
11434 by default): the rules and the new item are the state, and each existing
item is one question with the five relations as its answers. `s1p:` puts the
whole pair in every question instead, as the `decisions` judge does. The
probability of the chosen answer is used as the confidence.

The replays make real Haiku calls through the Agent SDK, about two to three
minutes and a few cents a session. The OpenAI judges need `OPENAI_API_KEY`.

### Fewer judge calls

The worker makes one judge call for each new knowledge item. Two scripts
measure making fewer. Both need to know which items were new together, which
`batches.ts` reads back from the replays' worker logs:

```bash
node eval/judge-bench/batches.ts --work $JB_WORK                      # no model calls
node --env-file=.env eval/judge-bench/batch.ts sdk:claude-haiku-5-5   # one judge call an extraction batch
node eval/judge-bench/inline.ts run --work $JB_WORK                   # the judge inside the extraction call
node --env-file=.env eval/judge-bench/inline.ts label
node eval/judge-bench/inline.ts score
```

`batches.ts` writes `data/batches.json`, the comparisons of each extraction
batch, and, in the work folder, what each extraction call read. It rebuilds
those by running the recorded sessions through the capture service with an
extractor that only writes down its input.

`batch.ts` keeps the benchmark's pairs and changes only the request: one prompt
lists a batch's existing items once and every new item with the ids to compare
it with. Its answers are saved as the judge `batch:<model>`. A constructed
comparison is judged in the batch of the real comparison it was written from,
and a hand-written one is a call of its own. This is now how the worker asks
its default judge, and the prompt and answer format are the worker's
(`RELATION_BATCH_SYSTEM_PROMPT` in `src/extract/prompt.ts`). `report.ts` scores
a `batch:` judge with the bars the worker uses for it: a replacement or a
conflict is acted on at any confidence, a repeat at 0.8.

`inline.ts` repeats each batch's extraction call with the existing items listed
and a relation asked for with every new item. The items it lists are the ones
the separate judge was shown, so it measures the judging and not the search for
candidates. The call writes its own items, so `label` has the two reference
judges judge those, and `score` counts what happened to each existing item
under each way of judging. Only replayed pairs can be used here: a constructed
item has no tool calls to extract it from. `inline.ts run --plain` is the control:
the worker's extraction prompt as it is, shown the same items.

`twocall.ts` measures splitting extraction differently: a first call that
writes the events from the request, the agent's own text and the tool calls
without their results, and leaves leads; and a second that runs only when there
are leads, reads the results they point to and the existing knowledge, and
writes the knowledge with its relations.

```bash
node eval/judge-bench/twocall.ts prepare --work $JB_WORK              # no model calls
node eval/judge-bench/twocall.ts run --work $JB_WORK --arm said       # the agent's text without its thinking
node eval/judge-bench/twocall.ts run --work $JB_WORK --arm thinking
node eval/judge-bench/twocall.ts score --work $JB_WORK
node eval/judge-bench/twocall.ts grade --work $JB_WORK --sample 40    # claude-sonnet-5-5, blind, against today's extraction
node eval/judge-bench/twocall.ts grades
```

`prepare` reads each replayed session's transcript for the agent's text and a
copy of each repository's store for what today's pipeline wrote and what was
known when a batch ran. The existing items shown to the second call are chosen
from the first call's output, before any knowledge is written. `score` compares
with today's pipeline: calls, cost, what was written, which results were shown,
and what was retired. Results are in `results/twocall`.

A judge named `noconf:<judge>` is asked without a confidence: the line that asks
for one is cut from the prompt and the field from the schema, and its answers
are saved as fully sure, so every verdict is acted on.
`judge.ts noconf:sdk:claude-haiku-5-5` asks a call an item,
`batch.ts noconf:sdk:claude-haiku-5-5` a call a batch.

## What it does not show

- The labels are two models agreeing, not a person's judgement. Where both are
  wrong the same way, the benchmark is wrong with them.
- The sessions are SWE-bench tasks solved one at a time by an agent, each in a
  fresh checkout. Nobody in them changes their mind, sets a convention or comes
  back to yesterday's work, so replacements and repeats are rarer than in a
  store someone lives in. The hand-written pairs cover those cases, and they
  are not a sample of anything.
- The constructed pairs are written to be clear and kept when two strong models
  agree, so they are easier than real ones: judges that act on 9 in 10 of them
  act on 4 to 8 in 10 of the real ones. F1 on the balanced set ranks judges; it
  is not the F1 a store would see, where 1% of pairs call for an action.
- The prompt and the thresholds were tuned for Haiku. Another judge is measured
  with a prompt that was not written for it.
- Seconds for `sdk:` judges include starting a process for every call, which is
  how the worker calls them. They do not say how fast the model is.
- The local models were asked with the rules written for Haiku as their
  guidance and nothing tuned for them. Their seconds are from one laptop.
