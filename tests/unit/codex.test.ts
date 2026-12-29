import test from "node:test";
import assert from "node:assert/strict";
import { chmod, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { CodexManager, codexUsageBreakdown } from "../../electron/codex";
import { ChatV2Cache } from "../../electron/chatv2-cache";
import { OpenCodeHost } from "../../electron/host";
import type { ChatV2Event } from "../../src/types";

const PROJECT = "demo";

const FAKE_APP_SERVER = `#!/usr/bin/env node
const readline = require("node:readline");
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
let nextApprovalId = 9001;
const pendingApproval = new Map();
let pendingDelegation = null;
let active = null;
function send(obj) { process.stdout.write(JSON.stringify(obj) + "\\n"); }
function notify(method, params) { send({ method, params }); }
function usage(input, cached, output, reasoning) {
  return {
    totalTokens: input + output,
    inputTokens: input,
    cachedInputTokens: cached,
    cacheWriteInputTokens: 0,
    outputTokens: output,
    reasoningOutputTokens: reasoning,
  };
}
function startTurn(prompt, threadId, turnId, turnRequestId) {
  active = { prompt, threadId, turnId, turnRequestId, approval: false };
  send({ id: active.turnRequestId, result: { turn: { id: turnId, status: "inProgress", items: [] } } });
  const now = Date.now();
  notify("turn/started", { threadId, turn: { id: turnId, status: "inProgress", startedAt: now } });
  notify("item/started", { threadId, turnId, item: { id: "item_user_1", type: "userMessage", content: [{ type: "text", text: prompt }], startedAtMs: now } });
  notify("item/started", { threadId, turnId, item: { id: "item_agent_1", type: "agentMessage", text: "", startedAtMs: now } });
  notify("item/agentMessage/delta", { threadId, turnId, itemId: "item_agent_1", delta: "Hello " });
  notify("item/agentMessage/delta", { threadId, turnId, itemId: "item_agent_1", delta: "world" });
  if (prompt.includes("shellout")) {
    notify("item/started", { threadId, turnId, item: { id: "item_cmd_1", type: "commandExecution", command: "printf garbage", cwd: process.cwd(), status: "inProgress", startedAtMs: now } });
    notify("item/commandExecution/outputDelta", { threadId, turnId, itemId: "item_cmd_1", delta: "\\u001b[31mgarbage line 1\\u001b[0m\\n" });
    notify("item/commandExecution/outputDelta", { threadId, turnId, itemId: "item_cmd_1", delta: "garbage line 2\\n" });
    notify("item/completed", { threadId, turnId, item: { id: "item_cmd_1", type: "commandExecution", command: "printf garbage", cwd: process.cwd(), status: "completed", aggregatedOutput: "garbage line 1\\ngarbage line 2\\n", exitCode: 0, durationMs: 123, completedAtMs: now + 5 } });
    notify("item/completed", { threadId, turnId, item: { id: "item_agent_1", type: "agentMessage", text: "Shell output checked", completedAtMs: now + 10 } });
    notify("turn/completed", { threadId, turn: { id: turnId, status: "completed", startedAt: now - 1000, completedAt: now + 10, durationMs: 1010 } });
    active = null;
    return;
  }
  if (prompt.includes("delegate")) {
    const delegateArgs = prompt.includes("continue")
      ? { prompt: "Do delegated work", context: "continue" }
      : { prompt: "Do delegated work" };
    notify("item/started", { threadId, turnId, item: { id: "item_delegate_1", type: "dynamicToolCall", tool: "opencode_delegate", arguments: delegateArgs, status: "inProgress", startedAtMs: now } });
    pendingDelegation = active;
    send({ id: 7001, method: "item/tool/call", params: { threadId, turnId, callId: "item_delegate_1", tool: "opencode_delegate", arguments: delegateArgs } });
    return;
  }
  if (prompt.includes("earlydone")) {
    const at = now;
    notify("turn/started", { threadId: "thr_early_child", turn: { id: "early_child_turn", status: "inProgress", startedAt: at } });
    notify("item/started", { threadId: "thr_early_child", turnId: "early_child_turn", item: { id: "early_msg", type: "agentMessage", text: "Done early", startedAtMs: at } });
    notify("turn/completed", { threadId: "thr_early_child", turn: { id: "early_child_turn", status: "completed", startedAt: at, completedAt: at, durationMs: 0 } });
    // Even if a later collab snapshot still says running, the completed child must stay completed.
    notify("item/completed", { threadId, turnId, item: { id: "item_early_collab", type: "collabToolCall", tool: "spawnAgent", status: "completed", senderThreadId: threadId, receiverThreadIds: ["thr_early_child"], agentsStates: { thr_early_child: { status: "running", message: null } }, completedAtMs: at } });
    notify("item/completed", { threadId, turnId, item: { id: "item_agent_1", type: "agentMessage", text: "Early done root", completedAtMs: at } });
    notify("turn/completed", { threadId, turn: { id: turnId, status: "completed", startedAt: now - 1000, completedAt: at, durationMs: 1000 } });
    active = null;
    return;
  }
  if (prompt.includes("stuck")) {
    // Collab spawn reports a running agent, but no child events ever arrive; ending the root
    // turn must not leave a permanent running subagent in the UI.
    notify("item/started", { threadId, turnId, item: { id: "item_stuck_collab", type: "collabToolCall", tool: "spawnAgent", status: "inProgress", senderThreadId: threadId, receiverThreadIds: ["thr_stuck_child"], agentsStates: { thr_stuck_child: { status: "running", message: null } }, startedAtMs: now } });
    notify("item/completed", { threadId, turnId, item: { id: "item_agent_1", type: "agentMessage", text: "Stopped all workers", completedAtMs: now } });
    notify("turn/completed", { threadId, turn: { id: turnId, status: "completed", startedAt: now - 1000, completedAt: now, durationMs: 1000 } });
    active = null;
    return;
  }
  if (prompt.includes("fanout")) {
    const childStart = now;
    // Current app-server: child events can arrive before any parent-side collab item or
    // thread/started; collab items use receiverThreadIds/agentsStates rather than newThreadId.
    notify("turn/started", { threadId: "thr_fanout_child", turn: { id: "fanout_child_turn", status: "inProgress", startedAt: childStart } });
    notify("item/started", { threadId: "thr_fanout_child", turnId: "fanout_child_turn", item: { id: "fanout_child_user", type: "userMessage", content: [{ type: "text", text: "Child instruction should stay in subagent" }], startedAtMs: childStart } });
    notify("item/started", { threadId: "thr_fanout_child", turnId: "fanout_child_turn", item: { id: "fanout_child_msg", type: "agentMessage", text: "Working", startedAtMs: childStart } });
    notify("item/started", { threadId, turnId, item: { id: "item_commentary_1", type: "agentMessage", text: "", phase: "commentary", startedAtMs: now } });
    notify("item/agentMessage/delta", { threadId, turnId, itemId: "item_commentary_1", delta: "Delegating to workers" });
    notify("item/completed", { threadId, turnId, item: { id: "item_commentary_1", type: "agentMessage", text: "Delegating to workers", phase: "commentary", completedAtMs: now } });
    notify("item/started", { threadId, turnId, item: { id: "item_fanout_collab", type: "collabToolCall", tool: "spawnAgent", status: "inProgress", senderThreadId: threadId, receiverThreadIds: ["thr_fanout_child"], prompt: "Secret long instructions for the worker", agentsStates: { thr_fanout_child: { status: "running", message: null } }, startedAtMs: now } });
    notify("item/started", { threadId, turnId, item: { id: "item_activity_1", type: "subAgentActivity", kind: "started", agentThreadId: "thr_fanout_child", agentPath: "/root/auditor", startedAtMs: now } });
    notify("thread/tokenUsage/updated", { threadId, turnId, tokenUsage: { total: usage(1000, 400, 100, 20), last: usage(1000, 400, 100, 20), modelContextWindow: 200000 } });
    notify("thread/tokenUsage/updated", { threadId: "thr_fanout_child", turnId: "fanout_child_turn", tokenUsage: { total: usage(500, 100, 40, 10), last: usage(500, 100, 40, 10), modelContextWindow: 200000 } });
    notify("item/completed", { threadId, turnId, item: { id: "item_fanout_collab", type: "collabToolCall", tool: "spawnAgent", status: "completed", senderThreadId: threadId, receiverThreadIds: ["thr_fanout_child"], prompt: "Secret long instructions for the worker", agentsStates: { thr_fanout_child: { status: "completed", message: "done" } }, completedAtMs: now + 10 } });
    notify("item/completed", { threadId: "thr_fanout_child", turnId: "fanout_child_turn", item: { id: "fanout_child_msg", type: "agentMessage", text: "Working done", completedAtMs: now + 10 } });
    notify("turn/completed", { threadId: "thr_fanout_child", turn: { id: "fanout_child_turn", status: "completed", startedAt: childStart, completedAt: now + 10, durationMs: 10 } });
    notify("item/completed", { threadId, turnId, item: { id: "item_agent_1", type: "agentMessage", text: "Fanout done", completedAtMs: now + 20 } });
    notify("turn/completed", { threadId, turn: { id: turnId, status: "completed", startedAt: now - 1000, completedAt: now + 20, durationMs: 1020 } });
    active = null;
    return;
  }
  if (prompt.includes("reroute")) {
    notify("model/rerouted", { threadId, turnId, fromModel: "gpt-fake", toModel: "gpt-rerouted", reason: "test" });
    finishTurn(active, "declined");
    return;
  }
  if (prompt.includes("cyrillic")) {
    finishTurn(active, "declined");
    return;
  }
  notify("item/started", { threadId, turnId, item: { id: "item_collab_1", type: "collabToolCall", tool: "spawn_agent", newThreadId: "thr_child", prompt: "Inspect repo", agentNickname: "explorer", agentStatus: "inProgress", startedAtMs: now } });
  notify("thread/tokenUsage/updated", {
    threadId, turnId,
    tokenUsage: {
      total: usage(1000, 400, 100, 20),
      last: usage(1000, 400, 100, 20),
      modelContextWindow: 200000,
    },
  });
  notify("thread/tokenUsage/updated", {
    threadId: "thr_child", turnId: "child_turn",
    tokenUsage: {
      total: usage(500, 100, 40, 10),
      last: usage(500, 100, 40, 10),
      modelContextWindow: 200000,
    },
  });
  if (prompt.includes("needs approval")) {
    const rpcId = nextApprovalId++;
    active.approval = true;
    pendingApproval.set(rpcId, active);
    send({ method: "item/commandExecution/requestApproval", id: rpcId, params: { threadId, turnId, itemId: "cmd_1", command: "rm -rf /tmp/nope", cwd: process.cwd(), reason: "Run command?" } });
  } else {
    finishTurn(active, "declined");
  }
}
function finishTurn(turn, decision) {
  const now = Date.now();
  if (turn.prompt.includes("cyrillic")) {
    const line = Buffer.from(JSON.stringify({
      method: "item/completed",
      params: { threadId: turn.threadId, turnId: turn.turnId, item: { id: "item_agent_1", type: "agentMessage", text: "Привет, мир! Проверка кириллицы.", completedAtMs: now } },
    }) + "\\n", "utf8");
    const cyrillicStart = line.indexOf(Buffer.from("Привет", "utf8"));
    const cut = cyrillicStart + 1;
    process.stdout.write(line.subarray(0, cut));
    setTimeout(() => {
      process.stdout.write(line.subarray(cut));
      notify("turn/completed", { threadId: turn.threadId, turn: { id: turn.turnId, status: "completed", startedAt: now - 1000, completedAt: now, durationMs: 1000 } });
      active = null;
    }, 25);
    return;
  }
  const suffix = decision === "accept" || decision === "acceptForSession" ? " accepted" : "";
  notify("item/completed", { threadId: turn.threadId, turnId: turn.turnId, item: { id: "item_agent_1", type: "agentMessage", text: "Hello world" + suffix, completedAtMs: now } });
  notify("item/completed", { threadId: turn.threadId, turnId: turn.turnId, item: { id: "item_collab_1", type: "collabToolCall", tool: "spawn_agent", newThreadId: "thr_child", prompt: "Inspect repo", agentNickname: "explorer", agentStatus: "completed", completedAtMs: now } });
  notify("item/completed", { threadId: "thr_child", turnId: "child_turn", item: { id: "child_agent_1", type: "agentMessage", text: "Child done", completedAtMs: now } });
  notify("turn/completed", { threadId: turn.threadId, turn: { id: turn.turnId, status: "completed", startedAt: now - 1000, completedAt: now, durationMs: 1000 } });
  notify("turn/completed", { threadId: "thr_child", turn: { id: "child_turn", status: "completed", startedAt: now - 1000, completedAt: now, durationMs: 1000 } });
  active = null;
}
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.id !== undefined && msg.method === undefined) {
    if (msg.id === 7001 && pendingDelegation) {
      const turn = pendingDelegation;
      pendingDelegation = null;
      const now = Date.now();
      const text = msg.result && msg.result.contentItems && msg.result.contentItems[0] && msg.result.contentItems[0].text || "";
      notify("item/completed", { threadId: turn.threadId, turnId: turn.turnId, item: { id: "item_delegate_1", type: "dynamicToolCall", tool: "opencode_delegate", status: "completed", success: true, contentItems: [{ type: "inputText", text }], completedAtMs: now } });
      notify("item/completed", { threadId: turn.threadId, turnId: turn.turnId, item: { id: "item_agent_1", type: "agentMessage", text: "Delegated: " + text, completedAtMs: now } });
      notify("turn/completed", { threadId: turn.threadId, turn: { id: turn.turnId, status: "completed", startedAt: now - 1000, completedAt: now, durationMs: 1000 } });
      active = null;
      return;
    }
    const turn = pendingApproval.get(msg.id);
    if (turn) {
      pendingApproval.delete(msg.id);
      finishTurn(turn, msg.result && msg.result.decision);
    }
    return;
  }
  if (msg.method === "initialize") {
    send({ id: msg.id, result: { userAgent: "fake-codex" } });
    return;
  }
  if (msg.method === "initialized") return;
  if (msg.method === "thread/start") {
    const model = msg.params.model || "gpt-fake";
    send({ id: msg.id, result: { thread: { id: "thr_test", modelProvider: "openai", model, turns: [] }, model, modelProvider: "openai", cwd: msg.params.cwd } });
    return;
  }
  if (msg.method === "thread/resume" || msg.method === "thread/read") {
    if (msg.params.threadId === "thr_missing") {
      send({ id: msg.id, error: { code: -32000, message: "thread not found: thr_missing" } });
      return;
    }
    if (msg.params.threadId === "thr_sandbox_broken") {
      const mode = msg.params.config?.["windows.sandbox"];
      if (mode === "mxc") {
        send({ id: msg.id, error: { code: -32000, message: "windows sandbox failed: mxc is not supported on this device" } });
        return;
      }
      if (mode !== "unelevated") {
        send({ id: msg.id, error: { code: -32000, message: "error resuming thread: failed to load AGENTS.md instructions for environment 'local': fs sandbox helper failed with status exit code: 1: windows sandbox failed: helper_unknown_error: setup refresh had errors" } });
        return;
      }
    }
    if (msg.params.threadId === "thr_sandbox_mxc") {
      if (msg.params.config?.["windows.sandbox"] !== "mxc") {
        send({ id: msg.id, error: { code: -32000, message: "error resuming thread: failed to load AGENTS.md instructions for environment 'local': fs sandbox helper failed with status exit code: 1: windows sandbox failed: helper_unknown_error: setup refresh had errors" } });
        return;
      }
    }
    if (msg.params.threadId === "thr_sandbox_full_access") {
      if (msg.params.sandbox !== "danger-full-access") {
        send({ id: msg.id, error: { code: -32000, message: "error resuming thread: failed to load AGENTS.md instructions for environment 'local': fs sandbox helper failed with status exit code: 1: windows sandbox failed: helper_unknown_error: setup refresh had errors" } });
        return;
      }
    }
    if (msg.params.threadId === "thr_sandbox_always_broken") {
      send({ id: msg.id, error: { code: -32000, message: "error resuming thread: failed to load AGENTS.md instructions for environment 'local': failed to prepare fs sandbox: failed to prepare Windows sandbox: windows unelevated restricted-token sandbox cannot enforce deny-read restrictions directly; refusing to run unsandboxed" } });
      return;
    }
    if (msg.params.threadId === "thr_stale_history") {
      send({ id: msg.id, result: { thread: {
        id: "thr_stale_history",
        modelProvider: "openai",
        model: "gpt-fake",
        status: { type: "idle" },
        turns: [{
          id: "turn_old",
          status: "completed",
          startedAt: 1000,
          completedAt: 2000,
          durationMs: 1000,
          items: [
            { id: "old_user", type: "userMessage", content: [{ type: "text", text: "old task" }], startedAtMs: 1000 },
            { id: "old_collab", type: "collabToolCall", tool: "spawnAgent", status: "completed", senderThreadId: "thr_stale_history", receiverThreadIds: ["thr_photo_maker"], agentsStates: { thr_photo_maker: { status: "running", message: null } }, startedAtMs: 1100, completedAtMs: 1200 },
            { id: "old_activity", type: "subAgentActivity", kind: "started", agentThreadId: "thr_photo_maker", agentPath: "/root/photo_maker", startedAtMs: 1150 },
          ],
        }],
      } } });
      return;
    }
    send({ id: msg.id, result: { thread: { id: msg.params.threadId || "thr_test", turns: [] } } });
    return;
  }
  if (msg.method === "thread/delete" || msg.method === "thread/archive") {
    send({ id: msg.id, result: {} });
    return;
  }
  if (msg.method === "turn/start") {
    if (msg.params.threadId === "thr_vanish") {
      send({ id: msg.id, error: { code: -32000, message: "thread not found: thr_vanish" } });
      return;
    }
    const threadId = msg.params.threadId;
    const turnId = "turn_1";
    startTurn(msg.params.input[0].text, threadId, turnId, msg.id);
    return;
  }
  if (msg.method === "turn/interrupt") {
    send({ id: msg.id, result: {} });
    if (active) {
      const turn = active;
      active = null;
      notify("turn/completed", { threadId: turn.threadId, turn: { id: turn.turnId, status: "interrupted", startedAt: Date.now() - 500, completedAt: Date.now(), durationMs: 500 } });
    }
    return;
  }
  if (msg.method === "model/list") {
    send({ id: msg.id, result: {
      data: [{
        id: "gpt-fake",
        displayName: "GPT Fake",
        supportedReasoningEfforts: [
          { reasoningEffort: "low", description: "Low" },
          { reasoningEffort: "medium", description: "Medium" },
          { reasoningEffort: "high", description: "High" },
        ],
        defaultReasoningEffort: "medium",
        description: "Fake test model",
        serviceTiers: [{ id: "fast", name: "Fast", description: "Faster responses" }],
        defaultServiceTier: "fast",
        inputModalities: ["text", "image"],
        upgrade: "gpt-next",
        upgradeInfo: { model: "gpt-next", upgradeCopy: "Upgrade soon" },
        isDefault: true,
      }],
      nextCursor: null,
    } });
    return;
  }
  if (msg.id !== undefined) send({ id: msg.id, result: {} });
});
`;

async function createFakeCodex(): Promise<{ dir: string; executable: string; cleanup: () => Promise<void> }> {
  const dir = await mkdtemp(path.join(tmpdir(), "codex-fake-"));
  const executable = path.join(dir, "fake-codex.js");
  await writeFile(executable, FAKE_APP_SERVER, "utf8");
  await chmod(executable, 0o755);
  return { dir, executable, cleanup: () => rm(dir, { recursive: true, force: true }) };
}

test("Codex usage breakdown maps cached and reasoning tokens without double counting", () => {
  const usage = codexUsageBreakdown({
    totalTokens: 1100,
    inputTokens: 1000,
    cachedInputTokens: 400,
    cacheWriteInputTokens: 100,
    outputTokens: 100,
    reasoningOutputTokens: 20,
  });
  assert.deepEqual(usage, { input: 500, output: 80, reasoning: 20, cacheRead: 400, cacheWrite: 100 });
  assert.equal((usage?.input ?? 0) + (usage?.output ?? 0) + (usage?.reasoning ?? 0) + (usage?.cacheRead ?? 0) + (usage?.cacheWrite ?? 0), 1100);
});

test("Codex app-server streams a turn, answers approvals and attributes child usage", async () => {
  const fake = await createFakeCodex();
  const log: string[] = [];
  const manager = new CodexManager({ executable: fake.executable, log: (line) => log.push(line) });
  try {
    const cwd = process.cwd();
    const ensured = await manager.ensureThread(PROJECT, cwd, undefined, "Codex chat", undefined);
    assert.equal(ensured.id, "thr_test");
    assert.deepEqual(await manager.listModels(PROJECT, cwd), ["gpt-fake"]);
    assert.deepEqual(await manager.listModelCatalog(PROJECT, cwd), [{
      id: "gpt-fake",
      variants: ["low", "medium", "high"],
      defaultVariant: "medium",
      variantDescriptions: { low: "Low", medium: "Medium", high: "High" },
      displayName: "GPT Fake",
      description: "Fake test model",
      serviceTiers: [{ id: "fast", name: "Fast", description: "Faster responses" }],
      defaultServiceTier: "fast",
      inputModalities: ["text", "image"],
      isDefault: true,
      upgradeModel: "gpt-next",
      upgradeMessage: "Upgrade soon",
    }]);
    assert.equal(manager.resolveEffort("gpt-fake"), "medium");
    assert.equal(manager.resolveEffort("gpt-fake", "low"), "low");

    const events: ChatV2Event[] = [];
    manager.on("event", (event: ChatV2Event) => events.push(event));
    let resolvedPermission = false;
    const completed = new Promise<ChatV2Event[]>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`timed out; log=${log.join(" | ")}`)), 10_000);
      manager.on("event", (event: ChatV2Event) => {
        if (event.type === "permission" && !resolvedPermission) {
          resolvedPermission = true;
          void manager.replyPermission("thr_test", event.request.id, "once", PROJECT)
            .catch((error) => reject(error));
        }
        if (event.type === "session" && event.sessionId === "thr_test" && event.state.status === "completed") {
          clearTimeout(timer);
          resolve(events);
        }
      });
    });

    const sent = await manager.prompt(PROJECT, cwd, "thr_test", "needs approval");
    assert.match(sent.userMessageId, /^msg_codex_/);
    await completed;

    assert.ok(events.some((event) => event.type === "message-upsert" && event.message.role === "user" && event.message.status === "pending"), "optimistic user row is emitted");
    assert.ok(events.some((event) => event.type === "permission" && event.request.action === "command" && event.request.resources[0] === "rm -rf /tmp/nope"));
    assert.ok(events.some((event) => event.type === "permission-resolved"));

    const snap = await manager.getSnapshot(PROJECT, cwd, "thr_test");
    const user = snap.messages.find((message) => message.role === "user");
    const assistant = snap.messages.find((message) => message.id === "item_agent_1");
    assert.equal(user?.parts.find((part) => part.kind === "text")?.text, "needs approval");
    assert.equal(assistant?.parts.find((part) => part.kind === "text")?.text, "Hello world accepted");
    assert.equal(assistant?.status, "completed");

    assert.equal(snap.state.usage?.orchestrator.input, 600);
    assert.equal(snap.state.usage?.orchestrator.cacheRead, 400);
    assert.equal(snap.state.usage?.orchestrator.output, 80);
    assert.equal(snap.state.usage?.orchestrator.reasoning, 20);
    assert.equal(snap.state.usage?.subagents.input, 400);
    assert.equal(snap.state.usage?.total.input, 1000);
    assert.equal(snap.state.tasks?.length, 1);
    assert.equal(snap.state.tasks?.[0]?.id, "item_user_1");
    assert.equal(snap.state.tasks?.[0]?.prompt, "needs approval");
    assert.equal(snap.state.tasks?.[0]?.subagents.length, 1);
    assert.equal(snap.state.tasks?.[0]?.subagents[0]?.sessionId, "thr_child");
    assert.equal(snap.state.tasks?.[0]?.subagents[0]?.agent, "explorer");
    assert.equal(snap.state.tasks?.[0]?.subagents[0]?.usage.input, 400);
    assert.equal(snap.state.tasks?.[0]?.total.input, 1000);
    assert.equal(snap.state.contextUsage?.limit, 200_000);
    assert.equal(snap.state.lastTurn?.outcome, "completed");

    assert.equal(manager.isSubagentThread(PROJECT, "thr_child"), true);
    assert.equal(manager.cachedSession(PROJECT, "thr_test")?.messages.length, snap.messages.length);
    const firstCount = events.filter((event) => event.type === "message-upsert" && event.message.role === "user").length;
    assert.equal(firstCount >= 1, true);
  } finally {
    await manager.shutdown();
    await fake.cleanup();
  }
});

