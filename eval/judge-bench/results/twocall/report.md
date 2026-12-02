Batches: 220. Today's extraction stored 95 events and 421 knowledge items from them, and wrote knowledge in 180 batches.
Today's extraction read 22,753 characters of request and tool calls a batch.

## What the agent said, no thinking (sdk:claude-haiku-5-5)

Batches run: 220. Call 2 ran in 185 (84%); today's extraction wrote knowledge in 180.
- Call 2 ran and today wrote no knowledge: 19. Call 2 did not run and today wrote knowledge: 14.
Calls a session: 5.2.
Cost: $1.12, $0.0051 a batch (call 1 $0.0020, call 2 $0.0037 when it ran).
Median seconds: call 1 10.9, call 2 16.7.
Characters read a batch: call 1 13,176, call 2 23,394 when it ran; today 22,753.

Leads: 368, 2.0 a batch that had any; 4 point to no tool call.
Tool results shown to call 2: 1109 of 3340 calls in those batches (33%), 38% of their result text.

Events written: 99 (today 95). Verified yes / no / failed: 43 / 55 / 1 (today 59 / 34 / 2).
Batches with an event: 95 (today 91); with one in both: 84.
Where both wrote one event for a batch (78): verified agrees in 60 (yes today, no here: 15; failed today, no here: 2; yes today, failed here: 1).

Knowledge written: 414; 7 dropped as a repeat of a listed item; 407 left to store (today stored 421).
Knowledge with quoted lines: 255 of 414. Lines quoted: 475; found in a tool call of the batch: 472 (99%); found in what call 2 was shown: 466.

Existing items shown to call 2: 2273, 12.3 a call (today's judge was shown 1696 over all its calls).
Of the 25 existing items the labels say something should happen to, call 2 was shown 17:
- supersedes: 8 of 8
- contradicts: 0 of 1 (not shown: 0 because call 2 did not run, 1 not chosen)
- same: 9 of 16 (not shown: 2 because call 2 did not run, 5 not chosen)

Actions of call 2 on existing items today's judge was never shown for that batch, so no label says whether they are right: supersedes 27, same 5, contradicts 2. Most are items of the same session, which today's extraction retires itself.

Existing items today's pipeline retired while placing these batches: 41; call 2 was shown 41 of them. "Supersedes" from call 2:
- at any confidence: 42 retired, 33 of them also retired by today's pipeline in that batch, 9 not; 8 of today's not retired here
- at 0.8, or 0.6 for an item of the same session (the bars for a single item): 38 retired, 33 of them also retired by today's pipeline in that batch, 5 not; 8 of today's not retired here
- at 0.8: 27 retired, 26 of them also retired by today's pipeline in that batch, 1 not; 15 of today's not retired here

## What the agent said and thought (sdk:claude-haiku-5-5)

Batches run: 220. Call 2 ran in 186 (85%); today's extraction wrote knowledge in 180.
- Call 2 ran and today wrote no knowledge: 16. Call 2 did not run and today wrote knowledge: 10.
Calls a session: 5.2.
Cost: $1.22, $0.0055 a batch (call 1 $0.0021, call 2 $0.0041 when it ran).
Median seconds: call 1 10.4, call 2 17.1.
Characters read a batch: call 1 17,504, call 2 29,243 when it ran; today 22,753.

Leads: 407, 2.2 a batch that had any; 6 point to no tool call.
Tool results shown to call 2: 1135 of 3439 calls in those batches (33%), 41% of their result text.

Events written: 83 (today 95). Verified yes / no / failed: 46 / 37 / 0 (today 59 / 34 / 2).
Batches with an event: 83 (today 91); with one in both: 79.
Where both wrote one event for a batch (75): verified agrees in 62 (yes today, no here: 11; no today, yes here: 1; failed today, yes here: 1).

Knowledge written: 442; 10 dropped as a repeat of a listed item; 432 left to store (today stored 421).
Knowledge with quoted lines: 311 of 442. Lines quoted: 582; found in a tool call of the batch: 579 (99%); found in what call 2 was shown: 566.

Existing items shown to call 2: 2288, 12.3 a call (today's judge was shown 1696 over all its calls).
Of the 25 existing items the labels say something should happen to, call 2 was shown 18:
- supersedes: 8 of 8
- contradicts: 1 of 1
- same: 9 of 16 (not shown: 2 because call 2 did not run, 5 not chosen)

Actions of call 2 on existing items today's judge was never shown for that batch, so no label says whether they are right: supersedes 26, contradicts 1, same 5. Most are items of the same session, which today's extraction retires itself.

Existing items today's pipeline retired while placing these batches: 41; call 2 was shown 41 of them. "Supersedes" from call 2:
- at any confidence: 39 retired, 31 of them also retired by today's pipeline in that batch, 8 not; 10 of today's not retired here
- at 0.8, or 0.6 for an item of the same session (the bars for a single item): 36 retired, 29 of them also retired by today's pipeline in that batch, 7 not; 12 of today's not retired here
- at 0.8: 25 retired, 23 of them also retired by today's pipeline in that batch, 2 not; 18 of today's not retired here

What happened to existing items, against the labels on today's items (1521 items with a label; to retire 8, repeats 16, conflicts 1). The two calls write items of their own, so a repeat that is simply not written again counts as missed here:

| Judge | Retire: done / type I / type II | Merge: done / I / II | Warn: done / I / II | F1, pooled |
|---|---|---|---|---|
| sdk:claude-haiku-5-5 | 5 / 0 / 3 | 14 / 8 / 2 | 0 / 1 / 1 | 0.72 |
| batch:sdk:claude-haiku-5-5 | 4 / 0 / 4 | 16 / 8 / 0 | 1 / 4 / 0 | 0.72 |
| two calls, said: against the labels of today's items | 4 / 3 / 4 | 0 / 0 / 16 | 0 / 0 / 1 | 0.25 |
| two calls, thinking: against the labels of today's items | 5 / 1 / 3 | 0 / 3 / 16 | 0 / 1 / 1 | 0.29 |
