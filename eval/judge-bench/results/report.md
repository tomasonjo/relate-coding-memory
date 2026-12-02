## Dataset

|  | Sessions | New knowledge items | of which had candidates | Pairs | Candidates per item | Pairs from the same session | Found by shared file or entity |
| --- | --- | --- | --- | --- | --- | --- | --- |
| Tuning | 40 | 248 | 242 | 1428 | 5.9 | 365 | 517 |
| Holdout | 38 | 207 | 205 | 1250 | 6.1 | 259 | 502 |
| Hand-written |  | 43 | 43 | 43 | 1 |  |  |

## Labels

References: `sdk:claude-sonnet-5-5` and `chat:gpt-6.2-sol`. They agree on 2447/2678 (91%) of the collected pairs.

| Labelled pairs | same | supersedes | refines | contradicts | unrelated |
| --- | --- | --- | --- | --- | --- |
| Tuning | 12 | 3 | 100 | 1 | 1183 |
| Holdout | 5 | 6 | 70 | 0 | 1067 |

| Reference | Matches the hand label, of 43 |
| --- | --- |
| sdk:claude-sonnet-5-5 | 42/43 |
| chat:gpt-6.2-sol | 43/43 |

| Where they disagree (sdk:claude-sonnet-5-5 / chat:gpt-6.2-sol) | Pairs |
| --- | --- |
| unrelated / refines | 131 |
| same / refines | 47 |
| unrelated / supersedes | 11 |
| refines / unrelated | 8 |
| refines / same | 8 |
| refines / contradicts | 7 |
| contradicts / refines | 7 |
| supersedes / refines | 5 |

## Judges on all collected pairs

A judge that answered "unrelated" every time would be right on 2250/2447 (92%).

| Judge | Right | Right, top answer | Wrongly retired | Wrongly dropped | Replacements retired | …shown disputed | …missed | Repeats merged | Conflicts flagged | False disputes | Seconds, median | Seconds, p90 | $ per 1,000 requests |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| `sdk:claude-haiku-5-5` | 2350/2447 96% | 2390/2447 98% | 0 | 8 | 6/9 | 0 | 3 | 14/17 | 0/1 | 1 | 8.37 | 10.46 | 0.914 |
| `first:decisions+sdk:claude-haiku-5-5` | 2350/2447 96% | 2388/2447 98% | 0 | 8 | 6/9 | 0 | 3 | 14/17 | 0/1 | 1 | 8.01 | 10.78 | 0.946 |
| `chat:gpt-6-luna` | 2348/2447 96% | 2348/2447 96% | 4 | 10 | 8/9 | 0 | 1 | 14/17 | 0/1 | 1 | 3.71 | 6.91 | 0.396 |
| `decisions` | 2362/2447 97% | 2359/2447 96% | 1 | 0 | 1/9 | 1 | 7 | 10/17 | 0/1 | 0 | 0.34 | 0.58 | 0.414 |
| `chat:gpt-5.4-nano` | 2233/2447 91% | 2208/2447 90% | 17 | 36 | 2/9 | 1 | 6 | 9/17 | 0/1 | 20 | 2.52 | 3.3 | 0.611 |
| `chat:gpt-5.6-luna` | 2333/2447 95% | 2333/2447 95% | 3 | 12 | 7/9 | 0 | 2 | 10/17 | 1/1 | 4 | 7.12 | 13.21 | 0.792 |
| `chat:gpt-5.4-mini` | 2249/2447 92% | 2248/2447 92% | 30 | 69 | 6/9 | 1 | 2 | 12/17 | 0/1 | 24 | 1.63 | 2.13 | 2.162 |
| `chat:gpt-4.1-mini` | 2299/2447 94% | 2299/2447 94% | 1 | 21 | 2/9 | 0 | 7 | 10/17 | 0/1 | 5 | 2.97 | 3.94 | 0.917 |
| `batch:sdk:claude-haiku-5-5` | 2340/2447 96% | 2376/2447 97% | 0 | 8 | 5/9 | 0 | 4 | 16/17 | 1/1 | 4 | 5.13 | 7.97 | 0.705 |
| `batch:chat:gpt-6-luna` | 2335/2447 95% | 2335/2447 95% | 1 | 11 | 5/9 | 0 | 4 | 14/17 | 1/1 | 3 | 4.62 | 8.07 | 0.378 |
| `noconf:sdk:claude-haiku-5-5` | 2383/2447 97% | 2383/2447 97% | 1 | 23 | 6/9 | 0 | 3 | 16/17 | 1/1 | 4 | 8.72 | 12.1 | 0.904 |
| `batch:noconf:sdk:claude-haiku-5-5` | 2376/2447 97% | 2376/2447 97% | 1 | 20 | 5/9 | 0 | 4 | 14/17 | 1/1 | 4 | 5.34 | 8.28 | 0.686 |
| `s1:nimble` | 2208/2447 90% | 2091/2447 85% | 32 | 87 | 5/9 | 1 | 3 | 14/17 | 0/1 | 21 | 6.58 | 8.62 | 0 |
| `s1:tev1` | 2290/2447 94% | 2308/2447 94% | 17 | 0 | 4/9 | 1 | 4 | 1/17 | 0/1 | 6 | 2.59 | 3.54 | 0 |
| `s1s:tev1` | 2258/2447 92% | 2192/2447 90% | 2 | 0 | 0/9 | 0 | 9 | 0/17 | 0/1 | 8 | 1.41 | 2 | 0 |
| `s1:tev1:0.8b` | 2249/2447 92% | 1074/2447 44% | 0 | 11 | 0/9 | 0 | 9 | 2/17 | 0/1 | 0 | 0.36 | 0.47 | 0 |
| `s1p:tev1:0.8b` | 2250/2447 92% | 697/2447 28% | 0 | 12 | 0/9 | 0 | 9 | 2/17 | 0/1 | 0 | 0.37 | 0.48 | 0 |
| `s1s:tev1:0.8b` | 1565/2447 64% | 277/2447 11% | 1 | 0 | 0/9 | 0 | 9 | 0/17 | 0/1 | 16 | 0.26 | 0.36 | 0 |
| `s1:laya@8765` | 2250/2447 92% | 103/2447 4% | 0 | 0 | 0/9 | 0 | 9 | 0/17 | 0/1 | 0 | 1.04 | 1.39 | 0 |
| `s1p:laya@8765` | 2250/2447 92% | 72/2447 3% | 0 | 0 | 0/9 | 0 | 9 | 0/17 | 0/1 | 0 | 1.07 | 1.46 | 0 |
| `s1s:laya@8765` | 2247/2447 92% | 722/2447 30% | 0 | 3 | 0/9 | 0 | 9 | 0/17 | 0/1 | 0 | 0.21 | 1.1 | 0 |
| `py:laya-vega` | 2181/2447 89% | 9/2447 0% | 29 | 0 | 1/9 | 1 | 7 | 0/17 | 0/1 | 53 | 3.19 | 4.1 | 0 |
| `py:gliner` | 2214/2447 90% | 137/2447 6% | 9 | 0 | 0/9 | 0 | 9 | 0/17 | 0/1 | 9 | 2.75 | 3.88 | 0 |
| `py:gliner-short` | 2250/2447 92% | 152/2447 6% | 0 | 0 | 0/9 | 0 | 9 | 0/17 | 0/1 | 0 | 1.02 | 1.42 | 0 |