test("Codex fanout subagents use receiverThreadIds/agentsStates and keep root commentary visible", async () => {
  const fake = await createFakeCodex();
  const log: string[] = [];
  const manager = new CodexManager({ executable: fake.executable, log: (line) => log.push(line) });
  try {
    const cwd = process.cwd();
    await manager.ensureThread(PROJECT, cwd, undefined, "Codex fanout", undefined);
    const completed = new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`timed out; log=${log.join(" | ")}`)), 10_000);
      manager.on("event", (event: ChatV2Event) => {
        if (event.type === "session" && event.sessionId === "thr_test" && event.state.status === "completed") {
          clearTimeout(timer);
          resolve();
        }
      });
    });
    await manager.prompt(PROJECT, cwd, "thr_test", "fanout work");
    await completed;

    const snap = await manager.getSnapshot(PROJECT, cwd, "thr_test");
    const subagent = snap.state.subagents?.find((item) => item.sessionId === "thr_fanout_child");
    assert.ok(subagent, "fanout child thread is registered as a subagent");
    assert.equal(subagent.status, "completed");
    assert.equal(subagent.title, "auditor");
    assert.equal(snap.state.tasks?.at(-1)?.subagents.some((item) => item.sessionId === "thr_fanout_child"), true);

    const commentary = snap.messages.find((message) => message.id === "item_commentary_1");
    assert.equal(commentary?.parts[0]?.kind, "text", "root Codex commentary stays visible in the chat");
    assert.equal(commentary?.parts[0]?.text, "Delegating to workers");
    assert.equal(commentary?.parts[0]?.metadata?.commentary, true);
    const serialized = JSON.stringify(snap.messages);
    assert.equal(serialized.includes("Secret long instructions for the worker"), false, "raw subagent prompts are not poured into chat parts");
    assert.equal(serialized.includes("Child instruction should stay in subagent"), false, "child user instructions stay in the subagent transcript");
    assert.equal(snap.messages.some((message) => message.parts.some((part) => part.toolName === "subagent")), false, "collab coordination cards are hidden from the parent chat");

    const child = manager.cachedSession(PROJECT, "thr_fanout_child");
    assert.equal(child?.messages.some((message) => message.parts.some((part) => part.text === "Working done")), true);
    assert.equal(child?.messages.some((message) => message.parts.some((part) => part.text === "Child instruction should stay in subagent")), true);
    assert.equal(manager.isSubagentThread(PROJECT, "thr_fanout_child"), true);
  } finally {
    await manager.shutdown();
    await fake.cleanup();
  }
});

