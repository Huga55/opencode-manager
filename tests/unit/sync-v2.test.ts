import test from "node:test";
import assert from "node:assert/strict";
import { mapV2MessagesToSync, v2MessageToSync, v2PartToSyncActivity, v2RunStatusToSync, V2PartRouter } from "../../electron/sync-v2";
import type { ChatV2Message, ChatV2Part } from "../../src/types";

function part(id: string, kind: ChatV2Part["kind"], extra: Partial<ChatV2Part> = {}): ChatV2Part {
  return { id, messageId: "msg", sessionId: "ses", kind, ...extra };
}

function message(id: string, role: ChatV2Message["role"], parts: ChatV2Part[], extra: Partial<ChatV2Message> = {}): ChatV2Message {
  return { id, sessionId: "ses", role, createdAt: 1000, updatedAt: 2500, parts, ...extra };
}

test("user messages keep text and attachments in the mobile content", () => {
  const mapped = v2MessageToSync(message("msg_u", "user", [
    part("u:t", "text", { text: "look at this" }),
    part("u:f", "file", { text: "screenshot.png" }),
  ], { status: "completed" }));
  assert.equal(mapped?.role, "user");
  assert.equal(mapped?.content, "look at this\n[file] screenshot.png");
  assert.equal(mapped?.startedAt, 1000);
});

test("assistant text and technical parts map to content + activities with stable ids", () => {
  const mapped = v2MessageToSync(message("msg_a", "assistant", [
    part("a:t", "text", { text: "Final answer" }),
    part("call_1", "tool", { toolName: "bash", toolState: "completed", input: "{\"command\":\"ls\"}", output: "a.txt" }),
    part("a:r", "reasoning", { text: "thinking", status: "completed" }),
    part("call_2", "tool", { toolName: "read", toolState: "error", error: "missing file" }),
  ], { status: "completed" }));
  assert.equal(mapped?.role, "assistant");
  assert.equal(mapped?.content, "Final answer");
  assert.equal(mapped?.durationMs, 1500);
  assert.deepEqual(mapped?.activities?.map((activity) => activity.id), ["call_1", "a:r", "call_2"]);
  assert.equal(mapped?.activities?.[0].title, "bash");
  assert.equal(mapped?.activities?.[0].status, "completed");
  assert.match(mapped?.activities?.[0].detail ?? "", /a\.txt/, "result wins over input");
  assert.equal(mapped?.activities?.[1].title, "Reasoning");
  assert.equal(mapped?.activities?.[2].status, "error");
  assert.equal(mapped?.activities?.[2].detail, "missing file");
});

test("ordered blocks preserve text/tool order and mark activity for grouping", () => {
  const mapped = v2MessageToSync(message("msg_order", "assistant", [
    part("o:t1", "text", { text: "Before" }),
    part("o:c", "tool", { toolName: "bash", toolState: "running", createdAt: 1200, updatedAt: 1300 }),
    part("o:t2", "text", { text: "After" }),
  ], { status: "streaming" }));
  assert.deepEqual(mapped?.blocks?.map((block) => block.type), ["text", "activity", "text"]);
  const activity = mapped?.blocks?.[1];
  assert.equal(activity?.type === "activity" ? activity.kind : undefined, "tool");
  assert.equal(activity?.type === "activity" ? activity.toolName : undefined, "bash");
  assert.equal(activity?.type === "activity" ? activity.createdAt : undefined, 1200);
});

test("streaming messages are reported as running and empty rows are dropped", () => {
  const streaming = v2MessageToSync(message("msg_s", "assistant", [part("s:t", "text", { text: "partial" })], { status: "streaming" }));
  assert.equal(streaming?.status, "running");
  assert.equal(streaming?.content, "partial");

  assert.equal(v2MessageToSync(message("msg_empty", "assistant", [], { status: "streaming" })), undefined);
  const technicalOnly = v2MessageToSync(message("msg_tech", "assistant", [part("t1", "tool", { toolName: "glob", toolState: "running" })]));
  assert.equal(technicalOnly?.content, "");
  assert.equal(technicalOnly?.status, "running");
  assert.equal(technicalOnly?.activities?.[0].title, "glob");
});