Mistakes by task, best F1 first. Type I: it acted on a pair where it should not have. Type II: it did not act on a pair where it should have. F1 counts a pair acted on rightly against both kinds of mistake; "F1, all" pools the three tasks.

| Judge | F1, all | Retire: F1 | Retire: type I | Retire: type II | Merge a repeat: F1 | Merge a repeat: type I | Merge a repeat: type II | Warn of a conflict: type I | Warn of a conflict: type II |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| `batch:sdk:claude-haiku-5-5` | 0.72 | 0.71 | 0/2438 | 4/9 | 0.78 | 8/2430 | 1/17 | 4/2437 | 0/1 |
| `sdk:claude-haiku-5-5` | 0.71 | 0.80 | 0/2438 | 3/9 | 0.72 | 8/2430 | 3/17 | 1/2437 | 1/1 |
| `first:decisions+sdk:claude-haiku-5-5` | 0.71 | 0.80 | 0/2438 | 3/9 | 0.72 | 8/2430 | 3/17 | 1/2437 | 1/1 |
| `chat:gpt-6-luna` | 0.69 | 0.76 | 4/2438 | 1/9 | 0.68 | 10/2430 | 3/17 | 1/2437 | 1/1 |
| `batch:chat:gpt-6-luna` | 0.65 | 0.67 | 1/2438 | 4/9 | 0.67 | 11/2430 | 3/17 | 3/2437 | 0/1 |
| `noconf:sdk:claude-haiku-5-5` | 0.59 | 0.75 | 1/2438 | 3/9 | 0.57 | 23/2430 | 1/17 | 4/2437 | 0/1 |
| `decisions` | 0.56 | 0.18 | 1/2438 | 8/9 | 0.74 | 0/2430 | 7/17 | 0/2437 | 1/1 |
| `chat:gpt-5.6-luna` | 0.56 | 0.74 | 3/2438 | 2/9 | 0.51 | 12/2430 | 7/17 | 4/2437 | 0/1 |
| `batch:noconf:sdk:claude-haiku-5-5` | 0.56 | 0.67 | 1/2438 | 4/9 | 0.55 | 20/2430 | 3/17 | 4/2437 | 0/1 |
| `chat:gpt-4.1-mini` | 0.36 | 0.33 | 1/2438 | 7/9 | 0.42 | 21/2430 | 7/17 | 5/2437 | 1/1 |
| `chat:gpt-5.4-mini` | 0.21 | 0.27 | 30/2438 | 3/9 | 0.24 | 69/2430 | 5/17 | 24/2437 | 1/1 |
| `s1:nimble` | 0.20 | 0.22 | 32/2438 | 4/9 | 0.24 | 87/2430 | 3/17 | 21/2437 | 1/1 |
| `chat:gpt-5.4-nano` | 0.20 | 0.14 | 17/2438 | 7/9 | 0.29 | 36/2430 | 8/17 | 20/2437 | 1/1 |
| `s1:tev1` | 0.18 | 0.27 | 17/2438 | 5/9 | 0.11 | 0/2430 | 16/17 | 6/2437 | 1/1 |
| `s1:tev1:0.8b` | 0.10 | 0.00 | 0/2438 | 9/9 | 0.13 | 11/2430 | 15/17 | 0/2437 | 1/1 |
| `s1p:tev1:0.8b` | 0.10 | 0.00 | 0/2438 | 9/9 | 0.13 | 12/2430 | 15/17 | 0/2437 | 1/1 |
| `py:laya-vega` | 0.02 | 0.05 | 29/2438 | 8/9 | 0.00 | 0/2430 | 17/17 | 53/2437 | 1/1 |
| `s1s:tev1` | 0.00 | 0.00 | 2/2438 | 9/9 | 0.00 | 0/2430 | 17/17 | 8/2437 | 1/1 |
| `s1s:tev1:0.8b` | 0.00 | 0.00 | 1/2438 | 9/9 | 0.00 | 0/2430 | 17/17 | 16/2437 | 1/1 |
| `s1:laya@8765` | 0.00 | 0.00 | 0/2438 | 9/9 | 0.00 | 0/2430 | 17/17 | 0/2437 | 1/1 |
| `s1p:laya@8765` | 0.00 | 0.00 | 0/2438 | 9/9 | 0.00 | 0/2430 | 17/17 | 0/2437 | 1/1 |
| `s1s:laya@8765` | 0.00 | 0.00 | 0/2438 | 9/9 | 0.00 | 3/2430 | 17/17 | 0/2437 | 1/1 |
| `py:gliner` | 0.00 | 0.00 | 9/2438 | 9/9 | 0.00 | 0/2430 | 17/17 | 9/2437 | 1/1 |
| `py:gliner-short` | 0.00 | 0.00 | 0/2438 | 9/9 | 0.00 | 0/2430 | 17/17 | 0/2437 | 1/1 |

## Judges on the hand-written pairs

A judge that answered "unrelated" every time would be right on 10/43 (23%).

