import test from "node:test";
import assert from "node:assert/strict";
import { applyV2Event, compactReminderLevel, contextUsageLevel, mergeV2Snapshot, emptySessionState, emptySnapshot, sessionWeight, SESSION_WEIGHT_DANGER_BYTES, SESSION_WEIGHT_WARN_BYTES } from "../../src/chatV2Store";
import type { ChatV2Event, ChatV2Message, ChatV2Part, ChatV2Snapshot } from "../../src/types";

const PROJECT = "demo";
const SESSION = "ses_store";

function part(id: string, messageId: string, text: string, kind: ChatV2Part["kind"] = "text"): ChatV2Part {
  return { id, messageId, sessionId: SESSION, kind, text };
}

function userMessage(id: string, text: string, createdAt = 100): ChatV2Message {
  return {
    id,
    sessionId: SESSION,
    role: "user",
    status: "pending",
    createdAt,
    parts: [part(`${id}:text:0`, id, text)],
  };
}

function apply(events: ChatV2Event[]): ChatV2Snapshot {
  return events.reduce<ChatV2Snapshot | undefined>((current, event) => applyV2Event(current, event), undefined) as ChatV2Snapshot;
}

test("a part that arrives before its message creates one placeholder row, later filled in place", () => {
  const snapshot = apply([
    { type: "part-upsert", projectName: PROJECT, sessionId: SESSION, messageId: "msg_a1", part: part("msg_a1:text:0", "msg_a1", "Hel") },
    { type: "message-upsert", projectName: PROJECT, sessionId: SESSION, message: { id: "msg_a1", sessionId: SESSION, role: "assistant", status: "streaming", parts: [] } },
  ]);
  assert.equal(snapshot.messages.length, 1);
  assert.equal(snapshot.messages[0].role, "assistant");
  assert.equal(snapshot.messages[0].parts.length, 1);
  assert.equal(snapshot.messages[0].parts[0].text, "Hel");
});

test("streaming parts carry the full value, so applying them never concatenates duplicates", () => {
  const snapshot = apply([
    { type: "part-upsert", projectName: PROJECT, sessionId: SESSION, messageId: "msg_a2", part: part("msg_a2:text:0", "msg_a2", "Hello") },
    { type: "part-upsert", projectName: PROJECT, sessionId: SESSION, messageId: "msg_a2", part: part("msg_a2:text:0", "msg_a2", "Hello world") },
  ]);
  assert.equal(snapshot.messages[0].parts[0].text, "Hello world");
  assert.equal(snapshot.messages.length, 1);
});

test("message-remove drops the optimistic row", () => {
  const snapshot = apply([
    { type: "message-upsert", projectName: PROJECT, sessionId: SESSION, message: userMessage("msg_u1", "hi") },
    { type: "message-remove", projectName: PROJECT, sessionId: SESSION, messageId: "msg_u1" },
  ]);
  assert.deepEqual(snapshot.messages, []);
});

test("snapshot messages are ordered chronologically even if delivered out of order", () => {
  const snapshot = apply([
    {
      type: "snapshot",
      projectName: PROJECT,
      sessionId: SESSION,
      snapshot: {
        projectName: PROJECT,
        sessionId: SESSION,
        state: emptySessionState(SESSION),
        messages: [userMessage("msg_b", "second", 200), userMessage("msg_a", "first", 100)],
      },
    },
  ]);
  assert.deepEqual(snapshot.messages.map((message) => message.id), ["msg_a", "msg_b"]);
});

test("a slow REST snapshot cannot resurrect `running` over a live `completed`", () => {
  const live = apply([
    { type: "session", projectName: PROJECT, sessionId: SESSION, state: { ...emptySessionState(SESSION), status: "running" } },
    { type: "message-upsert", projectName: PROJECT, sessionId: SESSION, message: userMessage("msg_u2", "hi", 100) },
    { type: "session", projectName: PROJECT, sessionId: SESSION, state: { ...emptySessionState(SESSION), status: "completed" } },
  ]);
  const staleSnapshot: ChatV2Snapshot = {
    projectName: PROJECT,
    sessionId: SESSION,
    state: { ...emptySessionState(SESSION), status: "running" },
    messages: [userMessage("msg_u2", "hi", 100)],
  };
  const merged = mergeV2Snapshot(live, staleSnapshot);
  assert.equal(merged.state.status, "completed");
});

