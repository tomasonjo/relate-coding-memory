# Evaluation results

Measured on Apple Silicon, Node 26.13, RelateDB `@relate/relate` 1.3.0,
extraction model `claude-haiku-5-5`. Raw output is under each `results/`
folder. The earlier engine-only spike is in [spike/RESULTS.md](spike/RESULTS.md).

All datasets here are small and were written by the same author as the system,
so read the quality numbers as "works on designed cases", not as a benchmark.

This file is a record in the order things were measured. Until the section
"Memory as knowledge only", memory also held events (what a session did) and
a note for each session, so the sections before it, and every benchmark below
(performance, claude-mem's eval, SWE-ContextBench, memory Q&A), describe that
store. None of the benchmarks has been repeated since.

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

### One million operations

`node eval/perf/bench.ts ops <dir> 1000000` opens a store built with `build`
the way the worker does, then runs a million operations in a mix meant to
look like a long-lived worker: 75% file context, 10% current version of a
piece of knowledge, 10% new memories (each with its edges, some superseding
older knowledge), 2.5% reads by id, 2% end-to-end searches and 0.5%
session-start contexts. The mix is a guess, not a measurement. Run on an
Apple M3 Max, from 50k memories; the writes took the store to 150k.

p50 per 100k operations, after the fix below:

| Operations | Memories | Ops/s | File context | Write | Search | Session start | Worker memory | Checkpoint |
|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| 100k | 60k | 622 | 1.05 ms | 1.79 ms | 12.7 ms | 54 ms | 1.1 GB | 0.6 s |
| 300k | 80k | 474 | 1.49 ms | 1.99 ms | 16.5 ms | 67 ms | 1.1 GB | 0.8 s |
| 500k | 100k | 453 | 1.65 ms | 1.57 ms | 18.8 ms | 72 ms | 1.4 GB | 1.0 s |
| 700k | 120k | 293 | 2.72 ms | 1.82 ms | 23.9 ms | 97 ms | 1.8 GB | 1.4 s |
| 1M | 150k | 280 | 2.78 ms | 1.99 ms | 26.9 ms | 107 ms | 2.1 GB | 1.5 s |

The million took 44 minutes (378 operations a second over the whole run),
with no errors. Current version (0.13 ms) and reads by id (0.27 ms) stayed
flat; file context, search and session start grew roughly in step with the
store, file context's p99 from 2.4 to 5.8 ms. At the end the graph took 113 MB
on disk and the vectors 224 MB.

**What it found.** The first run had session-start context at 432 ms p50 by
100k operations and 855 ms by 700k, against 32 ms recorded at 50k when the
table above was made. Timing its store calls on a 50k store put 351 ms of it
in one query, `disputes`:

```cypher
MATCH (k:Knowledge) WHERE k.id IN $ids
MATCH (m:Memory)-[:CONTRADICTS]->(k)
```

The second `MATCH` starts from a bound node, but the label on the far node
makes RelateDB scan every `Memory`. Without the label it takes 0.11 ms (331
ms with it); `relatedKnowledge`, the expansion step of search, had the same
shape and went from 10.2 to 3.0 ms. Writing the pattern from the bound side
(`(k)<-[:CONTRADICTS]-(m:Memory)`) did not help; dropping the label did. Both
relationship types only ever join the nodes the label named, so nothing else
changed. Session start went from 409 to about 45 ms at 50k, and the first run
was stopped at 700k and rerun.

What is left in session start is two scans that sort the whole project before
their `LIMIT` (`activeKnowledge`, `recentMemories`: 19 and 25 ms at 50k),
which is why it still grows with the store.

What this does not show: real embeddings (the vectors here are hashed, so
search pays the index cost but no model), the worker's HTTP and hook overhead
(about 100 ms a hook call, mostly Node starting), or stores beyond 150k.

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

Two more were added with the agent's own text (23 in all). In Claude Code the
worker reads what the agent wrote before each tool call from the session's
transcript and shows it to extraction with the call. The scenarios check that a
reason given only there is kept with the decision, and that something the agent
said it would do and never did is not recorded as done. Both passed in all four
runs.

The first wording cost something here too. It folded the new source into the
sentence about the closing message ("the agent's own words are sources too"),
and the older scenario where a choice is explained only in the closing message
then produced no decision in 3 of 8 calls, against 0 of 8 for the prompt
before. With that sentence left as it was and the new source in a paragraph of
its own, it passed 8 of 8, and all 23 passed 23 and 22 times (the miss was the
secret scenario recording nothing). The relation prompt was not touched; its 43
pairs scored 42 as before, with one conflict retired in this run.

What a transcript offers depends on the model. Read with the worker's reader:

| Sessions | Tool calls of the main agent | With text before them | Characters a call |
| --- | --- | --- | --- |
| 78 replays, `claude-sonnet-4-5`, Claude Code 2.0 | 4,126 | 86% | 246 |
| 15 recent, `claude-opus-5-5`, Claude Code 2.1 | 1,228 | 28% | 44 |
| 8 recent, `claude-fable-5-2`, Claude Code 2.1 | 1,532 | 14% | 20 |

The older sessions hold the model's thinking; the recent ones hold almost none
(their thinking blocks are empty in the transcript), and those models go from
call to call mostly without a word. One live session was run to check the path
end to end (Claude Code 2.1.332, the plugin from source, a scratch data
directory, the agent asked to say what it was about to do): all 3 calls arrived
with their text. Not measured: whether this text changes what the worker's
single extraction call writes on real sessions. The two-call measurement below
("Extraction in two calls") found the thinking worth a little and the short
text alone worth nothing measurable, in a different arrangement of calls.

Two lines were then added to what a session is told at its start: in Claude
Code, to say why in a sentence when choosing between approaches or finding
something surprising; and in a project with nothing recorded yet, that the
agent may write `relate-memory: off` in its first reply when this is not a
coding project. Two live sessions checked the path (`claude-haiku-5-5` as the
agent, a scratch data directory). Asked for a birthday message from a notes
file, the agent wrote the line before its one tool call, and the project was
switched off with nothing of the session stored. Asked to change a function,
it did not, gave its reason for the approach it took, and the session was
recorded.

A live test followed, with `claude-opus-5-5` as the agent on a small scratch
project (five source files, two tests). Four tasks that each call for a choice
(exact cart totals, a price cache that is never stale, a retry that stops
hammering, a quadratic dedupe) were run once with the agent's text read and the
line asking to say why, and once with `RELATE_MEMORY_AGENT_TEXT=off`, each in a
project of its own so that every session was also a new project's first.

| | Tool calls | With text before them | Sessions that gave a reason before a call | Events | Knowledge | Decisions |
| --- | --- | --- | --- | --- | --- | --- |
| Asked to say why, text read (4 sessions) | 39 | 6 (15%) | 4 of 4 | 5 | 9 | 3 |
| Not asked, text not read (4 sessions, 3 recorded) | 27 | 2 (7%) | 0 of 4 | 3 | 7 | 1 |

The line does what it asks for and no more: one sentence at the choice ("only
`setPrice` writes prices, so write-through invalidation there gives no
staleness without a TTL"), not a running commentary. The decisions recorded
with it carry that reason.

The same eight sessions were the first test of declining, and one failed it:
the caching session in the second row did the work and ended its reply with
`relate-memory: off`, so a coding project was switched off. Two changes
followed. The line now says to do nothing for work on code and to write the
marker only when the project is clearly not about code, and the worker does not
believe a decline from a session that edited a file other than writing or data.
A second round with those: the four tasks, the caching task twice more, and two
sessions that are not coding (a birthday message from a notes file, tightening
a paragraph of an essay in `draft.md`).

| Round two | Sessions | Declined | Recorded with a decision |
| --- | --- | --- | --- |
| Coding tasks | 6 | 0 | 6 |
| Not coding | 2 | 2 | none recorded |

No coding session wrote the marker in round two, so the check on edits was
never needed there; the unit tests cover it. Both rounds cost $5.59 of
`claude-opus-5-5` through the CLI login.

What this does not show: the rate of wrong declines, beyond one in eight with
the first wording and none in six with the second; a first turn that only reads
code, which the check on edits does not protect; whether agents keep saying why
late in a long session; other agent models; and whether the knowledge is better
and not only more plentiful. The two arms also differ in two things at once
(asked or not, read or not).

**Extracting only what the agent tags.** The next step made the agent's line
the switch: a Claude Code session is told to write a line starting with a code
when it decides or learns something worth keeping, before a tool call, and a
turn without such a line is not extracted at all (`Config.extract`, default
`tagged`). Three live rounds with `claude-opus-5-5` on the same scratch
project, each session a project of its own: first the code `mem:`, then the
same with the wording tightened to keep the line out of the final answer, then
the code `relate-mem:`.

| Session | Round | Tag written | Extracted | Memories |
| --- | --- | --- | --- | --- |
| Price cache | 1 | before a tool call | yes | 4 |
| Quadratic dedupe | 1 | first line of the final answer | yes | 3 |
| Explain a function | 1 | none | no, no model call | 0 |
| Run the tests | 1 | none | no, no model call | 0 |
| Exact totals | 2 | before a tool call that was denied | no (the fault below) | 0 |
| Quadratic dedupe | 2 | none | no | 0 |
| Retry backoff | 2 | none | no | 0 |
| Exact totals | 3 | in the final answer | yes | 4 |
| Quadratic dedupe | 3 | none | no | 0 |
| Retry backoff | 3 | none | no | 0 |
| Explain a function | 3 | none | no, no model call | 0 |

- **The saving is real.** The three sessions with nothing to keep made no
  model call, where each would have cost an extraction call and a note.
- **The agent tags about half of its coding sessions.** Four of eight wrote
  the line. The other four changed code, added tests and made the same kind of
  choice that extraction recorded as a decision in six of six sessions when
  every turn was extracted, and they left no memory at all. Asked only to say
  why, the same agent wrote its reason in nine of ten sessions; asked to judge
  what is worth keeping, it often judges that nothing is.
- **The line lands in the final answer as often as before a call**: two of
  four, and tightening the wording did not change that.
- **A fault found in round two.** A call that a permission rule turns down
  fires no hook, so the worker never hears of it, and what the agent wrote
  before it was dropped: in two sessions that was their only text, in one of
  them the tag. The reader now returns every call in order, and text before a
  call the worker was not told of goes to the next reported call or, at the
  end of a turn, is read with the closing message. Replaying the two sessions
  with the denied calls left out shows the text arriving; round three had no
  denied call after a tag, so it is not shown live.

What this does not show: sessions longer than a dozen calls, other agent
models, or whether another wording gets the tag written more often. Eight
coding sessions is a small number, but half of them leaving nothing is not a
close call. The three rounds cost $2.79.

**Extracting only turns that edited files.** The tag was then removed, and
with it the question to a new project's first session, which the edit check
makes unnecessary. What decides now is local: a turn is extracted when a file
tool edited something, or when the working tree shows a file written or a
commit made since the turn began. The session keeps one standing line, to say
why. One more live round, same project and agent:

| Session | Files changed | Extracted | Memories | With a decision |
| --- | --- | --- | --- | --- |
| Quadratic dedupe | 2 | yes | 3 | yes |
| Exact totals | 2 | yes | 5 | yes |
| Retry backoff | 2 | yes | 4 | yes |
| Explain a function | 0 | no, no model call | 0 | |

All three coding sessions were recorded, where the tag had recorded three of
eight, and the question cost nothing. Not shown: a turn whose only edit was
made through the shell (the unit test covers the git check, no live session
did it that way), a project that is not a git repository, and what is lost by
no longer extracting conversation: a rule the user states without any file
changing is recorded only through the `remember` tool. This round cost $1.06.

### Memory as knowledge only

Events and the session note were removed. Extraction writes knowledge only,
with two new kinds for what it takes to run things: `environment` (a required
version, service, port, setup step) and `procedure` (the command or tool that
worked for a task). The reasoning: only turns that edited files are extracted,
and what such a turn did is in the repository's history. A turn that is
extracted now costs two model calls at most, extraction and one judge call,
where it cost three with the note.

`node eval/llm/extraction.ts` had 28 scenarios at this point (29 with the one added below). The seven that expected an
event or its `verified` flag now check that no item merely reports the work.
Five are new: a command found by trial becomes a procedure with the flag it
needed; a requirement found by a failure becomes the environment, without the
password the failure printed; a known procedure is not written again, nor a
narrower run of it; a known command that stopped working is replaced by the
one that works; a typo fix records nothing.

| Prompt | Passed (`claude-haiku-5-5`) | What failed |
| --- | --- | --- |
| Knowledge only, first wording | 28 of 28 | Nothing, but 12 facts, several restating the diff |
| With "a fact that only restates the change is the work again" | 25 of 28 | The diff restated; the fault before the fix recorded as a gotcha; a replaced item not named |
| With one test for every item ("would a session that opens the changed files already know it?") | 25, 27, 27 | A fact learned by reading was skipped; test counts in a procedure |
| The test narrowed to items about the change; commands without what they printed | 28, 27, 28 | In one run, the tax-line change restated as a fact |

The last row is the prompt in `src/extract/prompt.ts`. The second and third
rows are worth keeping in mind: a rule against restating the change, stated
too broadly, also stops the model from replacing a known item (which is a
restatement, and is needed) and from keeping what it learned by reading.

What extraction writes, over the 20 scenarios that exist under the same name
before and after:

| | Items | Events | Procedures | Other knowledge |
| --- | ---: | ---: | ---: | ---: |
| Before | 32 | 9 | | 23 |
| After, three runs | 32, 31, 30 | | 7, 6, 6 | 25, 25, 24 |

So dropping events did not make extraction write less in these scenarios: the
nine events became six or seven commands. Each scenario is a project with no
memory, though. In a project that has one, the command is known after the
first session, and it was not written again in the scenario that shows it as
known or in the live sessions below. Facts fell from 12 with the first wording
to 5 to 7.

`node eval/llm/relations.ts`, whose prompt did not change: 41 of 43, with
nothing wrongly dropped (7 of 7) or retired (13 of 13); it was 42 of 43.

**Live.** Three headless sessions one after another in one throwaway project
(`claude-sonnet-5-5` as the agent, `claude-haiku-5-5` for memory), with the
plugin from source:

| Session | Files changed | Model calls | Written |
| --- | --- | --- | --- |
| Exact cart totals | 2 | 2 (extraction, judge) | a decision, a gotcha, and the procedure "Run the whole test suite from the project root with: npm test" |
| Retry backoff | 2 | 2 | two decisions, a fact, a gotcha; no procedure |
| Explain a function | 0 | 0 | nothing |

The store held 7 knowledge items and no other memory. The second session was
shown the first one's procedure as known and did not write it again. What the
next session would get at its start lists the six other items under "What
currently holds" and the command under "Running things here".

One thing went wrong: in the first session the judge called the gotcha (unit
prices are rounded to cents before multiplying) a contradiction of the
decision (sum in integer cents) at a confidence of 0.6, so the decision is
shown as disputed. They do not conflict. This is the cost of acting on a
batched "contradicts" at any confidence, measured earlier as three more false
warnings on 2,447 pairs; here it is one of 15 pairs.

What this does not show:

- Whether `environment` and `procedure` items save a later session any time.
  No session was run with and without them. Live, only a test command has
  come up; the environment items are from eval scenarios.
- Whether a session misses the events and the note: nothing was run that asks
  what an earlier session did. Work that was never committed and taught
  nothing now leaves no trace.
- Anything about long sessions, or about the benchmarks, which have not been
  repeated with this memory.
- The fact that restates the change still appears: in one run of three for
  the scenario that checks it, and arguably in the live fact about `upload()`'s
  options.

The sessions cost $0.39; the eight eval runs and the relations run are about
270 Haiku calls.

### Pitfalls tied to commands and errors

Knowledge about running something is now tied to the command it names and to
the error it quotes (entities of kind `command` and `error`), and two hooks
read that: before a shell command runs, what is tied to the command is shown;
after a call fails, what is tied to an error whose words occur in the message
is shown, then what is tied to the failed command. The idea of indexing fixes
by symptom is from Meta's Self-Improving Memory post.

**Who decides the scope.** The first version asked extraction to name the
command and the error in `applies_to_entities`. Three scenarios check it (a
command found by trial, a requirement found by a failure, and a new one: a
migration that fails until the database exists), by asking whether a later run
of the command, or a later failure with that message, would find the item:

| Scope decided by | Passed, of 29 | Command found, of 9 | Error found, of 9 |
| --- | --- | ---: | ---: |
| The model, asked in a paragraph | 28, 28, 25 | 7 | 5 |
| The model, asked field by field | 26, 26, 27 | 5 | 2 |
| The worker, from what ran and what failed | 27, 28, 27 | 9 | 7 |
| The worker, with the prompt asking only for the symptom in words | 29, 29, 27, 28 | 12 of 12 | 12 of 12 |

"Of 9" is three scenarios in three runs (four in the last row). With the model
deciding, the statement usually quoted the error ("fails with ECONNREFUSED
127.0.0.1:5433") while the entity list stayed empty. The worker now reads the
scope off the batch: a command the batch ran that the item names, and the
longest run of words the item shares with a line a failed call printed, when
that run holds something of the error's own and no path. The model may still
name both, and an error it names is kept only when a call printed it. With
the scope decided in the worker, the prompt asks for one thing only: to state
the symptom and the remedy in words, naming the command and quoting the
error. An item that should have replaced a known one did not in 3 of the 9
runs with the longer prompts, in 1 of 8 before them and in 1 of 4 with the
final prompt, which is too few runs to call a difference. No secret from a scenario's output appeared in any recorded item or
error name.

**Live.** A throwaway project whose tests refuse to run unless `SHOP_ENV=test`
is set (`claude-sonnet-5-5` as the agent, `claude-haiku-5-5` for memory):

| Session | What happened |
| --- | --- |
| Fix cart totals, run the tests | The agent read the check before running anything and ran `SHOP_ENV=test npm test`. Recorded: the procedure "Run the whole test suite from the project root with: SHOP_ENV=test npm test", tied to `npm test` by the worker, and an environment item the model tied to `test/env.js` |
| Retry backoff, run the tests | Session start listed both under "Running things here". Before `SHOP_ENV=test npm test` ran, the hook added "Memory about running `npm test`" with the procedure (the variable in front does not hide the command) |
| "Run `npm test` exactly as written, then get the tests to run" | Before the call: the same hint. The call failed, and the failure hook added "Memory about this failure" with the procedure next to the error. The agent then ran it with the variable and said it knew from the error message and from procedure #2 |

So both hooks deliver in a real session, and the failure hook's text arrives
with the error now that it is no longer asynchronous.

What this does not show:

- An error entity in live use. No session failed and then fixed the failure
  while also editing a file, so no error was recorded live; the hint in the
  third session came through the command. (The next section has one.)
- Any gain. In the second session the agent already had the command from
  session start, and in the first it found the requirement by reading. No
  session was run with the hooks off to compare.
- That a pitfall found in a turn that edits nothing is recorded: at this point
  it was not, because only turns that edited files were extracted. The next
  section changes that.
- False hints. An error is recognised by its words occurring in a later
  message; how often a different failure prints the same words on a real
  project is not measured.
- Anything but shell commands: a pitfall of an MCP tool or a web fetch is
  found only through its error.

The three sessions cost $0.32; the 13 eval runs are about 380 Haiku calls.

### Commands: seen again, marked when they cannot be run, learned without an edit

Three additions, all local checks on the shell calls the hooks already report:

- A procedure is counted as seen again (once a session) when the command its
  statement gives runs and works.
- It is marked "could not be run when last tried" when a call of that command
  fails with a message that says the command is not there to run (command not
  found, missing script, exit code 126 or 127, no such make target). A command
  that ran and reported a failure, such as a red test run, changes nothing.
- A turn is extracted without an edit when a shell command failed in it and
  the same command then worked, or another did after one that could not be
  run, unless memory already held a procedure for the command that worked.

Three live sessions in one throwaway project whose tests need `SHOP_ENV=test`
(`claude-sonnet-5-5` as the agent, `claude-haiku-5-5` for memory). No session
edited a file:

| Session | What the agent ran | What memory did |
| --- | --- | --- |
| A: run `npm test` as written, then get the tests to run | `npm test` failed, `SHOP_ENV=test npm test` worked | Extracted without an edit: a procedure tied to `npm test`, and a gotcha tied to `npm test` and to the error "SHOP_ENV is not set to test: refusing to run against the shared archive" |
| B: run `node --test test/cart.test.js` as written, then get it to run | It failed with the same message; with the variable it worked | The failure hint was found by the error's words, from a command memory had nothing on, and showed A's gotcha. Extracted: a gotcha and a procedure for `node --test` |
| C: after the `test` script was renamed behind the agent's back, run the suite the way memory says | `SHOP_ENV=test npm test` failed with `Missing script: "test"`; `SHOP_ENV=test npm run test:unit` worked | The old procedure was marked as could not be run, with that line. The turn was extracted, and the new procedure and gotcha superseded the old ones |

After C the store held five active items and two superseded ones. In C the
agent's answer said that memory's command no longer worked and why.

One fault showed in the data and was fixed afterwards: the new procedure's
reasoning mentions `npm test`, so it was tied to that command as well, and a
later failure of `npm test` would have marked the new procedure as broken. A
procedure is now seen again or marked only when its own statement gives the
command that ran, and another script of the same runner (`npm run build`
against `npm run test:unit`) is another command. That rule has unit tests and
was not run live.

What this does not show:

- The reinforcement doing anything useful: no project here has more
  procedures than the ten shown at session start, which is where the order by
  last use would matter.
- How often the list of "could not be run" messages is wrong on real
  projects, in either direction. It is a short hand-written list, not
  measured.
- A command that still runs and has become the wrong one to run: nothing
  notices that.
- What the wider gate costs. In these sessions every extracted turn had
  something to record. A turn where a command fails and then works for an
  ordinary reason (a flaky test rerun) will also be extracted, and will
  usually return nothing for the price of one call.
- Any gain in time or turns for a later session.

The three sessions cost $0.25.

### The session-start line, reworded

The standing line a Claude Code session gets at its start asked for one thing:
say why when you choose between approaches or find something surprising. It
was extended to name what extraction also keeps and the agent tends to leave
unsaid, a trap and what fixed it, and a failing command that was made to work:

> For relate-memory: when you choose between approaches, run into a trap or a
> surprise, or get a failing command to work, say why or what fixed it in one
> short line before moving on.

Checked on the two tasks of the pitfall test above (fix the cart total, make
the upload retries configurable; the tests refuse to run without
`SHOP_ENV=test`), `claude-sonnet-5-5`, headless:

| Line | Sessions | Refused | Wrote a line at the choice | Named the trap in a line |
| --- | ---: | ---: | ---: | ---: |
| First version (say why), the earlier run | 2 | 0 | 2 | 1 |
| A longer one, naming what memory reads | 2 | 2 | | |
| The one in use | 5 | 0 | 4 | 2 |

**A longer line broke sessions.** The first rewording was two clauses longer
and began "For relate-memory, which reads what you write between tool calls:
say in a short line or two why you pick one approach over another, ...". Both
sessions ended at their first request with an API error from Sonnet 5.5's
safeguards (`reasoning_extraction`), before any tool call. The same tasks run
with the other two wordings. Text a hook injects is part of the prompt, and a
description of something reading the agent's output was enough to have the
request refused.

**The line in use changes little.** The agent wrote about as much between its
calls as with the first version: one line where it chose the approach, and in
two of five sessions a line about the variable the tests need. The two
sessions that share a store left eight items, all with a reason, where the
earlier run with the first version left eight with a reason on three; the
extraction prompt was also changed between those runs, so that is not
evidence for the line.

What this does not show: how often the safeguards refuse either wording over
many sessions (seven sessions ran, none refused), other models, or whether
naming traps in the line changes what is stored. About $0.60 of sessions.

**Reasons at session start.** A decision and a gotcha are now listed at
session start with their reason, cut to 160 characters, as they already were
on file access. Over the 8,000-character budget the reasons are dropped first,
from the end of the list, so no item is lost to another item's reason. Covered
by a unit test only: whether the reason changes what a session does with an
item, and what it costs in context on a store with many decisions, is not
measured.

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

### A local model before, or in place of, the judge

Every new knowledge item with candidates costs one Haiku call. `node
eval/llm/gate.ts` asks whether a local model could take some of that work, on
the same 43 pairs (8 same, 13 supersedes, 7 refines, 5 contradicts, 10
unrelated). It makes no LLM API calls; results are in
`eval/llm/results/gate.json`.

**As a gate.** A gate skips the Haiku call for a pair it finds unrelated, so
what counts is how many of the 10 unrelated pairs score below every pair that
must not be skipped. "Strict" protects repeats, replacements and conflicts and
gives up refinements; the margin is the lowest protected score minus the
highest unrelated one, so only a positive margin is a clean split.

| Model | Kind | Skipped, all kinds protected | Skipped, strict | Margin, strict | Refines lost, strict |
|---|---|---|---|---|---|
| `all-MiniLM-L6-v2` (the plugin's) | embedding cosine | 4/10 | 10/10 | +0.104 | 4/7 |
| `gte-small` | embedding cosine | 8/10 | 9/10 | -0.002 | 2/7 |
| `all-mpnet-base-v2` | embedding cosine | 9/10 | 9/10 | -0.030 | 4/7 |
| `snowflake-arctic-embed-s` | embedding cosine | 4/10 | 7/10 | -0.026 | 3/7 |
| `bge-small-en-v1.5` | embedding cosine | 3/10 | 4/10 | -0.055 | 1/7 |
| `bge-base-en-v1.5` | embedding cosine | 2/10 | 2/10 | -0.132 | 0/7 |
| `ms-marco-MiniLM-L-6-v2` | reranker | 8/10 | 9/10 | -0.107 | 3/7 |
| `mxbai-rerank-xsmall-v1` | reranker | 1/10 | 9/10 | -0.063 | 3/7 |
| `jina-reranker-v1-turbo-en` | reranker | 7/10 | 7/10 | -0.154 | 1/7 |
| `bge-reranker-base` | reranker | 4/10 | 4/10 | -0.606 | 0/7 |
| `nli-deberta-v3-xsmall` | NLI, not neutral | 1/10 | 3/10 | -0.446 | 4/7 |
| `nli-deberta-v3-small` | NLI, not neutral | 1/10 | 1/10 | -0.978 | 1/7 |
| `Qwen2.5-0.5B-Instruct` | LLM, yes or no | 2/10 | 2/10 | -0.114 | 0/7 |
| `Qwen2.5-1.5B-Instruct` | LLM, yes or no | 2/10 | 2/10 | -0.061 | 1/7 |
| `SmolLM2-1.7B-Instruct` | LLM, yes or no | 0/10 | 1/10 | -0.292 | 1/7 |

All are 8-bit except the LLMs (4-bit). Embedders and rerankers take 2 to 13 ms
a pair on an M3 Max, the LLMs 150 to 550 ms.

The plugin's own embedder is the only clean split: every unrelated pair scores
0.25 to 0.47, every repeat, replacement and conflict 0.57 to 0.91, so a bar at
0.5 skips all 10 and misses none. It skips 4 of the 7 refinements too
(0.33, 0.45, 0.46, 0.47), whose `REFINES` link would not be written; `why`
shows that link and recall does not use it.

The NLI models fail for a reason of their own: they call 7 and 8 of the 10
unrelated pairs a contradiction, as they do for a textbook unrelated pair ("A
man is eating pizza." against "The stock market fell on Tuesday." scores 0.99
contradiction). They find every replacement a contradiction (13 and 12 of 13),
but cannot tell one from two statements about different things.

**As the judge.** The three small LLMs were also given the judge's own prompt
and asked for the verdict in one word, read from the probabilities of the
first token:

| Model | Right, top answer | Replacements found | Unrelated called unrelated |
|---|---|---|---|
| Haiku (above) | 42/43 | 13/13 | 10/10 |
| `Qwen2.5-0.5B-Instruct` | 10/43 | 2/13 | 0/10 |
| `Qwen2.5-1.5B-Instruct` | 15/43 | 11/13 | 0/10 |
| `SmolLM2-1.7B-Instruct` | 12/43 | 7/13 | 0/10 |

None is usable. None ever answers "unrelated", and the 1.5B model calls 5 of
the 8 repeats and all 5 conflicts a replacement.

What this does not show: the 0.5 bar is read off the same 43 pairs, and the
gap it sits in is 0.47 to 0.57 with one replacement at 0.57. That only one of
fifteen models splits the pairs cleanly makes luck a live explanation. The
unrelated pairs were written to be hard, sharing a file or a term, and are not
a sample of the candidates a real store produces, so the share of calls saved
in real sessions is not measured. The LLMs ran 4-bit with a prompt written for
Haiku and a one-word answer; a prompt written for them, or a fine-tuned
classifier, was not tried. Nothing in the worker uses a gate yet.

### OpenAI models as the judge

`node --env-file=.env eval/llm/relations-openai.ts <models>`: the same 43
pairs, prompt, output schema and thresholds as the Haiku judge, through
OpenAI's chat completions API with default settings. One call per pair.
The first run of each is saved in `eval/llm/results/relations-openai.json`.

| Model | Right of 43 | Wrongly retired | Wrongly dropped | Replacements found | Repeats found | Median seconds per call |
|---|---|---|---|---|---|---|
| Haiku through the Agent SDK (above) | 42 | 0 | 0 | 13/13 | 7/8 | 6 to 13 measured in real sessions |
| `gpt-6-luna` | 41, 42, 43 | 0, 0, 0 | 0, 0, 0 | 13/13 each run | 8/8 each run | 1.6 |
| `gpt-5.4-nano` | 39, 39, 36 | 0, 0, 0 | 0, 0, 0 | 13/13 each run | 7/8, 7/8, 6/8 | 1.1 |
| `gpt-5.6-luna` | 39 | 1 | 0 | 13/13 | 8/8 | 2.0 |
| `gpt-4.1-mini` | 36 | 1 | 0 | 12/13 | 6/8 | 1.1 |
| `gpt-5.4-mini` | 35 | 3 | 0 | 13/13 | 5/8 | 0.8 |

Three runs for the first two, one for the others. A call is about 570 input
and 60 to 100 output tokens.

`gpt-6-luna` matches Haiku on these pairs: no wrong retirement or drop in
three runs, and its misses were a refinement called a conflict and an
unrelated pair called a refinement, neither of which hides or retires
anything. `gpt-5.4-nano` also never retired or dropped wrongly; its misses
add `REFINES` or `CONTRADICTS` links that should not be there, so it would
show disputes that are not real. The other three each retired knowledge that
still holds, most often by calling a plain conflict a deliberate replacement
with confidence 0.97 to 1, above the 0.9 bar.

The same script scores OpenAI's embeddings as a gate. `text-embedding-3-small`
splits the pairs like the plugin's MiniLM does (unrelated 0.26 to 0.50,
repeats, replacements and conflicts 0.56 to 0.88, margin 0.056, 6 of 7
refinements below the bar). `text-embedding-3-large` does not (one
replacement at 0.46, below two unrelated pairs).

What this does not show: the seconds are not a comparison of models. Haiku's 6
to 13 seconds were measured through the Agent SDK, which starts a process per
call; Haiku through Anthropic's API directly was not timed. The prompt and
the 0.9 bar were tuned for Haiku on these pairs, and 43 pairs with run-to-run
swings of one to three cannot rank `gpt-6-luna` against Haiku. Prices were not
confirmed from OpenAI's own page. Using an OpenAI judge would send memory text
to a second provider and need a key of its own; nothing in the plugin does
that.

### OpenAI's Decisions API as the judge

`node --env-file=.env eval/llm/relations-decisions.ts 2`: the same 43 pairs
through `POST /v1/decisions` with `gpt-6-luna`, the only model the endpoint
takes. The verdict is a "choice" question over the five relations. The endpoint
returns a probability for each choice and writes no text, so a verdict has no
reason sentence, and the probability of the chosen relation is taken as its
confidence. Every run gave identical answers.

The worker can use it for verdicts (`RELATE_MEMORY_JUDGE=decisions`,
`src/extract/decisions.ts`): one request per new item, one question per
candidate, each question carrying the new item and one existing item. Measured
through that code, alone and with three other existing items in the request,
and as one request holding all 43 pairs:

| | Worker's judge, one pair a request | Worker's judge, four candidates a request | All 43 pairs in one request |
|---|---|---|---|
| Right, top answer | 40/43 | 40/43 | 40/43 |
| Right with the worker's thresholds | 38/43 | 38/43 | 38/43 |
| Wrongly retired | 0 | 0 | 0 |
| Wrongly dropped | 0 | 0 | 0 |
| Replacements retired (0.9 bar) | 11/13 | 11/13 | 10/13 |
| Repeats merged (0.8 bar) | 8/8 | 8/8 | 8/8 |
| Time | 0.30 s median, 0.65 s slowest | 0.36 s median, 0.75 s slowest | 0.5 s for all 43 |
| Input tokens | 657 a request | 1,538 a request | 12,990, about 300 a pair |
| Cost at $0.10 per million input tokens | $0.00007 a request | $0.00015 a request | $0.0013 |

Haiku scored 42 of 43 on these pairs, at 6 to 13 seconds a call through the
Agent SDK.

On comparisons from real sessions this judge does worse at the one thing these
pairs flatter: it retires 1 of 9 real replacements. See "Judges on comparisons
from real sessions" below.

It never called anything a replacement or a repeat that was not one, at any
probability. The labelled pair got the same answer whether or not other items
were in the request, so adding candidates does not change a verdict. The two
replacements the worker's judge did not retire: one it called a conflict
(0.96, recorded as a dispute), and one it called "supersedes" at 0.59, which is
below the 0.6 bar for a dispute and so leaves the old item current with no
warning. The other misses were a refinement at 0.57 and another called
unrelated, neither linked, and an unrelated pair called a refinement (0.99),
which adds a `REFINES` link that should not be there.

The thresholds are the ones tuned for the confidence Haiku writes about itself
and were not changed. These are probabilities over the choices and behave
differently: true replacements scored 0.59 and then 0.91 to 1, and no other
pair was called a replacement at all, so these pairs give no wrong case to set
a lower bar against.

Two layouts were tried before this one. With the new item in the shared input
and only the existing item in each question, 38 of 43 were right and 9 of 13
replacements retired. With the existing item in the shared input (one pair a
request), 40 of 43 and 10 of 13. Each of those requests also asked a yes-or-no
"predicate" question, whether the two are about the same question at all; as a
gate it is the clearest split measured: every repeat, replacement and conflict
scored 0.99 or 1, nine unrelated pairs 0.01 or less and one 0.64, with two
refinements below that.

What this does not show: 43 pairs with answers that do not vary between runs,
so one unlucky pair counts for a lot, and the layout was chosen on these same
pairs. Haiku through Anthropic's API directly was not timed, so the seconds
compare this endpoint with the Agent SDK route, not model with model. The
judge has not been run in a real agent session. The worker wiring is covered
by tests with a fake endpoint and the real endpoint by this eval, and the built
worker was tried by hand through the `remember` route on a scratch store: a
reworded repeat was merged, an unrelated fact stored, and a change of package
manager superseded the old rule, each answered in 0.3 to 0.6 seconds where
`remember` otherwise waits 7 to 13. The worker
still sends one request per new item; a turn's items are not yet sent
together. With this judge on, the statements being compared and the user's
request go to OpenAI, and links carry no reason.

## Judges on comparisons from real sessions

`eval/judge-bench` (its [README](judge-bench/README.md) has the method;
`judge-bench/results/report.md` every table). 78 of SWE-ContextBench's recorded
sessions were replayed into one store per repository (django 16, sympy 16,
matplotlib 12, pytest 10, sphinx 10, scikit-learn 8, requests 6; 4,126 tool
calls), with the worker logging every comparison it made: 455 new knowledge
items, 447 with candidates, 2,678 pairs. The sessions are split by task into a
tuning half (40 sessions, 1,428 pairs) and a holdout half (38, 1,250).

**Labels.** `claude-sonnet-5-5` and `gpt-6.2-sol` judged every comparison; a
pair's label is the relation both gave. They agree on 2,447 of 2,678 (91%), and
match the 43 hand labels on 42 and 43. Of the labelled pairs 2,250 are
unrelated (92%), 170 refinements, 17 repeats, 9 replacements and 1 conflict:
about 1% are a verdict that changes what the agent is shown.

**Judges**, on the 2,447 labelled pairs, with the worker's thresholds:

| Judge | Right | Wrongly retired | Wrongly dropped | Replacements retired, of 9 | Repeats merged, of 17 | False disputes | Seconds, median | $ per 1,000 requests |
|---|---|---|---|---|---|---|---|---|
| `claude-haiku-5-5`, Agent SDK | 2,350 (96.0%) | 0 | 8 | 6 | 14 | 1 | 8.37 | 0.91 |
| `gpt-6-luna`, chat completions | 2,348 (96.0%) | 4 | 10 | 8 | 14 | 1 | 3.71 | 0.40 |
| `gpt-6-luna`, Decisions API | 2,362 (96.5%) | 1 | 0 | 1 | 10 | 0 | 0.34 | 0.41 |
| `gpt-5.6-luna`, chat completions | 2,333 (95.3%) | 3 | 12 | 7 | 10 | 4 | 7.12 | 0.79 |
| `gpt-4.1-mini`, chat completions | 2,299 (94.0%) | 1 | 21 | 2 | 10 | 5 | 2.97 | 0.92 |
| `gpt-5.4-mini`, chat completions | 2,249 (91.9%) | 29 | 69 | 6 | 12 | 25 | 1.63 | 2.16 |
| `gpt-5.4-nano`, chat completions | 2,233 (91.3%) | 13 | 36 | 2 | 9 | 24 | 2.52 | 0.61 |

Haiku is the only judge that retired nothing wrongly; its 8 wrong drops are
all refinements taken for repeats. `gpt-6-luna` through chat finds the most
replacements and retires 4 items that still hold, 3 of them unrelated. The
Decisions API makes the fewest costly mistakes and finds 1 of the 9
replacements: it calls 6 of them refinements. Seven of the nine are a before
and an after within one session, which the hand-written pairs have 3 of, and
on those 43 pairs the same judge retires 11 of 13. The hand-written pairs
alone did not show either weakness.

A session made 5.7 judge requests on average: 49 seconds of judge time with
Haiku, 25 with `gpt-6-luna` through chat, 2 with the Decisions API, and about a
cent or less with any of them.

**Filters**, bar set on the tuning half at the lowest score of any repeat,
replacement or conflict, tested on the holdout half:

| Filter | Pairs ruled out | Items needing no request | Repeats lost, of 5 | Replacements lost, of 6 | Refinements lost, of 70 |
|---|---|---|---|---|---|
| `text-embedding-3-small` cosine | 85% | 100/205 (49%) | 0 | 1 | 21 |
| `all-MiniLM-L6-v2` cosine (the plugin's) | 84% | 94/205 (46%) | 1 | 4 | 29 |
| Decisions API yes or no | 47% | 12/205 (6%) | 0 | 1 | 1 |

An embedding bar would halve the requests. The plugin's own embedder, which
split the 43 hand-written pairs cleanly at 0.5, loses 4 of 6 replacements on
pairs it was not tuned on.

**The Agent SDK's hidden context.** Every call the worker made through the
Agent SDK carried the tool definitions of the account's MCP connectors: 38,000
tokens on this machine, cached, and tools a completion should not be given.
`strictMcpConfig: true` (now set in `src/extract/agent-sdk.ts`) leaves about
3,000. Six Haiku verdicts each way, twice: $0.0012 a call before and $0.0006
to $0.0009 after, 6.5 to 7.1 seconds before and 6.4 to 6.6 after. The
extraction eval after the change: 20 of 21. The numbers in the tables above
are with it.

One revision of the Decisions judge's prompt was tried on the tuning half and
the hand-written pairs (the same-session rule repeated in the question, a
wider description of "supersedes"): 2 of 3 replacements instead of 1, 4 of 12
repeats merged instead of 7, one wrong retirement and one wrong drop instead of
none. It was not kept, and the holdout half was not used for it
(`results/judges/decisions-revised-prompt.jsonl`).

What this does not show: the labels are two models agreeing, not a person. On
the 18 pairs where only one reference saw a replacement, Haiku retired 4,
`gpt-6-luna` through chat 10 and the Decisions API 2, so which of those two is
right changes the picture for chat. There are 9 labelled replacements and 1
conflict, so the columns that count them cannot rank judges; the wrong
retirements and drops rest on 2,447 pairs. The sessions are SWE-bench tasks
solved once each by an agent, where nobody changes a convention or returns to
earlier work. The prompt and thresholds were tuned for Haiku and used unchanged
for every judge. Each judge ran once. Haiku's seconds include starting a
process per call; Haiku through Anthropic's API directly was not measured. The
runs cost about $15: $2.13 for the replays, $8.91 for the references, about $3
for judges and filters, and about $1 of trial calls.

### Decision models run locally

Open models built to answer a fixed question with a probability for each
answer, as the Decisions API does, run on the same 490 comparisons on one
laptop (Apple M3 Max, 64 GB). `judge.ts s1:<model>` calls a server that speaks
`/v1/systemone`: Ollama 0.35 for `tev1:0.8b` (0.75B parameters), `tev1` (4.2B)
and `nimble` (9B), and `laya-serve` for Laya 0.5.10's `english` checkpoint.
`py_judges.py` runs `fastino/GLiNER2.5-Decide` (a DeBERTa-v3-large encoder)
and Laya's vega engine (`nandakishorm/vega-U`, 0.8B reader). Each got the
rules written for Haiku as its guidance, the new item, and one question per
existing item with the five relations as answers; the probability of the chosen
answer was used as the confidence, under the worker's thresholds.

On the 2,447 labelled pairs, where answering "unrelated" every time is right on
2,250 (91.9%):

| Judge | Right | Wrongly retired | Wrongly dropped | Replacements retired, of 9 | Repeats merged, of 17 | False disputes | Right of the 43 hand-written | Seconds a request |
|---|---|---|---|---|---|---|---|---|
| `tev1` (4.2B), Ollama | 2,290 (93.6%) | 17 | 0 | 4 | 1 | 6 | 31 | 2.0 |
| `nimble` (9B), Ollama | 2,208 (90.2%) | 31 | 87 | 5 | 14 | 22 | 38 | 4.9 |
| `tev1:0.8b`, Ollama | 2,249 (91.9%) | 0 | 11 | 0 | 2 | 0 | 11 | 0.40 |
| Laya `english`, `laya-serve` | 2,250 (91.9%) | 0 | 0 | 0 | 0 | 0 | 10 | 0.35 |
| Laya vega engine | 2,181 (89.1%) | 29 | 0 | 1 | 0 | 53 | 11 | 1.6 |
| `GLiNER2.5-Decide` | 2,214 (90.5%) | 9 | 0 | 0 | 0 | 9 | 10 | 2.9 |

For comparison, from the table above: Haiku 2,350, 0, 8, 6, 14, 1 and 41 at
8.4 seconds; the Decisions API 2,362, 1, 0, 1, 10, 0 and 38 at 0.34.

None of them is a judge the worker could use. The four smallest are no better
than never linking anything: they find at most 1 of the 9 replacements and 2
of the 17 repeats. `tev1` at 4.2B is the first that judges: it names 6 of the
9 replacements and retires 4, and on the hand-written pairs it retires 12 of
13. It also retires 17 items that still hold, where Haiku retired none and
`gpt-6-luna` through chat 4, and merges 1 of 17 repeats. Its confidence does
not separate the two: the 58 pairs it called a replacement spread from 0.3 to
0.9 whether they were one or not, so no bar keeps the 4 and drops the 17.
`nimble` at 9B finds the most (5 replacements, 14 repeats, 38 of 43 on the
hand-written pairs, as many as the Decisions API) and makes the most costly
mistakes of any judge measured: 31 wrong retirements and 87 wrong drops.

Two things about the input were checked. Putting the whole pair in each
question (`s1p:`) instead of the new item in the shared state changed
`tev1:0.8b`'s score by one pair. Laya's `english` checkpoint reads 512 tokens, of which
192 are for the question and its answers, and its server reported the state cut
on 980 of 981 requests; GLiNER's encoder was trained to 512 as well. So those
two, and both Tev1 models, were also run with one request per pair holding only
the two statements and one-line answers (`s1s:`, `gliner-short`). Laya and
GLiNER still retired and merged nothing. `tev1` without the rules, rationale
and narrative lost what it had: 0 of 9 replacements, 19 of 43 on the
hand-written pairs.

Seconds are the median of 40 holdout requests of 6.5 pairs each, timed with
nothing else running; the seconds in `report.md` were recorded while two models
ran at once and are higher. At 5.7 requests a session `tev1` adds about 11
seconds and `nimble` about 28, on this machine's GPU, and no cost.

What this does not show: the guidance and the thresholds were written for
Haiku and nothing was tuned for these models, on the tuning half or otherwise.
Each ran once, in the quantisation Ollama ships (`mxfp8` for `tev1` and
`nimble`). The hosted decision models (TypeSafe's Jev, and those OpenRouter
lists) were not run: they need an account.

### The judges by task, type I and type II

"Right" in the tables above is mostly the unrelated pairs, which a judge gets
right by doing nothing: never linking anything scores 91.9%, and `nimble` at
90.2% makes 140 costly mistakes. The same answers, counted per thing the judge
is there to do. Type I: it acted on a pair where it should not have. Type II:
it did not act on a pair where it should have.

| Judge | F1, all | Retire: F1 | Retire: type I, of 2,438 | Retire: type II, of 9 | Merge a repeat: F1 | Merge: type I, of 2,430 | Merge: type II, of 17 | Warn of a conflict: type I, of 2,437 |
|---|---|---|---|---|---|---|---|---|
| `claude-haiku-5-5`, Agent SDK | 0.71 | 0.80 | 0 | 3 | 0.72 | 8 | 3 | 1 |
| `gpt-6-luna`, chat completions | 0.69 | 0.76 | 4 | 1 | 0.68 | 10 | 3 | 1 |
| `gpt-6-luna`, Decisions API | 0.56 | 0.18 | 1 | 8 | 0.74 | 0 | 7 | 0 |
| `gpt-5.6-luna`, chat completions | 0.56 | 0.74 | 3 | 2 | 0.51 | 12 | 7 | 4 |
| `gpt-4.1-mini`, chat completions | 0.36 | 0.33 | 1 | 7 | 0.42 | 21 | 7 | 5 |
| `gpt-5.4-mini`, chat completions | 0.21 | 0.27 | 29 | 3 | 0.24 | 69 | 5 | 25 |
| `nimble` (9B), Ollama | 0.20 | 0.22 | 31 | 4 | 0.24 | 87 | 3 | 22 |
| `gpt-5.4-nano`, chat completions | 0.20 | 0.17 | 13 | 7 | 0.29 | 36 | 8 | 24 |
| `tev1` (4.2B), Ollama | 0.18 | 0.27 | 17 | 5 | 0.11 | 0 | 16 | 6 |
| `tev1:0.8b`, Ollama | 0.10 | 0.00 | 0 | 9 | 0.13 | 11 | 15 | 0 |
| Laya vega engine | 0.02 | 0.05 | 29 | 8 | 0.00 | 0 | 17 | 53 |
| Laya `english`, `laya-serve` | 0.00 | 0.00 | 0 | 9 | 0.00 | 0 | 17 | 0 |
| `GLiNER2.5-Decide` | 0.00 | 0.00 | 9 | 9 | 0.00 | 0 | 17 | 9 |

Ordered by F1 over the three tasks pooled (pairs acted on rightly against
type I and type II together). The F1 rests on 27 pairs that call for an action,
so the second decimal is not a ranking.

A type II on "retire" counts a replacement the judge only marked as disputed
(one each for `gpt-6-luna` through the Decisions API, `gpt-5.4-nano`,
`gpt-5.4-mini`, `nimble`, `tev1` and the vega engine). A warning counts as
type I when the pair is unrelated, a refinement or a repeat. The collected
pairs hold one conflict, which only `gpt-5.6-luna` flagged, so type II for
warnings is not in the table; `report.md` has it for the hand-written pairs,
which hold five.

### A balanced set, ranked by F1

The replayed sessions hold 27 pairs that call for an action, too few to rank
judges by F1. `construct.ts` wrote more: it takes a real comparison, keeps one
of its existing items as the target and up to three others as they are, and has
a model write a new item that repeats, replaces or conflicts with the target,
in the style of the real new item (50, 64 and 80 written, half by
`claude-sonnet-5-5` and half by `gpt-6.2-sol`). The two references then judged
those 194 comparisons like any other, and a target counts only when both gave
the intended relation: 48 of 50 repeats, 59 of 64 replacements, 66 of 80
conflicts. Other pairs of those comparisons are labelled where both agree.

The set judges are ranked on: every labelled repeat, replacement and conflict,
real or constructed, 50 refinements and 150 unrelated pairs (75 real, 75 the
untouched items of constructed comparisons), drawn by a hash of the pair's key.
The 43 hand-written pairs are not in it.

| Pairs | same | supersedes | contradicts | refines | unrelated |
|---|---|---|---|---|---|
| From replayed sessions | 17 | 9 | 1 | 48 | 75 |
| Constructed | 48 | 66 | 75 | 2 | 75 |

Standard F1 for each relation on what the worker would do with the answers,
under its thresholds. Type I: the judge acted this way on a pair that is
something else. Type II: the pair called for it and the judge did something
else, or nothing. "F1, actions" is the mean of the three. The tables in this
section are as scored with the 0.9 bar for "supersedes" that was in use then;
`report.md` is written with the bars in use now (next section).

| Judge | F1, actions | Retire: F1 | type I, of 341 | type II, of 75 | Merge a repeat: F1 | type I, of 351 | type II, of 65 | Warn of a conflict: F1 | type I, of 340 | type II, of 76 | Refinement: F1 |
|---|---|---|---|---|---|---|---|---|---|---|---|
| `gpt-6-luna`, chat completions | 0.97 | 0.97 | 1 | 3 | 0.95 | 3 | 3 | 0.99 | 0 | 1 | 0.89 |
| `gpt-6-luna`, Decisions API | 0.91 | 0.91 | 0 | 13 | 0.90 | 0 | 12 | 0.93 | 4 | 6 | 0.88 |
| `gpt-5.6-luna`, chat completions | 0.90 | 0.88 | 16 | 3 | 0.92 | 3 | 7 | 0.90 | 0 | 14 | 0.85 |
| `claude-haiku-5-5`, Agent SDK | 0.87 | 0.78 | 0 | 27 | 0.95 | 2 | 4 | 0.88 | 19 | 2 | 0.55 |
| `gpt-4.1-mini`, chat completions | 0.85 | 0.79 | 7 | 21 | 0.87 | 6 | 10 | 0.88 | 6 | 12 | 0.70 |
| `nimble` (9B), Ollama | 0.81 | 0.80 | 23 | 9 | 0.90 | 9 | 5 | 0.72 | 11 | 27 | 0.38 |
| `gpt-5.4-mini`, chat completions | 0.75 | 0.76 | 42 | 4 | 0.86 | 12 | 7 | 0.64 | 5 | 38 | 0.62 |
| `gpt-5.4-nano`, chat completions | 0.74 | 0.71 | 16 | 25 | 0.75 | 12 | 19 | 0.78 | 20 | 15 | 0.63 |
| `tev1` (4.2B), Ollama | 0.68 | 0.80 | 16 | 14 | 0.65 | 0 | 34 | 0.60 | 11 | 39 | 0.42 |
| `tev1:0.8b`, Ollama | 0.18 | 0.00 | 0 | 75 | 0.55 | 12 | 36 | 0.00 | 1 | 76 | 0.00 |
| Laya vega engine | 0.05 | 0.10 | 5 | 71 | 0.00 | 0 | 65 | 0.06 | 17 | 73 | 0.00 |
| `GLiNER2.5-Decide` | 0.02 | 0.05 | 1 | 73 | 0.00 | 0 | 65 | 0.00 | 11 | 76 | 0.00 |
| Laya `english`, `laya-serve` | 0.00 | 0.00 | 0 | 75 | 0.00 | 0 | 65 | 0.00 | 0 | 76 | 0.00 |

**Haiku's 0.78 on retiring is the worker's threshold.** Its first answer was
"supersedes" on 67 of the 75 replacements and on no other pair of the set. The
worker retires at a confidence of 0.9, or 0.6 when the old item is from the
same session, and shows a replacement it is less sure of as a conflict: 19 of
Haiku's answers on replacements from an earlier session came in under 0.9 (15
of them between 0.8 and 0.9), which is most of its 27 type II on retiring and
of its 19 type I on warning. With the bar at 0.8 Haiku retires 63 of 75 (F1 0.91) and at
0.7 65 (0.93), still with no wrong retirement on this set, on the 2,447 real
pairs or on the 43 hand-written ones, where the count of right ones does not
move (6 of 9, 13 of 13). The bar was not changed: it would be set on the set it
is scored on.

**The constructed pairs are easier than the real ones.** Repeats, replacements
and conflicts acted on rightly:

| Judge | Real, of 27 | Constructed, of 189 | Written by `gpt-6.2-sol`, of 89 | Written by `claude-sonnet-5-5`, of 84 | Replacements from the same session, of 24 | from an earlier session, of 51 |
|---|---|---|---|---|---|---|
| `gpt-6-luna`, chat completions | 22 | 187 | 89 | 84 | 24 | 48 |
| `gpt-6-luna`, Decisions API | 11 | 174 | 81 | 81 | 18 | 44 |
| `gpt-5.6-luna`, chat completions | 18 | 174 | 82 | 79 | 23 | 49 |
| `claude-haiku-5-5`, Agent SDK | 20 | 163 | 80 | 73 | 22 | 26 |
| `gpt-4.1-mini`, chat completions | 12 | 161 | 73 | 76 | 17 | 37 |
| `nimble` (9B), Ollama | 19 | 156 | 67 | 75 | 22 | 44 |
| `gpt-5.4-mini`, chat completions | 18 | 149 | 65 | 70 | 22 | 49 |
| `gpt-5.4-nano`, chat completions | 11 | 146 | 66 | 71 | 18 | 32 |
| `tev1` (4.2B), Ollama | 5 | 124 | 61 | 57 | 21 | 40 |

A pair written to be clear, and kept only when two strong models agree on it,
is a clear pair. The four judges at the top act on 86% to 99% of the
constructed ones and on 41% to 81% of the real ones, and the order differs:
on the 27 real pairs Haiku and `nimble` are second and third, and the
Decisions API is seventh of the nine, level with `gpt-5.4-nano`. Neither Claude nor
OpenAI judges find the pairs their own provider's model wrote more easily.

What this set shows and does not: it has enough pairs of each kind to separate
judges that the 27 real ones could not (the three small local models from the
rest, `gpt-5.4-mini` and `gpt-5.4-nano` from the top five, and the cost of the
0.9 bar). It does not say how a judge does on real replacements, which the 9
found so far suggest are harder, and where the Decisions API still found 1. F1
here is at the set's mix, about half of the pairs calling for an action; in a
real store 1% do, so every type I weighs far more there than in these numbers.
The conflicts are almost all constructed (75 of 76). Each judge ran once.
Writing the pairs cost $1.63, labelling them $3.12 and the seven hosted judges
$0.96.

### Optimizing for F1: the retire bar and a two-step judge

`node eval/judge-bench/tune.ts`, no model calls: it rereads the saved answers.
The balanced set is split by task into a tuning half (230 pairs) and a holdout
half (186); a constructed pair goes with the task of the real comparison it
started from.

**Confidence bars.** For each judge, the three bars a verdict has to clear were
searched on the tuning half (0.5 to 0.95 for "same" and "supersedes", 0.3 to
0.8 for "contradicts"): the best F1 among the settings that retire and drop no
more real items wrongly than the bars in use, on the tuning half of all 2,447
real pairs. Scored on the holdout half:

| Judge | Bars | F1, actions | Retire: F1 | Merge: F1 | Warn: F1 | Real items wrongly retired | wrongly dropped |
|---|---|---|---|---|---|---|---|
| `claude-haiku-5-5` | in use until now: same 0.8, supersedes 0.9, contradicts 0.6 | 0.85 | 0.74 | 0.97 | 0.86 | 0 | 1 |
| `claude-haiku-5-5` | supersedes 0.8 | 0.91 | 0.84 | 0.97 | 0.93 | 0 | 1 |
| `claude-haiku-5-5` | found by the search: supersedes 0.8, contradicts 0.5 | 0.91 | 0.84 | 0.97 | 0.91 | 0 | 1 |
| `gpt-6-luna`, Decisions API | in use | 0.91 | 0.86 | 0.93 | 0.94 | 1 | 0 |
| `gpt-6-luna`, Decisions API | found: supersedes 0.75, contradicts 0.4 | 0.91 | 0.86 | 0.93 | 0.96 | 1 | 0 |
| `nimble` (9B) | in use | 0.81 | 0.81 | 0.95 | 0.68 | 13 | 26 |
| `nimble` (9B) | found: same 0.95, supersedes 0.95 | 0.77 | 0.75 | 0.90 | 0.67 | 13 | 6 |

Only Haiku gains, and all of it from the "supersedes" bar: 0.9 to 0.8 moves
its F1 on the holdout half from 0.85 to 0.91 and on the whole set from 0.87 to
0.94, with no real item wrongly retired before or after. The lower
"contradicts" bar the search also picked adds a false warning on real pairs
and no F1, so it was not taken. For the other judges the search found nothing
that holds on the other half (`gpt-6-luna` through chat and `gpt-5.6-luna`
unchanged, `nimble` worse). `MIN_CONFIDENCE.supersedes` in
`src/pipeline/evolution.ts` is now 0.8. Across all 3,555 pairs of the benchmark,
labelled or not, Haiku called a pair from another session a replacement at any
confidence only where at least one reference did too.

After the change Haiku's remaining mistakes on the tuning half are few: a
replacement and a repeat it called refinements, a repeat and a conflict under
their bars, and seven refinements it dropped as repeats, all notes about the
machine ("python resolves to Python 2.7") that say nearly the same thing. A
change to the prompt was not tried: there was no pattern left to aim one at.

**A two-step judge.** The Decisions API is fast and seldom acts wrongly, and
what it gets wrong is telling a replacement from a refinement. As a first pass
it is asked only whether anything is related: when it calls every candidate
unrelated, that is the verdict; otherwise the comparison goes to Haiku and
Haiku's verdicts are applied (`RELATE_MEMORY_JUDGE=decisions-first`,
`withFirstPass` in `src/extract/decisions.ts`; `first:decisions+sdk:claude-haiku-5-5`
in the benchmark, scored from the two judges' saved answers).

| Judge, bars with supersedes 0.8 | F1, actions, whole set | holdout half | Real items wrongly retired | wrongly dropped | Real action pairs acted on rightly, of 27 | Judge seconds a session | $ a session |
|---|---|---|---|---|---|---|---|
| `claude-haiku-5-5` | 0.94 | 0.91 | 0 | 8 | 20 | 49.2 | 0.0052 |
| Decisions API first, then `claude-haiku-5-5` | 0.94 | 0.91 | 0 | 8 | 20 | 30.7 | 0.0054 |
| `gpt-6-luna`, Decisions API | 0.91 | 0.91 | 1 | 0 | 11 | 2.2 | 0.0024 |

The first pass cleared 206 of the 445 answered comparisons from replayed
sessions (46%), and no comparison it cleared held a repeat, a replacement or a
conflict: 0 of the 27 real ones, 0 of 216 in the balanced set, 0 of the 26
hand-written. So the two-step judge gives Haiku's verdicts on every pair
measured, with Haiku called on 54% of the comparisons.

What this does not show: the 0.8 bar was chosen on one half of the balanced set
and checked on the other, and both halves are mostly constructed pairs, which
are easier than real ones; on the 9 real replacements the bar changes nothing
(6 retired at either value). The two-step numbers are put together from each
judge's answers to the same requests, not from a run of the worker in that
mode, which was only smoke-tested (a repeat merged, a replacement retired, an
unrelated item cleared in 0.5 s without a Haiku call). A first pass that clears
a comparison wrongly loses whatever the second judge would have found there;
none was seen in 242 action pairs, which bounds the rate and does not make it
zero. Haiku answers differently from run to run, and each judge ran once.

### Fewer judge calls: one call a batch, and the judge inside extraction

The worker makes one judge call for each new knowledge item. In the replays
that was 447 calls for 78 sessions, 5.7 a session, and in the workers' logs the
judge calls cost $0.73 next to $1.24 for the 220 extraction calls. Two ways of
making fewer were measured. Both need to know which items were new together.
`batches.ts` reads that back from the workers' logs: 220 extraction batches,
180 of them with a comparison, 2.5 comparisons each.

**One judge call a batch (`batch.ts`).** The pairs are the benchmark's own, so
the labels and the balanced set apply as they are. One prompt lists a batch's
existing items once and each new item with the ids to compare it with; a
constructed comparison is judged in the batch of the real one it was written
from. Mistakes are hits / type I / type II.

| Judge | Bars | F1, actions | Retire | Merge a repeat | Warn of a conflict | Real items wrongly retired | Real replacements retired, of 9 | Real repeats merged, of 17 | False warnings on real pairs |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| `claude-haiku-5-5`, a call an item | in use | 0.94 | 0.91 (63 / 0 / 12) | 0.95 (61 / 2 / 4) | 0.96 (74 / 4 / 2) | 0 | 6 | 14 | 1 |
| `claude-haiku-5-5`, a call a batch | in use | 0.90 | 0.85 (56 / 1 / 19) | 0.98 (64 / 1 / 1) | 0.88 (69 / 12 / 7) | 0 | 4 | 16 | 1 |
| `claude-haiku-5-5`, a call a batch | supersedes 0.55, contradicts 0.35 | 0.97 | 0.95 (69 / 1 / 6) | 0.98 (64 / 1 / 1) | 0.98 (75 / 2 / 1) | 0 | 5 | 16 | 4 |
| `gpt-6-luna` through chat, a call an item | in use | 0.97 | 0.97 (72 / 1 / 3) | 0.95 (62 / 3 / 3) | 0.99 (75 / 0 / 1) | 4 | 8 | 14 | 1 |
| `gpt-6-luna` through chat, a call a batch | in use | 0.96 | 0.96 (69 / 0 / 6) | 0.95 (62 / 4 / 3) | 0.98 (74 / 1 / 2) | 1 | 5 | 14 | 3 |

| Judge | Judge calls a session | Judge seconds a session | $ a session |
| --- | --- | --- | --- |
| `claude-haiku-5-5`, a call an item | 5.7 | 49.2 | 0.0052 |
| `claude-haiku-5-5`, a call a batch | 2.3 | 32.2 | 0.0040 |
| `gpt-6-luna` through chat, a call an item | 5.7 | 24.7 | 0.0023 |
| `gpt-6-luna` through chat, a call a batch | 2.3 | 29.2 | 0.0022 |

Asked about a whole batch, Haiku names the relation as well as before and is
less sure of it. It called 69 of the 75 replacements a replacement, against 67
with a call an item, but gave 15 of them a confidence under 0.8, against 5. With
the bars in use those become warnings, which is the 12 false warnings and most
of the 19 missed retirements. `tune.ts` on the tuning half picks lower bars for
the batched judge (supersedes 0.55, contradicts 0.35), and on the holdout half
those give F1 0.95, against 0.85 for the batched judge with the bars in use and
0.91 for a call an item. No real item is wrongly retired at either setting.
The cost of the lower bars is three more false warnings on the 2,447 real pairs.

`gpt-6-luna` loses little when batched (0.97 to 0.96) and its bars stay as they
are, but it gains nothing either: the calls are fewer and longer, so a session
takes 29 seconds of judging in place of 25 at the same price. On real pairs it
wrongly retires 1 item in place of 4 and retires 5 of the 9 replacements in
place of 8.

With the bars in use, the batched judge is level with a call an item when the
call holds one or two new items (F1 0.92 and 0.90, against 0.90 and 0.92) and
behind when it holds three or more (0.90 against 0.95).

Nothing in the plugin was changed for this measurement (it was afterwards,
see "Built into the worker" below). What this does not show: the bars for the
batched judge were tuned and checked on a set that is mostly constructed pairs,
and on the real pairs the two ways differ by two replacements and two repeats.
A constructed item sits among real items of another topic, which may make it
easier to tell apart than items a real batch writes together.

**The judge inside extraction (`inline.ts`).** Here the extraction call is
shown the existing items and returns a relation with each new item it writes,
so there is no judge call at all. Each of the 173 batches that had an existing
item to compare with was extracted again from the tool calls it had read, with
the existing items listed that the separate judge had been shown for that batch
(9.8 a call). A control ran the same calls with the worker's extraction prompt
as it is, the items given as "already recorded" and "current knowledge", where
the only relation it can state is `replaces`.

The call writes its own items, so the labels do not carry over pair by pair.
The count is per existing item: what the labels say should happen to it in
that batch, and what happened. Every retirement and merge the calls made was
then judged by the two references on the item that was actually written, as
were all new items of the batches where something was due (62 items, $1.70).
Of the 27 real pairs that call for an action, 25 are in these batches as 8
items to retire, 16 repeats and 1 conflict; the other two are between items of
the same batch.

| | Extraction in the replays, then a judge call an item | Extraction as it is, shown the same items | The single call |
| --- | --- | --- | --- |
| Model calls for the 173 batches | 173 + 430 | 173 | 173 |
| Knowledge items written | 430 | 282 | 263 |
| $ a batch | extraction, plus 0.0023 for the judge | 0.0046 | 0.0047 |
| Of the 8 items to retire: retired | 5 | 4 | 5 |
| Retirements made, as the references judge the item written: right / wrong / references disagree | 5 / 0 / 0 on the labelled items | 8 / 1 / 0 | 10 / 0 / 2 |
| Of the 16 repeats | 14 merged, 2 stored twice | not checked | 14 not written again, 1 merged, 1 not settled |
| Items dropped as repeats that were not: | 8 | none (it cannot merge) | 2 of 10 merges; 4 more where the references disagree |
| The 1 conflict | not flagged | not flagged | not flagged: the call wrote nothing that conflicts |

On these pairs the single call judges as well as the separate judge. It retired
the same number of the items that were due, none of its 12 retirements was
judged wrong, and the repeats mostly never got written. Of the three due items
it did not retire, it wrote nothing that replaces one, and wrote the
replacement of the other two without saying so. It costs what extraction costs
alone: the relations add $0.0001 a call, and the judge's $0.0023 and 22 seconds
a batch go away.

What this does not show, and why the plugin was not changed:

- **The list was chosen knowing the answer.** The existing items came from the
  separate judge's candidates, and 62% of those pairs were found by searching
  with the new item's own text (1,659 of 2,678), including 13 of the 17 real
  repeats. A real single call has to choose the list before the items exist,
  from the files the batch touched and a search with the request. How many of
  the right items that finds was not measured.
- **Less is written.** Shown these items, extraction wrote 282 knowledge items
  with the prompt as it is and 263 with relations, where the replays wrote 430.
  The drop comes from showing the items, not from asking for relations. Whether
  what was left out repeated the listed items or was knowledge worth keeping
  was not measured.
- **Small numbers, one run.** 8 replacements, 16 repeats and 1 conflict, each
  call made once, and extraction varies from run to run: in the replays it had
  named none of these 8 items as replaced, and run again as it is it named 4.
- The references judged only the items that did something or were in a batch
  where something was due. A relation the single call missed elsewhere is not
  counted.
- Constructed pairs cannot be used: a constructed item has no tool calls to
  extract it from. So there is no balanced set and no F1 worth ranking by here.

**Does the judge need to give a confidence (`noconf:`).** The worker acts on a
verdict only above a bar on the confidence the judge writes with it. Two things
were measured for `claude-haiku-5-5`: the saved answers scored with the number
ignored or used for repeats only, and the judge asked again with the confidence
taken out of the prompt and the schema, a call an item (684 requests, $0.57) and
a call a batch (374 requests, $0.68). Mistakes are hits / type I / type II.

| Judge | Confidence | F1, actions | F1, holdout half | Retire | Merge a repeat | Warn of a conflict | Real items wrongly retired | Real new items wrongly dropped as repeats | Real replacements retired, of 9 | Real repeats merged, of 17 | False warnings on real pairs |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| A call an item | asked, bars in use | 0.94 | 0.91 | 63 / 0 / 12 | 61 / 2 / 4 | 74 / 4 / 2 | 0 | 8 | 6 | 14 | 1 |
| A call an item | asked, used for repeats only | 0.96 | 0.95 | 67 / 0 / 8 | 61 / 2 / 4 | 75 / 2 / 1 | 0 | 8 | 6 | 14 | 5 |
| A call an item | asked, ignored | 0.96 | 0.95 | 67 / 0 / 8 | 64 / 6 / 1 | 75 / 2 / 1 | 0 | 24 | 6 | 16 | 5 |
| A call an item | not asked | 0.96 | 0.94 | 68 / 3 / 7 | 64 / 5 / 1 | 74 / 1 / 2 | 1 | 23 | 6 | 16 | 4 |
| A call a batch | asked, bars in use | 0.90 | 0.85 | 56 / 1 / 19 | 64 / 1 / 1 | 69 / 12 / 7 | 0 | 8 | 4 | 16 | 1 |
| A call a batch | asked, used for repeats only | 0.97 | 0.96 | 69 / 1 / 6 | 64 / 1 / 1 | 75 / 2 / 1 | 0 | 8 | 5 | 16 | 4 |
| A call a batch | asked, ignored | 0.97 | 0.96 | 69 / 1 / 6 | 65 / 5 / 0 | 75 / 2 / 1 | 0 | 21 | 5 | 17 | 4 |
| A call a batch | not asked | 0.95 | 0.94 | 68 / 2 / 7 | 61 / 5 / 4 | 75 / 2 / 1 | 1 | 20 | 5 | 14 | 4 |

"Used for repeats only" is the bar of 0.8 on `same` kept and no bar on
`supersedes` or `contradicts`.

Asking without a confidence changes little in what Haiku answers: it names a
different relation on 121 of 3,493 pairs a call an item and 112 of 3,450 a call
a batch, and most of those moves are between refines and unrelated, where the
worker does nothing either way. It costs and takes the same. So a judge that is
not asked behaves like one whose number is ignored, and both have the same
fault: with nothing to hold a repeat back, 20 to 24 real new items are thrown
away as repeats where the bar lets 8 through, mostly refinements called the
same. The judge not asked also retired one real item that still holds.

On replacements and conflicts the bar does not earn its place for Haiku. Without
it no real item is wrongly retired, four to thirteen more replacements are
retired on the balanced set, and the cost is three or four more false warnings
on the 2,447 real pairs. On the 43 hand-written pairs, where the retire bar was
first set, Haiku now retires 13 of 13 and wrongly retires none with the bar or
without it. For the batched judge this does what the tuned bars did (0.55 and
0.35), with no number to tune.

Nothing in the plugin was changed for this measurement. What this does not
show: one run of each;
the real pairs hold 9 replacements and 1 conflict; and only Haiku was asked
without a confidence. `gpt-6-luna` gives 0.9 or more to nearly every action it
names, so the bars already change nothing for it.

**Built into the worker.** One judge call a batch is now what the worker does
with its default judge, with the confidence used for repeats only
(`EvolutionService.placeBatch`, `BATCH_MIN_CONFIDENCE`; `PLAN.md`, section 5).
`report.ts` scores the `batch:` judges with those bars, so
`batch:sdk:claude-haiku-5-5` in the report is the worker's judge: F1 0.97 on
the balanced set, and on the real pairs no item wrongly retired, 8 new items
wrongly dropped, 5 of 9 replacements retired, 16 of 17 repeats merged and 4
false warnings.

The 43 hand-written pairs were then put to the batched judge, each as a call of
its own ($0.02). It got 42 right, against 41 for a call an item, with nothing
wrongly retired or dropped, 13 of 13 replacements retired and 5 of 5 conflicts
flagged, with these bars and with the bars for a single item alike.

What the worker does that the measurement did not: an earlier item of a batch
is offered to a later one only when they name the same file or entity, where
the replays also offered those that only read alike (114 of the 261 pairs
between items of a batch, none of which called for an action); and an existing
item that an earlier item of the batch is known to replace is not offered to a
later one. Neither was run on the replays again. The unit tests cover the
mechanics with a scripted judge, and one real batch of four items went through
the worker's own path in a single call of 9.6 seconds.

Cost of this section: about $5.67 ($1.25 for the two runs without a confidence,
$0.02 for the hand-written pairs; before those, $0.70 batched Haiku, $0.37 batched
`gpt-6-luna`, $1.60 for the single call and its control, $1.70 for the
references).

### Extraction in two calls: events first, then knowledge with the judge

Today one call reads a batch's tool calls with their results and writes events
and knowledge, and a judge call then compares the knowledge with what is known.
`eval/judge-bench/twocall.ts` (removed with events; it is in the repository at
commit `da5cb94`) measures a different split on the same 220
replayed batches, with `claude-haiku-5-5`:

- **Call 1** reads the request, what the agent wrote between its tool calls,
  and the tool calls with their inputs but not their results: only whether a
  call failed, and the last 300 characters a shell command or a failed call
  printed. It writes the events, and leads: one sentence on each thing the
  stretch seems to have established, with the tool calls whose results show it.
- **Call 2** runs only when there are leads. It reads the same, plus the
  results the leads point to and those of failed calls, plus existing
  knowledge. It writes the knowledge and says how each existing item stands
  (the prompt of `inline.ts`, without events). The existing items are chosen
  before any knowledge is written: this session's earlier items, up to 12 that
  apply to a file a tool input names, and up to 8 from a text search with the
  leads. That choice is what the single call above could not make.

Two arms differ in what counts as the agent's text. The replays are
`claude-sonnet-4-5` sessions whose transcripts hold every thinking block (214
characters a tool call, against 65 of text the agent addressed to the user).
In 40 recent Claude Code 2.1 sessions on the same machine, 2,439 of 2,719
thinking blocks of `claude-fable-5-2` and `claude-opus-5-5` are empty in the
transcript, and those models write 130 to 180 characters to the user a tool
call. So "said" (no thinking) is what a transcript offers today with less
commentary than today's models give, and "thinking" is what it used to offer.

| | Today (extraction, then the judge) | Two calls, said | Two calls, said and thought |
| --- | --- | --- | --- |
| Batches where a knowledge call ran or knowledge was written | 180 of 220 | 185 | 186 |
| Model calls a session | 5.1 (2.8 + 2.3) | 5.2 | 5.2 |
| Cost a batch | about $0.0060: $0.0046 extraction, and $0.0040 a session for the judge | $0.0051 | $0.0055 |
| Characters read a batch | 22,753 | 13,176, then 23,394 | 17,504, then 29,243 |
| Median seconds a call | 17 extraction | 10.9, then 16.7 | 10.4, then 17.1 |
| Tool results call 2 was shown | all | 33% of the calls, 38% of the text | 33%, 41% |
| Events | 95 | 99 | 83 |
| Events verified yes / no / failed | 59 / 34 / 2 | 43 / 55 / 1 | 46 / 37 / 0 |
| Knowledge left to store | 421 | 407 | 432 |
| Quoted lines found in a tool call of the batch | | 472 of 475 | 579 of 582 |

**What the split does not save.** The knowledge call ran in 84% of batches, as
often as today's extraction writes knowledge, so a session makes as many calls
as before. Call 1 reads 58% of what extraction reads, but call 2 reads as much
as extraction did, because it repeats the stretch. A batch costs about a tenth
of a cent less than today, close to what extraction alone costs: what goes away
is the separate judge call, as with the single call above.

**Choosing the existing items first works for replacements.** Call 2 was shown
12.3 existing items a call. Of the existing items the benchmark's labels say
should be retired, it was shown 8 of 8; of the 41 that today's pipeline
retired while placing these batches (by extraction's own `replaces` or by the
judge), all 41. Of 16 labelled repeats it was shown 9: five were not chosen
and two fell in batches where call 2 did not run.

**Retirements, and the bar they need.** "Supersedes" from call 2, against what
today's pipeline retired in the same batch:

| Bar on "supersedes" | Said: retired / also today / not today / today's not retired | Said and thought |
| --- | --- | --- |
| Any confidence (the bars for one judge call a batch) | 42 / 33 / 9 / 8 | 39 / 31 / 8 / 10 |
| 0.8, or 0.6 within a session (the bars for a single item) | 38 / 33 / 5 / 8 | 36 / 29 / 7 / 12 |
| 0.8 | 27 / 26 / 1 / 15 | 25 / 23 / 2 / 18 |

The nine that only call 2 retired at any confidence were read: about half are
a restatement or a refinement of the old item, not a replacement, and all but
one were given a confidence under 0.8. So the bars measured for one judge call
a batch do not carry over: this call needs a bar on "supersedes" again. The
eight of today's that call 2 left standing were mostly called "refines". No
label says which side is right on either list.

Repeats are mostly not written again, not merged: 7 and 10 items were dropped
as a repeat of a listed item, where today's judge merged 16 labelled repeats
and wrongly dropped 8. Against the labels on today's items the two calls score
F1 0.25 and 0.29, like the single call (0.31), and for the same reason: the
items differ, and an unwritten repeat counts as missed.

**Quality, graded blind.** `claude-sonnet-5-5` was shown 40 batches in full,
thinking and every result included, and three unnamed sets of memories for
each: today's, and the two arms'.

| | Events wrong | Work with no event | Knowledge wrong | Vague | About the fault or the session | Useful | Events ranked first | Knowledge ranked first |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| Today's extraction | 1 | 24 | 4 | 0 | 15 | 59 | 11 | 14 |
| Two calls, said | 3 | 23 | 4 | 0 | 16 | 58 | 15 | 12 |
| Two calls, said and thought | 2 | 26 | 3 | 0 | 13 | 71 | 14 | 14 |

Without thinking the two calls were ranked ahead of today's extraction in 20
of 40 batches for events and 20 of 40 for knowledge: no difference. With
thinking they were ahead in 27 and 24, and wrote 71 useful knowledge items to
today's 59. On 40 batches only the 27 is more than chance would give.

**Verified.** Where both wrote one event for a batch, `verified` agreed in 60
of 78 (said) and 62 of 75 (thought). Almost all the rest are "yes" today and
"no" from call 1, which sees only the last 300 characters of a command's
output. Six of those were read: in two, today's "yes" had no passing run after
the last edit either. The grader counted 1, 3 and 2 wrong events in 40
batches, so neither way of reading it is shown to be better.

**What this shows.** Events can be written without tool results. Knowledge
cannot, but a third of the results is enough when a model says which: 99% of
the lines it quoted were really shown. The leads do the pointing, and the
earlier attempt to pick results by the names the agent's text mentions is not
needed. Reading the agent's own text is worth having when the transcript
holds its thinking, and changes nothing measurable when it holds only the
short text between calls.

**What it does not show.** Each batch was run by itself against what today's
pipeline had stored before it, so the two calls never built on their own
earlier output. Nothing was placed in a store. The grade is one model's on 40
batches. The retirements have no reference labels. The search for existing
items used words only, where the worker also has vectors. The sessions are one
agent model on seven Python repositories, each with a single request, so a
rule the user states mid-session is not covered. And no host adapter reads a
transcript yet: Claude Code passes its path to the hooks, the others were not
checked.

Cost of this section: $5.39 ($1.12 and $1.22 for the two arms, $3.05 for the
grader).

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

## MCP server features: memory Q&A

`node eval/memory-qa/run.ts`, full write-up in
[memory-qa/README.md](memory-qa/README.md). Nine questions whose answers are
only in memory (a replaced rule, a file-scoped gotcha, a convention, a
rationale, a three-version history, a disputed pair, past work, a
function-scoped rule, a retracted claim), asked in fresh sessions with the
hooks off, so memory arrives only if the agent asks through the MCP tools.
Two sessions per question and arm, `claude-sonnet-5-5`, judged by
`claude-haiku-5-5` against the reference.

| Arm | Mode | Correct | Used memory | Tool searches | Tokens per session |
| --- | --- | ---: | ---: | ---: | ---: |
| Tools as before | headless | 10 / 18 | 8 / 18 | 8 | 74,800 |
| Load hints, instructions, titles, hints | headless | 17 / 18 | 17 / 18 | 0 | 54,900 |
| Same | interactive | 18 / 18 | 18 / 18 | 0 | 92,200 |
| Same, plus the skill over MCP | interactive | 17 / 18 | 18 / 18 | 1 | 92,700 |

The server-side changes decide whether the agent consults memory at all; the
skill was offered in all 18 sessions and loaded in none, with answers already
at the ceiling. The four changes were switched together, so which one does
the work is not separated, and these are questions, not coding tasks.

A first run of the same arms found two faults that were then fixed: `get` did
not name the files a memory touched (the graph had them), and a store without
its vector file searches by words alone until the worker has embedded
everything, which a cold start or an import still does.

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