| Judge | Right | Right, top answer | Wrongly retired | Wrongly dropped | Replacements retired | …shown disputed | …missed | Repeats merged | Conflicts flagged | False disputes | Seconds, median | Seconds, p90 | $ per 1,000 requests |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| `sdk:claude-haiku-5-5` | 41/43 95% | 42/43 98% | 0 | 0 | 13/13 | 0 | 0 | 7/8 | 5/5 | 0 | 5.79 | 6.56 | 0.362 |
| `first:decisions+sdk:claude-haiku-5-5` | 41/43 95% | 41/43 95% | 0 | 0 | 13/13 | 0 | 0 | 7/8 | 5/5 | 0 | 5.9 | 6.78 | 0.343 |
| `chat:gpt-6-luna` | 42/43 98% | 42/43 98% | 0 | 0 | 13/13 | 0 | 0 | 8/8 | 5/5 | 0 | 1.46 | 2.2 | 0.106 |
| `decisions` | 38/43 88% | 40/43 93% | 0 | 0 | 11/13 | 1 | 1 | 8/8 | 5/5 | 0 | 0.27 | 0.36 | 0.066 |
| `chat:gpt-5.4-nano` | 38/43 88% | 38/43 88% | 0 | 0 | 13/13 | 0 | 0 | 7/8 | 5/5 | 2 | 1.14 | 1.29 | 0.188 |
| `chat:gpt-5.6-luna` | 38/43 88% | 38/43 88% | 2 | 1 | 13/13 | 0 | 0 | 8/8 | 3/5 | 1 | 1.76 | 2.36 | 0.197 |
| `chat:gpt-5.4-mini` | 38/43 88% | 38/43 88% | 1 | 0 | 13/13 | 0 | 0 | 6/8 | 4/5 | 1 | 0.82 | 1.07 | 0.686 |
| `chat:gpt-4.1-mini` | 36/43 84% | 36/43 84% | 0 | 0 | 12/13 | 0 | 1 | 6/8 | 4/5 | 1 | 1.05 | 1.26 | 0.313 |
| `batch:sdk:claude-haiku-5-5` | 42/43 98% | 42/43 98% | 0 | 0 | 13/13 | 0 | 0 | 7/8 | 5/5 | 0 | 6.83 | 11 | 0.368 |
| `noconf:sdk:claude-haiku-5-5` | 43/43 100% | 43/43 100% | 0 | 0 | 13/13 | 0 | 0 | 8/8 | 5/5 | 0 | 5.57 | 8.83 | 0.35 |
| `s1:nimble` | 38/43 88% | 38/43 88% | 2 | 0 | 13/13 | 0 | 0 | 8/8 | 4/5 | 0 | 0.83 | 0.96 | 0 |
| `s1:tev1` | 32/43 74% | 37/43 86% | 0 | 0 | 13/13 | 0 | 0 | 2/8 | 3/5 | 0 | 0.36 | 0.45 | 0 |
| `s1s:tev1` | 23/43 53% | 27/43 63% | 0 | 0 | 5/13 | 2 | 6 | 2/8 | 2/5 | 0 | 0.21 | 0.23 | 0 |
| `s1:tev1:0.8b` | 11/43 26% | 16/43 37% | 0 | 0 | 0/13 | 4 | 9 | 1/8 | 0/5 | 0 | 0.05 | 0.06 | 0 |
| `s1p:tev1:0.8b` | 13/43 30% | 15/43 35% | 0 | 0 | 2/13 | 2 | 9 | 1/8 | 0/5 | 0 | 0.05 | 0.06 | 0 |
| `s1s:tev1:0.8b` | 10/43 23% | 8/43 19% | 0 | 0 | 0/13 | 1 | 12 | 0/8 | 0/5 | 0 | 0.04 | 0.05 | 0 |
| `s1:laya@8765` | 10/43 23% | 7/43 16% | 0 | 0 | 0/13 | 0 | 13 | 0/8 | 0/5 | 0 | 0.37 | 0.4 | 0 |
| `s1p:laya@8765` | 10/43 23% | 12/43 28% | 0 | 0 | 0/13 | 0 | 13 | 0/8 | 0/5 | 0 | 0.31 | 0.33 | 0 |
| `s1s:laya@8765` | 10/43 23% | 15/43 35% | 0 | 0 | 0/13 | 0 | 13 | 0/8 | 0/5 | 0 | 0.03 | 0.03 | 0 |
| `py:laya-vega` | 11/43 26% | 13/43 30% | 0 | 0 | 0/13 | 4 | 9 | 0/8 | 1/5 | 2 | 0.98 | 1.46 | 0 |
| `py:gliner` | 10/43 23% | 16/43 37% | 0 | 0 | 0/13 | 3 | 10 | 0/8 | 0/5 | 0 | 0.2 | 0.24 | 0 |
| `py:gliner-short` | 10/43 23% | 15/43 35% | 0 | 0 | 0/13 | 0 | 13 | 0/8 | 0/5 | 0 | 0.15 | 0.16 | 0 |

Mistakes by task, best F1 first. Type I: it acted on a pair where it should not have. Type II: it did not act on a pair where it should have. F1 counts a pair acted on rightly against both kinds of mistake; "F1, all" pools the three tasks.

| Judge | F1, all | Retire: F1 | Retire: type I | Retire: type II | Merge a repeat: F1 | Merge a repeat: type I | Merge a repeat: type II | Warn of a conflict: type I | Warn of a conflict: type II |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| `chat:gpt-6-luna` | 1.00 | 1.00 | 0/30 | 0/13 | 1.00 | 0/35 | 0/8 | 0/25 | 0/5 |
| `noconf:sdk:claude-haiku-5-5` | 1.00 | 1.00 | 0/30 | 0/13 | 1.00 | 0/35 | 0/8 | 0/25 | 0/5 |
| `sdk:claude-haiku-5-5` | 0.98 | 1.00 | 0/30 | 0/13 | 0.93 | 0/35 | 1/8 | 0/25 | 0/5 |
| `first:decisions+sdk:claude-haiku-5-5` | 0.98 | 1.00 | 0/30 | 0/13 | 0.93 | 0/35 | 1/8 | 0/25 | 0/5 |
| `batch:sdk:claude-haiku-5-5` | 0.98 | 1.00 | 0/30 | 0/13 | 0.93 | 0/35 | 1/8 | 0/25 | 0/5 |
| `decisions` | 0.96 | 0.92 | 0/30 | 2/13 | 1.00 | 0/35 | 0/8 | 0/25 | 0/5 |
| `chat:gpt-5.4-nano` | 0.94 | 1.00 | 0/30 | 0/13 | 0.93 | 0/35 | 1/8 | 2/25 | 0/5 |
| `s1:nimble` | 0.94 | 0.93 | 2/30 | 0/13 | 1.00 | 0/35 | 0/8 | 0/25 | 1/5 |
| `chat:gpt-5.4-mini` | 0.90 | 0.96 | 1/30 | 0/13 | 0.86 | 0/35 | 2/8 | 1/25 | 1/5 |
| `chat:gpt-4.1-mini` | 0.90 | 0.96 | 0/30 | 1/13 | 0.86 | 0/35 | 2/8 | 1/25 | 1/5 |
| `chat:gpt-5.6-luna` | 0.89 | 0.93 | 2/30 | 0/13 | 0.94 | 1/35 | 0/8 | 1/25 | 2/5 |
| `s1:tev1` | 0.82 | 1.00 | 0/30 | 0/13 | 0.40 | 0/35 | 6/8 | 0/25 | 2/5 |
| `s1s:tev1` | 0.51 | 0.56 | 0/30 | 8/13 | 0.40 | 0/35 | 6/8 | 0/25 | 3/5 |
| `s1p:tev1:0.8b` | 0.21 | 0.27 | 0/30 | 11/13 | 0.22 | 0/35 | 7/8 | 0/25 | 5/5 |
| `s1:tev1:0.8b` | 0.07 | 0.00 | 0/30 | 13/13 | 0.22 | 0/35 | 7/8 | 0/25 | 5/5 |
| `py:laya-vega` | 0.07 | 0.00 | 0/30 | 13/13 | 0.00 | 0/35 | 8/8 | 2/25 | 4/5 |
| `s1s:tev1:0.8b` | 0.00 | 0.00 | 0/30 | 13/13 | 0.00 | 0/35 | 8/8 | 0/25 | 5/5 |
| `s1:laya@8765` | 0.00 | 0.00 | 0/30 | 13/13 | 0.00 | 0/35 | 8/8 | 0/25 | 5/5 |
| `s1p:laya@8765` | 0.00 | 0.00 | 0/30 | 13/13 | 0.00 | 0/35 | 8/8 | 0/25 | 5/5 |
| `s1s:laya@8765` | 0.00 | 0.00 | 0/30 | 13/13 | 0.00 | 0/35 | 8/8 | 0/25 | 5/5 |
| `py:gliner` | 0.00 | 0.00 | 0/30 | 13/13 | 0.00 | 0/35 | 8/8 | 0/25 | 5/5 |
| `py:gliner-short` | 0.00 | 0.00 | 0/30 | 13/13 | 0.00 | 0/35 | 8/8 | 0/25 | 5/5 |

