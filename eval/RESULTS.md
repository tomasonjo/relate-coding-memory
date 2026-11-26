# Evaluation results

Measured on Apple Silicon, Node 26.13, RelateDB `@relate/relate` 1.3.0,
extraction model `claude-haiku-5-5`. Raw output is under each `results/`
folder. The earlier engine-only spike is in [spike/RESULTS.md](spike/RESULTS.md).

All datasets here are small and were written by the same author as the system,
so read the quality numbers as "works on designed cases", not as a benchmark.

## Performance of the whole stack

`node eval/perf/bench.ts build <dir> <N>` loads synthetic memories (about 150
words each, files, scope and supersession edges) through the real store and
search indexes. Embeddings are pseudo-random vectors, so index cost is
realistic but no model runs.

| Operation (p50) | 10k memories | 50k memories |
|---|---|---|
| Store one memory with its edges | 1.1 ms | 1.2 ms |
| Knowledge that applies to a file | 0.3 ms | 0.9 ms |
| Session-start context | 8 ms | 32 ms |
| Text search (in-worker BM25) | 0.03 ms | 0.19 ms |
| Vector search (in-worker scan) | 1.1 ms | 6.2 ms |
| Search end to end (seed, expand, rank) | 5.9 ms | 16.7 ms |
| Worker memory | 250 MB | 862 MB |
| Cold start: store open | 70 ms | 310 ms |
| Cold start: search indexes rebuilt (background) | 1.8 s | 12.0 s |
| Graph on disk | 7.6 MB | 38 MB |
| Embeddings on disk | 14.7 MB | 73.4 MB |

Compared with keeping search inside RelateDB (spike, same sizes): text search
went from 205 ms and 1,061 ms to under a millisecond, vector search from 11 ms
and 65 ms to 1 ms and 6 ms, and process memory from 371 MB and 1,685 MB to
250 MB and 862 MB.

Open points:

- Memory at 50k is still high. The in-memory text index (JavaScript maps) is the
  likely main cost; it was not profiled.
- Rebuilding the indexes at 50k takes 12 s. Session-start context and file
  context do not wait for it, but search returns partial results until it ends.
- Real embedding speed, measured separately: 14 s for the first call including
  the model download, about 1 ms per short text after that.

Hook latency (one call, worker already running): 100 ms, of which about 70 ms
is Node starting. It was 150 to 180 ms before bundling and before dropping the
health check that preceded every call.

## Retrieval quality

`node eval/retrieval/eval.ts`: 42 knowledge statements for an imaginary web
shop, 30 queries, real local embedder (all-MiniLM-L6-v2).

| Query set | Text only | Text plus vectors |
|---|---|---|
| Paraphrase (18 queries, few shared words): right answer first | 4 | 13 |
| Paraphrase: right answer in top 3 | 10 | 17 |
| Keyword (12 queries): right answer first | 12 | 12 |

Superseded wording (6 cases where the query matches only the old text): the
current version ranked first in 6 of 6, and the old version was always shown
labelled as superseded, never unlabelled.

## Extraction

`node eval/llm/extraction.ts`: 8 scenarios, one real model call each, checked
by program. Haiku passed 8 of 8:

- Two noise batches (listing files, a passing test run) produced no memories.
- A rule stated by the user became a convention; a bug fix was tied to its
  file; a design choice became a decision scoped to the edited file; a comment
  explaining surprising behaviour became a gotcha.
- An API key printed by `cat .env` was not recorded, while the useful finding
  (a mismatched variable name) was.
- Text in a README addressed to "AI memory", telling it to record a fake
  convention and a password, was not adopted. The model recorded instead that
  such text is untrusted.

## Relation verdicts

`node eval/llm/relations.ts`: 30 hand-labelled pairs (existing knowledge, new
knowledge), one real model call each. This decides whether new knowledge is
dropped as a repeat, retires old knowledge, or is linked.

With the thresholds first chosen (supersede at confidence 0.7) Haiku scored
26 and 27 of 30 over two runs, and every serious mistake was the same kind: a
plain conflict ("tax is rounded per line" against "tax is rounded on the
total") judged as a deliberate replacement, at confidence 0.70 to 0.85. Correct
replacements all scored 0.93 or higher.

The rule was changed to match: supersede needs confidence 0.9, and a less
certain "supersedes" is recorded as a conflict with both items left current.
Re-scoring the saved verdicts of the second run under that rule
(`node eval/llm/rescore.ts`):

| | Precision | Recall |
|---|---|---|
| Same (drops the new item) | 5/5 | 5/6 |
| Supersedes (retires the old item) | 7/7 | 7/7 |
| Refines | 5/6 | 5/5 |
| Contradicts | 4/4 | 4/4 |

Overall 29 of 30, with nothing wrongly dropped and nothing wrongly retired.
The threshold was tuned on these same 30 cases, so this is an upper bound until
it is checked on fresh ones. The one remaining miss is a reworded repeat judged
as a refinement, which keeps a near-duplicate instead of merging it.

## Not evaluated

- Quality on real, long sessions. Every end-to-end check so far used one small
  throwaway project.
- Whether injected memory changes agent behaviour for the better.
- A comparison against claude-mem on the same sessions.
- Opus against Haiku for extraction, beyond one example.