test("activity status mapping covers pending, running, completed and error", () => {
  assert.equal(v2PartToSyncActivity(part("p1", "tool", { toolState: "pending" }))?.status, "running");
  assert.equal(v2PartToSyncActivity(part("p2", "tool", { toolState: "running" }))?.status, "running");
  assert.equal(v2PartToSyncActivity(part("p3", "tool", { toolState: "completed" }))?.status, "completed");
  assert.equal(v2PartToSyncActivity(part("p4", "tool", { toolState: "error" }))?.status, "error");
  assert.equal(v2PartToSyncActivity(part("p5", "text", { text: "not technical" })), undefined);
});

test("message order is preserved and the phone snapshot is capped", () => {
  const messages = Array.from({ length: 5 }, (_, index) =>
    message(`msg_${index}`, "user", [part(`t${index}`, "text", { text: `m${index}` })], { createdAt: 1000 + index }));
  const mapped = mapV2MessagesToSync(messages, 3);
  assert.deepEqual(mapped.map((item) => item.content), ["m2", "m3", "m4"]);
});

test("live text routes to its own message id across an assistant message boundary", () => {
  const router = new V2PartRouter();
  const first = { ...part("m1:t", "text", { text: "Hello" }), messageId: "msg_1" };
  const firstMore = { ...first, text: "Hello world" };
  const second = { ...part("m2:t", "text", { text: "Second answer" }), messageId: "msg_2" };
  const tool = { ...part("m2:c", "tool", { toolName: "bash", toolState: "running" }), messageId: "msg_2" };

  assert.deepEqual(router.route(first), { messageId: "msg_1", partId: "m1:t", text: "Hello" });
  assert.deepEqual(router.route(firstMore), { messageId: "msg_1", partId: "m1:t", text: " world" });
  // A new assistant message must NOT be appended to the previous one.
  assert.deepEqual(router.route(second), { messageId: "msg_2", partId: "m2:t", text: "Second answer" });
  const routedTool = router.route(tool);
  assert.equal(routedTool?.messageId, "msg_2");
  assert.equal(routedTool?.activity?.title, "bash");
  // Re-delivery of the same full value is idempotent (no duplicated text).
  assert.equal(router.route(firstMore), undefined);
});

test("a completed text part restored from a snapshot is not resent as a delta", () => {
  const router = new V2PartRouter();
  const restored = { ...part("m3:t", "text", { text: "restored from snapshot", status: "completed" }), messageId: "msg_3" };
  assert.equal(router.route(restored), undefined);
  // A streaming part still streams normally.
  const streaming = { ...part("m4:t", "text", { text: "new", status: "streaming" }), messageId: "msg_4" };
  assert.deepEqual(router.route(streaming), { messageId: "msg_4", partId: "m4:t", text: "new" });
});

test("run status maps to the four states the mobile UI understands", () => {
  assert.equal(v2RunStatusToSync("completed"), "completed");
  assert.equal(v2RunStatusToSync("failed"), "error");
  assert.equal(v2RunStatusToSync("cancelled"), "cancelled");
  assert.equal(v2RunStatusToSync("running"), "running");
  assert.equal(v2RunStatusToSync("starting"), "running");
  assert.equal(v2RunStatusToSync("needs-input"), "running");
  assert.equal(v2RunStatusToSync("stale"), "running");
});

test("mobile snapshot carries the optimistic user message and the streamed answer together", () => {
  const user = message("msg_pending", "user", [part("msg_pending:text:0", "text", { text: "hello" })], { status: "pending" });
  const assistant = message("msg_stream", "assistant", [part("msg_stream:text:0", "text", { text: "Hi!" })], { status: "streaming", createdAt: 1100 });
  const mapped = mapV2MessagesToSync([user, assistant]);
  assert.deepEqual(mapped.map((item) => item.id), ["msg_pending", "msg_stream"]);
  assert.equal(mapped[0].role, "user");
  assert.equal(mapped[0].content, "hello");
  assert.equal(mapped[1].role, "assistant");
  assert.equal(mapped[1].content, "Hi!");
  assert.equal(mapped[1].status, "running");
});
