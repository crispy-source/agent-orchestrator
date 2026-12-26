# Roadmap

Intentions, not commitments, in rough order.

1. **Validation with real models:** multi-task queue, real usage limits, interrupt and resume, questions and approvals, design references.
2. **English CLI output, reports and agent summaries.**
3. **Additional agent providers,** each once its authentication, sandboxing and limits have been checked.
4. **Scheduled resume** through a `systemd` timer calling `orch queue resume`, rather than a built-in scheduler.
5. **Parallel execution in Git worktrees,** only if independent tasks justify it.

Not planned: a web dashboard, automatic push, merge or release, or paid API fallback.