test("Codex does not keep finished, stale or stopped subagents running forever", async () => {
  const runPrompt = async (prompt: string) => {
    const fake = await createFakeCodex();
    const log: string[] = [];
    const manager = new CodexManager({ executable: fake.executable, log: (line) => log.push(line) });
    try {
      const cwd = process.cwd();
      await manager.ensureThread(PROJECT, cwd, undefined, "Codex subagents", undefined);
      const done = new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error(`timed out; log=${log.join(" | ")}`)), 10_000);
        const onEvent = (event: ChatV2Event) => {
          if (event.type === "session" && event.sessionId === "thr_test" && event.state.status === "completed") {
            clearTimeout(timer);
            manager.off("event", onEvent);
            resolve();
          }
        };
        manager.on("event", onEvent);
      });
      await manager.prompt(PROJECT, cwd, "thr_test", prompt);
      await done;
      return await manager.getSnapshot(PROJECT, cwd, "thr_test");
    } finally {
      await manager.shutdown();
      await fake.cleanup();
    }
  };

  const early = await runPrompt("earlydone");
  assert.equal(early.state.subagents?.find((item) => item.sessionId === "thr_early_child")?.status, "completed");

  const stuckSnapshot = await runPrompt("stuck");
  const stuck = stuckSnapshot.state.subagents?.find((item) => item.sessionId === "thr_stuck_child");
  assert.ok(stuck);
  assert.equal(stuck.status, "cancelled");
  assert.equal(stuckSnapshot.state.subagents?.some((item) => item.status === "running" || item.status === "waiting"), false);
});

