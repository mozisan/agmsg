// Optional engine-level regression. Use a synthetic team, separate HOME and
// loopback Messages API. No Claude account, GUI, external model or daemon.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { test } from "node:test";
import { promisify } from "node:util";
import { claude, codex, fixture, team } from "./helpers/desktop.mjs";

const cli = process.env.AGMSG_TEST_DESKTOP_CLAUDE;

function respond(res, model) {
  const usage = { input_tokens: 10, output_tokens: 1 };
  const message = { id: "msg_" + randomUUID(), type: "message", role: "assistant", model, content: [],
    stop_reason: null, stop_sequence: null, usage: { ...usage, output_tokens: 0 } };
  res.writeHead(200, { "Content-Type": "text/event-stream" });
  function event(type, data) {
    res.write("event: " + type + "\ndata: " + JSON.stringify({ type, ...data }) + "\n\n");
  }
  event("message_start", { message });
  event("content_block_start", { index: 0, content_block: { type: "text", text: "" } });
  event("content_block_delta", { index: 0, delta: { type: "text_delta", text: "OK" } });
  event("content_block_stop", { index: 0 });
  event("message_delta", { delta: { stop_reason: "end_turn", stop_sequence: null }, usage });
  event("message_stop", {});
  res.end();
}

test("Claude Code in a linked worktree continues with exactly one copy of each late body",
  { skip: !cli, timeout: 45000 }, async t => {
    const f = fixture(t, { worktree: true, oldNode: process.env.AGMSG_TEST_DESKTOP_OLD_NODE });
    const sid = randomUUID();
    f.joinRole("recipient", claude);
    f.joinRole("review", codex);
    assert.match(f.run("actas-claim.sh", [f.project, claude, "recipient", sid]), /delivery=desktop/);

    // This one-shot CLI test exercises synchronous handoff only. A waiting
    // asyncRewake listener keeps the print-mode process alive on some hosts.
    const file = f.hooksFile(claude);
    const config = JSON.parse(readFileSync(file));
    for (const event of ["SessionStart", "Stop"]) {
      config.hooks[event] = config.hooks[event].filter(group => group.hooks.every(h => !h.asyncRewake));
    }
    writeFileSync(file, JSON.stringify(config));
    f.upgradeNode?.();

    const bodies = [1, 2].map(i => "late mail " + i + " / 本文 " + randomUUID());
    const requests = [];
    const model = createServer(async (req, res) => {
      if (req.url.split("?")[0] !== "/v1/messages") return res.writeHead(404).end();
      try {
        const chunks = [];
        for await (const part of req) chunks.push(part);
        const body = JSON.parse(Buffer.concat(chunks));
        requests.push(body);
        // Arrive after the prompt has gone out, before the first Stop.
        if (requests.length === 1) for (const text of bodies) f.send(text);
        respond(res, body.model);
      } catch (error) {
        t.diagnostic(error.message);
        res.writeHead(500).end();
      }
    }).listen(0, "127.0.0.1");
    await once(model, "listening");
    try {
      const env = { ...f.env, DISABLE_AUTOUPDATER: "1", CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
        ANTHROPIC_AUTH_TOKEN: "local-fixture-only", ANTHROPIC_BASE_URL: "http://127.0.0.1:" + model.address().port };
      await promisify(execFile)(cli, ["-p", "--session-id", sid, "--model", "claude-sonnet-4-6", "--output-format",
        "stream-json", "--verbose", "--permission-mode", "dontAsk", "--tools", "", "--max-turns", "4",
        "--setting-sources", "user", "Local inbox test"], { env, cwd: f.project, timeout: 30000 });
      assert.equal(requests.length, 2);
      for (const text of bodies) {
        const copies = requests.map(({ messages, system }) => JSON.stringify([messages, system]).split(text).length - 1);
        assert.deepEqual(copies, [0, 1]);
      }
      assert.equal(f.inbox(), "");
    } finally {
      model.closeAllConnections();
      model.close();
    }
  });
