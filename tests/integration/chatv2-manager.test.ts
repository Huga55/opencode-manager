import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { ChatV2Manager } from "../../electron/chatv2";
import type { ChatV2Event, ChatV2Snapshot } from "../../src/types";

/**
 * End-to-end mirror test against a real `opencode serve` (same API the app talks to):
 *  - the user's own message is emitted before the prompt request completes,
 *  - the run reaches `completed` instead of hanging on `running`,
 *  - the timeline contains no duplicated rows,
 *  - a second turn starts and finishes again.
 */

const PROJECT = "chatv2-e2e";
const opencode = spawnSync(process.platform === "win32" ? "where" : "sh", process.platform === "win32" ? ["opencode"] : ["-c", "command -v opencode"], { encoding: "utf8" });
const hasOpencode = opencode.status === 0 && Boolean(opencode.stdout.trim());
const skip = !hasOpencode && "opencode CLI is not installed";
const skipReason = process.env.CHATV2_SKIP_E2E ? "CHATV2_SKIP_E2E set" : skip;

const PROMPT_1 = "Reply with exactly the single word PONG. Do not use any tools.";
const PROMPT_2 = "Reply with exactly the single word PONG2. Do not use any tools.";

function sleep(ms: number) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitFor(
  manager: ChatV2Manager,
  cwd: string,
  sessionId: string,
  predicate: (snapshot: ChatV2Snapshot) => boolean,
  timeoutMs: number,
): Promise<ChatV2Snapshot> {
  const deadline = Date.now() + timeoutMs;
  let last = await manager.getSnapshot(PROJECT, cwd, null, sessionId);
  while (Date.now() < deadline) {
    if (predicate(last)) return last;
    await sleep(700);
    last = await manager.getSnapshot(PROJECT, cwd, null, sessionId);
  }
  const dump = last.messages.map((message) => `${message.role}[${message.id}] ${message.parts.map((part) => `${part.kind}:${part.text ?? part.error ?? ""}`).join(" | ")}`).join("\n");
  throw new Error(`timed out waiting for snapshot (status=${last.state.status} error=${last.state.error ?? ""})\n${dump}`);
}