test("Codex inactive history reconciliation clears stale running subagents on load", async () => {
  const fake = await createFakeCodex();
  const log: string[] = [];
  const manager = new CodexManager({ executable: fake.executable, log: (line) => log.push(line) });
  try {
    const snap = await manager.getSnapshot(PROJECT, process.cwd(), "thr_stale_history");
    const photo = snap.state.subagents?.find((item) => item.sessionId === "thr_photo_maker");
    assert.ok(photo, "historical subagent is present");
    assert.equal(photo.title, "photo_maker");
    assert.equal(photo.status, "cancelled");
    assert.equal(snap.state.subagents?.some((item) => item.status === "running" || item.status === "waiting"), false);
  } finally {
    await manager.shutdown();
    await fake.cleanup();
  }
});

test("Codex reports the effective model and follows per-turn overrides and reroutes", async () => {
  const fake = await createFakeCodex();
  const log: string[] = [];
  const manager = new CodexManager({ executable: fake.executable, log: (line) => log.push(line) });
  try {
    const cwd = process.cwd();
    await manager.ensureThread(PROJECT, cwd, undefined, "Models", "gpt-chosen");
    let snap = await manager.getSnapshot(PROJECT, cwd, "thr_test");
    assert.equal(snap.state.model?.id, "gpt-chosen");

    const waitForCompleted = () => new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`timed out; log=${log.join(" | ")}`)), 10_000);
      const onEvent = (event: ChatV2Event) => {
        if (event.type === "session" && event.sessionId === "thr_test" && event.state.status === "completed") {
          clearTimeout(timer);
          manager.off("event", onEvent);
          resolve();
        }
      };
      manager.on("event", onEvent);
    });

    let done = waitForCompleted();
    await manager.prompt(PROJECT, cwd, "thr_test", "reroute", undefined, "gpt-next", "high");
    await done;
    snap = await manager.getSnapshot(PROJECT, cwd, "thr_test");
    assert.equal(snap.state.model?.id, "gpt-rerouted", "the server-confirmed rerouted model wins over the requested one");
    assert.equal(snap.state.model?.variant, "high", "rerouting a model keeps the chosen reasoning effort");

    done = waitForCompleted();
    await manager.prompt(PROJECT, cwd, "thr_test", "hello", undefined, "gpt-next-2", "low");
    await done;
    snap = await manager.getSnapshot(PROJECT, cwd, "thr_test");
    assert.equal(snap.state.model?.id, "gpt-next-2", "a later per-turn model override is reflected in session state");
    assert.equal(snap.state.model?.variant, "low", "a per-turn effort override is reflected in session state");
  } finally {
    await manager.shutdown();
    await fake.cleanup();
  }
});