test("a cache snapshot without subagents does not erase a live running subagent", () => {
  const subagent = {
    sessionId: "ses_child",
    agent: "product-analyst",
    description: "Analyze product",
    status: "running" as const,
    startedAt: 100,
  };
  const live = apply([
    { type: "session", projectName: PROJECT, sessionId: SESSION, state: { ...emptySessionState(SESSION), status: "completed", subagents: [subagent] } },
  ]);
  const cacheSnapshot: ChatV2Snapshot = {
    projectName: PROJECT,
    sessionId: SESSION,
    state: { ...emptySessionState(SESSION), status: "stale" },
    messages: [],
  };
  const merged = mergeV2Snapshot(live, cacheSnapshot);
  assert.equal(merged.state.subagents?.length, 1);
  assert.equal(merged.state.subagents?.[0]?.status, "running");
});

test("a cache snapshot without a turn summary does not erase live Agent time", () => {
  const lastTurn = { startedAt: 100, endedAt: 2500, durationMs: 2400, outcome: "completed" as const };
  const live = apply([
    { type: "message-upsert", projectName: PROJECT, sessionId: SESSION, message: userMessage("msg_u5", "hi", 100) },
    { type: "session", projectName: PROJECT, sessionId: SESSION, state: { ...emptySessionState(SESSION), status: "completed", lastTurn } },
  ]);
  const cacheSnapshot: ChatV2Snapshot = {
    projectName: PROJECT,
    sessionId: SESSION,
    state: { ...emptySessionState(SESSION), status: "idle" },
    messages: [userMessage("msg_u5", "hi", 100)],
  };
  const merged = mergeV2Snapshot(live, cacheSnapshot);
  assert.deepEqual(merged.state.lastTurn, lastTurn);
});

test("a partial server snapshot cannot erase a live completed answer", () => {
  const live = apply([
    { type: "message-upsert", projectName: PROJECT, sessionId: SESSION, message: userMessage("msg_u_partial", "hello", 100) },
    { type: "message-upsert", projectName: PROJECT, sessionId: SESSION, message: { id: "msg_a_partial", sessionId: SESSION, role: "assistant", status: "completed", createdAt: 200, parts: [part("msg_a_partial:text:0", "msg_a_partial", "full answer")] } },
  ]);
  const partial: ChatV2Snapshot = {
    projectName: PROJECT,
    sessionId: SESSION,
    state: { ...emptySessionState(SESSION), status: "completed" },
    messages: [userMessage("msg_u_partial", "hello", 100)],
  };
  const applied = applyV2Event(live, { type: "snapshot", projectName: PROJECT, sessionId: SESSION, source: "server", snapshot: partial });
  assert.ok(applied.messages.some((message) => message.id === "msg_a_partial"));
});

test("merging keeps streamed parts and the optimistic row the snapshot does not know yet", () => {
  const live = apply([
    { type: "message-upsert", projectName: PROJECT, sessionId: SESSION, message: userMessage("msg_u3", "my prompt", 300) },
    { type: "part-upsert", projectName: PROJECT, sessionId: SESSION, messageId: "msg_a3", part: part("msg_a3:text:0", "msg_a3", "partial answer") },
  ]);
  const snapshot: ChatV2Snapshot = {
    projectName: PROJECT,
    sessionId: SESSION,
    state: emptySessionState(SESSION),
    messages: [{ id: "msg_a3", sessionId: SESSION, role: "assistant", status: "streaming", createdAt: 310, parts: [] }],
  };
  const merged = mergeV2Snapshot(live, snapshot);
  assert.ok(merged.messages.some((message) => message.id === "msg_u3"), "optimistic user message survives the merge");
  assert.equal(merged.messages.find((message) => message.id === "msg_a3")?.parts[0]?.text, "partial answer");
});

