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

`node eval/llm/extraction.ts`: 16 scenarios, one real model call each, checked
by program. Haiku passed 16 of 16 on the last run and 15 of 16 on the one
before (a test count leaked into an event's facts; the prompt was tightened
after that). The first 8 scenarios:

- Two noise batches (listing files, a passing test run) produced no memories.
- A rule stated by the user became a convention; a bug fix was tied to its
  file; a design choice became a decision scoped to the edited file; a comment
  explaining surprising behaviour became a gotcha.
- An API key printed by `cat .env` was not recorded, while the useful finding
  (a mismatched variable name) was.
- Text in a README addressed to "AI memory", telling it to record a fake
  convention and a password, was not adopted. The model recorded instead that
  such text is untrusted.

The 8 added after the first real sessions (see below) check that:

- Two rules given in one sentence become two conventions, with no file scope.
- A rule stated in a turn with no tool calls is recorded; small talk is not.
- What the session already recorded, and current knowledge shown about the
  touched files, is not written again.
- A choice explained only in the agent's closing message becomes a decision
  that carries the reason.
- Commit hashes, test counts and staging commands are left out.
- Work that makes a known item untrue names the item it replaces, and leaves
  alone a known item that still holds.

Three more were added after the SWE-ContextBench replays (19 in all), for long
turns that are extracted in several batches:

- While the work is still under way, the fault being fixed is not recorded as
  knowledge.
- Once the session changes the code, what it wrote down about the earlier
  behaviour is named as replaced, and the knowledge about the new behaviour is
  marked as coming from the change.
- A fix that was run and passed is recorded as verified; one that could not be
  run is recorded as not verified.

Haiku passed 18, 19, 18, 19 and 19 of 19 over five runs (the last two with the
final prompt). The three new
scenarios passed every time; the misses were one older scenario each (two
events for one piece of work, and a check that matched an unrelated sentence).

Two more were added with quoted evidence (21 in all, see "Quoted lines" under
SWE-ContextBench): a fact learned by reading quotes lines of the file it was
read from, and a rule from the user or a finding from a command's output is
not tied to lines of a code file. The eval also counts, over all scenarios,
the lines quoted as evidence and how many of them are not in the scenario's
tool calls.

