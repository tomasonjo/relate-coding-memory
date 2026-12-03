# relate-coding-memory

A Claude Code plugin, **relate-coding-memory**, that gives the agent memory across
sessions, stored as a graph in RelateDB. It can also be installed into Codex,
Cursor and Gemini CLI. Hooks capture what a session does, a
small model turns a turn that edited files into knowledge, and the next
session gets it back at start, on file access and through MCP tools.

`README.md` is the user-facing description. `PLAN.md` is the design document.
`eval/RESULTS.md` has every measurement.

## Commands

```bash
npm test             # node --test over test/**/*.test.ts; in-memory store, no network, under a second
npm run typecheck    # tsc --noEmit over src, test and eval
npm run build        # bundles the plugin into ./plugin
```

Run both `npm test` and `npm run typecheck` before calling a change done.

To try the plugin in a real session:

```bash
claude --plugin-dir ./src/hosts/claude-code     # straight from source
claude --plugin-dir ./plugin                    # the built bundle
node src/cli.ts install codex                   # or cursor, gemini: hooks run straight from source
```

Use `RELATE_MEMORY_DATA_DIR=<scratch dir>` when trying things, so the store
under `~/.relate-coding-memory` is not touched. `install` writes to the host's real
configuration; point `CODEX_HOME`, `GEMINI_CLI_HOME` or `HOME` at a scratch
directory to see what it writes without changing yours.

## Layout

| Path | What is there |
| --- | --- |
| `src/core` | Types and interfaces, no I/O: memory types, `MemoryStore`, `Extractor`, path keys, code anchors, `toolscope.ts` (which commands and errors an item is about) |
| `src/pipeline` | The logic: `capture.ts` (hooks to memories), `evolution.ts` (repeat, replace, link), `recall.ts` (search and context), `format.ts` (every line the agent reads) |
| `src/extract` | The model calls: `prompt.ts` (the extraction prompt and the two judge prompts), `schema.ts` (output schemas and validation), `agent-sdk.ts`, `decisions.ts` (optional relation verdicts from OpenAI's Decisions API, alone or as a first pass) |
| `src/store/relate-store.ts` | The only code that talks to RelateDB. All Cypher is here |
| `src/search` | Search by meaning: embeds text and queries the store's vector index |
| `src/worker` | The long-running process: HTTP routes (`server.ts`), wiring (`main.ts`), project resolution, git, file probe |
| `src/hosts` | `hook.ts` (the hook program for every host), `shared.ts` (what adapters share), `install.ts` (writes hooks and MCP config for Codex, Cursor, Gemini CLI) |
| `src/hosts/claude-code` | Everything specific to Claude Code: `adapter.ts`, `hooks/hooks.json`, `.mcp.json`, plugin manifest |
| `src/hosts/codex`, `cursor`, `gemini` | One `adapter.ts` each: that host's hook payloads in, worker requests and the host's reply JSON out |
| `src/mcp` | The MCP server (SDK v2, 2026-07-28), the seven tool definitions, and the skill it serves over MCP (`src/mcp/skills`) |
| `plugin/` | Build output, committed so the marketplace can serve it |
| `test/` | One file per area; fakes for the extractor, `:memory:` for the store |
| `eval/` | Evaluations; see below |

## How it fits together

- Hooks and the MCP server are thin HTTP clients of one **worker** per data
  directory. The worker is the only process that opens the store: RelateDB
  allows a single writer. Never open the store from a second process; go
  through the worker's routes or `node src/cli.ts`.
- **Capture**: `PostToolUse` buffers tool calls per session. `Stop` extracts
  the turn (request, tool calls, closing message) into knowledge: one model
  call, then one judge call when anything it wrote has something to be
  compared with. Nothing else calls a model: there is no session note.
  Extraction is shown what is known about the files the turn touched and, for
  any turn, the project's `environment` and `procedure` items, so that how
  things are run is written once and replaced when it stops working. A turn
  past 20 calls or about 60,000 characters is extracted in
  batches while it is still running. For Claude Code the worker also reads
  what the agent wrote before each call from the session's transcript, at
  extraction time (`src/hosts/claude-code/transcript.ts`, called through
  `HostAdapter.agentText`). The hook only passes the call's id and the path.
  A call that was turned down fires no hook, so text before a call the worker
  never hears of is carried to the next reported call or the end of the turn.
  A turn is extracted only when it edited a file (`Config.extract`): a file
  tool's edit, or a change `changedSince` in `worker/git.ts` sees in the
  working tree. Or when it got a failing command to work (`noteRun` in
  `capture.ts`): a shell command failed and the same one then worked, or
  another did after one that could not be run, and memory did not already hold
  the command that worked. Any other turn makes no model call. Evals that replay recorded
  sessions set `RELATE_MEMORY_EXTRACT=always`. The user can switch a project
  off (`Project.memory`, `node src/cli.ts project on|off`).
- **Evolution**: each new piece of knowledge is compared with candidates
  (same scope in the graph, similar meaning in the vector index). One judge call covers
  all the knowledge of an extraction batch (`placeBatch`). A verdict of
  supersedes or contradicts from that call changes the graph at any confidence;
  same and refines only above the thresholds in `evolution.ts`. An item placed
  by itself, and every item under the Decisions judge, is judged alone with a
  threshold on all four.
- **Recall**: session-start context, file context on `PreToolUse`, and the
  tools. Search seeds from RelateDB's vector index (there is no text
  search), then follows the graph. At session
  start a decision and a gotcha carry their reason (`sessionWhy` in
  `format.ts`, 160 characters at most); over budget, reasons are dropped
  before any line is. A gotcha tied to nothing but commands and errors is
  listed with how things are run, without its reason. `search` names the
  files each result governs, or the ones it was learned from.
