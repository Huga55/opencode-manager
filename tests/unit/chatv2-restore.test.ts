import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { ChatV2Manager, formatTranscriptForReplay, sanitizeTranscriptMessage } from "../../electron/chatv2";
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

test("idle sweep respects the per-session sandbox keep-alive predicate", async () => {
  const checks: Array<{ projectName: string; cwd: string }> = [];
  const manager = new ChatV2Manager({
    gitBashPath: process.env.SHELL || "/bin/bash",
    keepSandboxAlive: (projectName, cwd) => {
      checks.push({ projectName, cwd });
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
    assert.deepEqual(checks.map((check) => check.projectName).sort(), ["idle", "kept"]);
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
