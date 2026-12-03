# claude-mem's read-gate eval, run on relate-coding-memory

claude-mem ships one eval that runs real Claude Code sessions: the File Read
Gate suite in `tests/evals/read-gate` of its repository, driven by
`claude plugin eval`. This folder runs the same fixture files, prompts, seeded
memories and answer graders against relate-coding-memory, with a no-plugin arm beside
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

relate-coding-memory has no gate, so each question is one case rather than a gate-on
and gate-off pair, and the graders about the gate itself (`read-blocked`,
`not-blocked`) are left out. Each case runs with the plugin and without any
plugin (`--ablation with-without`).

The seeds are translated to this model: a discovery becomes a fact and a
decision a decision, both scoped to the file. A feature or a bug fix is a
record of work done, which memory no longer holds, so three of the six seeds
are left out. A recall-only worker (`RELATE_MEMORY_CAPTURE=off`) serves them, so no
run writes a memory a later run could read.

## Last run

2026-12-02, Claude Code 2.1.334, `claude-sonnet-5-5`, 3 runs per case and arm,
eval cost $1.48. Memory is knowledge only, the MCP server gives instructions
and loads two tools upfront, and its instructions no longer tell the agent to
ask about a file before changing it (see below).
Full table in [results/sonnet.md](results/sonnet.md); what a session was given
at start in [results/session-context.txt](results/session-context.txt).

| Case | Arm | Graders passed | Mean turns | Memory tool calls | Mean cache write / read | Mean cost |
| --- | --- | --- | ---: | ---: | --- | ---: |
| `large-file` | relate-coding-memory | 3/3 on all | 3.7 | 0.7 | 32,326 / 57,655 | $0.149 |
| `large-file` | no plugin | 3/3 on all | 3.0 | 0 | 30,914 / 54,831 | $0.143 |
| `small-file` | relate-coding-memory | 3/3 on all | 2.7 | 0.7 | 14,971 / 20,696 | $0.076 |
| `small-file` | no plugin | 3/3 on all | 2.0 | 0 | 13,888 / 19,325 | $0.073 |
| `edits-file` | relate-coding-memory | 3/3 on all | 3.0 | 0 | 5,027 / 33,659 | $0.028 |
| `edits-file` | no plugin | 3/3 on all | 3.0 | 0 | 4,525 / 31,534 | $0.026 |

Two runs earlier the same day, with the instruction "Before changing a file,
`decisions` with `file` lists what applies to it" still in the server
(Claude Code 2.1.332 and 2.1.334, $1.72 and $1.92):

| Case | Arm | Mean turns | Memory tool calls | Mean cost |
| --- | --- | ---: | ---: | ---: |
| `large-file` | relate-coding-memory | 3.3 and 4.0 | 0.3 and 1.0 | $0.149 and $0.149 |
| `small-file` | relate-coding-memory | 3.0 and 3.0 | 1.0 and 1.0 | $0.077 and $0.077 |
| `edits-file` | relate-coding-memory | 4.3 and 5.0 | 1.0 and 1.0 | $0.098 and $0.165 |
| `edits-file` | no plugin | 3.0 and 3.0 | 0 | $0.029 and $0.026 |

The run of 2026-11-26 (Claude Code 2.1.325, $1.47), when the memory tools
were not loaded upfront and the server gave no instructions:

| Case | Arm | Mean turns | Mean cache write / read | Mean cost |
| --- | --- | ---: | --- | ---: |
| `large-file` | relate-coding-memory | 3.0 | 32,327 / 54,474 | $0.149 |
| `large-file` | no plugin | 3.0 | 30,703 / 53,836 | $0.142 |
| `small-file` | relate-coding-memory | 2.0 | 14,512 / 19,165 | $0.074 |
| `small-file` | no plugin | 2.0 | 13,822 / 18,686 | $0.072 |
| `edits-file` | relate-coding-memory | 3.0 | 5,161 / 30,623 | $0.028 |
| `edits-file` | no plugin | 3.0 | 4,659 / 30,743 | $0.027 |

claude-mem's published numbers for the same questions (its README, 2026-10-06,
Claude Code 2.1.291, same model, 3 runs; not rerun here):

| Case | Gate on | Gate off |
| --- | ---: | ---: |
| `large-file` | 7.3 turns, $0.077 | 3.0 turns, $0.124 |
| `small-file` | 2.0 turns, $0.073 | 2.7 turns, $0.074 |
| `edits-file` | 5.0 turns, $0.052 | not run by claude-mem |

Reading it:

- **Every answer and edit was right in both arms**, in all four runs.
- **The server's instructions decided whether the edit cost anything.** With
  "Before changing a file, `decisions` with `file`" in them, the agent made
  that call in every edit session (6 of 6 over two runs), for something the
  `PreToolUse` hook hands it anyway when it opens the file: one or two more
  turns and 3 to 6 times the cost. A sentence added to the session-start
  context saying the same thing arrives by itself did not stop the call (the
  second of the two runs). Taking the instruction out of the server did: no
  memory call in the three edit sessions, the same three turns as a plain
  session, $0.028 against $0.026. The Claude Code plugin now starts the
  server with `RELATE_MEMORY_HOOKS=1`, which swaps that sentence for "What is
  recorded about a file or a command is added by itself when you open or run
  it"; a host without the hooks still gets the old one.
- **On the two questions the agent still searches memory in 4 of 6 sessions**
  ("Before re-investigating how something works, search memory"), one more
  turn each and about 4% more than a plain session ($0.006 and $0.003). The
  seeded memories never hold the answer, so here the call can only cost; in
  memory Q&A the same instruction is what makes the agent ask at all.
- **claude-mem's gate is the only thing here that saves money**, and only on
  the large file: by its own numbers, 38% cheaper than its gate-off arm, for
  four more turns. relate-coding-memory has nothing like it.
- The runs come from different days and Claude Code versions, so differences
  of a few cents between the tables are not evidence of anything. A
  controlled comparison needs claude-mem's own arms run on the same machine
  and day (`npm run build && npm run eval:read-gate` in a claude-mem
  checkout, about $1.20).
- What this does not show: three sessions a case. Whether the agent, told
  that file context arrives by itself, asks memory less when memory does hold
  something it needs and no hook delivers it. Memory Q&A runs with the hooks
  off and so with the old instruction; nothing here measures the new one
  where memory has the answer.

## What this does not tell us

Whether either plugin's memory helps. A comparison of that needs cases where
the answer is not in the code: a decision and its reason, a rule the user
gave, a fact that was later replaced. The same harness can run such cases
against both plugins, each with its own store built from the same recorded
sessions.

## Notes on the harness

- Each run works in `<sandbox>/home/cwd`, and the harness makes `home` a git
  repository. relate-coding-memory therefore sees the project as `home` and the fixture
  under `cwd/`, and the seeds are written that way.
- `--keep-temp` is passed because a run's token counts are only in its trace,
  inside the sandbox. The traces are copied to `runs/<timestamp>/traces/`; the
  sandboxes stay in the system's temporary directory (names starting `e-`) and
  can be deleted.
- `RELATE_MEMORY_DEBUG=1` makes the plugin's hooks write their otherwise silent
  failures to stderr, which shows in a run's trace.
