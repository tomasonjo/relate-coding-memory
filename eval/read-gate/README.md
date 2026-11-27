# claude-mem's read-gate eval, run on relate-memory

claude-mem ships one eval that runs real Claude Code sessions: the File Read
Gate suite in `tests/evals/read-gate` of its repository, driven by
`claude plugin eval`. This folder runs the same fixture files, prompts, seeded
memories and answer graders against relate-memory, with a no-plugin arm beside
it.

```bash
npm run build
npm run eval:read-gate                           # 3 cases x 2 arms x 3 runs on claude-sonnet-5-5, about $1.50
npm run eval:read-gate -- --runs 1 --case small-file
npm run eval:read-gate -- --model claude-opus-5-5 --runs 2
```

The fixtures, prompts, graders and seeds are read from a claude-mem checkout
when the eval runs; nothing of claude-mem's is copied here. The default is the
marketplace checkout Claude Code keeps under
`~/.claude/plugins/marketplaces/thedotmack`. Pass `--claude-mem <path>` for
another one.

## What claude-mem's eval measures

Not memory quality. It measures claude-mem's read gate: when Claude tries to
read a whole code file of 32 KB or more that has observations, the gate denies
the Read and points Claude at an outline tool and targeted Reads instead. The
eval asks one question about a large file and one about a small file with the
gate on and off, plus one edit, and checks that the answers stay right and that
gate-on costs less on the large file.

The six seeded observations describe the files' structure and never state the
numbers the questions ask for, so a correct answer has to come from the code.
Memory cannot help with the answer in this eval; it can only add or save
tokens.

claude-mem publishes no eval of whether its memory is correct, current or
useful. Its README says of its token figures that they are "not a measured
recall or end-to-end saving". Its other published benchmark (Smart Explore)
compares its code-outline tools with the Explore agent and does not involve
memory.

## What is run here

| Case | From claude-mem's case | Prompt and graders |
| --- | --- | --- |
| `large-file` | `gate-off-large-file` | How does `carrier-tariffs.ts` (941 lines, 49 KB) price a quote, and what are the lithium surcharge's rate and minimum. `answer-rate`, `answer-minimum`, `read-used` |
| `small-file` | `gate-off-small-file` | The same for `rate-calculator.ts` (513 lines, 19 KB). `answer-rate`, `answer-minimum`, `read-used` |
| `edits-file` | `gate-on-edits-file` | Look over the large file, then change one number. `edited`, `old-value-gone` |

relate-memory has no gate, so each question is one case rather than a gate-on
and gate-off pair, and the graders about the gate itself (`read-blocked`,
`not-blocked`) are left out. Each case runs with the plugin and without any
plugin (`--ablation with-without`).

The seeds are translated to this model: a discovery becomes a fact and a
decision a decision, both scoped to the file; a feature or bug fix becomes an
event. A recall-only worker (`RELATE_MEMORY_CAPTURE=off`) serves them, so no
run writes a memory a later run could read.

## Last run

2026-11-26, Claude Code 2.1.325, `claude-sonnet-5-5`, 3 runs per case and arm,
eval cost $1.47. Full table in [results/sonnet.md](results/sonnet.md); what a
session was given at start in [results/session-context.txt](results/session-context.txt).

| Case | Arm | Graders passed | Mean turns | Mean cache write / read | Mean cost |
| --- | --- | --- | ---: | --- | ---: |
| `large-file` | relate-memory | 3/3 on all | 3.0 | 32,327 / 54,474 | $0.149 |
| `large-file` | no plugin | 3/3 on all | 3.0 | 30,703 / 53,836 | $0.142 |
| `small-file` | relate-memory | 3/3 on all | 2.0 | 14,512 / 19,165 | $0.074 |
| `small-file` | no plugin | 3/3 on all | 2.0 | 13,822 / 18,686 | $0.072 |
| `edits-file` | relate-memory | 3/3 on all | 3.0 | 5,161 / 30,623 | $0.028 |
| `edits-file` | no plugin | 3/3 on all | 3.0 | 4,659 / 30,743 | $0.027 |

claude-mem's published numbers for the same questions (its README, 2026-10-06,
Claude Code 2.1.291, same model, 3 runs; not rerun here):

| Case | Gate on | Gate off |
| --- | ---: | ---: |
| `large-file` | 7.3 turns, $0.077 | 3.0 turns, $0.124 |
| `small-file` | 2.0 turns, $0.073 | 2.7 turns, $0.074 |
| `edits-file` | 5.0 turns, $0.052 | not run by claude-mem |

Reading it:

- **relate-memory is neutral on this eval.** Every answer and edit was right in
  both arms, in the same number of turns. The plugin adds 500 to 1,600 tokens of
  cache writes per run (the session-start context, the file context and the tool
  definitions), which is 2% to 5% of the run's cost.
- **claude-mem's gate is the only thing here that saves money**, and only on
  the large file: by its own numbers, 38% cheaper than its gate-off arm, for
  four more turns. relate-memory has nothing like it, so on that question it
  costs what a plain session costs.
- **On the edit, the runs here were cheaper than claude-mem's gate-on arm.**
  In all six runs Claude found the line with Grep and edited it in 3 turns for
  about $0.028, without reading the file at all. In claude-mem's published run
  Claude first tried a whole-file Read in every run, was denied, and took 5
  turns and $0.052. Whether that is the gate or the older Claude Code version
  cannot be told without rerunning claude-mem's arm.
- The two sets of numbers come from different days and Claude Code versions.
  The no-plugin arm here cost $0.142 on the large file against claude-mem's
  gate-off $0.124, so differences of that size between the tables are not
  evidence of anything. A controlled comparison needs claude-mem's own arms
  run on the same machine and day (`npm run build && npm run eval:read-gate`
  in a claude-mem checkout, about $1.20).

## What this does not tell us

Whether either plugin's memory helps. A comparison of that needs cases where
the answer is not in the code: a decision and its reason, a rule the user
gave, a fact that was later replaced. The same harness can run such cases
against both plugins, each with its own store built from the same recorded
sessions.

## Notes on the harness

- Each run works in `<sandbox>/home/cwd`, and the harness makes `home` a git
  repository. relate-memory therefore sees the project as `home` and the fixture
  under `cwd/`, and the seeds are written that way.
- `--keep-temp` is passed because a run's token counts are only in its trace,
  inside the sandbox. The traces are copied to `runs/<timestamp>/traces/`; the
  sandboxes stay in the system's temporary directory (names starting `e-`) and
  can be deleted.
- `RELATE_MEMORY_DEBUG=1` makes the plugin's hooks write their otherwise silent
  failures to stderr, which shows in a run's trace.
