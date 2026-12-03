# Graph memory for coding agents on RelateDB

Status: all six phases are built. Evaluation results are in `eval/RESULTS.md`
(engine spike in `eval/spike/RESULTS.md`), usage in `README.md`. What remains
before a release is listed under Phase 5 below.
Inspired by `thedotmack/claude-mem` (read at 17.0.0); storage is `relatedb/relate`
(read at 1.3.1).

## 1. What we are building

A Claude Code plugin that gives the agent memory across sessions, with RelateDB
as the only store. It takes claude-mem's core idea and nothing else:

1. **Capture**: watch what the agent does and compress it into memories.
2. **Store**: keep those memories, and how they relate, in a graph.
3. **Recall**: put the right memories back in front of the agent, at session
   start, when it touches a file, and when it searches.

This is a new, lean implementation, not a fork. Feature parity with claude-mem
is not a goal. We reuse its proven ideas (hook-driven capture, LLM-compressed
observations, session summaries, search that returns an index before details)
and improve the memory model where a graph makes that possible.

Left out on purpose: cloud sync, teams and the hosted server, work-view and
review, job queues, media, chat integrations, the web viewer, non-code modes,
and compatibility with claude-mem's HTTP API or ids. Of claude-mem's other
agent hosts, the three with documented command hooks are covered (Codex,
Cursor, Gemini CLI; section 7); the rest can use the MCP tools only.
Importing an existing `claude-mem.db` is a possible later add-on, not part of
this plan.

## 2. RelateDB facts that shape the design

Verified in the RelateDB source and docs:

| Fact | Consequence |
|---|---|
| Whole graph lives in RAM; durability is a WAL plus Parquet snapshots | Store compressed memories, not raw tool output. One embedding per memory. |
| One writer process per store; a second writable open fails immediately | A single worker daemon owns the store. Hooks and the MCP server call it over local HTTP. |
| Read-only opens load the whole graph again and do not see new commits | No side processes open the store. |
| Node client `@relate/relate` binds the C ABI through koffi; no `close()`, no durability option. Measured: works on Node 26 and Bun 1.3 | Worker runs on Node 22+. Checkpoint on shutdown and on a timer. Tests use `:memory:`. |
| Vector search is exact, with the filter applied inside it. Measured on 1.5.0 at 50k: 12 ms filtered top 10, the same ten as an exact scan, and 0.6 GB for the process (1.7 GB on 1.3.0) | Each memory's embedding is a property of its node, searched with `CREATE VECTOR INDEX` and `SEARCH ... WHERE m.project = $p`. |
| Full-text is BM25 with no stored inverted index. Measured: 205 ms per query at 10k memories, 1.06 s at 50k on 1.3.0, the same on 1.5.0, and filters do not reduce it | No text search. Search is by meaning only. |
| Graph operations are fast. Measured at 50k: file-to-knowledge lookup 0.6 ms, durable write 1 ms, no acknowledged write lost on `kill -9` | RelateDB is the system of record for the graph and all text. |
| Traversals must be anchored on the bound node; the same supersession hop took 0.4 ms one way and 463 ms the other | Query shapes are fixed in the store adapter and covered by tests. |
| No embedding generation, no graph algorithms beyond shortest path | We bring an embedder. Graph ranking is Cypher traversal plus scoring in the worker. |
| 1.0 shipped two weeks ago; on-disk format migrates forward only; no dump command | Pin the version. Ship a JSONL export as backup and escape hatch. |

## 3. Memory model

claude-mem stores one flat kind of record (an observation with a type and
concept tags) plus session summaries. The first design here separated **what
happened** (events) from **what is currently true** (knowledge) and connected
both to the code they concern. Events and session notes were later removed:
memory is written only after a turn that edited files, and what such a turn
did is already in the repository's history. What is stored now is knowledge
only, including what it takes to run things in the project.

### 3.1 Nodes

| Node | What it is | Key properties |
|---|---|---|
| `Project` | A repository or workspace | `key`, `name`, `root` |
| `Session` | One agent session | `id`, `host`, `started_at`, `ended_at` |
| `Prompt` | A user request within a session | `number`, `text`, `created_at` |
| `Memory:Knowledge` | Something that holds until replaced: a decision, a fact about the system, a gotcha, a convention, and what it takes to run things: the environment, a procedure | `id`, `kind`, `title`, `statement`, `rationale`, `narrative`, `facts[]`, `created_at`, `status`, `valid_from`, `valid_to`, `seen_count`, `last_seen`, `anchors` (lines its session wrote or quoted, as JSON) |
| `File` | A path in a project | `path`, `project` |
| `Entity` | A recurring thing that is not a file: symbol, module, dependency, config key, command, error | `key`, `kind`, `name` |

