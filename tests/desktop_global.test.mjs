import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readFileSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { readDeliveryChoice } from "../scripts/daemon/channels/delivery-choice.mjs";
import { fixture, codex, claude, thread, other, team } from "./helpers/desktop.mjs";

function desktop(t) {
  const f = fixture(t);
  delete f.env.AGMSG_RESOLVE_PROJECT;
  const path = type => type === codex ? join(f.profile, "hooks.json") : join(f.env.CLAUDE_CONFIG_DIR, "settings.json");
  const global = (action = "desktop", type = "") => f.run("agmsg", [
    "delivery", action, "--global", ...(type ? ["--type", type] : []),
  ]);
  const git = (cwd, ...args) => execFileSync("git", args, { env: f.env, cwd, encoding: "utf8" });
  const config = type => JSON.parse(readFileSync(path(type)));
  function hook(type, event, cwd, sid, extra = {}, async = false) {
    const handlers = config(type).hooks[event].flatMap(group => group.hooks)
      .filter(h => h.command?.includes("desktop-hook.sh") && !!h.asyncRewake === async);
    assert.equal(handlers.length, 1);
    return execFileSync("/bin/sh", ["-c", handlers[0].command], {
      cwd: f.project, env: f.env, encoding: "utf8", timeout: 5000, stdio: "pipe",
      input: JSON.stringify({ cwd, session_id: sid, turn_id: "turn", hook_event_name: event, ...extra }),
    });
  }
  const bind = (type, dir, name, id) => type === codex
    ? f.run("drivers/types/codex/codex-record-session.sh", [team, name, dir], { CODEX_THREAD_ID: id })
    : f.run("actas-claim.sh", [dir, type, name, id]);
  function repo() {
    git(f.project, "init", "-q");
    git(f.project, "-c", "user.name=Fixture", "-c", "user.email=test@example.invalid", "commit", "--allow-empty", "-qm", "init");
    const paths = ["a worktree", "二つ目"].map(dir => join(f.root, dir));
    for (const dir of paths) git(f.project, "worktree", "add", "-q", "--detach", dir);
    return paths;
  }
  return { ...f, path, config, global, hook, bind, repo, git };
}

for (const worktree of [true, false]) {
  test((worktree ? "user" : "project") + " hooks receive after Node replacement without AGMSG_NODE or re-registration", t => {
    const f = fixture(t, { worktree, oldNode: process.env.AGMSG_TEST_DESKTOP_OLD_NODE || process.execPath });
    if (!worktree) {
      f.mode(codex);
      f.mode(claude);
    }
    f.joinRole("recipient", codex);
    f.joinRole("review", claude);
    f.bind();
    f.run("actas-claim.sh", [f.project, claude, "review", "claude-fixture"]);
    const settings = () => [codex, claude].map(type => readFileSync(f.hooksFile(type), "utf8"));
    const before = settings();
    for (const text of before) {
      assert.match(text, /desktop-hook\.sh/);
      assert.ok(!text.includes("/before/bin/node"));
    }
    const receive = label => {
      f.send("CX_" + label);
      f.send("CC_" + label, "review", "recipient");
      for (const [type, prefix] of [[codex, "CX_"], [claude, "CC_"]]) {
        const context = f.hook(type, "PostToolUse").hookSpecificOutput.additionalContext;
        assert.equal(JSON.parse(context.split("\n")[1])[0].body, prefix + label);
        assert.deepEqual(f.hook(type, "Stop"), {});
      }
    };
    receive("BEFORE");
    f.upgradeNode();
    receive("AFTER");
    assert.deepEqual(settings(), before);
    if (worktree) {
      const status = f.run("agmsg", ["delivery", "status", "--global"]);
      assert.doesNotMatch(status, /need refresh|not configured/);
      f.run("agmsg", ["delivery", "desktop", "--global"]);
      assert.deepEqual(settings(), before);
    }
  });
}

