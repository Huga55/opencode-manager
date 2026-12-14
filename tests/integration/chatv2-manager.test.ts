import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { ChatV2Manager } from "../../electron/chatv2";
import { ChatV2Cache, chatV2CacheKey } from "../../electron/chatv2-cache";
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
    assert.ok(done1.state.lastTurn, "history snapshot exposes the completed turn duration");
    assert.equal(done1.state.lastTurn?.outcome, "completed");
    assert.ok((done1.state.lastTurn?.durationMs ?? 0) > 0);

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

test("cached history is shown first, then replaced by the authoritative snapshot", { skip: skipReason, timeout: 180_000 }, async () => {
  const cwd = await mkdtemp(path.join(tmpdir(), "chatv2-cache-first-"));
  const cacheDir = path.join(cwd, "chatv2-cache");
  const manager = new ChatV2Manager({ gitBashPath: process.env.SHELL || "/bin/bash", cacheDir });
  try {
    const created = await manager.ensureSession(PROJECT, cwd, null, undefined, "cache test");
    const cache = new ChatV2Cache(cacheDir);
    await cache.save({
      projectName: PROJECT,
      mode: "local",
      sessionId: created.id,
      sessionUpdatedAt: 1234,
      title: "Cached title",
      messageCount: 1,
      lastMessageId: "msg_cached",
      messages: [{
        id: "msg_cached",
        sessionId: created.id,
        role: "user",
        status: "completed",
        createdAt: 1000,
        parts: [{ id: "msg_cached:text:0", messageId: "msg_cached", sessionId: created.id, kind: "text", text: "cached hello" }],
      }],
    });
    assert.ok(await cache.load(chatV2CacheKey(PROJECT, "local", created.id)), "cache entry is readable");

    const snapshots: ChatV2Snapshot[] = [];
    manager.on("event", (event: ChatV2Event) => {
      if (event.type === "snapshot") snapshots.push(event.snapshot);
    });
    const authoritative = await manager.getSnapshot(PROJECT, cwd, null, created.id);

    assert.ok(snapshots.length >= 2, `expected cache + authoritative snapshots, got ${snapshots.length}`);
    assert.equal(snapshots[0].state.status, "stale");
    assert.equal(snapshots[0].messages[0]?.id, "msg_cached");
    assert.equal(snapshots[0].session?.title, "Cached title");
    assert.equal(snapshots.at(-1)?.state.status, authoritative.state.status);
    assert.notEqual(authoritative.state.status, "stale", "the authoritative snapshot must not stay stale");
  } finally {
    manager.shutdown();
    await sleep(500);
    await rm(cwd, { recursive: true, force: true }).catch(() => undefined);
  }
});

test("a lost session is re-imported from the cached transcript with the same id", { skip: skipReason, timeout: 300_000 }, async () => {
  const cwd = await mkdtemp(path.join(tmpdir(), "chatv2-restore-"));
  const cacheDir = path.join(cwd, "chatv2-cache");
  const manager = new ChatV2Manager({ gitBashPath: process.env.SHELL || "/bin/bash", cacheDir });
  try {
    const created = await manager.ensureSession(PROJECT, cwd, null, undefined, "restore test");
    const messageId = manager.beginPrompt(PROJECT, created.id, PROMPT_1);
    await manager.prompt(PROJECT, cwd, null, created.id, PROMPT_1, messageId);
    const done = await waitFor(manager, cwd, created.id, (snapshot) =>
      snapshot.state.status === "completed" || snapshot.state.status === "failed" || snapshot.state.status === "cancelled", 180_000);
    assert.equal(done.state.status, "completed", `turn ended with ${done.state.status}: ${done.state.error ?? ""}`);
    const before = await manager.getSnapshot(PROJECT, cwd, null, created.id);
    const usersBefore = before.messages.filter((message) => message.role === "user");
    assert.equal(usersBefore.length, 1);
    assert.ok(before.messages.some((message) => message.role === "assistant"), "reply is cached before the loss");

    // Simulate lost OpenCode storage (deleted SBX sandbox / wiped data): delete the session, then
    // restore the on-disk cache so the transcript is the only surviving copy.
    const cacheFile = path.join(cacheDir, `${chatV2CacheKey(PROJECT, "local", created.id)}.json`);
    const cachedRaw = await readFile(cacheFile, "utf8");
    await manager.deleteSession(PROJECT, cwd, null, created.id);
    await writeFile(cacheFile, cachedRaw, "utf8");

    // Reusing the same id must re-import the transcript instead of creating a new session.
    const ensured = await manager.ensureSession(PROJECT, cwd, null, created.id, "restore test");
    assert.equal(ensured.id, created.id, "the transcript is restored under the original session id");

    const after = await manager.getSnapshot(PROJECT, cwd, null, created.id);
    const usersAfter = after.messages.filter((message) => message.role === "user");
    assert.deepEqual(usersAfter.map((message) => message.id), usersBefore.map((message) => message.id), "imported history keeps the original message ids");
    assert.match(usersAfter.map((message) => message.parts.map((part) => part.text ?? "").join("")).join("\n"), /PONG/);
  } finally {
    manager.shutdown();
    await sleep(500);
    await rm(cwd, { recursive: true, force: true }).catch(() => undefined);
  }
});