Why only knowledge:

- An event (a fix, a feature) is history. Once only turns that edited files
  were extracted, every event described a change that git records with its
  diff, author and date. Events were about a third of what extraction wrote
  in the eval scenarios, never changed, and were shown as "recent work" that
  a session can get from `git log`. The session note repeated them and cost a third model call.
- What git does not record is why a choice was made, what was learned on the
  way, what will trip someone up, and how things are run: the kinds below.
- `environment` and `procedure` items are what a new session needs before it
  can run anything: a required version or service, the command that worked.
  They are shown at session start under their own heading, and extraction is
  shown the ones already known whatever files a turn touched, so the test
  command is written once and replaced when it stops working.
- An approach that was tried and failed is a `gotcha`, with the reason.
- Knowledge can go stale. Each item has a `status` (`active`, `superseded`,
  `retracted`), so "what is the current decision about X" is a direct query
  rather than something the agent infers from a list of old notes.
- Seeing the same knowledge again strengthens it (`seen_count`, `last_seen`)
  instead of storing a duplicate.
- Conventions and preferences the user states ("always use pnpm", "no mocks in
  integration tests") are captured as Knowledge from prompts, which claude-mem
  does not model.

### 3.2 Relationships

```mermaid
graph LR
  S[Session] -- IN_PROJECT --> PJ[Project]
  S -- HAS_PROMPT --> P[Prompt]
  K[Knowledge] -- IN_SESSION --> S
  K -- FROM_PROMPT --> P
  K -- TOUCHES --> F[File]
  K -- MENTIONS --> E[Entity]
  E -- DEFINED_IN --> F
  K -- SUPERSEDES --> K2[Knowledge]
  K -- REFINES --> K2
  K -- APPLIES_TO --> F
  K -- APPLIES_TO --> E
  K -- SUPPORTED_BY --> K2
  K -- CONTRADICTS --> K2
  E -- ALIAS_OF --> E2[Entity]
  F -- RENAMED_TO --> F2[File]
```

- `TOUCHES` carries `mode` (`read` or `modified`).
- `APPLIES_TO` is the scope of a piece of knowledge: the code it governs.
- `SUPPORTED_BY`, `CONTRADICTS` and `REFINES` are the evidence trail. Every
  inferred edge carries `confidence` and `source` (`extraction`, `heuristic`,
  `llm`) so links can be weighted, audited and reversed.
- `SUPERSEDES` sets the older item's `status` and `valid_to`. The current item
  is the active head of the chain.

### 3.3 Indexes

In the graph: unique keys on `Project.key`, `Session.id`, `Memory.id`,
`File.key`, `Entity.key`, and range indexes on `Memory.project` and
`Memory.created_at`.

Search is by meaning, inside RelateDB (from 1.5.0; on 1.3.0 the spike measured
vectors at 30 to 60 KB of RAM each, and they were kept in a sidecar file then):

- **Vectors**: each memory's embedding is its node's `embedding` property, in a
  vector index that carries `project` and `status` so a search is filtered
  inside the index. A `Meta` node records the embedding model; a store embedded
  by another model has its embeddings removed and written again. An upgrade
  moves the embeddings of the old sidecar file onto the nodes; memories still
  without one are embedded when the worker starts. Reads of a memory leave the
  embedding out (`m {.*, embedding: null}`), which halves their cost.
- **No text search.** RelateDB's full-text search still scans every document
  (1.2 s at 50k), and an index kept outside the store was dropped so that all
  search runs in RelateDB. On the retrieval eval, vectors alone did as well as
  the two fused; see `eval/RESULTS.md`.
- Embeddings are derived data: an export leaves them out, and the importing
  store embeds again.

## 4. Capture

Hook-driven, as in claude-mem, with our own extraction schema.

1. `UserPromptSubmit` records the prompt. `PostToolUse` sends the tool call and
   a trimmed result to the worker, which buffers it in memory per session. The
   host adapter first reduces each result to what the input does not already
   say (an Edit result repeats both strings and the whole original file).
2. When the agent stops, the worker asks an LLM to extract memories from the
   turn as structured output: kind, title, narrative, facts, files touched,
   entities mentioned, and for knowledge a one-sentence `statement`, `rationale`
   and scope. Noise is skipped. The model is given the request, the tool calls,
   the agent's closing message, what the session has already recorded, and the
   current knowledge about the files touched, so it can say which items the
   work replaced. A turn with no tool calls is extracted from the conversation
   alone. Only a very long turn is cut into batches, and a batch cut mid-turn
   is marked as work in progress.
   Where the host keeps a transcript its adapter can read (Claude Code), each
   tool call is also shown with what the agent wrote before it: its text to
   the user and, where recorded, its thinking. The hook sends only the call's
   id and the transcript's path. The worker reads the transcript when the
   batch is extracted, from where it last stopped, through
   `HostAdapter.agentText`: the transcript can lag behind the hook that
   reports a call, and one read then covers the batch. Not every call in a
   transcript is reported: ignored tools are not, and a call the user or a
   permission rule turns down fires no hook at all. The reader therefore
   returns every call in order, and what was written before an unreported
   call goes to the next reported one, or, after the turn's last reported
   call, is read with the closing message. (Found live: two agents wrote
   their line just before a shell command that was denied, and it was lost.) A quote kept as evidence must still
   come from a tool call, never from the agent's words.
   A session in such a host gets one standing line at its start
   (`format.ts`): when you choose between approaches, run into a trap or a
   surprise, or get a failing command to work, say why or what fixed it in
   one short line before moving on. Current models otherwise write little
   between calls. The agent is asked for nothing else, and calls no tool.
   The line names the three things extraction keeps and the agent would
   leave unsaid: the reason for a choice, a trap, what a command needed. It
   stays one sentence in the form of the first version: a longer one, which
   also said that memory reads what the agent writes between tool calls, got
   both sessions it was tried in refused by Sonnet 5.5's safeguards
   (`eval/RESULTS.md`, "The session-start line, reworded").

   **Only a turn that edited files is extracted** (`Config.extract`, default
   `edits`). When a batch is extracted the worker asks whether the turn has
   changed a file: a successful file-tool edit, or, for edits made through
   the shell, a commit or a modified or untracked file written since the turn
   began (`changedSince` in `worker/git.ts`). If not, there is no model call
   and no memory. This is a local check: it costs nothing and
   asks nothing of the agent.
   - A turn also counts when it got a failing command to work: a shell call
     failed and the same command (its program and next word, ignoring
     variables in front and commands that only look around) later succeeded,
     or any other command did after one that could not be run at all. That is
     how a session finds out how something is run here, usually without
     touching a file. It does not count when memory already holds a procedure
     for the command that worked: then there is nothing new, and the turn
     costs nothing. Like the edit check this is local and reads only what the
     hooks already report.
   - In a long turn, one batch with no edit yet waits for the next: the calls
     just before the first edit are what led to it. Once the turn has edited,
     the rest of it is extracted too, because that is where the work is checked.
   - A turn of conversation alone is not extracted. A rule the user states
     without any file changing is recorded only through the `remember` tool.
   - With `RELATE_MEMORY_EXTRACT=always` every turn is extracted. Replays of
     recorded sessions set it: a replay does not touch the working tree, so a
     shell edit would not be seen.

   Two signals from the agent were tried first and removed. A tag for what is
   worth keeping, with only tagged turns extracted, lost half of the coding
   sessions: the agent tagged four of eight. A question in a new project's
   first session, whether it is a coding project at all, was answered wrongly
   by one coding session in eight, and the edit check makes it unnecessary: a
   session that edits nothing costs nothing (`eval/RESULTS.md`, "Extraction").
   `Project.memory` remains as the user's own switch
   (`node src/cli.ts project on|off`).
3. Each memory is written in one transaction with its session, prompt,
   `TOUCHES` and `MENTIONS` edges, then embedded and added to the search
   indexes.
4. Nothing else calls a model. There is no session note: a turn that edited
   files costs the extraction call and, when what it wrote has something to
   be compared with, one judge call (section 5).
5. Content inside `<private>` tags is stripped before anything leaves the hook.

Starting point for the extraction prompt was claude-mem's `code` mode (types,
field guidance, skip rules). It now asks for knowledge only, with one test for
an item about the change itself: would someone who reads the changed lines and
their commit already know it? Then it is left out. What the session learned
about the rest of the system by reading or running it is kept, and so is what
it takes to run things (`eval/RESULTS.md`, "Memory as knowledge only").

