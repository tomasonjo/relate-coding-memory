# relate-coding-memory

Memory across sessions for coding agents, stored as a graph in
[RelateDB](https://github.com/relatedb/relate). This repository holds
**relate-memory**, a Claude Code plugin that can also be set up in Codex,
Cursor and Gemini CLI. It watches what the agent does, keeps what a future
session would want to know, and puts it back in front of the agent at the right
moment. Inspired by
[claude-mem](https://github.com/thedotmack/claude-mem).

Status: early. It works end to end, and no benefit on task success has been
measured yet; see [the benchmark](#swe-contextbench) and
[Limitations](#limitations).

- [The plugin](#the-plugin) ([other agents](#other-agents))
- [RelateDB](#relatedb)
- [Graph model](#graph-model)
- [Hooks and MCP tools](#hooks-and-mcp-tools)
- [SWE-ContextBench](#swe-contextbench)

## The plugin

The plugin does three things:

1. **Capture.** Hooks send each request and tool call to a local worker. When a
   turn ends, a small model (Haiku by default) turns it into memories.
2. **Store.** Memories and how they relate go into a graph: which session and
   request they came from, which files and symbols they concern, and which
   older memory they replace.
3. **Recall.** The agent gets memory at session start, when it touches a file,
   and when it asks through a tool.

### Install

Requires Node 22.18 or newer, npm, and Claude Code. Inside Claude Code:

```
/plugin marketplace add /path/to/this/repo
/plugin install relate-memory@relate-memory
```

The first line also takes the GitHub path, `tomasonjo/relate-coding-memory`.
Only the local-folder route has been tested.

The plugin folder ships its JavaScript pre-built. Three packages with native
code (RelateDB, the embedding runtime and the Claude Agent SDK) cannot be
bundled, so they are installed into the plugin folder from its lockfile: by the
plugin's Setup hook, or in the background the first time a session starts. That
download is about 930 MB on disk. Until it finishes, the session shows a notice
and memory is off; nothing else is affected.

No configuration is required. Extraction calls Claude through the Claude Agent
SDK; set `ANTHROPIC_API_KEY` for it. On a machine already logged in to Claude
Code the SDK used that login in testing, but Anthropic's Agent SDK
documentation says third-party products may not offer claude.ai login without
approval, so treat the API key as the supported route.

### Other agents

Codex, Cursor and Gemini CLI have hooks of their own, and relate-memory can
register itself in them. All of them share one store with Claude Code, so what
one agent learns in a project the others are shown.

```bash
node plugin/scripts/cli.js install codex      # or cursor, gemini
node plugin/scripts/cli.js uninstall codex    # the store is kept
```

`install` writes the hook commands and the MCP server into the agent's own
configuration, and copies the scripts to `~/.relate-memory/plugin` so the paths
it writes stay valid when this folder moves or the Claude Code plugin updates.
Run it again after updating. Entries of other tools in those files are left
alone, a file that does not parse is not touched, and the first change to a
file keeps a copy beside it as `<file>.relate-memory.bak`.

| Agent | Files written | Sessions recorded | Memory shown |
| --- | --- | --- | --- |
| Codex | `~/.codex/hooks.json`, `~/.codex/config.toml` | Requests, shell commands, patches (one edit per file), closing message | At session start; before a shell command or patch that names a file |
| Cursor | `~/.cursor/hooks.json`, `~/.cursor/mcp.json` | Requests, tool calls, file edits, closing message | At session start; after a read, write or shell command |
| Gemini CLI | `~/.gemini/settings.json` | Requests, tool calls, closing message | At session start; with the result of a file or shell tool |

Codex does not run a new hook until it has been approved: start Codex and run
`/hooks` once after installing. Cursor and Gemini CLI cannot add context before
a tool runs, so there the memory about a file arrives with the result of the
call that touched it.

Any other agent that speaks MCP can use the memory tools without having its
sessions recorded. `node plugin/scripts/cli.js install mcp` prints the server
entry to add to its configuration.

Extraction is still done by Claude (Haiku) whichever agent is being recorded.
The worker takes its environment from the agent whose hook starts it, so the
`ANTHROPIC_API_KEY` described under [Install](#install) has to be set there
too.

Only the Claude Code integration has been run in real sessions. The other three
are written from each agent's hook reference and tested against payloads built
from it; see [Limitations](#limitations).

### How it runs

```
Claude Code hooks ──HTTP──▶ worker ──▶ RelateDB graph (system of record)
MCP memory tools  ──HTTP──▶   │
                              ├──▶ text index and vector index (in memory, rebuildable)
                              └──▶ Claude (extraction, summaries, relation verdicts)
```

- One **worker** process per data directory owns the store. The first hook
  starts it, and it keeps running between sessions. Hooks and the MCP server
  are thin clients of it over loopback HTTP.
- A **project** is a git repository, named after its main directory. Linked
  worktrees of one repository share its memory.
- Embeddings are computed locally with all-MiniLM-L6-v2. The model (about
  25 MB) is downloaded from the Hugging Face hub on first use.

### What the agent sees

- **At session start**: current knowledge for the project, memories whose
  lines are not in this checkout, the last few session notes, and recent work.
- **When it opens a file, or names one in a shell command**: the knowledge that
  applies to that file. Each item is given once per session.
- **On request**: the [memory tools](#mcp-tools).

Memory is checked against the code in front of the agent. A memory about a
file its session edited keeps a few of the lines that session wrote, and a fact
learned by reading keeps the one to three lines of code that show it. When
those lines are no longer in the file (the change was reverted or rewritten, or
the agent is on a branch or commit that never had it) the memory is listed
under "Not in the code now" instead of under what holds.

## RelateDB

RelateDB is an embedded graph database queried with Cypher. The plugin uses it
through the Node client `@relate/relate`, pinned at 1.3.0, as the only store.

What RelateDB is used for, and why the design looks the way it does:

| RelateDB fact | Consequence here |
| --- | --- |
| The whole graph lives in memory; durability is a write-ahead log plus snapshots | Compressed memories are stored, not raw tool output |
| One writer process per store; a second writable open fails | A single worker owns the store, and everything else calls it over HTTP |
| Graph reads, writes and traversals are fast at every size tested | The graph is the system of record for all memories and their links |
| Built-in full-text search and vector storage did not scale at this version | Text and vector indexes live in the worker, outside the graph, and are rebuilt from it at start |
| A traversal is fast when anchored on a bound node and slow otherwise | Query shapes are fixed in one adapter, `src/store/relate-store.ts`, and covered by tests |
| The on-disk format only migrates forward | The version is pinned, and a JSON-lines export is the backup and the way out |

The measurements behind this table are in
[eval/spike/RESULTS.md](eval/spike/RESULTS.md). With the search indexes moved
into the worker, the whole stack measures as follows
([eval/RESULTS.md](eval/RESULTS.md)):

| Operation (p50) | 10k memories | 50k memories |
| --- | ---: | ---: |
| Store one memory with its edges | 1.1 ms | 1.2 ms |
| Knowledge that applies to a file | 0.3 ms | 0.9 ms |
| Session-start context | 8 ms | 32 ms |
| Search end to end (seed, expand, rank) | 5.9 ms | 16.7 ms |
| Graph on disk | 7.6 MB | 38 MB |

A million mixed operations (mostly file context, a tenth new memories), run
on a store that grew from 50k to 150k memories, took 44 minutes with no
errors: file context 1.05 to 2.78 ms p50, search 12.7 to 26.9 ms, session
start 54 to 107 ms, worker memory 1.1 to 2.1 GB. Session start is slower than
in the table above because it now checks memories against the code, and two
of its queries still scan the project before their limit.

Two of the queries the graph exists for. What applies to a file the agent is
about to open:

```cypher
MATCH (f:File {key: $key})<-[:APPLIES_TO]-(k:Knowledge)
WHERE k.status = 'active'
RETURN k, f.path AS via
```

And the current version of a piece of knowledge, however many times it was
replaced:

```cypher
MATCH (k:Knowledge {id: $id})<-[:SUPERSEDES*1..50]-(h:Knowledge)
WHERE h.status <> 'superseded'
RETURN h
```

## Graph model

The model separates **what happened** from **what currently holds**, and ties
both to the code they concern.

```mermaid
graph LR
  S[Session] -- IN_PROJECT --> PJ[Project]
  S -- HAS_PROMPT --> P[Prompt]
  SU[Summary] -- SUMMARIZES --> S
  M["Memory<br/>(Event or Knowledge)"] -- IN_SESSION --> S
  M -- FROM_PROMPT --> P
  M -- "TOUCHES {mode}" --> F[File]
  M -- MENTIONS --> E[Entity]
  E -- DEFINED_IN --> F
  F -- RENAMED_TO --> F
  K[Knowledge] -- APPLIES_TO --> F
  K -- APPLIES_TO --> E
  K -- SUPERSEDES --> K
  K -- REFINES --> K
  K -- SUPPORTED_BY --> M
  M -- CONTRADICTS --> K
  EV[Event] -- IMPLEMENTS --> K
```

### Nodes

| Node | What it is | Main properties |
| --- | --- | --- |
| `Project` | A repository | `key`, `name`, `root` |
| `Session` | One agent session | `id`, `host`, `started_at`, `ended_at` |
| `Prompt` | A user request within a session | `number`, `text` |
| `Summary` | The note written when a session stops | `request`, `learned`, `completed`, `next_steps` |
| `Memory:Event` | Something that was done: `bugfix`, `feature`, `refactor`, `change` | `id`, `title`, `narrative`, `facts[]`, `verified`, `anchors` |
| `Memory:Knowledge` | Something that holds until replaced: `decision`, `fact`, `gotcha`, `convention` | as Event, plus `statement`, `rationale`, `status`, `valid_from`, `valid_to`, `seen_count`, `last_seen` |
| `File` | A path in a project | `path` |
| `Entity` | A recurring thing that is not a file: symbol, module, dependency, config key, command, error | `kind`, `name` |

- **Events** are history. They never change. Each says whether the session
  showed it working (`verified`: yes, no, failed).
- **Knowledge** has a `status` (`active`, `superseded`, `retracted`), so "what
  is the current decision about X" is a direct lookup, not something the agent
  infers from old notes.

### Relationships

- `TOUCHES` records that a memory is about a file, with `mode` `read` or
  `modified`. `MENTIONS` does the same for entities.
- `APPLIES_TO` is the scope of a piece of knowledge: the code it governs.
  Opening a file brings up what applies to it, directly, through an entity
  defined in it, or through a path it used to have (`RENAMED_TO`).
- `SUPERSEDES` points from the newer item to the one it replaced, and sets the
  older item's `status` and `valid_to`. The current item is the active head of
  the chain.
- `SUPPORTED_BY`, `CONTRADICTS`, `IMPLEMENTS` and `REFINES` are the evidence
  trail. Each carries `confidence`, `source` (`extraction`, `heuristic`, `llm`,
  `user`) and a reason, so a link can be weighted, audited and undone.

### How knowledge changes

When new knowledge arrives it is compared with what is already known, by scope
in the graph and by similarity in the search indexes. Everything a batch of
tool calls produced is compared in one model call:

- A repeat strengthens the existing item (`seen_count`, `last_seen`) instead of
  being stored again.
- A change of mind supersedes the old item, which stays in history with the
  reason. So does work that makes an item untrue: extraction is shown what is
  known about the files a session touched, and what the same session wrote
  down earlier, and says which items its work replaced.
- Added detail and unresolved conflicts are linked, and both stay current. An
  item something still contradicts is shown with a `DISPUTED by #id` warning.

Nothing is deleted. Every decision above can be read back with the `why` and
`history` tools.

## Hooks and MCP tools

### Hooks

The plugin registers these Claude Code hooks. None of them needs configuring,
and none can fail a session: every error is swallowed and the hook exits 0.

| Hook | What it does |
| --- | --- |
| `SessionStart` | Starts the worker if needed and injects the session-start context |
| `UserPromptSubmit` | Records the request |
| `PostToolUse`, `PostToolUseFailure` | Buffers the tool call for extraction (asynchronous, does not delay the agent) |
| `PreToolUse` on `Read`, `Edit`, `Write`, `MultiEdit`, `NotebookEdit`, `Bash` | Injects the knowledge that applies to the file being touched |
| `Stop` | Extracts memories from the turn that just ended, then writes the session note |
| `SessionEnd` | Closes the session |

**Memory is written only after a turn that edited files.** When the agent
stops, the worker checks whether the turn changed a file: with a file tool, or
through the shell, which shows as a modified or new file in the git working
tree, or a commit. If it did, the turn is extracted from the request, the tool
calls and the agent's closing message. A turn that only read, searched, ran
the tests or talked makes no model call and leaves no memory or note. Only a
very long turn (20 tool calls or about 60,000 characters) is cut into batches;
the calls just before its first edit are extracted with it.
`RELATE_MEMORY_EXTRACT=always` extracts every turn, conversation included.

![When memory is written](docs/diagrams/capture-gate.svg)

In Claude Code, extraction also reads what the agent wrote before each tool
call: its text to you and, where the transcript holds it, its thinking. That is
where the reason for a choice is usually said. The worker reads it from the
session's transcript when it extracts, so the agent calls no tool for it.
Current models write little there, so a Claude Code session gets one standing
line at its start: when you choose between approaches or find something
surprising, say why in one short line before acting. The other agents have no
transcript the worker reads, and are not asked.

You can switch a project off, from its directory. Its sessions are then not
recorded and get no memory context:

```bash
node src/cli.ts project        # says whether this project is recorded
node src/cli.ts project off
node src/cli.ts project on
```

A hook call costs about 100 ms, most of it Node starting up.

The other agents use the same hook program with their own event names
(`node hook.js <host> <event>`). An adapter per agent translates the payload:
Codex's `apply_patch` becomes one edit per file, Gemini's `read_file`,
`replace`, `write_file` and `run_shell_command` and Cursor's `Shell` and
`afterFileEdit` become `Read`, `Edit`, `Write` and `Bash`, so file scope and
the check against the code work the same everywhere.

### MCP tools

The plugin's MCP server is called `memory`, so the tools appear in Claude Code
as `mcp__plugin_relate-memory_memory__<name>`. Replies are short text written
for the agent, with ids to follow up on.

| Tool | Purpose |
| --- | --- |
| `search` | Find memories by words or meaning; says why each result matched |
| `get` | Full detail for chosen ids, including the files each touched |
| `decisions` | What currently holds, for the project or one file |
| `why` | Rationale, originating request, scope and evidence for a memory |
| `history` | The chain of versions that replaced one another |
| `timeline` | What was recorded around a memory |
| `remember` | Record something explicitly, optionally replacing an older item |
| `retract` | Mark knowledge as wrong; the user confirms where the client can ask |

`search` seeds from the text and vector indexes, then follows the graph: from
a matching memory to the knowledge that governs the same files, and from a
superseded item to its current version.

The server is built on the MCP TypeScript SDK v2 and speaks the 2026-07-28
revision to clients that ask for it (Claude Code 2.1.x does), and the 2025
revisions to the rest. On top of the tools it offers:

- **Server instructions**: one paragraph on when to reach for memory.
- **`search` and `decisions` loaded upfront** (`anthropic/alwaysLoad`), so
  Claude Code does not hide them behind tool search; the other six are found
  by search when needed. Titles and read-only hints on all eight.
- **A skill over MCP**, `using-project-memory`, on when to look, how far to
  trust what comes back and how to follow a decision. Claude Code 2.1.331 and
  later lists it as `plugin_relate-memory_memory:using-project-memory` in
  interactive sessions; it is not offered with `claude -p`.
- **A confirmation on `retract`** through elicitation, since retracting hides
  knowledge from every later session.

In the [memory Q&A eval](eval/memory-qa/README.md) these changes took the
agent from using memory in 8 of 18 sessions to 17 of 18, and from 10 to 17
correct answers. The skill was offered in every interactive session and
loaded in none.

## SWE-ContextBench

[SWE-ContextBench](https://github.com/jiayuanz3/SWEContextBench) pairs each
coding task with an earlier, linked task in the same repository and asks
whether experience from the earlier one helps. It was run here inside Claude
Code with no plugin, with claude-mem 17.0.0 and with relate-memory: the earlier
task's recorded session (35 to 65 tool calls) is replayed through each plugin's
hooks, then a fresh session solves the later task and hidden tests grade the
patch. Full write-up: [eval/swe-context/README.md](eval/swe-context/README.md).

20 tasks, one to three runs per arm, `claude-sonnet-5-5` solving,
`claude-haiku-5-5` for memory in both plugins:

| Arm | Resolved | Turns | Solve cost |
| --- | ---: | ---: | ---: |
| No plugin (three runs) | 7, 6 and 7 / 20 | 187, 196 and 206 | $1.50, $1.75 and $1.69 |
| claude-mem (two runs) | 7 and 8 / 20 | 181 and 149 | $2.00 and $1.65 |
| relate-memory, before the changes below | 7 / 20 | 156 | $1.48 |
| relate-memory, after (two runs) | 6 and 7 / 20 | 172 and 165 | $1.56 and $1.39 |
| relate-memory, with quoted lines (four runs) | 10, 8, 8 and 7 / 20 | 187, 180, 195 and 176 | $1.69, $1.50, $1.60 and $1.65 |

**Task success, with the arms repeated:** no plugin 7, 6 and 7 of 20,
claude-mem 7 and 8, relate-memory with quoted lines 10, 8, 8 and 7. The means
are 8.3 against 6.7 without a plugin, and the ranges touch at 7. 16 of the 20
tasks had the same outcome in all twelve runs. Of the 1.6 tasks a run, 1.0 is
one task, which relate-memory solved 4 times of 4 and no plugin 0 of 3. There
the reason can be read off: a fact the earlier session read in a later
version of the code is no longer shown as true of this one. The rest is no
more than three other tasks vary by themselves, so this is an effect on one
task, not a general gain. Against claude-mem's two runs nothing is separated.

What the benchmark was useful for is finding what relate-memory got wrong on
long sessions. The first 10 tasks were used to find and fix problems; the
second 10 were held out and only used to check the fixes. An independent model
checked every item the plugin listed as currently holding against the task's
checkout:

| Over 20 tasks | Before | After, run 1 | After, run 2 |
| --- | ---: | ---: | ---: |
| Listed as currently holding | 78 | 55 | 64 |
| of which false of the checkout | 27 | 9 | 9 |
| of which marked disputed | 9 | 1 | 0 |
| Listed as earlier work not in the code | 0 | 23 | 20 |
| of which really absent | | 22 | 20 |

The held-out tasks improved as much as the tuning ones. Most of the false
claims that remained looked like facts read from a different version of the
code than the one checked out, which the check on edits cannot see. Knowledge
now quotes the lines of code it rests on, and those are checked too. Four
more runs left 8, 5, 4 and 8 false claims among what was listed as holding, so
the totals alone show no improvement. Of 154 items that rested on quoted
lines, the check moved 9 false ones out of that list and wrongly moved 6 true
ones (none on the tuning tasks, 6 of 65 on the held-out ones). Those runs kept
an item while half of its quoted lines were there; the rule is now every
line, which on the same stored items catches 16 of the 27 false ones and
flags 7 of the 125 true ones. One run made with the new rule left 2 false
claims of 52, but none of its items put the rule to the test. Most false
claims that are left kept every quoted line; they were inexact when written,
not out of date.

What the benchmark does not show: whether memory helps when the earlier
session's result is still in the code (in this benchmark it never is), any
ranking of the two plugins, and retrieval among many memories (each store held
one earlier session).

Other evaluations are summarised in [eval/RESULTS.md](eval/RESULTS.md):
performance at scale, retrieval quality, extraction behaviour, relation
verdicts, and claude-mem's own read-gate suite run on relate-memory.

## Configuration

| Variable | Default | Meaning |
| --- | --- | --- |
| `RELATE_MEMORY_DATA_DIR` | `~/.relate-memory` | Where the graph, embeddings and log live |
| `RELATE_MEMORY_MODEL` | `claude-haiku-5-5` | Model for extraction, summaries and relation verdicts |
| `RELATE_MEMORY_JUDGE` | unset | `decisions` sends relation verdicts to OpenAI's Decisions API (`gpt-6-luna`) and needs `OPENAI_API_KEY`. A verdict takes about 0.3 s where the default takes about 8 s, and it makes fewer wrong retirements and drops, but on real sessions it retired 1 of 9 replaced items where the default retired 6 ([eval/judge-bench](eval/judge-bench/README.md)). `decisions-first` asks the Decisions API first and the default judge only when it sees any relation: the same verdicts as the default on every measured pair, with the default judge called on about half of the comparisons. With either setting the judge is asked about one new item at a time, where the default asks once for everything a batch produced. See [Your data](#your-data) |
| `RELATE_MEMORY_PORT` | free port | Worker port; the chosen one is written to `worker.json` |
| `RELATE_MEMORY_COMPARISON_LOG` | unset | A file every knowledge comparison is appended to as JSON lines. For the judge benchmark; leave unset otherwise |
| `RELATE_MEMORY_CAPTURE` | on | `off` makes the worker recall-only: memory is still injected and searchable, but sessions are not recorded |
| `RELATE_MEMORY_AGENT_TEXT` | on | `off` leaves what the agent wrote between its tool calls out of extraction; the session's transcript is then never opened, and the session is not asked to say why |
| `RELATE_MEMORY_EXTRACT` | `edits` | Extract a turn only when it edited a file. `always` extracts every turn, conversation included |

## Your data

- Everything is stored on your machine under the data directory. The worker
  listens on loopback only and requires a token kept in a file only you can read.
- Tool inputs and outputs from your sessions are sent to Claude for extraction,
  trimmed to a few thousand characters per call. In Claude Code so is what the
  agent wrote before each call, up to 2,000 characters, read from the session's
  transcript on your machine. `RELATE_MEMORY_AGENT_TEXT=off` turns that off.
- With `RELATE_MEMORY_JUDGE=decisions` or `decisions-first`, each new piece of knowledge is also
  sent to OpenAI, together with the existing knowledge it is compared with and
  the request you made in that turn. Tool output is not. Off by default; if the
  call fails, the verdict falls back to Claude.
- Wrap anything in `<private>...</private>` and it is removed before it leaves
  the hook process, and from what is read out of the transcript.
- Stored memory is fed back into later sessions, so text an agent reads can end
  up influencing future sessions. Extraction is told to treat tool output as
  data and passed a prompt-injection test, but this is a mitigation, not a
  guarantee. `retract` removes a memory from what is presented as current.

Back up, inspect or move the store:

```bash
node src/cli.ts status
node src/cli.ts export backup.jsonl
node src/cli.ts import backup.jsonl    # into an empty data directory
```

The export is plain JSON lines (every node, then every relationship) and does
not depend on RelateDB.

## Development

```bash
npm install
npm test             # unit and integration tests, in-memory store
npm run typecheck
npm run build        # bundle the plugin into ./plugin
claude --plugin-dir ./plugin                    # the built plugin
claude --plugin-dir ./src/hosts/claude-code     # or straight from source
```

`./plugin` is committed so the marketplace can serve it; rebuild it before
committing changes under `src/`.

The code is layered so agent hosts can be added: `src/core` has the types and
interfaces, `src/pipeline` the capture, evolution and recall logic,
`src/store` the RelateDB adapter, and `src/hosts` one adapter per agent
(`claude-code`, `codex`, `cursor`, `gemini`) behind the `HostAdapter`
interface, with the installer for the last three in `src/hosts/install.ts`. [PLAN.md](PLAN.md) is the design document;
[CLAUDE.md](CLAUDE.md) is the short guide for agents working in this
repository.

Evaluations:

```bash
node eval/perf/bench.ts build /tmp/perf 10000   # speed and memory at scale
node eval/retrieval/eval.ts                     # search quality, real embedder
node eval/llm/extraction.ts                     # extraction behaviour, real model
node eval/llm/relations.ts                      # relation verdicts, real model
npm run eval:read-gate                          # claude-mem's read-gate suite, real sessions
npm run eval:swe-context -- solve --work <dir> --arm relate   # needs Docker to grade; see its README
```

The two `eval/llm` scripts make about 60 small model calls in total.

## Limitations

- Tested end to end on one small throwaway project and on replays of 20 recorded
  sessions. No benefit on task success has been measured.
- The check against the code only sees edits made with the file tools. A change
  made through the shell (`sed`, a heredoc) leaves no lines to compare, so
  memories that rest on it are never reported as missing from the code.
- A memory recorded at a different commit than the one checked out is not
  flagged unless it rests on an edit.
- Session notes are shown at session start but are not searchable.
- Entities are matched by exact key or unique name only; near-duplicates are not
  merged.
- The worker uses about 250 MB with the embedding model loaded, and more as
  memory grows (about 860 MB at 50,000 memories).
- Unprocessed tool calls are held in memory; if the worker dies mid-session they
  are lost. Stored memories are not.
- The Codex, Cursor and Gemini CLI integrations have not been run in real
  sessions. They follow each agent's published hook reference; where that
  reference is silent (the shape of Codex tool results, the argument names of
  Cursor's file tools) the adapter passes through what it is given. Windows
  quoting of the hook commands is untested.
- Cursor reports its own MCP calls without the server name, so a tool on
  another server that shares a name with a memory tool (`search`, `get`) is not
  recorded.
- Installing through a marketplace was tested from a local folder. The GitHub
  route, where Claude Code copies the plugin into its cache first, is untested.
- The native packages take about 930 MB of disk.
- RelateDB reached 1.0 in November 2026 and its on-disk format only migrates
  forward. Export before upgrading it.

## License

Apache-2.0.
