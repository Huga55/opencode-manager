import test from "node:test";
import assert from "node:assert/strict";
import { V2EventAdapter, buildRestoredContextPrompt, mapMessageInfo, mapModelRef, stripRestoredContext } from "../../electron/chatv2-events";
import { formatModelRef, parseModelRef, parseModelVariants } from "../../electron/chatv2";
import type { ChatV2Event, ChatV2Part } from "../../src/types";

const PROJECT = "demo";
const SESSION = "ses_test";

function createAdapter() {
  const events: ChatV2Event[] = [];
  let clock = 1000;
  const adapter = new V2EventAdapter({
    emit: (event) => events.push(event),
    now: () => ++clock,
  });
  const send = (type: string, data: Record<string, unknown>, id = `evt_${events.length}_${type}`, createdAt?: number) =>
    adapter.handleRaw(PROJECT, { id, type, ...(createdAt !== undefined ? { created: createdAt } : {}), data: { sessionID: SESSION, ...data } });
  const lastPart = (partId: string): ChatV2Part | undefined => {
    for (let index = events.length - 1; index >= 0; index--) {
      const event = events[index];
      if (event.type === "part-upsert" && event.part.id === partId) return event.part;
    }
    return undefined;
  };
  const partUpserts = (partId: string) =>
    events.filter((event): event is Extract<ChatV2Event, { type: "part-upsert" }> => event.type === "part-upsert" && event.part.id === partId);
  const statuses = () =>
    events
      .filter((event): event is Extract<ChatV2Event, { type: "session" }> => event.type === "session")
      .map((event) => event.state.status);
  return { adapter, events, send, lastPart, partUpserts, statuses };
}

test("text streaming accumulates one part and ends with the authoritative value", () => {
  const { send, lastPart, partUpserts } = createAdapter();
  send("session.execution.started", {});
  send("session.text.started", { assistantMessageID: "msg_a1", ordinal: 0 });
  send("session.text.delta", { assistantMessageID: "msg_a1", ordinal: 0, delta: "Hel" });
  send("session.text.delta", { assistantMessageID: "msg_a1", ordinal: 0, delta: "lo" });
  send("session.text.ended", { assistantMessageID: "msg_a1", ordinal: 0, text: "Hello" });

  const part = lastPart("msg_a1:text:0");
  assert.equal(part?.kind, "text");
  assert.equal(part?.text, "Hello");
  assert.equal(part?.status, "completed");
  // Every delta emits the full accumulated value (idempotent), so a retried delta cannot double.
  assert.deepEqual(partUpserts("msg_a1:text:0").map((event) => event.part.text), ["", "Hel", "Hello", "Hello"]);
});

test("compaction ended/failed settles the running status even when the event has no message id", () => {
  const { send, events, adapter } = createAdapter();
  send("session.compaction.started", { reason: "manual", inputID: "msg_compact_manual" });
  send("session.compaction.ended", { reason: "manual", text: "summary", tokens: { input: 1000, output: 100, reasoning: 0, cache: { read: 0, write: 0 } }, cost: 0 });
  let message = adapter.sessionMessages(SESSION).find((item) => item.id === "msg_compact_manual");
  assert.equal(message?.parts.find((part) => part.id === "msg_compact_manual:compaction")?.status, "completed");
  assert.equal(message?.parts.find((part) => part.id === "msg_compact_manual:compaction")?.text, "Conversation compacted");
  assert.equal(message?.status, "completed");

  send("session.compaction.started", { reason: "auto" });
  const autoRunning = events.filter((event): event is Extract<ChatV2Event, { type: "part-upsert" }> =>
    event.type === "part-upsert" && event.part.id.endsWith(":compaction") && event.part.status === "running").at(-1);
  assert.ok(autoRunning, "auto compaction is shown even without an input id");
  send("session.compaction.ended", { reason: "auto", text: "auto summary" });
  const autoMessage = adapter.sessionMessages(SESSION).find((item) => item.id === autoRunning?.messageId);
  assert.equal(autoMessage?.parts.find((part) => part.id.endsWith(":compaction"))?.status, "completed");
  assert.equal(adapter.sessionMessages(SESSION).some((item) => item.parts.some((part) => part.kind === "status" && part.status === "running")), false);
});

test("a missed compaction ended event settles when context usage reports a new compaction", () => {
  const { send, adapter } = createAdapter();
  adapter.setContextUsage(PROJECT, SESSION, { used: 120_000, limit: 1_000_000, compactionCount: 0 }, false);
  send("session.compaction.started", { reason: "manual", inputID: "msg_compact_lost" });
  assert.equal(adapter.sessionMessages(SESSION)[0]?.parts.find((part) => part.id.endsWith(":compaction"))?.status, "running");
  // The SSE connection dropped the ended event, but the next snapshot/usage probe sees the result.
  adapter.setContextUsage(PROJECT, SESSION, { used: 25_000, limit: 1_000_000, compactionCount: 1 }, false);
  const message = adapter.sessionMessages(SESSION).find((item) => item.id === "msg_compact_lost");
  assert.equal(message?.parts.find((part) => part.id === "msg_compact_lost:compaction")?.status, "completed");
  assert.equal(message?.parts.find((part) => part.id === "msg_compact_lost:compaction")?.text, "Conversation compacted");
});

test("replayed SSE events with the same event id are ignored", () => {
  const { events, adapter } = createAdapter();
  const event = {
    id: "evt_fixed",
    type: "session.text.delta",
    data: { sessionID: SESSION, assistantMessageID: "msg_a2", ordinal: 0, delta: "abc" },
  };
  adapter.handleRaw(PROJECT, event);
  const afterFirst = events.length;
  adapter.handleRaw(PROJECT, event);
  assert.equal(events.length, afterFirst);
  const text = events.find((item) => item.type === "part-upsert" && item.part.id === "msg_a2:text:0");
  assert.equal(text && text.type === "part-upsert" ? text.part.text : undefined, "abc");
});

test("one assistant message is never duplicated across steps, text and reasoning", () => {
  const { send, events } = createAdapter();
  send("session.step.started", { assistantMessageID: "msg_a3" });
  send("session.reasoning.started", { assistantMessageID: "msg_a3", ordinal: 0 });
  send("session.reasoning.delta", { assistantMessageID: "msg_a3", ordinal: 0, delta: "think" });
  send("session.reasoning.ended", { assistantMessageID: "msg_a3", ordinal: 0, text: "thinking" });
  send("session.text.started", { assistantMessageID: "msg_a3", ordinal: 0 });
  send("session.text.delta", { assistantMessageID: "msg_a3", ordinal: 0, delta: "answer" });

  const messages = events.filter((event): event is Extract<ChatV2Event, { type: "message-upsert" }> =>
    event.type === "message-upsert" && event.message.role === "assistant");
  assert.equal(new Set(messages.map((event) => event.message.id)).size, 1);
  assert.ok(messages.every((event) => event.message.id === "msg_a3"));
});

