# Benchmarks: Direct Agent vs. Agent Orchestrator

A small comparison to see where review-gated orchestration helps and where it only costs time and quota. **What was tested: 4 small tasks, one run each.** This is not a benchmark of general quality.

## Setup

- **Orchestrator version:** a local v0.2.0 (commit `ae69ac4` of `feat/v0.2.0` **plus uncommitted changes**), which is **not yet published on `main`**. These runs therefore cannot be reproduced exactly. Standard pipeline, no profile.
- **Models:** A = Claude Code 2.1.358, `sonnet`, medium. B = same implementer, plus `gpt-6.2-sol` (medium) as reviewer
- **Same prompt and same starting commit** for both. Task 3: a new, minimal TypeScript project
- **Time cap per task:** 15 minutes
- **Runs:** 1 run each, 31 December 2026
- **Scoring:** fixed before the runs, written by the assistant that ran the comparison (Claude), which is also the model family of agent A. Task 3: 14 hidden assertions

## Results

| # | Task | Type | Direct (A): Pass? | Direct (A): Time / Calls / Human fixes | Orchestrator (B): Pass? | Orchestrator (B): Time / Calls / Human fixes | Extra files touched? (A / B) | Defect caught by reviewer? |
| - | --- | --- | --- | --- | --- | --- | --- | --- |
| 1 | Safe URL validation + tests | Objective | Yes (24/24) | 31 s / 1 session / 0 | Yes (24/24) | 51 s / 2 / 0 | No / No | No (0 findings) |
| 2 | Invalid JSON / empty input | Objective | not run | | not run | | | |
| 3 | Commit trailer check + 6 tests | Objective | Yes (14/14) | 17 s / 1 session / 0 | Code 14/14, but the run ended `blocked` | 115 s / 6 / 0 | No / No | Yes |
| 4 | Split a long UI component | Objective | Yes (322 e2e passed, 4 skipped) | 54 s / 1 session / 0 | Yes (322 passed, 4 skipped) | 66 s / 2 / 0 | No / No | No (0 findings) |
| 5 | Unit tests for existing function | Objective | Yes (3 of 12 mutants killed) | 21 s / 1 session / 0 | Yes (3 of 12 mutants killed) | 42 s / 2 / 0 | No / No | No (0 findings) |
| 6 | Small UI tweak | Subjective (UI) | not run | | not run | | | |

## Task 3: edge cases checked afterwards

Run against both solutions after the fact. None of these is in the 14 hidden assertions. Six come from B's reviewer and one (the wrapped sentence) was added by us after A mentioned that risk, so they are not a neutral sample. On the six reviewer cases, A and B each get 3 wrong.

The 14 assertions only mentioned "generated with" in the middle of a line, so they missed prose lines that start with it.

| Message line | Expected | A | B |
| --- | --- | --- | --- |
| "Generated with X, the sample fixtures reproduce..." | accept | wrong | ok |
| "Generated with X by mistake." | accept | wrong | ok |
| "Generated with X yesterday." | accept | wrong | wrong |
| Wrapped sentence starting a line with "generated with" | accept | wrong | ok |
| Two linked tools | reject | ok | ok |
| "Generated with AI by Zapier" | reject | ok | wrong |
| Compound emoji before "Generated with" | reject | ok | wrong |

## Tasks 1, 4 and 5

- **Setup:** copies of a React + TypeScript app (`9a80807`), same prompt for A and B. Project check for both: type check plus `node --test`. "Extra files" means unrelated files; new helper and test files that the task needs are not counted.
- **Task 1:** starting point had the protection removed. Both solutions use the same case-sensitive check, so `HTTPS://` is shown as plain text.
- **Task 4:** this row is a rerun, because the copies from the first run were lost before the browser tests finished. First run: A 59 s, B 81 s and 3 calls (its first attempt failed the type check and was fixed automatically).
- **Task 5:** 12 deliberate defects were written before the runs; both test sets caught the same 3.
- **Task 4, readability:** the original function had 146 lines. The longest part left is 84 lines in A and 122 lines in B.

## Conclusion (tasks 1, 3, 4, 5)

- **Where the orchestrator helped:** task 3 only. Its first review found a real false rejection (an ordinary sentence starting with "Generated with") that the 14 assertions missed and A also had. The findings that left the run `blocked` were narrow edge cases, two of which A already handled.
- **Where it was not worth it:** tasks 1, 4 and 5 had the same measured result as the direct agent, with 2 model calls instead of 1 and 1.2 to 2 times the time.
- **Decision for now:** use the direct agent for small, well-defined tasks. This says nothing about large or multi-step tasks, which were not tested.

## Limitations

- Four tasks, one scored run each, all small (under 2 minutes).
- Task 3 has no single right answer for what counts as a signature line.
- Results depend on prompt clarity, model versions and test quality.