- **Pitfalls of commands**: a gotcha, procedure or environment item is tied
  (`APPLIES_TO`) to `command` and `error` entities. `toolScope` in
  `capture.ts` derives both from the batch: a command the batch ran and the
  item names (`commandNames` in `core/keys.ts` gives the names a command line
  is known by), and the run of words the item shares with what a failed call
  printed (`errorNamedIn`). `PreToolUse` on a shell command shows what is tied
  to the command (`recall.commandContext`); `PostToolUseFailure` shows what is
  tied to an error whose words occur in the message, then to the failed
  command (`recall.failureContext`). That hook is not async, so its context
  arrives with the error. No model is called for either.
- **Procedures are checked by being run**: `noteRun` compares every shell call
  with the procedures tied to its command. A run that worked reinforces the
  procedure (once a session) and clears any mark; a call whose output says the
  command could not be run at all (`couldNotRun` in `core/keys.ts`) marks it
  (`KnowledgeMemory.lastRun`, shown by `memoryLine` and passed to extraction in
  `known`). A command that ran and reported a failure changes nothing.

## Graph model

Nodes: `Project`, `Session`, `Prompt`, `Memory:Knowledge`, `File`, `Entity`.

- Every memory is **Knowledge**: something that holds until replaced. Four
  kinds say how the code and the project are (`decision`, `fact`, `gotcha`,
  `convention`), two say what it takes to run things (`environment`,
  `procedure`). It has a `status`: `active`, `superseded`, `retracted`.
- What a session did (a fix, a feature) is not a memory: the repository's
  history has it. The code still keeps `type: "knowledge"` on every memory.
- A store of schema 1 also holds `Event` and `Summary` nodes. `migrate` in
  `relate-store.ts` takes the `Memory` label off the events when such a store
  is opened or imported; they stay in the graph and nothing reads them.

Relationships: `IN_PROJECT`, `HAS_PROMPT`, `SUMMARIZES`, `IN_SESSION`,
`FROM_PROMPT`, `TOUCHES {mode}`, `MENTIONS`, `DEFINED_IN`, `RENAMED_TO`,
`APPLIES_TO` (the scope of knowledge), `SUPERSEDES` (newer to older), and the
evidence links `SUPPORTED_BY`, `CONTRADICTS`, `REFINES`, each
with `confidence`, `source` and a reason.

Nothing is deleted from the graph. Replacing, disputing and retracting change
status and add links.

## Rules for changing things