Four rules were added after replays of long sessions (`eval/RESULTS.md`, "Two
iterations on the prompt and the system"). A pitfall the machine causes (the
wrong interpreter first on the PATH, a package not installed) is
`environment`, one item for each cause, where a pitfall the project causes
stays a `gotcha`: filed as gotchas, such notes were half of what a session
was shown as holding. A fact about how code behaves quotes at least one line
a call showed, or is left out. A statement claims no more than the calls
showed: "only", "always", "never" or a complete list needs a call that showed
the whole of it. And the session's bookkeeping now names where it saved its
output, what is missing in this working copy, and how the working copy was
made. The model follows the second and the last of these only in part.

## 5. Knowledge evolution

This is the part claude-mem lacks and the reason to use a graph. It runs in the
worker after a memory is stored, so capture never waits on it.

- **Entity resolution.** Deterministic first: files by normalized
  repo-relative path, symbols by `path#name`, dependencies by package name.
  What remains is matched to existing entities by name and embedding
  similarity: merge above a high threshold, ask the LLM in a middle band,
  create new below. Merges are `ALIAS_OF` edges so they can be undone. File
  renames come from git.
- **Reinforce or supersede.** For each new Knowledge item, gather candidates:
  active knowledge sharing a file or entity, plus nearest active neighbours by
  embedding in the same project. One LLM call for all the new Knowledge of an
  extraction batch classifies each pair as same (reinforce the old one, drop
  the new), supersedes, refines, contradicts or unrelated.
