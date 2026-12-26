import test from "node:test";
import assert from "node:assert/strict";
import { buildV2Feed, buildV2Sections, formatActivitySummary, formatDurationMs } from "../../src/chatV2Feed";
import type { ChatV2Message, ChatV2Part } from "../../src/types";

function part(overrides: Partial<ChatV2Part> & { id: string; kind: ChatV2Part["kind"] }): ChatV2Part {
  return { messageId: "msg", sessionId: "ses", ...overrides } as ChatV2Part;
}

function message(id: string, role: ChatV2Message["role"], parts: ChatV2Part[], createdAt = 1000): ChatV2Message {
  return { id, sessionId: "ses", role, createdAt, parts: parts.map((item) => ({ ...item, messageId: id })) };
}

const tool = (id: string, name: string, state: ChatV2Part["toolState"] = "completed", extra: Partial<ChatV2Part> = {}) =>
  part({ id, kind: "tool", toolName: name, toolState: state, ...extra });

const text = (id: string, value: string) => part({ id, kind: "text", text: value });
const thought = (id: string, value: string) => part({ id, kind: "reasoning", text: value });

test("consecutive technical activity across several assistant messages becomes one group", () => {
  const items = buildV2Feed([
    message("u1", "user", [text("u1:t", "do the task")]),
    message("a1", "assistant", [tool("s1", "glob"), thought("r1", "a")]),
    message("a2", "assistant", [tool("rd1", "read"), thought("r2", "b")]),
    message("a3", "assistant", [tool("s2", "grep")]),
    message("a4", "assistant", [tool("rd2", "read"), thought("r3", "c")]),
    message("a5", "assistant", [tool("c1", "bash")]),
    message("a6", "assistant", [tool("c2", "bash")]),
  ]);
  assert.deepEqual(items.map((item) => item.kind), ["message", "activity"]);
  const group = items[1];
  if (group.kind !== "activity") return assert.fail("expected one merged activity group");
  assert.deepEqual(group.counts, { commands: 2, reads: 2, edits: 0, searches: 2, thoughts: 3, files: 0, tools: 0 });
  assert.equal(group.actions.length, 6);
  assert.deepEqual(group.actions.map((action) => action.parts.map((item) => item.id)), [
    ["s1", "r1"],
    ["rd1", "r2"],
    ["s2"],
    ["rd2", "r3"],
    ["c1"],
    ["c2"],
  ]);
  // Original message/part ids are untouched.
  assert.equal(group.actions[1].parts[0].messageId, "a2");
});

test("assistant text and user messages end the group; new activity starts a new group", () => {
  const items = buildV2Feed([
    message("a1", "assistant", [tool("c1", "bash")]),
    message("a2", "assistant", [text("a2:t", "I checked the files.")]),
    message("a3", "assistant", [tool("c2", "bash"), tool("c3", "read")]),
    message("u1", "user", [text("u1:t", "next")]),
    message("a4", "assistant", [tool("c4", "bash")]),
  ]);
  assert.deepEqual(items.map((item) => item.kind), ["activity", "message", "activity", "message", "activity"]);
  const first = items[0];
  const second = items[2];
  const third = items[4];
  if (first.kind !== "activity" || second.kind !== "activity" || third.kind !== "activity") return assert.fail("activity expected");
  assert.equal(first.counts.commands, 1);
  assert.equal(second.counts.commands, 1);
  assert.equal(second.counts.reads, 1);
  assert.equal(third.counts.commands, 1);
});

test("text before and after a technical run stays visible around the group", () => {
  const items = buildV2Feed([
    message("a1", "assistant", [text("t1", "Starting."), tool("c1", "bash"), text("t2", "Done.")]),
  ]);
  assert.deepEqual(items.map((item) => item.kind), ["message", "activity", "message"]);
  const first = items[0];
  const last = items[2];
  if (first.kind === "message") assert.deepEqual(first.parts.map((item) => item.id), ["t1"]);
  if (last.kind === "message") assert.deepEqual(last.parts.map((item) => item.id), ["t2"]);
});

test("OpenCode delegations render as their own visible feed item, not inside activity", () => {
  const items = buildV2Feed([
    message("a1", "assistant", [
      text("t1", "Delegating part of the work."),
      tool("d1", "opencode", "running", {
        input: "Fix the failing tests",
        metadata: { type: "dynamicToolCall", tool: "opencode_delegate", prompt: "Fix the failing tests in detail" },
      }),
      tool("c1", "bash"),
    ]),
  ]);
  assert.deepEqual(items.map((item) => item.kind), ["message", "delegation", "activity"]);
  const delegation = items[1];
  if (delegation.kind !== "delegation") return assert.fail("delegation expected");
  assert.equal(delegation.part.id, "d1");
  assert.equal(delegation.part.metadata?.prompt, "Fix the failing tests in detail");
  const activity = items[2];
  if (activity.kind !== "activity") return assert.fail("activity expected");
  assert.equal(activity.parts.some((part) => part.id === "d1"), false);
  assert.deepEqual(activity.parts.map((part) => part.id), ["c1"]);
});

