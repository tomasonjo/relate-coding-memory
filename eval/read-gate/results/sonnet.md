# claude-mem's read-gate eval on relate-memory

2026-12-02, Claude Code 2.1.334, claude-sonnet-5-5, 3 run(s) per case and arm, eval cost $1.48.

| Case | Arm | Runs | Graders passed | Mean turns | Mean Reads | Mean memory tool calls | Mean cache write / read | Mean output | Mean cost |
| --- | --- | ---: | --- | ---: | ---: | ---: | --- | ---: | ---: |
| edits-file | relate-memory | 3 | `edited` 3/3, `old-value-gone` 3/3 | 3.0 | 0.0 | 0.0 | 5,027 / 33,659 | 498 | $0.028 |
| edits-file | no plugin | 3 | `edited` 3/3, `old-value-gone` 3/3 | 3.0 | 0.0 | 0.0 | 4,525 / 31,534 | 474 | $0.026 |
| large-file | relate-memory | 3 | `answer-minimum` 3/3, `answer-rate` 3/3, `read-used` 3/3 | 3.7 | 2.0 | 0.7 | 32,326 / 57,655 | 1,402 | $0.149 |
| large-file | no plugin | 3 | `answer-minimum` 3/3, `answer-rate` 3/3, `read-used` 3/3 | 3.0 | 2.0 | 0.0 | 30,914 / 54,831 | 1,400 | $0.143 |
| small-file | relate-memory | 3 | `answer-minimum` 3/3, `answer-rate` 3/3, `read-used` 3/3 | 2.7 | 1.0 | 0.7 | 14,971 / 20,696 | 1,372 | $0.076 |
| small-file | no plugin | 3 | `answer-minimum` 3/3, `answer-rate` 3/3, `read-used` 3/3 | 2.0 | 1.0 | 0.0 | 13,888 / 19,325 | 1,508 | $0.073 |

claude-mem's published numbers for the same questions (its README, 2026-10-06, Claude Code 2.1.291; not rerun here):

| Case / arm | Mean turns | Mean cost |
| --- | ---: | ---: |
| large-file / gate on | 7.3 | $0.077 |
| large-file / gate off | 3.0 | $0.124 |
| small-file / gate on | 2.0 | $0.073 |
| small-file / gate off | 2.7 | $0.074 |
| edits-file / gate on | 5.0 | $0.052 |

File context served by the worker during the eval: cwd/src/shipping/carrier-tariffs.ts 6 time(s), cwd/src/shipping/rate-calculator.ts 3 time(s).
