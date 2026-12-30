# Changelog

This project follows [Semantic Versioning](https://semver.org/). Before 1.0, minor behaviour changes may appear in any release.

## [0.1.4] - 2026-12-30

### Changed
- CLI messages, reports and the language the agents are asked to write in are now English.

## [0.1.3] - 2026-12-26

### Added
- Commit policy for queue checkpoints: configured Git identity, Conventional Commits subjects (`commit` task field), no empty commits.
- Filter that blocks likely secrets and temporary files from being committed.
- `queue identity` and `queue report` commands.
- English documentation, security policy, roadmap, MIT license and CI with simulated agents.

### Changed
- Declared Node.js requirement is now 24.2 or newer (needed since 0.1.2).

## [0.1.2] - 2026-12-26

### Added
- Sequential task queue with dependencies, approval gates, call and duration budgets, stop and resume, and a consolidated report.
- Isolated private clone with one local checkpoint commit per finished task.

## [0.1.1] - 2026-12-26

### Added
- Single-task loop: implementation, tests in a `bwrap` sandbox, independent read-only review, at most two correction rounds.
- Persistent state, resume, reports, usage-limit pause.
