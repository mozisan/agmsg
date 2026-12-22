// A short-lived stdio client in the destination profile. It never loads a
// thread, starts a turn, or opens Codex's internal databases.
import { spawn } from "node:child_process";
import { once } from "node:events";
import { isAbsolute } from "node:path";
import { createInterface } from "node:readline";
import { isDeepStrictEqual } from "node:util";
import { executableKey, queueSupport } from "./desktop-queue-schema.mjs";

// Only expose fixed diagnostics. Neither server errors nor queued user
// input should reach daemon status or the hook's output.
class QueueError extends Error {}
export function queueFailure(error) {
  return error instanceof QueueError ? error.message : "desktop_queue_unavailable";
}

const UUID = /^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i;
function content(nonce) {
  if (!UUID.test(nonce)) throw new Error("invalid_nonce");
  const text = "[agmsg-desktop:" + nonce + "] Use the new inbox context supplied by the hook. If absent, no action is needed.";
  return [{ type: "text", text, text_elements: [] }];
}

export function isWakePrompt(wake, prompt) {
  return prompt === content(wake.nonce)[0].text;
}

async function withQueue(s, options, operation, fn) {
  const { executable, signal, env = process.env, onChildStart } = options;
  if (!isAbsolute(executable) || !UUID.test(s.sid) || signal?.aborted ||
      (env.CODEX_SQLITE_HOME && env.CODEX_SQLITE_HOME !== s.profile)) throw new Error("unsafe_target");
  const support = await queueSupport(options);
  if (!support.list || (operation === "add" && !support.add)) throw new QueueError(support.reason);
  signal?.throwIfAborted();
  const child = spawn(executable, ["app-server"], {
    env: { ...env, CODEX_HOME: s.profile }, stdio: ["pipe", "pipe", "ignore"], detached: true,
  });
  const kill = () => {
    if (child.pid && child.exitCode === null && !child.signalCode) {
      try { process.kill(-child.pid, "SIGKILL"); } catch { child.kill("SIGKILL"); }
    }
    child.stdin.destroy();
    child.stdout.destroy();
  };
  const timer = setTimeout(kill, 3000);
  signal?.addEventListener("abort", kill, { once: true });
  child.stdin.on("error", kill);
  const closed = new Promise(resolve => child.once("close", resolve));
  const lines = createInterface({ input: child.stdout });
  const reader = lines[Symbol.asyncIterator]();
  let seq = 0;
  const write = data => child.stdin.write(JSON.stringify(data) + "\n");
  async function request(method, params) {
    if (signal?.aborted) throw new Error("stopped");
    const id = ++seq;
    write({ method, params, id });
    for (;;) {
      const { value, done } = await reader.next();
      if (done) throw new Error("closed");
      const reply = JSON.parse(value);
      if (reply.id !== id || reply.method) continue;
      if (reply.error || !reply.result) throw new Error("rejected");
      return reply.result;
    }
  }
  try {
    await once(child, "spawn");
    onChildStart?.(child.pid);
    const init = await request("initialize", {
      clientInfo: { name: "agmsg_desktop", version: "1" }, capabilities: { experimentalApi: true },
    });
    if (init.codexHome !== s.profile) throw new QueueError("desktop_queue_profile_mismatch");
    if (typeof init.userAgent !== "string" || !init.userAgent || executableKey(executable) !== support.key) {
      throw new QueueError("desktop_queue_unavailable");
    }
    write({ method: "initialized" });
    return await fn(async (op, args) => {
      try {
        return await request("thread/queue/" + op, { threadId: s.sid, ...args });
      } catch {
        throw new QueueError("desktop_queue_" + op + "_failed");
      }
    }, support);
  } finally {
    child.stdin.end();
    await closed;
    clearTimeout(timer);
    signal?.removeEventListener("abort", kill);
    lines.close();
  }
}

// A missing cursor or an unfamiliar item must never be mistaken for an
// empty queue. Use the same read-only preflight before the first mutation.
async function listQueue(call, thread) {
  const { data, nextCursor } = await call("list", { limit: 100 });
  if (!Array.isArray(data) || nextCursor !== null || data.length > 100 ||
      data.some(item => !item || typeof item.id !== "string" || !item.id ||
        typeof item.clientUserMessageId !== "string" || !item.clientUserMessageId ||
        !Array.isArray(item.input) || (item.threadId != null && item.threadId !== thread)) ||
      new Set(data.map(item => item.id)).size !== data.length) {
    throw new QueueError("desktop_queue_list_invalid");
  }
  return data;
}

function matches(item, wake) {
  return typeof item?.id === "string" && UUID.test(item.id) && (!wake.id || item.id === wake.id) &&
    item.clientUserMessageId === wake.client && item.responsesapiClientMetadata == null &&
    isDeepStrictEqual(item.input, content(wake.nonce));
}

export async function addWake(s, wake, options) {
  let submitted = false;
  try {
    return await withQueue(s, options, "add", async call => {
      const data = await listQueue(call, s.sid);
      if (data.some(item => item.clientUserMessageId === wake.client)) {
        throw new QueueError("desktop_queue_list_invalid");
      }
      if (!options.stillNeeded()) return { kind: "failed", started: false, reason: "desktop_withdrawn" };
      submitted = true;
      const { queuedSubmission } = await call("add", { input: content(wake.nonce), clientUserMessageId: wake.client });
      if (!matches(queuedSubmission, wake) ||
          (queuedSubmission.threadId != null && queuedSubmission.threadId !== s.sid) ||
          data.some(item => item.id === queuedSubmission.id)) throw new QueueError("desktop_queue_add_unconfirmed");
      return { kind: "queued", queueItemId: queuedSubmission.id };
    });
  } catch (error) {
    return { kind: "failed", started: submitted, reason: queueFailure(error) };
  }
}

export async function inspectWake(s, wake, options) {
  if (!UUID.test(wake.client) || !UUID.test(wake.nonce) || (wake.id && !UUID.test(wake.id))) return "unknown";
  return withQueue(s, options, "inspect", async (call, support) => {
    const data = await listQueue(call, s.sid);
    const matchesKey = data.filter(q => q.id === wake.id || q.clientUserMessageId === wake.client);
    if (!matchesKey.length) return "absent";
    if (matchesKey.length !== 1 || !UUID.test(matchesKey[0].id)) throw new QueueError("desktop_queue_list_invalid");
    if (!matches(matchesKey[0], wake)) return "changed";
    const item = matchesKey[0];
    // Recheck ownership and unread after the round trip. The API has no
    // conditional delete. An edit between list and delete cannot be ruled out.
    if (!support.delete || !options.cancel()) return "present";
    const reply = await call("delete", { queuedSubmissionId: item.id });
    if (reply.deleted !== true || (await listQueue(call, s.sid)).some(entry =>
      entry.id === item.id || entry.clientUserMessageId === wake.client)) {
      throw new QueueError("desktop_queue_delete_unconfirmed");
    }
    return "cancelled";
  });
}
