import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { ChatV2Manager, formatTranscriptForReplay, parseCurlHttpResult, sanitizeTranscriptMessage } from "../../electron/chatv2";
import { mapMessageInfo } from "../../electron/chatv2-events";
import { ChatV2Cache, chatV2CacheKey } from "../../electron/chatv2-cache";
import type { ChatV2Message } from "../../src/types";

function user(id: string, text: string, createdAt: number): ChatV2Message {
  return {
    id,
    sessionId: "ses_restore",
    role: "user",
    status: "completed",
    createdAt,
    parts: [{ id: `${id}:text:0`, messageId: id, sessionId: "ses_restore", kind: "text", text, createdAt }],
  };
}

function assistant(id: string, text: string, createdAt: number, tool = false): ChatV2Message {
  const parts: ChatV2Message["parts"] = [{ id: `${id}:text:0`, messageId: id, sessionId: "ses_restore", kind: "text", text, createdAt }];
  if (tool) parts.push({ id: `${id}:tool:0`, messageId: id, sessionId: "ses_restore", kind: "tool", toolName: "bash", toolState: "completed" });
  return { id, sessionId: "ses_restore", role: "assistant", status: "completed", createdAt, updatedAt: createdAt + 10, parts };
}

test("replay text keeps the dialogue and summarizes tool activity", () => {
  const text = formatTranscriptForReplay([
    user("m1", "My name is Alex.", 1000),
    assistant("m2", "Nice to meet you, Alex.", 2000, true),
    user("m3", "What is my name?", 3000),
  ]);
  assert.match(text, /User: My name is Alex\./);
  assert.match(text, /Assistant: Nice to meet you, Alex\./);
  assert.match(text, /\[tool bash: completed\]/);
  assert.match(text, /User: What is my name\?/);
});

test("replay text keeps the tail of a long conversation within the budget", () => {
  const messages: ChatV2Message[] = [];
  for (let index = 0; index < 40; index++) {
    messages.push(user(`u${index}`, `question ${index} ${"x".repeat(80)}`, index * 1000));
    messages.push(assistant(`a${index}`, `answer ${index} ${"y".repeat(80)}`, index * 1000 + 500));
  }
  const text = formatTranscriptForReplay(messages, 2_000);
  assert.ok(text.length <= 2_100, `replay text was ${text.length} chars`);
  assert.match(text, /earlier messages omitted/);
  assert.match(text, /answer 39/);
});

test("stored transcripts drop native payloads and cap huge strings", () => {
  const sanitized = sanitizeTranscriptMessage({
    id: "m1",
    type: "assistant",
    native: { responseId: "secret", itemId: "x" },
    content: [{ type: "text", text: "ok", native: { itemId: "y" } }],
    output: "z".repeat(50_000),
  });
  assert.equal(sanitized.id, "m1");
  assert.equal("native" in sanitized, false);
  assert.deepEqual(sanitized.content, [{ type: "text", text: "ok" }]);
  assert.ok(typeof sanitized.output === "string" && sanitized.output.length < 50_000);
});

test("idle sweep respects the per-project sandbox keep-alive predicate", async () => {
  const checks: string[] = [];
  const manager = new ChatV2Manager({
    gitBashPath: process.env.SHELL || "/bin/bash",
    keepSandboxAlive: (projectName) => {
      checks.push(projectName);
      return projectName === "kept";
    },
  });
  const internals = manager as unknown as {
    servers: Map<string, {
      key: string;
      projectName: string;
      cwd: string;
      sandboxExe: string;
      sandboxName: string;
      sessions: Set<string>;
    }>;
    lastActivity: Map<string, number>;
    sweepIdleServers: () => Promise<void>;
    cleanupServer: (key: string) => void;
    fetchActiveSessions: (server: unknown) => Promise<Set<string> | null>;
  };
  const stopped: string[] = [];
  let fetched = 0;
  internals.cleanupServer = (key) => { stopped.push(key); internals.servers.delete(key); };
  internals.fetchActiveSessions = async () => { fetched += 1; return new Set(); };
  const kept = { key: "sandbox::/tmp/kept", projectName: "kept", cwd: "/tmp/kept", sandboxExe: "sbx", sandboxName: "kept", sessions: new Set<string>() };
  const idle = { key: "sandbox::/tmp/idle", projectName: "idle", cwd: "/tmp/idle", sandboxExe: "sbx", sandboxName: "idle", sessions: new Set<string>() };
  internals.servers.set(kept.key, kept);
  internals.servers.set(idle.key, idle);
  internals.lastActivity.set(kept.key, Date.now() - 60 * 60 * 1000);
  internals.lastActivity.set(idle.key, Date.now() - 60 * 60 * 1000);
  try {
    await internals.sweepIdleServers();
    assert.deepEqual(checks.sort(), ["idle", "kept"]);
    assert.deepEqual(stopped, [idle.key]);
    assert.equal(fetched, 1, "a keep-alive sandbox skips the active-session probe");
  } finally {
    manager.shutdown();
  }
});