test("tool lifecycle accumulates input, reports progress and stores the real output", () => {
  const { send, lastPart } = createAdapter();
  send("session.execution.started", {});
  send("session.tool.input.started", { assistantMessageID: "msg_t1", id: "call_1", name: "bash" });
  send("session.tool.input.delta", { assistantMessageID: "msg_t1", id: "call_1", delta: "{\"command\":" });
  send("session.tool.input.delta", { assistantMessageID: "msg_t1", id: "call_1", delta: "\"ls\"}" });
  send("session.tool.input.ended", { assistantMessageID: "msg_t1", id: "call_1", text: "{\"command\":\"ls\"}" });
  send("session.tool.called", { assistantMessageID: "msg_t1", id: "call_1", input: { command: "ls" } });
  assert.equal(lastPart("call_1")?.toolState, "running");

  send("session.tool.progress", { assistantMessageID: "msg_t1", id: "call_1", metadata: { shellID: "sh_1" } });
  send("session.tool.success", {
    assistantMessageID: "msg_t1",
    id: "call_1",
    content: [{ type: "text", text: "a.txt\nb.txt" }],
    metadata: { status: "completed", exit: 0 },
  });

  const part = lastPart("call_1");
  assert.equal(part?.toolState, "completed");
  assert.equal(part?.input, "{\"command\":\"ls\"}");
  assert.equal(part?.output, "a.txt\nb.txt");
  assert.equal((part?.metadata as Record<string, unknown> | undefined)?.exit, 0);
});

test("failed tool carries the error and never claims success", () => {
  const { send, lastPart } = createAdapter();
  send("session.tool.called", { assistantMessageID: "msg_t2", id: "call_2", input: { command: "nope" } });
  send("session.tool.failed", { assistantMessageID: "msg_t2", id: "call_2", error: { message: "exit 1" }, content: [] });
  const part = lastPart("call_2");
  assert.equal(part?.toolState, "error");
  assert.equal(part?.error, "exit 1");
});

test("execution lifecycle drives the run status and finalizes the assistant message", () => {
  const { send, statuses, events } = createAdapter();
  send("session.execution.started", {});
  send("session.text.started", { assistantMessageID: "msg_s1", ordinal: 0 });
  send("session.text.delta", { assistantMessageID: "msg_s1", ordinal: 0, delta: "hi" });
  send("session.execution.succeeded", {});

  assert.deepEqual(statuses(), ["running", "completed"]);
  const finalMessage = events
    .filter((event): event is Extract<ChatV2Event, { type: "message-upsert" }> => event.type === "message-upsert" && event.message.id === "msg_s1")
    .at(-1);
  assert.equal(finalMessage?.message.status, "completed");
});

test("a late execution-finished event cannot leave a message streaming", () => {
  const { send, events } = createAdapter();
  send("session.text.started", { assistantMessageID: "msg_s2", ordinal: 0 });
  send("session.execution.succeeded", {});
  send("session.text.delta", { assistantMessageID: "msg_s2", ordinal: 0, delta: "late" });
  const message = events
    .filter((event): event is Extract<ChatV2Event, { type: "message-upsert" }> => event.type === "message-upsert" && event.message.id === "msg_s2")
    .at(-1);
  // The status is monotonic: a trailing delta may add text but cannot downgrade `completed`.
  assert.equal(message?.message.status, "completed");
});

test("turn duration covers the whole run, not a single assistant message", () => {
  const { adapter, send } = createAdapter();
  send("session.execution.started", {}, "turn_e1", 1000);
  send("session.text.started", { assistantMessageID: "msg_turn", ordinal: 0 }, "turn_e2", 1100);
  send("session.text.delta", { assistantMessageID: "msg_turn", ordinal: 0, delta: "hi" }, "turn_e3", 2000);
  send("session.execution.succeeded", {}, "turn_e4", 3500);
  assert.deepEqual(adapter.stateSnapshot(PROJECT, SESSION).lastTurn, {
    startedAt: 1000,
    endedAt: 3500,
    durationMs: 2500,
    outcome: "completed",
  });
  // A replayed terminal event must not restart or extend the finished turn.
  send("session.execution.succeeded", {}, "turn_e5", 9000);
  assert.equal(adapter.stateSnapshot(PROJECT, SESSION).lastTurn?.durationMs, 2500);
});

test("failed and interrupted runs record their outcome and duration", () => {
  const failed = createAdapter();
  failed.send("session.execution.started", {}, "fail_e1", 500);
  failed.send("session.execution.failed", { error: "boom" }, "fail_e2", 1700);
  assert.deepEqual(failed.adapter.stateSnapshot(PROJECT, SESSION).lastTurn, {
    startedAt: 500,
    endedAt: 1700,
    durationMs: 1200,
    outcome: "failed",
  });

  const cancelled = createAdapter();
  cancelled.send("session.execution.started", {}, "int_e1", 2000);
  cancelled.send("session.execution.interrupted", {}, "int_e2", 2200);
  assert.deepEqual(cancelled.adapter.stateSnapshot(PROJECT, SESSION).lastTurn, {
    startedAt: 2000,
    endedAt: 2200,
    durationMs: 200,
    outcome: "cancelled",
  });
});

test("a new prompt clears the previous turn duration", () => {
  const { adapter, send } = createAdapter();
  send("session.execution.started", {}, "reset_e1", 1000);
  send("session.execution.succeeded", {}, "reset_e2", 2000);
  assert.ok(adapter.stateSnapshot(PROJECT, SESSION).lastTurn);
  adapter.resetTurn(PROJECT, SESSION);
  assert.equal(adapter.stateSnapshot(PROJECT, SESSION).lastTurn, undefined);
});

test("permission requests keep the run in needs-input until answered", () => {
  const { send, statuses, events } = createAdapter();
  send("session.execution.started", {});
  send("permission.asked", { id: "perm_1", action: "bash", resources: ["rm -rf /tmp/x"], message: "Allow?" });
  send("session.execution.succeeded", {});
  assert.deepEqual(statuses(), ["running", "needs-input"]);
  const state = events.filter((event) => event.type === "session").at(-1);
  assert.equal(state?.type === "session" ? state.state.pendingPermissions.length : 0, 1);

  send("permission.replied", { requestID: "perm_1" });
  const resolved = events.filter((event) => event.type === "session").at(-1);
  assert.equal(resolved?.type === "session" ? resolved.state.pendingPermissions.length : -1, 0);
});

test("forms (questions) behave like permissions", () => {
  const { send, events } = createAdapter();
  send("form.created", { form: { id: "form_1", title: "Which file?", fields: [{ key: "path" }] } });
  const asked = events.filter((event) => event.type === "session").at(-1);
  assert.equal(asked?.type === "session" ? asked.state.status : "", "needs-input");
  assert.equal(asked?.type === "session" ? asked.state.pendingQuestions.length : 0, 1);

  send("form.replied", { id: "form_1" });
  const answered = events.filter((event) => event.type === "session").at(-1);
  assert.equal(answered?.type === "session" ? answered.state.pendingQuestions.length : -1, 0);
});

test("a finished turn clears a stale form instead of keeping a 404 card", () => {
  const { send, events } = createAdapter();
  send("form.created", { form: { id: "form_stale", title: "Old question", fields: [{ key: "path" }] } });
  send("session.execution.started", {});
  send("session.execution.succeeded", {});
  const state = events.filter((event) => event.type === "session").at(-1);
  assert.equal(state?.type === "session" ? state.state.pendingQuestions.length : -1, 0);
  assert.equal(state?.type === "session" ? state.state.status : "", "completed");
  assert.ok(events.some((event) => event.type === "question-resolved" && event.requestId === "form_stale"));
});