## Judges on the holdout half

A judge that answered "unrelated" every time would be right on 1067/1148 (93%).

| Judge | Right | Right, top answer | Wrongly retired | Wrongly dropped | Replacements retired | …shown disputed | …missed | Repeats merged | Conflicts flagged | False disputes | Seconds, median | Seconds, p90 | $ per 1,000 requests |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| `sdk:claude-haiku-5-5` | 1107/1148 96% | 1128/1148 98% | 0 | 1 | 4/6 | 0 | 2 | 3/5 | none | 1 | 8.45 | 10.05 | 0.908 |
| `first:decisions+sdk:claude-haiku-5-5` | 1107/1148 96% | 1127/1148 98% | 0 | 1 | 4/6 | 0 | 2 | 3/5 | none | 1 | 7.33 | 10.61 | 0.919 |
| `chat:gpt-6-luna` | 1104/1148 96% | 1104/1148 96% | 1 | 4 | 5/6 | 0 | 1 | 4/5 | none | 0 | 3.72 | 6.74 | 0.394 |
| `decisions` | 1112/1148 97% | 1109/1148 97% | 1 | 0 | 0/6 | 1 | 5 | 3/5 | none | 0 | 0.33 | 0.57 | 0.42 |
| `chat:gpt-5.4-nano` | 1055/1148 92% | 1040/1148 91% | 5 | 16 | 1/6 | 1 | 4 | 2/5 | none | 11 | 2.56 | 3.28 | 0.618 |
| `chat:gpt-5.6-luna` | 1101/1148 96% | 1101/1148 96% | 1 | 4 | 4/6 | 0 | 2 | 4/5 | none | 1 | 7.37 | 13.35 | 0.797 |
| `chat:gpt-5.4-mini` | 1064/1148 93% | 1064/1148 93% | 13 | 25 | 4/6 | 1 | 1 | 4/5 | none | 12 | 1.67 | 2.05 | 2.187 |
| `chat:gpt-4.1-mini` | 1080/1148 94% | 1080/1148 94% | 0 | 7 | 1/6 | 0 | 5 | 3/5 | none | 1 | 3.04 | 3.85 | 0.926 |
| `batch:sdk:claude-haiku-5-5` | 1105/1148 96% | 1122/1148 98% | 0 | 2 | 3/6 | 0 | 3 | 5/5 | none | 2 | 5.13 | 7.66 | 0.695 |
| `batch:chat:gpt-6-luna` | 1090/1148 95% | 1090/1148 95% | 1 | 5 | 2/6 | 0 | 4 | 4/5 | none | 3 | 4.34 | 7.68 | 0.372 |
| `noconf:sdk:claude-haiku-5-5` | 1120/1148 98% | 1120/1148 98% | 1 | 11 | 4/6 | 0 | 2 | 4/5 | none | 3 | 8.7 | 11.72 | 0.899 |
| `batch:noconf:sdk:claude-haiku-5-5` | 1121/1148 98% | 1121/1148 98% | 1 | 3 | 2/6 | 0 | 4 | 3/5 | none | 2 | 5.31 | 8.42 | 0.691 |
| `s1:nimble` | 1057/1148 92% | 1019/1148 89% | 14 | 26 | 3/6 | 1 | 2 | 4/5 | none | 7 | 6.72 | 8.2 | 0 |
| `s1:tev1` | 1086/1148 95% | 1095/1148 95% | 3 | 0 | 2/6 | 1 | 3 | 0/5 | none | 4 | 2.62 | 3.65 | 0 |
| `s1s:tev1` | 1075/1148 94% | 1043/1148 91% | 0 | 0 | 0/6 | 0 | 6 | 0/5 | none | 0 | 1.39 | 1.99 | 0 |
| `s1:tev1:0.8b` | 1065/1148 93% | 525/1148 46% | 0 | 9 | 0/6 | 0 | 6 | 1/5 | none | 0 | 0.36 | 0.47 | 0 |
| `s1p:tev1:0.8b` | 1067/1148 93% | 322/1148 28% | 0 | 8 | 0/6 | 0 | 6 | 1/5 | none | 0 | 0.37 | 0.47 | 0 |
| `s1s:tev1:0.8b` | 730/1148 64% | 127/1148 11% | 1 | 0 | 0/6 | 0 | 6 | 0/5 | none | 6 | 0.27 | 0.43 | 0 |
| `s1:laya@8765` | 1067/1148 93% | 43/1148 4% | 0 | 0 | 0/6 | 0 | 6 | 0/5 | none | 0 | 1.03 | 1.4 | 0 |
| `s1p:laya@8765` | 1067/1148 93% | 26/1148 2% | 0 | 0 | 0/6 | 0 | 6 | 0/5 | none | 0 | 1.07 | 1.46 | 0 |
| `s1s:laya@8765` | 1066/1148 93% | 343/1148 30% | 0 | 1 | 0/6 | 0 | 6 | 0/5 | none | 0 | 0.23 | 1.47 | 0 |
| `py:laya-vega` | 1036/1148 90% | 6/1148 1% | 16 | 0 | 0/6 | 1 | 5 | 0/5 | none | 23 | 3.17 | 4.2 | 0 |
| `py:gliner` | 1048/1148 91% | 60/1148 5% | 3 | 0 | 0/6 | 0 | 6 | 0/5 | none | 8 | 2.83 | 3.89 | 0 |
| `py:gliner-short` | 1067/1148 93% | 61/1148 5% | 0 | 0 | 0/6 | 0 | 6 | 0/5 | none | 0 | 1.03 | 1.42 | 0 |