test("merging into an empty store just adopts the snapshot", () => {
  const snapshot: ChatV2Snapshot = {
    projectName: PROJECT,
    sessionId: SESSION,
    state: { ...emptySessionState(SESSION), status: "completed" },
    messages: [userMessage("msg_u4", "hi", 100)],
  };
  assert.deepEqual(mergeV2Snapshot(undefined, snapshot), snapshot);
  const blank = emptySnapshot(PROJECT, SESSION);
  assert.equal(mergeV2Snapshot(blank, snapshot).state.status, "completed");
});

test("a cache snapshot cannot overwrite fresher live text (cache-first race)", () => {
  const live = apply([
    {
      type: "message-upsert",
      projectName: PROJECT,
      sessionId: SESSION,
      message: {
        id: "msg_race",
        sessionId: SESSION,
        role: "assistant",
        status: "streaming",
        createdAt: 100,
        parts: [part("msg_race:text:0", "msg_race", "fresh live text")],
      },
    },
    { type: "session", projectName: PROJECT, sessionId: SESSION, state: { ...emptySessionState(SESSION), status: "running" } },
  ]);
  const cached: ChatV2Snapshot = {
    projectName: PROJECT,
    sessionId: SESSION,
    state: { ...emptySessionState(SESSION), status: "stale" },
    messages: [{
      id: "msg_race",
      sessionId: SESSION,
      role: "assistant",
      status: "completed",
      createdAt: 100,
      parts: [part("msg_race:text:0", "msg_race", "old cached text")],
    }],
  };
  const merged = applyV2Event(live, { type: "snapshot", projectName: PROJECT, sessionId: SESSION, source: "cache", snapshot: cached });
  assert.equal(merged.messages[0].parts[0].text, "fresh live text", "live text must win over an older cache snapshot");
  assert.equal(merged.state.status, "running", "live run status must not regress to stale");
});

test("an authoritative snapshot clears a stale placeholder even with fewer messages", () => {
  const cached = apply([{
    type: "snapshot",
    projectName: PROJECT,
    sessionId: SESSION,
    source: "cache",
    snapshot: {
      projectName: PROJECT,
      sessionId: SESSION,
      state: { ...emptySessionState(SESSION), status: "stale" },
      messages: [userMessage("msg_old", "prior conversation", 100)],
    },
  }]);
  assert.equal(cached.state.status, "stale");
  // A lost session was recreated in OpenCode: the server snapshot is empty, the cached rows stay.
  const merged = applyV2Event(cached, {
    type: "snapshot",
    projectName: PROJECT,
    sessionId: SESSION,
    source: "server",
    snapshot: {
      projectName: PROJECT,
      sessionId: SESSION,
      state: { ...emptySessionState(SESSION), status: "idle" },
      messages: [],
    },
  });
  assert.equal(merged.state.status, "idle", "refreshing… must not survive an authoritative snapshot");
  assert.equal(merged.messages[0]?.id, "msg_old", "local history is still shown");
});

test("a server snapshot stays authoritative and replaces cached/live content", () => {
  const live = apply([
    {
      type: "message-upsert",
      projectName: PROJECT,
      sessionId: SESSION,
      message: {
        id: "msg_server",
        sessionId: SESSION,
        role: "assistant",
        status: "streaming",
        createdAt: 100,
        parts: [part("msg_server:text:0", "msg_server", "local optimistic")],
      },
    },
  ]);
  const authoritative: ChatV2Snapshot = {
    projectName: PROJECT,
    sessionId: SESSION,
    state: { ...emptySessionState(SESSION), status: "completed" },
    messages: [{
      id: "msg_server",
      sessionId: SESSION,
      role: "assistant",
      status: "completed",
      createdAt: 100,
      parts: [part("msg_server:text:0", "msg_server", "server truth")],
    }],
  };
  const applied = applyV2Event(live, { type: "snapshot", projectName: PROJECT, sessionId: SESSION, source: "server", snapshot: authoritative });
  assert.equal(applied.messages[0].parts[0].text, "server truth");
  assert.equal(applied.state.status, "completed");
});