test("an incomplete history snapshot keeps completed messages already shown", () => {
  const { adapter } = createAdapter();
  const message = {
    id: "msg_keep",
    sessionId: SESSION,
    role: "assistant" as const,
    status: "completed" as const,
    createdAt: 100,
    parts: [{ id: "msg_keep:text", messageId: "msg_keep", sessionId: SESSION, kind: "text" as const, text: "keep me", status: "completed" }],
  };
  adapter.seedSnapshot(PROJECT, SESSION, [message]);
  assert.equal(adapter.seedSnapshot(PROJECT, SESSION, [], true).length, 1);
  assert.equal(adapter.seedSnapshot(PROJECT, SESSION, [], false).length, 0);
});

test("optimistic user message is echoed immediately and removed when the server rejects it", () => {
  const { adapter, events } = createAdapter();
  adapter.addLocalUserMessage(PROJECT, SESSION, {
    id: "msg_local1",
    sessionId: SESSION,
    role: "user",
    status: "pending",
    parts: [{ id: "msg_local1:text:0", messageId: "msg_local1", sessionId: SESSION, kind: "text", text: "hello" }],
  });
  assert.deepEqual(events.map((event) => event.type), ["message-upsert"]);
  assert.equal(adapter.localMessages(PROJECT, SESSION).length, 1);

  adapter.dropLocalUserMessage(PROJECT, SESSION, "msg_local1");
  assert.deepEqual(events.map((event) => event.type), ["message-upsert", "message-remove"]);
  assert.equal(adapter.localMessages(PROJECT, SESSION).length, 0);
});

test("inbox delivery confirms the optimistic row instead of duplicating it", () => {
  const { adapter, send, events } = createAdapter();
  adapter.addLocalUserMessage(PROJECT, SESSION, {
    id: "msg_local2",
    sessionId: SESSION,
    role: "user",
    status: "pending",
    parts: [{ id: "msg_local2:text:0", messageId: "msg_local2", sessionId: SESSION, kind: "text", text: "hello" }],
  });
  send("session.inbox.enqueued", { inboxID: "msg_local2", item: { type: "user", payload: { text: "hello" } } });
  send("session.inbox.delivered", { inboxID: "msg_local2" });

  const rows = events.filter((event): event is Extract<ChatV2Event, { type: "message-upsert" }> =>
    event.type === "message-upsert" && event.message.role === "user");
  assert.equal(new Set(rows.map((event) => event.message.id)).size, 1);
  assert.equal(rows.at(-1)?.message.status, "completed");
});

test("a mid-run history snapshot is overlaid on live streamed text", () => {
  const { adapter, send, lastPart } = createAdapter();
  send("session.text.started", { assistantMessageID: "msg_h1", ordinal: 0 });
  send("session.text.delta", { assistantMessageID: "msg_h1", ordinal: 0, delta: "partial answer" });

  // History persisted the row before its text: the snapshot must not erase what is on screen.
  const reconciled = adapter.seedSnapshot(PROJECT, SESSION, [
    {
      id: "msg_h1",
      sessionId: SESSION,
      role: "assistant",
      status: "streaming",
      parts: [{ id: "msg_h1:text:0", messageId: "msg_h1", sessionId: SESSION, kind: "text", text: "" }],
    },
  ]);
  assert.equal(reconciled[0]?.parts[0]?.text, "partial answer");

  // The next delta appends to the reconciled value instead of the stale history text.
  send("session.text.delta", { assistantMessageID: "msg_h1", ordinal: 0, delta: " more" });
  assert.equal(lastPart("msg_h1:text:0")?.text, "partial answer more");
});

test("a history snapshot never resurrects finished rows that were removed", () => {
  const { adapter, send } = createAdapter();
  send("session.text.started", { assistantMessageID: "msg_h2", ordinal: 0 });
  send("session.execution.succeeded", {});
  const reconciled = adapter.seedSnapshot(PROJECT, SESSION, []);
  assert.deepEqual(reconciled, []);
});

test("a delivered message stays available to snapshots until history reports it", () => {
  const { adapter, send } = createAdapter();
  const id = "msg_local3";
  adapter.addLocalUserMessage(PROJECT, SESSION, {
    id,
    sessionId: SESSION,
    role: "user",
    status: "pending",
    parts: [{ id: `${id}:text:0`, messageId: id, sessionId: SESSION, kind: "text", text: "hello" }],
  });
  send("session.inbox.delivered", { inboxID: id });
  assert.equal(adapter.localMessages(PROJECT, SESSION).length, 1, "delivery alone must not hide the row from a snapshot");

  const reconciled = adapter.seedSnapshot(PROJECT, SESSION, [
    {
      id,
      sessionId: SESSION,
      role: "user",
      status: "completed",
      parts: [{ id: `${id}:text:0`, messageId: id, sessionId: SESSION, kind: "text", text: "hello" }],
    },
  ]);
  assert.equal(reconciled.length, 1);
  assert.equal(adapter.localMessages(PROJECT, SESSION).length, 0);
});

test("a spurious session.idle during an active execution does not end the run", () => {
  const { send, statuses } = createAdapter();
  send("session.execution.started", {});
  send("session.idle", {});
  assert.deepEqual(statuses(), ["running"]);
  send("session.execution.succeeded", {});
  assert.deepEqual(statuses(), ["running", "completed"]);
});

test("session.idle is accepted as the terminal signal when no execution is open", () => {
  const { send, statuses } = createAdapter();
  send("session.text.started", { assistantMessageID: "msg_idle1", ordinal: 0 });
  assert.deepEqual(statuses(), ["running"]);
  send("session.idle", {});
  assert.deepEqual(statuses(), ["running", "completed"]);
});

test("a step ending does not finish the message and exposes changed files as paths", () => {
  const { send, events, lastPart } = createAdapter();
  send("session.execution.started", {});
  send("session.step.started", { assistantMessageID: "msg_step1" });
  send("session.text.started", { assistantMessageID: "msg_step1", ordinal: 0 });
  send("session.text.delta", { assistantMessageID: "msg_step1", ordinal: 0, delta: "working" });
  send("session.step.ended", { assistantMessageID: "msg_step1", files: ["src/a.ts", "src/b.ts"] });

  const message = events
    .filter((event): event is Extract<ChatV2Event, { type: "message-upsert" }> => event.type === "message-upsert" && event.message.id === "msg_step1")
    .at(-1);
  assert.equal(message?.message.status, "streaming", "a step ending is not the end of the run");
  assert.equal(lastPart("msg_step1:patch:src/a.ts")?.kind, "patch");
  assert.equal(lastPart("msg_step1:patch:src/b.ts")?.text, "src/b.ts");
});