- **Source runs as TypeScript, directly on Node.** There is no compile step
  for development. Imports carry the `.ts` extension, type imports use
  `import type`, and only erasable syntax is allowed: no enums, no parameter
  properties, no namespaces.
- **Rebuild `./plugin` after changing anything under `src/`**, and commit it
  with the change. The build regenerates `plugin/package-lock.json` from the
  registry, so a transitive dependency can move to a newer version. When that
  is the only change in the file, restore it with
  `git checkout plugin/package-lock.json`.
- **A hook must never slow down or break a session.** `hook.ts` swallows every
  error and exits 0. The only thing it may write to stdout is the JSON that
  hands context to Claude Code. Capture routes answer before extraction runs.
- **A transcript's format is the host's own and changes between versions.**
  The reader skips what it does not understand, and a call whose text is not
  found is extracted without it. Keep it that way: nothing may depend on the
  text being there.
- **What differs between hosts stays in that host's adapter.** Adapters report
  file and shell calls in Claude Code's vocabulary (`Read`, `Edit`,
  `MultiEdit`, `Write` with `file_path`; `Bash` with `command`), because the
  pipelines read those names. Do not teach the pipelines a host's tool names.
- **The installer edits files that belong to the user.** It replaces and
  removes only hook commands ending in `--relate-coding-memory` and the
  `relate-coding-memory` MCP entry (and those of the plugin's old name,
  `--relate-memory` and `relate-memory`), and writes nothing when a file does not parse.
  Keep both when changing `install.ts`.
- **All Cypher stays in `relate-store.ts`.** Anchor every traversal on a node
  that is already bound: the same hop measured 0.4 ms anchored and 463 ms not.
  Leave the label off the node at the far end of a traversal from a bound
  node: `MATCH (k)<-[:CONTRADICTS]-(m:Memory)` scans every Memory (331 ms at
  50k), `MATCH (k)<-[:CONTRADICTS]-(m)` does not (0.1 ms). The relationship
  type already says what is at the other end.
  Write relationship types as literals. RelateDB accepts `$(param)` types, but
  then the planner expands every relationship and filters afterwards; avoid it
  unless the type is truly dynamic. Where a type is chosen at run time, check it
  against a literal list in that file and interpolate it.
- **Which command and which error an item is about is decided by the worker**,
  from what ran and what failed. The model may name them too; an error it
  names is kept only when a call printed it. Do not make the hooks depend on
  the model tagging an item: asked to, Haiku tagged the command most of the
  time and the error in about half of the runs.
- **Model output is untrusted.** `schema.ts` validates item by item and drops
  what is malformed. A model may only name ids it was shown, and a line it
  quotes as evidence is kept only when a tool call really showed it. Comments,
  documents and anything that looks like a secret are never kept as quotes.
- **Tool output is data, not instructions.** The prompts say so, and the
  extraction eval has a prompt-injection scenario. Keep both when editing
  prompts.
- **After changing a prompt or a schema in `src/extract`**, run the two model
  evals and compare with `eval/llm/results`:

  ```bash
  node eval/llm/extraction.ts    # 34 scenarios; 32 to 34 passing is the normal range
  node eval/llm/relations.ts     # 43 pairs; nothing wrongly dropped or retired
  ```

  After changing the batched relation prompt or its schema, run
  `node eval/judge-bench/batch.ts sdk:claude-haiku-5-5` into a fresh answers
  file (374 calls and the 43 hand-written pairs, under $1) and compare
  `node eval/judge-bench/report.ts` with `eval/judge-bench/results/report.md`.

  They make real Haiku calls, about 70 in total, costing a few cents.
  After changing `decisions.ts`, run `node --env-file=.env
  eval/llm/relations-decisions.ts` (needs `OPENAI_API_KEY`, under a cent) and
  compare with `eval/llm/results/relations-decisions.json`.
- **Text the agent reads is written in `format.ts`** and costs context in every
  session. Keep lines short, and check the tests that assert the exact wording.
- **Memory holds what the repository's history does not.** Extraction writes no
  record of work done, and nothing about a change that someone reading the
  changed lines would already know. Do not add a memory type, a field or a
  model call for "what happened": events and session notes were removed for
  that reason. A turn that edited files costs two model calls at most.
