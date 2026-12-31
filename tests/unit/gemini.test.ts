import test from "node:test";
import assert from "node:assert/strict";
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { GeminiManager, isMissingGeminiSessionError, type GeminiDelegationRequest } from "../../electron/gemini";
import { OpenCodeHost } from "../../electron/host";
import type { ChatV2Event } from "../../src/types";

const PROJECT = "demo";

const FAKE_AGY = `#!/usr/bin/env node
const fs = require("node:fs");
const { spawn } = require("node:child_process");
const args = process.argv.slice(2);
const logFile = process.env.FAKE_AGY_LOG;
function log(entry) {
  if (logFile) fs.appendFileSync(logFile, JSON.stringify(entry) + "\\n");
}
if (args[0] === "--version") {
  console.log("agy 1.9.0-fake");
  process.exit(0);
}
if (args[0] === "login") {
  if (args[1] === "--status") console.log("signed in as test@example.com (Google AI Pro)");
  process.exit(0);
}
if (args[0] === "models") {
  const lines = [
    "gemini-4-neon-xhigh\\tGemini 4 Neon (XHigh)",
    "gemini-4-neon-high\\tGemini 4 Neon (High)",
    "gemini-4-neon-medium\\tGemini 4 Neon (Medium)",
    "gemini-4-neon-low\\tGemini 4 Neon (Low)",
    "gemini-4-carbon-high\\tGemini 4 Carbon (High)",
    "gemini-4-carbon-medium\\tGemini 4 Carbon (Medium)",
    "gemini-4-carbon-low\\tGemini 4 Carbon (Low)",
    "gemini-pro-orchestrator-neon\\tOrchestrator (Neon)",
  ];
  console.log(lines.join("\\n"));
  process.exit(0);
}
if (args[0] !== "acp") {
  console.error("unknown command: " + args.join(" "));
  process.exit(1);
}
const readline = require("node:readline");
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
const FAMILIES = {
  "gemini-4-neon": { name: "Gemini 4 Neon", levels: ["low", "medium", "high", "xhigh"] },
  "gemini-4-carbon": { name: "Gemini 4 Carbon", levels: ["low", "medium", "high"] },
  "gemini-pro-orchestrator-neon": { name: "Orchestrator (Neon)", levels: [] },
};
const MODES = ["default", "accept-edits", "auto", "plan"];
const sessions = new Map();
let nextSessions = 0;
let nextServerId = 1000;
const pendingClient = new Map();
function send(obj) { process.stdout.write(JSON.stringify(obj) + "\\n"); }
function reply(id, result) { send({ jsonrpc: "2.0", id, result }); }
function replyError(id, code, message) { send({ jsonrpc: "2.0", id, error: { code, message } }); }
function update(sessionId, kind, extra) {
  send({ jsonrpc: "2.0", method: "session/update", params: { sessionId, update: Object.assign({ sessionUpdate: kind }, extra) } });
}
function rpcRequest(method, params) {
  return new Promise((resolve) => {
    const id = nextServerId++;
    pendingClient.set(id, resolve);
    send({ jsonrpc: "2.0", id, method, params });
  });
}
function availableModels() {
  const out = [];
  for (const [base, family] of Object.entries(FAMILIES)) {
    if (family.levels.length) for (const level of family.levels) out.push({ modelId: base + "-" + level, name: family.name + " (" + level + ")" });
    else out.push({ modelId: base, name: family.name });
  }
  return out;
}
function sessionInfo(session) {
  const levels = FAMILIES[session.model] ? FAMILIES[session.model].levels : [];
  const currentModelId = session.effort ? session.model + "-" + session.effort : session.model;
  return {
    sessionId: session.id,
    models: { availableModels: availableModels(), currentModelId },
    configOptions: [
      {
        id: "model", name: "Model", category: "model", type: "select", currentValue: session.model,
        options: Object.keys(FAMILIES).map((base) => ({ value: base, name: FAMILIES[base].name })),
      },
      {
        id: "thought_level", name: "Thinking Level", category: "thought_level", type: "select", currentValue: session.effort || "high",
        options: levels.map((level) => ({ value: level, name: level })),
      },
      {
        id: "mode", name: "Mode", category: "mode", type: "select", currentValue: session.mode,
        options: MODES.map((mode) => ({ value: mode, name: mode })),
      },
    ],
    modes: { currentModeId: session.mode, availableModes: MODES.map((mode) => ({ id: mode, name: mode })) },
  };
}
function createSession(id, params) {
  const session = { id, model: "gemini-4-neon", effort: "high", mode: "default", mcpServers: params && params.mcpServers || [], history: [], cancelled: false, cancelWaiters: [] };
  sessions.set(id, session);
  return session;
}
function historyFor(session) {
  if (!session.history.length) {
    session.history = [
      { role: "user", messageId: "h-user", text: "Loaded question" },
      { role: "assistant", messageId: "h-agent", text: "Loaded answer" },
    ];
  }
  return session.history;
}
function replayHistory(session) {
  for (const entry of historyFor(session)) {
    update(session.id, entry.role === "user" ? "user_message_chunk" : "agent_message_chunk", {
      messageId: entry.messageId,
      content: { type: "text", text: entry.text },
    });
  }
}
async function mcpPost(url, body) {
  const response = await fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
    body: JSON.stringify(body),
  });
  if (response.status === 202) return null;
  const text = await response.text();
  return text ? JSON.parse(text) : null;
}
function envPairs(env) {
  if (Array.isArray(env)) {
    const out = {};
    for (const item of env) {
      if (item && typeof item.name === "string") out[item.name] = String(item.value === undefined ? "" : item.value);
    }
    return out;
  }
  return env && typeof env === "object" ? env : {};
}
async function callMcp(session, toolName, toolArgs) {
  const server = session.mcpServers.find((item) => item && item.name === "opencode-manager");
  if (!server) throw new Error("opencode-manager MCP server missing");
  log({ method: "mcp-entry", command: server.command, args: server.args, env: server.env, timeoutSeconds: server.timeoutSeconds, type: server.type, url: server.url });
  if (server.command && Array.isArray(server.args)) {
    const child = spawn(server.command, server.args, { env: Object.assign({}, process.env, envPairs(server.env)), stdio: ["pipe", "pipe", "pipe"] });
    let buffer = "";
    let stderr = "";
    let nextId = 1;
    const pending = new Map();
    child.stderr.on("data", (chunk) => { stderr += chunk.toString(); });
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk) => {
      buffer += chunk;
      let index = buffer.indexOf("\\n");
      while (index !== -1) {
        const line = buffer.slice(0, index).trim();
        buffer = buffer.slice(index + 1);
        index = buffer.indexOf("\\n");
        if (!line) continue;
        let msg;
        try { msg = JSON.parse(line); } catch { continue; }
        if (msg.id !== undefined && pending.has(msg.id)) {
          const entry = pending.get(msg.id);
          pending.delete(msg.id);
          if (msg.error) entry.reject(new Error(msg.error.message || "MCP error"));
          else entry.resolve(msg.result);
        }
      }
    });
    child.on("error", (error) => {
      for (const entry of pending.values()) entry.reject(error);
      pending.clear();
    });
    const request = (method, params) => new Promise((resolve, reject) => {
      const id = nextId++;
      const timer = setTimeout(() => { pending.delete(id); reject(new Error("MCP stdio timeout: " + stderr)); }, 10000);
      pending.set(id, {
        resolve: (value) => { clearTimeout(timer); resolve(value); },
        reject: (error) => { clearTimeout(timer); reject(error); },
      });
      child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\\n");
    });
    try {
      await request("initialize", { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "fake-agy", version: "1.0.0" } });
      child.stdin.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) + "\\n");
      await request("tools/list", {});
      const result = await request("tools/call", { name: toolName, arguments: toolArgs });
      return result && result.content && result.content[0] && result.content[0].text || "";
    } finally {
      try { child.stdin.end(); } catch {}
      try { child.kill(); } catch {}
    }
  }
  if (!server.url) throw new Error("opencode-manager MCP server has neither stdio nor URL");
  await mcpPost(server.url, { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "fake-agy", version: "1.0.0" } } });
  await mcpPost(server.url, { jsonrpc: "2.0", method: "notifications/initialized" });
  await mcpPost(server.url, { jsonrpc: "2.0", id: 2, method: "tools/list", params: {} });
  const result = await mcpPost(server.url, { jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: toolName, arguments: toolArgs } });
  return result && result.result && result.result.content && result.result.content[0] && result.result.content[0].text || "";
}
async function handlePrompt(reqId, session, text) {
  session.cancelled = false;
  let usage = { inputTokens: 0, outputTokens: 0, cachedReadTokens: 0, cachedWriteTokens: 0, thoughtTokens: 0, totalTokens: 0 };
  function addUsage(patch) {
    for (const key of Object.keys(patch)) usage[key] = (usage[key] || 0) + patch[key];
    update(session.id, "usage_update", {
      used: usage.inputTokens + usage.cachedReadTokens + usage.outputTokens,
      size: 1048576,
      _meta: { antigravity: { turnUsage: Object.assign({}, usage) } },
    });
  }
  function finish(stopReason) {
    reply(reqId, { stopReason, usage: Object.assign({}, usage) });
  }
  if (text.startsWith("/compact")) {
    addUsage({ inputTokens: 1200, outputTokens: 10 });
    finish("end_turn");
    return;
  }
  if (text.includes("slow")) {
    update(session.id, "agent_message_chunk", { messageId: "slow-msg", content: { type: "text", text: "Working..." } });
    await new Promise((resolve) => {
      if (session.cancelled) resolve();
      else session.cancelWaiters.push(resolve);
    });
    finish("cancelled");
    return;
  }
  if (text.includes("interaction")) {
    const result = await rpcRequest("session/request_permission", {
      sessionId: session.id,
      toolCall: { toolCallId: "interaction_1", title: "Pick color", name: "ask_question", kind: "other", status: "pending" },
      options: [
        { optionId: "red", name: "Red", kind: "allow_once" },
        { optionId: "blue", name: "Blue", kind: "allow_once" },
      ],
    });
    const chosen = result && result.outcome && result.outcome.optionId;
    update(session.id, "agent_message_chunk", { messageId: "i-msg", content: { type: "text", text: "Color: " + chosen } });
    finish("end_turn");
    return;
  }
  if (text.includes("question")) {
    update(session.id, "agent_thought_chunk", { messageId: "q-thought", content: { type: "text", text: "Considering the options." } });
    const answer = await rpcRequest("elicitation/create", {
      sessionId: session.id,
      mode: "form",
      message: "Pick a strategy",
      requestedSchema: {
        type: "object",
        properties: { strategy: { type: "string", title: "Strategy", enum: ["a", "b"] } },
        required: ["strategy"],
      },
    });
    addUsage({ inputTokens: 300, cachedReadTokens: 50, outputTokens: 20, thoughtTokens: 5 });
    update(session.id, "agent_message_chunk", {
      messageId: "q-msg",
      content: { type: "text", text: "Answer: " + (answer && answer.content ? answer.content.strategy : "?") },
    });
    finish("end_turn");
    return;
  }
  if (text.includes("tools")) {
    update(session.id, "agent_thought_chunk", { messageId: "t-thought", content: { type: "text", text: "Need to run a command." } });
    const toolCall = {
      toolCallId: "call-1", name: "run_command", title: "Run command", kind: "execute", status: "pending",
      rawInput: { CommandLine: "echo hi" },
    };
    update(session.id, "tool_call", toolCall);
    const permission = await rpcRequest("session/request_permission", {
      sessionId: session.id,
      toolCall,
      options: [
        { optionId: "allow", name: "Allow", kind: "allow_once" },
        { optionId: "always", name: "Always allow", kind: "allow_always" },
        { optionId: "deny", name: "Deny", kind: "reject_once" },
      ],
    });
    const outcome = permission && permission.outcome;
    if (!outcome || outcome.outcome !== "selected" || outcome.optionId === "deny") {
      update(session.id, "agent_message_chunk", { messageId: "t-denied", content: { type: "text", text: "Denied" } });
      finish("end_turn");
      return;
    }
    log({ method: "permission-option", optionId: outcome.optionId });
    update(session.id, "tool_call_update", { toolCallId: "call-1", status: "in_progress" });
    update(session.id, "tool_call_update", {
      toolCallId: "call-1", status: "completed",
      content: [{ type: "content", content: { type: "text", text: "hi\\n" } }],
    });
    addUsage({ inputTokens: 450, cachedReadTokens: 100, outputTokens: 30, thoughtTokens: 10 });
    update(session.id, "agent_message_chunk", { messageId: "t-done", content: { type: "text", text: "Done tools" } });
    finish("end_turn");
    return;
  }
  if (text.includes("delegate")) {
    const isCodex = text.includes("delegate-codex");
    const toolName = isCodex ? "codex_delegate" : "opencode_delegate";
    const promptArg = "Do delegated work";
    const toolCall = {
      toolCallId: "call-del-1",
      name: "call_mcp_tool",
      title: "MCP Tool " + toolName,
      kind: "other",
      status: "pending",
      args: {
        ServerName: "opencode-manager",
        ToolName: toolName,
        Arguments: { prompt: promptArg, context: text.includes("continue") ? "continue" : "fresh" },
      },
    };
    update(session.id, "tool_call", toolCall);
    const permission = await rpcRequest("session/request_permission", {
      sessionId: session.id,
      toolCall,
      options: [
        { optionId: "allow", name: "Allow", kind: "allow_once" },
        { optionId: "deny", name: "Deny", kind: "reject_once" },
      ],
    });
    log({ method: "delegate-permission", result: permission });
    update(session.id, "tool_call_update", { toolCallId: "call-del-1", status: "in_progress" });
    const delegated = await callMcp(session, toolName, { prompt: promptArg, context: text.includes("continue") ? "continue" : "fresh" });
    update(session.id, "tool_call_update", {
      toolCallId: "call-del-1", status: "completed",
      content: [{ type: "content", content: { type: "text", text: delegated } }],
    });
    addUsage({ inputTokens: 500, cachedReadTokens: 200, outputTokens: 25, thoughtTokens: 8 });
    update(session.id, "agent_message_chunk", { messageId: "d-done", content: { type: "text", text: "Delegated: " + delegated } });
    finish("end_turn");
    return;
  }
  if (text.includes("silent")) {
    finish("end_turn");
    return;
  }
  update(session.id, "agent_thought_chunk", { messageId: "m-thought", content: { type: "text", text: "Thinking about the answer." } });
  addUsage({ inputTokens: 600, cachedReadTokens: 100, outputTokens: 41, thoughtTokens: 9 });
  update(session.id, "agent_message_chunk", { messageId: "m-1", content: { type: "text", text: "Hello " } });
  update(session.id, "agent_message_chunk", { messageId: "m-1", content: { type: "text", text: "world" } });
  update(session.id, "session_info_update", { title: "Gemini reply" });
  finish("end_turn");
}
function handleMessage(msg) {
  if (msg.id !== undefined && !msg.method) {
    const resolve = pendingClient.get(msg.id);
    if (resolve) {
      pendingClient.delete(msg.id);
      resolve(msg.result);
    }
    return;
  }
  const id = msg.id;
  const method = msg.method;
  const params = msg.params || {};
  if (method === "initialize") {
    reply(id, {
      protocolVersion: 1,
      agentCapabilities: { loadSession: true, mcpCapabilities: { http: true }, sessionCapabilities: { resume: {}, load: {}, close: {}, delete: {}, list: {}, fork: {} } },
    });
    return;
  }
  if (method === "session/new") {
    const session = createSession("acp-sess-" + (++nextSessions), params);
    log({ method: "session/new", cwd: params.cwd, mcpServers: (params.mcpServers || []).map((item) => ({ name: item.name, type: item.type, url: item.url })) });
    reply(id, sessionInfo(session));
    return;
  }
  if (method === "session/resume") {
    const sid = params.sessionId;
    if (sid === "missing-session") {
      replyError(id, -32002, "Session not found: " + sid);
      return;
    }
    let session = sessions.get(sid);
    if (!session) session = createSession(sid, params);
    else session.mcpServers = params.mcpServers || session.mcpServers;
    log({ method: "session/resume", sessionId: sid, mcpServers: (params.mcpServers || []).map((item) => item.name) });
    reply(id, sessionInfo(session));
    return;
  }
  if (method === "session/load") {
    const sid = params.sessionId;
    if (sid === "missing-session") {
      replyError(id, -32002, "Session not found: " + sid);
      return;
    }
    let session = sessions.get(sid);
    const existed = Boolean(session);
    if (!session) session = createSession(sid, params);
    else session.mcpServers = params.mcpServers || session.mcpServers;
    if (!existed) replayHistory(session);
    log({ method: "session/load", sessionId: sid, mcpServers: (params.mcpServers || []).map((item) => item.name) });
    reply(id, sessionInfo(session));
    return;
  }
  if (method === "session/set_model") {
    const requested = String(params.modelId || "");
    const match = /^(.*)-(low|medium|high|xhigh|max)$/.exec(requested);
    const base = match ? match[1] : requested;
    const session = sessions.get(params.sessionId);
    if (session) {
      if (!FAMILIES[base]) {
        replyError(id, -32602, "unknown model " + requested);
        return;
      }
      session.model = base;
      session.effort = match ? match[2] : (FAMILIES[base].levels[0] || "");
    }
    log({ method: "session/set_model", sessionId: params.sessionId, modelId: requested });
    reply(id, {});
    return;
  }
  if (method === "session/set_config_option") {
    const session = sessions.get(params.sessionId);
    log({ method: "session/set_config_option", sessionId: params.sessionId, configId: params.configId, value: params.value });
    if (session && params.configId === "thought_level") {
      const levels = FAMILIES[session.model] ? FAMILIES[session.model].levels : [];
      if (!levels.includes(params.value)) {
        replyError(id, -32602, "Thinking level not offered");
        return;
      }
      session.effort = params.value;
    }
    if (session && params.configId === "mode") {
      if (!MODES.includes(params.value)) {
        replyError(id, -32602, "Unknown mode");
        return;
      }
      session.mode = params.value;
    }
    reply(id, session ? { configOptions: sessionInfo(session).configOptions } : {});
    return;
  }
  if (method === "session/set_mode") {
    const session = sessions.get(params.sessionId);
    if (session) {
      if (!MODES.includes(params.modeId)) {
        replyError(id, -32602, "Unknown mode");
        return;
      }
      session.mode = params.modeId;
    }
    log({ method: "session/set_mode", sessionId: params.sessionId, modeId: params.modeId });
    reply(id, {});
    return;
  }
  if (method === "session/cancel") {
    const session = sessions.get(params.sessionId);
    if (session) {
      session.cancelled = true;
      for (const waiter of session.cancelWaiters.splice(0)) waiter();
    }
    log({ method: "session/cancel", sessionId: params.sessionId });
    if (id !== undefined) reply(id, {});
    return;
  }
  if (method === "session/close" || method === "session/delete") {
    log({ method, sessionId: params.sessionId });
    if (method === "session/delete") sessions.delete(params.sessionId);
    reply(id, {});
    return;
  }
  if (method === "session/prompt") {
    const session = sessions.get(params.sessionId);
    if (!session) {
      replyError(id, -32002, "Session not found: " + params.sessionId);
      return;
    }
    const text = ((params.prompt || [])[0] || {}).text || "";
    log({ method: "session/prompt", sessionId: params.sessionId, text });
    handlePrompt(id, session, text).catch((error) => replyError(id, -32000, String(error && error.message || error)));
    return;
  }
  if (id !== undefined) reply(id, {});
}
rl.on("line", (line) => {
  if (!line.trim()) return;
  let msg;
  try { msg = JSON.parse(line); } catch { return; }
  handleMessage(msg);
});
`;

