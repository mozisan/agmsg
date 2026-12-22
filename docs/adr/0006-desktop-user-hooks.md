# ADR 0006 — Share desktop delivery across Git worktrees

**Status** proposed for the local fork

**Date** 2026-12-22

## Context

The [desktop inbox](0005-desktop-inbox.md) used a hook file and an exact working directory per project. A linked checkout may lack that file. A command bound to the main checkout can also reject a valid hook event from a linked worktree. A user who changes worktrees throughout the day should only need to select the receiving conversation with `actas`.

## Decision

Offer `agmsg delivery desktop --global` for both clients. The optional `--type codex` or `--type claude-code` limits it to one. Merge the handlers into the current user's Codex `hooks.json` and Claude Code `settings.json`. Respect `CODEX_HOME` and `CLAUDE_CONFIG_DIR`. Leave project files and service registration alone. Require the user to review the generated commands and reopen the chats.

Record one line per enabled type in the existing ordered `run/delivery-choice` file, with `*` for the project and `desktop` for the value. Shell and daemon readers interpret this line in the same order.

- An absent choice or earlier `agmsgd` inherits desktop delivery. Earlier automatic and manual `agmsgd` choices are indistinguishable.
- Keep `off`, `monitor`, `turn` and `both`. An existing desktop project uses the user hooks while enabled. Cached project hooks stand down.
- A later project choice wins, including `agmsgd`. Refreshing user hooks keeps the marker in place.
- `agmsg delivery off --global` removes this installation's handlers and marker. This exposes the remaining choices, including previous `agmsgd` records. `agmsg delivery status --global` checks the marker and handler configuration.

Resolve the hook's working directory against Git's list of linked worktrees. Honor explicit checkout choices first. Resolve linked checkouts to the main checkout with a working directory. Separate clones and submodules remain independent. If only an attached sibling has the requested registration, `actas` adds the main path to the roster so removal of the original worktree does not strand the role. A registration alone cannot start a listener or consume messages.

An unassigned session returns before Git lookup, locking or opening the coordination database. A nondefault Codex profile can still publish its path at SessionStart. After `actas`, the next hook checks the assigned session, role record, project, profile and registration. The synchronous handoff rechecks the binding under the same lock as manual reads. Claude also verifies the role owner. The delivery and cancellation boundaries in ADR 0005 remain in force.

Register the installation's `scripts/lib/desktop-hook.sh` through `/bin/bash` for both user and project hooks. Node resolves symlinks in `process.execPath`. Recording that path previously stranded both clients when a version manager removed the old binary. The launcher resolves Node on each invocation, checks SQLite support without consuming the hook input, then uses `exec` to preserve the command's exit code. An explicit Node override is optional and authoritative. Otherwise try the daemon's recorded path, stable mise links, the host PATH and established Node installation locations. The launcher only reads the install record.

## Consequences

The hooks check and start Node even in unassigned conversations. They also run in other clients sharing those user settings. Each profile must have its own hooks. The machine-wide choice belongs to the agmsg installation and agent type, so use matching profiles when enabling, checking or removing it. The command cannot grant host trust, restart an old daemon or prove receipt. Replacing old direct Node commands requires one hook refresh and review. Subsequent Node upgrades leave the registered command unchanged.

The isolated macOS trial used the real ChatGPT.app App Server and Claude.app Code Local UI with mock models. Both sessions received mail automatically in different linked worktrees of the same repository. See the [setup and test notes](../desktop-inbox.ja.md). The repository tests cover user hooks, role changes, settings preservation and both clients' synchronous handoff. The Claude print-mode test omits background listeners. The GUI trial used the full configuration.
