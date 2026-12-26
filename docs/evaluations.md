# Early evaluations (26 December 2026)

Small-task observations made with v0.1.1. They are not benchmarks and do not generalise. None of these tools is integrated.

Same demo project and task, same models, two runs per variant. All six implementations passed 31 separately checked `parseDuration` cases.

| Run | Uncached input | Cache created | Cache read | Output | Calls | Time | Tool output Claude / Codex |
|---|---|---|---|---|---|---|---|
| A1 baseline | 13498 | 4919 | 40546 | 3250 | 2 | 32 s | 2.1 / 3.2 KB |
| A2 baseline | 14202 | 5171 | 54092 | 3458 | 2 | 34 s | 2.1 / 4.2 KB |
| B1 Context Mode 2.2.25 | 14862 | 5187 | 58258 | 3336 | 2 | 36 s | 2.1 / 6.0 KB |
| B2 Context Mode 2.2.25 | 15006 | 5197 | 58329 | 3206 | 2 | 35 s | 2.1 / 6.0 KB |
| C1 RTK 1.4.0 (reviewer) | 3433 | 4955 | 65391 | 3221 | 2 | 33 s | 2.1 / 6.1 KB |
| C2 RTK 1.4.0 (reviewer) | 14615 | 4735 | 54140 | 3046 | 2 | 34 s | 2.1 / 5.7 KB |

Review of a diff with three planted defects, one run per variant: every variant found all three.

- **Context Mode:** both CLIs could call it, but neither used it during these runs. Its code-execution tool was not tested, because it runs arbitrary code.
- **RTK:** the compacted `git diff` dropped lines, including the area with the defects, so the reviewer also requested the full diff and read more in total (20 KB against 8 KB). `rtk test` lost the failing test's name and cause.
- With two runs and about 25% variation in the baseline, small differences cannot be measured. Worth revisiting when tool output reaches tens of KB; `node examples/measure.mjs runs/<id>` reports it.
