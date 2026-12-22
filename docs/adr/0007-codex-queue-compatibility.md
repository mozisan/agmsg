# ADR 0007 — Check Codex queue compatibility per operation

**Status** proposed for the local fork

**Date** 2026-12-22

## Context

The original [desktop inbox](0005-desktop-inbox.md) accepted only the Codex CLI build used in its macOS trial. ChatGPT.app can replace its bundled executable at the same path. A version change alone previously disabled every queue operation. The queue methods are experimental and can change independently.

## Decision

Keep compatibility checks in agmsg. Installers supply the executable path. Read the v2 definitions exported by that executable with `app-server generate-json-schema --experimental` in a private temporary directory. Check the declared methods, parameters, required fields and response shapes used by agmsg. Cache the result only in memory, invalidate it when the executable or known app bundle binary changes, and bound its lifetime for launchers that delegate to another program.

Use a short-lived App Server in the selected profile. Verify the profile and read a complete queue page before adding or deleting anything. A missing or ambiguous list cannot prove that a submission is gone. Check the client id, submission id and full input before cancellation. Confirm deletion with a second list. Preserve an uncertain receipt for reconciliation across restarts.

| Operations available | Behavior |
| --- | --- |
| List, add and delete | Wake an idle chat and retire obsolete reservations. |
| List and add | Continue to wake. Leave an obsolete item in place. The prompt hook may still recognize a dequeued wake with the existing independent evidence. |
| List and delete | Reconcile earlier reservations. Skip new submissions. |
| No reliable list | Skip all queue mutations and any prompt suppression relying on the list. |

## Consequences

Schema generation adds work on a cold probe. The daemon reports failures and partial support through its existing seat status. Active hooks, manual inbox reads, Claude Code and legacy notification delivery remain independent of this probe. A future schema layout or protocol change may require an adapter. Neither a schema nor a version number guarantees unchanged server behavior. No synthetic writes are made to a user's queue to discover capabilities.
