# SWE-Bench-CL: memory over a repository's history, claude-mem as baseline

[SWE-Bench-CL](https://arxiv.org/abs/2507.00014) (code and data MIT,
[GitHub](https://github.com/thomasjoshi/agents-never-forget)) arranges 273
SWE-bench Verified tasks from 8 Python repositories into one sequence per
repository. This folder runs a sequence inside Claude Code and asks whether
memory of the repository's earlier tasks helps with the next one, and whether
relate-coding-memory's graph does better at that than claude-mem.

It complements [SWE-ContextBench](../swe-context/README.md), where each store
holds one earlier session, picked because it is relevant. Here the store grows
with every task, mostly with sessions that have nothing to do with the next
one. That is where scoping knowledge to files, replacing outdated items and
following links between memories should matter, if they matter at all.

No results yet: the harness is built and checked on a six-task trial (see
"Status").

## Protocol

- **Order.** Each repository's tasks run in the order their issues were filed.
  The dataset's own order groups tasks by difficulty first, which sends a
  sequence back and forth in time; the filing date alone keeps the checkouts
  moving forward as the repository did.
- **Arms.** `none` (no plugin), `claude-mem` (the baseline) and `relate`.
- **Shared history.** The `none` arm solves every task, and its sessions are
  the history both memory arms learn from. Before a memory arm solves task k,
  the `none` sessions of tasks 1 to k-1 have been replayed through its hooks
  ([../swe-context/replay.ts](../swe-context/replay.ts)) into one store per
  repository and arm. The plugins see the same sessions, so a difference
  between them comes from what each keeps and shows, not from which sessions
  happened to succeed.
- **The solve does not feed the store.** A memory arm solves on a copy of the
  store, so task k's attempt is not part of task k+1's history (that comes from
  `none`, like everything else).
- **Solving** is the same as in SWE-ContextBench: the repository at the task's
  commit with no history and no remote, one headless session with the issue
  text, `claude-sonnet-5-5`, Bash and the file tools, no web, a $2.50 cap.
  Both plugins use `claude-haiku-5-5` for memory.
- **Grading** uses the official SWE-bench harness (`swebench` 5.0.2) on SWE-bench
  Verified's published images ([grade.sh](grade.sh)).

## What it measures

`node eval/swe-cl/run.ts report` prints, per repository and arm:

- tasks resolved, overall and among tasks that share a file with an earlier
  task in the sequence (`related` in `sequences.json`, from the reference
  fixes);
- **whether memory named a file of the fix**: among tasks with a related
  earlier task, how often the context the plugin injected (at session start or
  on a file access) mentions a file the reference fix changes. This is the
  retrieval measure: it says whether the relevant history reached the solver,
  with far less noise than pass or fail. The fix's files are never shown to the
  solver; they are only compared with what the plugin injected.
- cost and turns.

## Which sequences

`prepare` takes sphinx (44 tasks) and xarray (22) by default, the two with the
largest share of tasks that touch a file an earlier task touched:

| Repository | Tasks | Issues filed | Share a file with an earlier task |
| --- | ---: | --- | ---: |
| sphinx-doc/sphinx | 44 | 2020-04 to 2023-07 | 23 |
| pydata/xarray | 22 | 2019-04 to 2022-12 | 13 |

`--repos` picks others (django has 50 tasks, 14 related; matplotlib 34, 13).

## Cost

66 tasks, three arms: about 200 solves at roughly $0.08 each (the
SWE-ContextBench average), so about $16, plus Haiku for the replays. Each memory
arm replays one session per task into its store, about $0.02 each. Grading
needs one image per task, about 2.8 GB each on disk, and runs emulated on
Apple Silicon.

## Running it

The work folder must be outside this repository and outside any folder with a
CLAUDE.md, as for SWE-ContextBench.

```bash
export SWECL_WORK=$HOME/swe-cl-work
git clone --depth 1 https://github.com/thomasjoshi/agents-never-forget.git $SWECL_WORK/repo
node eval/swe-cl/run.ts prepare --work $SWECL_WORK            # writes sequences.json
eval/swe-cl/grade.sh $SWECL_WORK gold                          # reference fixes; should all pass
node eval/swe-cl/run.ts solve --work $SWECL_WORK --arm none -j 3
node eval/swe-cl/run.ts solve --work $SWECL_WORK --arm claude-mem
node eval/swe-cl/run.ts solve --work $SWECL_WORK --arm relate
for arm in none claude-mem relate; do eval/swe-cl/grade.sh $SWECL_WORK $arm; done
node eval/swe-cl/run.ts report --work $SWECL_WORK
```

The memory arms can start while `none` is still running: each waits until
`none` has finished the tasks it needs (up to 12 hours,
`SWECL_HISTORY_WAIT_MIN`). Within one repository a memory arm runs its tasks
one after another; `-j` runs repositories side by side. Every command can be
stopped and rerun: finished tasks are skipped, and the store remembers which
sessions it already holds (`runs/<label>/_store/<repo>/replayed.json`).

`--limit N` in `prepare` keeps the first N tasks of each sequence, for a small
first run. `--label` and `--plugin` compare two versions of a plugin, as in
SWE-ContextBench.

## Layout of the work folder

```
repo/                     the SWE-Bench-CL clone (data only; nothing in it is run)
sequences.json            the ordered tasks, their fix files and related earlier tasks
seeds/<task>/<repo>/      the repository at the task's commit, shared by the arms
runs/<label>/<task>/      one solve: result.json, solve.jsonl, transcript.jsonl, injected.md, model.patch
runs/<label>/_store/      a memory arm's growing store per repository, with its replays
runs/<label>/predictions/ one prediction per task, for grade.sh
runs/<label>/grade.json   the harness's report
```

## Status

Checked without spending anything:

- `prepare` on the dataset: ordering and related tasks as in the table above,
  and a unit test of both ([test/swe-cl.test.ts](../../test/swe-cl.test.ts)).
- A stopped relate-coding-memory store copied with `copyStore` and opened by a fresh
  worker holds the same memories and serves them in its session context.
- Headless sessions leave the transcript the replay reads, under
  `~/.claude/projects`.
- The grader resolves the reference fixes of the first task of each sequence
  (`sphinx-doc__sphinx-7440`, `pydata__xarray-2905`), 2 of 2. The other 64 are
  not graded yet; `grade.sh <work> gold` does all of them.

### Trial run, 2026-11-30

The first three tasks of each sequence (6 tasks), all three arms, Claude
Code 2.1.325, claude-mem 17.0.0. About $1.05 of solves in total, at $0.03 to
$0.11 a task; these early tasks are short, 3 to 11 turns.

What it checked, and what it found:

- **Replay works** on transcripts written by the current Claude Code: 4
  replays per memory arm (3 to 10 tool calls each), no hook errors, and all 11
  file paths in them found in the new checkout.
- **claude-mem's store survives the copy.** Its solves saw the observations
  replayed into the store (2 to 12 observations by the third task). Its
  session-start context names the rules file at the store's own path, not the
  copy's; the file is there, so nothing breaks.
- **File context on a tool call is not in `solve.jsonl`.** The stream reports
  SessionStart hooks only. The session transcript keeps every hook's context
  with its event, so the retrieval measure now reads that instead
  (`injectedSummary`, with a unit test), and `report` recomputes it from the
  transcripts on disk. Both plugins served file context once in the trial.

| Arm | Resolved (of 6) | Related tasks where memory named a fix file | Solve cost |
| --- | ---: | ---: | ---: |
| No plugin | 5 | — | $0.29 |
| claude-mem | 4 | 2 of 2 | $0.44 |
| relate-coding-memory | 4 | 2 of 2 | $0.33 |

This says nothing about the plugins. Both memory arms failed
`pydata__xarray-2905`, the first task of its sequence, where their store was
empty and the session was the same as without a plugin: that is the solver's
own variation. `sphinx-doc__sphinx-7462` failed in every arm. With two
related tasks, naming the fix file is easy for any memory; it only becomes
informative over a whole sequence.

## What this will not show

- **The tasks were in the solver's training data.** SWE-bench Verified is
  public. That raises every arm alike, and leaves less for memory to add.
- **Most earlier tasks are unrelated** (patch similarity about 0.1 in the
  dataset paper). That is the setting being tested, but it means the
  pass-or-fail difference will be small; the retrieval measure is the one to
  read first.
- **One history.** Both memory arms learn from the `none` arm's sessions,
  which are attempts, not verified fixes. A memory arm in real use would also
  learn from its own sessions.
- **The upstream fix of an earlier task is likely in the later checkout**
  when it was merged before the later task's commit, since the sequence follows
  the repository forward (not checked task by task). The earlier session's own
  edit is never there. This is closer to real use than SWE-ContextBench, where the
  later checkout could be years before the earlier one.
