// Optional local integration. Only the supplied Codex binary, isolated HOME,
// private stdio server, synthetic team and a loopback Responses stub.
import assert from "node:assert/strict";
import { once } from "node:events";
import { randomUUID } from "node:crypto";
import { createServer } from "node:http";
import { createInterface } from "node:readline";
import { spawn } from "node:child_process";
import { appendFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { test } from "node:test";
import { fixture, claude, codex } from "./helpers/desktop.mjs";

const cli = process.env.AGMSG_TEST_DESKTOP_CODEX;
async function until(predicate, timeout = 20000) {
  const end = Date.now() + timeout;
  while (Date.now() < end) {
    if (await predicate()) return;
    await sleep(40);
  }
  throw new Error("condition timed out");
}

async function serverFor(f) {
  const p = spawn(cli, ["app-server"], { cwd: f.project, env: f.env, stdio: ["pipe", "pipe", "ignore"] });
  const pending = new Map(), events = [];
  const lines = createInterface({ input: p.stdout });
  lines.on("line", line => {
    const msg = JSON.parse(line);
    if (msg.method) events.push(msg);
    else pending.get(msg.id)?.(msg);
  });
  let seq = 0;
  const call = (method, params) => new Promise((resolve, reject) => {
    const id = ++seq;
    const timer = setTimeout(() => reject(new Error(method + " timeout")), 10000);
    pending.set(id, msg => {
      pending.delete(id);
      clearTimeout(timer);
      if (msg.error) reject(new Error(JSON.stringify(msg.error)));
      else resolve(msg.result);
    });
    p.stdin.write(JSON.stringify({ id, method, params }) + "\n");
  });
  const close = async () => {
    if (p.exitCode !== null || p.signalCode) return;
    const done = once(p, "close");
    p.stdin.end();
    const timer = setTimeout(() => p.kill("SIGKILL"), 3000);
    await done;
    clearTimeout(timer);
  };
  try {
    const init = await call("initialize", {
      clientInfo: { name: "agmsg_fixture", version: "1" }, capabilities: { experimentalApi: true },
    });
    assert.equal(init.codexHome, f.profile);
    p.stdin.write('{"method":"initialized"}\n');
    return { call, close, events };
  } catch (error) { await close(); throw error; }
}

function stub(calls, steps) {
  return createServer(async (req, res) => {
    if (req.url !== "/v1/responses") return res.writeHead(404).end();
    let raw = "";
    for await (const chunk of req) raw += chunk;
    const body = JSON.parse(raw);
    const input = JSON.stringify(body.input);
    calls.push({ at: Date.now(), input });
    const step = steps.shift() ?? {};
    const id = "resp_" + randomUUID();
    res.writeHead(200, { "Content-Type": "text/event-stream" });
    function event(type, data) {
      res.write("event: " + type + "\ndata: " + JSON.stringify({ type, ...data }) + "\n\n");
    }
    event("response.created", { response: { id, status: "in_progress", output: [] } });
    if (step.wait) await step.wait;
    const item = { id: "msg_" + randomUUID(), type: "message", role: "assistant", phase: "final_answer",
      content: [{ type: "output_text", text: "OK", annotations: [] }], status: "completed" };
    if (step.tool) {
      const args = JSON.stringify({ cmd: "sleep " + step.tool, yield_time_ms: 24000 });
      for (const key of ["role", "content", "phase"]) delete item[key];
      item.call_id = "call_" + randomUUID();
      if (body.tools.some(x => x.name === "exec")) {
        Object.assign(item, { type: "custom_tool_call", name: "exec", input: "text(await tools.exec_command(" + args + "))" });
      } else {
        Object.assign(item, { type: "function_call", name: "exec_command", arguments: args });
      }
    }
    event("response.output_item.done", { output_index: 0, item });
    event("response.completed", { response: { id, status: "completed", output: [item],
      usage: { input_tokens: 9, output_tokens: 3, total_tokens: 12 } } });
    res.end();
  });
}

test("bundled Codex in a linked worktree with user hooks and a mock model", { skip: !cli, timeout: 150000 }, async t => {
  const f = fixture(t, { worktree: true, oldNode: process.env.AGMSG_TEST_DESKTOP_OLD_NODE });
  f.db.prepare("UPDATE meta SET codex_path=?").run(cli);
  f.joinRole("recipient", codex);
  f.joinRole("review", claude);
  const calls = [], steps = [];
  const model = stub(calls, steps).listen(0, "127.0.0.1");
  await once(model, "listening");
  const config = join(f.profile, "config.toml");
  writeFileSync(config, [
    'model="gpt-5.4"', 'model_provider="fixture"', 'cli_auth_credentials_store="file"',
    'sandbox_mode="read-only"', 'approval_policy="never"', "check_for_update_on_startup=false",
    "[model_providers.fixture]", 'name="fixture"', 'base_url="http://127.0.0.1:' + model.address().port + '/v1"',
    'wire_api="responses"', "requires_openai_auth=false", "request_max_retries=0", "stream_max_retries=0",
    "[features]", "hooks=true", "plugins=false", "memories=false", "external_agent_memory_import=false",
    "[analytics]", "enabled=false", "[projects." + JSON.stringify(f.project) + "]", 'trust_level="trusted"', "",
  ].join("\n"));
  let app, channel;
  try {
    app = await serverFor(f);
    const hooks = (await app.call("hooks/list", { cwds: [f.project] })).data[0];
    assert.ok(hooks.hooks.length >= 6, JSON.stringify(hooks.errors));
    for (const hook of hooks.hooks) {
      assert.equal(hook.sourcePath, f.hooksFile(codex));
      appendFileSync(config, "[hooks.state." + JSON.stringify(hook.key) + "]\ntrusted_hash=" + JSON.stringify(hook.currentHash) + "\n");
    }
    await app.close();
    f.upgradeNode?.();
    app = await serverFor(f);
    const { call, events } = app;
    if (f.upgradeNode) {
      const after = (await call("hooks/list", { cwds: [f.project] })).data[0];
      const hashes = list => list.hooks.map(h => [h.key, h.currentHash]).sort();
      assert.deepEqual(hashes(after), hashes(hooks));
      t.diagnostic("Codex hook keys and trust hashes unchanged: " + after.hooks.length);
    }
    const threadId = (await call("thread/start", { cwd: f.project, model: "gpt-5.4", modelProvider: "fixture",
      ephemeral: false, approvalPolicy: "never", sandbox: "read-only" })).thread.id;
    const input = text => [{ type: "text", text, text_elements: [] }];
    const turn = text => call("turn/start", { threadId, input: input(text) });
    const list = async () => (await call("thread/queue/list", { threadId })).data;
    const count = method => events.filter(x => x.method === method).length;
    const done = n => until(() => count("turn/completed") >= n, 35000);
    const bookings = () => f.db.prepare("SELECT count(*) AS n FROM beta_codex_queue WHERE queue_item_id IS NOT NULL").get().n;
    channel = f.channel({ executable: cli });
    const poll = () => channel.pollOnce();
    const book = async () => { await poll(); await sleep(1550); await poll(); };
    const sent = new Map();
    const send = mark => { sent.set(mark, Date.now()); f.send(mark); };
    const measure = prefix => {
      const latencies = [];
      for (const [key, at] of sent) {
        if (!key.startsWith(prefix)) continue;
        const c = calls.find(x => x.input.includes(key));
        assert.ok(c, key);
        latencies.push(c.at - at);
        assert.ok(calls.every(x => x.input.split(key).length <= 2), "duplicate " + key);
      }
      latencies.sort((a, b) => a - b);
      t.diagnostic(JSON.stringify({ prefix, n: latencies.length, min: latencies[0],
        median: (latencies[Math.floor(latencies.length / 2)] + latencies[Math.floor((latencies.length - 1) / 2)]) / 2,
        max: latencies.at(-1), turns: count("turn/started"), requests: calls.length, bookings: bookings() }));
    };
    f.bind(threadId);
    steps.push({ tool: 14 });
    await turn("fixture busy");
    await until(() => count("item/commandExecution/outputDelta") || events.some(e => e.method === "item/started" && e.params.item.type === "commandExecution"));
    for (let n = 0; n < 30; n++) {
      send("BUSY_" + String(n).padStart(3, "0"));
      await poll();
    }
    await done(1);
    assert.equal(bookings(), 0);
    assert.equal(count("turn/started"), 1);
    measure("BUSY");
    assert.equal(f.inbox(), "");
    let resume;
    steps.push({ wait: new Promise(resolve => { resume = resolve; }) });
    await turn("fixture stop");
    await until(() => calls.at(-1).input.includes("fixture stop"));
    send("STOP_000");
    resume();
    await done(2);
    measure("STOP");
    for (let n = 0; n < 10; n++) {
      send("IDLE_" + String(n).padStart(3, "0"));
      if (!n) await poll();
      await sleep(100);
    }
    // Match the five second default polling interval for the burst.
    await sleep(Math.max(0, sent.get("IDLE_000") + 5000 - Date.now()));
    await poll();
    assert.equal(bookings(), 1, JSON.stringify(channel.seats()));
    await done(3);
    assert.equal((await list()).length, 0);
    measure("IDLE");
    assert.equal(f.inbox(), "");

    // Match the race only after observing a real queued item. Never call
    // thread/queue/start or fabricate an automatic turn.
    for (let n = 0; n < 3; n++) {
      const before = calls.length;
      send("RACE_" + n);
      await book();
      assert.equal((await list()).length, 1, "race precondition");
      await turn("manual " + n);
      await done(4 + n);
      assert.equal((await list()).length, 0);
      await sleep(800);
      assert.equal(calls.length - before, 1);
      assert.ok(calls.at(-1).input.includes("RACE_" + n));
      assert.ok(calls.at(-1).input.includes("manual " + n));
    }
    measure("RACE");

    const before = calls.length;
    send("ELSEWHERE_000");
    await book();
    assert.equal((await list()).length, 1);
    assert.match(f.inbox(), /ELSEWHERE_000/);
    await done(7);
    assert.equal(calls.length, before, "a stale turn must stop before the model");
    assert.equal(count("turn/started"), 7);
    t.diagnostic("dequeued stale wake: 1 empty turn, 0 model calls");
    send("RECOVERY_000");
    await book();
    await done(8);
    measure("RECOVERY");
    assert.equal(f.inbox(), "");

    const toolsBefore = events.filter(e => e.method === "item/started" && e.params.item.type === "commandExecution").length;
    steps.push({ tool: 1.6 }, { tool: 1.6 });
    await turn("short tools");
    for (let n = 0; n < 2; n++) {
      await until(() => events.filter(e => e.method === "item/started" &&
        e.params.item.type === "commandExecution").length > toolsBefore + n);
      for (let k = 0; k < 3; k++) {
        send("SHORT_" + n + "_" + k);
        await poll();
        await sleep(150);
      }
    }
    await done(9);
    assert.equal(count("turn/started"), 9);
    measure("SHORT");
    assert.equal(f.inbox(), "");

    // Two real submissions in the same queue. A separate server can add
    // the ordinary input without requesting a turn on the loaded thread.
    send("CANCEL_000");
    await book();
    const [own] = await list();
    assert.ok(own);
    const writer = await serverFor(f);
    let foreign;
    try {
      foreign = (await writer.call("thread/queue/add", {
        threadId, clientUserMessageId: randomUUID(), input: input("KEEP ordinary input"),
      })).queuedSubmission;
    } finally { await writer.close(); }
    assert.equal((await list()).length, 2);
    assert.match(f.inbox(), /CANCEL_000/);
    await channel.stop();
    channel = f.channel({ executable: cli });
    const restarted = Date.now();
    // Immediately after the stdio writer exits, its process group can
    // still be closing. Respect the existing writer reservation.
    await until(async () => {
      await poll();
      const remaining = await list();
      assert.ok(remaining.some(item => item.id === foreign.id));
      return remaining.length === 1;
    }, 3500);
    assert.deepEqual(await list(), [foreign]);
    t.diagnostic("queue cancellation observed after " + (Date.now() - restarted) + " ms");
    await done(10);
    assert.ok(calls.at(-1).input.includes("KEEP ordinary input"));
    assert.equal(count("turn/started"), 10);
    t.diagnostic("restart after external read: 1 agmsg wake cancelled, 1 ordinary input processed");
  } catch (error) {
    t.diagnostic(JSON.stringify({ calls: calls.length, status: channel?.seats(), hooks: app?.events.filter(e =>
      /hook\/completed/.test(e.method)).slice(-7).map(e => [e.params.run.eventName, e.params.run.status]),
      events: app?.events.slice(-10).map(e => e.method) }));
    throw error;
  } finally {
    await channel?.stop();
    await app?.close();
    model.closeAllConnections();
    model.close();
  }
});
