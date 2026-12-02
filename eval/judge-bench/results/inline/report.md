Batches run: 173. Existing items listed: 1696, 9.8 a call.
Knowledge items the single call wrote: 263 (the original extraction wrote 430 for the same batches).
Cost: $0.81, $0.0047 a call. Median seconds a call: 17.066.

Existing items with a label: 1521. To retire: 8, repeats: 16, conflicts: 1.

| Judge | Retire: done / type I / type II | Merge: done / I / II | Warn: done / I / II | F1, pooled | |
|---|---|---|---|---|---|
| sdk:claude-haiku-5-5 | 5 / 0 / 3 | 14 / 8 / 2 | 0 / 1 / 1 | 0.72 |  |
| batch:sdk:claude-haiku-5-5 | 3 / 0 / 5 | 16 / 8 / 0 | 0 / 1 / 1 | 0.72 |  |
| chat:gpt-6-luna | 7 / 4 / 1 | 13 / 7 / 3 | 0 / 1 / 1 | 0.70 |  |
| batch:chat:gpt-6-luna | 4 / 1 / 4 | 13 / 7 / 3 | 1 / 3 / 0 | 0.67 |  |
| extraction as it is, replaces only (sdk:claude-haiku-5-5) | 4 / 2 / 4 | 0 / 0 / 16 | 0 / 0 / 1 | 0.26 | its own items differ; see below |
| inline:sdk:claude-haiku-5-5, against the labels of the original items | 5 / 3 / 3 | 1 / 5 / 15 | 0 / 0 / 1 | 0.31 | its own items differ; see below |

The single call, each action checked by the references on the item the call wrote (right / wrong / the references disagree):
- supersedes: 10 / 0 / 2
- contradicts: 0 / 0 / 0
- same: 4 / 2 / 4
  - sphinx-doc__sphinx-7686#3 item 5: did same, references say refines
  - sphinx-doc__sphinx-10325#2 item 62: did same, references say refines

Extraction as it is, shown the same items (173 batches): 282 knowledge items, $0.0046 a call. Its replacements, checked the same way:
- supersedes: 8 / 1 / 0
- contradicts: 0 / 0 / 0
- same: 0 / 0 / 0
  - sympy__sympy-23191#0 item 88: did supersedes, references say contradicts

What became of the items where something should have happened, with the single call:
- same:
  - not written again: 14
  - not settled: 1
  - done: 1
- supersedes:
  - done: 5
  - the call wrote nothing that stands in that relation: 1
  - an item of the call stands in that relation, and the call did not say so: 2
- contradicts:
  - the call wrote nothing that stands in that relation: 1