async function createFakeAgy(): Promise<{ dir: string; executable: string; cleanup: () => Promise<void>; logPath: string }> {
  const dir = await mkdtemp(path.join(tmpdir(), "gemini-fake-"));
  const executable = path.join(dir, "fake-agy.js");
  await writeFile(executable, FAKE_AGY, "utf8");
  await chmod(executable, 0o755);
  return { dir, executable, logPath: path.join(dir, "agy.log"), cleanup: () => rm(dir, { recursive: true, force: true }) };
}

function waitForEvent<T extends ChatV2Event>(
  manager: GeminiManager,
  predicate: (event: ChatV2Event) => boolean,
  timeoutMs = 5000,
): Promise<T> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      manager.off("event", handler);
      reject(new Error("timed out waiting for event"));
    }, timeoutMs);
    const handler = (event: ChatV2Event) => {
      if (!predicate(event)) return;
      clearTimeout(timer);
      manager.off("event", handler);
      resolve(event as T);
    };
    manager.on("event", handler);
  });
}

test("Gemini model catalog collapses effort variants and marks the default", async () => {
  const fake = await createFakeAgy();
  const manager = new GeminiManager({ executable: fake.executable, log: (line) => { if (process.env.GEMINI_TEST_LOG) console.error(line); } });
  try {
    const catalog = await manager.listModelCatalog(PROJECT, process.cwd());
    assert.deepEqual(catalog.map((entry) => entry.id), ["gemini-4-neon", "gemini-4-carbon", "gemini-pro-orchestrator-neon"]);
    const neon = catalog[0]!;
    assert.deepEqual(neon.variants, ["low", "medium", "high", "xhigh"]);
    assert.equal(neon.defaultVariant, "high");
    assert.equal(neon.isDefault, true);
    assert.equal(neon.displayName, "Gemini 4 Neon");
    const carbon = catalog[1]!;
    assert.deepEqual(carbon.variants, ["low", "medium", "high"]);
    assert.equal(carbon.defaultVariant, "high");
    assert.equal(catalog[2]!.variants.length, 0);
    assert.deepEqual(await manager.listModels(PROJECT, process.cwd()), ["gemini-4-neon", "gemini-4-carbon", "gemini-pro-orchestrator-neon"]);
  } finally {
    await manager.shutdown();
    await fake.cleanup();
  }
});

