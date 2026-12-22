// Minimal subset of the v2 schema exported by Codex. Each test can change
// the protocol separately from the version and actual stdio replies.
export function queueDefinitions() {
  const string = { type: "string" };
  const ref = name => ({ $ref: "#/definitions/" + name });
  const array = name => ({ type: "array", items: ref(name) });
  const object = (properties, required = Object.keys(properties)) => ({ type: "object", properties, required });
  const input = array("UserInput");
  const text = object({ type: { type: "string", enum: ["text"] }, text: string, text_elements: array("TextElement") },
    ["type", "text"]);
  return {
    ClientRequest: { oneOf: ["Add", "List", "Delete"].map(name => object({
      id: ref("RequestId"), method: { type: "string", enum: ["thread/queue/" + name.toLowerCase()] },
      params: ref("ThreadQueue" + name + "Params"),
    })) },
    UserInput: { oneOf: [text] },
    QueuedSubmission: object({ id: string, clientUserMessageId: string, input }),
    ThreadQueueAddParams: object({ threadId: string, clientUserMessageId: string, input }),
    ThreadQueueAddResponse: object({ queuedSubmission: ref("QueuedSubmission") }),
    ThreadQueueListParams: object({ threadId: string, limit: { type: ["integer", "null"] } }, ["threadId"]),
    ThreadQueueListResponse: object({ data: array("QueuedSubmission"), nextCursor: { type: ["string", "null"] } }, ["data"]),
    ThreadQueueDeleteParams: object({ threadId: string, queuedSubmissionId: string }),
    ThreadQueueDeleteResponse: object({ deleted: { type: "boolean" } }),
  };
}
