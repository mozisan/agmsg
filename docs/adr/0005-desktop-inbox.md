# ADR 0005 — Deliver the desktop inbox during a turn

**Status** proposed for the local fork

**Date** 2026-12-22

## Context

The existing daemon reserves a writer until the queue accepts a notice. A busy client can accumulate a notice per subsequent message. Reading the inbox does not invalidate those notices. See [#2294](https://github.com/fujibee/agmsg/issues/2294).

## Decision

[ADR 0006](0006-desktop-user-hooks.md) adds optional user-level hooks for use across worktrees. The per-project commands below remain available.

Keep every existing delivery mode. Offer `agmsg delivery desktop --type codex` and `agmsg delivery desktop --type claude-code` per macOS project. The mode requires Node with `node:sqlite` and SQLite storage. Review the generated hooks, restart the chat, and run `actas` in each receiver. Codex idle delivery needs this fork's running agmsgd and a compatible Codex CLI. The command does not install or start a service. To revert, reselect the previous delivery mode and restart the chat.

The active selection under `run/desktop-active.*` is written by explicit `actas`. Each synchronous hook checks it against the forward role record, registration, profile, project, and session. Claude Code must also hold the actas lock. The hook serializes display with manual inbox reads and seat record writes. Only a successful synchronous output allows the listed ids to be marked through the storage driver. A hook write is the acknowledgement boundary. It cannot establish that a model has processed the message.

`run/desktop.sqlite` stores coordination metadata per type, project, profile and session. It contains no message bodies. The daemon observes all unread messages for a desktop seat. Hooks mark the session busy and release it on Stop or Interrupt. Repeated idle observations coalesce a burst. A reservation is recorded before submitting to the Codex queue. An accepted submission stays outstanding across daemon restarts. A missing reply can be reconciled by client id and nonce. The separate daemon writer reservation continues to protect the profile.

Both the hook and daemon may retire an obsolete wake through a short-lived stdio App Server for that profile. The id, client id, thread, and complete input must match. Check again for unread mail before deleting that individual submission. A queue-triggered turn that has already started may be blocked only with matching session, turn, receipt, nonce, absent queue item and empty inbox. If origin is uncertain, let the prompt run. The implementation never queries or edits Codex's database files.

Claude Code uses one active `asyncRewake` listener per session, renewed by SessionStart and Stop. Only a fixed reminder crosses this boundary. The next synchronous hook delivers any remaining mail. In a Claude.app 19.39161.7 Local session, UserPromptSubmit ran on the wake itself and Stop delivered later arrivals. The existing daemon sees a project opt-out on its Claude channel.

For Claude Code, use [Stop additional context](https://code.claude.com/docs/en/hooks#stop-decision-control) to continue the turn. Claude Code 2.1.354 includes a blocking Stop reason in two separate content blocks of the same request, once as an error and once as feedback. Additional context carries the whole batch once. Codex continues through its existing blocking Stop response.

## Alternatives considered

- Keeping legacy delivery alone reproduces the backlog. [#2315](https://github.com/fujibee/agmsg/pull/2315) and [#2316](https://github.com/fujibee/agmsg/pull/2316) propose nonce acknowledgements and timed holds. Longer turns can outlast those holds. [#2318](https://github.com/fujibee/agmsg/pull/2318) covers Grok tool turns.
- A background hook that consumes mail can finish after the last model request. It would leave the inbox empty with no visible delivery.
- Cancelling by prompt prefix or deleting a whole queue would affect ordinary input. Direct edits to Codex storage would couple this project to its internal persistence.

## Consequences

The mode adds synchronous hook latency and requires explicit binding. [ADR 0007](0007-codex-queue-compatibility.md) replaces the original 0.179.0 restriction with checks per queue operation. List and delete are separate API calls. Editing the automatic notice during that interval is outside the tested workflow. Failure of an acknowledgement may repeat a delivery. A crash after output can lose the model handoff. Recovery from a missed Stop uses a two-hour inactivity limit. A running tool cannot be interrupted by this mechanism.

See the [Japanese setup and test notes](../desktop-inbox.ja.md), [Codex hooks](https://learn.chatgpt.com/docs/hooks) and [Claude Code hooks](https://code.claude.com/docs/en/hooks).