Mistakes by task, best F1 first. Type I: it acted on a pair where it should not have. Type II: it did not act on a pair where it should have. F1 counts a pair acted on rightly against both kinds of mistake; "F1, all" pools the three tasks.

| Judge | F1, all | Retire: F1 | Retire: type I | Retire: type II | Merge a repeat: F1 | Merge a repeat: type I | Merge a repeat: type II | Warn of a conflict: type I | Warn of a conflict: type II |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| `chat:gpt-6-luna` | 0.72 | 0.83 | 1/1142 | 1/6 | 0.62 | 4/1143 | 1/5 | 0/1142 | none |
| `sdk:claude-haiku-5-5` | 0.70 | 0.80 | 0/1142 | 2/6 | 0.67 | 1/1143 | 2/5 | 1/1142 | none |
| `first:decisions+sdk:claude-haiku-5-5` | 0.70 | 0.80 | 0/1142 | 2/6 | 0.67 | 1/1143 | 2/5 | 1/1142 | none |
| `batch:sdk:claude-haiku-5-5` | 0.70 | 0.67 | 0/1142 | 3/6 | 0.83 | 2/1143 | 0/5 | 2/1142 | none |
| `chat:gpt-5.6-luna` | 0.64 | 0.73 | 1/1142 | 2/6 | 0.62 | 4/1143 | 1/5 | 1/1142 | none |
| `noconf:sdk:claude-haiku-5-5` | 0.47 | 0.73 | 1/1142 | 2/6 | 0.40 | 11/1143 | 1/5 | 3/1142 | none |
| `batch:chat:gpt-6-luna` | 0.46 | 0.44 | 1/1142 | 4/6 | 0.57 | 5/1143 | 1/5 | 3/1142 | none |
| `batch:noconf:sdk:claude-haiku-5-5` | 0.45 | 0.44 | 1/1142 | 4/6 | 0.55 | 3/1143 | 2/5 | 2/1142 | none |
| `decisions` | 0.40 | 0.00 | 1/1142 | 6/6 | 0.75 | 0/1143 | 2/5 | 0/1142 | none |
| `chat:gpt-4.1-mini` | 0.35 | 0.29 | 0/1142 | 5/6 | 0.40 | 7/1143 | 2/5 | 1/1142 | none |
| `chat:gpt-5.4-mini` | 0.23 | 0.35 | 13/1142 | 2/6 | 0.24 | 25/1143 | 1/5 | 12/1142 | none |
| `s1:nimble` | 0.22 | 0.26 | 14/1142 | 3/6 | 0.23 | 26/1143 | 1/5 | 7/1142 | none |
| `s1:tev1` | 0.20 | 0.36 | 3/1142 | 4/6 | 0.00 | 0/1143 | 5/5 | 4/1142 | none |
| `chat:gpt-5.4-nano` | 0.13 | 0.17 | 5/1142 | 5/6 | 0.17 | 16/1143 | 3/5 | 11/1142 | none |
| `s1p:tev1:0.8b` | 0.10 | 0.00 | 0/1142 | 6/6 | 0.14 | 8/1143 | 4/5 | 0/1142 | none |
| `s1:tev1:0.8b` | 0.10 | 0.00 | 0/1142 | 6/6 | 0.13 | 9/1143 | 4/5 | 0/1142 | none |
| `s1s:tev1` | 0.00 | 0.00 | 0/1142 | 6/6 | 0.00 | 0/1143 | 5/5 | 0/1142 | none |
| `s1s:tev1:0.8b` | 0.00 | 0.00 | 1/1142 | 6/6 | 0.00 | 0/1143 | 5/5 | 6/1142 | none |
| `s1:laya@8765` | 0.00 | 0.00 | 0/1142 | 6/6 | 0.00 | 0/1143 | 5/5 | 0/1142 | none |
| `s1p:laya@8765` | 0.00 | 0.00 | 0/1142 | 6/6 | 0.00 | 0/1143 | 5/5 | 0/1142 | none |
| `s1s:laya@8765` | 0.00 | 0.00 | 0/1142 | 6/6 | 0.00 | 1/1143 | 5/5 | 0/1142 | none |
| `py:laya-vega` | 0.00 | 0.00 | 16/1142 | 6/6 | 0.00 | 0/1143 | 5/5 | 23/1142 | none |
| `py:gliner` | 0.00 | 0.00 | 3/1142 | 6/6 | 0.00 | 0/1143 | 5/5 | 8/1142 | none |
| `py:gliner-short` | 0.00 | 0.00 | 0/1142 | 6/6 | 0.00 | 0/1143 | 5/5 | 0/1142 | none |

## Judges on the tuning half

A judge that answered "unrelated" every time would be right on 1183/1299 (91%).