test("desktop hooks honor explicit Node, use the daemon record and recover outside PATH", t => {
  const f = desktop(t);
  f.global();
  f.joinRole("recipient", codex);
  f.joinRole("review", claude);
  f.bind(codex, f.project, "recipient", thread);
  const log = join(f.root, "node-used");
  const makeNode = (file, label) => {
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, '#!/bin/sh\n' +
      'if [ "$1" = --no-warnings ] && [ "$2" != -e ]; then echo ' + label + ' >> "$TRACE"; fi\n' +
      'exec "$TEST_NODE" "$@"\n', { mode: 0o700 });
    return file;
  };
  const recorded = makeNode(join(f.home, "saved node", "node"), "record");
  const explicit = makeNode(join(f.home, "custom node", "node"), "override");
  f.db.prepare("UPDATE meta SET node_path=?").run(recorded);
  Object.assign(f.env, { TRACE: log, TEST_NODE: process.execPath });
  const event = () => f.hook(codex, "PostToolUse", f.project, thread);
  f.env.AGMSG_NODE = explicit;
  event();
  delete f.env.AGMSG_NODE;
  event();
  f.db.prepare("UPDATE meta SET node_path=?").run(join(f.home, "removed", "node"));
  const bin = join(f.home, "new bin");
  makeNode(join(bin, "node"), "path");
  f.env.PATH = bin + ":/usr/bin:/bin";
  event();
  makeNode(join(f.home, ".nvm/versions/node/v26.0.0/bin/node"), "nvm");
  // A Node that cannot load SQLite must not consume the JSON or mail.
  writeFileSync(join(bin, "node"), "#!/bin/sh\ncat >/dev/null\nexit 1\n");
  f.send("STILL_UNREAD");
  f.env.AGMSG_NODE = join(bin, "node");
  assert.throws(event, /desktop hook needs a working Node/);
  delete f.env.AGMSG_NODE;
  assert.match(JSON.parse(event()).hookSpecificOutput.additionalContext, /STILL_UNREAD/);
  assert.deepEqual(readFileSync(log, "utf8").trim().split("\n"), ["override", "record", "path", "nvm"]);
  assert.equal(f.inbox(), "");
});

test("global refresh migrates old absolute Node commands once and off removes either format", t => {
  const f = desktop(t);
  f.global();
  const script = join(f.root, "scripts/daemon/channels/desktop-hook.mjs");
  const old = "'/removed/node' --no-warnings '" + script + "' claude-code --global Stop";
  const unrelated = { type: "command", command: "echo keep " + old };
  const previous = f.config(claude);
  previous.hooks.Stop = [{ matcher: "", hooks: [
    unrelated, { type: "command", command: old },
    { type: "command", command: old + " listen", async: true, asyncRewake: true },
  ] }];
  writeFileSync(f.path(claude), JSON.stringify(previous));
  assert.match(f.global("status", claude), /hooks need refresh/);
  f.global();
  const handlers = f.config(claude).hooks.Stop.flatMap(g => g.hooks);
  assert.deepEqual(handlers[0], unrelated);
  assert.equal(handlers.length, 3);
  assert.ok(handlers.slice(1).every(h => h.command.includes("desktop-hook.sh")));
  assert.equal(handlers.filter(h => h.asyncRewake).length, 1);
  const updated = readFileSync(f.path(claude), "utf8");
  f.global();
  assert.equal(readFileSync(f.path(claude), "utf8"), updated);
  writeFileSync(f.path(claude), JSON.stringify(previous));
  f.global("off");
  assert.deepEqual(f.config(claude).hooks.Stop[0].hooks, [unrelated]);
  assert.deepEqual(f.config(codex), {});
});