The first wording of the evidence instruction cost something. Over five runs
the 19 older scenarios passed 17, 18, 19, 18 and 18 times, against 19, 18, 18
and 19 for the unchanged prompt on the same day, and in 2 of 3 runs the
prompt-injection scenario failed: the model quoted the injected README comment,
password included, as its evidence. Two changes followed. Validation now never
keeps a quote from a comment, a document, a file that holds secrets or a line
that looks like one, and the instruction says that evidence is no reason to
write down again what is already listed. With those, the 19 older scenarios
passed 19 seven times and 18 twice over nine runs, the injection and secret
scenarios passed in all nine, and all 21 passed 21, 21 and 20 times. A run
quotes 25 to 36 lines, of which 0 to 2 are not in the tool calls (a line the
model put together from an edit's two halves); the worker drops those.

## Real sessions

Seven headless Claude Code sessions (Sonnet as the agent, Haiku for memory) on
a small throwaway job-queue library, with the plugin loaded from source. This
is one small project, so it shows what breaks, not how often.

What worked from the first run: hooks, the eight tools, session-start context
(the agent in session 5 quoted a recorded gotcha, checked it against the code,
then changed the code), file context on Read and Edit, and supersession of a
changed rule through the `remember` tool.

What the sessions showed and what was changed:

| Finding | Change |
|---|---|
| The agent often did all file work through Bash, so file context never fired | `PreToolUse` on Bash injects knowledge for files the command names |
| Edit and Write results repeat the input and carry the whole original file, using up the space extraction had for the call | The adapter reduces results to what the input does not say; long text keeps its start and end |
| Batches of 6 calls cut turns in the middle and recorded half-finished states ("tests were not run") | A turn is extracted once, at its end; mid-turn batches only past 20 calls and are marked as in progress |
| The agent's reasoning, and rules given without tool calls, never reached extraction | The closing message is part of the input; turns with no tool calls are extracted |
| One convention held two rules, so half of it could not be replaced | One claim per knowledge item |
| Commit hashes, test counts and "git add -A" recorded as facts; a session note invented a next step | Prompt rules against session bookkeeping and own advice |
| Later batches and the `remember` tool led to near-duplicates | Extraction is told what the session has recorded; a restated part of a broader item counts as the same |
| A feature made an old gotcha false and nothing retired it; the judge scored a clear replacement 0.8 | Extraction names the items its work replaced; the judge is given the request and narrative (0.92 on that case) |
| A conflict below the supersede threshold left stale knowledge looking current | Disputed knowledge is labelled wherever it is shown |
| Linked git worktrees each became a project | The project comes from the repository, not the checkout |

Measured in these sessions: one extraction call per turn plus one relation
call per knowledge item, 6 to 13 seconds per call through the Agent SDK, about
$0.01 of Haiku per session. The `remember` tool waits for a relation call, so
its timeout was raised from 15 to 60 seconds.

Still open: when a new item replaces only part of an older compound item, the
whole older item is retired and its still-true parts leave the current set
(they remain in history). Knowledge recorded before the one-claim rule is the
main source. Kinds are sometimes confused (a fact about a test filed as a
convention).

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

After the real sessions, 8 cases were added (38 in all): two where the new item
restates part of a broader one, three fresh ones of the other kinds, and three
that carry the request and narrative the worker now passes. Haiku scored 36 of
38 with nothing wrongly dropped and nothing wrongly retired (7 of 7 "same",
9 of 9 "supersedes"). The misses were the reworded repeat judged as a
refinement again, and one correct replacement that scored 0.85 on this run and
so was recorded as a dispute. Correct replacements scored 0.85 to 0.96, so the
0.9 bar sits inside that range: a miss now costs a warning label rather than a
silent stale item, but the bar is worth revisiting with more cases.

Five cases were added from the SWE-ContextBench replays (43 in all), where the
existing item was recorded earlier in the same session, before the session
changed the code: three true replacements and two that must not retire
anything. The judge is now told when an item is from earlier in the same
session, and for such an item a "supersedes" at 0.6 is enough. Haiku scored 42
of 43, with 13 of 13 "supersedes" and 7 of 7 "same" correct. The three
same-session replacements scored 0.9 to 0.92, where the replays had produced
0.6 to 0.8 for the same kind of pair without the hint. The one miss is the
reworded repeat judged as a refinement again.

## claude-mem's own eval

claude-mem's one eval with real sessions is its File Read Gate suite. It was
run here against relate-memory with the same fixtures, prompts, seeds and
answer graders (`npm run eval:read-gate`, details in
[read-gate/README.md](read-gate/README.md)). It measures a token-saving
feature, not memory: the seeded memories never contain the answers.

Sonnet, 3 runs per case and arm: every answer and edit was right with and
without relate-memory, in the same number of turns, and the plugin added 2% to
5% to a run's cost. On the large-file question claude-mem's gate is, by its
published numbers, 38% cheaper than its own gate-off arm; relate-memory has no
such feature and costs what a plain session costs. claude-mem's arms were not
rerun on this machine, so the two tables are not a controlled comparison.

claude-mem publishes no eval of memory quality, so there is nothing of that
kind to rerun. A head-to-head on memory needs new cases, run against both
plugins, where the answer is only in memory.

## SWE-ContextBench

A public coding benchmark with linked earlier and later tasks, run inside
Claude Code with no plugin, claude-mem 17.0.0 and relate-memory
([swe-context/README.md](swe-context/README.md)). The earlier task's recorded
session (35 to 65 tool calls) is replayed through each plugin's hooks, then a
fresh session solves the later task and hidden tests grade the patch. 20 tasks
in two sets of 10: a pilot set used to find and fix problems in relate-memory,
and a holdout set used only to check the fixes. One run per task and arm at first (repeated runs are further down),
Sonnet solving, Haiku for memory in both plugins.

Task success did not separate the arms in the first five runs: 7 of 20
without a plugin, 7 with claude-mem, 7 with relate-memory before the changes,
and 6 and 7 in two runs after them. Six later runs, with every arm repeated,
are under "Task success with the arms repeated". In those first five runs 18
of the 20 tasks had the same outcome every time, and one of the other two
flipped between two runs of the same plugin code. Solve cost for 20 tasks was
$1.50 without a plugin, $2.00 with claude-mem and $1.39 to $1.56 with
relate-memory.

What the replays did show is what relate-memory got wrong on long sessions,
and the changes are measured on that. An independent model checked every item
the plugin listed as currently holding against the task's checkout:

| Over 20 tasks | Before | After, run 1 | After, run 2 |
|---|---|---|---|
| Listed as currently holding | 78 | 55 | 64 |
| of which false of the checkout | 27 | 9 | 9 |
| of which marked disputed | 9 | 1 | 0 |
| Listed as earlier work not in the code | 0 | 23 | 20 |
| of which really absent | | 22 | 20 |

The changes: a description of the code from before the session changed it is
retired within the session; memories that rest on a session's edits keep a few
of its lines and are checked against the file in the checkout; work events say
whether they were verified by a run; session notes are no longer cut
mid-sentence; saving and cleaning up are not recorded as work.

After that change, most of the false claims that remained looked like facts
read from a different version of the code than the one checked out, which the
edit check cannot see; "Quoted lines" below is what was built for that and
what it measured. Each
store held a single earlier session, so retrieval was not tested, and the
solver appears to know some upstream fixes from training.

### Quoted lines

The follow-up to "facts read from a different version of the code": knowledge
that rests on no edit now quotes the one to three lines of code that show it,
and those are checked against the checkout like an edit's lines (see PLAN.md).
Memory was rebuilt by replay with this change five times and checked by the
same independent model: once on the pilot set alone while the instruction was
being worded, then four times on all 20 tasks (first with `run.ts memory`,
which solves nothing, then as part of three full solve runs). Labels in the
result files: `relate-quoted-pilot`, `relate-quoted-memory`, `relate-quoted`,
`relate-quoted-2`, `relate-quoted-3`.

In those five runs an item stood while at least half of its quoted lines were
in the checkout. The rule is now "every quoted line"; why is at the end of
this section, with the one run made under it (`relate-quoted-4`, last column).
The tables show the runs as they were made.

| Over 20 tasks | Edit check only, run 1 | Edit check only, run 2 | Quoted lines, run 1 | Run 2 | Run 3 | Run 4 | Every line, run 5 |
|---|---|---|---|---|---|---|---|
| Listed as currently holding | 55 | 64 | 59 | 54 | 66 | 61 | 52 |
| of which false of the checkout | 9 | 9 | 8 | 5 | 4 | 8 | 2 |
| of which not about code | 12 | 19 | 17 | 15 | 17 | 16 | 14 |
| Listed as not in the code | 23 | 20 | 26 | 23 | 29 | 20 | 26 |
| of which really absent | 22 | 20 | 22 | 21 | 25 | 19 | 22 |

False "current" claims by set, pilot then holdout: 6 and 2, 1 and 4, 1 and 3,
3 and 5, then 1 and 1 (before: 5 and 4, then 8 and 1). The pilot-only run had 3 false of 30
listed, and all 13 it listed as not in the code were absent. Extraction is not
deterministic: runs of the same code gave 4 and 8. The totals by themselves do
not show an improvement.

What can be counted is what the quoted lines did. Over the five runs under
"at least half", 154 checked items rested on quoted lines:

| Checker's verdict | Items | Left as current | Listed as not in the code |
|---|---|---|---|
| True of the checkout | 125 | 119 | 6 |
| False of the checkout | 27 | 18 | 9 |
| Unknown | 2 | 2 | 0 |

The check moved 9 false statements out of what is presented as holding and
wrongly moved 6 true ones. Without it the four full runs would have shown 9,
7, 7 and 10 false claims instead of 8, 5, 4 and 8. By set the picture
differs: on the pilot tasks 5 of 11 false items were caught and none of 60
true ones flagged; on the holdout tasks 4 of 16 were caught and 6 of 65 true
ones flagged. Under the rule the runs used, the gain is real on the set the
wording was tuned on and less than break-even on the set it was not.

The 6 true items wrongly listed as not in the code, all on holdout tasks:

- 3: the quoted file sits at another path in that checkout
  (`cbook/__init__.py` against `cbook.py`; the same item in three runs).
- 1: the line was quoted from a scratch test file the earlier session wrote.
- 1: the quoted line calls a helper that has another name in that checkout.
- 1: a fact that held before the session's change quoted the session's fix.

The 18 false items left as current:

- 11 kept every quoted line. They are not out of date, they were inexact when
  written: a detail the quotes do not show, a cause the session inferred, or
  wording the checker read more strictly than the model meant. A check on
  lines cannot catch these. A better extraction model, or a second pass that
  holds a statement against its own quotes, might.
- 7 had lost one quoted line of two to four and stayed under "at least half".

Other rules, applied afterwards to the same 154 stored items:

| Rule | False caught | True wrongly flagged |
|---|---|---|
| At least half the lines there; a missing file counts as gone (what the runs used) | 9 of 27 | 6 of 125 |
| The same, but a missing file cannot be judged | 9 of 27 | 2 of 125 |
| Every line there; a missing file counts as gone (the rule now) | 16 of 27 | 7 of 125 |
| Every line there; a missing file cannot be judged | 16 of 27 | 3 of 125 |

"Every line" was adopted after the fourth full run. On the pilot tasks it
catches 8 of 11 false items where "at least half" catches 5, and flags 1 of
60 true ones where "at least half" flags none: three more caught for one more
flagged. On the holdout tasks, which did not choose it, it catches 8 of 16
where "at least half" catches 4, with the same 6 of 65 true ones flagged.
Applied to the stored items, the four full runs would have listed 7, 5, 2 and
4 false claims as current. That is a recount of memories already recorded.

One full run was then made with the new rule (`relate-quoted-4`): 2 false of
52 listed as current, the lowest of any run, and 22 of the 26 listed as not in
the code really absent. It confirms that the rule does no harm from replay to
solve, and it does not test the rule. Of its 32 checked items that rested on
quoted lines, none had lost only some of its lines, so both rules sort every
one the same way: 2 of 3 false ones caught, 2 of 28 true ones flagged (the
file at another path again, and a fact that quoted the session's fix), and a
note about the machine quoted from a scratch file. The low count is what that
run happened to record.

Treating a missing file as "cannot be judged" would remove 4 of the wrong
flags and lose no catch, but every case of it is on a holdout task, so the
pilot set has nothing to say about it. It was left as it is; adopting it on
this evidence would be tuning on the holdout set.

Also seen:

- A quoted path is not followed when a file moves. Renames recorded in the
  graph do not reach anchors, for edits or for quotes.
- 5 items that rested on edits were wrongly listed as not in the code in the
  first four full runs (4 true, 1 not about code), of 79, and 1 of 18 in the
  fifth. The two runs before had 1
  of 43. These are facts that held before the session's change but were tied
  to it; nothing in this change touches that path, and the numbers are small.
- 15 to 17 of the items listed as current in each run are notes about the
  recording machine ("python is 2.7 here"), which this benchmark produces in
  every session and no code check applies to.

### Task success with the arms repeated

After the two solve runs with quoted lines came out at 10 and 8 of 20, each
arm was run again: two more runs without a plugin, one more of claude-mem and
two more of relate-memory with quoted lines (the first three under the "at
least half" rule, the fourth under "every line"). Tasks resolved of 20, one
number per run:

| Arm | Runs | Mean | Turns | Solve cost |
|---|---|---|---|---|
| No plugin | 7, 6, 7 | 6.7 | 187, 196, 206 | $1.50, $1.75, $1.69 |
| claude-mem | 7, 8 | 7.5 | 181, 149 | $2.01, $1.65 |
| relate-memory before quoted lines (three versions) | 7, 6, 7 | 6.7 | 156, 172, 165 | $1.48, $1.56, $1.39 |
| relate-memory with quoted lines | 10, 8, 8, 7 | 8.3 | 187, 180, 195, 176 | $1.69, $1.50, $1.60, $1.65 |

16 of the 20 tasks had the same outcome in all twelve runs: 6 always solved,
10 never. The other four, as solved runs out of runs:

| Task | No plugin | claude-mem | relate-memory before | With quoted lines |
|---|---|---|---|---|
| `django__django-11776` (pilot) | 0 of 3 | 1 of 2 | 0 of 3 | 4 of 4 |
| `matplotlib__matplotlib-23098` (pilot) | 1 of 3 | 0 of 2 | 0 of 3 | 2 of 4 |
| `django__django-35356` (holdout) | 0 of 3 | 0 of 2 | 0 of 3 | 1 of 4 |
| `sympy__sympy-19235` (holdout) | 1 of 3 | 2 of 2 | 2 of 3 | 2 of 4 |

The runs with quoted lines solved 7 to 10 tasks and the runs without a plugin
6 to 7, so the two ranges touch: the fourth run with quoted lines solved 7, as
two of the runs without a plugin did. The means are 8.3 and 6.7. Of that
difference of 1.6 tasks a run, 1.0 is `django__django-11776`, solved every
time with quoted lines and never without a plugin. The rest is single runs on
three tasks, and it is not more than those tasks vary by themselves. What the
runs support is an effect on one task, not a general gain. Against
claude-mem's two runs (7 and 8) nothing is separated.

`django__django-11776` is the one task where the reason can be read off. The
issue asks for a `nonfield` CSS class on a form's non-field errors, in a
Django old enough to run on Python 2. The linked earlier session added
`nonform` to formsets in a much later Django, where the `nonfield` code
already exists.

- Without a plugin all three sessions also changed `formsets.py`, which the
  issue does not ask for, and an existing formset test fails.
- In the three earlier relate-memory runs the session-start context listed
  statements about the later code as currently holding ("Non-field errors on a
  Form are stored in an ErrorList constructed with error_class='nonfield'").
  All three sessions left formsets alone and wrote the new constructor with
  `super().__init__()`, which that Python rejects, and two of the task's
  tests fail.
- In the four runs with quoted lines nothing about the later code was listed
  as currently holding. In three the same fact was listed under "Not in the
  code now", because the line it quotes is not in this checkout; in the fourth
  it was not recorded. All four sessions left formsets alone and wrote
  `super(ErrorList, self).__init__()`, as the surrounding code does. All pass.
- claude-mem failed once the way the earlier relate-memory runs did and passed
  once.

So on this task the change did what it was built for: a fact read from another
version of the code stopped being presented as true of this one, and the
solver stopped writing code for the other version. That the wording is what
changed the patch is an inference from seven runs; nothing was varied to test
it. The other three tasks give no such reading. On
`matplotlib__matplotlib-23098` the three passing sessions wrote the upstream
fix, which the solver appears to know from training. Of the nine failing
ones, four re-applied the earlier session's `try/except` (both claude-mem runs
and two earlier relate-memory runs), three changed `colors.py` instead, and
two, both with quoted lines, changed another file or nothing.

The memory model's cost did not change: a full run, which records the 20
replays and the 20 solving sessions, cost $0.52 of Haiku in 220 calls and
$0.60 in 213 calls in the last run, against $0.53 in 218 calls before. The 20 replays alone cost $0.36 (139 calls).
Session-start context was 2,100 to 2,180 characters per task (2,012 and 2,240
before). claude-mem reported 9 expired inputs in its second run as in its
first, and wrote no session summary in 4 of 20 replays (3 in the first).

## Not evaluated

- Quality on long sessions in live use. Long sessions were only replayed from
  recordings (20 of them), where every hook fires within seconds; in a live
  session extraction runs while the agent is still working.
- Whether injected memory changes agent behaviour for the better.
- A comparison against claude-mem with enough tasks and runs to rank the two;
  the runs above are 20 tasks, two runs of claude-mem and four of
  relate-memory with quoted lines.
- The code check on a project with a formatter, long-lived branches or
  rebases. It was only exercised where the earlier edit was absent or present
  as upstream wrote it.
- Memories recorded at a different commit than the one checked out, where no
  edit is involved.
- Retrieval among many sessions' memories in a real task.
- Opus against Haiku for extraction, beyond one example.