- **Replaced by work.** A feature or fix can make existing knowledge untrue
  without anyone stating a new rule. Extraction sees the current knowledge
  about the touched files and names the ids its new knowledge replaces; those
  are superseded with source `extraction`. Found in the first real sessions:
  comparing knowledge with knowledge alone left such items current.
- **Replaced within a session.** A long turn is extracted in batches, and an
  early batch can describe the code as it was before the session changed it.
  Extraction is shown the session's own knowledge with ids and names what its
  work replaced; and when the judge calls an item from earlier in the same
  session superseded, the bar for a conflict (0.6) is enough, because the two
  are a before and an after on one timeline. Found in the benchmark replays:
  5 of 10 stores kept a pre-fix description as current, marked disputed.
- **Disputes.** Knowledge that something still standing contradicts stays
  current but is shown with a warning wherever it is presented.
- **Code anchors.** A memory about a file its session had edited keeps up to 8
  of the lines that session wrote there (`core/anchors.ts`). At session start
  and on file context the worker compares them with the file in the current
  checkout, ignoring whitespace, quote style and trailing commas. Fewer than a
  third found means the edit is gone, and the memory is listed under "Not in
  the code now" instead of as something that holds. Nothing in the graph
  changes: on a checkout that has the edit, the same memory is current.
- **Quoted lines.** Knowledge that rests on no edit (a fact read from a file,
  a change made through the shell) is tied to the code another way: extraction
  quotes the one to three lines that show it, with their file. A quote is kept
  only when a tool call of that batch naming the file really contains the line,
  so the model cannot invent one; comments, documents, files that hold secrets
  and lines that look like one are never kept. They are stored as anchors marked
  `read` and checked like edits, with a stricter bar: the memory stands only
  while every quoted line is in the checkout. (It was "at least half" at first;
  the benchmark replays showed that the one line gone is usually the line a
  false statement came from, see `eval/RESULTS.md`.) This catches a fact
  read on another branch or at an older commit, which the edit check cannot.
  It does not catch a statement whose lines are all still there but which was
  imprecise, or a fact about something being absent.
- **Evidence.** Within a session, earlier facts and gotchas sharing files or
  entities with a decision become `SUPPORTED_BY`, at low confidence.
- **Retraction.** The agent or user can mark knowledge wrong through an MCP
  tool; it stays in the graph as `retracted` with the reason.

Cost stays bounded because only Knowledge items trigger the LLM comparison.

**The bar for retiring.** A verdict changes the graph only above a confidence
bar: 0.8 for "same" and "supersedes", 0.6 for "refines" and "contradicts", and
0.6 for a "supersedes" on an item from the same session. A "supersedes" under
its bar is kept as a conflict. The bar for "supersedes" was 0.9, set on 13
hand-written replacements. On a set with 75 replacements it cost a quarter of
them, shown as disputes instead of retired, and it bought nothing: Haiku named
no pair a replacement wrongly at any confidence, on that set or on 2,447 pairs
from replayed sessions. It was lowered to 0.8, the value found on one half of
the set and checked on the other (`eval/RESULTS.md`, "Optimizing for F1").
These bars are for a judge asked about one item at a time.