test("Gemini ACP streams text, usage, context, permissions, questions and compaction", async () => {
  const fake = await createFakeAgy();
  const manager = new GeminiManager({ executable: fake.executable, env: { FAKE_AGY_LOG: fake.logPath }, log: (line) => { if (process.env.GEMINI_TEST_LOG) console.error(line); } });
  try {
    const cwd = process.cwd();
    const ensured = await manager.ensureThread(PROJECT, cwd, undefined, "Gemini chat", "gemini-4-neon", "high");
    assert.equal(ensured.id, "acp-sess-1");
    const events: ChatV2Event[] = [];
    manager.on("event", (event: ChatV2Event) => events.push(event));

    const first = await manager.prompt(PROJECT, cwd, ensured.id, "hello", "gemini-4-neon", "high", "default");
    const snap1 = await manager.getSnapshot(PROJECT, cwd, ensured.id);
    assert.ok(snap1.messages.some((message) => message.role === "user" && message.parts.some((part) => part.text === "hello")));
    const assistant = snap1.messages.find((message) => message.role === "assistant" && message.parts.some((part) => part.text === "Hello world"));
    assert.ok(assistant, "assistant text streams and aggregates chunks");
    assert.ok(snap1.messages.flatMap((message) => message.parts).some((part) => part.kind === "reasoning" && part.text?.includes("Thinking about the answer")));
    assert.equal(snap1.state.status, "completed");
    assert.equal(snap1.state.title, "Gemini reply");
    assert.equal(snap1.state.model?.id, "gemini-4-neon");
    assert.equal(snap1.state.model?.variant, "high");
    assert.equal(snap1.state.contextUsage?.used, 741);
    assert.equal(snap1.state.contextUsage?.limit, 1048576);
    assert.equal(snap1.state.usage?.orchestrator.input, 600);
    assert.equal(snap1.state.usage?.orchestrator.cacheRead, 100);
    assert.equal(snap1.state.usage?.orchestrator.output, 32, "thought tokens are excluded from output");
    assert.equal(snap1.state.usage?.orchestrator.reasoning, 9);
    assert.equal(snap1.state.tasks?.[0]?.id, first.userMessageId);
    assert.equal(snap1.state.tasks?.[0]?.orchestrator.input, 600);
    assert.equal(snap1.state.lastTurn?.outcome, "completed");
    assert.ok(events.some((event) => event.type === "session" && event.state.status === "completed"));

    // Model/effort/mode switching: Carbon-low via its variant id, plan mode via session/set_mode.
    await manager.prompt(PROJECT, cwd, ensured.id, "hello again", "gemini-4-carbon", "low", "plan");
    const snap2 = await manager.getSnapshot(PROJECT, cwd, ensured.id);
    assert.equal(snap2.state.model?.id, "gemini-4-carbon");
    assert.equal(snap2.state.model?.variant, "low");
    assert.equal(snap2.state.usage?.orchestrator.input, 1200, "usage accumulates across turns without double counting");
    const cliLog = (await readFile(fake.logPath, "utf8")).trim().split(/\r?\n/).map((line) => JSON.parse(line) as Record<string, any>);
    assert.ok(cliLog.some((entry) => entry.method === "session/set_model" && entry.modelId === "gemini-4-carbon-low"));
    assert.ok(cliLog.some((entry) => entry.method === "session/set_mode" && entry.modeId === "plan"));

    // Permission flow for a built-in shell tool.
    const permissionPromise = waitForEvent(manager, (event) => event.type === "permission");
    const toolsPrompt = manager.prompt(PROJECT, cwd, ensured.id, "run tools", "gemini-4-neon", "high", "default");
    const permissionEvent = await permissionPromise;
    assert.equal(permissionEvent.type, "permission");
    if (permissionEvent.type === "permission") {
      assert.equal(permissionEvent.request.action, "Run command");
      assert.ok(permissionEvent.request.resources.includes("echo hi"));
      await manager.replyPermission(ensured.id, permissionEvent.request.id, "once", PROJECT);
    }
    await toolsPrompt;
    const snap3 = await manager.getSnapshot(PROJECT, cwd, ensured.id);
    const toolPart = snap3.messages.flatMap((message) => message.parts).find((part) => part.toolName === "shell");
    assert.ok(toolPart);
    assert.equal(toolPart!.toolState, "completed");
    assert.equal(toolPart!.input, "echo hi");
    assert.match(toolPart!.output ?? "", /hi\s*$/);
    assert.ok(snap3.messages.flatMap((message) => message.parts).some((part) => part.text === "Done tools"));

    // Elicitation form becomes a question card and its answer reaches the agent.
    const questionPromise = waitForEvent(manager, (event) => event.type === "question");
    const questionPrompt = manager.prompt(PROJECT, cwd, ensured.id, "ask question", "gemini-4-neon", "high", "default");
    const questionEvent = await questionPromise;
    assert.equal(questionEvent.type, "question");
    if (questionEvent.type === "question") {
      assert.equal(questionEvent.request.title, "Pick a strategy");
      const fields = questionEvent.request.fields as Array<Record<string, unknown>>;
      assert.equal(fields[0]?.key, "strategy");
      assert.deepEqual(fields[0]?.options, [{ value: "a", label: "a" }, { value: "b", label: "b" }]);
      await manager.replyQuestion(ensured.id, questionEvent.request.id, { strategy: "b" }, PROJECT);
    }
    await questionPrompt;
    const snap4 = await manager.getSnapshot(PROJECT, cwd, ensured.id);
    assert.ok(snap4.messages.flatMap((message) => message.parts).some((part) => part.text === "Answer: b"));

    // Fixed-choice Antigravity questions arrive as interaction_* permission requests.
    const interactionPromise = waitForEvent(manager, (event) => event.type === "question" && event.request.title === "Pick color");
    const interactionPrompt = manager.prompt(PROJECT, cwd, ensured.id, "ask interaction", "gemini-4-neon", "high", "default");
    const interactionEvent = await interactionPromise;
    if (interactionEvent.type === "question") {
      const fields = interactionEvent.request.fields as Array<Record<string, unknown>>;
      assert.equal(fields[0]?.key, "answer");
      assert.deepEqual(fields[0]?.options, [{ value: "red", label: "Red" }, { value: "blue", label: "Blue" }]);
      await manager.replyQuestion(ensured.id, interactionEvent.request.id, { answer: "blue" }, PROJECT);
    }
    await interactionPrompt;
    const snap4b = await manager.getSnapshot(PROJECT, cwd, ensured.id);
    assert.ok(snap4b.messages.flatMap((message) => message.parts).some((part) => part.text === "Color: blue"));

    // Interrupting a running turn settles it as cancelled.
    const slowPrompt = manager.prompt(PROJECT, cwd, ensured.id, "slow task", "gemini-4-neon", "high", "default");
    await new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, 1000);
      manager.on("event", (event: ChatV2Event) => {
        if (event.type === "part-upsert" && event.part.text === "Working...") {
          clearTimeout(timer);
          resolve();
        }
      });
    });
    await manager.interrupt(PROJECT, cwd, ensured.id);
    await slowPrompt;
    const snap5 = await manager.getSnapshot(PROJECT, cwd, ensured.id);
    assert.equal(snap5.state.status, "cancelled");
    assert.equal(snap5.state.lastTurn?.outcome, "cancelled");

    // /compact is silent on ACP; it still completes and marks the context as compacted.
    await manager.compact(PROJECT, ensured.id);
    const snap6 = await manager.getSnapshot(PROJECT, cwd, ensured.id);
    assert.ok(snap6.messages.flatMap((message) => message.parts).some((part) => part.text === "Conversation compacted"));
    assert.equal(snap6.state.contextUsage?.compactionCount, 1);
    assert.equal(snap6.state.contextUsage?.compacted, true);
    assert.equal(snap6.state.status, "completed");
  } finally {
    await manager.shutdown();
    await fake.cleanup();
  }
});