test("Codex dynamic tool delegates a task to OpenCode and returns its answer", async () => {
  const fake = await createFakeCodex();
  const log: string[] = [];
  const requests: Array<{ projectName: string; threadId: string; prompt: string; context: string }> = [];
  const manager = new CodexManager({
    executable: fake.executable,
    log: (line) => log.push(line),
    delegateToOpenCode: async (request) => {
      requests.push({ projectName: request.projectName, threadId: request.threadId, prompt: request.prompt, context: request.context });
      return "OpenCode result 42";
    },
  });
  try {
    const cwd = process.cwd();
    await manager.ensureThread(PROJECT, cwd, undefined, "Delegate", undefined);
    const completed = new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`timed out; log=${log.join(" | ")}`)), 10_000);
      manager.on("event", (event: ChatV2Event) => {
        if (event.type === "session" && event.sessionId === "thr_test" && event.state.status === "completed") {
          clearTimeout(timer);
          resolve();
        }
      });
    });
    await manager.prompt(PROJECT, cwd, "thr_test", "please delegate");
    await completed;
    assert.equal(requests.length, 1);
    assert.equal(requests[0]?.projectName, PROJECT);
    assert.equal(requests[0]?.threadId, "thr_test");
    assert.equal(requests[0]?.prompt, "Do delegated work");
    assert.equal(requests[0]?.context, "fresh");
    const snap = await manager.getSnapshot(PROJECT, cwd, "thr_test");
    const assistant = snap.messages.find((message) => message.id === "item_agent_1");
    assert.equal(assistant?.parts.find((part) => part.kind === "text")?.text, "Delegated: OpenCode result 42");
    const tool = snap.messages.find((message) => message.id === "item_delegate_1");
    assert.equal(tool?.parts[0]?.toolName, "opencode");
    assert.equal(tool?.parts[0]?.metadata?.prompt, "Do delegated work");
    assert.equal(tool?.parts[0]?.metadata?.context, "fresh");
    manager.updateDelegationProgress(PROJECT, "thr_test", "item_delegate_1", [{
      id: "hidden_msg_1",
      sessionId: "hidden_session",
      role: "assistant",
      parts: [{ id: "hidden_part_1", messageId: "hidden_msg_1", sessionId: "hidden_session", kind: "text", text: "OpenCode intermediate step" }],
    }]);
    const snapAfterProgress = await manager.getSnapshot(PROJECT, cwd, "thr_test");
    const toolAfterProgress = snapAfterProgress.messages.find((message) => message.id === "item_delegate_1");
    const progress = toolAfterProgress?.parts[0]?.metadata?.delegationMessages;
    assert.equal(Array.isArray(progress) ? progress.length : -1, 1, "delegation progress is attached to the tool card");
    const relayed = snapAfterProgress.messages.find((message) => message.id === "delegation:item_delegate_1:hidden_msg_1");
    assert.equal(relayed?.role, "assistant");
    assert.equal(relayed?.parts[0]?.text, "OpenCode intermediate step", "a short worker message appears immediately in the parent Codex chat");
    assert.equal(relayed?.parts[0]?.metadata?.delegationRelay, true);

    manager.updateDelegationProgress(PROJECT, "thr_test", "item_delegate_1", [{
      id: "hidden_msg_1",
      sessionId: "hidden_session",
      role: "assistant",
      parts: [{ id: "hidden_part_1", messageId: "hidden_msg_1", sessionId: "hidden_session", kind: "text", text: "OpenCode intermediate step" }],
    }, {
      id: "hidden_msg_long",
      sessionId: "hidden_session",
      role: "assistant",
      parts: [{ id: "hidden_part_long", messageId: "hidden_msg_long", sessionId: "hidden_session", kind: "text", text: "x".repeat(1001) }],
    }]);
    const snapAfterLong = await manager.getSnapshot(PROJECT, cwd, "thr_test");
    assert.equal(snapAfterLong.messages.some((message) => message.id === "delegation:item_delegate_1:hidden_msg_long"), false, "long worker reports stay only in the delegation card");
  } finally {
    await manager.shutdown();
    await fake.cleanup();
  }
});