test("model references parse from app model strings and mirror model switches", () => {
  assert.deepEqual(parseModelRef("opencode/big-pickle"), { providerID: "opencode", id: "big-pickle" });
  assert.deepEqual(parseModelRef("openrouter/anthropic/claude-3.5"), { providerID: "openrouter", id: "anthropic/claude-3.5" });
  assert.deepEqual(parseModelRef("openai/gpt-5#high"), { providerID: "openai", id: "gpt-5", variant: "high" });
  assert.deepEqual(parseModelRef("openrouter/anthropic/claude-3.5#low"), { providerID: "openrouter", id: "anthropic/claude-3.5", variant: "low" });
  assert.equal(formatModelRef({ providerID: "openai", id: "gpt-5", variant: "high" }), "openai/gpt-5#high");
  assert.equal(formatModelRef({ providerID: "opencode", id: "big-pickle" }), "opencode/big-pickle");
  assert.deepEqual(parseModelVariants([{ id: "low" }, { id: "high" }, { id: "low" }]), ["low", "high"]);
  assert.deepEqual(parseModelVariants({ low: {}, high: { id: "high" } }), ["low", "high"]);
  assert.equal(parseModelRef("no-provider"), undefined);
  assert.equal(parseModelRef("/missing-provider"), undefined);
  assert.equal(parseModelRef("openai/gpt-5#"), undefined);
  assert.equal(parseModelRef("openai/gpt-5#high#extra"), undefined);
  assert.equal(parseModelRef(undefined), undefined);
  assert.deepEqual(mapModelRef({ providerID: "opencode", id: "big-pickle", variant: "default" }), { providerID: "opencode", id: "big-pickle", variant: "default" });
  assert.equal(mapModelRef({ id: "x" }), undefined);

  const { send, events } = createAdapter();
  send("session.model.selected", { model: { providerID: "opencode", id: "big-pickle", variant: "default" } });
  const sessionEvents = events.filter((event): event is Extract<ChatV2Event, { type: "session" }> => event.type === "session");
  assert.deepEqual(sessionEvents.at(-1)?.state.model, { providerID: "opencode", id: "big-pickle", variant: "default" });
});

test("internal OpenCode background-result synthetic messages are hidden from the transcript", () => {
  assert.equal(mapMessageInfo({
    id: "msg_bg1",
    type: "synthetic",
    sessionID: SESSION,
    text: '<background-result kind="subagent" sessionID="ses_child" state="completed" description="research">Done</background-result>',
  }), null);
  assert.equal(mapMessageInfo({
    id: "msg_bg2",
    type: "synthetic",
    sessionID: SESSION,
    text: "\n  <subagent sessionID=\"ses_child\" state=\"completed\">Done</subagent>",
  }), null);
  const normal = mapMessageInfo({ id: "msg_sys1", type: "synthetic", sessionID: SESSION, text: "visible notice" });
  assert.equal(normal?.parts[0]?.text, "visible notice");
});

test("history messages map user text, assistant content and tool states", () => {
  const user = mapMessageInfo({ id: "msg_u1", type: "user", sessionID: SESSION, text: "hello", time: { created: 10 } });
  assert.equal(user?.role, "user");
  assert.equal(user?.parts[0]?.text, "hello");

  const assistant = mapMessageInfo({
    id: "msg_a9",
    type: "assistant",
    sessionID: SESSION,
    time: { created: 20, completed: 30 },
    content: [
      { type: "text", text: "Here you go" },
      { type: "tool", id: "call_9", name: "bash", state: { status: "completed", input: { command: "ls" }, content: [{ type: "text", text: "file.txt" }] } },
    ],
  });
  assert.equal(assistant?.status, "completed");
  assert.deepEqual(assistant?.parts.map((part) => part.kind), ["text", "tool"]);
  assert.equal(assistant?.parts[1]?.output, "file.txt");
  assert.equal(assistant?.parts[1]?.toolState, "completed");

  const idle = mapMessageInfo({ id: "msg_i1", type: "idle", sessionID: SESSION, outcome: "succeeded", time: { created: 40 } });
  assert.equal(idle, null, "control-plane markers must not become timeline rows");
});

test("restored context prefix is hidden from the timeline but reaches the model", () => {
  const prompt = buildRestoredContextPrompt("User: my name is Alex\n\nAssistant: hello Alex", "what is my name?");
  // The model receives the transcript plus the new message.
  assert.match(prompt, /my name is Alex/);
  assert.ok(prompt.endsWith("what is my name?"));
  // The timeline maps history rows back to what the user actually typed.
  assert.equal(stripRestoredContext(prompt), "what is my name?");
  const mapped = mapMessageInfo({ id: "msg_ctx", type: "user", sessionID: SESSION, time: { created: 10 }, text: prompt });
  assert.equal(mapped?.parts[0]?.text, "what is my name?");
});

test("a lagging history snapshot keeps a just-finished live answer", () => {
  const events: ChatV2Event[] = [];
  let now = 10_000_000;
  const adapter = new V2EventAdapter({ emit: (event) => events.push(event), now: () => now });
  const send = (type: string, data: Record<string, unknown>) =>
    adapter.handleRaw(PROJECT, { id: `evt_${events.length}_${type}`, type, created: now, data: { sessionID: SESSION, ...data } });

  send("session.text.started", { assistantMessageID: "msg_a1", ordinal: 0 });
  send("session.text.delta", { assistantMessageID: "msg_a1", ordinal: 0, delta: "the answer" });
  send("session.execution.succeeded", {});

  // The snapshot raced persistence: only the user message is in history.
  const userRow = {
    id: "msg_u1",
    sessionId: SESSION,
    role: "user" as const,
    status: "completed" as const,
    createdAt: now - 1000,
    parts: [{ id: "msg_u1:text:0", messageId: "msg_u1", sessionId: SESSION, kind: "text" as const, text: "hi", createdAt: now - 1000 }],
  };
  const seeded = adapter.seedSnapshot(PROJECT, SESSION, [userRow], false);
  const answer = seeded.find((message) => message.id === "msg_a1");
  assert.ok(answer, "the completed live answer must not vanish on a lagging snapshot");
  assert.equal(answer?.parts[0]?.text, "the answer");

  // Once history includes it, the live copy is merged by id — no duplicate row.
  const full = [userRow, {
    id: "msg_a1",
    sessionId: SESSION,
    role: "assistant" as const,
    status: "completed" as const,
    createdAt: now,
    parts: [{ id: "msg_a1:text:0", messageId: "msg_a1", sessionId: SESSION, kind: "text" as const, text: "the answer", createdAt: now }],
  }];
  const seededAgain = adapter.seedSnapshot(PROJECT, SESSION, full, false);
  assert.equal(seededAgain.filter((message) => message.id === "msg_a1").length, 1);
});

test("an old message absent from history is still dropped", () => {
  const events: ChatV2Event[] = [];
  let now = 20_000_000;
  const adapter = new V2EventAdapter({ emit: (event) => events.push(event), now: () => now });
  const send = (type: string, data: Record<string, unknown>) =>
    adapter.handleRaw(PROJECT, { id: `evt_${events.length}_${type}`, type, created: now, data: { sessionID: SESSION, ...data } });
  send("session.text.started", { assistantMessageID: "msg_old", ordinal: 0 });
  send("session.text.delta", { assistantMessageID: "msg_old", ordinal: 0, delta: "stale" });
  send("session.execution.succeeded", {});
  now += 20 * 60_000; // the message is older than the 10-minute race window
  const seeded = adapter.seedSnapshot(PROJECT, SESSION, [], false);
  assert.equal(seeded.some((message) => message.id === "msg_old"), false, "history compaction/revert must still be able to drop old rows");
});