**One judge call a batch.** The judge used to be called once for each new
Knowledge item: 5.7 calls a session in the replays, more than extraction made.
Now the knowledge of one extraction batch goes to it in one call
(`EvolutionService.placeBatch`, `RELATION_BATCH_SYSTEM_PROMPT`): 2.3 calls a
session, 32 seconds of judging in place of 49. The prompt lists each existing
item once and each new piece with the ids to compare it with, and the rules are
the same.

- Candidates are gathered for every item before the call, from the store as it
  was before the batch. An earlier item of the batch is added as a candidate for
  a later one that names the same file or entity. It has no id yet, so the judge
  sees it under an id that stands in for it, and the verdict is moved to the
  stored memory afterwards. In the replays one pair in ten was between items of
  a batch, and both that called for an action were found through scope.
- The items are then written in the order extraction gave them. A verdict about
  an existing item that an earlier piece of the batch retired is dropped.
- The bars differ. Asked about a batch, Haiku names replacements and conflicts
  as well as before and is less sure of them, so with the bars above a quarter
  of the replacements were only shown as disputes. For this judge "supersedes"
  and "contradicts" are acted on at any confidence. The bar of 0.8 for "same"
  stays: without it 21 real new items were thrown away as repeats where it lets
  8 through. The confidence is still asked for; a judge asked for none answers
  the same but has nothing to hold a repeat back.
- If the call fails, every item of the batch is stored without links.
- A single item placed outside a batch (the `remember` tool) is judged by
  itself, with the bars above. So is every item when the Decisions judge is
  configured, which takes one item a request.

On the balanced set this scored F1 0.97 against 0.94 for a call an item, with
no real item wrongly retired, and on the 43 hand-written pairs it got 42 right
with none wrongly retired or dropped (`eval/RESULTS.md`, "Fewer judge calls").
Not done: the relations inside the extraction call itself, which would leave
one call a batch. It judged as well on the few real pairs, but only when handed
the right existing items, and those have to be chosen before the new items
exist.

**An optional second judge.** With `RELATE_MEMORY_JUDGE=decisions` and an
`OPENAI_API_KEY`, the verdict comes from OpenAI's Decisions API instead
(`src/extract/decisions.ts`): one request per new item with one "choice"
question per candidate, answered in about 0.3 seconds. Extraction and session
notes stay with the extraction model, and a failed request falls back to it.
The endpoint returns a probability for each relation and no text, so the
probability of the chosen relation is the confidence the thresholds are applied
to, and links from this judge carry no reason. It is opt-in because it sends
knowledge statements, and the request of the turn, to a second provider. On the
43 relation pairs it got 40 right with nothing wrongly retired or dropped,
against Haiku's 42; local models did not come close (`eval/RESULTS.md`,
"Relation verdicts"). On 2,447 pairs from replayed real sessions it made the
fewest costly mistakes of seven judges (one wrong retirement, no wrong drop)
and retired only 1 of 9 real replacements, where Haiku retired 6: it reads a
before and an after within one session as a refinement (`eval/RESULTS.md`,
"Judges on comparisons from real sessions"). So it is the fast choice for a
store where stale knowledge is caught by the code check anyway, not a
replacement for the default. `RELATE_MEMORY_JUDGE=decisions-first` uses it for
what it is good at instead: it is asked first, and when it calls every candidate
unrelated that is the verdict; any other answer sends the comparison to the
default judge, whose verdicts are the ones applied. On the judge benchmark it
cleared 46% of the comparisons from replayed sessions and none that held a
repeat, a replacement or a conflict, so the verdicts are the default's on every
measured pair and the judge time of a session drops from 49 to 31 seconds.
Those 49 seconds are a Haiku call an item, which was the default when this was
measured; one call a batch takes 32 by itself. With either setting the judge is
asked about one item at a time, not once a batch.
Not done: sending a whole turn's comparisons in one request, which the endpoint
allows (up to 400 questions). Bars set for its probabilities on one half of the
balanced set did not help on the other half, so it uses the same bars.

## 6. Recall

One retrieval pipeline serves every surface:

1. **Seed**: vector search in RelateDB, filtered by project, scored by rank.
   This returns memory ids.