test("reapplying a server snapshot does not duplicate rows", () => {
  const snapshot: ChatV2Snapshot = {
    projectName: PROJECT,
    sessionId: SESSION,
    state: { ...emptySessionState(SESSION), status: "completed" },
    messages: [{
      id: "msg_repeat",
      sessionId: SESSION,
      role: "assistant",
      status: "completed",
      createdAt: 100,
      parts: [part("msg_repeat:text:0", "msg_repeat", "answer")],
    }],
  };
  const first = applyV2Event(undefined, { type: "snapshot", projectName: PROJECT, sessionId: SESSION, source: "server", snapshot });
  const second = applyV2Event(first, { type: "snapshot", projectName: PROJECT, sessionId: SESSION, source: "server", snapshot });
  assert.equal(second.messages.length, 1);
  assert.equal(second.messages[0].parts.length, 1);
});

test("permission and question events move the session into needs-input and back", () => {
  const withPermission = apply([
    { type: "permission", projectName: PROJECT, sessionId: SESSION, request: { id: "perm_1", sessionId: SESSION, action: "bash", resources: ["ls"] } },
  ]);
  assert.equal(withPermission.state.status, "needs-input");
  assert.equal(withPermission.state.pendingPermissions.length, 1);

  const resolved = applyV2Event(withPermission, { type: "permission-resolved", projectName: PROJECT, sessionId: SESSION, requestId: "perm_1" });
  assert.equal(resolved.state.pendingPermissions.length, 0);

  const withQuestion = applyV2Event(resolved, {
    type: "question",
    projectName: PROJECT,
    sessionId: SESSION,
    request: { id: "form_1", sessionID: SESSION, title: "Which?", fields: [] },
  });
  assert.equal(withQuestion.state.pendingQuestions.length, 1);
  const answered = applyV2Event(withQuestion, { type: "question-resolved", projectName: PROJECT, sessionId: SESSION, requestId: "form_1" });
  assert.equal(answered.state.pendingQuestions.length, 0);
});

test("duplicate permission events do not stack cards", () => {
  const request = { id: "perm_2", sessionId: SESSION, action: "bash", resources: ["ls"] };
  const snapshot = apply([
    { type: "permission", projectName: PROJECT, sessionId: SESSION, request },
    { type: "permission", projectName: PROJECT, sessionId: SESSION, request },
  ]);
  assert.equal(snapshot.state.pendingPermissions.length, 1);
});

test("error events surface a failed run without touching the message list", () => {
  const snapshot = apply([
    { type: "message-upsert", projectName: PROJECT, sessionId: SESSION, message: userMessage("msg_u5", "hi") },
    { type: "error", projectName: PROJECT, sessionId: SESSION, error: "boom" },
  ]);
  assert.equal(snapshot.state.status, "failed");
  assert.equal(snapshot.state.error, "boom");
  assert.equal(snapshot.messages.length, 1);
});

test("a lagging server snapshot cannot remove a live answer that is still streaming", () => {
  let store = apply([
    {
      type: "message-upsert",
      projectName: PROJECT,
      sessionId: SESSION,
      message: userMessage("msg_u1", "hi", 100),
    },
    {
      type: "part-upsert",
      projectName: PROJECT,
      sessionId: SESSION,
      messageId: "msg_a1",
      part: part("msg_a1:text:0", "msg_a1", "the answer"),
    },
  ]);
  // The server snapshot raced persistence and only has the user row.
  const merged = applyV2Event(store, {
    type: "snapshot",
    projectName: PROJECT,
    sessionId: SESSION,
    source: "server",
    snapshot: {
      projectName: PROJECT,
      sessionId: SESSION,
      state: { ...emptySessionState(SESSION), status: "running" },
      messages: [userMessage("msg_u1", "hi", 100)],
    },
  });
  assert.equal(merged.messages.some((message) => message.role === "assistant"), true, "the streamed answer must stay visible");
  assert.equal(merged.messages.find((message) => message.role === "user")?.id, "msg_u1");
});