| Judge | Right | Right, top answer | Wrongly retired | Wrongly dropped | Replacements retired | …shown disputed | …missed | Repeats merged | Conflicts flagged | False disputes | Seconds, median | Seconds, p90 | $ per 1,000 requests |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| `sdk:claude-haiku-5-5` | 1243/1299 96% | 1262/1299 97% | 0 | 7 | 2/3 | 0 | 1 | 11/12 | 0/1 | 0 | 8.35 | 10.54 | 0.919 |
| `first:decisions+sdk:claude-haiku-5-5` | 1243/1299 96% | 1261/1299 97% | 0 | 7 | 2/3 | 0 | 1 | 11/12 | 0/1 | 0 | 8.29 | 10.92 | 0.968 |
| `chat:gpt-6-luna` | 1244/1299 96% | 1244/1299 96% | 3 | 6 | 3/3 | 0 | 0 | 10/12 | 0/1 | 1 | 3.71 | 7.22 | 0.398 |
| `decisions` | 1250/1299 96% | 1250/1299 96% | 0 | 0 | 1/3 | 0 | 2 | 7/12 | 0/1 | 0 | 0.34 | 0.58 | 0.408 |
| `chat:gpt-5.4-nano` | 1178/1299 91% | 1168/1299 90% | 12 | 20 | 1/3 | 0 | 2 | 7/12 | 0/1 | 9 | 2.5 | 3.3 | 0.606 |
| `chat:gpt-5.6-luna` | 1232/1299 95% | 1232/1299 95% | 2 | 8 | 3/3 | 0 | 0 | 6/12 | 1/1 | 3 | 6.89 | 12.91 | 0.787 |
| `chat:gpt-5.4-mini` | 1185/1299 91% | 1184/1299 91% | 17 | 44 | 2/3 | 0 | 1 | 8/12 | 0/1 | 12 | 1.61 | 2.2 | 2.141 |
| `chat:gpt-4.1-mini` | 1219/1299 94% | 1219/1299 94% | 1 | 14 | 1/3 | 0 | 2 | 7/12 | 0/1 | 4 | 2.95 | 3.99 | 0.91 |
| `batch:sdk:claude-haiku-5-5` | 1235/1299 95% | 1254/1299 97% | 0 | 6 | 2/3 | 0 | 1 | 11/12 | 1/1 | 2 | 5.23 | 7.97 | 0.713 |
| `batch:chat:gpt-6-luna` | 1245/1299 96% | 1245/1299 96% | 0 | 6 | 3/3 | 0 | 0 | 10/12 | 1/1 | 0 | 4.81 | 8.14 | 0.384 |
| `noconf:sdk:claude-haiku-5-5` | 1263/1299 97% | 1263/1299 97% | 0 | 12 | 2/3 | 0 | 1 | 12/12 | 1/1 | 1 | 8.77 | 12.2 | 0.907 |
| `batch:noconf:sdk:claude-haiku-5-5` | 1255/1299 97% | 1255/1299 97% | 0 | 17 | 3/3 | 0 | 0 | 11/12 | 1/1 | 2 | 5.38 | 7.9 | 0.682 |
| `s1:nimble` | 1151/1299 89% | 1072/1299 83% | 18 | 61 | 2/3 | 0 | 1 | 10/12 | 0/1 | 14 | 6.41 | 9 | 0 |
| `s1:tev1` | 1204/1299 93% | 1213/1299 93% | 14 | 0 | 2/3 | 0 | 1 | 1/12 | 0/1 | 2 | 2.57 | 3.52 | 0 |
| `s1s:tev1` | 1183/1299 91% | 1149/1299 88% | 2 | 0 | 0/3 | 0 | 3 | 0/12 | 0/1 | 8 | 1.42 | 2 | 0 |
| `s1:tev1:0.8b` | 1184/1299 91% | 549/1299 42% | 0 | 2 | 0/3 | 0 | 3 | 1/12 | 0/1 | 0 | 0.35 | 0.47 | 0 |
| `s1p:tev1:0.8b` | 1183/1299 91% | 375/1299 29% | 0 | 4 | 0/3 | 0 | 3 | 1/12 | 0/1 | 0 | 0.36 | 0.48 | 0 |
| `s1s:tev1:0.8b` | 835/1299 64% | 150/1299 12% | 0 | 0 | 0/3 | 0 | 3 | 0/12 | 0/1 | 10 | 0.26 | 0.35 | 0 |
| `s1:laya@8765` | 1183/1299 91% | 60/1299 5% | 0 | 0 | 0/3 | 0 | 3 | 0/12 | 0/1 | 0 | 1.04 | 1.38 | 0 |
| `s1p:laya@8765` | 1183/1299 91% | 46/1299 4% | 0 | 0 | 0/3 | 0 | 3 | 0/12 | 0/1 | 0 | 1.07 | 1.46 | 0 |
| `s1s:laya@8765` | 1181/1299 91% | 379/1299 29% | 0 | 2 | 0/3 | 0 | 3 | 0/12 | 0/1 | 0 | 0.21 | 0.45 | 0 |
| `py:laya-vega` | 1145/1299 88% | 3/1299 0% | 13 | 0 | 1/3 | 0 | 2 | 0/12 | 0/1 | 30 | 3.2 | 4.08 | 0 |
| `py:gliner` | 1166/1299 90% | 77/1299 6% | 6 | 0 | 0/3 | 0 | 3 | 0/12 | 0/1 | 1 | 2.68 | 3.82 | 0 |
| `py:gliner-short` | 1183/1299 91% | 91/1299 7% | 0 | 0 | 0/3 | 0 | 3 | 0/12 | 0/1 | 0 | 1.01 | 1.42 | 0 |

Mistakes by task, best F1 first. Type I: it acted on a pair where it should not have. Type II: it did not act on a pair where it should have. F1 counts a pair acted on rightly against both kinds of mistake; "F1, all" pools the three tasks.