2. **Expand**: in RelateDB, follow edges one or two hops from those ids. From a file or entity to the
   knowledge that applies to it; from any knowledge item to the active head of
   its chain; from knowledge to its evidence.
3. **Rank**: fused score, status and `seen_count`, graph distance from the
   seeds. Superseded items are demoted and
   labelled, never silently dropped.
4. **Explain**: each result carries the path that brought it in, for example
   "decision #812 applies to `src/auth/session.ts`, supersedes #540, supported
   by #798".

Surfaces:

- **Session start**: active knowledge for the project (conventions first),
  then what it takes to run things here under its own heading (environment,
  then gotchas tied to nothing but commands and errors, then procedures),
  within a fixed size budget. Room is kept for both groups so newer facts
  cannot push them out. A pitfall of a command is listed there without its
  reason: with "What currently holds" it made up half of that list on replayed
  sessions and none of it was about the code. The pool is read as ids and
  kinds of the 300 most recent active items, and only the 40 or so that are
  shown are read in full.
- **Command context** (`PreToolUse` on a shell command): the active knowledge
  tied to that command, looked up by the names the command line is known by
  (its program and up to two words after it). Once per session per item.
- **Failure context** (`PostToolUseFailure`): the active knowledge tied to an
  `error` entity whose words occur in the failure's message, then what is tied
  to the command that failed. Once per session per item, counted apart from
  the above: an item shown before the command is said again when the failure
  it warns of happens anyway. The hook is synchronous, so the text arrives
  with the error; a successful call's hook stays asynchronous.

  This follows Meta's Self-Improving Memory post, where the harness that did
  well on a codebase task kept a short quickstart and a registry of fixes
  indexed by symptom. The quickstart here is the "Running things here" block
  at session start; the registry is `APPLIES_TO` from a gotcha to `command`
  and `error` entities, read at the moment the command runs or the error is
  printed instead of being loaded up front.

  A procedure has no lines of code to be checked against, so it is checked by
  being run. Every shell call is compared with the procedures tied to its
  command: a run that worked reinforces the procedure, and a call that could
  not start at all (command not found, missing script, exit code 126 or 127,
  no such make target) marks it as "could not be run when last tried" until a
  run works or it is replaced. A command that ran and reported a failure, such
  as a red test run, says nothing about the procedure: telling a stale command
  from a failing test is the whole point of the narrow list.

  The scope is decided in the worker (`core/toolscope.ts`), not by the model:
  a command the batch ran that the item names, and the longest run of words
  the item shares with a line a failed call printed, provided it holds
  something of the error's own (a number, a code, an identifier, a quoted
  name) and no path. Asking the model to tag items was tried first and was
  unreliable for errors (`eval/RESULTS.md`, "Pitfalls tied to commands and
  errors").
- **File context** (`PreToolUse` on read, edit and shell commands that name a
  file): the active knowledge that applies to that file, each item once per
  session. This is where the graph should pay off most. It is a
  synchronous hook, so it has a tight latency budget and uses no LLM.
- **MCP tools**:
  - `search`: compact index of matches with ids and one-line reasons. Each
    result names up to three files: the ones it governs (`APPLIES_TO`), else
    the ones it was learned from (`TOUCHES`). Without them the agent found an
    item and could not say where it lives.
  - `get`: full detail for chosen ids.
  - `decisions`: current knowledge for a file, entity or query.
  - `why`: the evidence and motivating prompt behind an item.
  - `history`: the supersession chain of an item.
  - `remember` and `retract`: explicit writes from the agent or user.

## 7. Architecture

One package, organised so that dependencies point inward:

```
src/
  core/        domain types and interfaces, no I/O
  store/       RelateDB adapter: schema, Cypher, schema version
  search/      SearchIndex: embeds text, searches the store's vector index
  embed/       local embedder (transformers.js, all-MiniLM-L6-v2, 384 dims)
  extract/     LLM extraction and link classification (Claude Agent SDK)
  pipeline/    capture, evolution and recall, written against core interfaces
  worker/      local HTTP daemon: owns the store, runs the pipelines
  mcp/         stdio MCP server, a client of the worker
  hosts/
    hook.ts        the one hook program: node hook.ts <host> <event>
    shared.ts      what adapters share: cleaning payloads, building worker requests
    install.ts     writes hooks and the MCP server into Codex, Cursor and Gemini CLI config
    claude-code/   adapter, plugin manifest, hooks.json
    codex/ cursor/ gemini/   one adapter each
eval/          benchmarks and retrieval evaluation
```

Interfaces in `core`: `MemoryStore`, `SearchIndex`, `Embedder`, `Extractor`, `Retriever`,
`HostAdapter`. All but `HostAdapter` have one implementation.

What keeps it open to other hosts: the pipelines know only a `host` string and
normalized events. A host adapter translates that host's hook payloads into
those events and formats the output. A new host is a folder under `hosts/` and
an entry in the installer, with no change to storage or pipelines.

The MCP server (`mcp/`) is on the MCP TypeScript SDK v2 and speaks the
2026-07-28 revision where the client asks for it (`serveStdio` decides per
connection), so it can use what Claude Code made generally available on
2026-11-24:

- **Discovery.** `search` and `decisions` carry `anthropic/alwaysLoad`; the
  other six wait behind Claude Code's tool search. Server instructions say
  when to reach for memory. In the memory Q&A eval these took sessions that
  used memory from 8 of 18 to 17 of 18. They come in two versions. A host
  with no hooks is told to call `decisions` with the file before changing it.
  Where hooks hand over what applies to a file or a command (the Claude Code
  plugin sets `RELATE_MEMORY_HOOKS=1` for the server), the instructions say
  that it arrives by itself: told to ask, the agent called `decisions` before
  every edit in the read gate, for what the hook was about to give it, at
  three to six times the cost of the edit.
- **A skill over MCP** (`mcp/skills/using-project-memory`), served from the
  MCP server rather than the plugin's own `skills/` folder, so hosts other
  than Claude Code that support the extension get it too. It is offered in
  interactive Claude Code sessions; in the eval it was never loaded.
- **Elicitation on `retract`.** The call returns `input_required` with a
  yes/no form; a declined or unanswered confirmation leaves the memory as it
  was.
- **No roots request on 2026 connections**, where roots are deprecated: the
  project comes from `CLAUDE_PROJECT_DIR` or `RELATE_MEMORY_PROJECT_DIR`, and
  roots are still asked for on a 2025 connection.
- **Tasks are not used.** Only `remember` is slow (a model verdict, 7 to 13
  seconds), which is within a tool call's patience.

`RELATE_MEMORY_MCP_FEATURES` (`plain`, `tools`, `all`) switches these off for
evaluation.

Decisions made when the second, third and fourth host were added:

- **One tool vocabulary.** Adapters report file and shell calls under Claude
  Code's names and argument names (`Read`, `Edit`, `MultiEdit`, `Write` with
  `file_path`; `Bash` with `command`). File scope, code anchors and the
  extraction prompt already read those. A Codex `apply_patch` is split into one
  edit per file for the same reason; other tools pass through unchanged.
