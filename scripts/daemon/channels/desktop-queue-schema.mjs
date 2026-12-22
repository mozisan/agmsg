// Check the protocol exported by the same executable that will handle mail.
// Never add or remove a submission to discover what a client supports.
import { execFile } from "node:child_process";
import { lstatSync, readFileSync, realpathSync, statSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join } from "node:path";
import { promisify } from "node:util";

const run = promisify(execFile);
const ref = (field, name) => field?.$ref === "#/definitions/" + name;
const strings = (schema, keys) => keys.every(k => schema?.properties?.[k]?.type === "string");
const arrayOf = (field, name) => field?.type === "array" && ref(field.items, name);
const nullable = (field, type) => Array.isArray(field?.type) &&
  field.type.length === 2 && field.type.includes(type) && field.type.includes("null");
const literal = (field, value) => field?.type === "string" && Array.isArray(field.enum) &&
  field.enum.length === 1 && field.enum[0] === value;

// Requests must accept all fields we send, with no new mandatory arguments.
// Responses may gain fields, but the ones used as receipts must be guaranteed.
function shape(schema, required, optional) {
  return schema?.type === "object" && Array.isArray(schema.required) &&
    required.every(k => schema.required.includes(k) && schema.properties?.[k]) &&
    (!optional || schema.required.every(k => required.includes(k) || optional.includes(k)));
}

export function queueCapabilities(defs) {
  function params(op, name, required, optional = []) {
    const requests = defs?.ClientRequest?.oneOf;
    if (!Array.isArray(requests)) return;
    const methods = requests.filter(r => literal(r?.properties?.method, "thread/queue/" + op));
    const method = methods[0];
    if (methods.length !== 1 || !shape(method, ["method", "id", "params"], []) ||
        !ref(method.properties.params, name)) return;
    const p = defs[name];
    if (shape(p, required, optional)) return p;
  }
  const item = defs?.QueuedSubmission;
  const receipt = shape(item, ["id", "clientUserMessageId", "input"]) &&
    strings(item, ["id", "clientUserMessageId"]) && arrayOf(item.properties.input, "UserInput");
  const text = defs?.UserInput?.oneOf;
  const acceptsText = Array.isArray(text) && text.some(v =>
    shape(v, ["type", "text"], ["text_elements"]) && strings(v, ["text"]) &&
    literal(v.properties.type, "text") && v.properties.text_elements?.type === "array");
  const list = params("list", "ThreadQueueListParams", ["threadId"], ["limit"]);
  const limit = list?.properties.limit;
  const page = defs?.ThreadQueueListResponse;
  const add = params("add", "ThreadQueueAddParams", ["threadId", "clientUserMessageId", "input"]);
  const added = defs?.ThreadQueueAddResponse;
  const del = params("delete", "ThreadQueueDeleteParams", ["threadId", "queuedSubmissionId"]);
  const deleted = defs?.ThreadQueueDeleteResponse;
  return {
    list: receipt && strings(list, ["threadId"]) && (limit?.type === "integer" || nullable(limit, "integer")) &&
      shape(page, ["data"]) && arrayOf(page.properties.data, "QueuedSubmission") &&
      nullable(page.properties.nextCursor, "string"),
    add: receipt && acceptsText && strings(add, ["threadId", "clientUserMessageId"]) &&
      arrayOf(add.properties.input, "UserInput") && shape(added, ["queuedSubmission"]) &&
      ref(added.properties.queuedSubmission, "QueuedSubmission"),
    delete: strings(del, ["threadId", "queuedSubmissionId"]) &&
      shape(deleted, ["deleted"]) && deleted.properties.deleted.type === "boolean",
  };
}

function stamp(path) {
  const { dev, ino, size, mtimeNs, ctimeNs } = statSync(path, { bigint: true });
  return [dev, ino, size, mtimeNs, ctimeNs].join(":");
}

// ChatGPT.app keeps a small shell launcher in bin/. Observe replacement of
// the actual binary too, even if the launcher did not change.
export function executableKey(executable) {
  if (!isAbsolute(executable)) throw new Error("invalid_executable");
  const path = realpathSync(executable);
  const key = path + ":" + stamp(path);
  if (!path.endsWith("/codex-cli/bin/codex")) return key;
  try { return key + ":" + stamp(join(dirname(path), "../CodexCLI.app/Contents/MacOS/codex")); }
  catch (error) {
    if (error.code !== "ENOENT") throw error;
    return key; // A different bundle layout can still export a usable API.
  }
}

async function probe(executable, env, signal) {
  const dir = await mkdtemp(join(tmpdir(), "agmsg-queue-"));
  try {
    const command = run(executable, ["app-server", "generate-json-schema", "--experimental", "--out", dir], {
      cwd: dir, env: { ...env, CODEX_HOME: dir, CODEX_SQLITE_HOME: dir },
      signal, timeout: 3000, killSignal: "SIGKILL", maxBuffer: 64 * 1024,
    });
    command.child.stdin?.end();
    await command;
    const path = join(dir, "codex_app_server_protocol.v2.schemas.json");
    const file = lstatSync(path);
    if (!file.isFile() || file.size > 8 * 1024 * 1024) throw new Error("invalid_schema");
    return queueCapabilities(JSON.parse(readFileSync(path, "utf8")).definitions);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

// The daemon polls frequently. Keep one process-local result, with a bounded
// lifetime for shims and a shorter retry interval after probe failures.
let cached;
export async function queueSupport({ executable, env = process.env, signal }) {
  let key, support;
  try {
    signal?.throwIfAborted();
    key = executableKey(executable);
    if (key === cached?.support.key && Date.now() < cached.expires) return cached.support;
    const caps = await probe(executable, env, signal);
    if (key !== executableKey(executable)) throw new Error("executable_changed");
    const missing = ["list", "add", "delete"].find(op => !caps[op]);
    support = { ...caps, key, reason: missing ? "desktop_queue_" + missing + "_unsupported" : "" };
  } catch {
    signal?.throwIfAborted();
    support = { list: false, add: false, delete: false, key, reason: "desktop_queue_schema_unavailable" };
  }
  cached = { support, expires: Date.now() + (support.reason ? 30_000 : 300_000) };
  return support;
}
