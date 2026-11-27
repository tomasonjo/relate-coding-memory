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
`claude-haiku-5-5` for both plugins, claude-mem 17.0.0, one run per task and
arm. "relate-memory before" is the plugin as it was for the first pilot;
"after" is the plugin with the changes listed below, run twice (the second run
is the code as it stands, see the last section). Per-task numbers are in
[results/results.json](results/results.json) under the labels `none`,
`claude-mem`, `relate`, `relate-v2` and `relate-final`, the patches in
[results/patches](results/patches).

| Arm | Pilot resolved | Holdout resolved | Turns (20 tasks) | Solve cost (20 tasks) |
| --- | ---: | ---: | ---: | ---: |
| No plugin | 4 / 10 | 3 / 10 | 187 | $1.50 |
| claude-mem | 3 / 10 | 4 / 10 | 181 | $2.00 |
| relate-memory before | 3 / 10 | 4 / 10 | 156 | $1.48 |
| relate-memory after, run 1 | 3 / 10 | 3 / 10 | 172 | $1.56 |
| relate-memory after, run 2 | 3 / 10 | 4 / 10 | 165 | $1.39 |

The grader's reference fixes pass 20 / 20 on this machine, and regrading the
pilot predictions a second time gave the same verdicts.

**No arm is better than another on task success.** Every run solved 6 or 7 of
the 20 tasks, and 18 of the 20 had the same outcome in all five runs. The two
that differ:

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

### What did not change

- **Task success**, as above.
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
  point if the same problem comes up. Run 2 is the code as it stands.
