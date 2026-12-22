// agmsg delivery desktop|status|off --global. The caller holds the shared
// run-directory lock for changes. Validate every file before replacing any.
import { chmodSync, lstatSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { dirname, isAbsolute, join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { homedir } from "node:os";
import { fileURLToPath } from "node:url";
import { readStorageDriver } from "./codex-queue-store.mjs";

const root = fileURLToPath(new URL("../../..", import.meta.url));
const launcher = join(root, "scripts/lib/desktop-hook.sh");
const oldHook = join(root, "scripts/daemon/channels/desktop-hook.mjs");
const paths = {
  codex: join(process.env.CODEX_HOME || join(homedir(), ".codex"), "hooks.json"),
  "claude-code": join(process.env.CLAUDE_CONFIG_DIR || join(homedir(), ".claude"), "settings.json"),
};
const events = ["SessionStart", "UserPromptSubmit", "PreToolUse", "PostToolUse", "Stop", "Interrupt", "SessionEnd"];
const quote = value => "'" + value.replaceAll("'", "'\\''") + "'";
const object = value => value && typeof value === "object" && !Array.isArray(value);

function config(text, type, enable) {
  const doc = JSON.parse(text ?? "{}");
  if (!object(doc) || (doc.hooks !== undefined && !object(doc.hooks))) throw new Error("expected a JSON settings object");
  const original = structuredClone(doc);
  const hooks = doc.hooks ?? {};
  for (const name of events) {
    const groups = Object.hasOwn(hooks, name) ? hooks[name] : [];
    if (!Array.isArray(groups) || groups.some(g => !Array.isArray(g?.hooks))) throw new Error("invalid hooks." + name);
    const args = " " + type + " --global " + name;
    const command = "/bin/bash " + quote(launcher) + args;
    // Recognize only this installation's old direct Node commands, even
    // after that version of Node is gone. Refresh and off both remove them.
    const suffix = " --no-warnings " + quote(oldHook) + args;
    const own = h => h?.type === "command" && typeof h.command === "string" &&
      (h.command === command || h.command === command + " listen" ||
        [suffix, suffix + " listen"].some(end => h.command.endsWith(end) &&
          /^'\/(?:[^']|'\\'')*'$/.test(h.command.slice(0, -end.length))));
    // Keep unrelated members of a mixed group, including their matcher.
    const next = groups.flatMap(g => {
      if (!g.hooks.some(own)) return [g];
      const keep = g.hooks.filter(h => !own(h));
      return keep.length ? [{ ...g, hooks: keep }] : [];
    });
    if (enable) {
      const handler = { type: "command", command };
      if (type === "codex" && ["UserPromptSubmit","PreToolUse","PostToolUse"].includes(name)) {
        handler.additionalContextLimit = 8192;
      }
      next.push({ matcher: "", hooks: [handler] });
      if (type === "claude-code" && ["SessionStart", "Stop"].includes(name)) {
        next.push({ matcher: "", hooks: [{ type: "command", command: command + " listen",
          async: true, asyncRewake: true, timeout: 86400 }] });
      }
    }
    if (next.length) hooks[name] = next;
    else if (groups.length) delete hooks[name];
  }
  if (Object.keys(hooks).length) doc.hooks = hooks;
  else if (doc.hooks && Object.keys(original.hooks).length) delete doc.hooks;
  if (isDeepStrictEqual(doc, original)) return text;
  return JSON.stringify(doc, null, 2) + "\n";
}

function read(path) {
  if (!isAbsolute(path)) throw new Error("expected an absolute settings path");
  let stat;
  try { stat = lstatSync(path); }
  catch (error) { if (error.code === "ENOENT") return { path, mode: 0o600 }; throw error; }
  if (!stat.isFile()) throw new Error("expected a regular file at " + path);
  return { path, mode: stat.mode & 0o777, text: readFileSync(path, "utf8") };
}

function replace(file, text) {
  if (text === undefined) return unlinkSync(file.path);
  mkdirSync(dirname(file.path), { recursive: true, mode: 0o700 });
  const tmp = file.path + ".agmsg-" + randomUUID();
  try {
    writeFileSync(tmp, text, { flag: "wx", mode: 0o600 });
    chmodSync(tmp, file.mode);
    renameSync(tmp, file.path);
  } finally { try { unlinkSync(tmp); } catch (e) { if (e.code !== "ENOENT") throw e; } }
}

function main(action, type) {
  if (!["desktop", "off", "status"].includes(action) || (type && !Object.hasOwn(paths, type))) {
    throw new Error("use delivery desktop|status|off --global [--type codex|claude-code]");
  }
  const enable = action === "desktop";
  if (enable && (process.env.AGMSG_STORAGE_DRIVER ||
      readStorageDriver(process.env.AGMSG_CONFIG || join(homedir(), ".agents/agmsg/config.json")).driver) !== "sqlite") {
    throw new Error("desktop delivery requires SQLite");
  }
  const choice = read(join(root, "run/delivery-choice"));
  let lines = (choice.text ?? "").split(/\r?\n/).filter(Boolean);
  const changes = [], summary = [];
  for (const name of type ? [type] : Object.keys(paths)) {
    const file = read(paths[name]);
    const marker = name + "\t*\tdesktop";
    const active = lines.includes(marker);
    if (action === "status") {
      const configured = active && config(file.text, name, true) === file.text;
      console.log(name + ": " + (configured ? "desktop" : active ? "desktop (hooks need refresh)" : "not configured") + " — " + file.path);
      continue;
    }
    const next = config(file.text, name, enable);
    if (file.text !== next) changes.push({ ...file, next });
    // Keep marker position on refresh: later explicit agmsgd overrides win.
    if (enable && !active) lines.push(marker);
    if (!enable) lines = lines.filter(line => line !== marker);
    summary.push(name + ": " + (enable ? "desktop" : "global desktop disabled") + " — " + file.path);
  }
  if (action === "status") return;
  const next = lines.length ? lines.join("\n") + "\n" : "";
  if (next !== (choice.text ?? "")) changes.push({ ...choice, next });
  const applied = [];
  for (const file of changes) {
    if (!(file.mode & 0o200)) throw new Error("protected settings: " + file.path);
  }
  try {
    for (const file of changes) {
      const current = read(file.path);
      if (current.text !== file.text || current.mode !== file.mode) {
        throw new Error("settings changed: " + file.path);
      }
      replace(file, file.next);
      applied.push(file);
    }
  } catch (error) {
    for (const file of applied.reverse()) {
      if (read(file.path).text === file.next) replace(file, file.text);
    }
    throw error;
  }
  console.log(summary.join("\n"));
  if (enable) console.log("Review the user hooks, restart your chats and run actas. Codex idle wake requires this fork's running agmsgd.");
}

try { main(...process.argv.slice(2)); }
catch (error) {
  console.error("agmsg delivery --global: " + (error instanceof SyntaxError ? "invalid settings JSON" : error.message));
  process.exitCode = 1;
}