test("a group with a single action has no duplicated nested summary", () => {
  const items = buildV2Feed([message("a1", "assistant", [tool("c1", "bash")])]);
  assert.equal(items[0].kind, "activity");
  if (items[0].kind !== "activity") return;
  assert.equal(items[0].actions.length, 1);
  assert.equal(items[0].actions[0].key, "c1:action:0");
});

test("categories come from real tool names, unknown tools stay counted", () => {
  const items = buildV2Feed([message("a1", "assistant", [
    tool("c1", "bash"),
    tool("c2", "shell"),
    tool("r1", "read"),
    tool("e1", "edit"),
    tool("e2", "write"),
    tool("e3", "apply_patch"),
    tool("s1", "glob"),
    tool("s2", "grep"),
    tool("s3", "webfetch"),
    tool("x1", "some_mcp_tool"),
    part({ id: "p1", kind: "patch", text: "src/a.ts" }),
    thought("rs1", "hmm"),
  ])]);
  const group = items[0];
  if (group.kind !== "activity") return assert.fail("activity expected");
  assert.deepEqual(group.counts, { commands: 2, reads: 1, edits: 3, searches: 3, thoughts: 1, files: 1, tools: 1 });
});

test("errors propagate from action to group and stay visible in details", () => {
  const items = buildV2Feed([message("a1", "assistant", [
    tool("c1", "bash", "completed"),
    tool("c2", "read", "error", { error: "missing file" }),
  ])]);
  const group = items[0];
  if (group.kind !== "activity") return assert.fail("activity expected");
  assert.equal(group.errors, 1);
  assert.equal(group.actions[0].errors, 0);
  assert.equal(group.actions[1].errors, 1);
  assert.equal(group.actions[1].parts[0].error, "missing file");
});

test("running state is derived from live tool parts", () => {
  const items = buildV2Feed([message("a1", "assistant", [tool("c1", "bash", "running")])]);
  const group = items[0];
  if (group.kind !== "activity") return assert.fail("activity expected");
  assert.equal(group.running, true);
  assert.equal(group.actions[0].running, true);
});

test("group timestamps keep a real range across messages", () => {
  const items = buildV2Feed([
    message("a1", "assistant", [tool("c1", "bash", "completed", { createdAt: 100, updatedAt: 400 })], 50),
    message("a2", "assistant", [tool("c2", "read", "completed", { createdAt: 200, updatedAt: 300 })], 60),
  ]);
  const group = items[0];
  if (group.kind !== "activity") return assert.fail("activity expected");
  assert.equal(group.startedAt, 100);
  assert.equal(group.endedAt, 400);
});

test("feed sections group by local date: Today, Yesterday, then a date", () => {
  const now = new Date(2026, 11, 8, 12, 0, 0).getTime();
  const today = new Date(2026, 11, 8, 8, 15, 0).getTime();
  const yesterday = new Date(2026, 11, 7, 9, 30, 0).getTime();
  const older = new Date(2026, 11, 5, 18, 0, 0).getTime();
  const sections = buildV2Sections([
    message("m1", "user", [text("t1", "a")], today),
    message("m2", "assistant", [text("t2", "b")], yesterday),
    message("m3", "user", [text("t3", "c")], older),
  ], "ru", now);
  assert.equal(sections[0].label, "Сегодня");
  assert.equal(sections[1].label, "Вчера");
  assert.ok(sections[2].label && sections[2].label.includes("2026"));
  assert.deepEqual(sections.map((section) => section.items.length), [1, 1, 1]);
});

test("messages without a timestamp do not get a fabricated date", () => {
  const sections = buildV2Sections([
    { id: "m1", sessionId: "ses", role: "user", parts: [text("t1", "a")] },
  ], "en", Date.now());
  assert.equal(sections.length, 1);
  assert.equal(sections[0].key, "unknown");
  assert.equal(sections[0].label, undefined);
});

test("durations format compactly for the turn summary", () => {
  assert.equal(formatDurationMs(850), "850 ms");
  assert.equal(formatDurationMs(2800), "2.8 s");
  assert.equal(formatDurationMs(72_000), "1 m 12 s");
  assert.equal(formatDurationMs(-1), "");
});

test("activity summaries use correct EN/RU plurals and only non-zero categories", () => {
  const counts = { commands: 15, reads: 13, edits: 16, searches: 2, thoughts: 18, files: 1, tools: 0 };
  assert.equal(formatActivitySummary("en", counts), "15 commands, 13 reads, 16 edits, 2 searches, 18 thoughts, 1 file");
  assert.equal(formatActivitySummary("ru", counts), "15 команд, 13 чтений, 16 изменений, 2 поиска, 18 рассуждений, 1 файл");
  assert.equal(formatActivitySummary("ru", { commands: 1, reads: 2, edits: 5, searches: 0, thoughts: 11, files: 22, tools: 0 }), "1 команда, 2 чтения, 5 изменений, 11 рассуждений, 22 файла");
});