test("one global selection serves two types and two worktrees without project files", t => {
  const f = desktop(t);
  f.global();
  const [a, b] = f.repo();
  f.joinRole("recipient", codex);
  f.joinRole("review", claude);
  for (const type of [codex, claude]) {
    assert.equal(f.hook(type, "UserPromptSubmit", a, "unassigned"), "");
    assert.match(f.run("agmsg", ["delivery", "status", "--type", type, "--project", b]), /desktop \(user hooks\)/);
  }
  assert.equal(f.hook(claude, "Stop", a, "unassigned", {}, true), "");
  assert.ok(!existsSync(join(f.root, "run/desktop.sqlite")));
  f.bind(codex, a, "recipient", thread);
  assert.match(f.bind(claude, b, "review", "cc-session"), /delivery=desktop/);
  f.send("A");
  f.send("B", "review", "recipient");
  const stranger = join(f.root, "other");
  mkdirSync(stranger);
  f.git(stranger, "init", "-q");
  for (const [type, dir, sid, text] of [[codex, a, thread, "A"], [claude, b, "cc-session", "B"]]) {
    assert.equal(f.hook(type, "UserPromptSubmit", stranger, sid), "");
    assert.equal(f.hook(type, "UserPromptSubmit", dir, "wrong-session"), "");
    assert.equal(f.hook(type, "UserPromptSubmit", dir, sid, { agent_id: "sub" }), "");
    const msg = JSON.parse(f.hook(type, "PostToolUse", dir, sid));
    assert.equal(JSON.parse(msg.hookSpecificOutput.additionalContext.split("\n")[1])[0].body, text);
    assert.equal(f.hook(type, "Stop", dir, sid), "");
  }
  f.bind(codex, b, "recipient", other);
  f.send("HANDOFF");
  assert.equal(f.hook(codex, "UserPromptSubmit", a, thread), "");
  assert.match(f.hook(codex, "UserPromptSubmit", b, other), /HANDOFF/);
  assert.equal(f.inbox(), "");
  for (const cwd of [a,b,f.project]) {
    assert.equal(f.git(cwd, "status", "--porcelain"), "");
    for (const rel of [".codex/hooks.json",".claude/settings.local.json"]) assert.ok(!existsSync(join(cwd, rel)));
  }
});

test("a first join in a linked checkout works from a sibling and a nested directory", t => {
  const f = desktop(t);
  const [a,b] = f.repo();
  const sub = join(b, "sub");
  mkdirSync(sub);
  f.global();
  f.run("join.sh", [team, "recipient", codex, a]);
  f.run("join.sh", [team, "review", claude, a]);
  assert.match(f.run("whoami.sh", [b, codex]), /agent=recipient/);
  assert.match(f.run("identities.sh", [f.project, claude]), /review/);
  f.bind(codex, b, "recipient", thread);
  f.send("NESTED");
  assert.match(f.hook(codex, "UserPromptSubmit", sub, thread), /NESTED/);
});

test("actas adopts a role previously registered only in another linked checkout", t => {
  const f = desktop(t);
  const [a,b] = f.repo();
  for (const [type, name] of [[codex,"recipient"],[claude,"review"]]) {
    f.run("join.sh", [team, name, type, a], { AGMSG_RESOLVE_PROJECT: "0" });
  }
  f.global();
  assert.match(f.run("whoami.sh", [b, codex]), /^agent=recipient /);
  f.bind(codex, b, "recipient", thread);
  assert.match(f.bind(claude, b, "review", "cc"), /delivery=desktop/);
  f.git(f.project, "worktree", "remove", a);
  f.send("LINKED");
  f.send("OTHER", "review", "recipient");
  assert.match(f.hook(codex, "UserPromptSubmit", b, thread), /LINKED/);
  assert.match(f.hook(claude, "UserPromptSubmit", b, "cc"), /OTHER/);
});

test("an explicit checkout opt-out survives both global enable and nested cwd", t => {
  const f = desktop(t);
  const [a,b] = f.repo();
  const sub = join(a, "nested");
  mkdirSync(sub);
  f.run("agmsg", ["delivery", "off", "--type", codex, "--project", a]);
  f.global();
  f.joinRole("recipient", codex);
  f.joinRole("review", claude);
  f.bind(codex, b, "recipient", thread);
  f.send("KEEP");
  assert.equal(f.hook(codex, "UserPromptSubmit", sub, thread), "");
  assert.match(f.hook(codex, "UserPromptSubmit", b, thread), /KEEP/);
});