test("Gemini delegation MCP tools call OpenCode and Codex callbacks and render cards", async () => {
  const fake = await createFakeAgy();
  const calls: GeminiDelegationRequest[] = [];
  let manager!: GeminiManager;
  manager = new GeminiManager({
    executable: fake.executable,
    env: { FAKE_AGY_LOG: fake.logPath },
    log: (line) => { if (process.env.GEMINI_TEST_LOG) console.error(line); },
    delegateToOpenCode: async (request) => {
      calls.push(request);
      manager.updateDelegationProgress(request.projectName, request.threadId, request.callId, [{
        id: "worker-msg-1",
        sessionId: request.threadId,
        role: "assistant",
        status: "completed",
        createdAt: 10,
        updatedAt: 11,
        parts: [{ id: "worker-msg-1:text", messageId: "worker-msg-1", sessionId: request.threadId, kind: "text", text: "OpenCode progress", status: "completed" }],
      }]);
      return "opencode worker done";
    },
    delegateToCodex: async (request) => {
      calls.push(request);
      return "codex worker done";
    },
  });
  try {
    const cwd = process.cwd();
    const ensured = await manager.ensureThread(PROJECT, cwd, undefined, "Gemini delegation", "gemini-4-neon", "high");
    const first = await manager.prompt(PROJECT, cwd, ensured.id, "delegate please", "gemini-4-neon", "high", "default");
    assert.ok(first.userMessageId);
    assert.equal(calls.length, 1);
    assert.equal(calls[0]!.tool, "opencode");
    assert.equal(calls[0]!.prompt, "Do delegated work");
    assert.equal(calls[0]!.context, "fresh");
    assert.equal(calls[0]!.threadId, ensured.id);
    const snap1 = await manager.getSnapshot(PROJECT, cwd, ensured.id);
    const delegationPart = snap1.messages.flatMap((message) => message.parts).find((part) => part.metadata?.delegation === true);
    assert.ok(delegationPart);
    assert.equal(delegationPart!.toolName, "opencode");
    assert.equal(delegationPart!.metadata?.delegateBackend, "opencode");
    assert.equal(delegationPart!.metadata?.callerBackend, "gemini");
    assert.equal(delegationPart!.metadata?.context, "fresh");
    assert.equal(delegationPart!.metadata?.prompt, "Do delegated work");
    assert.equal(delegationPart!.toolState, "completed");
    assert.match(delegationPart!.output ?? "", /opencode worker done/);
    assert.ok(snap1.messages.some((message) => message.parts.some((part) => part.metadata?.delegationRelay === true && part.text === "OpenCode progress")));
    assert.ok(snap1.messages.flatMap((message) => message.parts).some((part) => part.text === "Delegated: opencode worker done"));

    await manager.prompt(PROJECT, cwd, ensured.id, "delegate-codex continue", "gemini-4-neon", "high", "default");
    assert.equal(calls.length, 2);
    assert.equal(calls[1]!.tool, "codex");
    assert.equal(calls[1]!.context, "continue");
    const snap2 = await manager.getSnapshot(PROJECT, cwd, ensured.id);
    const codexPart = snap2.messages.flatMap((message) => message.parts).filter((part) => part.metadata?.delegation === true).at(-1);
    assert.ok(codexPart);
    assert.equal(codexPart!.toolName, "codex");
    assert.equal(codexPart!.metadata?.delegateBackend, "codex");
    assert.match(codexPart!.output ?? "", /codex worker done/);

    const log = (await readFile(fake.logPath, "utf8")).trim().split(/\r?\n/).map((line) => JSON.parse(line) as Record<string, any>).filter((entry) => entry.method === "delegate-permission");
    assert.ok(log.length >= 2);
    assert.equal(log[0]!.result?.outcome?.optionId, "allow", "delegation MCP dispatcher is pre-authorized");
  } finally {
    await manager.shutdown();
    await fake.cleanup();
  }
});