test("real OpenCode session: instant echo, clean completion, no duplicates", { skip: skipReason, timeout: 300_000 }, async () => {
  const cwd = await mkdtemp(path.join(tmpdir(), "chatv2-e2e-"));
  const events: ChatV2Event[] = [];
  const manager = new ChatV2Manager({
    gitBashPath: process.env.SHELL || "/bin/bash",
    log: process.env.CHATV2_E2E_LOG ? (message) => console.log(message) : undefined,
  });
  manager.on("event", (event: ChatV2Event) => events.push(event));
  const statuses = () =>
    events
      .filter((event): event is Extract<ChatV2Event, { type: "session" }> => event.type === "session")
      .map((event) => event.state.status);

  try {
    const created = await manager.ensureSession(PROJECT, cwd, null, undefined, "e2e");
    const sessionId = created.id;
    assert.match(sessionId, /^ses_/);

    const initial = await manager.getSnapshot(PROJECT, cwd, null, sessionId);
    assert.equal(initial.state.status, "idle");
    assert.equal(initial.messages.length, 0);

    // --- Turn 1 ---
    const messageId = manager.beginPrompt(PROJECT, sessionId, PROMPT_1);
    assert.match(messageId, /^msg_/);
    const echoed = events.filter((event): event is Extract<ChatV2Event, { type: "message-upsert" }> =>
      event.type === "message-upsert" && event.message.role === "user" && event.message.id === messageId);
    assert.equal(echoed.length, 1, "the user message must be visible before the POST resolves");
    assert.equal(echoed[0].message.parts[0]?.text, PROMPT_1);

    const result = await manager.prompt(PROJECT, cwd, null, sessionId, PROMPT_1, messageId);
    assert.equal(result.userMessageId, messageId, "OpenCode must keep the client-supplied message id");

    const done1 = await waitFor(manager, cwd, sessionId, (snapshot) =>
      snapshot.state.status === "completed" || snapshot.state.status === "failed" || snapshot.state.status === "cancelled", 180_000);
    assert.equal(done1.state.status, "completed", `turn 1 ended with ${done1.state.status}: ${done1.state.error ?? ""}`);

    const users1 = done1.messages.filter((message) => message.role === "user");
    assert.equal(users1.filter((message) => message.id === messageId).length, 1, "the optimistic row must not be duplicated");
    assert.equal(users1[0]?.id, messageId);
    assert.equal(users1[0]?.parts.map((part) => part.text).join(""), PROMPT_1);

    const assistant1 = done1.messages.filter((message) => message.role === "assistant");
    assert.equal(assistant1.length, 1, "one reply must stay one message row");
    const answer1 = assistant1[0]?.parts.filter((part) => part.kind === "text").map((part) => part.text).join("");
    assert.match(answer1 ?? "", /PONG/);
    assert.equal(new Set(assistant1[0]?.parts.map((part) => part.id)).size, assistant1[0]?.parts.length, "part ids must be unique");

    // Run status events must not resurrect `running` after the terminal event of this turn.
    const turn1Statuses = statuses();
    const completedAt = turn1Statuses.lastIndexOf("completed");
    assert.ok(completedAt >= 0, `expected a completed status event, got ${turn1Statuses.join(" -> ")}`);
    assert.ok(!turn1Statuses.slice(completedAt + 1).includes("running"), `status regressed after completion: ${turn1Statuses.join(" -> ")}`);

    // --- Turn 2: the session must leave the terminal state and finish again ---
    const before = events.length;
    const messageId2 = manager.beginPrompt(PROJECT, sessionId, PROMPT_2);
    const result2 = await manager.prompt(PROJECT, cwd, null, sessionId, PROMPT_2, messageId2);
    assert.equal(result2.userMessageId, messageId2);

    const done2 = await waitFor(manager, cwd, sessionId, (snapshot) =>
      snapshot.state.status === "completed" || snapshot.state.status === "failed" || snapshot.state.status === "cancelled", 180_000);
    assert.equal(done2.state.status, "completed", `turn 2 ended with ${done2.state.status}: ${done2.state.error ?? ""}`);

    const users2 = done2.messages.filter((message) => message.role === "user");
    assert.deepEqual(users2.map((message) => message.id), [messageId, messageId2], "history keeps both turns, in order, once each");
    assert.equal(done2.messages.filter((message) => message.role === "assistant").length, 2);

    const turn2Statuses = events.slice(before)
      .filter((event): event is Extract<ChatV2Event, { type: "session" }> => event.type === "session")
      .map((event) => event.state.status);
    assert.ok(turn2Statuses.includes("running") || turn2Statuses.includes("starting"), `second turn never reported activity: ${turn2Statuses.join(" -> ")}`);
    assert.equal(turn2Statuses.at(-1), "completed");

    // Interrupt must be a no-op-ish path that leaves the session usable and not "running".
    await manager.interrupt(PROJECT, cwd, null, sessionId);
    const afterInterrupt = await manager.getSnapshot(PROJECT, cwd, null, sessionId);
    assert.ok(["completed", "cancelled", "idle"].includes(afterInterrupt.state.status), `interrupt left status ${afterInterrupt.state.status}`);
  } finally {
    manager.shutdown();
    await sleep(500);
    await rm(cwd, { recursive: true, force: true }).catch(() => undefined);
  }
});

test("Chat v2 pins the selected OpenCode model instead of the server default", { skip: skipReason, timeout: 180_000 }, async () => {
  const cwd = await mkdtemp(path.join(tmpdir(), "chatv2-model-"));
  const manager = new ChatV2Manager({
    gitBashPath: process.env.SHELL || "/bin/bash",
    log: process.env.CHATV2_E2E_LOG ? (message) => console.log(message) : undefined,
  });
  try {
    // 1. A new session is created with the app's selected model, not the implicit server default.
    const created = await manager.ensureSession(PROJECT, cwd, null, undefined, "model test", "opencode/big-pickle");
    assert.equal(created.model?.providerID, "opencode");
    assert.equal(created.model?.id, "big-pickle");
    const snapshot = await manager.getSnapshot(PROJECT, cwd, null, created.id);
    assert.equal(snapshot.session?.model?.providerID, "opencode");
    assert.equal(snapshot.session?.model?.id, "big-pickle");
    assert.equal(snapshot.state.model?.id, "big-pickle");

    // 2. Reusing the session with a different selection switches it (this is what fixes sessions
    //    that were created earlier with the implicit default).
    const switched = await manager.ensureSession(PROJECT, cwd, null, created.id, "model test", "opencode/deepseek-v4.1-flash-free");
    assert.equal(switched.model?.providerID, "opencode");
    assert.equal(switched.model?.id, "deepseek-v4.1-flash-free");
    const after = await manager.getSnapshot(PROJECT, cwd, null, created.id);
    assert.equal(after.session?.model?.id, "deepseek-v4.1-flash-free");
    assert.equal(after.state.model?.id, "deepseek-v4.1-flash-free");
  } finally {
    manager.shutdown();
    await sleep(500);
    await rm(cwd, { recursive: true, force: true }).catch(() => undefined);
  }
});
