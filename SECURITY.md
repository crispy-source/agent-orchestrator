# Security Policy

## Reporting a vulnerability

Please use GitHub's private reporting: **Security → Report a vulnerability** on this repository. Do not open a public issue for a vulnerability. Include the version, steps to reproduce and the impact. This is a personal project: there is no guaranteed response time.

Only the latest release is supported.

## Threat model

The orchestrator limits what model-driven agents can do on your machine. It is meant for **repositories you trust**. It is not a boundary against a hostile repository or a malicious user of the machine.

What it enforces is listed in the [README](README.md#security). What it does **not** cover:

- **Test sandbox reads.** The filesystem outside your home directory is visible read-only (for example `/etc`, `/opt`, mounted drives). Do not keep secrets there.
- **Test sandbox writes.** Model-written code can modify anything inside the repository it runs in. No seccomp filter and no CPU or memory limits are applied, only a timeout.
- **Reviewer reads.** The reviewer's read-only sandbox prevents writes, not reading files outside the repository. Files it reads are sent to the provider.
- **Prompt injection.** Text in the repository can influence both agents. Restrictions reduce the impact but do not remove it. Read the diff before merging.
- **Host Git.** The orchestrator runs `git` outside the sandbox on the target repository, which honours that repository's local Git configuration.
- **Secret filter.** It matches a few file names and token formats. It will miss secrets and is no substitute for a scanner.
- **Run data.** `runs/` holds prompts, diffs, model output and test logs in plain text. It is ignored by Git; do not publish it.
- **Third parties.** Code and context are processed by the providers of the agent CLIs under your account's terms. You are responsible for complying with those terms.