test("Gemini missing sessions are detected and can be recreated with history carried over", async () => {
  const fake = await createFakeAgy();
  const manager = new GeminiManager({ executable: fake.executable, log: (line) => { if (process.env.GEMINI_TEST_LOG) console.error(line); } });
  try {
    assert.equal(isMissingGeminiSessionError({ code: -32002, message: "nope" }), true);
    assert.equal(isMissingGeminiSessionError(new Error("Session not found: x")), true);
    assert.equal(isMissingGeminiSessionError(new Error("other")), false);
    await assert.rejects(
      () => manager.ensureThread(PROJECT, process.cwd(), "missing-session", undefined, "gemini-4-neon", "high"),
      (error: unknown) => isMissingGeminiSessionError(error),
    );
    const created = await manager.ensureThread(PROJECT, process.cwd(), undefined, "Gemini chat", "gemini-4-neon", "high");
    await manager.prompt(PROJECT, process.cwd(), created.id, "hello", "gemini-4-neon", "high", "default");
    const recreated = await manager.recreateMissingSession(PROJECT, process.cwd(), created.id, "Gemini chat", "gemini-4-neon", "high");
    assert.notEqual(recreated.id, created.id);
    assert.equal(recreated.recoveredFrom, created.id);
    const snap = await manager.getSnapshot(PROJECT, process.cwd(), recreated.id);
    assert.ok(snap.messages.some((message) => message.parts.some((part) => part.text === "hello")));
    assert.ok(snap.messages.some((message) => message.parts.some((part) => part.text === "Hello world")));
  } finally {
    await manager.shutdown();
    await fake.cleanup();
  }
});

