# claude-mem's read-gate eval on relate-memory

2026-11-26, Claude Code 2.1.325, claude-sonnet-5-5, 3 run(s) per case and arm, eval cost $1.47.

| Case | Arm | Runs | Graders passed | Mean turns | Mean Reads | Mean memory tool calls | Mean cache write / read | Mean output | Mean cost |
| --- | --- | ---: | --- | ---: | ---: | ---: | --- | ---: | ---: |
| edits-file | relate-memory | 3 | `edited` 3/3, `old-value-gone` 3/3 | 3.0 | 0.0 | 0.0 | 5,161 / 30,623 | 442 | $0.028 |
| edits-file | no plugin | 3 | `edited` 3/3, `old-value-gone` 3/3 | 3.0 | 0.0 | 0.0 | 4,659 / 30,743 | 499 | $0.027 |
| large-file | relate-memory | 3 | `answer-minimum` 3/3, `answer-rate` 3/3, `read-used` 3/3 | 3.0 | 2.0 | 0.0 | 32,327 / 54,474 | 1,396 | $0.149 |
| large-file | no plugin | 3 | `answer-minimum` 3/3, `answer-rate` 3/3, `read-used` 3/3 | 3.0 | 2.0 | 0.0 | 30,703 / 53,836 | 1,383 | $0.142 |
| small-file | relate-memory | 3 | `answer-minimum` 3/3, `answer-rate` 3/3, `read-used` 3/3 | 2.0 | 1.0 | 0.0 | 14,512 / 19,165 | 1,382 | $0.074 |
| small-file | no plugin | 3 | `answer-minimum` 3/3, `answer-rate` 3/3, `read-used` 3/3 | 2.0 | 1.0 | 0.0 | 13,822 / 18,686 | 1,498 | $0.072 |

claude-mem's published numbers for the same questions (its README, 2026-10-06, Claude Code 2.1.291; not rerun here):

| Case / arm | Mean turns | Mean cost |
| --- | ---: | ---: |
| large-file / gate on | 7.3 | $0.077 |
| large-file / gate off | 3.0 | $0.124 |
| small-file / gate on | 2.0 | $0.073 |
| small-file / gate off | 2.7 | $0.074 |
| edits-file / gate on | 5.0 | $0.052 |

File context served by the worker during the eval: cwd/src/shipping/carrier-tariffs.ts 6 time(s), cwd/src/shipping/rate-calculator.ts 3 time(s).
