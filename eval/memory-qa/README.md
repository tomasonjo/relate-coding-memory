# Memory Q&A: do the new MCP features change how the agent uses memory?

On 2026-11-24 Anthropic made MCP skills (beta), tasks and elicitation
generally available in Claude Code, on top of the stateless 2026-07-28 MCP
revision ([announcement](https://claude.com/resources/articles/skills-over-mcp-tasks-and-more)).
relate-coding-memory's MCP server moved to the MCP TypeScript SDK v2 for this, and
now offers:

- **titles and read-only hints** on its tools (eight when this was run, six of them read-only; `timeline` has since been removed);
- **`anthropic/alwaysLoad`** on `search` and `decisions`, so Claude Code loads
  them with the session instead of behind tool search;
- **server instructions**: one paragraph on when to reach for memory;
- **a skill over MCP**, `using-project-memory` ([SKILL.md](../../src/mcp/skills/using-project-memory/SKILL.md)),
  on when to look, how far to trust what comes back, and how to follow a
  decision;
- **elicitation** on `retract`: the user confirms before knowledge is hidden
  from later sessions.

This eval asks whether that changes what the agent does with memory.

## Setup

A small repository, `shopfront`, whose code does not hold the answers, and a
store seeded with 9 target memories among 25 others ([fixture.ts](fixture.ts)).
Each question needs one target, and each target exercises a different part of
the graph:

| Question | What it needs from memory |
| --- | --- |
| tax | the current version of a rule that was replaced (`SUPERSEDES`) |
| totals | a gotcha scoped to a file |
| pkg | a convention |
| idem | the rationale of a decision (`why`) |
| deploy | three versions of a policy (`history`) |
| cache | two facts that contradict each other (`CONTRADICTS`) |
| webhook | what an earlier fix learned, and the file it is about (a gotcha; until memory became knowledge only, an event) |
| coupon | a rule scoped to a function (an entity `DEFINED_IN` a file) |
| refund | a retracted claim and what replaced it |

Each session gets one question and nothing else: **the hooks are off**, so no
memory reaches the session unless the agent asks for it through the MCP tools.
Tools are Read, Grep, Glob and the memory tools; `claude-sonnet-5-5` answers.
An answer counts as correct when it contains the expected terms (for the
disputed pair, both values).

Arms (`RELATE_MEMORY_MCP_FEATURES`):

| Arm | Tools | Instructions | alwaysLoad | Skill |
| --- | --- | --- | --- | --- |
| plain | as before (no titles or hints) | no | no | no |
| tools | titles, read-only hints | yes | `search`, `decisions` | no |
| skill | as tools | yes | as tools | yes |

MCP skills do not load in `claude -p`, so the skill arm runs interactive
sessions: [drive.py](drive.py) types the question into a real terminal
session and waits for the turn to end. The comparisons are therefore
**plain against tools in headless mode**, and **tools against skill in
interactive mode**.

## Running it

```bash
node eval/memory-qa/run.ts run --work ~/memory-qa-work --arm plain --mode headless --repeat 2
node eval/memory-qa/run.ts run --work ~/memory-qa-work --arm tools --mode headless --repeat 2
node eval/memory-qa/run.ts run --work ~/memory-qa-work --arm tools --mode interactive --repeat 2 -j 2
node eval/memory-qa/run.ts run --work ~/memory-qa-work --arm skill --mode interactive --repeat 2 -j 2
node eval/memory-qa/run.ts report --work ~/memory-qa-work
```

The work folder must sit outside this repository. A headless session costs
about $0.13; interactive sessions run on the CLI's own login and report no
cost.

## Things that had to be right for the skill to load

Found while building this, and worth knowing for any plugin author:

- Claude Code 2.1.331 or later (2.1.332 here).
- The server must speak the 2026-07-28 revision. With SDK v2,
  `serveStdio(() => server)` negotiates it; Claude Code's debug log then says
  `protocolEra: modern` and `Found 1 skill via skills/list`.
- **A session started from inside the Claude desktop app inherits its
  environment**, and that turns MCP skills off (and transcript saving, through
  the child-session marker). The first sessions here had the server connected
  on 2026-07-28 and never asked for its skills. The eval now starts every
  session with a clean, terminal-like environment.
- An offered skill shows in the session's skill listing as
  `plugin_relate-coding-memory_memory:using-project-memory`. Whether the model then
  loads it is its own decision; the eval counts both.

## Results

2026-12-02, Claude Code 2.1.332, `claude-sonnet-5-5`, 9 questions twice per
arm, judged by `claude-haiku-5-5` against the reference answer
([judge.ts](judge.ts)); the keyword check is shown beside it. This is the run
with memory as knowledge only: the fixture holds no events, and the webhook
target is a gotcha.

| Arm | Mode | Correct (judge) | Correct (keywords) | Sessions that used memory | Memory calls | Tool searches | Tokens per session |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: |
| plain | headless | 7 / 18 | 14 / 18 | 7 / 18 | 9 | 7 | 69,400 |
| tools | headless | **16 / 18** | 16 / 18 | **18 / 18** | 24 | 0 | 52,700 |
| tools | interactive | 16 / 18 | 16 / 18 | 18 / 18 | 25 | 0 | 91,200 |
| skill | interactive | 15 / 18 | 16 / 18 | 18 / 18 | 22 | 0 | 90,700 |

Headless cost: $0.86 for the 18 plain sessions, $0.95 for the 18 tools
sessions.

The run before it (2026-11-30, same versions and models), when the store also
held events and the webhook target was one:

| Arm | Mode | Correct (judge) | Correct (keywords) | Sessions that used memory | Memory calls | Tool searches | Tokens per session |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: |
| plain | headless | 10 / 18 | 15 / 18 | 8 / 18 | 11 | 8 | 74,800 |
| tools | headless | 17 / 18 | 18 / 18 | 17 / 18 | 25 | 0 | 54,900 |
| tools | interactive | 18 / 18 | 18 / 18 | 18 / 18 | 26 | 0 | 92,200 |
| skill | interactive | 17 / 18 | 18 / 18 | 18 / 18 | 26 | 1 | 92,700 |

**The picture is the same, one question lower.** With the server-side changes
the agent used memory in every session and answered 15 or 16 of 18; without
them it used memory in 7 and answered 7. Eight of the nine questions are
answered as before: of the 48 sessions on them with the new server, 46 were
judged correct, and the two that were not are the disputed pair answered with
one side only.

**The webhook question now fails: 1 of 6 sessions with the new server, 6 of 6
before.** It asks whether anyone fixed a problem with webhook retries, and in
which file. Memory no longer holds that a fix was made; it holds what the fix
learned, as a gotcha tied to `src/webhooks/retry.ts`. Every session found the
gotcha with `search` and reported the problem correctly. Five then said that
memory does not name the file, and that the code in the file shows no such
fix (the fixture's code never had it). The one session that passed called
`get`, which prints the files. Two things are in that result:

- `search` lists an item without the files it applies to, so the agent
  cannot tell where a gotcha lives without a second call. That is a gap in
  what the tool prints, and it is not fixed yet.
- "Who fixed what, and where" is a question about history, which memory now
  leaves to the repository. In a real project `git log` answers it; this
  fixture has no history to ask.

**After that run `search` was changed to name the files of each result, and
the eval was changed too.** With the new `search`, the new-server arm was run
once more, headless: 16 of 18 again, and the two misses were again the webhook
question, though both answers now named `src/webhooks/retry.ts`. They were
marked wrong for saying, correctly, that the file holds no such guard, and
because the keyword check wanted the word "duplicate". So the fixture's
`retry.ts` now holds the guard the memory describes (`fixture.ts`), and the
check also accepts "twice" and "second confirmation". On three more sessions
of that question the keyword check passed 3 of 3 and the judge 2 of 3 (the
third verdict contradicts the reason it gives). **The four arms were not
rerun as a whole after these changes**, so the table above is still the last
full run, and it was made with the old fixture and the old `search`.

The paragraphs below describe the earlier run and still hold for the new one.

**The server-side changes are what moved the agent.** With the tools as they
were, the agent reached for memory in 8 of 18 sessions; it often answered
from the code alone ("the project does not say which package manager to
use") or found the memory tools only through tool search (8 searches). With
`search` and `decisions` loaded upfront, titles, read-only hints and the
server instructions, it used memory in 17 of 18 and answered 17 correctly,
with a quarter fewer tokens. The questions it failed without them are the
ones where the code offers a plausible answer of its own: the package
manager, the cache duration, the refund flow, the coupon order, and once the
webhook fix.

**The skill changed nothing measurable.** It was offered in all 18 sessions
and loaded in none: with the tools already in view, the agent went straight
to `search`, and answers were at the ceiling with or without it. This says
nothing about tasks where knowing how far to trust memory matters more than
finding it; those are not in this set.

What this does not show:

- **Which of the four changes does the work.** alwaysLoad, instructions,
  titles and hints were switched together. Tool search going from 8 calls to 0
  suggests alwaysLoad matters most; that is not separated.
- **Real tasks.** These are questions whose answers sit in memory and not in
  the code. Whether the same changes help on a coding task is what
  SWE-ContextBench and SWE-Bench-CL measure.
- **Elicitation.** No question leads to `retract`, so the confirmation is not
  exercised here. At the protocol level, on a 2026-07-28 connection, the first
  call returns `input_required` with the form, a declined retry leaves the
  memory unchanged, and an accepted one goes through to the worker. Claude
  Code's dialog for it has not been seen.
- **Small numbers.** Two sessions per question and arm.

### The first run, and two fixes it led to

A first run of all four arms (in `runs-v1` of the work folder) scored plain
6 / 18 and tools 14 / 18, and found two faults in relate-coding-memory itself rather
than in MCP:

- **`get` did not name the files a memory touched.** The graph holds them
  (`TOUCHES`), and `why` showed them, but `get` printed only the narrative, so
  the agent reported a past fix without saying where it was. `get` now adds a
  `Files:` line ([format.ts](../../src/pipeline/format.ts)).
- **A store without its embeddings searches by words alone** until the worker
  has embedded everything in the background. The fixture was built without
  them, so "which package manager" did not find "managed with pnpm". The
  fixture now embeds at build time, as a store in use would be. The underlying
  gap stays: a store imported or rebuilt without its vector file answers its
  first searches lexically only.

The table above is the second run, after both fixes.