test("merging a full snapshot over a stalled live stream restores the answer, tool state and status", () => {
  const live = apply([
    { type: "message-upsert", projectName: PROJECT, sessionId: SESSION, message: userMessage("msg_u", "hi", 100) },
    { type: "message-upsert", projectName: PROJECT, sessionId: SESSION, message: { id: "msg_a", sessionId: SESSION, role: "assistant", status: "streaming", createdAt: 200, parts: [] } },
  ]);
  // Live state is stuck mid-answer: partial text, running tool, run still "running".
  const stuck = applyV2Event({ ...live, state: { ...emptySessionState(SESSION), status: "running" } }, {
    type: "snapshot",
    projectName: PROJECT,
    sessionId: SESSION,
    source: "cache",
    snapshot: {
      projectName: PROJECT,
      sessionId: SESSION,
      state: { ...emptySessionState(SESSION), status: "stale" },
      messages: [
        userMessage("msg_u", "hi", 100),
        {
          id: "msg_a",
          sessionId: SESSION,
          role: "assistant",
          status: "streaming",
          createdAt: 200,
          parts: [
            { id: "msg_a:text:0", messageId: "msg_a", sessionId: SESSION, kind: "text", text: "Partial", status: "streaming" },
            { id: "call_1", messageId: "msg_a", sessionId: SESSION, kind: "tool", toolName: "shell", toolState: "running", status: "running" },
          ],
        },
      ],
    },
  });
  // The authoritative snapshot (same message count) has the full answer and terminal status.
  const full: ChatV2Snapshot = {
    projectName: PROJECT,
    sessionId: SESSION,
    state: { ...emptySessionState(SESSION), status: "completed", lastTurn: { startedAt: 100, endedAt: 300, durationMs: 200, outcome: "completed" } },
    messages: [
      userMessage("msg_u", "hi", 100),
      {
        id: "msg_a",
        sessionId: SESSION,
        role: "assistant",
        status: "completed",
        createdAt: 200,
        parts: [
          { id: "msg_a:text:0", messageId: "msg_a", sessionId: SESSION, kind: "text", text: "Partial, plus the rest of the complete answer.", status: "completed" },
          { id: "call_1", messageId: "msg_a", sessionId: SESSION, kind: "tool", toolName: "shell", toolState: "completed", status: "completed" },
        ],
      },
    ],
  };
  for (const merged of [mergeV2Snapshot(stuck, full), applyV2Event(stuck, { type: "snapshot", projectName: PROJECT, sessionId: SESSION, source: "cache", snapshot: full })]) {
    const assistant = merged.messages.find((message) => message.id === "msg_a");
    assert.equal(assistant?.parts.find((part) => part.kind === "text")?.text, "Partial, plus the rest of the complete answer.", "live partial text must not truncate the snapshot");
    assert.equal(assistant?.parts.find((part) => part.kind === "tool")?.toolState, "completed", "stale live spinner must not win");
    assert.equal(merged.state.status, "completed", "a terminal snapshot clears a stuck live running status");
  }
});

test("session weight turns yellow and red when history gets large", () => {
  const empty = sessionWeight([]);
  assert.deepEqual({ messages: empty.messages, level: empty.level }, { messages: 0, level: "ok" });

  // Message count thresholds work even when each message is tiny.
  assert.equal(sessionWeight(Array.from({ length: 149 }, (_, index) => userMessage(`msg_${index}`, "hi", index))).level, "ok");
  assert.equal(sessionWeight(Array.from({ length: 150 }, (_, index) => userMessage(`msg_${index}`, "hi", index))).level, "warn");
  assert.equal(sessionWeight(Array.from({ length: 350 }, (_, index) => userMessage(`msg_${index}`, "hi", index))).level, "danger");

  // Byte thresholds trigger without hundreds of messages (large tool outputs/attachments).
  const bigText = "x".repeat(SESSION_WEIGHT_WARN_BYTES);
  assert.equal(sessionWeight([userMessage("msg_big_warn", bigText)]).level, "warn");
  const hugeText = "x".repeat(SESSION_WEIGHT_DANGER_BYTES);
  const danger = sessionWeight([userMessage("msg_big_danger", hugeText)]);
  assert.equal(danger.level, "danger");
  assert.ok(danger.bytes >= SESSION_WEIGHT_DANGER_BYTES);
  assert.equal(danger.messages, 1);
});

test("context usage badge levels follow pale green, bright green, yellow and red bands", () => {
  assert.equal(contextUsageLevel(0), "low");
  assert.equal(contextUsageLevel(29), "low");
  assert.equal(contextUsageLevel(30), "good");
  assert.equal(contextUsageLevel(59), "good");
  assert.equal(contextUsageLevel(60), "warn");
  assert.equal(contextUsageLevel(79), "warn");
  assert.equal(contextUsageLevel(80), "danger");
  assert.equal(contextUsageLevel(100), "danger");
});