test("a recreated session inherits the locally cached timeline", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "chatv2-migrate-"));
  const manager = new ChatV2Manager({ gitBashPath: process.env.SHELL || "/bin/bash", cacheDir: dir });
  try {
    const cache = new ChatV2Cache(dir);
    await cache.save({
      projectName: "demo",
      mode: "local",
      sessionId: "ses_old",
      sessionUpdatedAt: 2000,
      title: "Old chat",
      messageCount: 1,
      messages: [user("m1", "prior conversation", 1000)],
    });
    await manager.migrateCache("demo", "local", "ses_old", "ses_new");
    assert.equal(await cache.load(chatV2CacheKey("demo", "local", "ses_old")), undefined, "the lost id no longer owns the cache");
    const migrated = await cache.load(chatV2CacheKey("demo", "local", "ses_new"));
    assert.deepEqual(migrated?.messages.map((message) => message.id), ["m1"]);
    assert.equal(migrated?.title, "Old chat");
  } finally {
    manager.shutdown();
    await rm(dir, { recursive: true, force: true });
  }
});

test("curl HTTP parsing skips interim 100 Continue responses before the real response", () => {
  const output = [
    "HTTP/1.1 100 Continue",
    "",
    "HTTP/1.1 200 OK",
    "content-type: application/json",
    "",
    '{"data":{"id":"ses_restored"}}',
  ].join("\r\n");
  const parsed = parseCurlHttpResult(output, false);
  assert.equal(parsed.res.status, 200, "the final 200 status wins over the interim 100");
  assert.equal(parsed.res.ok, true);
  assert.deepEqual(parsed.json, { data: { id: "ses_restored" } });
  assert.equal(parsed.bodyText, '{"data":{"id":"ses_restored"}}');
});

test("curl HTTP parsing keeps working for marker-wrapped legacy sandbox output", () => {
  const output = "banner\n__CHATV2_HTTP_BEGIN__\nHTTP/1.1 404 Not Found\r\ncontent-type: application/json\r\n\r\n{\"error\":\"missing\"}\n__CHATV2_HTTP_END__";
  const parsed = parseCurlHttpResult(output, true);
  assert.equal(parsed.res.status, 404);
  assert.equal(parsed.res.ok, false);
  assert.deepEqual(parsed.json, { error: "missing" });
});

test("internal restored-context synthetic messages stay out of the visible timeline", () => {
  const hidden = mapMessageInfo({
    id: "msg_restored_abc123",
    type: "synthetic",
    text: "User: earlier\nAssistant: reply",
    time: { created: 1 },
  }, { sessionId: "ses_restore" });
  assert.equal(hidden, null);
  const markerHidden = mapMessageInfo({
    id: "msg_other",
    type: "system",
    text: "[opencode-manager:restored-context]\ninternal replay",
    time: { created: 2 },
  }, { sessionId: "ses_restore" });
  assert.equal(markerHidden, null);
  const system = mapMessageInfo({
    id: "msg_sys",
    type: "system",
    text: "normal system notification",
    time: { created: 3 },
  }, { sessionId: "ses_restore" });
  assert.equal(system?.role, "system");
  assert.equal(system?.parts[0]?.text, "normal system notification");
});

test("steer follow-up keeps the active run status and turn timer", async () => {
  const manager = new ChatV2Manager({ gitBashPath: process.env.SHELL || "/bin/bash" });
  const events: unknown[] = [];
  manager.on("event", (event) => events.push(event));
  try {
    manager.beginPrompt("p", "ses_steer", "first prompt");
    const internals = manager as unknown as {
      adapter: {
        setStatus: (project: string, session: string, status: string) => void;
        stateSnapshot: (project: string, session: string) => { status: string; lastTurn?: unknown };
        state: (project: string, session: string) => { lastTurn?: unknown };
      };
    };
    internals.adapter.setStatus("p", "ses_steer", "running");
    internals.adapter.state("p", "ses_steer").lastTurn = { startedAt: 1, endedAt: 2, durationMs: 1, outcome: "completed" };
    events.length = 0;

    const followUp = manager.beginPrompt("p", "ses_steer", "do this next", "steer");
    const state = internals.adapter.stateSnapshot("p", "ses_steer");
    assert.equal(state.status, "running", "steering must not reset the active run to starting");
    assert.ok(state.lastTurn, "steering must not clear the current turn marker");
    assert.ok(events.some((event) => (event as { type: string; message?: { id: string; role: string; parts: Array<{ text?: string }> } }).type === "message-upsert"
      && (event as { message?: { id: string; role: string; parts: Array<{ text?: string }> } }).message?.id === followUp
      && (event as { message?: { role: string; parts: Array<{ text?: string }> } }).message?.role === "user"
      && (event as { message?: { parts: Array<{ text?: string }> } }).message?.parts[0]?.text === "do this next"));
    assert.equal(events.some((event) => (event as { type: string }).type === "session"), false, "no status regression event is emitted for steering");
  } finally {
    manager.shutdown();
  }
});
