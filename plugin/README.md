# relate-coding-memory

Memory across sessions for coding agents, stored as a graph in
[RelateDB](https://github.com/relatedb/relate). This repository holds
**relate-coding-memory**, a Claude Code plugin that can also be set up in Codex,
Cursor and Gemini CLI. It watches what the agent does, keeps what a future
session would want to know and the repository's history does not hold, and
puts it back in front of the agent at the right moment. Inspired by
[claude-mem](https://github.com/thedotmack/claude-mem), with three changes to
the design:

- **Only knowledge is stored**: decisions, facts, gotchas, conventions, and
  what it takes to run things here (the environment, the commands that
  worked). What a session did is not recorded again; git has it.
- **Memory is written only after a turn that edited files or got a failing
  command to work**, with two model calls at most: one extracts the knowledge,
  one judges everything the turn wrote against what is already held. There is
  no record of events and no session summary.
- **Knowledge is a graph**: each item is linked to the files, symbols,
  commands and errors it is about and to the item it replaced, and is checked
  against the code.

![The whole loop: two model calls to write, none to read](docs/diagrams/memory-loop.svg)

Reading costs no model call. Hooks put memory in front of the agent at the
moment it applies: at session start, before a file is touched, before a shell
command runs and after a call fails. MCP tools answer when the agent asks.

Status: early. It works end to end. On the 97 tasks of SWE-ContextBench it
solved 40, 36 and 36 in three runs, against 34 and 37 for claude-mem and 31
in the one run without a plugin: more than without memory in every run, not
separated from claude-mem, and the run without a plugin was not repeated; see [the benchmark](#swe-contextbench) and
[Limitations](#limitations).

- [The plugin](#the-plugin): [install](#install), [other agents](#other-agents), [what the agent sees](#what-the-agent-sees)
- [RelateDB](#relatedb)
- [Graph model](#graph-model): [kinds](#nodes), [pitfalls of commands](#pitfalls-of-commands), [how knowledge changes](#how-knowledge-changes)
- [Hooks and MCP tools](#hooks-and-mcp-tools)
- [SWE-ContextBench](#swe-contextbench)
- [Configuration](#configuration), [your data](#your-data), [development](#development), [limitations](#limitations)

## The plugin

The plugin does three things:

1. **Capture.** Hooks send each request and tool call to a local worker. When a
   turn that edited files, or worked out how to run something, ends, a small
   model (Haiku by default) writes down the knowledge it holds, and a second
   call compares it with what is already known.
2. **Store.** Knowledge and how it relates goes into a graph: which session and
   request it came from, which files, symbols, commands and errors it is
   about, and which older item it replaces.
3. **Recall.** The agent gets memory at session start, when it touches a file,
   before it runs a shell command, after a call fails, and when it asks
   through a tool.

### Install

Requires Node 22.18 or newer, npm, and Claude Code. Inside Claude Code:

```
/plugin marketplace add tomasonjo/relate-coding-memory
/plugin install relate-coding-memory@relate-coding-memory
```

The first line also takes the path of a local clone of this repository. That
is the route that has been tested; installing from GitHub has not.

The plugin folder ships its JavaScript pre-built. Three packages with native
code (RelateDB, the embedding runtime and the Claude Agent SDK) cannot be
bundled, so they are installed into the plugin folder from its lockfile: by the
plugin's Setup hook, or in the background the first time a session starts. That
download is about 930 MB on disk. Until it finishes, the session shows a notice
and memory is off; nothing else is affected.

No configuration is required. Extraction calls Claude through the Claude Agent
SDK, which uses the login Claude Code already has on the machine. Set
`ANTHROPIC_API_KEY` to have extraction billed to an API account, and when you
distribute something built on this: Anthropic's Agent SDK documentation says
third-party products may not offer claude.ai login without approval, so the
API key is the route it points to.

### Other agents

Codex, Cursor and Gemini CLI have hooks of their own, and relate-coding-memory can
register itself in them. All of them share one store with Claude Code, so what
one agent learns in a project the others are shown.

```bash
node plugin/scripts/cli.js install codex      # or cursor, gemini
node plugin/scripts/cli.js uninstall codex    # the store is kept
```

`install` writes the hook commands and the MCP server into the agent's own
configuration, and copies the scripts to `~/.relate-coding-memory/plugin` so the paths
it writes stay valid when this folder moves or the Claude Code plugin updates.
Run it again after updating. Entries of other tools in those files are left
alone, a file that does not parse is not touched, and the first change to a
file keeps a copy beside it as `<file>.relate-coding-memory.bak`.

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
Claude Code hooks ──HTTP──▶ worker ──▶ RelateDB graph (system of record; each memory's embedding in a vector index)
MCP memory tools  ──HTTP──▶   │
                              └──▶ Claude Haiku (per extracted turn: one extraction call, one judge call)
```

- One **worker** process per data directory owns the store. The first hook
  starts it, and it keeps running between sessions. Hooks and the MCP server
  are thin clients of it over loopback HTTP.
- A **project** is a git repository, named after its main directory. Linked
  worktrees of one repository share its memory.
- Embeddings are computed locally with all-MiniLM-L6-v2. The model (about
  25 MB) is downloaded from the Hugging Face hub on first use.

### What the agent sees

- **At session start**: current knowledge for the project, what it takes to
  run things here under its own heading, and memories whose lines are not in
  this checkout. A decision and a gotcha come with their reason; when the
  block runs out of room, reasons are dropped before any item is.
- **When it opens a file, or names one in a shell command**: the knowledge that
  applies to that file. Each item is given once per session.
- **Before a shell command runs**: what is known about that command, such as a
  pitfall or the way it has to be run here.
- **After a tool call fails**: what is known about that error, or about the
  command that failed. See [Pitfalls of commands](#pitfalls-of-commands).
- **On request**: the [memory tools](#mcp-tools).

The block at session start looks like this (content made up, format real):

```
# Memory for project "checkout"
Recorded by relate-coding-memory from earlier sessions. It can be out of date: check the code before relying on it. Use the memory tools (get, search, why, history) for detail by #id.

## What currently holds
- [convention #4] Named exports only, never default exports.
- [decision #12] Tax is rounded per line item, not on the order total. Why: matches the invoices finance already issues.
- [gotcha #19] (DISPUTED by #23: check before relying on it) Prices are cached for 10 minutes. Why: the price service allows 100 requests a minute.

## Running things here
- [environment #7] The order tests need the Postgres container from docker compose, on port 5433.
- [procedure #8] Run one test file with: npm test -- --runInBand test/orders.test.ts

## Not in the code now
- [decision #31] Failed payment webhooks are retried three times with backoff. — src/webhooks.ts

For relate-coding-memory: when you choose between approaches, run into a trap or a surprise, or get a failing command to work, say why or what fixed it in one short line before moving on.
```

The last line is not memory. It asks the agent to say why in its own words,
which extraction then reads (see [Hooks](#hooks)).

Before a file is opened or a command is run, and after a call fails:

```
Memory about src/tax.ts (recorded in earlier sessions; verify against the code):
- [decision #12] Tax is rounded per line item, not on the order total. Why: matches the invoices finance already issues.

Memory about running `npm test` (recorded in earlier sessions; verify before relying on it):
- [procedure #2] Run the whole test suite from the project root with: SHOP_ENV=test npm test

Memory about this failure (recorded in earlier sessions; it may be a different cause, so check):
- [procedure #2] Run the whole test suite from the project root with: SHOP_ENV=test npm test (seen with: npm test)
```

Memory is checked against the code in front of the agent. Knowledge that holds
because of an edit its session made keeps a few of the lines that session wrote, and a fact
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
| Vector search (1.5) is exact, filters inside the search, and answers in 12 ms at 50k memories; full-text search still scans every document, 1.2 s at 50k | Embeddings are stored on the memories and searched with the vector index. There is no text search |
| A traversal is fast when anchored on a bound node and slow otherwise | Query shapes are fixed in one adapter, `src/store/relate-store.ts`, and covered by tests |
| The on-disk format only migrates forward | The version is pinned, and a JSON-lines export is the backup and the way out |

The measurements behind this table are in
[eval/spike/RESULTS.md](eval/spike/RESULTS.md). With the search indexes moved
into the worker, the whole stack measures as follows
([eval/RESULTS.md](eval/RESULTS.md)):

| Operation (p50) | 10k memories | 50k memories |
| --- | ---: | ---: |
| Store one memory with its edges | 1.1 ms | 1.1 ms |
| Knowledge that applies to a file | 0.2 ms | 0.2 ms |
| Session-start context | 8 ms | 32 ms |
| Search end to end (seed, expand, rank) | 5.9 ms | 11.3 ms |
| Graph on disk | 8.1 MB | 40.5 MB |

Session start is the one that grows: it reads a pool of 300 active items (ids
and kinds only) so that conventions cannot scroll out behind newer facts, and
its query sorts the project before the limit.

A million mixed operations (mostly file context, a tenth new memories), run
on a store that grew from 50k to 150k memories, took 44 minutes with no
errors: file context 1.05 to 2.78 ms p50, search 12.7 to 26.9 ms, session
start 54 to 107 ms, worker memory 1.1 to 2.1 GB. That run was made while
memory also held events and has not been repeated.

Two of the queries the graph exists for. What applies to a file the agent is
about to open:

```cypher
MATCH (f:File {key: $key})<-[:APPLIES_TO]-(k)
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

The model holds **what currently holds**, and ties it to the code it governs
and to where it came from. What happened is not in it: which bug was fixed and
which file changed is in the repository's history.

```mermaid
graph LR
  S[Session] -- IN_PROJECT --> PJ[Project]
  S -- HAS_PROMPT --> P[Prompt]
  K[Knowledge] -- IN_SESSION --> S
  K -- FROM_PROMPT --> P
  K -- "TOUCHES {mode}" --> F[File]
  K -- MENTIONS --> E[Entity]
  E -- DEFINED_IN --> F
  F -- RENAMED_TO --> F
  K -- APPLIES_TO --> F
  K -- APPLIES_TO --> E
  K -- SUPERSEDES --> K
  K -- REFINES --> K
  K -- SUPPORTED_BY --> K
  K -- CONTRADICTS --> K
```

### Nodes

| Node | What it is | Main properties |
| --- | --- | --- |
| `Project` | A repository | `key`, `name`, `root` |
| `Session` | One agent session | `id`, `host`, `started_at`, `ended_at` |
| `Prompt` | A user request within a session | `number`, `text` |
| `Memory:Knowledge` | Something that holds until replaced, of one of the six kinds below | `id`, `kind`, `title`, `statement`, `rationale`, `narrative`, `facts[]`, `status`, `valid_from`, `valid_to`, `seen_count`, `last_seen`, `anchors` |
| `File` | A path in a project | `path` |
| `Entity` | A recurring thing that is not a file: symbol, module, dependency, config key, command, error | `kind`, `name` |

Knowledge has a `status` (`active`, `superseded`, `retracted`), so "what is
the current decision about X" is a direct lookup, not something the agent
infers from old notes. Its kinds:

| Kind | What it is | Example |
| --- | --- | --- |
| `decision` | A choice between alternatives, with its reason | The price cache is an in-process map, not Redis: 2,000 rows do not need a network hop |
| `fact` | How the system works or behaves | The sitemap index sends Last-Modified only when every sitemap has a lastmod |
| `gotcha` | A trap someone will hit again, including an approach that did not work | Flags are read once at startup; editing flags.yaml needs a restart |
| `convention` | A rule for how people and agents work here | Named exports only, never default exports |
| `environment` | What must be in place to build, run or test | The order tests need the Postgres container from docker compose, on port 5433 |
| `procedure` | The command or tool that worked for a task | Run one test file with: `node --test --experimental-strip-types test/slug.test.ts` |

A store written by an earlier version also holds events (what a session did)
and session notes. Opening it sets them aside: they stay in the graph and in
the export, and are no longer read.

The last two kinds are what a new session needs before it can run anything. They
mostly govern the whole project, so they are shown at session start under
"Running things here", and extraction is shown the ones already known, so that
the test command is written once and replaced when it stops working.

### Pitfalls of commands

Some knowledge is about a command, not a file: `npm test` has to be run with a
variable set, `make migrate` fails until the database exists. A gotcha, a
procedure or an environment item is tied to the commands it names and to the
error it quotes, as entities of kind `command` and `error`:

- **The command**, by its program and what follows it (`npm test`,
  `docker compose up`, `node --test`). Before a shell command runs, the
  `PreToolUse` hook looks up what is tied to any of its names.
- **The error**, by the words of the message that identify it
  (`jest: command not found`, `database "shop_dev" does not exist`). When a
  tool call fails, the `PostToolUseFailure` hook looks for a recorded error
  whose words occur in the message, whatever command or tool it came from, and
  then for what is known about the command that failed.

Both names come from the worker, not from the model: a command counts when
the session really ran it and the item names it, and an error when the item
shares a run of words with what a failed call really printed. Words any
failure could hold ("does not exist") are not enough, paths are left out, and
a line that looks like a secret is never used. An error the model names is
kept only when a call printed it. Each item is shown once per session before a
command, and once more if the failure happens anyway. Neither lookup calls a
model. The `remember` tool takes `commands` for a pitfall you state yourself.

**Commands that stop working.** Code knowledge is checked against lines in the
files; a command has no lines to check, so it is checked by being run. Every
shell call the agent makes is compared with the procedures memory holds for
that command, without a model:

- The command ran: the procedure counts as seen again (once a session), which
  keeps the commands in use at the top of "Running things here".
- The command could not be run at all (`command not found`, `Missing script`,
  exit code 126 or 127, no such make target): the procedure is shown as
  `COULD NOT BE RUN when last tried`, with the line that said so, until a run
  works or a session records what replaced it. Extraction is shown that mark,
  so the turn that finds the new command retires the old one.
- The command ran and reported a failure, such as a red test run: nothing is
  said about the procedure. It worked.

The idea of keeping failures indexed by their symptom is from Meta's
[Self-Improving Memory](https://facebookresearch.github.io/RAM/blogs/self_improving_memory/),
where the memory design that did well on a codebase task had a short
quickstart and a registry of fixes indexed by symptom. Here the quickstart is
"Running things here" and the index is the graph.

### Relationships

- `TOUCHES` records that an item is about a file, with `mode` `read` or
  `modified`. `MENTIONS` does the same for entities.
- `APPLIES_TO` is the scope of a piece of knowledge: the code it governs.
  Opening a file brings up what applies to it, directly, through an entity
  defined in it, or through a path it used to have (`RENAMED_TO`).
- `SUPERSEDES` points from the newer item to the one it replaced, and sets the
  older item's `status` and `valid_to`. The current item is the active head of
  the chain.
- `SUPPORTED_BY`, `CONTRADICTS` and `REFINES` are the evidence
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
| `PostToolUse` | Buffers the tool call for extraction (asynchronous, does not delay the agent) |
| `PostToolUseFailure` | Buffers the failed call, and injects what memory holds about that error or the command that failed |
| `PreToolUse` on `Read`, `Edit`, `Write`, `MultiEdit`, `NotebookEdit`, `Bash` | Injects the knowledge that applies to the file being touched, or to the command about to run |
| `Stop` | Extracts knowledge from the turn that just ended, if it edited a file or got a failing command to work |
| `SessionEnd` | Closes the session |

**Memory is written only after a turn that edited files or got a failing
command to work.** When the agent stops, the worker checks whether the turn
changed a file: with a file tool, or through the shell, which shows as a
modified or new file in the git working tree, or a commit. It also checks
whether a shell command failed in the turn and the same command then worked,
or another one did after a command that could not be run at all: that turn
found out how something is run here, which is knowledge even when no file
changed. It does not count when memory already held the command that worked.
If either holds, the turn is extracted from the request, the tool calls and
the agent's closing message. A turn that only read, searched, ran
the tests or talked makes no model call and leaves no memory. Only a
very long turn (20 tool calls or about 60,000 characters) is cut into batches;
the calls just before its first edit are extracted with it.
`RELATE_MEMORY_EXTRACT=always` extracts every turn, conversation included.

A turn that is extracted costs two model calls at most:

1. **Extraction** reads the request, the tool calls, the agent's own words and
   what memory already holds about the files and commands involved, and writes
   the knowledge. It is told to leave out what was done, since the history has
   that, and anything about the change that someone reading the changed lines
   would already know. A small edit with nothing to learn leaves nothing.
2. **The judge** compares everything the first call wrote with what is already
   held, in one call. It runs only when something was written and there is
   existing knowledge to compare it with (see
   [How knowledge changes](#how-knowledge-changes)).

Between the two, the worker works out without a model which files, symbols,
commands and errors each item is about, and which lines of code it rests on.

In Claude Code, extraction also reads what the agent wrote before each tool
call: its text to you and, where the transcript holds it, its thinking. That is
where the reason for a choice is usually said. The worker reads it from the
session's transcript when it extracts, so the agent calls no tool for it.
Current models write little there, so a Claude Code session gets one standing
line at its start: when you choose between approaches, run into a trap or a
surprise, or get a failing command to work, say why or what fixed it in one
short line before moving on. The other agents have no transcript the worker
reads, and are not asked.

You can switch a project off, from its directory. Its sessions are then not
recorded and get no memory context:

```bash
node src/cli.ts project        # says whether this project is recorded
node src/cli.ts project off
node src/cli.ts project on
```

A hook call costs about 100 ms, most of it Node starting up. The hook for a
failed call is the one capture hook that is waited for, so that what memory
knows about the failure arrives with the error; a call that succeeds is never
held up.

The other agents use the same hook program with their own event names
(`node hook.js <host> <event>`). An adapter per agent translates the payload:
Codex's `apply_patch` becomes one edit per file, Gemini's `read_file`,
`replace`, `write_file` and `run_shell_command` and Cursor's `Shell` and
`afterFileEdit` become `Read`, `Edit`, `Write` and `Bash`, so file scope and
the check against the code work the same everywhere.

### MCP tools

The plugin's MCP server is called `memory`, so the tools appear in Claude Code
as `mcp__plugin_relate-coding-memory_memory__<name>`. Replies are short text written
for the agent, with ids to follow up on.

| Tool | Purpose |
| --- | --- |
| `search` | Find memories by words or meaning; says why each result matched |
| `get` | Full detail for chosen ids, including the files each touched |
| `decisions` | What currently holds, for the project or one file |
| `why` | Rationale, originating request, scope and evidence for a memory |
| `history` | The chain of versions that replaced one another |
| `remember` | Record something explicitly, optionally replacing an older item |
| `retract` | Mark knowledge as wrong; the user confirms where the client can ask |

The tools answer when the agent asks. What reaches it unasked, at the moment
it applies, comes from the hooks; a server alone cannot see what the agent is
about to do, and what it ships (instructions, tool descriptions, a skill) is
the same in every session.

`search` seeds from RelateDB's vector index, then follows the graph: from
a matching memory to the knowledge that governs the same files, and from a
superseded item to its current version.

The server is built on the MCP TypeScript SDK v2 and speaks the 2026-07-28
revision to clients that ask for it (Claude Code 2.1.x does), and the 2025
revisions to the rest. On top of the tools it offers:

- **Server instructions**: one paragraph on when to reach for memory.
- **`search` and `decisions` loaded upfront** (`anthropic/alwaysLoad`), so
  Claude Code does not hide them behind tool search; the other five are found
  by search when needed. Titles and read-only hints on all seven.
- **A skill over MCP**, `using-project-memory`, on when to look, how far to
  trust what comes back and how to follow a decision. Claude Code 2.1.331 and
  later lists it as `plugin_relate-coding-memory_memory:using-project-memory` in
  interactive sessions; it is not offered with `claude -p`.
- **A confirmation on `retract`** through elicitation, since retracting hides
  knowledge from every later session.

In the [memory Q&A eval](eval/memory-qa/README.md) these changes took the
agent from using memory in 8 of 18 sessions to 17 of 18, and from 10 to 17
correct answers. The skill was offered in every interactive session and
loaded in none. (Measured when the server had an eighth tool, `timeline`.)
Repeated with knowledge only: from 7 of 18 sessions to 18 of 18, and from 7
to 16 correct. The two misses are one question, which asks in which file an
earlier fix was made: `search` found the gotcha that fix left and did not
print its file. `search` names the files of each result since then; on that
question the agent then named the file in 5 of 5 sessions (the eval's fixture
and its keyword check were corrected along the way, and the four setups were
not rerun as a whole; `eval/RESULTS.md`, "Two iterations on the prompt and
the system").

## SWE-ContextBench

[SWE-ContextBench](https://github.com/jiayuanz3/SWEContextBench) pairs each
coding task with an earlier, linked task in the same repository and asks
whether experience from the earlier one helps. It was run here inside Claude
Code with no plugin, with claude-mem 17.0.0 and with relate-coding-memory: the earlier
task's recorded session (35 to 65 tool calls) is replayed through each plugin's
hooks, then a fresh session solves the later task and hidden tests grade the
patch. Full write-up: [eval/swe-context/README.md](eval/swe-context/README.md).

**All 97 tasks (2026-12-02 and 03):**

| Arm | Resolved of 97 |
| --- | ---: |
| No plugin (one run) | 31 |
| claude-mem (two runs) | 34 and 37 |
| relate-coding-memory (three runs, the last on the current code) | 40, 36 and 36 |
| relate-coding-memory with events and session notes, the earlier version | 35 |

Every run with memory solved more than the run without a plugin. The first
relate-coding-memory run rescued ten tasks and lost one (exact sign test
p = 0.012), and that lead did not repeat: the later runs rescued 8 and 10 and
lost 3 and 5, and claude-mem's second run rescued 10 and lost 4. The two
plugins are not separated, and 17 tasks changed outcome between runs of the
same arm. Without a plugin there is one run, so how much of the 3 to 9 tasks
is memory is not known. On two of the first run's ten rescues, what memory
showed at session start named the file of the fix, which the session without
a plugin did not edit. Details: [eval/RESULTS.md](eval/RESULTS.md), "All 97
tasks, repeated".

The 20-task runs below came first. Most of these runs were made before memory became knowledge only:
relate-coding-memory then also recorded what each session did and a note for each
session, and showed both at session start. The last row of the table is the
plugin as it is now, run twice on 2026-12-02; the other arms were not rerun
with it.

20 tasks, one to four runs per arm, `claude-sonnet-5-5` solving,
`claude-haiku-5-5` for memory in both plugins:

| Arm | Resolved | Turns | Solve cost |
| --- | ---: | ---: | ---: |
| No plugin (three runs) | 7, 6 and 7 / 20 | 187, 196 and 206 | $1.50, $1.75 and $1.69 |
| claude-mem (two runs) | 7 and 8 / 20 | 181 and 149 | $2.00 and $1.65 |
| relate-coding-memory, before the changes below | 7 / 20 | 156 | $1.48 |
| relate-coding-memory, after (two runs) | 6 and 7 / 20 | 172 and 165 | $1.56 and $1.39 |
| relate-coding-memory, with quoted lines (four runs) | 10, 8, 8 and 7 / 20 | 187, 180, 195 and 176 | $1.69, $1.50, $1.60 and $1.65 |
| relate-coding-memory, knowledge only (two runs) | 6 and 8 / 20 | 171 and 180 | $1.56 and $1.61 |

**Task success, with the arms repeated:** no plugin 7, 6 and 7 of 20,
claude-mem 7 and 8, relate-coding-memory with quoted lines 10, 8, 8 and 7. The means
are 8.3 against 6.7 without a plugin, and the ranges touch at 7. 16 of the 20
tasks had the same outcome in all twelve runs. Of the 1.6 tasks a run, 1.0 is
one task, which relate-coding-memory solved 4 times of 4 and no plugin 0 of 3. There
the reason can be read off: a fact the earlier session read in a later
version of the code is no longer shown as true of this one. The rest is no
more than three other tasks vary by themselves, so this is an effect on one
task, not a general gain. Against claude-mem's two runs nothing is separated.

**With knowledge only:** 6 and 8 of 20, inside every other arm's range, so
the two runs separate it from nothing. The 16 tasks that never varied did not
vary. On the one task above, the earlier session's change was again listed as
not in the code in both runs; one session passed and the other also changed
a file the issue does not ask for and failed. What did change is on the
memory side: the memory model is called 40% less for the same replays (128
and 126 calls against 213 to 220), extraction writes about twice as many
items a session, and nearly half of what a session is shown as holding is now
a note about the recording machine (which Python `python` is, what is not
installed), filed as a gotcha. Among the items about code, 6 of 52 and 8 of
52 were false of the checkout.

**After two rounds of changes to the prompt and the plugin**, measured on the
ten tuning tasks only: the notes about the machine are `environment` items
under "Running things here", one for each cause, and went from 20 to 25 lines
of what is listed as holding to 1; session start is a fifth shorter. Task
success did not move (3 and 4 of 10 before, 4 and 3 after) and neither did
the number of false statements (4 and 3 before, 6 and 4 after). The holdout
tasks were not run with these changes.

What the benchmark was useful for is finding what relate-coding-memory got wrong on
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
verdicts, claude-mem's own read-gate suite run on relate-coding-memory, and
questions only memory can answer. Its section "Benchmarks repeated with
knowledge only" has the four that were run again on the plugin as it is now.

## Configuration

| Variable | Default | Meaning |
| --- | --- | --- |
| `RELATE_MEMORY_DATA_DIR` | `~/.relate-coding-memory`, or `~/.relate-memory` when only that exists (the plugin's name before) | Where the graph, embeddings and log live |
| `RELATE_MEMORY_MODEL` | `claude-haiku-5-5` | Model for extraction and relation verdicts |
| `RELATE_MEMORY_JUDGE` | unset | `decisions` sends relation verdicts to OpenAI's Decisions API (`gpt-6-luna`) and needs `OPENAI_API_KEY`. A verdict takes about 0.3 s where the default takes about 8 s, and it makes fewer wrong retirements and drops, but on real sessions it retired 1 of 9 replaced items where the default retired 6 ([eval/judge-bench](eval/judge-bench/README.md)). `decisions-first` asks the Decisions API first and the default judge only when it sees any relation: the same verdicts as the default on every measured pair, with the default judge called on about half of the comparisons. With either setting the judge is asked about one new item at a time, where the default asks once for everything a batch produced. See [Your data](#your-data) |
| `RELATE_MEMORY_PORT` | free port | Worker port; the chosen one is written to `worker.json` |
| `RELATE_MEMORY_COMPARISON_LOG` | unset | A file every knowledge comparison is appended to as JSON lines. For the judge benchmark; leave unset otherwise |
| `RELATE_MEMORY_CAPTURE` | on | `off` makes the worker recall-only: memory is still injected and searchable, but sessions are not recorded |
| `RELATE_MEMORY_AGENT_TEXT` | on | `off` leaves what the agent wrote between its tool calls out of extraction; the session's transcript is then never opened, and the session is not asked to say why |
| `RELATE_MEMORY_EXTRACT` | `edits` | Extract a turn only when it edited a file or got a failing command to work. `always` extracts every turn, conversation included |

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

The two `eval/llm` scripts make about 70 small model calls in total.

## Limitations

- Tested end to end on one small throwaway project and on replays of 97
  recorded sessions. On SWE-ContextBench's 97 tasks it solved 40, 36 and 36
  against 31 in one run without a plugin and 34 and 37 for claude-mem: no
  single run but the first separates from no plugin, and the run without a
  plugin has not been repeated.
- Since memory became knowledge only, the tests, the model evals, about a
  dozen short live sessions, the timings in this README and one benchmark arm
  (relate-coding-memory on SWE-ContextBench, two runs) have been run. The other arms
  and the million-operation run have not. The last changes to the extraction
  prompt and the server's instructions were checked on that benchmark's ten
  tuning tasks, the read gate and the model evals, not on its holdout tasks.
- A fact about code that quotes no line cannot be flagged when the code moves
  on. The prompt says to leave such facts out and the model does so only in
  part; in the benchmark replays they were false of the next checkout in 8 of
  27 cases, against 5 of 75 for facts that quote a line they read.
- How a working copy was made (a clone, a commit checked out) is still
  written down as a procedure in some sessions, though the prompt says not to.
- When the agent wants to know how something works, the MCP server's
  instructions have it search memory first, whether or not memory has
  anything: on claude-mem's read-gate questions that is one more turn and
  about 4% of a session's cost in 4 of 6 sessions. Before an edit it no
  longer asks: the hook hands over what applies to the file.
- Pitfalls are tied to shell commands. What is known about another kind of
  tool (an MCP tool, a web fetch) reaches the agent only when a call fails
  with a recorded error. An error is recognised by its words occurring in the
  new message, so a different failure that prints the same words gets the
  same hint; the hint says so. Hints after a failure are given in Claude Code
  only; the other agents get what is known about a command with their shell
  hook. Measured on eval scenarios and six short live sessions, not on real
  projects.
- A command is known to be stale only when it cannot be run at all, by a short
  list of shell messages. One that still runs and does the wrong thing, or
  fails for a reason of its own, is not noticed. State of one machine or one
  checkout ("the dev database does not exist yet") can be recorded as if it
  held everywhere.
- Text a hook adds to a session is part of the prompt. A longer wording of the
  line that asks the agent to say why, which also said that memory reads what
  the agent writes between tool calls, got both sessions it was tried in
  refused by Sonnet 5.5's safeguards before the agent did anything. The line
  in use ran in five of five sessions; that is all that has been checked.
- Memory does not say what earlier sessions did or where one stopped: that is
  left to the repository's history. Work that was never committed and taught
  nothing leaves no trace. Whether the environment and procedure items save a
  later session time has not been measured.
- The check against the code only sees edits made with the file tools. A change
  made through the shell (`sed`, a heredoc) leaves no lines to compare, so
  memories that rest on it are never reported as missing from the code.
- A memory recorded at a different commit than the one checked out is flagged
  only when lines it rests on are gone. A statement that was inexact when
  written, or is about something being absent, is not caught.
- Entities are matched by exact key or unique name only; near-duplicates are not
  merged.
- The worker uses about 250 MB with the embedding model loaded, and more as
  memory grows (about 910 MB at 50,000 memories).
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

[Apache-2.0](LICENSE).