| Judge | F1, all | Retire: F1 | Retire: type I | Retire: type II | Merge a repeat: F1 | Merge a repeat: type I | Merge a repeat: type II | Warn of a conflict: type I | Warn of a conflict: type II |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| `batch:chat:gpt-6-luna` | 0.78 | 1.00 | 0/1296 | 0/3 | 0.71 | 6/1287 | 2/12 | 0/1295 | 0/1 |
| `batch:sdk:claude-haiku-5-5` | 0.74 | 0.80 | 0/1296 | 1/3 | 0.76 | 6/1287 | 1/12 | 2/1295 | 0/1 |
| `sdk:claude-haiku-5-5` | 0.72 | 0.80 | 0/1296 | 1/3 | 0.73 | 7/1287 | 1/12 | 0/1295 | 1/1 |
| `first:decisions+sdk:claude-haiku-5-5` | 0.72 | 0.80 | 0/1296 | 1/3 | 0.73 | 7/1287 | 1/12 | 0/1295 | 1/1 |
| `noconf:sdk:claude-haiku-5-5` | 0.68 | 0.80 | 0/1296 | 1/3 | 0.67 | 12/1287 | 0/12 | 1/1295 | 0/1 |
| `chat:gpt-6-luna` | 0.67 | 0.67 | 3/1296 | 0/3 | 0.71 | 6/1287 | 2/12 | 1/1295 | 1/1 |
| `decisions` | 0.67 | 0.50 | 0/1296 | 2/3 | 0.74 | 0/1287 | 5/12 | 0/1295 | 1/1 |
| `batch:noconf:sdk:claude-haiku-5-5` | 0.60 | 1.00 | 0/1296 | 0/3 | 0.55 | 17/1287 | 1/12 | 2/1295 | 0/1 |
| `chat:gpt-5.6-luna` | 0.51 | 0.75 | 2/1296 | 0/3 | 0.46 | 8/1287 | 6/12 | 3/1295 | 0/1 |
| `chat:gpt-4.1-mini` | 0.37 | 0.40 | 1/1296 | 2/3 | 0.42 | 14/1287 | 5/12 | 4/1295 | 1/1 |
| `chat:gpt-5.4-nano` | 0.25 | 0.13 | 12/1296 | 2/3 | 0.36 | 20/1287 | 5/12 | 9/1295 | 1/1 |
| `chat:gpt-5.4-mini` | 0.20 | 0.18 | 17/1296 | 1/3 | 0.25 | 44/1287 | 4/12 | 12/1295 | 1/1 |
| `s1:nimble` | 0.20 | 0.17 | 18/1296 | 1/3 | 0.24 | 61/1287 | 2/12 | 14/1295 | 1/1 |
| `s1:tev1` | 0.17 | 0.21 | 14/1296 | 1/3 | 0.15 | 0/1287 | 11/12 | 2/1295 | 1/1 |
| `s1:tev1:0.8b` | 0.11 | 0.00 | 0/1296 | 3/3 | 0.13 | 2/1287 | 11/12 | 0/1295 | 1/1 |
| `s1p:tev1:0.8b` | 0.10 | 0.00 | 0/1296 | 3/3 | 0.12 | 4/1287 | 11/12 | 0/1295 | 1/1 |
| `py:laya-vega` | 0.03 | 0.12 | 13/1296 | 2/3 | 0.00 | 0/1287 | 12/12 | 30/1295 | 1/1 |
| `s1s:tev1` | 0.00 | 0.00 | 2/1296 | 3/3 | 0.00 | 0/1287 | 12/12 | 8/1295 | 1/1 |
| `s1s:tev1:0.8b` | 0.00 | 0.00 | 0/1296 | 3/3 | 0.00 | 0/1287 | 12/12 | 10/1295 | 1/1 |
| `s1:laya@8765` | 0.00 | 0.00 | 0/1296 | 3/3 | 0.00 | 0/1287 | 12/12 | 0/1295 | 1/1 |
| `s1p:laya@8765` | 0.00 | 0.00 | 0/1296 | 3/3 | 0.00 | 0/1287 | 12/12 | 0/1295 | 1/1 |
| `s1s:laya@8765` | 0.00 | 0.00 | 0/1296 | 3/3 | 0.00 | 2/1287 | 12/12 | 0/1295 | 1/1 |
| `py:gliner` | 0.00 | 0.00 | 6/1296 | 3/3 | 0.00 | 0/1287 | 12/12 | 1/1295 | 1/1 |
| `py:gliner-short` | 0.00 | 0.00 | 0/1296 | 3/3 | 0.00 | 0/1287 | 12/12 | 0/1295 | 1/1 |

## Balanced set

Every labelled repeat, replacement and conflict from the replayed and the constructed comparisons, 50 refinements and 150 unrelated pairs. Judges are ranked on this set, by F1.

| Pairs | same | supersedes | refines | contradicts | unrelated |
| --- | --- | --- | --- | --- | --- |
| From replayed sessions | 17 | 9 | 48 | 1 | 75 |
| Constructed | 48 | 66 | 2 | 75 | 75 |

Constructed pairs written, and how many both references judged to be what was intended:

| Intended | Written | Kept | Kept of those `chat:gpt-6.2-sol` wrote | Kept of those `sdk:claude-sonnet-5-5` wrote | Kept, same session | Kept, earlier session |
| --- | --- | --- | --- | --- | --- | --- |
| supersedes | 64 | 59/64 | 32/32 | 27/32 | 17/18 | 42/46 |
| same | 50 | 48/50 | 24/25 | 24/25 | 16/16 | 32/34 |
| contradicts | 80 | 66/80 | 33/40 | 33/40 | 10/18 | 56/62 |

Type I: the judge acted this way on a pair that is something else. Type II: the pair called for it and the judge did something else, or nothing. "F1, actions" is the mean of the three F1s. A `batch:` judge is scored with the bars the worker uses for one call a batch: a replacement or a conflict is acted on at any confidence, a repeat at 0.8.

| Judge | F1, actions | Retire: F1 | type I, of 341 | type II, of 75 | Merge a repeat: F1 | type I, of 351 | type II, of 65 | Warn of a conflict: F1 | type I, of 340 | type II, of 76 | Refinement: F1 |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| `chat:gpt-6-luna` | 0.97 | 0.97 | 1 | 3 | 0.95 | 3 | 3 | 0.99 | 0 | 1 | 0.89 |
| `batch:sdk:claude-haiku-5-5` | 0.97 | 0.95 | 1 | 6 | 0.98 | 1 | 1 | 0.98 | 2 | 1 | 0.55 |
| `batch:chat:gpt-6-luna` | 0.96 | 0.96 | 0 | 6 | 0.95 | 4 | 3 | 0.98 | 1 | 2 | 0.79 |
| `noconf:sdk:claude-haiku-5-5` | 0.96 | 0.93 | 3 | 7 | 0.96 | 5 | 1 | 0.98 | 1 | 2 | 0.77 |
| `batch:noconf:sdk:claude-haiku-5-5` | 0.95 | 0.94 | 2 | 7 | 0.93 | 5 | 4 | 0.98 | 2 | 1 | 0.74 |
| `sdk:claude-haiku-5-5` | 0.94 | 0.91 | 0 | 12 | 0.95 | 2 | 4 | 0.96 | 4 | 2 | 0.55 |
| `first:decisions+sdk:claude-haiku-5-5` | 0.94 | 0.91 | 0 | 12 | 0.95 | 2 | 4 | 0.96 | 4 | 2 | 0.55 |
| `decisions` | 0.91 | 0.91 | 0 | 13 | 0.90 | 0 | 12 | 0.93 | 4 | 6 | 0.88 |
| `chat:gpt-5.6-luna` | 0.90 | 0.88 | 16 | 3 | 0.92 | 3 | 7 | 0.90 | 0 | 14 | 0.85 |
| `chat:gpt-4.1-mini` | 0.85 | 0.79 | 7 | 21 | 0.87 | 6 | 10 | 0.88 | 6 | 12 | 0.70 |
| `s1:nimble` | 0.82 | 0.82 | 23 | 7 | 0.90 | 9 | 5 | 0.73 | 9 | 27 | 0.38 |
| `chat:gpt-5.4-nano` | 0.76 | 0.73 | 20 | 20 | 0.75 | 12 | 19 | 0.81 | 12 | 16 | 0.63 |
| `chat:gpt-5.4-mini` | 0.75 | 0.76 | 42 | 4 | 0.86 | 12 | 7 | 0.64 | 5 | 38 | 0.62 |
| `s1:tev1` | 0.65 | 0.79 | 25 | 10 | 0.65 | 0 | 34 | 0.50 | 7 | 48 | 0.42 |
| `s1:tev1:0.8b` | 0.19 | 0.03 | 0 | 74 | 0.55 | 12 | 36 | 0.00 | 0 | 76 | 0.00 |
| `py:laya-vega` | 0.05 | 0.10 | 5 | 71 | 0.00 | 0 | 65 | 0.06 | 17 | 73 | 0.00 |
| `py:gliner` | 0.04 | 0.12 | 2 | 70 | 0.00 | 0 | 65 | 0.00 | 7 | 76 | 0.00 |
| `s1:laya@8765` | 0.00 | 0.00 | 0 | 75 | 0.00 | 0 | 65 | 0.00 | 0 | 76 | 0.00 |

