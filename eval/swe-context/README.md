# SWE-ContextBench: no plugin, claude-mem, relate-memory

[SWE-ContextBench](https://github.com/jiayuanz3/SWEContextBench)
([paper](https://arxiv.org/abs/2602.08316), data MIT on
[Hugging Face](https://huggingface.co/datasets/jiayuanz3/SWEContextBench)) pairs
each of its tasks with an earlier, linked task in the same repository and asks
whether experience from the earlier one helps with the later one. Its Lite set
has 99 later tasks in 12 Python repositories, graded by hidden tests in Docker,
and ships a recorded Claude Code session for each earlier task.

This folder runs it inside Claude Code with a memory plugin doing what it does
in real use: the earlier session is replayed through the plugin's hooks, then a
fresh session solves the later task with the plugin loaded.

Two sets of 10 tasks were drawn with a fixed seed. The **pilot** set was used to
find what was wrong with relate-memory and to change it. The **holdout** set was
drawn next in the same order and only used to check the changes.

## Result

2026-11-27, Claude Code 2.1.325, solver `claude-sonnet-5-5`, memory model
`claude-haiku-5-5` for both plugins, claude-mem 17.0.0. "relate-memory before"
is the plugin as it was for the first pilot; "after" is the plugin with the
changes listed below; "quoted lines" is the plugin with the later change
described under that heading; its fourth run is the code as it stands, the
first three predate one rule that is also described there. No plugin,
claude-mem and "quoted lines" were each run more than once. Per-task numbers
are in [results/results.json](results/results.json) under the labels `none`,
`none-2`, `none-3`, `claude-mem`, `claude-mem-2`, `relate`, `relate-v2`,
`relate-final`, `relate-quoted`, `relate-quoted-2`, `relate-quoted-3` and
`relate-quoted-4`, the patches in [results/patches](results/patches).

| Arm | Pilot resolved | Holdout resolved | Turns (20 tasks) | Solve cost (20 tasks) |
| --- | ---: | ---: | ---: | ---: |
| No plugin, run 1 | 4 / 10 | 3 / 10 | 187 | $1.50 |
| No plugin, run 2 | 3 / 10 | 3 / 10 | 196 | $1.75 |
| No plugin, run 3 | 3 / 10 | 4 / 10 | 206 | $1.69 |
| claude-mem, run 1 | 3 / 10 | 4 / 10 | 181 | $2.00 |
| claude-mem, run 2 | 4 / 10 | 4 / 10 | 149 | $1.65 |
| relate-memory before | 3 / 10 | 4 / 10 | 156 | $1.48 |
| relate-memory after, run 1 | 3 / 10 | 3 / 10 | 172 | $1.56 |
| relate-memory after, run 2 | 3 / 10 | 4 / 10 | 165 | $1.39 |
| relate-memory quoted lines, run 1 | 5 / 10 | 5 / 10 | 187 | $1.69 |
| relate-memory quoted lines, run 2 | 4 / 10 | 4 / 10 | 180 | $1.50 |
| relate-memory quoted lines, run 3 | 5 / 10 | 3 / 10 | 195 | $1.60 |
| relate-memory quoted lines, run 4 (every line) | 4 / 10 | 3 / 10 | 176 | $1.65 |

The grader's reference fixes pass 20 / 20 on this machine, and regrading the
pilot predictions a second time gave the same verdicts.

**Out of 20 tasks: no plugin 7, 6, 7; claude-mem 7, 8; relate-memory before
quoted lines 7, 6, 7; with quoted lines 10, 8, 8, 7.** The ranges with quoted
lines and without a plugin touch at 7, and the means are 8.3 and 6.7. 16 of
the 20 tasks had the same outcome in all twelve runs. Of the difference of
1.6 tasks a run, 1.0 is one task, solved in every run with quoted lines and
in none without a plugin; the rest is no more than three other tasks vary by
themselves. The runs support an effect on that one task, described under
"Quoted lines" below, not a general gain. Against claude-mem's two runs
nothing is separated.

The first five runs (one per arm, and the three relate-memory versions before
quoted lines) solved 6 or 7 each, and differed on two tasks:

- `matplotlib__matplotlib-23098` (pilot): passed only without a plugin. The
  issue text does not contain the error. The memory arms recognised the crash
  from the earlier session and re-applied that session's fix, a `try/except`
  fallback (in one of the two "after" runs the session did not make that
  connection and patched something else). The hidden test wants the fix
  upstream merged. The no-plugin patch matches the upstream fix line for line,
  comments included.
- `sympy__sympy-19235` (holdout): passed with claude-mem, with relate-memory
  before and in "after" run 2; failed without a plugin and in "after" run 1.
  The two failing patches are the same idea: they extend a table as the
  reference fix does and then also change a prefix the hidden test does not
  expect. The same plugin code passed in one run and failed in the other, and
  the no-plugin session made the extra change with no memory at all, so this is
  the solver's own variation.

## What the replays showed about relate-memory, and what changed

These were the first long real sessions the plugin had seen: 35 to 65 tool
calls in a single turn, so each was extracted in two to four batches.

| Finding in the pilot | Change |
| --- | --- |
| An early batch wrote down how the code misbehaved, a later batch wrote down the fix, and the judge was only fairly sure the second replaced the first. 5 of 10 stores kept the pre-fix description as current, marked disputed. | Extraction is told not to record the fault being worked on as knowledge. It is shown the session's own knowledge with ids and names what its work replaced. An item from earlier in the same session is retired at the confidence that otherwise only records a conflict. |
| Knowledge about the earlier session's fix was listed under "What currently holds" in a checkout that did not contain that fix. | Code anchors: a memory that rests on its session's edits keeps a few of the lines that session wrote. At session start and on file context they are compared with the file in the checkout. When they are gone, the memory is listed under "Earlier work that is not in the code now". |
| Nothing said whether a recorded fix had been run. For 4 of the 10 pilot recordings the plugin's session note says the agent's closing message claims passing tests that the tool calls do not show (the notes were not checked by hand). | Work events carry `verified` (yes, no, failed), shown as "not verified by a run" or "still failing when recorded". |
| Session notes were cut mid-sentence at 220 characters, often before the detail that mattered. | The latest note gets about twice the room, and lines end at a sentence or a word. |
| Saving the patch and deleting the checkout were recorded as work. | Extraction and the session note leave out saving, exporting and cleaning up. |
| 2 of 105 file links had the checkout folder's name doubled in the path, so the memory was not tied to its file. | A path extraction writes is matched against the files the session's tools actually named. |

### Effect on what memory tells the agent

Counted over both sets, 20 tasks per column:

| | Before | After, run 1 | After, run 2 |
| --- | ---: | ---: | ---: |
| Knowledge listed as currently holding | 78 | 55 | 64 |
| of which false of the checkout, by an independent check | 27 | 9 | 9 |
| of which marked disputed | 9 | 1 | 0 |
| Knowledge listed as earlier work not in the code | 0 | 23 | 20 |
| of which really absent from the checkout, by the same check | | 22 | 20 |
| Session-start context, characters per task | 1,576 | 2,012 | 2,240 |

False "current" claims by set: 14 on the pilot and 13 on the holdout before;
5 and 4 in run 1; 8 and 1 in run 2. The holdout set, which the changes were not
tuned on, improved at least as much as the pilot. The two "after" runs differ
because extraction is not deterministic: the same recording yields somewhat
different memories each time.

The independent check is [verify.ts](verify.ts): `claude-sonnet-5-5` with
read-only tools in the task's untouched checkout judges each statement as true,
false, not about code, or unknown, without the plugin's tags and without
knowing which version wrote it ([results/verify.json](results/verify.json)).

What is still wrong after the change:

- Most of the false claims left (14 of 18 over the two runs) are facts
  the earlier session read in its own version of a file, which differs in this
  checkout, or statements that are imprecise. Anchors cannot catch those: no
  edit is involved. The benchmark makes this common, because the linked tasks
  sit at different commits, sometimes years apart. Knowing which commit a
  session worked on would catch them; that is not built.
- 2 were the recordings' own workflow notes (how to save a patch), which are
  not about the code. 2 described the earlier fix and were not tied to it.
- The one item wrongly listed as absent (run 1): the checkout handles the same
  case with different code, so the lines are gone but the statement is true.
- On tasks where upstream had already merged the earlier fix, the anchors are
  found and the memory stays current, which is right.

### Quoted lines

A later change, made for the first point above. Knowledge that rests on no
edit quotes the one to three lines of code that show it. A quote is kept only
when a tool call of that batch really showed the line for that file, and it is
checked against the checkout like an edit's lines. The wording of the
instruction was tuned on the pilot set (`relate-quoted-pilot` in
[results/verify.json](results/verify.json)), then memory was rebuilt four
times on all 20 tasks: once without solving (`relate-quoted-memory`, see "How
it runs") and in the first three solve runs. A fourth solve run followed a
change of rule and is described after the table.

| 20 tasks per column | After, run 1 | After, run 2 | Quoted, memory only | Quoted, run 1 | Quoted, run 2 | Quoted, run 3 |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| Knowledge listed as currently holding | 55 | 64 | 59 | 54 | 66 | 61 |
| of which false of the checkout | 9 | 9 | 8 | 5 | 4 | 8 |
| Knowledge listed as not in the code | 23 | 20 | 26 | 23 | 29 | 20 |
| of which really absent | 22 | 20 | 22 | 21 | 25 | 19 |

The totals alone show no improvement: runs of the same code gave 4 and 8
false claims. Of 154 checked items that rested on quoted lines, 125 were true
and 27 false. The check moved 9 of the false ones out of the current list and
wrongly moved 6 true ones. On the pilot tasks that is 5 of 11 false caught
and 0 of 60 true flagged; on the holdout tasks 4 of 16 and 6 of 65. The wrong
flags are a file at another path in that checkout (three times), a line
quoted from a scratch test file, a helper with another name, and a fact that
quoted the session's own fix. Of the 18 false items left as current, 11 kept
every quoted line: they were inexact when written, which no check on lines
can see.

In these runs an item stood while at least half of its quoted lines were in
the checkout. The other 7 false items had lost one line of several, so the
rule is now every line: on the stored items that catches 8 of 11 false ones
on the pilot tasks for 1 of 60 true ones flagged, and on the holdout tasks 8
of 16 with no more true ones flagged than before. That is a recount of
memories already recorded. The fourth solve run (`relate-quoted-4`) was made
with the new rule: 2 false of 52 listed as current and 22 of 26 listed as not
in the code really absent. It shows the rule does no harm end to end and does
not test it, because none of that run's quoted items had lost only some of
its lines. [RESULTS.md](../RESULTS.md) has the full comparison of rules.

Four tasks account for every difference in task success among the twelve
runs, as solved runs out of runs:

| Task | No plugin | claude-mem | relate-memory before | With quoted lines |
| --- | ---: | ---: | ---: | ---: |
| `django__django-11776` (pilot) | 0 of 3 | 1 of 2 | 0 of 3 | 4 of 4 |
| `matplotlib__matplotlib-23098` (pilot) | 1 of 3 | 0 of 2 | 0 of 3 | 2 of 4 |
| `django__django-35356` (holdout) | 0 of 3 | 0 of 2 | 0 of 3 | 1 of 4 |
| `sympy__sympy-19235` (holdout) | 1 of 3 | 2 of 2 | 2 of 3 | 2 of 4 |

`django__django-11776` asks for a `nonfield` CSS class on a form's non-field
errors, in a Django old enough to run on Python 2; the earlier session added
`nonform` to formsets in a much later Django that already has `nonfield`.
Without a plugin all three sessions also changed `formsets.py`, and an
existing formset test fails. In the three earlier relate-memory runs the
context listed facts about the later code as currently holding; those sessions
left formsets alone but wrote `super().__init__()`, which that Python rejects.
With quoted lines nothing about the later code was listed as currently holding
in any of the four runs: in three the same fact was listed under "Not in the
code now", because the line it quotes is not in this checkout, and in the
fourth it was not recorded. Those sessions left formsets alone and wrote
`super(ErrorList, self).__init__()`, as the surrounding code does, and all
four pass. That the listing is what changed the patch is an inference from
these seven runs; nothing was varied to test it.
The other three tasks give no such reading. [RESULTS.md](../RESULTS.md) has
the detail.

### What did not change

- **Task success** in the first five runs, as above.
- **Effort.** relate-memory sessions took 156 turns in total before, and 172
  and 165 after, against 187 without a plugin and 181 with claude-mem. Before
  and after differ by three or four sessions that explored more, which is
  within what one arm shows between two runs.
- **How memory reaches the agent.** Through the session-start context in every
  session. File context on a tool call was injected in 13 and 12 of 20 tasks
  after the change (11 before; claude-mem 6). In each "after" run one session
  called a memory tool once; before, none did.

## What this does not show

- Whether memory helps on tasks where the earlier session's result is still in
  the code, which is how the plugins are used in practice. In this benchmark
  the later checkout never contains the earlier session's edit, only sometimes
  upstream's version of it.
- Any ranking of the two plugins. That needs the full 99 tasks and repeated
  runs. A solve costs about $0.08, so three arms on 99 tasks is about $25 a
  pass; the limit is Docker (about 2.6 GB per task image and one to two minutes
  of grading per prediction, emulated on Apple Silicon).
- Retrieval among many memories. Each store here held one earlier session, the
  linked one, so nothing had to be found.
- The benchmark's recorded sessions are raw attempts, not verified fixes, and
  the solver appears to know some upstream fixes from training. Both cap what
  a memory plugin can add here.

## How it runs

For each task and arm ([run.ts](run.ts)):

1. The repository is fetched at the task's commit with no history and no
   remote, so the fix cannot be looked up, and copied into a fresh workspace.
2. For a memory arm, the recorded session of the linked earlier task is
   replayed through the plugin's hooks into an empty store
   ([replay.ts](replay.ts)): SessionStart, the prompt, every tool call with its
   recorded result, Stop with the closing message, SessionEnd. Paths in the
   recording are mapped onto the workspace. The run waits until the plugin has
   finished writing.
3. One headless session solves the task with the same prompt in every arm:
   the issue text, an instruction to edit source and not tests, and to stay
   offline. Tools are Bash, Read, Edit, Write, Glob, Grep and the plugin's own;
   WebFetch and WebSearch are off; the cost cap is $2.50.
4. `git diff` of the workspace becomes the prediction, graded by the
   benchmark's harness ([tools/grade.sh](tools/grade.sh)).

`replay.ts` is not specific to either plugin: it reads the plugin's
`hooks/hooks.json` and runs each command with the payload Claude Code sends.

```bash
export SWECB_WORK=/path/to/work                 # outside any repository with a CLAUDE.md
git clone --depth 1 https://github.com/jiayuanz3/SWEContextBench.git $SWECB_WORK/repo
# download the three parquet files from the Hugging Face dataset into $SWECB_WORK/hf, then:
uv run --with pyarrow python eval/swe-context/tools/links.py $SWECB_WORK/hf $SWECB_WORK/repo
python3 eval/swe-context/tools/select.py $SWECB_WORK/hf $SWECB_WORK/repo $SWECB_WORK   # writes tasks.json: 10 pilot, 10 holdout
for arm in none relate claude-mem; do node eval/swe-context/run.ts solve --work $SWECB_WORK --arm $arm -j 2; done
for arm in none relate claude-mem; do eval/swe-context/tools/grade.sh $SWECB_WORK/runs/$arm $arm; done
node eval/swe-context/run.ts report --work $SWECB_WORK
node eval/swe-context/verify.ts --work $SWECB_WORK --labels relate
```

To measure what memory records and shows without solving anything, replace
`solve` with `memory`: it replays, saves the session-start context
(`context.md`) and the store's contents (`export.jsonl`) in the run folder, and
stops. `verify.ts` reads `context.md` when a run has no solve. The 20 replays
cost about $0.40 of Haiku and take about 12 minutes with `-j 4`.

`--set pilot` or `--set holdout` limits a run to one set. To compare two
versions of a plugin, give the second a `--label` of its own and point
`--plugin` at the other copy; `report` and `verify.ts` then list it beside the
first.

Both sets were drawn with a quota per repository in proportion to the Lite set,
from the 97 tasks whose earlier task has a recorded session
([results/tasks.json](results/tasks.json)).

## Choices that affect the comparison

- **Memory is built by replay, not by re-solving.** Both plugins see the same
  recorded session (Claude Code 2.0.x, Sonnet 4.5), compressed into seconds.
  claude-mem reported expired inputs in 1 of 20 replays (9 inputs,
  `django__django-34525`) and wrote no session summary in 3.
- **claude-mem runs through a wrapper.** Its hooks call a launcher that does
  nothing while the plugin is switched off in `~/.claude/settings.json`. The
  eval leaves that setting alone and builds a copy of the plugin whose hooks
  call the same hook service through claude-mem's own `bun-runner.js`, with
  `CLAUDE_MEM_QODER_HOOK=1`, which only skips the switched-off check. Events,
  matchers and timeouts are those of claude-mem 17.0.0. Its data folder and
  port are per run. Self-update, telemetry and the transcript watcher are off;
  everything else is default, including Chroma search and the read gate.
- **Both plugins use `claude-haiku-5-5`** for memory. claude-mem's default is
  the `haiku` alias.
- **Not fully clean sessions.** The account's semgrep plugin loads in every arm
  and cannot be switched off per run. The account's connector tools are hidden
  by name in every arm, and each run records any that slipped through (none
  did).
- **The agent works on the host**, in a throwaway virtual environment, so it
  mostly cannot run the project's tests. That is the same in every arm and
  matches how the benchmark's recorded sessions were made.
- **One linked earlier session per store.** This is the benchmark's "oracle"
  setting: only relevant experience is present.
- **The holdout baseline ran while the plugin was being changed**, from a
  frozen copy of the earlier source, so "before" and "after" on the holdout
  differ only in the plugin.
- **The two "after" runs are not the same code.** Run 1 predates three small
  changes: the path matching in the last row of the findings table, the
  `decisions` tool applying the same code check as the hooks, and one sentence
  in the context saying that earlier work missing from the code is a starting
  point if the same problem comes up. The first three "quoted lines" runs are
  the same code. The fourth, and the code as it stands, require every quoted
  line where they required half. In those runs the section for memories whose lines
  are gone is headed "Not in the code now"; before it was "Earlier work that
  is not in the code now".
- **One session in the first "quoted lines" run did not exit by itself.** The
  solver had left a `cat` waiting for input. The session's result was already
  written; the `cat` was ended by hand so the run could go on to grading.
  Since then `run.ts` ends a session whose trace finishes with a result and
  has not changed for five minutes.