- **Context goes where the host accepts it.** Claude Code and Codex take it
  before a tool call. Cursor and Gemini CLI take it only at session start and
  after a call, so file context is attached to the result there.
- **The closing message can arrive apart from the end of the turn.** Cursor's
  stop hook does not carry it; its adapter posts each agent message to
  `/v1/response` and the worker uses the latest when the turn stops.
- **Hosts without a marketplace get a copy of the scripts** in
  `<data dir>/plugin`, because their configuration holds absolute paths and
  Claude Code's plugin folder is named after the version. Several installs can
  then share one data directory at different versions, so a client accepts a
  worker of its own version or newer and replaces only an older one.
- **Only what the installer wrote is touched.** Its hook commands end in
  `--relate-coding-memory`; that marker, not the path, is how they are found again.
- **The MCP server asks where the project is.** Hosts start it in different
  directories: `RELATE_MEMORY_PROJECT_DIR`, then the client's workspace roots,
  then the working directory.
- **Not built: an OpenCode plugin.** OpenCode has no command hooks; it loads
  JavaScript plugins, with two incompatible plugin APIs and two MCP config
  layouts between its major versions. It needs to be written against a running
  OpenCode, not from the documentation.

Runtime rules:

- The worker is the single owner of the store; the writer lock doubles as the
  singleton guard.
- All writes go through one in-process queue, so our own pipelines cannot
  conflict.
- The event buffer is in memory. If the worker dies mid-session, unprocessed
  tool events are lost; stored memories are not.

## 8. Phases

