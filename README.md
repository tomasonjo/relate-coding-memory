# relate-memory

Memory across sessions for Claude Code, stored as a graph in
[RelateDB](https://github.com/relatedb/relate). It watches what the agent does,
keeps what a future session would want to know, and puts it back in front of
the agent at the right moment. Inspired by
[claude-mem](https://github.com/thedotmack/claude-mem).

Status: early. It works end to end on small projects; see
[Limitations](#limitations).

## What it remembers

Two kinds of memory, connected to the code they concern:

- **Events** are things that were done: a fix, a feature, a refactor. They are
  history and never change. Each says whether the session showed it working (a
  test or reproduction run after the change); work that was not is listed as
  `not verified by a run`.
- **Knowledge** is what holds until replaced: a decision, a fact about the
  system, a gotcha, a convention. Each item has a status, so the current
  decision about something is a direct lookup.

When new knowledge arrives it is compared with what is already known:

- A repeat strengthens the existing item instead of being stored again.
- A change of mind supersedes the old item, which stays in history with the
  reason. So does work that makes an item untrue: extraction is shown what is
  known about the files a session touched and says which items the work replaced.
  That includes what the same session wrote down earlier: in a long turn, a
  description of the code before a change is retired once the change is made.
- Added detail and unresolved conflicts are linked, and both stay current. An
  item something still contradicts is shown with a `DISPUTED by #id` warning.

Memory is checked against the code in front of the agent. A memory about a
file its session edited keeps a few of the lines that session wrote. When those
lines are no longer in the file (the change was reverted or rewritten, or the
agent is on a branch that never had it) the memory is listed under "Earlier
work that is not in the code now" instead of under what holds.

## What the agent sees

- **At session start**: current knowledge for the project, earlier work whose
  edits are not in this checkout, the last few session notes, and recent work.
- **When it opens a file, or names one in a shell command**: the knowledge that
  applies to that file. Each item is given once per session.
- **On request**, through tools:

| Tool | Purpose |
|---|---|
| `search` | Find memories by words or meaning; says why each result matched |
| `get` | Full detail for chosen ids |
| `decisions` | What currently holds, for the project or one file |
| `why` | Rationale, originating request, scope and evidence for a memory |
| `history` | The chain of versions that replaced one another |
| `timeline` | What was recorded around a memory |
| `remember` | Record something explicitly, optionally replacing an older item |
| `retract` | Mark knowledge as wrong |

## What it captures from

The plugin registers these Claude Code hooks. None of them needs configuring.

| Hook | What it does |
|---|---|
| `SessionStart` | Starts the worker if needed and injects the session-start context |
| `UserPromptSubmit` | Records the request |
| `PostToolUse`, `PostToolUseFailure` | Buffers the tool call for extraction (asynchronous, does not delay the agent) |
| `PreToolUse` on `Read`, `Edit`, `Write`, `MultiEdit`, `NotebookEdit`, `Bash` | Injects the knowledge that applies to the file being touched |
| `Stop` | Extracts memories from the turn that just ended, then writes the session note |
| `SessionEnd` | Closes the session |

A turn is extracted once, when the agent stops, from the request, the tool
calls and the agent's closing message. A turn with no tool calls is extracted
too, because rules and decisions are often settled in conversation. Only a very
long turn (20 tool calls or about 60,000 characters) is cut into batches.

## Install

Requires Node 22.18 or newer, npm, and Claude Code.

From a checkout of this repository, inside Claude Code:

```
/plugin marketplace add /path/to/this/repo
/plugin install relate-memory@relate-memory
```

Once the repository is on GitHub, the first line becomes
`/plugin marketplace add <owner>/<repo>`.

The plugin folder ships its JavaScript pre-built. Three packages with native
code (RelateDB, the embedding runtime and the Claude Agent SDK) cannot be
bundled, so they are installed into the plugin folder from its lockfile: by the
plugin's Setup hook, or in the background the first time a session starts. That
download is about 930 MB on disk. Until it finishes, the session shows a notice
and memory is off; nothing else is affected.

To work on the plugin itself:

```bash
npm install
npm run build                                   # rebuilds ./plugin
claude --plugin-dir ./plugin                    # the built plugin
claude --plugin-dir ./src/hosts/claude-code     # or straight from source
```

`./plugin` is committed so the marketplace can serve it; rebuild it before
committing changes under `src/`.

No configuration is required. Extraction calls Claude through the Claude Agent
SDK. Set `ANTHROPIC_API_KEY` for it. On a machine already logged in to Claude Code the SDK used that login
in testing, but Anthropic's Agent SDK documentation says third-party products
may not offer claude.ai login without approval, so treat the API key as the
supported route.

## How it works

```
Claude Code hooks ──HTTP──▶ worker ──▶ RelateDB graph (system of record)
MCP memory tools  ──HTTP──▶   │
                              ├──▶ text index and vector index (in memory, rebuildable)
                              └──▶ Claude (extraction, summaries, relation verdicts)
```

- One **worker** process per machine owns the store. RelateDB allows a single
  writer, so hooks and the MCP server are thin clients of it. The first hook
  starts it; it keeps running between sessions.
- The **graph** holds sessions, prompts, memories, files, entities and the
  links between them.
- A **project** is a git repository, named after its main directory. Linked
  worktrees of one repository share its memory.
- **Search indexes** live in the worker, outside the graph, and are rebuilt
  from it at start. `eval/spike/RESULTS.md` explains why.
- Embeddings are computed locally with all-MiniLM-L6-v2. The model (about
  25 MB) is downloaded from the Hugging Face hub on first use.

The code is layered so other agent hosts can be added: `src/core` has the types
and interfaces, `src/pipeline` the capture, evolution and recall logic,
`src/store` the RelateDB adapter, and `src/hosts/claude-code` everything
specific to Claude Code.

## Configuration

| Variable | Default | Meaning |
|---|---|---|
| `RELATE_MEMORY_DATA_DIR` | `~/.relate-memory` | Where the graph, embeddings and log live |
| `RELATE_MEMORY_MODEL` | `claude-haiku-5-5` | Model for extraction, summaries and relation verdicts |
| `RELATE_MEMORY_PORT` | free port | Worker port; the chosen one is written to `worker.json` |
| `RELATE_MEMORY_CAPTURE` | on | `off` makes the worker recall-only: memory is still injected and searchable, but sessions are not recorded |

## Your data

- Everything is stored on your machine under the data directory. The worker
  listens on loopback only and requires a token kept in a file only you can read.
- Tool inputs and outputs from your sessions are sent to Claude for extraction,
  trimmed to a few thousand characters per call.
- Wrap anything in `<private>...</private>` and it is removed before it leaves
  the hook process.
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
npm test             # unit and integration tests, in-memory store
npm run typecheck
npm run build        # bundle the plugin into ./plugin
```

Evaluations, with results in [eval/RESULTS.md](eval/RESULTS.md):

```bash
node eval/perf/bench.ts build /tmp/perf 10000   # speed and memory at scale
node eval/retrieval/eval.ts                     # search quality, real embedder
node eval/llm/extraction.ts                     # extraction behaviour, real model
node eval/llm/relations.ts                      # relation verdicts, real model
```

The last two make real model calls (about 40 small ones in total).

## Limitations

- Tested end to end on one small throwaway project and on replays of 20 recorded
  sessions of 35 to 65 tool calls (see `eval/RESULTS.md`). No benefit on task
  success has been measured.
- The check against the code only sees edits made with the file tools. A change
  made through the shell (`sed`, a heredoc) leaves no lines to compare, so
  memories that rest on it are never reported as missing from the code.
- Session notes are shown at session start but are not searchable.
- Entities are matched by exact key or unique name only; near-duplicates are not
  merged.
- The worker uses about 250 MB with the embedding model loaded, and more as
  memory grows (about 860 MB at 50,000 memories).
- A hook call costs about 100 ms, most of it Node starting up.
- Unprocessed tool calls are held in memory; if the worker dies mid-session they
  are lost. Stored memories are not.
- Installing through a marketplace was tested from a local folder. The GitHub
  route, where Claude Code copies the plugin into its cache first, is untested.
- The native packages take about 930 MB of disk.
- RelateDB reached 1.0 in November 2026 and its on-disk format only migrates
  forward. Export before upgrading it.

## License

Apache-2.0.
