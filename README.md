# Agent Orchestrator

[![CI](https://github.com/crispy-source/agent-orchestrator/actions/workflows/ci.yml/badge.svg)](https://github.com/crispy-source/agent-orchestrator/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)
![Node >= 24.2](https://img.shields.io/badge/node-%3E%3D24.2-339933)
![Platform: Linux](https://img.shields.io/badge/platform-linux-lightgrey)
![Runtime dependencies: 0](https://img.shields.io/badge/runtime%20dependencies-0-brightgreen)
![Status: experimental](https://img.shields.io/badge/status-experimental-orange)

**Autonomous, review-gated task execution for AI coding agents.**

Hand over a task once. An implementer agent writes the change, your tests run in a sandbox, an independent reviewer audits it read-only, and proven defects return to the implementer for at most two correction rounds. A queue runs dependent tasks unattended, in an isolated clone, with call and time budgets.

It works through official vendor CLIs signed in with your existing subscriptions. API keys are removed from the agents' environment and an API-key login is refused. See [requirements](#installation) for the supported tools.

This is an independent project. It is not affiliated with any AI vendor, nor with other projects named "agent-orchestrator".

## Contents

[Architecture](#architecture) · [Installation](#installation) · [Usage](#usage) · [Task queue](#task-queue) · [Commit policy](#commit-policy) · [Security](#security) · [Validation status](#validation-status) · [Limitations](#limitations)

## Architecture

```mermaid
flowchart LR
  T[Task] --> B[Baseline tests]
  B --> I[Implement<br/>file tools only]
  I --> R[Tests<br/>bwrap sandbox]
  R -- pass --> V[Independent review<br/>read-only]
  R -- fail --> F[Fix<br/>same implementer session]
  V -- proven defect --> F
  F --> R
  V -- no defect --> H[Ready for human]
```

A task uses 2 to 6 model calls, plus any resumes. After two correction rounds it stops as `blocked`. A finding triggers a correction only if it has severity `medium` or higher, concrete evidence, a proposed fix and a file inside the repository.

| File | Role |
|---|---|
| `src/orch.ts` | Single-task state machine, persistence, reports, CLI |
| `src/agents.ts` | Agent adapters, test sandbox, process control |
| `src/queue.ts` | Queue validation, private clone, budgets, checkpoints, reports |
| `src/gitpolicy.ts` | Commit identity, Conventional Commits, secret filter |
| `schemas/` | Structured output required from the implementer and the reviewer |

State is plain JSON on disk under `runs/`, written atomically.

## Installation

Requirements:

- Linux with [bubblewrap](https://github.com/containers/bubblewrap) (`bwrap`)
- Node.js 24.2 or newer, and Git
- Implementer: [Claude Code](https://docs.claude.com/en/docs/claude-code), logged in with a Claude subscription
- Reviewer: [Codex CLI](https://github.com/openai/codex), logged in with ChatGPT
- Optional: [GitHub CLI](https://cli.github.com/), for the commit identity check

There are no npm dependencies and no build step.

```bash
git clone https://github.com/crispy-source/agent-orchestrator.git
cd agent-orchestrator
npm test                                        # simulated agents, uses no AI quota
alias orch="node $PWD/src/orch.ts"
```

On Ubuntu 23.10 and newer, AppArmor may block the user namespaces `bwrap` needs. If the sandbox check fails, see [bubblewrap's notes](https://github.com/containers/bubblewrap#readme) or your distribution's documentation.

Before first use, check in the implementer CLI (`/usage-credits`) that you have no paid extra usage enabled. The orchestrator cannot see that account setting.

## Usage

```bash
orch run --repo ~/code/app --test "npm test" --task-file task.md
orch run --repo ~/code/app --test "npx playwright test" --image reference.png "Align the header with the reference"
orch status [id]
orch resume <id> [--answer "your answer"]
```

The repository must have no uncommitted changes. `run` leaves the result in the working tree **without committing**. The report, state and full logs are in `runs/<id>/`.

| State | Exit | What to do |
|---|---|---|
| `ready_for_human` | 0 | Read the diff and decide |
| `blocked` | 2 | Read the reason in the report. Cannot be resumed |
| `paused` | 3 | Usage limit (resume later) or a question (`--answer`) |
| `interrupted` | 130 | `resume` |
| `failed` | 1 | Fix the cause, then `resume` |

Models, reasoning effort, correction rounds and timeouts are set in [`config.json`](config.json). Change the model names to ones your plan offers.

To undo a `run`, restore selectively with `git restore <file>` and delete new files yourself. The report lists the base commit and every changed file.

## Task queue

```bash
orch queue run --repo ~/code/app queue.json
orch queue status [qid]
orch queue resume <qid> [--approve <id>] [--answer "..."] [--retry] [--max-calls N] [--max-minutes M]
```

```json
{
  "test": "npm test",
  "copy": ["node_modules"],
  "limits": { "maxCalls": 12, "maxMinutes": 60 },
  "tasks": [
    { "id": "parse", "objective": "...", "acceptance": ["..."] },
    { "id": "cli", "objective": "...", "acceptance": ["..."], "dependsOn": ["parse"],
      "requiresApproval": true, "test": "npm run test:cli", "commit": "feat(cli): add the sum command" }
  ]
}
```

- `id`, `objective` and `acceptance` are required. `test` is set once for the queue or per task.
- `limits` defaults to 6 calls per task and 120 minutes.
- Unknown keys, missing dependencies and cycles are refused before any model call.
- Tasks run one at a time, dependencies first, otherwise in file order.

### Isolation

- Agents work in a private clone, `runs/queues/<qid>/repo`, on branch `orch/<qid>`, with no remote. **Your repository is only read**, so you can keep working in it.
- The queue starts from HEAD. Uncommitted changes are **not** included, and you are warned.
- Files ignored by Git are not cloned. List the ones tests need (such as `node_modules`) in `copy`.
- The report, `runs/queues/<qid>/report.md`, gives the commands to fetch and merge the result. Nothing is fetched, merged or pushed automatically.

### Stop and resume

The queue stops at the first task that does not succeed. Finished tasks are never repeated.

| Cause | State / exit | `queue resume <qid>` with |
|---|---|---|
| Usage limit | paused / 3 | nothing, later |
| Question from the implementer | paused / 3 | `--answer "..."` |
| Task with `requiresApproval`, before it starts | paused / 3 | `--approve <id>` |
| Call or time budget exhausted | paused / 3 | `--max-calls N` or `--max-minutes M` (new total) |
| Ctrl+C | interrupted / 130 | nothing |
| Error | failed / 1 | nothing, after fixing the cause |
| Blocked task, or commit refused | blocked / 2 | `--retry`: the old attempt is kept in `git stash` in the clone |

`maxCalls` counts every call, including failed and interrupted ones. `maxMinutes` counts running time, not the pauses between resumes, and stops the agent in progress. If you edit the clone by hand, the queue refuses to commit or continue and deletes nothing.

### Examples

```bash
examples/make-demo.sh /tmp/demo-queue
orch queue run --repo /tmp/demo-queue examples/queue.json          # three dependent tasks
```

The correction loop with a controlled defect: `examples/defect-claude.sh` runs the real implementer CLI, then makes invalid input return `0`, which the smoke test does not check. This spends real quota (4 calls).

```bash
examples/make-demo.sh /tmp/demo-defect
mkdir /tmp/defect-bin && ln -s "$PWD/examples/defect-claude.sh" /tmp/defect-bin/claude
export REAL_CLAUDE="$(command -v claude)" DEFECT_MARKER=/tmp/defect-bin/planted
PATH=/tmp/defect-bin:$PATH orch queue run --repo /tmp/demo-defect examples/queue-defect.json   # stops at 2/2 calls
PATH=/tmp/defect-bin:$PATH orch queue resume <qid> --max-calls 4
```

## Commit policy

```bash
orch queue identity --repo ~/code/app       # is the Git email linked to your GitHub account? (read-only)
orch queue report [--date YYYY-MM-DD]       # tasks and commits of one day (default: today)
```

- One commit per queue task, only after tests and review succeed. The subject comes from the task's `commit` field (Conventional Commits); the default is `feat: <first line of objective>`.
- The author is `user.name` and `user.email` from your Git configuration, which is never modified. Without them the queue does not start.
- No empty commits, no amend, rebase or squash.
- `.env` files, keys, credential files, logs, temporary files, `node_modules/`, `coverage/` and token-looking text block the commit. This is a pattern-based safety net, **not** a full secret scanner.
- Commits are unsigned and hooks do not run.

## Security

| Component | Restriction |
|---|---|
| Implementer | File tools only, confined to the repository (`--restricted`); no shell, no MCP servers; project settings and hooks ignored |
| Reviewer | `--sandbox read-only`; personal config and rules ignored; a hash verifies the working tree did not change |
| Test command | `bwrap`: no network, home directory hidden (except the repository, `~/.nvm` and Playwright browsers), system and `.git` read-only |

Use it only on repositories you trust. Read [SECURITY.md](SECURITY.md) for what these restrictions do **not** cover.

## Validation status

The automated suite (33 tests) uses **simulated agents**. It covers the state machine, resume, budgets, dependencies, sandbox restrictions and the commit policy. It says nothing about model quality.

Checked with **real models** on 26 December 2026 (Claude Code 2.1.358 with `sonnet`, Codex CLI 0.180.0 with `gpt-6.2-sol`), on a small demo project:

| Scenario | Result |
|---|---|
| Single task: implement, test, review | 2 calls, 33 s |
| One-task queue with a planted defect (v0.1.2): review, budget stop, resume, fix, re-review | 4 calls, 103 s of active time |

Each is a single run, not a benchmark. More notes in [docs/evaluations.md](docs/evaluations.md).

**Direct agent vs. orchestrator** (a local v0.2.0, not yet published on `main`): on 4 small tasks, one run each, a direct single agent was 2.2x faster in total and used 3x fewer calls. On task 3 the reviewer caught 1 real bug that the tests missed, then the run ended `blocked` on edge cases. Details and limits: [docs/benchmarks.md](docs/benchmarks.md).

**Not yet validated with real models:**

- A queue with several dependent tasks
- A real usage-limit response (limits are recognised by error text)
- A question from the implementer, approval gates, `--retry`
- Interrupting and resuming, and the total duration limit
- `--image` design references
- v0.1.3 commit checkpoints (identity, subjects, secret filter)

## Limitations

- Linux only. Sequential only. One supported tool per role (see [requirements](#installation)).
- The implementer cannot run commands or install packages. Install dependencies beforehand.
- If the implementer rejects a finding without changing anything, the run stops as `blocked`.
- An unrecognised usage-limit message ends as `failed`, which can be resumed.
- Files ignored by Git do not appear in diffs, reports or hash checks.
- Submodules and Git LFS are not handled.
- After `kill -9` on the orchestrator, the agent process may keep running. Check before resuming.

## Contributing and project files

[CHANGELOG](CHANGELOG.md) · [ROADMAP](ROADMAP.md) · [SECURITY](SECURITY.md) · [LICENSE](LICENSE)

Run `npm test` before proposing a change. The tests need `bwrap` and no credentials.