| Phase | Deliverable | Done when |
|---|---|---|
| **0. Spike** (done) | Benchmarks at 10k and 50k synthetic memories, in `eval/spike/` | Go for the graph; search indexes move into the worker. |
| **1. Store** (done) | `core` types, RelateDB adapter, full schema from section 3, tests on `:memory:` | Every node and edge type can be written and queried; schema bootstrap is idempotent. |
| **2. Capture** (done) | Worker, Claude Code hooks, extraction, session summaries. Embedding moved to Phase 3 with the search indexes | A real session produces Event and Knowledge memories linked to prompts, files and entities. Verified with a headless Claude Code run. |
| **3. Recall** (done) | `SearchIndex`, retrieval pipeline, session-start injection, file context hook, MCP tools | The next session receives relevant memory, and `search`/`get`/`timeline` work end to end. Verified with a headless Claude Code run. Measured: file-context hook 150 to 180 ms per call, worker about 250 MB with the embedding model loaded. Session notes are injected at session start but are not yet searchable. |
| **4. Evolution** (done) | Reinforce/supersede/refine/contradict by LLM verdict with confidence thresholds, heuristic evidence links, unique-name symbol resolution, file renames from git, `remember` with explicit replacement | Changing a decision in a later session makes the new one current and labels the old one. Verified with a headless Claude Code run. Not built: fuzzy entity merging by name and embedding with `ALIAS_OF`; link precision is unmeasured until Phase 5. |
| **5. Evaluate and ship** (built, not released) | Evaluation harness (performance, retrieval, extraction, relation verdicts), JSONL export/import and CLI, bundled plugin, README | Done: evaluations run and recorded; supersede threshold raised to 0.9 after the relation eval; built plugin verified in a real session on macOS. Not done: evaluation on real long sessions and on fresh relation cases, Linux and Windows, marketplace install from GitHub (verified only from a local folder; the plugin installs its native packages itself on first run, as claude-mem does), a LICENSE file, fuzzy entity merging. |

The schema is graph-native from Phase 1, so Phase 4 adds behaviour, not a
migration.

## 9. Evaluation

- **Relevance**: on recorded sessions, does session-start and file context
  contain what an LLM judge says the agent needed?
- **Currency**: for cases where a decision changed, is the current one ranked
  first, and how often is a superseded one returned without a label?
- **Link quality**: precision of `SUPERSEDES` and entity merges on a
  hand-labelled sample. This is a release gate, because wrong links are worse
  than none.
- **Performance**: p50/p95 for search, session-start injection and the file
  context hook; worker memory; cold start.

## 10. Risks

| Risk | Mitigation |
|---|---|
| RelateDB's full-text search does not scale yet; embeddings in the graph make it about three times larger on disk and a checkpoint 4 to 6 times slower (measured) | Search by meaning only. Report the checkpoint cost to the RelateDB team and re-measure on new releases. |
| Worker memory (graph with embeddings, and the embedding model, in RAM) | 0.6 GB after loading 50k memories, 1 GB after 100k operations on top; cap text sizes. |
| Cold start delays session start (opening the store: 1.6 s at 50k memories) | Nothing is rebuilt at start any more; keep the worker alive between sessions. |
| RelateDB is new and its Node client is thin | Pin the version, keep it behind `MemoryStore`, JSONL export as the way out. |
| Wrong supersessions or merges mislead the agent | Confidence and source on inferred edges, everything reversible, link precision gates release. |
| LLM cost of extraction and linking | Batch tool events per extraction call; only Knowledge triggers comparison; use a small model. |

## 11. Open choices

1. **LLM access for extraction.** The worker calls the model through the Claude
   Agent SDK, which on a developer machine uses the existing Claude Code login.
   Anthropic's SDK docs say third-party products may not offer claude.ai login
   or rate limits without approval, so a distributed plugin should expect an
   `ANTHROPIC_API_KEY` (which the SDK also accepts). `Extractor` is an
   interface, so a direct Messages API adapter can be added.
2. **Extraction model.** Default is `claude-haiku-5-5`, overridable with
   `RELATE_MEMORY_MODEL`. The first real session on `claude-opus-5-5` cost
   about $0.14 in reported usage for one extraction and one summary; Haiku is
   roughly 40 times cheaper per token. Whether its extractions hold up across
   real sessions is for the Phase 5 evaluation.
3. **Name.** Plugin names may not start with `claude-`, so the plugin is
   `relate-coding-memory` and its data lives in `~/.relate-coding-memory/` for now.
4. Worker runs on Node 22+. Bun also works in the spike.
5. Local embeddings by default, swappable (Phase 3).