test("a stalled SSE stream cannot truncate the persisted answer or revive a finished tool", () => {
  const events: ChatV2Event[] = [];
  let now = 30_000_000;
  const adapter = new V2EventAdapter({ emit: (event) => events.push(event), now: () => now });
  const send = (type: string, data: Record<string, unknown>) =>
    adapter.handleRaw(PROJECT, { id: `evt_${events.length}_${type}`, type, created: now, data: { sessionID: SESSION, ...data } });

  // Live stream: reasoning + tool call + partial answer, then the connection goes silent.
  send("session.text.started", { assistantMessageID: "msg_s", ordinal: 0 });
  send("session.text.delta", { assistantMessageID: "msg_s", ordinal: 0, delta: "Partial answer" });
  send("session.tool.input.started", { assistantMessageID: "msg_s", id: "call_s", name: "shell" });
  send("session.tool.input.ended", { assistantMessageID: "msg_s", id: "call_s", text: "{\"command\":\"ls\"}" });
  send("session.tool.called", { assistantMessageID: "msg_s", id: "call_s", input: { command: "ls" } });

  // The server persisted the whole turn while our stream was silent.
  const history = [{
    id: "msg_s",
    sessionId: SESSION,
    role: "assistant" as const,
    status: "completed" as const,
    createdAt: now,
    parts: [
      { id: "msg_s:text:0", messageId: "msg_s", sessionId: SESSION, kind: "text" as const, text: "Partial answer, with the complete ending.", createdAt: now },
      { id: "call_s", messageId: "msg_s", sessionId: SESSION, kind: "tool" as const, toolName: "shell", toolState: "completed" as const, status: "completed", createdAt: now },
    ],
  }];
  const seeded = adapter.seedSnapshot(PROJECT, SESSION, history, false);
  const assistant = seeded.find((message) => message.id === "msg_s");
  assert.equal(assistant?.parts.find((part) => part.kind === "text")?.text, "Partial answer, with the complete ending.");
  assert.equal(assistant?.parts.find((part) => part.kind === "tool")?.toolState, "completed", "the stale live spinner must not survive");

  // Phone sync reads the adapter rows: they must carry the full answer as well.
  const rows = adapter.sessionMessages(SESSION);
  assert.equal(rows.find((message) => message.id === "msg_s")?.parts.find((part) => part.kind === "text")?.text, "Partial answer, with the complete ending.");
});

test("live parts are visible through sessionMessages before any snapshot", () => {
  const events: ChatV2Event[] = [];
  const adapter = new V2EventAdapter({ emit: (event) => events.push(event), now: () => 1_000 });
  const send = (type: string, data: Record<string, unknown>) =>
    adapter.handleRaw(PROJECT, { id: `evt_${events.length}_${type}`, type, data: { sessionID: SESSION, ...data } });
  send("session.text.started", { assistantMessageID: "msg_live", ordinal: 0 });
  send("session.text.delta", { assistantMessageID: "msg_live", ordinal: 0, delta: "streamed so far" });
  const row = adapter.sessionMessages(SESSION).find((message) => message.id === "msg_live");
  assert.equal(row?.parts.find((part) => part.kind === "text")?.text, "streamed so far");
});

test("background subagent child stays visible on the parent after the parent turn completes", () => {
  const events: ChatV2Event[] = [];
  let now = 500;
  const adapter = new V2EventAdapter({ emit: (event) => events.push(event), now: () => ++now });
  const parent = "ses_parent";
  const child = "ses_child";
  const send = (type: string, data: Record<string, unknown>, sessionID = parent) =>
    adapter.handleRaw(PROJECT, { id: `evt_${events.length}_${type}_${sessionID}`, type, created: now, data: { sessionID, ...data } });

  send("session.execution.started", {});
  send("session.tool.input.started", { assistantMessageID: "msg_p", id: "call_sub", name: "subagent" });
  send("session.tool.input.ended", { assistantMessageID: "msg_p", id: "call_sub", text: "{\"agent\":\"product-analyst\",\"description\":\"Analyze product\"}" });
  send("session.tool.called", { assistantMessageID: "msg_p", id: "call_sub", input: { agent: "product-analyst" } });
  // OpenCode's subagent tool returns immediately with the child session id in metadata.
  send("session.tool.progress", { assistantMessageID: "msg_p", id: "call_sub", metadata: { sessionID: child, status: "running" } });
  assert.equal(adapter.isSubagentSession(PROJECT, child), true);
  assert.deepEqual(
    adapter.stateSnapshot(PROJECT, parent).subagents?.map((item) => ({
      sessionId: item.sessionId,
      agent: item.agent,
      description: item.description,
      status: item.status,
    })),
    [{ sessionId: child, agent: "product-analyst", description: "Analyze product", status: "running" }],
  );

  // The parent turn finishes, but the child is still working: it must not look completed.
  send("session.text.started", { assistantMessageID: "msg_p", ordinal: 0 });
  send("session.execution.succeeded", {});
  assert.equal(adapter.stateSnapshot(PROJECT, parent).status, "completed");
  assert.equal(adapter.stateSnapshot(PROJECT, parent).subagents?.[0]?.status, "running");

  send("session.execution.started", {}, child);
  send("session.execution.succeeded", {}, child);
  assert.equal(adapter.stateSnapshot(PROJECT, parent).subagents?.[0]?.status, "completed");
  assert.ok(
    events.some((event) => event.type === "session" && event.sessionId === parent && event.state.subagents?.some((item) => item.sessionId === child && item.status === "completed")),
    "the parent session receives a state update when the child finishes",
  );
  const childCompletedUpdates = events.filter((event): event is Extract<ChatV2Event, { type: "session" }> =>
    event.type === "session" && event.sessionId === parent
    && Boolean(event.state.subagents?.some((item) => item.sessionId === child && item.status === "completed")));
  const childCompletedUpdate = childCompletedUpdates[childCompletedUpdates.length - 1];
  assert.ok(childCompletedUpdate, "the parent session receives a state update when the child finishes");
  assert.equal(childCompletedUpdate.notify, false,
    "subagent completion refresh must not notify as parent completion");
  assert.ok(events.some((event) => event.type === "session" && event.sessionId === child), "child events stay scoped to the child session");
});

test("a subagent session.created event links the child to its parent", () => {
  const events: ChatV2Event[] = [];
  let now = 900;
  const adapter = new V2EventAdapter({ emit: (event) => events.push(event), now: () => ++now });
  const parent = "ses_parent2";
  const child = "ses_child2";
  adapter.handleRaw(PROJECT, { id: "evt_parent_state", type: "session.created", created: now, data: { sessionID: parent, title: "Orchestrator" } });
  adapter.handleRaw(PROJECT, { id: "evt_child_created", type: "session.created", created: now, data: { sessionID: child, parentID: parent, title: "Analyze product", agent: "product-analyst" } });
  const subagent = adapter.stateSnapshot(PROJECT, parent).subagents?.[0];
  assert.equal(subagent?.sessionId, child);
  assert.equal(subagent?.agent, "product-analyst");
  assert.equal(subagent?.title, "Analyze product");
  assert.equal(subagent?.status, "running");
});

