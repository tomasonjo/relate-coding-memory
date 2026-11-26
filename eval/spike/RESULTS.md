# Phase 0 spike results

RelateDB `@relate/relate` 1.3.0, Apple Silicon, Node 26.13 (Bun 1.3.14 also
passes the smoke test). Synthetic data: each memory has about 150 words of text
and a random 384-dimension FLOAT32 embedding, 1 to 3 file edges, and a quarter
are Knowledge with scope and supersession edges. Reproduce with
`node eval/spike/bench.ts load <dir> <N>`. Raw output is in `results/`.

## Verdict

**Go for the graph. Do not use RelateDB's built-in vector storage or full-text
search as the search engine at this version.**

- Graph reads, writes, traversals and durability are fast and correct at every
  size tested.
- Full-text query time and embedding memory both grow linearly and are already
  too high at 10,000 memories.

## Numbers

| Operation (p50) | 10k memories | 50k memories |
|---|---|---|
| Knowledge that applies to a file | 0.15 ms | 0.61 ms |
| Get 10 memories by id | 0.11 ms | 0.13 ms |
| Write one memory with edges (durable) | 0.88 ms | 1.04 ms |
| Active knowledge in a project, newest 30 | 1.1 ms | 5.9 ms |
| Newest 50 memories in a project | 4.4 ms | 25 ms |
| Vector top-10 | 11 ms | 65 ms |
| Full-text top-10 over all text | 205 ms | 1,061 ms |
| Bulk load | 4,400 rows/s | 3,400 rows/s |
| Cold open (after checkpoint) | 386 ms | 1,785 ms |
| Process memory after cold open | 371 MB | 1,685 MB |
| Store size on disk | 72 MB | 358 MB |

The 200k run was skipped: at this growth rate it would need about 6.7 GB of RAM.

## What drives the two problems

**Full-text cost follows total indexed text, and filters do not reduce it.**
Measured on the 10k store:

| Query | p50 |
|---|---|
| Index over title, statement, narrative, facts | 209 ms |
| Same, with `WHERE m.project = ...` inside `SEARCH` | 210 ms |
| Same, restricted to 50 candidate ids | 277 ms |
| Index over title only | 22 ms |
| Index over title and statement, Knowledge nodes only | 11 ms |

This matches the engine having no stored inverted index: every query tokenizes
every indexed document.

**Memory is almost entirely the embeddings.** 10,000 nodes, cold open in a fresh
process:

| Stored per node | Process memory | Disk |
|---|---|---|
| Id only | 22 MB | 1.3 MB |
| 143 words of text | 32 MB | 8.6 MB |
| 384-dim `FLOAT32` vector | 443 MB | 103 MB |
| 384-dim `INTEGER8` vector | 283 MB | 74 MB |
| 384-dim plain float list | 445 MB | 103 MB |
| Text plus embedding as a base64 string | 144 MB | 24 MB |

A raw float32 embedding is 1.5 KB; in the engine it costs roughly 30 to 60 KB of
RAM. Text is cheap (about 1 to 2 KB per memory). The vector index itself adds
nothing, since it is a flat scan over the property.

## Other findings

- **Traversal direction matters.** Anchoring the supersession hop on the bound
  node (`(k)<-[:SUPERSEDES*1..5]-(head)`) took 0.4 ms; writing it from the
  unbound side (`(head)-[:SUPERSEDES*1..5]->(k)`) took 86 ms at 10k and 463 ms
  at 50k.
- **Durability holds.** A writer killed with `SIGKILL` lost no acknowledged
  write on reopen.
- **The writer lock holds.** A second writable open is refused while a writer is
  alive, but the Node client reports it as `RelateError: internal error`, so we
  need our own clearer message.
- **`FLOAT32` vectors must be pre-rounded.** The client rejects coordinates that
  are not exact float32 values; pass them through `Math.fround`.
- **Bun works** for open, schema, write, full-text, vector and transactions.
- **koffi loads without its install script**, so `npm install --ignore-scripts`
  is fine.

## Design consequence

RelateDB is the system of record for the graph and the text. Search indexes are
derived data that can always be rebuilt from it:

- Embeddings live in a sidecar file and are searched in the worker as one
  `Float32Array` matrix (about 77 MB at 50k; a plain JavaScript exact scan of
  50k vectors measured 14 ms, against 65 ms in the engine).
- Lexical search is an in-worker BM25 index built from the graph at startup.
- Both sit behind a `SearchIndex` interface with a RelateDB-native
  implementation kept alongside, so we can switch back and re-measure when the
  engine stores vectors compactly and keeps an inverted index.

Worth reporting to the RelateDB team: per-coordinate memory cost of vector
properties, full-text cost that ignores pre-filters, and the opaque lock error
in the Node client.
