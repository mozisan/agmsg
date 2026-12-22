// Copied next to the isolated test profile as its standalone Codex binary.
const fs = require("node:fs");
const path = require("node:path");
const { randomUUID } = require("node:crypto");
const log = operation => fs.appendFileSync(path.join(__dirname, "calls"), operation + "\n");

if (process.argv[2] !== "app-server") process.exit(2);
if (process.argv[3] === "generate-json-schema") {
  log("schema");
  const dest = process.argv[process.argv.indexOf("--out") + 1];
  if (!process.argv.includes("--experimental") || dest !== process.env.CODEX_HOME) process.exit(2);
  fs.copyFileSync(path.join(__dirname, "schema.json"), path.join(dest, "codex_app_server_protocol.v2.schemas.json"));
  process.exit(0);
}
const file = path.join(process.env.CODEX_HOME, "fake.json");
require("node:readline").createInterface({ input: process.stdin }).on("line", line => {
  const { method, id, params } = JSON.parse(line);
  if (!id) return;
  log(method);
  const store = JSON.parse(fs.readFileSync(file));
  const list = () => store.items.filter(x => x.thread === params.threadId).map(x => x.item);
  const save = () => fs.writeFileSync(file, JSON.stringify(store));
  let result;
  switch (method) {
    case "initialize":
      result = { codexHome: store.home || process.env.CODEX_HOME,
        userAgent: "agmsg_desktop/" + (store.version || "0.179.0") + " (test)" };
      break;
    case "thread/queue/add": {
      store.adds++;
      const item = { id: randomUUID(), input: params.input, clientUserMessageId: params.clientUserMessageId };
      if (!store.reject) store.items.push({ thread: params.threadId, item });
      save();
      if (store.reject || store.lost) process.exit(1);
      result = store.addReply || { queuedSubmission: item };
      break;
    }
    case "thread/queue/list":
      result = store.listReply || { data: list(), nextCursor: store.page || null };
      break;
    case "thread/queue/delete": {
      const target = list().find(x => x.id === params.queuedSubmissionId);
      if (!target) process.exit(2);
      if (store.deleteReply) {
        result = store.deleteReply;
        break;
      }
      store.deleted.push(target.id);
      store.items = store.items.filter(x => x.item !== target);
      save();
      result = { deleted: true };
      break;
    }
    default: process.exit(3);
  }
  console.log(JSON.stringify({ id, result }));
});