test("an active subagent keeps the server busy and stopping it clears the running state", () => {
  const events: ChatV2Event[] = [];
  let now = 1_200;
  const adapter = new V2EventAdapter({ emit: (event) => events.push(event), now: () => ++now });
  const parent = "ses_parent3";
  const child = "ses_child3";
  adapter.handleRaw(PROJECT, { id: "evt_p3", type: "session.created", created: now, data: { sessionID: parent, title: "Orchestrator" } });
  adapter.handleRaw(PROJECT, { id: "evt_c3", type: "session.created", created: now, data: { sessionID: child, parentID: parent, title: "Product Analyst", agent: "product-analyst" } });
  assert.equal(adapter.hasActiveSubagents(PROJECT), true);
  assert.equal(adapter.hasActiveSubagents("other-project"), false);

  adapter.markSubagentsStopped(PROJECT, new Set([child]));
  assert.equal(adapter.hasActiveSubagents(PROJECT), false);
  assert.equal(adapter.stateSnapshot(PROJECT, parent).subagents?.[0]?.status, "cancelled");
  assert.ok(
    events.some((event) => event.type === "session" && event.sessionId === parent && event.state.subagents?.some((item) => item.sessionId === child && item.status === "cancelled")),
    "the parent receives the cancelled subagent state",
  );
});

test("an unexpectedly stopped server fails in-flight sessions and cancels subagents", () => {
  const events: ChatV2Event[] = [];
  let clock = 1_800;
  const adapter = new V2EventAdapter({ emit: (event) => events.push(event), now: () => ++clock });
  const send = (type: string, data: Record<string, unknown>) =>
    adapter.handleRaw(PROJECT, { id: `evt_srv_${events.length}_${type}`, type, data: { sessionID: SESSION, ...data } });
  send("session.execution.started", {});
  send("session.step.started", { assistantMessageID: "msg_srv" });
  send("session.text.started", { assistantMessageID: "msg_srv", ordinal: 0 });
  send("session.text.delta", { assistantMessageID: "msg_srv", ordinal: 0, delta: "partial" });
  const child = "ses_child_srv";
  adapter.registerSubagent(PROJECT, SESSION, child, { status: "running" });
  adapter.setStatus(PROJECT, "ses_done", "completed");

  const ids = new Set([SESSION, child, "ses_done"]);
  adapter.markSubagentsStopped(PROJECT, ids);
  adapter.markServerStopped(PROJECT, ids, "OpenCode server stopped unexpectedly (code 1): agent exited with code 137");

  const state = adapter.stateSnapshot(PROJECT, SESSION);
  assert.equal(state.status, "failed");
  assert.match(state.error ?? "", /code 137/);
  assert.equal(state.subagents?.[0]?.status, "cancelled");
  assert.equal(adapter.sessionMessages(SESSION).find((message) => message.id === "msg_srv")?.status, "error");
  assert.equal(adapter.stateSnapshot(PROJECT, "ses_done").status, "completed", "finished sessions stay finished");
});

test("a failed child execution clears the active subagent flag", () => {
  const events: ChatV2Event[] = [];
  let now = 1_500;
  const adapter = new V2EventAdapter({ emit: (event) => events.push(event), now: () => ++now });
  const parent = "ses_parent4";
  const child = "ses_child4";
  adapter.handleRaw(PROJECT, { id: "evt_p4", type: "session.created", created: now, data: { sessionID: parent, title: "Orchestrator" } });
  adapter.handleRaw(PROJECT, { id: "evt_c4", type: "session.created", created: now, data: { sessionID: child, parentID: parent, title: "Old child", agent: "product-analyst" } });
  // Simulate the child session info coming back from the restarted server without an active run.
  adapter.handleRaw(PROJECT, { id: "evt_c4_state", type: "session.execution.failed", created: now + 5, data: { sessionID: child, error: "killed" } });
  assert.equal(adapter.stateSnapshot(PROJECT, parent).subagents?.[0]?.status, "failed");
  assert.equal(adapter.hasActiveSubagents(PROJECT), false);
});

test("background job events expose hidden waiting work on the parent session", () => {
  const { adapter, events } = createAdapter();
  adapter.registerSubagent(PROJECT, SESSION, "ses_child_wait", { status: "running" });
  adapter.handleRaw(PROJECT, {
    id: "evt_job_shell_start",
    type: "experimental.job.updated",
    data: {
      info: {
        kind: "shell",
        id: "job_shell",
        sessionID: SESSION,
        status: "running",
        title: "Wait for API response",
        command: "curl https://api.example/status",
        time: { started: 5000 },
      },
    },
  });
  let jobs = adapter.stateSnapshot(PROJECT, SESSION).backgroundJobs ?? [];
  assert.equal(jobs.length, 1);
  assert.equal(jobs[0]?.id, "job_shell");
  assert.equal(jobs[0]?.kind, "shell");
  assert.equal(jobs[0]?.status, "running");
  assert.equal(jobs[0]?.title, "Wait for API response");
  assert.equal(jobs[0]?.command, "curl https://api.example/status");
  assert.equal(jobs[0]?.startedAt, 5000);
  assert.equal(adapter.hasActiveBackgroundJobs(PROJECT), true);
  assert.equal(adapter.hasActiveBackgroundJobsForSession(PROJECT, SESSION), true);
  assert.ok(events.some((event) =>
    event.type === "session" && event.sessionId === SESSION && event.state.backgroundJobs?.[0]?.id === "job_shell"));
  assert.ok(events.filter((event) => event.type === "session" && event.state.backgroundJobs?.length)
    .every((event) => event.type === "session" && event.notify === false),
  "background job refresh events must not trigger completion notifications");

  // Jobs owned by a child subagent are part of the parent's visible waiting work too.
  adapter.handleRaw(PROJECT, {
    id: "evt_job_child_start",
    type: "experimental.job.updated",
    data: {
      info: {
        kind: "subagent",
        id: "job_child",
        sessionID: "ses_child_wait",
        status: "running",
        childSessionID: "ses_child_wait",
        agent: "researcher",
        description: "Check API",
        time: { started: 6000 },
      },
    },
  });
  jobs = adapter.stateSnapshot(PROJECT, SESSION).backgroundJobs ?? [];
  assert.deepEqual(jobs.map((job) => job.id), ["job_shell", "job_child"]);
  assert.equal(jobs[1]?.childSessionId, "ses_child_wait");
  assert.equal(jobs[1]?.agent, "researcher");
  assert.ok(events.some((event) =>
    event.type === "session" && event.sessionId === SESSION && event.state.backgroundJobs?.length === 2),
    "a child job update notifies the parent session");

  adapter.handleRaw(PROJECT, {
    id: "evt_job_shell_done",
    type: "experimental.job.updated",
    data: {
      info: {
        kind: "shell",
        id: "job_shell",
        sessionID: SESSION,
        status: "completed",
        title: "Wait for API response",
        time: { started: 5000, completed: 7000 },
      },
    },
  });
  jobs = adapter.stateSnapshot(PROJECT, SESSION).backgroundJobs ?? [];
  assert.equal(jobs[0]?.status, "completed");
  assert.equal(jobs[0]?.completedAt, 7000);
  assert.equal(adapter.hasActiveBackgroundJobsForSession(PROJECT, SESSION), true, "child job is still running");

  // Authoritative empty list clears stale/completed jobs for the session subtree.
  adapter.seedBackgroundJobs(PROJECT, SESSION, []);
  assert.deepEqual(adapter.stateSnapshot(PROJECT, SESSION).backgroundJobs, []);
  assert.equal(adapter.hasActiveBackgroundJobs(PROJECT), false);
});