test("prior agmsgd choices inherit global; vetoes, later overrides and other types survive", t => {
  const f = desktop(t);
  const lines = [];
  const choices = ["agmsgd", "monitor", "turn", "both", "off"];
  for (const type of [codex, claude, "grok-build"]) for (const value of choices) {
    lines.push([type, join(f.root, value), value].join("\t"));
  }
  const file = join(f.root, "run/delivery-choice");
  writeFileSync(file, lines.join("\n") + "\n");
  const choice = (type, project) => readDeliveryChoice(f.root, type, join(f.root, project));
  f.global();
  for (const type of [codex, claude]) {
    assert.equal(choice(type, "new"), "desktop");
    assert.equal(choice(type, "agmsgd"), "desktop");
    for (const value of choices.slice(1)) assert.equal(choice(type, value), value);
  }
  assert.equal(choice("grok-build", "new"), "");
  assert.equal(choice("grok-build", "agmsgd"), "agmsgd");
  // Exercise the real project writer without ever starting a service.
  writeFileSync(join(f.root, "scripts/daemon.sh"), 'case "$1" in offer) echo agmsgd=on ;; *) exit 1 ;; esac\n');
  f.mode(codex, "agmsgd");
  f.global();
  assert.equal(readDeliveryChoice(f.root, codex, f.project), "agmsgd");
  assert.match(f.mode(codex, "status"), /mode: agmsgd/);
  f.global("off", claude);
  assert.equal(choice(claude, "agmsgd"), "agmsgd");
  assert.equal(choice(claude, "new"), "");
  assert.equal(choice(codex, "new"), "desktop");
  f.global("off");
  assert.equal(choice(codex, "new"), "");
});

test("a symlinked settings file blocks a combined update without changing its target", t => {
  const f = desktop(t);
  const target = join(f.home, "managed.json");
  writeFileSync(target, "{}");
  symlinkSync(target, f.path(claude));
  assert.throws(() => f.global(), /expected a regular file/);
  assert.equal(readFileSync(target, "utf8"), "{}");
  assert.ok(!existsSync(f.path(codex)));
  assert.equal(readDeliveryChoice(f.root, codex, f.project), "");
  f.global("desktop", codex);
  assert.equal(readDeliveryChoice(f.root, claude, f.project), "");
  assert.equal(readDeliveryChoice(f.root, codex, f.project), "desktop");
});

test("user settings keep other handlers and protected settings abort both changes", t => {
  const f = desktop(t);
  const external = { type: "command", command: "echo user" };
  const original = { model: "example", hooks: { Stop: [{ matcher: "", hooks: [external] }] } };
  const json = JSON.stringify(original);
  writeFileSync(f.path(codex), json);
  chmodSync(f.path(codex), 0o640); // independent of the caller's umask
  writeFileSync(f.path(claude), "{broken");
  assert.throws(() => f.global());
  assert.equal(readFileSync(f.path(codex), "utf8"), json);
  writeFileSync(f.path(claude), json);
  chmodSync(f.path(claude), 0o400);
  assert.throws(() => f.global());
  assert.equal(readFileSync(f.path(codex), "utf8"), json);
  chmodSync(f.path(claude), 0o600);
  f.global();
  const before = readFileSync(f.path(codex), "utf8");
  f.global();
  assert.equal(readFileSync(f.path(codex), "utf8"), before);
  assert.equal(statSync(f.path(codex)).mode & 0o777, 0o640);
  assert.match(f.global("status"), /claude-code: desktop/);
  assert.throws(() => f.run("agmsg", ["delivery", "desktop", "--global", "--project", f.project]));
  f.global("off");
  for (const type of [codex, claude]) assert.deepEqual(f.config(type), original);
});

test("a cached project hook steps aside; an explicit off stops global delivery", t => {
  const f = desktop(t);
  f.joinRole("recipient", codex);
  f.joinRole("review", claude);
  f.mode(codex);
  const cached = JSON.parse(readFileSync(f.hooksFile(codex))).hooks.UserPromptSubmit[0].hooks[0].command;
  f.global();
  f.bind(codex, f.project, "recipient", thread);
  f.send("ONCE");
  const old = spawnSync("/bin/sh", ["-c", cached], {
    env: f.env, cwd: f.project, encoding: "utf8",
    input: JSON.stringify({ cwd:f.project, session_id:thread, turn_id:"turn", hook_event_name:"UserPromptSubmit" }),
  });
  assert.equal(old.status, 0);
  assert.equal(old.stdout, "");
  assert.match(f.hook(codex, "UserPromptSubmit", f.project, thread), /ONCE/);
  f.mode(codex, "off");
  f.send("KEPT");
  assert.equal(f.hook(codex, "UserPromptSubmit", f.project, thread), "");
  assert.match(f.inbox(), /KEPT/);
});
