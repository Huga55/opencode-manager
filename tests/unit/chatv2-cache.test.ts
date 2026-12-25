import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { CHATV2_CACHE_VERSION, ChatV2Cache, chatV2CacheKey } from "../../electron/chatv2-cache";
import type { ChatV2Message } from "../../src/types";

function message(id: string, text: string): ChatV2Message {
  return {
    id,
    sessionId: "ses_cache",
    role: "user",
    createdAt: 1000,
    status: "completed",
    parts: [{ id: `${id}:text:0`, messageId: id, sessionId: "ses_cache", kind: "text", text }],
  };
}

function entry(projectName: string, messages: ChatV2Message[]) {
  return {
    projectName,
    mode: "local" as const,
    sessionId: "ses_cache",
    sessionUpdatedAt: 2000,
    title: "Cached session",
    model: { providerID: "opencode", id: "big-pickle" },
    messageCount: messages.length,
    lastMessageId: messages.at(-1)?.id,
    messages,
  };
}

test("cache round-trips the normalized history", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "chatv2-cache-"));
  try {
    const cache = new ChatV2Cache(dir);
    await cache.save(entry("demo", [message("m1", "hello"), message("m2", "world")]));
    const key = chatV2CacheKey("demo", "local", "ses_cache");
    const loaded = await cache.load(key);
    assert.equal(loaded?.version, CHATV2_CACHE_VERSION);
    assert.equal(loaded?.title, "Cached session");
    assert.equal(loaded?.messages.length, 2);
    assert.equal(loaded?.messages[1].parts[0].text, "world");
    assert.equal(loaded?.lastMessageId, "m2");
    // No temporary files left behind (atomic write).
    assert.deepEqual((await readdir(dir)).filter((name) => name.endsWith(".tmp")), []);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("cache keeps the raw OpenCode transcript for session restore", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "chatv2-cache-"));
  try {
    const cache = new ChatV2Cache(dir);
    const transcript = {
      info: { id: "ses_cache", projectID: "project", location: { directory: "/work/demo" } },
      messages: [
        { id: "m1", type: "user", time: { created: 1000 }, text: "hello" },
        { id: "m2", type: "assistant", time: { created: 1001 }, content: [{ type: "text", text: "world" }] },
      ],
    };
    await cache.save({ ...entry("demo", [message("m1", "hello")]), transcript });
    const loaded = await cache.load(chatV2CacheKey("demo", "local", "ses_cache"));
    assert.equal(loaded?.transcript?.info.id, "ses_cache");
    assert.equal(loaded?.transcript?.messages.length, 2);
    assert.deepEqual(loaded?.transcript?.messages[1], transcript.messages[1]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("cache key separates project, mode and opencode session", () => {
  const a = chatV2CacheKey("demo", "local", "ses_1");
  const b = chatV2CacheKey("demo", "sandbox", "ses_1");
  const c = chatV2CacheKey("other", "local", "ses_1");
  assert.notEqual(a, b);
  assert.notEqual(a, c);
});

test("corrupted cache is dropped, not thrown", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "chatv2-cache-"));
  try {
    await mkdir(dir, { recursive: true });
    const key = chatV2CacheKey("demo", "local", "ses_cache");
    await writeFile(path.join(dir, `${key}.json`), "{not json", "utf8");
    const cache = new ChatV2Cache(dir);
    assert.equal(await cache.load(key), undefined);
    assert.deepEqual(await readdir(dir), []);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("cache with an old schema version is ignored", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "chatv2-cache-"));
  try {
    const cache = new ChatV2Cache(dir);
    await cache.save(entry("demo", [message("m1", "hello")]));
    const key = chatV2CacheKey("demo", "local", "ses_cache");
    const file = path.join(dir, `${key}.json`);
    const raw = JSON.parse(await readFile(file, "utf8"));
    raw.version = 0;
    await writeFile(file, JSON.stringify(raw), "utf8");
    assert.equal(await cache.load(key), undefined);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("cache entries expire by TTL", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "chatv2-cache-"));
  try {
    let now = 1_000_000;
    const cache = new ChatV2Cache(dir, { ttlMs: 1000, now: () => now });
    await cache.save(entry("demo", [message("m1", "hello")]));
    const key = chatV2CacheKey("demo", "local", "ses_cache");
    assert.ok(await cache.load(key));
    now += 5000;
    assert.equal(await cache.load(key), undefined);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("cache enforces the size limit by deleting the oldest entries", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "chatv2-cache-"));
  try {
    let now = 1_000_000;
    const cache = new ChatV2Cache(dir, { maxBytes: 900, now: () => now++ });
    await cache.save(entry("project-a", [message("a1", "x".repeat(400))]));
    await cache.save(entry("project-b", [message("b1", "y".repeat(400))]));
    await cache.save(entry("project-c", [message("c1", "z".repeat(400))]));
    const files = (await readdir(dir)).filter((name) => name.endsWith(".json"));
    assert.ok(files.length <= 2, `expected eviction, found ${files.length} files`);
    assert.ok(!files.includes(`${chatV2CacheKey("project-a", "local", "ses_cache")}.json`), "oldest entry is evicted");
    assert.ok(files.includes(`${chatV2CacheKey("project-c", "local", "ses_cache")}.json`), "newest entry is kept");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("cache load re-stamps rows to the keyed session id", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "chatv2-cache-"));
  try {
    const cache = new ChatV2Cache(dir);
    const stale = message("m1", "hello");
    stale.sessionId = "ses_lost_original";
    stale.parts = stale.parts.map((part) => ({ ...part, sessionId: "ses_lost_original" }));
    await cache.save({ ...entry("demo", [stale]), preserveLocal: true });
    const loaded = await cache.load(chatV2CacheKey("demo", "local", "ses_cache"));
    assert.equal(loaded?.preserveLocal, true);
    assert.equal(loaded?.messages[0].sessionId, "ses_cache");
    assert.equal(loaded?.messages[0].parts[0].sessionId, "ses_cache");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("cache round-trips persisted session usage and task breakdown", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "chatv2-cache-"));
  try {
    const cache = new ChatV2Cache(dir);
    const usage = { input: 1000, output: 200, reasoning: 10, cacheRead: 50, cacheWrite: 0, cost: 0.05 };
    const task = {
      id: "msg_task1",
      prompt: "hello",
      startedAt: 100,
      completedAt: 200,
      orchestrator: usage,
      subagents: [],
      total: usage,
    };
    await cache.save({
      ...entry("demo", [message("m1", "hello")]),
      usage: { total: usage, orchestrator: usage, subagents: { input: 0, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0, cost: 0 } },
      tasks: [task],
    });
    const loaded = await cache.load(chatV2CacheKey("demo", "local", "ses_cache"));
    assert.equal(loaded?.usage?.total.input, 1000);
    assert.equal(loaded?.usage?.total.cost, 0.05);
    assert.equal(loaded?.tasks?.length, 1);
    assert.equal(loaded?.tasks?.[0]?.id, "msg_task1");
    assert.equal(loaded?.tasks?.[0]?.orchestrator.output, 200);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