test("stopping the server cancels running background jobs", () => {
  const { adapter } = createAdapter();
  adapter.seedBackgroundJobs(PROJECT, SESSION, [{
    kind: "image",
    id: "job_img",
    sessionID: SESSION,
    status: "running",
    title: "Generate cover",
    path: "cover.png",
    time: { started: 1000 },
  }]);
  assert.equal(adapter.stateSnapshot(PROJECT, SESSION).backgroundJobs?.[0]?.status, "running");
  adapter.markBackgroundJobsStopped(PROJECT);
  const job = adapter.stateSnapshot(PROJECT, SESSION).backgroundJobs?.[0];
  assert.equal(job?.status, "cancelled");
  assert.ok(job?.completedAt);
  assert.equal(adapter.hasActiveBackgroundJobs(PROJECT), false);
});

test("shell events update the owning assistant message instead of creating phantom rows", () => {
  const events: ChatV2Event[] = [];
  const adapter = new V2EventAdapter({ emit: (event) => events.push(event), now: () => 1_000 });
  const send = (type: string, data: Record<string, unknown>) =>
    adapter.handleRaw(PROJECT, { id: `evt_${events.length}_${type}`, type, data: { sessionID: SESSION, ...data } });
  send("session.step.started", { assistantMessageID: "msg_shell", agent: "build" });
  send("session.tool.input.started", { assistantMessageID: "msg_shell", id: "call_shell", name: "shell" });
  send("session.tool.input.ended", { assistantMessageID: "msg_shell", id: "call_shell", text: "{\"command\":\"ls\"}" });
  send("session.tool.called", { assistantMessageID: "msg_shell", id: "call_shell", input: { command: "ls" } });
  send("shell.created", { info: { id: "sh_1", command: "ls", cwd: "/tmp", metadata: { callID: "call_shell" } } });
  adapter.handleRaw(PROJECT, { id: "evt_shell_exit", type: "shell.exited", data: { id: "sh_1", exit: 0, status: "exited" } });

  const partEvents = events.filter((event): event is Extract<ChatV2Event, { type: "part-upsert" }> => event.type === "part-upsert");
  assert.ok(partEvents.length > 0);
  assert.ok(partEvents.every((event) => event.messageId === "msg_shell"), "no part event may be keyed by the tool call id");
  assert.deepEqual(adapter.sessionMessages(SESSION).map((message) => message.id), ["msg_shell"]);
  const tool = adapter.sessionMessages(SESSION)[0].parts.find((part) => part.id === "call_shell");
  assert.equal(tool?.toolState, "completed");
});

function openCodeUsage(input: number, output: number, cost?: number) {
  return {
    ...(cost !== undefined ? { cost } : {}),
    tokens: { input, output, reasoning: 0, cache: { read: 0, write: 0 } },
  };
}

test("usage is attributed to sequential tasks with orchestrator deltas", () => {
  const { adapter, send } = createAdapter();
  adapter.addLocalUserMessage(PROJECT, SESSION, {
    id: "msg_task1",
    sessionId: SESSION,
    role: "user",
    status: "pending",
    createdAt: 100,
    parts: [{ id: "msg_task1:text:0", messageId: "msg_task1", sessionId: SESSION, kind: "text", text: "first", createdAt: 100 }],
  });
  send("session.execution.started", {}, "task1_start", 100);
  send("session.usage.updated", openCodeUsage(1000, 200, 0.05), "task1_usage", 200);
  send("session.execution.succeeded", {}, "task1_done", 300);

  let state = adapter.stateSnapshot(PROJECT, SESSION);
  assert.equal(state.tasks?.length, 1);
  assert.equal(state.tasks?.[0]?.id, "msg_task1");
  assert.equal(state.tasks?.[0]?.orchestrator.input, 1000);
  assert.equal(state.tasks?.[0]?.total.cost, 0.05);
  assert.equal(state.tasks?.[0]?.completedAt, 300);

  adapter.addLocalUserMessage(PROJECT, SESSION, {
    id: "msg_task2",
    sessionId: SESSION,
    role: "user",
    status: "pending",
    createdAt: 400,
    parts: [{ id: "msg_task2:text:0", messageId: "msg_task2", sessionId: SESSION, kind: "text", text: "second", createdAt: 400 }],
  });
  send("session.execution.started", {}, "task2_start", 400);
  // Cumulative server totals: the second task gets only the difference.
  send("session.usage.updated", openCodeUsage(2000, 500, 0.11), "task2_usage", 500);
  send("session.execution.succeeded", {}, "task2_done", 600);

  state = adapter.stateSnapshot(PROJECT, SESSION);
  assert.deepEqual(state.tasks?.map((task) => task.id), ["msg_task1", "msg_task2"]);
  assert.equal(state.tasks?.[0]?.orchestrator.input, 1000);
  assert.equal(state.tasks?.[0]?.orchestrator.output, 200);
  assert.equal(state.tasks?.[1]?.orchestrator.input, 1000);
  assert.equal(state.tasks?.[1]?.orchestrator.output, 300);
  assert.equal(state.tasks?.[1]?.total.cost, 0.06);
  assert.equal(state.usage?.orchestrator.input, 2000);
  assert.equal(state.usage?.total.input, 2000);
});

test("nested subagent usage is attributed to the active task and stays open until children finish", () => {
  const { adapter, events, send } = createAdapter();
  adapter.addLocalUserMessage(PROJECT, SESSION, {
    id: "msg_parent_task",
    sessionId: SESSION,
    role: "user",
    status: "pending",
    createdAt: 100,
    parts: [{ id: "msg_parent_task:text:0", messageId: "msg_parent_task", sessionId: SESSION, kind: "text", text: "research", createdAt: 100 }],
  });
  send("session.execution.started", {}, "p_start", 100);
  send("session.usage.updated", openCodeUsage(1000, 100, 0.04), "p_usage", 150);

  const child = "ses_usage_child";
  const grandchild = "ses_usage_grand";
  adapter.handleRaw(PROJECT, { id: "child_created", type: "session.created", created: 200, data: { sessionID: child, parentID: SESSION, title: "Researcher", agent: "researcher" } });
  adapter.handleRaw(PROJECT, { id: "child_usage", type: "session.usage.updated", created: 210, data: { sessionID: child, ...openCodeUsage(300, 50, 0.02) } });
  adapter.handleRaw(PROJECT, { id: "grand_created", type: "session.created", created: 220, data: { sessionID: grandchild, parentID: child, title: "Coder", agent: "coder" } });
  adapter.handleRaw(PROJECT, { id: "grand_usage", type: "session.usage.updated", created: 230, data: { sessionID: grandchild, ...openCodeUsage(200, 25, 0.01) } });

  let state = adapter.stateSnapshot(PROJECT, SESSION);
  assert.equal(state.usage?.orchestrator.input, 1000);
  assert.equal(state.usage?.subagents.input, 500);
  assert.equal(state.usage?.total.input, 1500);
  assert.equal(state.usage?.total.output, 175);
  const task = state.tasks?.[0];
  assert.equal(task?.subagents.length, 2);
  const childEntry = task?.subagents.find((item) => item.sessionId === child);
  const grandEntry = task?.subagents.find((item) => item.sessionId === grandchild);
  assert.equal(childEntry?.parentSessionId, SESSION);
  assert.equal(grandEntry?.parentSessionId, child);
  assert.equal(grandEntry?.usage.input, 200);
  assert.equal(task?.total.input, 1500);
  assert.equal(task?.total.cost, 0.07);
  assert.ok(
    events.some((event) => event.type === "session" && event.sessionId === SESSION && event.usageOnly && event.notify === false && event.state.usage?.total.input === 1500),
    "parent gets a silent usage-only state update",
  );

  // Parent execution finished while both child sessions still run: task stays open.
  send("session.execution.succeeded", {}, "p_done", 250);
  state = adapter.stateSnapshot(PROJECT, SESSION);
  assert.equal(state.tasks?.[0]?.completedAt, undefined);

  adapter.handleRaw(PROJECT, { id: "child_start", type: "session.execution.started", created: 300, data: { sessionID: child } });
  adapter.handleRaw(PROJECT, { id: "child_done", type: "session.execution.succeeded", created: 310, data: { sessionID: child } });
  adapter.handleRaw(PROJECT, { id: "grand_start", type: "session.execution.started", created: 400, data: { sessionID: grandchild } });
  adapter.handleRaw(PROJECT, { id: "grand_done", type: "session.execution.succeeded", created: 410, data: { sessionID: grandchild } });
  state = adapter.stateSnapshot(PROJECT, SESSION);
  assert.ok(state.tasks?.[0]?.completedAt, "task completes once all nested subagents finish");
});

