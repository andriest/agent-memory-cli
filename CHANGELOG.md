# Changelog

All notable changes to this project are documented here.
The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this
project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

## [0.7.0] - 2026-12-01

### Added

- Codex CLI support. `install` (or `--agents codex`) writes the protocol to `AGENTS.md`, project
  hooks to `.codex/hooks.json` (`SessionStart`, `Stop`, `SessionEnd`) and `memories = false` to
  `.codex/config.toml`, marked so `uninstall` removes exactly that line. Codex receives the
  session-start context as `additionalContext` (kept inline, not moved to a file), and the stop
  reminder as `decision: "block"`, the only way its `Stop` hook can continue a turn. Its
  session-start context also includes `CLAUDE.md` and `GEMINI.md`, which Codex does not read.
  Codex runs project hooks only after you trust the project and review the hooks.
- New config key `codex.disableMemories` (default `true`).
- The agent name defaults to `codex` inside Codex, even when Codex was started from a Claude Code
  terminal.

### Changed

- New repositories get all three agents by default. A repository set up earlier keeps its saved
  `agents` list; add Codex with `install --agents claude,antigravity,codex`. `install` and
  `doctor` print that command when an agent's CLI (`claude`, `agy` or `codex`) is on the PATH but
  not set up in the repository.
- Uninstalling Antigravity keeps the `AGENTS.md` protocol while Codex is still installed.

## [0.6.3] - 2026-11-30

### Changed

- Session hooks and `handoff` start fewer git processes: two instead of five to check a clean
  working tree, which makes the stop hook faster.
- Without an injected context or the CLI, the memory protocol asks agents to list the headings in
  `decisions.md` and `learnings.md` and open only the relevant entries, instead of skimming both
  files. Re-run `install` to update `AGENTS.md`/`CLAUDE.md`.

## [0.6.2] - 2026-11-14

### Changed

- The session-start context no longer repeats a passing test run in Status when the latest
  handoff already records it. Failed runs still show their output.
- The stop reminder asks for a handoff only once the user's request is finished. When the agent
  is mid-task or waiting on the user, it replies in one line instead. The hook cannot tell a
  session's last turn from the others, so the agent decides. The SessionEnd snapshot still
  flags sessions that end without a handoff.

## [0.6.1] - 2026-11-11

### Fixed