test("Host persists Gemini settings, routes prompts through ACP and builds sync snapshots", async () => {
  const fake = await createFakeAgy();
  const dir = await mkdtemp(path.join(tmpdir(), "gemini-host-"));
  const workspace = path.join(dir, "workspace");
  await mkdir(path.join(workspace, "demo"), { recursive: true });
  const host = new OpenCodeHost({ userDataPath: path.join(dir, "user-data"), geminiPath: fake.executable, log: (line) => { if (process.env.GEMINI_TEST_LOG) console.error(line); } });
  try {
    await host.saveState({
      workspacePath: workspace,
      projects: [{
        name: "demo",
        model: "opencode/big-pickle",
        backend: "gemini",
        geminiModel: "gemini-4-neon",
        geminiEffort: "high",
        geminiMode: "default",
        activeSessionId: "s1",
        sessions: [{ id: "s1", backend: "gemini", title: "New session", updatedAt: 1000, messages: [] }],
      }],
      workspaceProjects: {},
      sandbox: false,
      sandboxPath: "",
      syncEnabled: false,
    });

    const catalog = await host.listV2ModelCatalog("demo", false, "gemini");
    assert.deepEqual(catalog.map((entry) => entry.id), ["gemini-4-neon", "gemini-4-carbon", "gemini-pro-orchestrator-neon"]);

    const result = await host.promptV2("demo", "s1", "hello host", false);
    assert.match(result.opencodeSessionId, /^acp-sess-/);
    const state = await host.loadState();
    const session = state.projects[0]!.sessions[0]!;
    assert.equal(session.geminiSessionId, result.opencodeSessionId);
    assert.equal(session.title, "hello host");
    const snap = await host.getV2Snapshot("demo", "s1", false);
    assert.ok(snap.messages.some((message) => message.parts.some((part) => part.text === "Hello world")));
    assert.equal(snap.state.model?.id, "gemini-4-neon");

    await host.setProjectGeminiMode("demo", "plan");
    await host.setProjectGeminiEffort("demo", "xhigh");
    await host.setProjectGeminiSandbox("demo", true);
    await host.setProjectGeminiAutoCompact("demo", "80%");
    await host.setProjectModel("demo", "gemini-4-carbon", false, "gemini");
    const saved = (await host.loadState()).projects[0]!;
    assert.equal(saved.geminiMode, "plan");
    assert.equal(saved.geminiEffort, "xhigh");
    assert.equal(saved.geminiSandbox, true);
    assert.equal(saved.geminiAutoCompact, "80%");
    assert.equal(saved.geminiModel, "gemini-4-carbon");
    await assert.rejects(() => host.setProjectGeminiMode("demo", "bogus"), /Unknown Gemini mode/);
    await assert.rejects(() => host.setProjectGeminiAutoCompact("demo", "80 gallons"), /auto-compaction/);
    await assert.rejects(() => host.setProjectGeminiEffort("demo", "turbo"), /Unknown Gemini reasoning effort/);

    await host.compactSession("demo", "s1", false);
    const afterCompact = await host.getV2Snapshot("demo", "s1", false);
    assert.ok(afterCompact.messages.flatMap((message) => message.parts).some((part) => part.text === "Conversation compacted"));
    assert.equal(afterCompact.state.contextUsage?.compactionTrigger, 838861);

    const internals = host as unknown as {
      buildSyncSnapshot(): Promise<{ projects: Array<Record<string, any>> }>;
    };
    const sync = await internals.buildSyncSnapshot();
    const synced = sync.projects.find((project) => project.name === "demo")?.sessions.find((item: any) => item.id === "s1");
    assert.ok(synced);
    assert.equal(synced.backend, "gemini");
    assert.equal(synced.messages.some((message: any) => message.role === "assistant"), true);

    await host.setSessionBackend("demo", "s1", "gemini");
    await assert.rejects(() => host.setSessionBackend("demo", "s1", "opencode"), /already has messages/);
  } finally {
    await host.shutdown();
    await rm(dir, { recursive: true, force: true });
    await fake.cleanup();
  }
});