test("Codex dynamic tool forwards the continue context mode to OpenCode", async () => {
  const fake = await createFakeCodex();
  const log: string[] = [];
  const requests: Array<{ context: string }> = [];
  const manager = new CodexManager({
    executable: fake.executable,
    log: (line) => log.push(line),
    delegateToOpenCode: async (request) => {
      requests.push({ context: request.context });
      return "continued result";
    },
  });
  try {
    const cwd = process.cwd();
    await manager.ensureThread(PROJECT, cwd, undefined, "Delegate continue", undefined);
    const completed = new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`timed out; log=${log.join(" | ")}`)), 10_000);
      manager.on("event", (event: ChatV2Event) => {
        if (event.type === "session" && event.sessionId === "thr_test" && event.state.status === "completed") {
          clearTimeout(timer);
          resolve();
        }
      });
    });
    await manager.prompt(PROJECT, cwd, "thr_test", "please delegate continue");
    await completed;
    assert.deepEqual(requests, [{ context: "continue" }]);
    const snap = await manager.getSnapshot(PROJECT, cwd, "thr_test");
    const tool = snap.messages.find((message) => message.id === "item_delegate_1");
    assert.equal(tool?.parts[0]?.metadata?.context, "continue");
  } finally {
    await manager.shutdown();
    await fake.cleanup();
  }
});

test("Codex command output deltas stay in the tool card instead of chat text", async () => {
  const fake = await createFakeCodex();
  const log: string[] = [];
  const manager = new CodexManager({ executable: fake.executable, log: (line) => log.push(line) });
  try {
    const cwd = process.cwd();
    await manager.ensureThread(PROJECT, cwd, undefined, "Shell output", undefined);
    const completed = new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`timed out; log=${log.join(" | ")}`)), 10_000);
      manager.on("event", (event: ChatV2Event) => {
        if (event.type === "session" && event.sessionId === "thr_test" && event.state.status === "completed") {
          clearTimeout(timer);
          resolve();
        }
      });
    });
    await manager.prompt(PROJECT, cwd, "thr_test", "shellout");
    await completed;
    const snap = await manager.getSnapshot(PROJECT, cwd, "thr_test");
    const commandMessage = snap.messages.find((message) => message.id === "item_cmd_1");
    assert.equal(commandMessage?.parts.some((part) => part.kind === "text"), false);
    assert.equal(commandMessage?.parts.find((part) => part.kind === "tool")?.output, "garbage line 1\ngarbage line 2\n");
    const leaked = snap.messages.some((message) => message.parts.some((part) => part.kind === "text" && part.text?.includes("garbage")));
    assert.equal(leaked, false);
    const assistant = snap.messages.find((message) => message.id === "item_agent_1");
    assert.equal(assistant?.parts.find((part) => part.kind === "text")?.text, "Shell output checked");
  } finally {
    await manager.shutdown();
    await fake.cleanup();
  }
});

test("Codex stdout decoding preserves Cyrillic split across pipe chunks", async () => {
  const fake = await createFakeCodex();
  const log: string[] = [];
  const manager = new CodexManager({ executable: fake.executable, log: (line) => log.push(line) });
  try {
    const cwd = process.cwd();
    await manager.ensureThread(PROJECT, cwd, undefined, "Codex encoding", undefined);
    const completed = new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`timed out; log=${log.join(" | ")}`)), 10_000);
      manager.on("event", (event: ChatV2Event) => {
        if (event.type === "session" && event.sessionId === "thr_test" && event.state.status === "completed") {
          clearTimeout(timer);
          resolve();
        }
      });
    });
    await manager.prompt(PROJECT, cwd, "thr_test", "cyrillic");
    await completed;
    const snap = await manager.getSnapshot(PROJECT, cwd, "thr_test");
    const assistant = snap.messages.find((message) => message.id === "item_agent_1");
    const text = assistant?.parts.find((part) => part.kind === "text")?.text;
    assert.equal(text, "Привет, мир! Проверка кириллицы.");
    assert.equal(text?.includes("\uFFFD"), false);
  } finally {
    await manager.shutdown();
    await fake.cleanup();
  }
});

test("Codex retries the Windows sandbox chain and prefers MXC when available", async () => {
  const fake = await createFakeCodex();
  const manager = new CodexManager({ executable: fake.executable, log: () => undefined });
  try {
    const cwd = process.cwd();
    const ensured = await manager.ensureThread(PROJECT, cwd, "thr_sandbox_mxc", "MXC chat", undefined);
    assert.equal(ensured.id, "thr_sandbox_mxc");
  } finally {
    await manager.shutdown();
    await fake.cleanup();
  }
});