test("compact reminders use absolute token bands as well as percentage bands", () => {
  assert.equal(compactReminderLevel(undefined), undefined);
  assert.equal(compactReminderLevel({ used: 10_000, limit: 1_000_000 }), undefined);
  assert.equal(compactReminderLevel({ used: 100_000, limit: 1_000_000 }), "warning", "100k tokens warns even on a 1M window");
  assert.equal(compactReminderLevel({ used: 200_000, limit: 1_000_000 }), "urgent", "200k tokens is urgent even on a 1M window");
  assert.equal(compactReminderLevel({ used: 58_000, limit: 128_000 }), "warning", "45% of a 128k window warns");
  assert.equal(compactReminderLevel({ used: 15_000, limit: 32_000 }), undefined, "small absolute context does not warn just because of percent");
  assert.equal(compactReminderLevel({ used: 20_000, limit: 32_000 }), "warning", "enough tokens + high percent warns");
});

test("merging a cache snapshot keeps live context usage and background jobs until the server answers", () => {
  const current: ChatV2Snapshot = {
    projectName: PROJECT,
    sessionId: SESSION,
    messages: [],
    state: {
      ...emptySessionState(SESSION),
      contextUsage: { used: 64_000, limit: 100_000, compactionTrigger: 85_000, compactionCount: 0 },
      backgroundJobs: [{
        id: "job_1",
        sessionId: SESSION,
        kind: "shell",
        status: "running",
        title: "Waiting for API",
        startedAt: 100,
      }],
    },
  };
  const cacheSnapshot: ChatV2Snapshot = {
    ...emptySnapshot(PROJECT, SESSION),
    state: { ...emptySessionState(SESSION), status: "stale" },
  };
  const merged = applyV2Event(current, { type: "snapshot", projectName: PROJECT, sessionId: SESSION, source: "cache", snapshot: cacheSnapshot });
  assert.deepEqual(merged.state.contextUsage, { used: 64_000, limit: 100_000, compactionTrigger: 85_000, compactionCount: 0 });
  assert.equal(merged.state.backgroundJobs?.[0]?.id, "job_1");
  assert.equal(merged.state.status, "waiting", "a running background job keeps hidden waiting visible");
});

test("a cache snapshot cannot erase live or persisted usage and tasks", () => {
  const usage = { input: 1000, output: 100, reasoning: 0, cacheRead: 0, cacheWrite: 0, cost: 0.05 };
  const task = {
    id: "msg_u6",
    startedAt: 100,
    orchestrator: usage,
    subagents: [],
    total: usage,
  };
  const live = apply([
    { type: "message-upsert", projectName: PROJECT, sessionId: SESSION, message: userMessage("msg_u6", "hi", 100) },
    { type: "session", projectName: PROJECT, sessionId: SESSION, state: { ...emptySessionState(SESSION), status: "completed", usage: { total: usage, orchestrator: usage, subagents: { input: 0, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0, cost: 0 } }, tasks: [task] } },
  ]);
  const cacheSnapshot: ChatV2Snapshot = {
    projectName: PROJECT,
    sessionId: SESSION,
    state: { ...emptySessionState(SESSION), status: "stale" },
    messages: [userMessage("msg_u6", "hi", 100)],
  };
  const merged = mergeV2Snapshot(live, cacheSnapshot);
  assert.equal(merged.state.usage?.total.input, 1000);
  assert.equal(merged.state.tasks?.[0]?.total.cost, 0.05);

  // A usage-only session event updates totals without touching messages.
  const updated = applyV2Event(merged, {
    type: "session",
    projectName: PROJECT,
    sessionId: SESSION,
    state: { ...emptySessionState(SESSION), status: "running", usage: { total: { ...usage, input: 1500 }, orchestrator: { ...usage, input: 1500 }, subagents: { input: 0, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0, cost: 0 } }, tasks: [{ ...task, total: { ...usage, input: 1500 }, orchestrator: { ...usage, input: 1500 } }] },
    usageOnly: true,
    notify: false,
  });
  assert.equal(updated.state.usage?.total.input, 1500);
});