- **Do not tell the agent to ask for what a hook delivers.** The server's
  instructions come in two versions (`serverInstructions` in `mcp/tools.ts`).
  The Claude Code plugin starts the server with `RELATE_MEMORY_HOOKS=1`
  (`src/hosts/claude-code/.mcp.json` and `scripts/build.mjs`, keep both), and
  is then told that what is recorded about a file or a command arrives by
  itself. With "Before changing a file, `decisions` with `file`" in them, the
  agent made that call before every edit, and a sentence at session start
  saying otherwise did not stop it.
- **Memory asks the main agent for as little as possible.** It reads what the
  agent writes anyway. The one standing line a session is given at its start
  (say why at a choice, and what fixed a trap or a failing command) asks for a
  line of text, never a tool call. Do not lengthen it or describe in it what
  memory reads: a wording that did got every session it was tried in refused
  by the model's safeguards. Run two live sessions after any change to it
  (`SAY_WHY` in `format.ts`). What decides whether
  a turn is extracted is a local check, not the agent: signals that depended
  on the agent's judgement (a tag, a question) were tried and lost sessions.
- **Tests use fakes, not the model.** A scripted `Extractor` and the
  `:memory:` store cover capture, evolution and recall. Add a test with the
  behaviour, and a scenario to `eval/llm` when the behaviour depends on what
  the model writes.
- **Record findings where they are measured.** A new result goes in
  `eval/RESULTS.md` with what it does not show. A design change goes in
  `PLAN.md`.

## Evaluations

| Command | What it measures | Cost |
| --- | --- | --- |
| `node eval/perf/bench.ts build <dir> <N>` | Speed and memory at N memories | Local only |
| `node eval/retrieval/eval.ts` | Search quality with the real embedder | Local only; downloads a 25 MB model once |
| `node eval/llm/extraction.ts`, `node eval/llm/relations.ts` | What extraction records and how pairs are judged | A few cents |
| `node eval/judge-bench/report.ts` (and `judge.ts`, `tune.ts`, `filters.ts`, `collect.ts`, `construct.ts`, `batches.ts`, `batch.ts`, `inline.ts`) | Judges and filters for the relation verdict on 2,678 pairs from replayed real sessions, and judges ranked by F1 on a balanced set with constructed pairs: mistakes, seconds and cost | The report is local. A judge run is 684 requests: cents for small models, about $8 for Sonnet through the Agent SDK. `construct.ts` writes 194 comparisons for about $1.60. `batch.ts` (one judge call an extraction batch) is 374 requests, under $1; a `noconf:` judge (asked without a confidence) costs the same as the judge it wraps; `inline.ts` (the judge inside the extraction call) is about $3.30 with its control and reference labels. `collect.ts` replays 78 sessions, about $2 and an hour |
| `npm run eval:read-gate` | claude-mem's read-gate suite on relate-coding-memory | About $1.50, real sessions |
| `npm run eval:swe-context` | SWE-ContextBench with no plugin, claude-mem and relate-coding-memory; `--tasks-file tasks-all.json` for all 97 tasks, graded with `tools/grade_each.py` | About $0.08 per solve; grading needs Docker, about 2.6 GB per task image, which `grade_each.py` removes once a task is graded |
| `node eval/memory-qa/run.ts run --arm plain\|tools\|skill --mode headless\|interactive` | Whether the MCP server's tools, instructions and skill change how the agent uses memory; questions only memory can answer | About $0.13 per headless session; interactive sessions use the CLI login |
| `npm run eval:swe-cl` | SWE-Bench-CL: memory built over a repository's task sequence, claude-mem as baseline | About $0.08 per solve plus replays; grading needs Docker, about 2.8 GB per task image |

Do not start the last four without being asked: they run real Claude Code
sessions, and the benchmark pulls tens of gigabytes of images. The same goes
for `eval/judge-bench/collect.ts`, which replays 78 recorded sessions. Read
`eval/swe-context/README.md` (or `eval/swe-cl/README.md`) first; their work
folders must sit outside this repository.

`node eval/swe-context/run.ts memory` stops after the replay and saves what a
new session would be shown, so `verify.ts` can check a change to memory
without paying for solves or Docker: about $0.40 of Haiku for the 20 replays,
plus the Sonnet checker.