test("a recreated session keeps the locally carried history in snapshots and cache", { skip: skipReason, timeout: 180_000 }, async () => {
  const cwd = await mkdtemp(path.join(tmpdir(), "chatv2-carried-"));
  const cacheDir = path.join(cwd, "chatv2-cache");
  const manager = new ChatV2Manager({ gitBashPath: process.env.SHELL || "/bin/bash", cacheDir });
  try {
    const created = await manager.ensureSession(PROJECT, cwd, null, undefined, "carried test");
    const cache = new ChatV2Cache(cacheDir);
    const key = chatV2CacheKey(PROJECT, "local", created.id);
    // A chat recovered after OpenCode lost its session: its old timeline lives only in the cache
    // and still carries the LOST OpenCode session id (as a migrated entry does).
    const lostId = "ses_lost_original";
    const oldTimeline = [{
      id: "msg_carried_user",
      sessionId: lostId,
      role: "user" as const,
      status: "completed" as const,
      createdAt: 1000,
      parts: [{ id: "msg_carried_user:text:0", messageId: "msg_carried_user", sessionId: lostId, kind: "text" as const, text: "earlier question", createdAt: 1000 }],
    }];
    await cache.save({
      projectName: PROJECT,
      mode: "local",
      sessionId: created.id,
      sessionUpdatedAt: 1000,
      title: "carried test",
      messageCount: 1,
      messages: oldTimeline,
      preserveLocal: true,
    });

    const snapshot = await manager.getSnapshot(PROJECT, cwd, null, created.id);
    assert.ok(snapshot.messages.some((message) => message.id === "msg_carried_user"), "the new session snapshot carries the old local rows");
    const cachedForPhone = manager.cachedSession(PROJECT, created.id)?.messages ?? [];
    const carried = cachedForPhone.find((message) => message.id === "msg_carried_user");
    assert.ok(carried, "phone sync sees the carried rows too (sessionMessages filters by sessionId)");
    assert.equal(carried.sessionId, created.id, "carried rows are re-stamped to the recreated session id");

    const reloaded = await cache.load(key);
    assert.equal(reloaded?.preserveLocal, true, "the flag survives so later snapshots keep carrying the rows");
    assert.ok(reloaded?.messages.some((message) => message.id === "msg_carried_user"));
  } finally {
    manager.shutdown();
    await sleep(500);
    await rm(cwd, { recursive: true, force: true }).catch(() => undefined);
  }
});

test("deleting a session removes it in OpenCode and clears the history cache", { skip: skipReason, timeout: 180_000 }, async () => {
  const cwd = await mkdtemp(path.join(tmpdir(), "chatv2-delete-"));
  const cacheDir = path.join(cwd, "chatv2-cache");
  const manager = new ChatV2Manager({ gitBashPath: process.env.SHELL || "/bin/bash", cacheDir });
  try {
    const created = await manager.ensureSession(PROJECT, cwd, null, undefined, "delete test");
    await manager.getSnapshot(PROJECT, cwd, null, created.id);
    const cache = new ChatV2Cache(cacheDir);
    const key = chatV2CacheKey(PROJECT, "local", created.id);
    assert.ok(await cache.load(key), "history cache exists before deletion");

    await manager.deleteSession(PROJECT, cwd, null, created.id);
    assert.equal(await cache.load(key), undefined, "cache is removed with the session");

    // OpenCode no longer has the session: reusing the id must create a different one.
    const recreated = await manager.ensureSession(PROJECT, cwd, null, created.id, "delete test");
    assert.notEqual(recreated.id, created.id);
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

    // The model catalog comes from the active server (empty here is possible when its catalog
    // fetch is blocked; the renderer falls back to `opencode models`).
    const models = await manager.listModels(PROJECT, cwd, null);
    assert.ok(Array.isArray(models));
    assert.ok(models.every((model) => model.includes("/")));
  } finally {
    manager.shutdown();
    await sleep(500);
    await rm(cwd, { recursive: true, force: true }).catch(() => undefined);
  }
});
