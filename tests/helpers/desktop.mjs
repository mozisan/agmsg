import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { constants, copyFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, unlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { openInstallDb } from "../../scripts/daemon/db.mjs";
import { createCodexQueueChannel } from "../../scripts/daemon/channels/codex-queue.mjs";
import { ensureCodexChannelSchema } from "../../scripts/daemon/channels/codex-queue-store.mjs";
import { ensureClaudeCodeChannelSchema } from "../../scripts/daemon/channels/claude-code-queue-store.mjs";
import { createClaudeCodeQueueChannel } from "../../scripts/daemon/channels/claude-code-queue.mjs";

export const codex = "codex", claude = "claude-code";
export const thread = "01a0ea97-c011-73f3-8470-fd59db15adba";
export const other = "01a0ea97-c011-73f3-8470-fd59db15adbb";
export const team = "flight-lab";

// Replace binaries only under the fixture's HOME. Run the test driver with
// the new Node and optionally supply a different, older binary for setup.
function stagedNode(t, env, oldNode) {
  const base = join(env.HOME, ".local/share/mise/installs/node");
  const link = join(base, "lts");
  const install = (source, name) => {
    const path = join(base, name, "bin/node");
    mkdirSync(dirname(path), { recursive: true });
    copyFileSync(source, path, constants.COPYFILE_FICLONE);
    symlinkSync(name, link);
    return execFileSync(path, ["--version"], { env, encoding: "utf8" }).trim();
  };
  const before = install(oldNode, "before");
  const system = "/usr/bin:/bin:/usr/sbin:/sbin";
  env.PATH = join(link, "bin") + ":" + system;
  return () => {
    assert.equal(env.AGMSG_NODE, undefined);
    assert.equal(env.AGMSG_CODEX_NODE, undefined);
    unlinkSync(link);
    const after = install(process.execPath, "after");
    rmSync(join(base, "before"), { recursive: true });
    assert.ok(!existsSync(join(base, "before/bin/node")));
    env.PATH = system;
    t.diagnostic("Node " + before + " -> " + after + ", previous binary removed, no AGMSG_NODE, PATH=" + system);
  };
}

export function fixture(t, { worktree = false, oldNode } = {}) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "agmsg-desk-")));
  const project = join(root, "work");
  const home = join(root, "home");
  const profile = join(home, ".codex");
  const scripts = join(root, "scripts");
  for (const dir of [project, profile, join(home, ".claude"), join(root, "tmp"), join(root, "db"), join(root, "run")]) {
    mkdirSync(dir, { recursive: true });
  }
  cpSync(fileURLToPath(new URL("../../scripts", import.meta.url)), scripts, { recursive: true });
  const env = {
    HOME: home, CFFIXED_USER_HOME: home, CODEX_HOME: profile, CODEX_SQLITE_HOME: profile,
    CLAUDE_CONFIG_DIR: join(home, ".claude"), PATH: dirname(process.execPath) + ":/usr/bin:/bin:/usr/sbin:/sbin",
    TMPDIR: join(root, "tmp") + "/", LANG: "en_US.UTF-8", SHELL: "/bin/sh",
    AGMSG_STORAGE_PATH: join(root, "db"), AGMSG_CONFIG: join(home, "config.json"),
    AGMSG_STORAGE_DRIVER: "sqlite", AGMSG_DAEMON_NOTICE_SKIP: "1", AGMSG_AGENT_PID: "",
    AGMSG_SELF_NAME: "off", AGMSG_RESOLVE_PROJECT: "0", GIT_CONFIG_NOSYSTEM: "1",
  };
  const db = openInstallDb(join(root, "run", "install.db"));
  ensureCodexChannelSchema(db);
  ensureClaudeCodeChannelSchema(db);
  db.exec("UPDATE daemon_intent SET desired='on', op_gen=1");
  t.after(() => { db.close(); rmSync(root, { recursive: true, force: true, maxRetries: 4 }); });
  const upgradeNode = oldNode && stagedNode(t, env, oldNode);
  const run = (name, args, extra = {}) => execFileSync("/bin/bash", [join(scripts, name), ...args], {
    cwd: project, encoding: "utf8", env: { ...env, ...extra }, stdio: ["pipe", "pipe", "pipe"],
  });
  const main = worktree ? join(root, "main") : project;
  const joinRole = (name, type, group = team) => run("join.sh", [group, name, type, main]);
  const send = (body, to = "recipient", from = "review", group = team) => run("send.sh", [group, from, to, body]);
  const inbox = (name = "recipient") => run("inbox.sh", [team, name, "--quiet"]);
  const mode = (type, value = "desktop") => run("agmsg", ["delivery", value, "--type", type, "--project", project]);
  const bind = (sid = thread, agent = "recipient") =>
    run("drivers/types/codex/codex-record-session.sh", [team, agent, project], { CODEX_THREAD_ID: sid });
  const userFile = type => type === codex ? join(profile, "hooks.json") : join(env.CLAUDE_CONFIG_DIR, "settings.json");
  const hooksFile = type => worktree ? userFile(type) : join(project, type === codex ? ".codex/hooks.json" : ".claude/settings.local.json");
  if (worktree) {
    delete env.AGMSG_RESOLVE_PROJECT;
    env.GIT_ALLOW_PROTOCOL = "file";
    // Enable once, before the repository or checkout exists. Register at
    // main, run actas and all model requests from a linked worktree.
    run("agmsg", ["delivery", "desktop", "--global"]);
    const git = (...args) => execFileSync("git", args, { env, cwd: root });
    git("init", "-q", main);
    git("-C", main, "-c", "user.name=Fixture", "-c", "user.email=test@example.invalid", "commit", "--allow-empty", "-qm", "init");
    git("-C", main, "worktree", "add", "--detach", "-q", project);
  }
  const hook = (type, event, input = {}, listen = false, extra = {}) => {
    const handlers = JSON.parse(readFileSync(hooksFile(type))).hooks[event].flatMap(group => group.hooks);
    const h = handlers.find(x => !!x.asyncRewake === listen);
    assert.ok(h);
    const payload = JSON.stringify({ session_id: type === codex ? thread : "claude-fixture", cwd: project,
      hook_event_name: event, turn_id: "fixture-turn", ...input });
    const opts = { cwd: project, env: { ...env, ...extra }, encoding: "utf8", timeout: 12000 };
    if (listen) {
      const child = spawn("/bin/sh", ["-c", h.command], opts);
      child.stdin.end(payload);
      return child;
    }
    const result = execFileSync("/bin/sh", ["-c", h.command], { ...opts, input: payload, stdio: ["pipe", "pipe", "pipe"] });
    return result ? JSON.parse(result) : {};
  };
  const options = { db, installRoot: root, expectedOpGen: 1, env, executable: process.execPath, log: () => {} };
  const channel = (opts = {}) => createCodexQueueChannel({ ...options, ...opts });
  const claudeChannel = (opts = {}) => createClaudeCodeQueueChannel({ ...options, ...opts });
  return { root, project, home, profile, env, db, run, joinRole, send, inbox, mode, bind, hooksFile, hook, channel, claudeChannel, upgradeNode };
}