test("a running background job keeps the task open until it finishes", () => {
  const { adapter, send } = createAdapter();
  adapter.addLocalUserMessage(PROJECT, SESSION, {
    id: "msg_bg",
    sessionId: SESSION,
    role: "user",
    status: "pending",
    createdAt: 100,
    parts: [{ id: "msg_bg:text:0", messageId: "msg_bg", sessionId: SESSION, kind: "text", text: "generate", createdAt: 100 }],
  });
  send("session.execution.started", {}, "bg_start", 100);
  send("session.usage.updated", openCodeUsage(400, 40, 0.01), "bg_usage", 150);
  adapter.handleRaw(PROJECT, {
    id: "bg_job_start",
    type: "experimental.job.updated",
    data: { info: { kind: "image", id: "job_bg", sessionID: SESSION, status: "running", title: "Generate cover", time: { started: 120 } } },
  });
  send("session.execution.succeeded", {}, "bg_done", 200);
  let state = adapter.stateSnapshot(PROJECT, SESSION);
  assert.equal(state.tasks?.[0]?.completedAt, undefined);
  adapter.handleRaw(PROJECT, {
    id: "bg_job_done",
    type: "experimental.job.updated",
    data: { info: { kind: "image", id: "job_bg", sessionID: SESSION, status: "completed", title: "Generate cover", time: { started: 120, completed: 300 } } },
  });
  state = adapter.stateSnapshot(PROJECT, SESSION);
  assert.equal(state.tasks?.[0]?.completedAt, 200, "task completion keeps the turn terminal timestamp");
});

test("fallback step events accumulate usage when cumulative events are absent", () => {
  const { adapter, send } = createAdapter();
  adapter.addLocalUserMessage(PROJECT, SESSION, {
    id: "msg_fallback",
    sessionId: SESSION,
    role: "user",
    status: "pending",
    createdAt: 100,
    parts: [{ id: "msg_fallback:text:0", messageId: "msg_fallback", sessionId: SESSION, kind: "text", text: "work", createdAt: 100 }],
  });
  send("session.execution.started", {}, "fb_start", 100);
  send("session.step.ended", { assistantMessageID: "msg_a", ...openCodeUsage(300, 60, 0.02), finish: "stop" }, "fb_step", 200);
  const state = adapter.stateSnapshot(PROJECT, SESSION);
  assert.equal(state.usage?.orchestrator.input, 300);
  assert.equal(state.tasks?.[0]?.orchestrator.input, 300);
  assert.equal(state.usage?.total.cost, 0.02);
});

test("history snapshot seeds task usage and merges cached task attribution", () => {
  const { adapter } = createAdapter();
  adapter.seedUsageFromCache(PROJECT, SESSION, {
    total: { input: 900, output: 100, reasoning: 0, cacheRead: 0, cacheWrite: 0, cost: 0.04 },
    orchestrator: { input: 900, output: 100, reasoning: 0, cacheRead: 0, cacheWrite: 0, cost: 0.04 },
    subagents: { input: 0, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0, cost: 0 },
  }, [{
    id: "msg_old",
    startedAt: 100,
    completedAt: 200,
    orchestrator: { input: 900, output: 100, reasoning: 0, cacheRead: 0, cacheWrite: 0, cost: 0.04 },
    subagents: [],
    total: { input: 900, output: 100, reasoning: 0, cacheRead: 0, cacheWrite: 0, cost: 0.04 },
  }]);
  adapter.seedUsageSnapshot(PROJECT, SESSION, {
    infoUsage: { input: 1200, output: 150, reasoning: 0, cacheRead: 0, cacheWrite: 0, cost: 0.055 },
    messages: [
      { id: "msg_old", sessionId: SESSION, role: "user", createdAt: 100, parts: [{ id: "msg_old:text", messageId: "msg_old", sessionId: SESSION, kind: "text", text: "one" }] },
      { id: "msg_a1", sessionId: SESSION, role: "assistant", createdAt: 150, parts: [], usage: { input: 900, output: 100, reasoning: 0, cacheRead: 0, cacheWrite: 0, cost: 0.04 } },
      { id: "msg_new", sessionId: SESSION, role: "user", createdAt: 500, parts: [{ id: "msg_new:text", messageId: "msg_new", sessionId: SESSION, kind: "text", text: "two" }] },
      { id: "msg_a2", sessionId: SESSION, role: "assistant", createdAt: 550, parts: [], usage: { input: 300, output: 50, reasoning: 0, cacheRead: 0, cacheWrite: 0, cost: 0.015 } },
    ],
  });
  const state = adapter.stateSnapshot(PROJECT, SESSION);
  assert.deepEqual(state.tasks?.map((task) => task.id), ["msg_old", "msg_new"]);
  assert.equal(state.tasks?.[0]?.orchestrator.input, 900, "cached task usage is preserved");
  assert.equal(state.tasks?.[1]?.orchestrator.input, 300, "new history task gets its own delta");
  assert.equal(state.usage?.orchestrator.input, 1200);
});

test("replayed usage events do not double count", () => {
  const { adapter } = createAdapter();
  const event = { id: "usage_replay", type: "session.usage.updated", data: { sessionID: SESSION, ...openCodeUsage(100, 10, 0.01) } };
  adapter.handleRaw(PROJECT, event);
  adapter.handleRaw(PROJECT, event);
  const state = adapter.stateSnapshot(PROJECT, SESSION);
  assert.equal(state.usage?.orchestrator.input, 100);
  assert.equal(state.usage?.total.cost, 0.01);
});