const FAKE_CODEX_FOR_GEMINI = `#!/usr/bin/env node
const readline = require("node:readline");
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
function send(obj) { process.stdout.write(JSON.stringify(obj) + "\\n"); }
let threadCount = 0;
function finish(threadId, turnId) {
  const now = Date.now();
  send({ method: "turn/started", params: { threadId, turn: { id: turnId, status: "inProgress", startedAt: now } } });
  send({ method: "item/started", params: { threadId, turnId, item: { id: "item_agent_1", type: "agentMessage", text: "", startedAtMs: now } } });
  send({ method: "item/agentMessage/delta", params: { threadId, turnId, itemId: "item_agent_1", delta: "Codex worker result" } });
  send({ method: "item/completed", params: { threadId, turnId, item: { id: "item_agent_1", type: "agentMessage", text: "Codex worker result", completedAtMs: Date.now() } } });
  send({ method: "turn/completed", params: { threadId, turn: { id: turnId, status: "completed", startedAt: now, completedAt: Date.now(), durationMs: 1 } } });
}
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.id === undefined) return;
  const { id, method, params } = msg;
  if (method === "initialize") { send({ id, result: { userAgent: "fake-codex" } }); return; }
  if (method === "thread/start") {
    const threadId = "thr_del_" + (++threadCount);
    send({ id, result: { thread: { id: threadId, modelProvider: "openai", model: params.model || "gpt-fake", turns: [] }, model: params.model || "gpt-fake", modelProvider: "openai", cwd: params.cwd } });
    return;
  }
  if (method === "thread/delete" || method === "thread/archive") { send({ id, result: {} }); return; }
  if (method === "turn/start") {
    const threadId = params.threadId;
    const turnId = "turn_" + (++threadCount);
    send({ id, result: { turn: { id: turnId, status: "inProgress", items: [] } } });
    setTimeout(() => finish(threadId, turnId), 5);
    return;
  }
  if (method === "turn/interrupt") { send({ id, result: {} }); return; }
  if (method === "model/list") { send({ id, result: { data: [], nextCursor: null } }); return; }
  send({ id, result: {} });
});
`;

