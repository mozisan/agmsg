// The daemon and the hook share one outstanding reservation per chat.
// Only the daemon adds one. Both can retire it after a fresh check.
import { randomUUID } from "node:crypto";
import { closeSync, fstatSync, openSync, readSync, realpathSync } from "node:fs";
import { join, basename, sep } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { changeSession, hasUnread, idle, ready, selection } from "./desktop.mjs";
import { inspectWake, isWakePrompt, queueFailure } from "./desktop-queue.mjs";

// The prompt hook doesn't receive a client message id. Read just a bounded
// tail of this thread's own rollout, never a guessed or newest transcript.
function queuedTurn(s, input) {
  let fd;
  try {
    const path = realpathSync(input.transcript_path);
    if (!path.startsWith(join(s.profile, "sessions") + sep) || !basename(path).endsWith("-" + s.sid + ".jsonl")) return false;
    fd = openSync(path, "r");
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.uid !== process.getuid()) return false;
    const data = Buffer.alloc(Math.min(stat.size, 512 * 1024));
    if (readSync(fd, data, 0, data.length, stat.size - data.length) !== data.length) return false;
    const lines = data.toString().split("\n");
    if (data.length < stat.size) lines.shift();
    for (const line of lines.reverse()) {
      if (!line.includes('"task_started"')) continue;
      const item = JSON.parse(line);
      if (item.type !== "event_msg" || item.payload?.type !== "task_started") continue;
      const attr = item.payload.turn_attribution;
      return item.payload.turn_id === input.turn_id && attr?.turn_id === input.turn_id && attr.turn_trigger === "queue";
    }
  } catch { return false; }
  finally { if (fd !== undefined) closeSync(fd); }
  return false;
}

function currentSeat(s, seat) {
  return selection(s)?.find(pair => JSON.stringify([pair.team, pair.agent]) === seat);
}

export function admitWake(s, seat, unread, nonce, now) {
  return changeSession(s, state => {
    if (!currentSeat(s, seat)) return { reason: "desktop_unbound" };
    if (state.wake) return { reason: "desktop_outstanding", outstanding: state.wake };
    if (!ready(state, unread, now)) return { reason: "desktop_" + (state.phase ?? "hooks_missing") };
    state.wake = { seat, nonce, client: randomUUID(), at: now };
    delete state.since;
    return { booking: state.wake };
  });
}

export function stillNeeded(s, wake, storageDir, now) {
  return changeSession(s, state => {
    if (state.wake?.nonce !== wake.nonce || !idle(state, now)) return false;
    const seat = currentSeat(s, wake.seat);
    return !!seat && hasUnread(s, seat, storageDir);
  });
}

export function finishWake(s, wake, result) {
  changeSession(s, state => {
    if (state.wake?.nonce !== wake.nonce) return;
    if (result.started === false) delete state.wake;
    else if (result.kind === "queued") state.wake.id = result.queueItemId;
  });
}

// Reconcile even after a restart or a missing add response. A new unread
// message may reuse a pending wake. A newer booking always has a new nonce.
export async function reconcile(s, wake, options, input) {
  const matchingPrompt = input && isWakePrompt(wake, input.prompt);
  let result;
  try {
    result = await inspectWake(s, wake, {
      ...options,
      cancel: () => changeSession(s, state => {
        if (state.wake?.nonce !== wake.nonce) return false;
        const seat = currentSeat(s, wake.seat);
        return !seat || !hasUnread(s, seat, options.storageDir);
      }),
    });
  } catch (error) {
    options.onIssue?.(queueFailure(error));
    return false;
  }
  return changeSession(s, state => {
    if (state.wake?.nonce !== wake.nonce) return false;
    const age = options.now - wake.at;
    if (result === "cancelled" || result === "changed") delete state.wake;
    if (result !== "absent") return false;
    // There is a short period between dequeue and UserPromptSubmit. Never
    // retry an uncertain add in that window, or discard the hook's receipt.
    if (matchingPrompt || age > 30_000 || age < 0) delete state.wake;
    if (!matchingPrompt || options.delivered || !wake.id || state.turn !== input.turn_id ||
        !queuedTurn(s, input) || selection(s)?.some(seat => hasUnread(s, seat))) return false;
    state.phase = "idle"; // A blocked prompt has no Stop callback.
    return true;
  });
}

export async function afterHook(s, input, wake, delivered) {
  if (!wake) return false;
  // A command path comes only from the local agmsg install, never a hook
  // payload, role record or message. No daemon process is required here.
  const db = new DatabaseSync(join(s.run, "install.db"), { readOnly: true, allowExtension: false });
  let executable;
  try { executable = db.prepare("SELECT codex_path FROM meta").get()?.codex_path; }
  finally { db.close(); }
  if (!executable) return false;
  return reconcile(s, wake, { executable, delivered, now: Date.now() },
    input.hook_event_name === "UserPromptSubmit" ? input : undefined);
}
