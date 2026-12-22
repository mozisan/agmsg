// Session state shared by the synchronous hooks and the idle notifier.
// No message text, tool input, user prompt or credentials belong here.
import { DatabaseSync } from "node:sqlite";
import { lstatSync, readFileSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { withImmediateTransaction } from "../db.mjs";
import { readRoleSession, messageStorePath, openMessageStore, readUnreadSnapshot } from "./codex-queue-store.mjs";
import { readDeliveryChoice } from "./delivery-choice.mjs";

export const BUSY_LIMIT = 2 * 60 * 60 * 1000;
export const BATCH_MS = 1500;

export function session(root, type, project, profile, sid) {
  if (!["codex", "claude-code"].includes(type) || !isAbsolute(project) || !isAbsolute(profile) ||
      typeof sid !== "string" || !/^[A-Za-z0-9_-]{1,128}$/.test(sid)) throw new Error("invalid_session");
  const run = join(root, "run");
  const key = JSON.stringify([type, project, profile, sid]);
  return { root, run, type, project, profile, sid, key };
}

// An explicit actas is required. Never use the first registration for a
// project, or infer a thread from the age of a transcript.
function readRegular(path) {
  if (!lstatSync(path).isFile()) throw new Error("invalid_file");
  return readFileSync(path, "utf8");
}
export function selection(s) {
  if (readDeliveryChoice(s.root, s.type, s.project) !== "desktop") return null;
  let active;
  try { active = readRegular(join(s.run, "desktop-active." + s.type + "." + s.sid)); }
  catch (error) {
    if (error.code === "ENOENT") return null;
    throw error;
  }
  const [project, profile, owner, agent, ...teams] = active.replace(/\n$/, "").split("\n");
  if (project !== s.project || profile !== s.profile || !agent || !teams.length ||
      !(owner === s.sid || (owner.startsWith(s.sid + ".") && /^\d+$/.test(owner.slice(s.sid.length + 1))))) return null;
  const seats = [];
  for (const team of new Set(teams)) {
    if (!team || team === ".." || team === "." || /[\\/\x00-\x1f]/.test(team)) throw new Error("invalid_team");
    const role = readRoleSession(s.run, team, agent);
    if (role.state === "unreadable") throw new Error("role_unreadable");
    const r = role.record;
    if (!r || r.type !== s.type || r.thread !== s.sid || r.team !== team || r.agent !== agent ||
        r.project !== project || (s.type === "codex" && r.codex_home !== profile)) continue;
    const dir = join(s.root, "teams", team);
    if (!lstatSync(dir).isDirectory()) throw new Error("invalid_roster");
    const teamConfig = JSON.parse(readRegular(join(dir, "config.json")));
    if (!teamConfig.agents?.[agent]?.registrations?.some(reg => reg.type === s.type && reg.project === project)) continue;
    seats.push({ team, agent, owner, teamConfig });
  }
  return seats.length ? seats : null;
}

export function hasUnread(s, seat, storageDir = process.env.AGMSG_STORAGE_PATH || join(s.root, "db")) {
  const path = messageStorePath({ storageDir, ...seat });
  let db;
  try { db = openMessageStore(path); }
  catch (error) {
    if (error.code === "ENOENT") return false;
    throw error;
  }
  try { return readUnreadSnapshot(db, seat.team, seat.agent).unread; }
  finally { db.close(); }
}

export function changeSession(s, change) {
  const file = join(s.run, "desktop.sqlite");
  try {
    if (!lstatSync(file).isFile()) throw new Error("invalid_desktop_state");
  } catch (error) { if (error.code !== "ENOENT") throw error; }
  const db = new DatabaseSync(file, { allowExtension: false });
  try {
    db.exec("PRAGMA busy_timeout=1500; CREATE TABLE IF NOT EXISTS sessions (key TEXT PRIMARY KEY, value TEXT NOT NULL)");
    return withImmediateTransaction(db, () => {
      const row = db.prepare("SELECT value FROM sessions WHERE key=?").get(s.key);
      const state = JSON.parse(row?.value ?? "{}");
      const result = change(state);
      const value = JSON.stringify(state);
      if (value !== row?.value) db.prepare("INSERT OR REPLACE INTO sessions VALUES (?,?)").run(s.key, value);
      return result;
    });
  } finally { db.close(); }
}

export function idle(state, now) {
  if (state.phase === "busy" && (now - state.at > BUSY_LIMIT || state.at > now + 60_000)) {
    // A killed client can miss both Interrupt and Stop. Each new tool
    // event renews this fallback deadline independently of daemon polls.
    state.phase = "idle";
  }
  return state.phase === "idle";
}

// Require two observations of actual unread mail while idle. A hook,
// handover or manual read can cancel the local reservation between them.
export function ready(state, unread, now) {
  if (!unread || !idle(state, now)) {
    delete state.since;
    return false;
  }
  if (!Number.isFinite(state.since) || state.since > now) state.since = now;
  return now - state.since >= BATCH_MS;
}