test("Host Gemini delegation to Codex runs a hidden Codex thread and returns its answer", async () => {
  const fake = await createFakeAgy();
  const dir = await mkdtemp(path.join(tmpdir(), "gemini-host-codex-"));
  const workspace = path.join(dir, "workspace");
  await mkdir(path.join(workspace, "demo"), { recursive: true });
  const codexPath = path.join(dir, "fake-codex.js");
  await writeFile(codexPath, FAKE_CODEX_FOR_GEMINI, "utf8");
  await chmod(codexPath, 0o755);
  const host = new OpenCodeHost({
    userDataPath: path.join(dir, "user-data"),
    geminiPath: fake.executable,
    codexPath,
    log: () => undefined,
  });
  try {
    await host.saveState({
      workspacePath: workspace,
      projects: [{
        name: "demo",
        model: "opencode/big-pickle",
        backend: "gemini",
        geminiModel: "gemini-4-neon",
        geminiEffort: "high",
        activeSessionId: "s1",
        sessions: [{ id: "s1", backend: "gemini", title: "Gemini delegator", updatedAt: 1000, messages: [] }],
      }],
      workspaceProjects: {},
      sandbox: false,
      sandboxPath: "",
      syncEnabled: false,
    });

    const result = await host.promptV2("demo", "s1", "delegate-codex please", false);
    assert.match(result.opencodeSessionId, /^acp-sess-/);
    const snap = await host.getV2Snapshot("demo", "s1", false);
    const part = snap.messages.flatMap((message) => message.parts).find((item) => item.metadata?.delegation === true);
    assert.ok(part);
    assert.equal(part!.toolName, "codex");
    assert.equal(part!.metadata?.delegateBackend, "codex");
    assert.equal(part!.toolState, "completed");
    assert.match(part!.output ?? "", /Codex worker result/);
    assert.ok(snap.messages.some((message) => message.parts.some((item) => item.text === "Delegated: Codex worker result")));

    // The hidden Codex thread never appears as a regular app session or sync session.
    const internals = host as unknown as { buildSyncSnapshot(): Promise<{ projects: Array<Record<string, any>> }> };
    const sync = await internals.buildSyncSnapshot();
    const sessions = sync.projects.find((project) => project.name === "demo")!.sessions;
    assert.deepEqual(sessions.map((session: any) => session.id), ["s1"]);

    // A follow-up with fresh context replaces the hidden thread; deletion cleans it up.
    await host.promptV2("demo", "s1", "delegate-codex fresh again", false);
    await host.deleteSession("demo", "s1");
  } finally {
    await host.shutdown();
    await rm(dir, { recursive: true, force: true });
    await fake.cleanup();
  }
});