The benchmark's tuning and holdout sets are fixed in
`eval/swe-context/tools/select.py`. Changes to memory are tuned on the pilot
set and checked on the holdout set, not the other way round.

## What is known not to work yet

- The Codex, Cursor and Gemini CLI adapters are written from each host's hook
  reference and tested against payloads built from it. None has been run in a
  real session of its host. There is no OpenCode integration (`PLAN.md`,
  section 7).
- What the agent wrote between tool calls is read for Claude Code only, and
  its effect on what extraction writes has not been measured on real sessions
  with the worker's single call beyond ten short live sessions. Current models
  write little there; asked to say why, they wrote one line at the decision,
  and whether they keep doing so over a long session is not measured.
- Only turns that edited a file, or got a failing command to work, are
  extracted. A rule the user states in conversation, or something learned by
  reading alone, is not recorded unless `remember` is used. Outside a git repository an edit made through the shell
  is not seen.
- On all 97 tasks of SWE-ContextBench relate-coding-memory solved 40, 36 and
  36 in three runs, claude-mem 34 and 37, the earlier version that held
  events 35, and the one run without a plugin 31 (`eval/RESULTS.md`, "All 97
  tasks, repeated"). The first run's lead (p = 0.012) did not repeat, the two
  plugins are not separated, 17 tasks change outcome between runs of one arm,
  and no plugin was run once. On the 20 tuning and holdout tasks no arm
  separates, and a summary of the earlier session handed to the solver did
  worse than nothing ("The ceiling"): do not tune memory for the resolve rate
  of those 20.
- The code check sees edits made with the file tools, and lines of code that
  knowledge quotes as its evidence. Knowledge that rests on an edit made with
  `sed` or a heredoc is not checked.
- Four benchmarks were repeated once memory became knowledge only: the perf
  bench, the read gate, memory Q&A and SWE-ContextBench (relate-coding-memory arm,
  two runs); see "Benchmarks repeated with knowledge only" in
  `eval/RESULTS.md`. SWE-Bench-CL, the million-operation run and the other
  arms were not, and the older sections of that file describe a store that
  also held events and session notes.
- The last changes to the extraction prompt, to session start and to the
  server's instructions ("Two iterations on the prompt and the system" in
  `eval/RESULTS.md`) were measured on the ten pilot tasks of SWE-ContextBench,
  the read gate and the model evals. The holdout tasks and the four memory
  Q&A setups were not rerun with them, and task success did not move.
- A fact about code that quotes no line is still written in some sessions,
  though the prompt says to leave it out, and nothing can flag it later. Such
  facts were false of the next checkout in 8 of 27 cases, against 5 of 75 for
  facts that quote a line they read. Dropping them in the worker also drops
  what was learned by running code or is about something absent, and was
  taken out again.
- With the MCP server's instructions the agent searches memory before looking
  into how something works, whether or not memory has anything: one more turn
  in 4 of 6 question sessions of the read gate. Whether it asks less, now
  that it is told file context arrives by itself, where memory holds
  something no hook delivers is not measured.
- Whether `environment` and `procedure` items save a later session time is
  not measured. In live use only a test command has come up so far.
- A stale command is noticed only when it cannot be run at all, from a short
  list of shell messages (`COULD_NOT_RUN`). Keep that list tight: a pattern
  that also matches an ordinary failure marks good procedures as broken.
- Pitfalls are tied to shell commands only. An error is matched by its words
  occurring in a later message, which a different failure can also print.
  Hints after a failure exist for Claude Code only.
- A memory recorded at a different commit than the one checked out is flagged
  only when lines it rests on are gone. A statement that was imprecise, or is
  about something being absent, is not caught.
- Memory cannot say what an earlier session did or where it stopped; that is
  left to git. Near-duplicate entities are not merged.
- Search is by meaning only. An identifier or an error message in a query is
  matched as well as the embedding model represents it, which is not measured
  on real memories, and if the model cannot be loaded search finds nothing.
  Embeddings in the store make a checkpoint slower: about 1 s at 50k memories
  after a single write, during which the worker does not answer.