test("Codex recreates a stored thread that vanished on the server", async () => {
  const fake = await createFakeCodex();
  const manager = new CodexManager({ executable: fake.executable, log: () => undefined });
  try {
    const cwd = process.cwd();
    const ensured = await manager.ensureThread(PROJECT, cwd, "thr_missing", "Recovered chat", undefined);
    assert.equal(ensured.id, "thr_test");
    const snapshot = await manager.getSnapshot(PROJECT, cwd, ensured.id);
    assert.equal(snapshot.sessionId, "thr_test");
  } finally {
    await manager.shutdown();
    await fake.cleanup();
  }
});

test("host recreates a Codex thread that disappears before turn/start and retries the prompt", async () => {
  const fake = await createFakeCodex();
  const dir = await mkdtemp(path.join(tmpdir(), "codex-host-vanish-"));
  const workspace = path.join(dir, "workspace");
  await mkdir(path.join(workspace, PROJECT), { recursive: true });
  const host = new OpenCodeHost({ userDataPath: path.join(dir, "user-data"), codexPath: fake.executable, log: () => undefined });
  try {
    await host.saveState({
      workspacePath: workspace,
      projects: [{
        name: PROJECT,
        model: "opencode/big-pickle",
        backend: "codex",
        activeSessionId: "s1",
        sessions: [{ id: "s1", backend: "codex", codexThreadId: "thr_vanish", title: "Lost thread", updatedAt: 1, messages: [] }],
      }],
      workspaceProjects: {},
      sandbox: false,
      sandboxPath: "",
      syncEnabled: false,
    });
    let completed = false;
    host.on("v2-event", (event: ChatV2Event) => {
      if (event.type === "session" && event.sessionId === "s1" && event.state.status === "completed") completed = true;
    });
    await host.promptV2(PROJECT, "s1", "hello after vanish", false);
    for (let attempt = 0; attempt < 100 && !completed; attempt++) await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(completed, true);
    const session = (await host.loadState()).projects[0]?.sessions[0];
    assert.equal(session?.codexThreadId, "thr_test");
    const snapshot = await host.getV2Snapshot(PROJECT, "s1", false);
    assert.equal(snapshot.messages.some((message) => message.role === "assistant"), true);
  } finally {
    await host.shutdown();
    await fake.cleanup();
    await rm(dir, { recursive: true, force: true });
  }
});

test("delegation queue drops cancelled calls and frees the project slot", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "delegation-queue-"));
  const host = new OpenCodeHost({ userDataPath: dir });
  try {
    const internals = host as unknown as {
      enqueueDelegation(projectName: string, signal: AbortSignal, run: (signal: AbortSignal) => Promise<string>): Promise<string>;
    };
    const firstController = new AbortController();
    let started = 0;
    const first = internals.enqueueDelegation("demo", firstController.signal, (signal) => {
      started += 1;
      return new Promise((_, reject) => {
        signal.addEventListener("abort", () => reject(signal.reason), { once: true });
      });
    });
    await new Promise((resolve) => setTimeout(resolve, 0));
    const secondController = new AbortController();
    let secondRan = false;
    const second = internals.enqueueDelegation("demo", secondController.signal, async () => {
      secondRan = true;
      return "second";
    });
    secondController.abort(new Error("cancelled queued"));
    await assert.rejects(second, /cancelled queued/);
    assert.equal(secondRan, false, "a cancelled queued delegation never starts");
    firstController.abort(new Error("cancelled running"));
    await assert.rejects(first, /cancelled running/);
    const third = await internals.enqueueDelegation("demo", new AbortController().signal, async () => "next");
    assert.equal(third, "next");
    assert.equal(started, 1);
  } finally {
    await host.shutdown();
    await rm(dir, { recursive: true, force: true });
  }
});

test("interrupting a Codex session cancels its active delegations immediately", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "delegation-cancel-"));
  const workspace = path.join(dir, "workspace");
  await mkdir(path.join(workspace, PROJECT), { recursive: true });
  const host = new OpenCodeHost({ userDataPath: path.join(dir, "user-data"), log: () => undefined });
  try {
    await host.saveState({
      workspacePath: workspace,
      projects: [{
        name: PROJECT,
        model: "opencode/big-pickle",
        backend: "codex",
        activeSessionId: "s1",
        sessions: [{ id: "s1", backend: "codex", codexThreadId: "thr_root", title: "Codex", updatedAt: 1, messages: [] }],
      }],
      workspaceProjects: {},
      sandbox: false,
      sandboxPath: "",
      syncEnabled: false,
    });
    const internals = host as unknown as {
      activeDelegations: Map<string, { projectName: string; threadId: string; rootThreadId: string; cancel: (reason?: string) => void }>;
    };
    let cancelled = "";
    internals.activeDelegations.set("call-child", {
      projectName: PROJECT,
      threadId: "thr_child",
      rootThreadId: "thr_root",
      cancel: (reason) => { cancelled = reason ?? ""; },
    });
    await host.interruptV2(PROJECT, "s1", false);
    assert.match(cancelled, /interrupted/);
  } finally {
    await host.shutdown();
    await rm(dir, { recursive: true, force: true });
  }
});

test("host honors an explicit no-sandbox Codex project setting to bypass a broken sandbox", async () => {
  const fake = await createFakeCodex();
  const dir = await mkdtemp(path.join(tmpdir(), "codex-host-full-access-"));
  const workspace = path.join(dir, "workspace");
  await mkdir(path.join(workspace, PROJECT), { recursive: true });
  const host = new OpenCodeHost({ userDataPath: path.join(dir, "user-data"), codexPath: fake.executable, log: () => undefined });
  try {
    await host.saveState({
      workspacePath: workspace,
      projects: [{
        name: PROJECT,
        model: "opencode/big-pickle",
        backend: "codex",
        codexSandbox: "none",
        activeSessionId: "s1",
        sessions: [{ id: "s1", backend: "codex", codexThreadId: "thr_sandbox_full_access", title: "Full access thread", updatedAt: 1, messages: [] }],
      }],
      workspaceProjects: {},
      sandbox: false,
      sandboxPath: "",
      syncEnabled: false,
    });
    let completed = false;
    host.on("v2-event", (event: ChatV2Event) => {
      if (event.type === "session" && event.sessionId === "s1" && event.state.status === "completed") completed = true;
    });
    await host.promptV2(PROJECT, "s1", "hello without codex sandbox", false);
    for (let attempt = 0; attempt < 100 && !completed; attempt++) await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(completed, true);
    assert.equal((await host.loadState()).projects[0]?.sessions[0]?.codexThreadId, "thr_sandbox_full_access");
  } finally {
    await host.shutdown();
    await fake.cleanup();
    await rm(dir, { recursive: true, force: true });
  }
});