Not ranked, because they have not answered every comparison of the set: `s1s:tev1`, `s1p:tev1:0.8b`, `s1s:tev1:0.8b`, `s1p:laya@8765`, `s1s:laya@8765`, `py:gliner-short`.

Repeats, replacements and conflicts acted on rightly, by where the pair comes from:

| Judge | Real | Constructed | Written by `chat:gpt-6.2-sol` | Written by `sdk:claude-sonnet-5-5` | Replacements retired, same session | Replacements retired, earlier session |
| --- | --- | --- | --- | --- | --- | --- |
| `chat:gpt-6-luna` | 22/27 | 187/189 | 89/89 | 84/84 | 24/24 | 48/51 |
| `batch:sdk:claude-haiku-5-5` | 22/27 | 186/189 | 88/89 | 82/84 | 21/24 | 48/51 |
| `batch:chat:gpt-6-luna` | 20/27 | 185/189 | 88/89 | 81/84 | 21/24 | 48/51 |
| `noconf:sdk:claude-haiku-5-5` | 23/27 | 183/189 | 88/89 | 81/84 | 22/24 | 46/51 |
| `batch:noconf:sdk:claude-haiku-5-5` | 20/27 | 184/189 | 88/89 | 81/84 | 21/24 | 47/51 |
| `sdk:claude-haiku-5-5` | 20/27 | 178/189 | 86/89 | 81/84 | 22/24 | 41/51 |
| `first:decisions+sdk:claude-haiku-5-5` | 20/27 | 178/189 | 86/89 | 81/84 | 22/24 | 41/51 |
| `decisions` | 11/27 | 174/189 | 81/89 | 81/84 | 18/24 | 44/51 |
| `chat:gpt-5.6-luna` | 18/27 | 174/189 | 82/89 | 79/84 | 23/24 | 49/51 |
| `chat:gpt-4.1-mini` | 12/27 | 161/189 | 73/89 | 76/84 | 17/24 | 37/51 |
| `s1:nimble` | 19/27 | 158/189 | 68/89 | 75/84 | 22/24 | 46/51 |
| `chat:gpt-5.4-nano` | 11/27 | 150/189 | 69/89 | 71/84 | 18/24 | 37/51 |
| `chat:gpt-5.4-mini` | 18/27 | 149/189 | 65/89 | 70/84 | 22/24 | 49/51 |
| `s1:tev1` | 5/27 | 119/189 | 57/89 | 55/84 | 21/24 | 44/51 |
| `s1:tev1:0.8b` | 2/27 | 28/189 | 10/89 | 18/84 | 0/24 | 1/51 |
| `py:laya-vega` | 1/27 | 6/189 | 3/89 | 3/84 | 4/24 | 0/51 |
| `py:gliner` | 0/27 | 5/189 | 0/89 | 4/84 | 1/24 | 4/51 |
| `s1:laya@8765` | 0/27 | 0/189 | 0/89 | 0/84 | 0/24 | 0/51 |

## What a session costs

| Judge | Requests per session | Judge seconds per session | $ per session |
| --- | --- | --- | --- |
| `sdk:claude-haiku-5-5` | 5.7 | 49.2 | 0.00524 |
| `first:decisions+sdk:claude-haiku-5-5` | 5.7 | 30.7 | 0.00542 |
| `chat:gpt-6-luna` | 5.7 | 24.7 | 0.00227 |
| `decisions` | 5.7 | 2.2 | 0.00237 |
| `chat:gpt-5.4-nano` | 5.7 | 15 | 0.0035 |
| `chat:gpt-5.6-luna` | 5.7 | 46.1 | 0.00454 |
| `chat:gpt-5.4-mini` | 5.7 | 9.8 | 0.01239 |
| `chat:gpt-4.1-mini` | 5.7 | 17.5 | 0.00526 |
| `batch:sdk:claude-haiku-5-5` | 2.3 | 32.2 | 0.00404 |
| `batch:chat:gpt-6-luna` | 2.3 | 29.2 | 0.00217 |
| `noconf:sdk:claude-haiku-5-5` | 5.7 | 52.8 | 0.00518 |
| `batch:noconf:sdk:claude-haiku-5-5` | 2.3 | 32.6 | 0.00393 |
| `s1:nimble` | 5.7 | 37.7 | 0 |
| `s1:tev1` | 5.7 | 15.1 | 0 |
| `s1s:tev1` | 5.7 | 8.6 | 0 |
| `s1:tev1:0.8b` | 5.7 | 2.2 | 0 |
| `s1p:tev1:0.8b` | 5.7 | 2.3 | 0 |
| `s1s:tev1:0.8b` | 5.7 | 1.8 | 0 |
| `s1:laya@8765` | 5.7 | 5.4 | 0 |
| `s1p:laya@8765` | 5.7 | 5.7 | 0 |
| `s1s:laya@8765` | 5.7 | 2.1 | 0 |
| `py:laya-vega` | 5.7 | 18.2 | 0 |
| `py:gliner` | 5.7 | 16.1 | 0 |
| `py:gliner-short` | 5.7 | 6.1 | 0 |

## Filters, bar set on the tuning half, tested on the holdout half

| Filter | Bar | Pairs skipped | Items needing no request | Unrelated skipped | Repeats lost | Replacements lost | Conflicts lost | Refinements lost | ms per item | $ per 1,000 items |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| embed-small | 0.557 | 1061/1250 (85%) | 100/205 (49%) | 1000/1067 | 0/5 | 1/6 | none | 21/70 | 6 | 0.0007 |
| minilm | 0.588 | 1051/1250 (84%) | 94/205 (46%) | 979/1067 | 1/5 | 4/6 | none | 29/70 | 2 | 0 |
| predicate | 0.33 | 592/1250 (47%) | 12/205 (6%) | 579/1067 | 0/5 | 1/6 | none | 1/70 | 375 | 0.366 |