- A `#` or `##` heading in a `save` body or `handoff --notes` no longer splits the entry in two.
  Headings outside code fences are written as `###`, so counts, context, duplicate checks and
  `--session` replacement see one entry ([#1]).
- `save` reports the entry it just wrote instead of the last section in the file ([#1]).
- An unclosed code fence in a body is closed, so it can no longer hide every later entry from
  the parser.
- Titles and metadata values are kept on one line.

### Added

- `doctor` warns about sections without a date in `decisions.md`, `learnings.md` and `handoff.md`,
  which older versions could create from a heading inside a body, so they can be merged by hand.

## [0.6.0] - 2026-10-29

### Added

- `session.onStop` accepts a mode per agent, for example
  `{ "claude": "remind", "antigravity": "off" }`. Agents left out keep `"remind"`. With the
  reminder off for an agent, its sessions are still recorded in `status.md`, and a missing handoff
  is still flagged to the next session.
- `doctor` shows the stop-reminder mode for each installed agent.

## [0.5.2] - 2026-10-29

### Changed

- `context.maxChars` is now a hard limit. Truncation counts its own "truncated" note, and a section
  that no longer fits is left out with a pointer to `agent-memory read`. Previously the context
  could exceed the limit by about 15%.
- A resumed Claude Code session only gets the memory context again when the memory changed since
  it was last injected (for example, another agent wrote a handoff). After `clear` or `compact` it
  is always injected again. Changes to the local `status.md` do not count.
- A session is no longer told that it itself ended without a handoff.
- The `Stop` reminder is about half as long, with one required command (the handoff). Saving
  decisions or learnings is optional, and running tests is only suggested when `tests.command` is
  set.

### Documentation

- A "Token cost" section in the README.

## [0.5.1] - 2026-10-29

### Changed

- The Claude Code `Stop` reminder is returned as `hookSpecificOutput.additionalContext` instead
  of `decision: "block"`. Claude still continues the turn with the same loop protections, but the
  transcript labels it "Stop hook feedback" instead of "Stop hook error", and no error
  notification is shown.

### Documentation

- When the `Stop` reminder appears, and how to make it less frequent
  (`session.remindIntervalMinutes`) or turn it off (`session.onStop: "off"`).

## [0.5.0] - 2026-10-28

### Added

- `install` imports Claude Code auto memory on the first run, once. The time is recorded as
  `claude.importedAt`, so later installs never re-add entries you deleted.
- `install --per-branch` imports only the current branch's memories, and `install --skip-import`
  skips the import. The `claude.importOnInstall` setting (`auto`, `all`, `branch`, `off`) controls
  the default.
- `install` sets `"autoMemoryEnabled": false` in `.claude/settings.json`
  (`claude.disableAutoMemory`). A value the user already set is kept, and `uninstall` removes the
  setting again.
- Session-start context includes the instruction file each agent does not load by itself:
  `CLAUDE.md` for Antigravity and `GEMINI.md` for Claude Code (`context.agentInstructions`).
- Protocol rule: project instructions in `CLAUDE.md`, `AGENTS.md` and `GEMINI.md` apply to every
  agent.

### Changed

- When Antigravity is installed, `CLAUDE.md` gets an `@AGENTS.md` import instead of a second copy of
  the protocol. Claude Code skips `AGENTS.md` whenever a `CLAUDE.md` exists, unless `CLAUDE.md`
  imports it. With Claude Code alone, `CLAUDE.md` keeps its own copy of the protocol.
- `project.md` is optional. The context no longer asks for it to be filled in when the instruction
  files already describe the project, and it is not created when `project` is left out of
  `context.sections`.
- `install` ends by saying the project is ready and lists the files to commit.

## [0.4.0] - 2026-10-28

### Added

- `import claude --branch <name>|current` keeps memories about that branch or about no branch,
  skips memories that only mention other branches, and shows the reason for each one.
- Explicit markers (`only on`, `exclusively for`, or Indonesian `KHUSUS`/`hanya`, followed by a
  branch name) assign a memory to one branch even when it mentions others.
- `import claude --prune` removes earlier imports that the filters now exclude. Entries edited by
  hand are never removed.
- `branches` setting: aliases that notes use for each branch.
- Each imported entry records a content `hash`, so hand edits are detected regardless of the
  importer version. `--update` and `--prune` never touch an entry that was edited by hand.
- MIT `LICENSE` and the package `author`.

### Changed

- Imported entries take their title from the memory's description (its first clause) instead of
  the first heading in the body.

## [0.3.0] - 2026-10-28

### Added

- `import claude`: a one-way, read-only import of Claude Code auto memory
  (`~/.claude/projects/<project>/memory/`) into the shared memory.
  - Finds the directory the way Claude Code does: `autoMemoryDirectory`, `CLAUDE_CONFIG_DIR`,
    `CLAUDE_CODE_PROJECT_DIR_NAME`, then the git root (shared by all worktrees). `--from <dir>`
    sets it explicitly.
  - Maps `feedback` to `decisions.md` and `project`/`reference` to `learnings.md`. Personal `user`
    memories, anything that looks like a secret, and titles that already exist are skipped.
  - Shows the plan only, unless `--apply` is given. `--types` filters memory types, and `--json`
    prints the plan.
  - Safe to re-run: every entry carries `source: claude-memory/<file>`, and `--update` refreshes
    entries whose source memory changed.
  - `[[links]]` between memories become the linked entry's title, and headings inside a memory are
    demoted so they cannot break the file.
- Protocol rule: keep project knowledge in the shared memory, not in an agent's private memory.

## [0.2.0] - 2026-10-28

First release.

### Added

- Shared, git-tracked memory in `docs/memory/`: `project.md`, `decisions.md`, `learnings.md`,
  `handoff.md` (newest first, rotated into `archive/`), and a local `status.md`.
- CLI (`shared-memory`, `agent-memory`, `amem`): `install`, `uninstall`, `doctor`, `config`,
  `read`, `search`, `save`, `handoff`, `test`, `status`, and `hook`.
- Claude Code integration: memory protocol in `CLAUDE.md`; `SessionStart`, `Stop` and `SessionEnd`
  hooks in `.claude/settings.json`; `/memory-handoff` and `/memory-save` commands.
- Antigravity integration: memory protocol in `AGENTS.md`; `SessionStart` and `Stop` hooks in
  `.agents/hooks.json`; `/memory-handoff` and `/memory-save` workflows.
- Session automation: context injected at session start; a reminder to write a handoff when the
  session changed files (once per code state, rate limited, loop-safe); a status snapshot when the
  session ends; `handoff --session` replaces that session's entry.
- `.agent-memory.json` project configuration with validation: context sections and extra files,
  handoff rotation, session modes, test command, sensitive patterns and excluded paths.
- Secret detection on writes and redaction of captured test output.
- Safe concurrent writes (lock file and atomic writes). Merges with existing hooks and restores
  files on uninstall.
- Verified with Claude Code 2.1.312 and Antigravity CLI 1.4.9.

[Unreleased]: https://github.com/andriest/agent-memory-cli/compare/v0.7.0...HEAD
[0.7.0]: https://github.com/andriest/agent-memory-cli/compare/v0.6.3...v0.7.0
[0.6.3]: https://github.com/andriest/agent-memory-cli/compare/v0.6.2...v0.6.3
[0.6.2]: https://github.com/andriest/agent-memory-cli/compare/v0.6.1...v0.6.2
[0.6.1]: https://github.com/andriest/agent-memory-cli/compare/v0.6.0...v0.6.1
[0.6.0]: https://github.com/andriest/agent-memory-cli/compare/v0.5.2...v0.6.0
[0.5.2]: https://github.com/andriest/agent-memory-cli/compare/v0.5.1...v0.5.2
[0.5.1]: https://github.com/andriest/agent-memory-cli/compare/v0.5.0...v0.5.1
[0.5.0]: https://github.com/andriest/agent-memory-cli/compare/v0.4.0...v0.5.0
[0.4.0]: https://github.com/andriest/agent-memory-cli/compare/v0.3.0...v0.4.0
[0.3.0]: https://github.com/andriest/agent-memory-cli/compare/v0.2.0...v0.3.0
[0.2.0]: https://github.com/andriest/agent-memory-cli/releases/tag/v0.2.0
[#1]: https://github.com/andriest/agent-memory-cli/issues/1