test("host retries a Codex resume with an unelevated Windows sandbox and sends the prompt", async () => {
  const fake = await createFakeCodex();
  const dir = await mkdtemp(path.join(tmpdir(), "codex-host-sandbox-retry-"));
  const workspace = path.join(dir, "workspace");
  await mkdir(path.join(workspace, PROJECT), { recursive: true });
  const host = new OpenCodeHost({ userDataPath: path.join(dir, "user-data"), codexPath: fake.executable, log: () => undefined });
  try {
    await host.saveState({
      workspacePath: workspace,
      projects: [{
        name: PROJECT,
        model: "opencode/big-pickle",
        backend: "codex",
        activeSessionId: "s1",
        sessions: [{ id: "s1", backend: "codex", codexThreadId: "thr_sandbox_broken", title: "Retry thread", updatedAt: 1, messages: [] }],
      }],
      workspaceProjects: {},
      sandbox: false,
      sandboxPath: "",
      syncEnabled: false,
    });
    let completed = false;
    host.on("v2-event", (event: ChatV2Event) => {
      if (event.type === "session" && event.sessionId === "s1" && event.state.status === "completed") completed = true;
    });
    await host.promptV2(PROJECT, "s1", "hello with sandbox fallback", false);
    for (let attempt = 0; attempt < 100 && !completed; attempt++) await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(completed, true);
    assert.equal((await host.loadState()).projects[0]?.sessions[0]?.codexThreadId, "thr_sandbox_broken");
    const snapshot = await host.getV2Snapshot(PROJECT, "s1", false);
    assert.equal(snapshot.messages.some((message) => message.role === "assistant"), true);
  } finally {
    await host.shutdown();
    await fake.cleanup();
    await rm(dir, { recursive: true, force: true });
  }
});

test("host opens cached Codex history when the Windows sandbox helper blocks resume", async () => {
  const fake = await createFakeCodex();
  const dir = await mkdtemp(path.join(tmpdir(), "codex-host-sandbox-"));
  const workspace = path.join(dir, "workspace");
  const userData = path.join(dir, "user-data");
  await mkdir(path.join(workspace, PROJECT), { recursive: true });
  const now = Date.now();
  const cache = new ChatV2Cache(path.join(userData, "chatv2-cache"));
  await cache.save({
    projectName: PROJECT,
    mode: "local",
    sessionId: "thr_sandbox_always_broken",
    sessionUpdatedAt: now,
    title: "Cached thread",
    messageCount: 1,
    messages: [{
      id: "cached_assistant",
      sessionId: "thr_sandbox_always_broken",
      role: "assistant",
      status: "completed",
      createdAt: now,
      updatedAt: now,
      parts: [{ id: "cached_assistant:text:0", messageId: "cached_assistant", sessionId: "thr_sandbox_always_broken", kind: "text", text: "Cached answer", createdAt: now }],
    }],
  });
  const host = new OpenCodeHost({ userDataPath: userData, codexPath: fake.executable, log: () => undefined });
  try {
    await host.saveState({
      workspacePath: workspace,
      projects: [{
        name: PROJECT,
        model: "opencode/big-pickle",
        backend: "codex",
        activeSessionId: "s1",
        sessions: [{ id: "s1", backend: "codex", codexThreadId: "thr_sandbox_always_broken", title: "Lost thread", updatedAt: 1, messages: [] }],
      }],
      workspaceProjects: {},
      sandbox: false,
      sandboxPath: "",
      syncEnabled: false,
    });
    const snapshot = await host.getV2Snapshot(PROJECT, "s1", false);
    assert.equal(snapshot.sessionId, "s1");
    assert.equal(snapshot.messages.some((message) => message.parts.some((part) => part.text === "Cached answer")), true);
  } finally {
    await host.shutdown();
    await fake.cleanup();
    await rm(dir, { recursive: true, force: true });
  }
});

test("host routes a Codex session and publishes backend, usage and tasks to mobile sync", async () => {
  const fake = await createFakeCodex();
  const dir = await mkdtemp(path.join(tmpdir(), "codex-host-"));
  const workspace = path.join(dir, "workspace");
  await mkdir(path.join(workspace, PROJECT), { recursive: true });
  const host = new OpenCodeHost({ userDataPath: path.join(dir, "user-data"), codexPath: fake.executable, log: () => undefined });
  try {
    await host.saveState({
      workspacePath: workspace,
      projects: [{
        name: PROJECT,
        model: "opencode/big-pickle",
        backend: "codex",
        activeSessionId: "s1",
        sessions: [{ id: "s1", backend: "codex", title: "New session", updatedAt: 1, messages: [] }],
      }],
      workspaceProjects: {},
      sandbox: false,
      sandboxPath: "",
      syncEnabled: false,
    });

    const internals = host as unknown as {
      buildSyncSnapshot(): Promise<{ projects: Array<Record<string, any>> }>;
    };

    let replied = false;
    const completed = new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("timed out waiting for Codex host completion")), 10_000);
      host.on("v2-event", (event: ChatV2Event) => {
        if (event.type === "permission" && event.sessionId === "s1" && !replied) {
          replied = true;
          void host.replyPermissionV2(PROJECT, "s1", event.request.id, "once", false).catch((error) => reject(error));
        }
        if (event.type === "session" && event.sessionId === "s1" && event.state.status === "completed") {
          clearTimeout(timer);
          resolve();
        }
      });
    });
    await host.promptV2(PROJECT, "s1", "needs approval", false);
    await completed;

    const state = await host.loadState();
    assert.equal(state.projects[0]?.sessions[0]?.backend, "codex");
    assert.equal(state.projects[0]?.sessions[0]?.codexThreadId, "thr_test");

    const snapshot = await host.getV2Snapshot(PROJECT, "s1", false);
    assert.equal(snapshot.sessionId, "s1");
    assert.equal(snapshot.state.usage?.total.input, 1000);
    assert.equal(snapshot.state.tasks?.[0]?.subagents[0]?.sessionId, "thr_child");

    const sync = await internals.buildSyncSnapshot();
    const synced = sync.projects.find((project) => project.name === PROJECT)?.sessions.find((session: any) => session.id === "s1");
    assert.equal(synced?.backend, "codex");
    assert.equal(synced?.usage?.total.input, 1000);
    assert.equal(synced?.tasks?.[0]?.id, "item_user_1");
    assert.equal(synced?.messages.some((message: any) => message.role === "assistant" && message.content.includes("accepted")), true);
  } finally {
    await host.shutdown();
    await fake.cleanup();
    await rm(dir, { recursive: true, force: true });
  }
});
