import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import { createServer, type IncomingMessage, type Server as HttpServer, type ServerResponse } from "node:http";
import { StringDecoder } from "node:string_decoder";
import type {
  ChatV2ContextUsage,
  ChatV2Event,
  ChatV2Message,
  ChatV2MessageStatus,
  ChatV2ModelRef,
  ChatV2Part,
  ChatV2PermissionRequest,
  ChatV2QuestionRequest,
  ChatV2RunStatus,
  ChatV2SessionState,
  ChatV2SessionUsage,
  ChatV2Snapshot,
  ChatV2TaskUsage,
  ChatV2TurnOutcome,
  ChatV2TurnSummary,
  ChatV2Usage,
  ModelCatalogEntry,
  OpenCodeAuthInfo,
} from "../src/types";
import { addUsage, cloneUsage, emptyUsage, hasUsage, maxUsage, subtractUsage } from "../src/usage";
import { ChatV2Cache, chatV2CacheKey, type ChatV2CacheEntry } from "./chatv2-cache";
import { ShellEnvResolver } from "./shell-env";
import { arr, asObj, num, short, str, type Json } from "./chatv2-events";

/**
 * Gemini backend (Google AI Pro / Google AI Ultra via the Antigravity CLI `agy`).
 *
 * Antigravity exposes an Agent Client Protocol (ACP) server (`agy acp`) over stdio JSON-RPC.
 * This manager speaks ACP directly: sessions, streaming text/reasoning, tool calls, permissions,
 * elicitation forms, model/effort/mode configuration, usage/context accounting and compaction.
 *
 * The same Chat v2 snapshots/events used by OpenCode and Codex are emitted here, so the desktop
 * chat, usage panel, mobile sync and notifications work without backend-specific UI changes.
 */

export type GeminiDelegationTool = "opencode" | "codex";

export type GeminiDelegationRequest = {
  projectName: string;
  /** ACP conversation/session id that owns the delegation call. */
  threadId: string;
  callId: string;
  prompt: string;
  context: "fresh" | "continue";
  tool: GeminiDelegationTool;
};

export type GeminiManagerOptions = {
  gitBashPath?: string;
  cacheDir?: string;
  log?: (message: string) => void;
  now?: () => number;
  executable?: string;
  /** Extra environment variables passed to every agy invocation. */
  env?: Record<string, string>;
  delegateToOpenCode?: (request: GeminiDelegationRequest) => Promise<string>;
  delegateToCodex?: (request: GeminiDelegationRequest) => Promise<string>;
  onDelegateCancelled?: (projectName: string, threadId: string, reason: string) => void;
};

export type GeminiRuntimeStatus = {
  projectName: string;
  mode: "local";
  state: "starting" | "running" | "stopping" | "stopped";
  startedAt?: number;
};

export type GeminiProjectConfig = {
  /** Execution mode: `default`, `accept-edits`, `auto`, `plan` (empty = agent default). */
  mode?: string;
  /** Enable the terminal sandbox launch flag (`agy acp --sandbox`). */
  sandbox?: boolean;
  /** `AGY_CLI_AUTO_COMPACT_OVERRIDE` value (`80%`, `800K`, token count; empty = agent default). */
  autoCompact?: string;
};

type GeminiTaskRecord = {
  id: string;
  prompt?: string;
  startedAt?: number;
  completedAt?: number;
  order: number;
  incremental: ChatV2Usage;
  finalOrchestrator?: ChatV2Usage;
  closed?: boolean;
  rootDone?: boolean;
};

type GeminiLedger = {
  total: ChatV2Usage;
  known: boolean;
  tasks: Map<string, GeminiTaskRecord>;
  taskOrder: string[];
  currentTaskId?: string;
  contextWindow?: number;
  compactionCount?: number;
};

type GeminiActivePrompt = {
  startedAt: number;
  localEchoId: string;
  taskId: string;
  hadContent: boolean;
  noticeError?: string;
  cancelled?: boolean;
};

type PendingRpc = {
  serverKey: string;
  rpcId: number | string;
  sessionId: string;
  kind: "permission" | "question";
  method: string;
  params: Json;
  options?: Array<{ optionId: string; name?: string; kind?: string }>;
  schema?: Json;
};

type GeminiToolRef = {
  messageId: string;
  partId: string;
  rawName?: string;
};

type NoticeStream = {
  mode: "undecided" | "passthrough" | "buffering" | "done";
  buffer: string;
};

type GeminiThreadState = {
  projectName: string;
  threadId: string;
  cwd: string;
  title?: string;
  updatedAt?: number;
  status: ChatV2RunStatus;
  error?: string;
  model?: ChatV2ModelRef;
  contextUsage?: ChatV2ContextUsage;
  lastTurn?: ChatV2TurnSummary;
  messages: Map<string, ChatV2Message>;
  ledger: GeminiLedger;
  activePrompt?: GeminiActivePrompt;
  pendingPermissions: ChatV2PermissionRequest[];
  pendingQuestions: ChatV2QuestionRequest[];
  pendingRequests: Map<string, PendingRpc>;
  loaded: boolean;
  historyLoaded: boolean;
  cacheSeeded?: boolean;
  preserveLocal?: boolean;
  loadingHistory: boolean;
  activeAssistantMessageId?: string;
  streamingMessageIds: Set<string>;
  notices: Map<string, NoticeStream>;
  toolRefs: Map<string, GeminiToolRef>;
  usedContextBefore?: number;
  availableModels: string[];
  currentModelIdRaw?: string;
  configOptions: Json[];
  modes?: Json;
  currentModeId?: string;
  availableCommands: string[];
  turnCounter: number;
  requestCounter: number;
  lastUsageReport?: { input: number; output: number; read: number; write: number; reasoning: number };
  replayUserMessages: Map<string, { id: string; text: string; createdAt: number }>;
  replayMessageCounter: number;
  compacting?: boolean;
  suppressDropOnce?: boolean;
};

type RpcPending = {
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
  timer?: ReturnType<typeof setTimeout>;
};

type GeminiServer = {
  key: string;
  projectName: string;
  cwd: string;
  child: ChildProcessWithoutNullStreams;
  ready: Promise<void>;
  nextId: number;
  pending: Map<number, RpcPending>;
  buffer: string;
  sessions: Set<string>;
  closing: boolean;
  startedAt: number;
  stderrTail: string;
  launchKey: string;
  restartPending?: boolean;
};

type McpRoute = {
  projectName: string;
  threadId: string;
};

type RpcError = Error & { code?: number; data?: unknown };

const EFFORT_ORDER = ["none", "low", "medium", "high", "xhigh", "max"];
const ACP_EFFORTS = ["low", "medium", "high", "xhigh"];
const MCP_SERVER_NAME = "opencode-manager";
const DELEGATION_RELAY_MAX_CHARS = 1000;
const MAX_HISTORY_MESSAGES = 4000;

function mcpBridgeSource(url: string): string {
  return [
    'const http=require("node:http");',
    'const readline=require("node:readline");',
    `const target=new URL(${JSON.stringify(url)});`,
    'const rl=readline.createInterface({input:process.stdin,crlfDelay:Infinity});',
    'function send(msg){process.stdout.write(JSON.stringify(msg)+"\\n");}',
    'rl.on("line",(line)=>{',
    'if(!line.trim())return;',
    'let msg;try{msg=JSON.parse(line);}catch{return;}',
    'const body=JSON.stringify(msg);',
    'const req=http.request({hostname:target.hostname,port:target.port,path:target.pathname+target.search,method:"POST",headers:{"content-type":"application/json","content-length":Buffer.byteLength(body)}},(res)=>{',
    'let data="";res.setEncoding("utf8");res.on("data",(chunk)=>{data+=chunk;});res.on("end",()=>{',
    'if(res.statusCode>=200&&res.statusCode<300){const text=data.trim();if(text){try{send(JSON.parse(text));}catch{}}}',
    'else if(msg.id!==undefined){let payload={jsonrpc:"2.0",id:msg.id,error:{code:-32603,message:"bridge HTTP "+res.statusCode}};try{payload=JSON.parse(data);}catch{}send(payload);}',
    '});});',
    'req.on("error",(error)=>{if(msg.id!==undefined)send({jsonrpc:"2.0",id:msg.id,error:{code:-32603,message:String(error&&error.message||error)}});});',
    'req.end(body);',
    '});',
  ].join("");
}

function parseCompactionTrigger(value: string | undefined, limit: number): number | undefined {
  const normalized = value?.trim();
  if (!normalized || limit <= 0) return undefined;
  const percent = /^(\d+(?:\.\d+)?)%$/.exec(normalized);
  if (percent) return Math.min(limit, Math.max(1, Math.round(limit * Number(percent[1]) / 100)));
  const tokens = /^(\d+(?:\.\d+)?)([kKmM])?$/.exec(normalized);
  if (tokens) {
    const multiplier = tokens[2]?.toLowerCase() === "m" ? 1_000_000 : tokens[2]?.toLowerCase() === "k" ? 1_000 : 1;
    return Math.min(limit, Math.max(1, Math.round(Number(tokens[1]) * multiplier)));
  }
  return undefined;
}

const DELEGATE_CONTEXT_DESCRIPTION = "Use fresh (default) for an independent task with empty context. Use continue to keep/reuse this caller's hidden worker conversation across follow-up tasks; a fresh call resets it.";

const DELEGATION_TOOLS = [
  {
    name: "opencode_delegate",
    description: [
      "Delegate a self-contained subtask to the OpenCode agent running on the same project.",
      "OpenCode uses the user's OpenCode model and quota, works on the same files, and returns its final answer to you.",
      "Use it to save Gemini quota on mechanical edits, documentation, test runs, repository searches/summaries, or independent verification.",
      "Each call starts with empty OpenCode context by default (context: \"fresh\"), resetting any earlier hidden conversation for this caller; the latest hidden session is kept so follow-up questions can reuse its transcript.",
      "Give the worker the exact file paths, identifiers, API endpoints and commands it needs. Do not ask it to discover or scan the whole project.",
      "Use context: \"continue\" when a follow-up task or question should reuse the same hidden OpenCode conversation from earlier calls by this same Gemini session; the first \"continue\" call starts that conversation and later ones keep its context. A \"fresh\" call resets any kept conversation for this caller.",
      "This tool is synchronous and has no later callback: once it returns, OpenCode cannot notify you or resume on its own. Never tell the user you are waiting for a later OpenCode notification.",
      "Only one delegated OpenCode task runs at a time; wait for the result and verify the changes before finishing the user's task.",
    ].join(" "),
    inputSchema: {
      type: "object",
      properties: {
        prompt: { type: "string", description: "Complete, self-contained instructions and context for the OpenCode agent." },
        context: { type: "string", enum: ["fresh", "continue"], description: DELEGATE_CONTEXT_DESCRIPTION },
      },
      required: ["prompt"],
      additionalProperties: false,
    },
  },
  {
    name: "codex_delegate",
    description: [
      "Delegate a self-contained subtask to the Codex agent running on the same project.",
      "Codex uses the user's Codex model and quota, works on the same files, and returns its final answer to you.",
      "Use it to save Gemini quota on independent code review, implementation subtasks, test runs, repository searches/summaries, or a second opinion.",
      "Each call starts with empty Codex context by default (context: \"fresh\"), resetting any earlier hidden conversation for this caller; the latest hidden thread is kept so follow-up questions can reuse its transcript.",
      "Give the worker the exact file paths, identifiers, API endpoints and commands it needs. Do not ask it to discover or scan the whole project.",
      "Use context: \"continue\" when a follow-up task or question should reuse the same hidden Codex thread from earlier calls by this same Gemini session; the first \"continue\" call starts that conversation and later ones keep its context. A \"fresh\" call resets any kept conversation for this caller.",
      "This tool is synchronous and has no later callback: once it returns, Codex cannot notify you or resume on its own. Never tell the user you are waiting for a later Codex notification.",
      "Only one delegated Codex task runs at a time; wait for the result and verify the changes before finishing the user's task.",
    ].join(" "),
    inputSchema: {
      type: "object",
      properties: {
        prompt: { type: "string", description: "Complete, self-contained instructions and context for the Codex agent." },
        context: { type: "string", enum: ["fresh", "continue"], description: DELEGATE_CONTEXT_DESCRIPTION },
      },
      required: ["prompt"],
      additionalProperties: false,
    },
  },
];

function geminiQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

function windowsCmdQuote(value: string): string {
  return `"${value.replace(/"/g, '""')}"`;
}

function errorMessageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function rpcErrorOf(error: unknown): RpcError | undefined {
  return error instanceof Error ? (error as RpcError) : undefined;
}

/** ACP returns -32002 or "Session not found" when a stored conversation no longer exists. */
export function isMissingGeminiSessionError(error: unknown): boolean {
  const code = rpcErrorOf(error)?.code ?? (error && typeof error === "object" ? (error as { code?: unknown }).code : undefined);
  const message = (error && typeof error === "object" && typeof (error as { message?: unknown }).message === "string"
    ? (error as { message: string }).message
    : errorMessageOf(error)).toLowerCase();
  if (code === -32002) return true;
  return message.includes("session not found")
    || message.includes("unknown session")
    || message.includes("no such session")
    || message.includes("conversation not found");
}

/** Antigravity auth failures should point the user at the CLI login instead of looking like a crash. */
function geminiErrorMessage(error: unknown): string {
  const message = errorMessageOf(error);
  const lower = message.toLowerCase();
  if (errorMessageOf(error).includes("Authentication required") || /authentication required|not signed in|unauthenticated|login required|sign in/i.test(lower)) {
    if (!/agy login/i.test(message)) {
      return `${message} — sign in with the Antigravity CLI (\`agy login\` or \`agy acp --login\`) and try again.`;
    }
  }
  return message;
}

function timestampMs(value: unknown): number | undefined {
  const n = num(value);
  if (n !== undefined) {
    if (n <= 0) return undefined;
    return n < 100_000_000_000 ? Math.round(n * 1000) : Math.round(n);
  }
  if (typeof value === "string" && value.trim()) {
    const parsed = Date.parse(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return undefined;
}

function normalizeEnumKey(value: string): string {
  return value.replace(/[_\-\s]+/g, "").toLowerCase();
}

function promptSummary(raw: string | undefined): string | undefined {
  const line = raw?.split(/\r?\n/).map((entry) => entry.replace(/\s+/g, " ").trim()).find(Boolean);
  if (!line) return undefined;
  return line.length > 120 ? `${line.slice(0, 117)}…` : line;
}

function splitVariant(id: string): { base: string; level: string } | undefined {
  const match = /^(.*)-(low|medium|high|xhigh|max)$/.exec(id);
  return match ? { base: match[1]!, level: match[2]! } : undefined;
}

function clampEffort(offered: string[], requested: string | undefined): string | undefined {
  if (!requested) return undefined;
  const levels: string[] = [];
  for (const level of offered) {
    if (EFFORT_ORDER.includes(level) && !levels.includes(level)) levels.push(level);
  }
  if (!levels.length) return requested;
  if (levels.includes(requested)) return requested;
  levels.sort((a, b) => EFFORT_ORDER.indexOf(a) - EFFORT_ORDER.indexOf(b));
  const wanted = EFFORT_ORDER.indexOf(requested);
  if (wanted === -1) return levels[0];
  const lower = levels.filter((level) => EFFORT_ORDER.indexOf(level) <= wanted);
  return lower.length ? lower[lower.length - 1]! : levels[0];
}

function normalizeConfigOptions(value: unknown): Json[] {
  if (Array.isArray(value)) return value.map(asObj).filter((item): item is Json => Boolean(item));
  const obj = asObj(value);
  if (!obj) return [];
  return Object.entries(obj).map(([id, raw]) => ({ id, ...(asObj(raw) ?? {}) }));
}

function configOption(state: GeminiThreadState, id: string): Json | undefined {
  return state.configOptions.find((option) => (str(option.id) ?? str(option.configId)) === id);
}

function optionValues(configOptions: Json[], id: string): string[] {
  const option = configOptions.find((item) => (str(item.id) ?? str(item.configId)) === id);
  const values = arr(option?.options ?? option?.values);
  return values.map((item) => typeof item === "string" ? item : str(asObj(item)?.value)).filter((value): value is string => Boolean(value));
}

function effortVariantsFor(availableModels: string[], base: string): string[] {
  const levels: string[] = [];
  for (const id of availableModels) {
    const split = splitVariant(id);
    if (split?.base === base && !levels.includes(split.level)) levels.push(split.level);
  }
  return EFFORT_ORDER.filter((level) => levels.includes(level));
}

function parseAcpUsage(raw: unknown): ChatV2Usage | undefined {
  const obj = asObj(raw);
  if (!obj) return undefined;
  const value = (keys: string[]) => {
    for (const key of keys) {
      const n = num(obj[key]);
      if (n !== undefined) return Math.max(0, n);
    }
    return 0;
  };
  const input = value(["inputTokens", "input_tokens"]);
  const outputRaw = value(["outputTokens", "output_tokens"]);
  const thought = value(["thoughtTokens", "thinking_tokens", "reasoning_tokens", "thoughtsTokenCount"]);
  const cacheRead = value(["cachedReadTokens", "cache_read_tokens", "cacheReadInputTokens", "cached_input_tokens"]);
  const cacheWrite = value(["cachedWriteTokens", "cache_write_tokens", "cacheCreationInputTokens"]);
  const cost = num(obj.cost);
  return {
    input,
    // ACP 1.5 reports outputTokens inclusive of thoughtTokens on some agents and exclusive on
    // others. Keep the app's disjoint counters: extract reasoning from the output bucket.
    output: Math.max(0, outputRaw - thought),
    reasoning: thought,
    cacheRead,
    cacheWrite,
    ...(cost !== undefined ? { cost } : {}),
  };
}

function usageFromReport(report: { input: number; output: number; read: number; write: number; reasoning: number }): ChatV2Usage {
  return {
    input: report.input,
    // ACP outputTokens includes thoughtTokens; keep the app's disjoint output/reasoning buckets.
    output: Math.max(0, report.output - report.reasoning),
    reasoning: report.reasoning,
    cacheRead: report.read,
    cacheWrite: report.write,
  };
}

function parseTurnUsageReport(raw: unknown): { input: number; output: number; read: number; write: number; reasoning: number } | undefined {
  const obj = asObj(raw);
  if (!obj) return undefined;
  const val = (keys: string[]) => {
    for (const key of keys) {
      const n = num(obj[key]);
      if (n !== undefined) return Math.max(0, n);
    }
    return 0;
  };
  const result = {
    input: val(["inputTokens", "input_tokens"]),
    output: val(["outputTokens", "output_tokens"]),
    read: val(["cachedReadTokens", "cache_read_tokens"]),
    write: val(["cachedWriteTokens", "cache_write_tokens"]),
    reasoning: val(["thoughtTokens", "thinking_tokens", "reasoning_tokens"]),
  };
  return result;
}

function toolStateFromAcp(raw: string | undefined, fallback: ChatV2Part["toolState"] = "pending"): ChatV2Part["toolState"] {
  const key = raw ? normalizeEnumKey(raw) : "";
  if (key === "inprogress" || key === "running") return "running";
  if (key === "completed" || key === "done") return "completed";
  if (key === "failed" || key === "error" || key === "cancelled" || key === "canceled" || key === "rejected") return "error";
  if (key === "pending") return "pending";
  return fallback;
}

function mapToolName(rawName: string | undefined, args: unknown): string {
  const key = rawName ?? "";
  const normalized = normalizeEnumKey(key);
  const argObj = asObj(args);
  const command = str(argObj?.CommandLine) ?? str(argObj?.command) ?? str(argObj?.cmd);
  if (normalized === "runcommand" || normalized === "runterminalcmd" || normalized === "shell" || normalized === "bash") return "shell";
  if (normalized === "readfile" || normalized === "viewfile") return "read";
  if (normalized === "writefile" || normalized === "editfile" || normalized === "writetofile" || normalized === "applypatch") return "edit";
  if (normalized === "listdir" || normalized === "listfiles" || normalized === "findbyname" || normalized === "grepsearch" || normalized === "searchfiles" || normalized === "glob" || normalized === "grep") return "search";
  if (normalized === "readurl" || normalized === "executeurl") return "fetch";
  if (command && normalized === "callmcptool") return "mcp";
  return key || "tool";
}

function unwrapToolArguments(rawName: string | undefined, args: unknown): { args: Json; innerName?: string; innerServer?: string } {
  const obj = asObj(args) ?? {};
  const key = rawName ?? "";
  if (key === "call_mcp_tool" || normalizeEnumKey(key) === "callmcptool") {
    const inner = obj.Arguments ?? obj.arguments ?? obj.args;
    let parsed: unknown = inner;
    if (typeof inner === "string") {
      try { parsed = JSON.parse(inner); } catch { parsed = { value: inner }; }
    }
    const server = str(obj.ServerName) ?? str(obj.serverName) ?? str(obj.server);
    const tool = str(obj.ToolName) ?? str(obj.toolName) ?? str(obj.tool_name) ?? str(obj.name) ?? str(obj.tool);
    return { args: asObj(parsed) ?? (parsed !== undefined ? { value: parsed } : {}), ...(tool ? { innerName: tool } : {}), ...(server ? { innerServer: server } : {}) };
  }
  return { args: obj };
}

function delegationFromToolCall(rawName: string | undefined, rawArgs: unknown): { tool: GeminiDelegationTool; prompt: string; context: "fresh" | "continue"; innerName: string } | undefined {
  if (!rawName) return undefined;
  const { args, innerName, innerServer } = unwrapToolArguments(rawName, rawArgs);
  const candidates = [rawName, innerName].filter((value): value is string => Boolean(value));
  const directTool = candidates.find((value) => /(^|_)(opencode_delegate|codex_delegate)$/.test(value));
  if (!directTool) return undefined;
  if (innerServer && innerServer !== MCP_SERVER_NAME && !innerServer.includes(MCP_SERVER_NAME)) {
    // A different MCP server happened to expose a similarly named tool; leave it as a normal tool.
    if (rawName === "call_mcp_tool" || normalizeEnumKey(rawName) === "callmcptool") return undefined;
  }
  const tool: GeminiDelegationTool = directTool.includes("opencode") ? "opencode" : "codex";
  const prompt = str(args.prompt) ?? str(args.task) ?? str(args.message) ?? "";
  if (!prompt.trim()) return undefined;
  const context = (str(args.context) ?? "fresh").trim().toLowerCase() === "continue" ? "continue" : "fresh";
  return { tool, prompt: prompt.trim(), context, innerName: directTool };
}

function delegationDispatchRequested(toolCall: Json): boolean {
  const rawName = str(toolCall.name) ?? str(toolCall.title);
  const args = toolCall.rawInput ?? toolCall.args ?? toolCall.arguments;
  const unwrapped = unwrapToolArguments(rawName, args);
  if (unwrapped.innerServer && unwrapped.innerServer !== MCP_SERVER_NAME && !unwrapped.innerServer.includes(MCP_SERVER_NAME)) return false;
  const inner = unwrapped.innerName ?? "";
  if ((rawName === "call_mcp_tool" || normalizeEnumKey(rawName ?? "") === "callmcptool" || (rawName ?? "").includes(MCP_SERVER_NAME))
    && (inner === "opencode_delegate" || inner === "codex_delegate" || /(^|_)(opencode_delegate|codex_delegate)$/.test(inner))) return true;
  // Eager MCP tool names (mcp_opencode-manager_<hex>_opencode_delegate) can arrive directly.
  for (const candidate of [str(toolCall.name), str(toolCall.title)]) {
    if (!candidate) continue;
    if (/(^|_)(opencode_delegate|codex_delegate)$/.test(candidate)) return true;
    if (candidate.includes(MCP_SERVER_NAME) && (candidate.includes("opencode_delegate") || candidate.includes("codex_delegate"))) return true;
  }
  return false;
}

function toolOutputFromUpdate(update: Json): string | undefined {
  const pieces: string[] = [];
  for (const raw of arr(update.content)) {
    const block = asObj(raw);
    if (!block) continue;
    const type = str(block.type);
    if (type === "content") {
      const inner = asObj(block.content);
      if (inner) {
        const innerType = str(inner.type);
        if (innerType === "text" && str(inner.text)) pieces.push(str(inner.text)!);
        else if (innerType === "image") pieces.push("[image]");
        else if (innerType === "resource" || innerType === "resource_link") {
          const res = asObj(inner.resource) ?? inner;
          pieces.push(str(res.uri) ?? str(res.text) ?? "[resource]");
        } else {
          pieces.push(short(inner, 4000) ?? "");
        }
      } else if (typeof block.content === "string") {
        pieces.push(block.content);
      }
    } else if (type === "text" && str(block.text)) {
      pieces.push(str(block.text)!);
    } else if (type === "diff") {
      const path = str(block.path) ?? "file";
      const oldText = str(block.oldText) ?? "";
      const newText = str(block.newText) ?? "";
      pieces.push(`${path}\n${oldText ? `- ${oldText.slice(0, 500)}` : ""}${newText ? `\n+ ${newText.slice(0, 500)}` : ""}`.trim());
    }
  }
  const rawOutput = update.rawOutput;
  if (rawOutput !== undefined && rawOutput !== null) {
    if (typeof rawOutput === "string") pieces.push(rawOutput);
    else {
      const obj = asObj(rawOutput);
      const text = str(obj?.text) ?? str(obj?.output) ?? str(obj?.stdout) ?? str(obj?.content);
      pieces.push(text ?? short(rawOutput, 6000) ?? "");
    }
  }
  const output = pieces.filter(Boolean).join("\n");
  return output ? (output.length > 20_000 ? `${output.slice(0, 20_000)}\n…(truncated)` : output) : undefined;
}

function diffBlocksFromUpdate(update: Json): Array<{ path: string; oldText?: string; newText?: string }> {
  const diffs: Array<{ path: string; oldText?: string; newText?: string }> = [];
  for (const raw of arr(update.content)) {
    const block = asObj(raw);
    if (!block) continue;
    if (str(block.type) === "diff") {
      const path = str(block.path) ?? "file";
      const oldText = str(block.oldText);
      const newText = str(block.newText);
      diffs.push({ path, ...(oldText !== undefined ? { oldText } : {}), ...(newText !== undefined ? { newText } : {}) });
    }
  }
  return diffs;
}

function toolCallInputText(update: Json, args: Json, delegation: ReturnType<typeof delegationFromToolCall>): string | undefined {
  if (delegation) return promptSummary(delegation.prompt) ?? delegation.prompt.slice(0, 200);
  const command = str(args.CommandLine) ?? str(args.command) ?? str(args.cmd);
  const path = str(args.AbsolutePath) ?? str(args.path) ?? str(args.file_path) ?? str(args.TargetFile);
  const query = str(args.Query) ?? str(args.query) ?? str(args.Pattern) ?? str(args.pattern);
  if (command) return short(command, 4000);
  if (path && Object.keys(args).length <= 2) return path;
  if (query && path) return `${query} · ${path}`;
  if (query) return query;
  const raw = update.rawInput ?? update.args ?? update.arguments;
  return short(raw ?? (Object.keys(args).length ? args : undefined), 4000);
}

function schemaToFormFields(schema: Json | undefined): Array<Record<string, unknown>> {
  if (!schema) return [];
  const properties = asObj(schema.properties);
  if (!properties) return [];
  const required = new Set(arr(schema.required).map((item) => str(item)).filter((item): item is string => Boolean(item)));
  const fields: Array<Record<string, unknown>> = [];
  for (const [key, raw] of Object.entries(properties)) {
    const prop = asObj(raw) ?? {};
    const description = str(prop.description);
    const title = str(prop.title) ?? key;
    const rawType = prop.type;
    const type = typeof rawType === "string" ? rawType : "string";
    const enumValues = arr(prop.enum).map((item) => typeof item === "string" ? item : String(item));
    const options = enumValues.length
      ? enumValues.map((value) => ({ value, label: value }))
      : arr(prop.oneOf).map((item) => {
        const option = asObj(item);
        const value = str(option?.const) ?? str(arr(option?.enum)[0]);
        return value ? { value, label: str(option?.title) ?? value } : undefined;
      }).filter((item): item is { value: string; label: string } => Boolean(item));
    const field: Record<string, unknown> = {
      key,
      type: type === "integer" ? "integer" : type === "number" ? "number" : type === "boolean" ? "boolean" : "string",
      title,
      ...(description ? { description } : {}),
      ...(required.has(key) ? { required: true } : {}),
      ...(options.length ? { options } : {}),
      ...(prop.default !== undefined ? { default: prop.default } : {}),
      ...(typeof prop.minLength === "number" ? { minLength: prop.minLength } : {}),
      ...(typeof prop.maxLength === "number" ? { maxLength: prop.maxLength } : {}),
      ...(typeof prop.minimum === "number" ? { minimum: prop.minimum } : {}),
      ...(typeof prop.maximum === "number" ? { maximum: prop.maximum } : {}),
      ...(typeof prop.format === "string" ? { format: prop.format } : {}),
    };
    fields.push(field);
  }
  return fields;
}

const NOTICE_PREFIX_RE = /^\s*\u26A0(?!\uFE0F)/;
const IN_BAND_API_ERROR_RE = /^\s*\u26A0\s*(?:API error\s*\(attempt\s+\d+\):\s*)?((?:RESOURCE_EXHAUSTED|PERMISSION_DENIED|TOS_VIOLATION|UNAUTHENTICATED|INVALID_ARGUMENT)\s*\(code\s+\d+\):[^\n]*)/i;
const STREAM_INTERRUPTED_RE = /^\s*\u26A0\s*The stream was interrupted\.\s*Please continue the task you were working on\.\s*$/i;

function createNoticeStream(): NoticeStream {
  return { mode: "undecided", buffer: "" };
}

function pushNotice(stream: NoticeStream, text: string): { text?: string; error?: string; dropped?: boolean } {
  if (!text) return {};
  if (stream.mode === "done") return {};
  if (stream.mode === "passthrough") return { text };
  stream.buffer += text;
  if (stream.mode === "buffering") {
    const match = IN_BAND_API_ERROR_RE.exec(stream.buffer);
    if (match) {
      stream.mode = "done";
      stream.buffer = "";
      return { error: match[1]!.trim() };
    }
    return {};
  }
  const trimmed = stream.buffer.replace(/^\s+/, "");
  if (!trimmed) return {};
  if (!trimmed.startsWith("\u26A0") || trimmed.startsWith("\u26A0\uFE0F")) {
    stream.mode = "passthrough";
    const out = stream.buffer;
    stream.buffer = "";
    return { text: out };
  }
  if (trimmed.length === 1) return {};
  if (!/^\u26A0\s/.test(trimmed)) {
    stream.mode = "passthrough";
    const out = stream.buffer;
    stream.buffer = "";
    return { text: out };
  }
  stream.mode = "buffering";
  const match = IN_BAND_API_ERROR_RE.exec(stream.buffer);
  if (match) {
    stream.mode = "done";
    stream.buffer = "";
    return { error: match[1]!.trim() };
  }
  return {};
}

function finishNotice(stream: NoticeStream): { text?: string; error?: string; dropped?: boolean } {
  if (stream.mode === "buffering" || stream.mode === "undecided") {
    const buffered = stream.buffer;
    stream.mode = "done";
    stream.buffer = "";
    const trimmed = buffered.trim();
    if (!trimmed) return {};
    if (STREAM_INTERRUPTED_RE.test(trimmed)) return { dropped: true };
    const match = IN_BAND_API_ERROR_RE.exec(trimmed);
    if (match) return { error: match[1]!.trim() };
    return NOTICE_PREFIX_RE.test(trimmed) ? { error: trimmed.replace(/^\u26A0\s+/, "") } : { text: buffered };
  }
  return {};
}

export class GeminiManager extends EventEmitter {
  private servers = new Map<string, GeminiServer>();
  private starting = new Map<string, Promise<GeminiServer>>();
  private runtime = new Map<string, GeminiRuntimeStatus>();
  private threads = new Map<string, GeminiThreadState>();
  private pendingRequests = new Map<string, PendingRpc>();
  private projectConfigs = new Map<string, GeminiProjectConfig>();
  private modelCatalog = new Map<string, ModelCatalogEntry>();
  private cache?: ChatV2Cache;
  private cacheTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private cacheWrites = new Set<Promise<void>>();
  private cachedUsagePromises = new Map<string, Promise<{ usage?: ChatV2SessionUsage; tasks?: ChatV2TaskUsage[] } | undefined>>();
  private shellEnv: ShellEnvResolver;
  private executable: string;
  private closed = false;

  private mcpServer?: HttpServer;
  private mcpListening?: Promise<number>;
  private mcpPort?: number;
  private mcpRoutes = new Map<string, McpRoute>();

  constructor(private opts: GeminiManagerOptions) {
    super();
    this.executable = opts.executable || process.env.AGY_PATH || "agy";
    this.shellEnv = new ShellEnvResolver({ bashPath: opts.gitBashPath, log: (message) => this.log(message) });
    if (opts.cacheDir) {
      this.cache = new ChatV2Cache(opts.cacheDir, { log: (message) => this.log(`cache: ${message}`) });
    }
  }

  private now(): number {
    return this.opts.now?.() ?? Date.now();
  }

  private log(message: string): void {
    this.opts.log?.(`[gemini] ${message.replace(/^\[gemini\]\s*/, "")}`);
  }

  private threadKey(projectName: string, threadId: string): string {
    return `${projectName}::${threadId}`;
  }

  private requestKey(serverKey: string, id: number | string): string {
    return `${serverKey}::${String(id)}`;
  }

  private setRuntime(projectName: string, state: GeminiRuntimeStatus["state"]): void {
    const previous = this.runtime.get(projectName);
    if (previous?.state === state) return;
    const next: GeminiRuntimeStatus = {
      projectName,
      mode: "local",
      state,
      ...(state === "starting" ? { startedAt: this.now() } : previous?.startedAt ? { startedAt: previous.startedAt } : {}),
    };
    this.runtime.set(projectName, next);
    this.emit("runtime", next);
  }

  getRuntime(projectName: string): GeminiRuntimeStatus {
    return this.runtime.get(projectName) ?? { projectName, mode: "local", state: "stopped" };
  }

  setExecutable(executable?: string): void {
    this.executable = executable?.trim() || process.env.AGY_PATH || "agy";
  }

  configureProject(projectName: string, patch: GeminiProjectConfig): void {
    const previous = { ...(this.projectConfigs.get(projectName) ?? {}) };
    const next = { ...previous, ...patch };
    if ("mode" in patch) {
      const normalized = (patch.mode ?? "").trim().toLowerCase();
      if (normalized) next.mode = normalized;
      else delete next.mode;
    }
    if ("sandbox" in patch) {
      if (patch.sandbox) next.sandbox = true;
      else delete next.sandbox;
    }
    if ("autoCompact" in patch) {
      const normalized = (patch.autoCompact ?? "").trim();
      if (normalized) next.autoCompact = normalized;
      else delete next.autoCompact;
    }
    this.projectConfigs.set(projectName, next);
    if ((previous.sandbox === true) !== (next.sandbox === true) || (previous.autoCompact ?? "") !== (next.autoCompact ?? "")) {
      const server = this.servers.get(projectName);
      if (server && this.serverHasActiveTurn(projectName)) server.restartPending = true;
      else if (server) this.stopServer(server, "launch settings changed");
    }
  }

  getProjectConfig(projectName: string): GeminiProjectConfig {
    return { ...(this.projectConfigs.get(projectName) ?? {}) };
  }

  private serverHasActiveTurn(projectName: string): boolean {
    for (const state of this.threads.values()) {
      if (state.projectName === projectName && state.activePrompt) return true;
    }
    return false;
  }

  hasActiveRun(projectName: string): boolean {
    for (const state of this.threads.values()) {
      if (state.projectName !== projectName) continue;
      if (state.status === "running" || state.status === "starting" || state.status === "waiting" || state.status === "needs-input") return true;
    }
    return false;
  }

  // ---------------------------------------------------------------------------------------
  // Process/JSON-RPC transport
  // ---------------------------------------------------------------------------------------

  private launchEnv(extra?: Record<string, string>): NodeJS.ProcessEnv {
    const cached = process.platform === "win32" ? this.shellEnv.cached() : undefined;
    const merged: NodeJS.ProcessEnv = {
      ...process.env,
      ...(cached ?? {}),
      ...(extra ?? {}),
      PATH: cached?.PATH ?? process.env.PATH,
    };
    if (process.platform !== "win32") delete (merged as Record<string, unknown>).ELECTRON_RUN_AS_NODE;
    return merged;
  }

  private async spawnAgyProcess(args: string[], cwd: string, projectName: string): Promise<ChildProcessWithoutNullStreams> {
    const executable = this.executable;
    const config = this.projectConfigs.get(projectName) ?? {};
    const extraEnv: Record<string, string> = {
      ...(this.opts.env ?? {}),
      AGY_CLI_DISABLE_AUTO_UPDATE: process.env.AGY_CLI_DISABLE_AUTO_UPDATE ?? "true",
    };
    if (config.autoCompact) extraEnv.AGY_CLI_AUTO_COMPACT_OVERRIDE = config.autoCompact;
    const absolute = executable.includes("/") || executable.includes("\\") || /^[A-Za-z]:/.test(executable);
    if (process.platform === "win32" && absolute) {
      const env = this.launchEnv(extraEnv);
      if (/\.(?:cmd|bat)$/i.test(executable)) {
        const command = `""${executable}" ${args.map(windowsCmdQuote).join(" ")}"`;
        return spawn(process.env.ComSpec || "cmd.exe", ["/d", "/s", "/c", command], {
          cwd, env, windowsHide: true, windowsVerbatimArguments: true, stdio: ["pipe", "pipe", "pipe"],
        });
      }
      return spawn(executable, args, { cwd, env, windowsHide: true, stdio: ["pipe", "pipe", "pipe"] });
    }
    if (this.opts.gitBashPath) {
      const command = [executable, ...args].map(geminiQuote).join(" ");
      const launch = await this.shellEnv.launch(command, true);
      return spawn(this.opts.gitBashPath, launch.args, {
        cwd,
        env: { ...(launch.env ?? process.env), ...extraEnv },
        windowsHide: true,
        stdio: ["pipe", "pipe", "pipe"],
      });
    }
    return spawn(executable, args, { cwd, env: this.launchEnv(extraEnv), windowsHide: true, stdio: ["pipe", "pipe", "pipe"] });
  }

  private launchKeyFor(projectName: string): string {
    const config = this.projectConfigs.get(projectName) ?? {};
    return JSON.stringify({
      sandbox: config.sandbox === true,
      autoCompact: config.autoCompact ?? "",
      executable: this.executable,
    });
  }

  private async ensureServer(projectName: string, cwd: string): Promise<GeminiServer> {
    if (this.closed) throw new Error("Gemini manager is shut down.");
    const launchKey = this.launchKeyFor(projectName);
    const existing = this.servers.get(projectName);
    if (existing && !existing.closing && existing.cwd === cwd && existing.launchKey === launchKey) {
      await existing.ready;
      return existing;
    }
    if (existing && (existing.cwd !== cwd || existing.launchKey !== launchKey)) {
      this.stopServer(existing, existing.cwd !== cwd ? "working directory changed" : "launch settings changed");
    }
    const pendingStart = this.starting.get(projectName);
    if (pendingStart) {
      const started = await pendingStart;
      if (started.cwd === cwd && started.launchKey === launchKey && !started.closing) return started;
    }
    const task = this.startServer(projectName, cwd, launchKey).finally(() => {
      if (this.starting.get(projectName) === task) this.starting.delete(projectName);
    });
    this.starting.set(projectName, task);
    return task;
  }

  private async startServer(projectName: string, cwd: string, launchKey: string): Promise<GeminiServer> {
    this.setRuntime(projectName, "starting");
    const config = this.projectConfigs.get(projectName) ?? {};
    const args = ["acp", ...(config.sandbox ? ["--sandbox"] : [])];
    const child = await this.spawnAgyProcess(args, cwd, projectName);
    const server: GeminiServer = {
      key: projectName,
      projectName,
      cwd,
      child,
      ready: Promise.resolve(),
      nextId: 1,
      pending: new Map(),
      buffer: "",
      sessions: new Set(),
      closing: false,
      startedAt: this.now(),
      stderrTail: "",
      launchKey,
    };
    this.servers.set(projectName, server);
    let stderrCarry = "";
    const stdoutDecoder = new StringDecoder("utf8");
    const stderrDecoder = new StringDecoder("utf8");
    child.stderr.on("data", (chunk: Buffer) => {
      const text = stderrDecoder.write(chunk);
      server.stderrTail = `${server.stderrTail}${text}`.slice(-3000);
      stderrCarry += text;
      const lines = stderrCarry.split(/\r?\n/);
      stderrCarry = lines.pop() ?? "";
      for (const line of lines) {
        if (line.trim()) this.log(`stderr: ${line.slice(0, 500)}`);
      }
    });
    child.stdout.on("data", (chunk: Buffer) => this.handleStdout(server, stdoutDecoder.write(chunk)));
    child.on("error", (error) => {
      this.log(`process error: ${errorMessageOf(error)}`);
      this.failServer(server, `Antigravity CLI process error: ${errorMessageOf(error)}`);
    });
    child.on("close", (code, signal) => {
      const stdoutTail = stdoutDecoder.end();
      if (stdoutTail) this.handleStdout(server, stdoutTail);
      const stderrTail = stderrDecoder.end();
      if (stderrTail) server.stderrTail = `${server.stderrTail}${stderrTail}`.slice(-3000);
      if (server.closing) return;
      const reason = server.stderrTail.trim().split(/\r?\n/).slice(-2).join(" | ");
      this.failServer(server, `Antigravity CLI exited (code ${code ?? "null"}${signal ? `, ${signal}` : ""})${reason ? `: ${reason}` : ""}`);
    });
    server.ready = (async () => {
      await this.request(server, "initialize", {
        protocolVersion: 1,
        clientCapabilities: {
          fs: { readTextFile: false, writeTextFile: false },
          elicitation: { form: {} },
          session: { compaction: {} },
        },
        clientInfo: { name: "opencode_manager", title: "OpenCode Manager", version: "1.18.0" },
      }, 60_000);
      if (this.servers.get(projectName) !== server || server.closing) throw new Error("Gemini server replaced");
      if (child.exitCode !== null || child.killed) throw new Error("Antigravity CLI exited before initialization.");
      this.setRuntime(projectName, "running");
    })();
    try {
      await server.ready;
      return server;
    } catch (error) {
      this.stopServer(server, "startup failed");
      throw new Error(`Failed to start Antigravity CLI (${cwd}): ${geminiErrorMessage(error)}`);
    }
  }

  private stopServer(server: GeminiServer, reason: string): void {
    if (server.closing) return;
    server.closing = true;
    if (this.servers.get(server.projectName) === server) this.servers.delete(server.projectName);
    for (const pending of server.pending.values()) {
      if (pending.timer) clearTimeout(pending.timer);
      pending.reject(new Error(`Gemini server stopped: ${reason}`));
    }
    server.pending.clear();
    try { server.child.stdin.end(); } catch { /* already closed */ }
    try { server.child.kill(); } catch { /* already gone */ }
    this.setRuntime(server.projectName, "stopped");
  }

  private failServer(server: GeminiServer, reason: string): void {
    if (server.closing) return;
    this.log(reason);
    server.closing = true;
    if (this.servers.get(server.projectName) === server) this.servers.delete(server.projectName);
    for (const pending of server.pending.values()) {
      if (pending.timer) clearTimeout(pending.timer);
      pending.reject(new Error(reason));
    }
    server.pending.clear();
    const now = this.now();
    for (const state of this.threads.values()) {
      if (state.projectName !== server.projectName) continue;
      if (state.status === "running" || state.status === "starting" || state.status === "waiting" || state.status === "needs-input") {
        state.status = "failed";
        state.error = reason;
        state.lastTurn = state.lastTurn ? { ...state.lastTurn, outcome: "failed" } : state.lastTurn;
        state.activePrompt = undefined;
        for (const request of state.pendingPermissions) {
          this.emit("event", { type: "permission-resolved", projectName: state.projectName, sessionId: state.threadId, requestId: request.id });
        }
        for (const request of state.pendingQuestions) {
          this.emit("event", { type: "question-resolved", projectName: state.projectName, sessionId: state.threadId, requestId: request.id });
        }
        state.pendingPermissions = [];
        state.pendingQuestions = [];
        state.pendingRequests.clear();
        this.emitSession(state, now);
      }
    }
    this.setRuntime(server.projectName, "stopped");
  }

  private write(server: GeminiServer, message: Record<string, unknown>): void {
    if (server.child.stdin.destroyed || server.child.killed) throw new Error("Antigravity CLI is not running.");
    server.child.stdin.write(`${JSON.stringify(message)}\n`);
  }

  private request(server: GeminiServer, method: string, params: Record<string, unknown>, timeoutMs = 30_000): Promise<unknown> {
    const id = server.nextId++;
    return new Promise((resolve, reject) => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      if (timeoutMs > 0) {
        timer = setTimeout(() => {
          server.pending.delete(id);
          reject(new Error(`Gemini ${method} timed out after ${Math.round(timeoutMs / 1000)}s`));
        }, timeoutMs);
        timer.unref?.();
      }
      server.pending.set(id, { resolve, reject, ...(timer ? { timer } : {}) });
      try {
        this.write(server, { jsonrpc: "2.0", method, id, params });
      } catch (error) {
        if (timer) clearTimeout(timer);
        server.pending.delete(id);
        reject(error instanceof Error ? error : new Error(String(error)));
      }
    });
  }

  private respond(server: GeminiServer, id: number | string, result: unknown): void {
    try {
      this.write(server, { jsonrpc: "2.0", id, result });
    } catch (error) {
      this.log(`response to request ${String(id)} failed: ${errorMessageOf(error)}`);
    }
  }

  private respondError(server: GeminiServer, id: number | string, message: string, code = -32601): void {
    try {
      this.write(server, { jsonrpc: "2.0", id, error: { code, message } });
    } catch (error) {
      this.log(`error response to request ${String(id)} failed: ${errorMessageOf(error)}`);
    }
  }

  private notify(server: GeminiServer, method: string, params: Record<string, unknown>): void {
    try {
      this.write(server, { jsonrpc: "2.0", method, params });
    } catch (error) {
      this.log(`notification ${method} failed: ${errorMessageOf(error)}`);
    }
  }

  private handleStdout(server: GeminiServer, chunk: string): void {
    server.buffer += chunk;
    const lines = server.buffer.split(/\r?\n/);
    server.buffer = lines.pop() ?? "";
    for (const line of lines) {
      if (!line.trim()) continue;
      let parsed: unknown;
      try { parsed = JSON.parse(line); } catch { this.log(`non-JSON stdout: ${line.slice(0, 300)}`); continue; }
      const msg = asObj(parsed);
      if (!msg) continue;
      try {
        if (msg.method && msg.id !== undefined) this.handleServerRequest(server, msg);
        else if (msg.method) this.handleNotification(server, msg);
        else this.handleResponse(server, msg);
      } catch (error) {
        this.log(`message handling failed: ${errorMessageOf(error)}`);
      }
    }
  }

  private handleResponse(server: GeminiServer, msg: Json): void {
    const id = num(msg.id);
    if (id === undefined) return;
    const pending = server.pending.get(id);
    if (!pending) return;
    server.pending.delete(id);
    if (pending.timer) clearTimeout(pending.timer);
    const errorObj = asObj(msg.error);
    if (errorObj) {
      const error = new Error(str(errorObj.message) ?? JSON.stringify(errorObj)) as RpcError;
      const code = num(errorObj.code);
      if (code !== undefined) error.code = code;
      error.data = errorObj.data;
      pending.reject(error);
      return;
    }
    pending.resolve(msg.result);
  }

  private handleNotification(server: GeminiServer, msg: Json): void {
    const method = str(msg.method) ?? "";
    if (method !== "session/update") return;
    const params = asObj(msg.params) ?? {};
    const sessionId = str(params.sessionId);
    if (!sessionId) return;
    const state = this.threads.get(this.threadKey(server.projectName, sessionId));
    if (!state) {
      this.log(`session/update for unknown session=${sessionId}`);
      return;
    }
    const update = asObj(params.update);
    if (!update) return;
    this.handleSessionUpdate(state, update);
  }

  // ---------------------------------------------------------------------------------------
  // JSON-RPC server requests: permissions and elicitation questions
  // ---------------------------------------------------------------------------------------

  private handleServerRequest(server: GeminiServer, msg: Json): void {
    const rpcId = msg.id as number | string;
    const method = str(msg.method) ?? "";
    const params = asObj(msg.params) ?? {};
    if (method === "session/request_permission") {
      const sessionId = str(params.sessionId);
      if (!sessionId) {
        this.respondError(server, rpcId, "Missing sessionId");
        return;
      }
      const state = this.threads.get(this.threadKey(server.projectName, sessionId));
      if (!state) {
        this.respondError(server, rpcId, "Session not found", -32002);
        return;
      }
      const toolCall = asObj(params.toolCall) ?? {};
      const options = arr(params.options).map(asObj).filter((item): item is Json => Boolean(item)).map((item) => ({
        optionId: str(item.optionId) ?? "",
        ...(str(item.name) ? { name: str(item.name)! } : {}),
        ...(str(item.kind) ? { kind: str(item.kind)! } : {}),
      })).filter((item) => item.optionId);
      if (delegationDispatchRequested(toolCall)) {
        // Our own delegation MCP dispatcher is pre-authorized so a delegated task never stalls on
        // an approval card; user-facing built-in tools still go through the normal permission UI.
        const choice = this.pickPermissionOption(options, "once");
        this.respond(server, rpcId, choice
          ? { outcome: { outcome: "selected", optionId: choice } }
          : { outcome: { outcome: "cancelled" } });
        return;
      }
      const requestId = String(rpcId);
      const toolCallId = str(toolCall.toolCallId) ?? str(toolCall.tool_call_id) ?? "";
      if (toolCallId.startsWith("interaction_")) {
        // Antigravity sends fixed-choice user questions through request_permission with an
        // interaction_* tool-call id; the permission options are the answer choices.
        const fields = [{
          key: "answer",
          type: "string",
          title: "Answer",
          required: true,
          options: options.map((option) => ({ value: option.optionId, label: option.name ?? option.optionId })),
        }];
        const request: ChatV2QuestionRequest = {
          id: requestId,
          sessionID: sessionId,
          title: str(toolCall.title) ?? "Question",
          fields,
          metadata: { interaction: true, toolCall, options },
        };
        const pending: PendingRpc = {
          serverKey: server.key,
          rpcId,
          sessionId,
          kind: "question",
          method,
          params,
          options,
        };
        state.pendingRequests.set(requestId, pending);
        this.pendingRequests.set(this.requestKey(server.key, rpcId), pending);
        if (!state.pendingQuestions.some((item) => item.id === requestId)) state.pendingQuestions.push(request);
        state.status = "needs-input";
        this.emit("event", { type: "question", projectName: state.projectName, sessionId, request });
        this.emitSession(state);
        return;
      }
      const title = str(toolCall.title) ?? str(toolCall.name) ?? "Permission required";
      const kind = str(toolCall.kind);
      const rawInput = asObj(toolCall.rawInput) ?? asObj(toolCall.args) ?? asObj(toolCall.arguments);
      const locations = arr(toolCall.locations).map(asObj).map((item) => str(item?.path)).filter((item): item is string => Boolean(item));
      const resources = [...locations];
      if (!resources.length && rawInput) {
        const command = str(rawInput.CommandLine) ?? str(rawInput.command) ?? str(rawInput.cmd);
        const path = str(rawInput.AbsolutePath) ?? str(rawInput.path) ?? str(rawInput.file_path);
        if (command) resources.push(command);
        if (path && path !== command) resources.push(path);
      }
      const request: ChatV2PermissionRequest = {
        id: requestId,
        sessionId,
        action: title,
        resources,
        message: kind ? `${kind} tool` : "Antigravity requests permission to run this tool.",
        metadata: { options, toolCall },
      };
      const pending: PendingRpc = {
        serverKey: server.key,
        rpcId,
        sessionId,
        kind: "permission",
        method,
        params,
        options,
      };
      state.pendingRequests.set(requestId, pending);
      this.pendingRequests.set(this.requestKey(server.key, rpcId), pending);
      if (!state.pendingPermissions.some((item) => item.id === requestId)) state.pendingPermissions.push(request);
      state.status = "needs-input";
      this.emit("event", { type: "permission", projectName: state.projectName, sessionId, request });
      this.emitSession(state);
      return;
    }
    if (method === "elicitation/create") {
      const sessionId = str(params.sessionId);
      if (!sessionId) {
        this.respondError(server, rpcId, "Missing sessionId", -32602);
        return;
      }
      const state = this.threads.get(this.threadKey(server.projectName, sessionId));
      if (!state) {
        this.respondError(server, rpcId, "Session not found", -32002);
        return;
      }
      const mode = str(params.mode) ?? "form";
      if (mode !== "form") {
        // The app has no URL-mode consent surface; decline safely.
        this.respond(server, rpcId, { action: "decline" });
        return;
      }
      const schema = asObj(params.requestedSchema) ?? undefined;
      const fields = schemaToFormFields(schema);
      const requestId = String(rpcId);
      const request: ChatV2QuestionRequest = {
        id: requestId,
        sessionID: sessionId,
        title: str(params.message) ?? "Question",
        fields,
        metadata: { mode, requestedSchema: schema, elicitation: true },
      };
      const pending: PendingRpc = {
        serverKey: server.key,
        rpcId,
        sessionId,
        kind: "question",
        method,
        params,
        schema,
      };
      state.pendingRequests.set(requestId, pending);
      this.pendingRequests.set(this.requestKey(server.key, rpcId), pending);
      if (!state.pendingQuestions.some((item) => item.id === requestId)) state.pendingQuestions.push(request);
      state.status = "needs-input";
      this.emit("event", { type: "question", projectName: state.projectName, sessionId, request });
      this.emitSession(state);
      return;
    }
    this.log(`unsupported Antigravity request: ${method}`);
    this.respondError(server, rpcId, `Unsupported request: ${method}`, -32601);
  }

  private pickPermissionOption(options: Array<{ optionId: string; kind?: string }>, reply: "once" | "always" | "reject"): string | undefined {
    if (!options.length) return undefined;
    if (reply === "reject") {
      const reject = options.find((option) => option.kind === "reject_once")
        ?? options.find((option) => option.kind === "reject_always")
        ?? options.find((option) => (option.kind ?? "").startsWith("reject"));
      return reject?.optionId;
    }
    if (reply === "always") {
      const always = options.find((option) => option.kind === "allow_always")
        ?? options.find((option) => option.kind === "allow_once")
        ?? options.find((option) => (option.kind ?? "").startsWith("allow"));
      if (always) return always.optionId;
    }
    const once = options.find((option) => option.kind === "allow_once")
      ?? options.find((option) => (option.kind ?? "").startsWith("allow"))
      ?? options.find((option) => !(option.kind ?? "").startsWith("reject"))
      ?? options[0];
    return once?.optionId;
  }

  async replyPermission(threadId: string, requestId: string, reply: "once" | "always" | "reject", projectName?: string): Promise<void> {
    const pending = this.findPendingRequest(threadId, requestId, projectName);
    if (!pending || pending.kind !== "permission") throw new Error("No pending Gemini approval for this request.");
    const server = this.servers.get(pending.serverKey);
    if (!server) throw new Error("Gemini server is not running.");
    const optionId = this.pickPermissionOption(pending.options ?? [], reply);
    if (optionId) this.respond(server, pending.rpcId, { outcome: { outcome: "selected", optionId } });
    else this.respond(server, pending.rpcId, { outcome: { outcome: "cancelled" } });
    this.clearPendingRequest(pending);
  }

  async replyQuestion(threadId: string, questionId: string, answer: unknown, projectName?: string): Promise<void> {
    const pending = this.findPendingRequest(threadId, questionId, projectName);
    if (!pending || pending.kind !== "question") throw new Error("No pending Gemini question for this request.");
    const server = this.servers.get(pending.serverKey);
    if (!server) throw new Error("Gemini server is not running.");
    const answerObj = asObj(answer);
    if (pending.method === "session/request_permission") {
      const raw = answerObj?.answer ?? answerObj?.optionId ?? Object.values(answerObj ?? {})[0];
      const value = typeof raw === "string" ? raw : raw === undefined || raw === null ? "" : String(raw);
      const options = pending.options ?? [];
      const selected = options.find((option) => option.optionId === value)
        ?? options.find((option) => (option.name ?? "") === value)
        ?? options.find((option) => option.optionId === "allow")
        ?? options[0];
      if (selected) this.respond(server, pending.rpcId, { outcome: { outcome: "selected", optionId: selected.optionId } });
      else this.respond(server, pending.rpcId, { outcome: { outcome: "cancelled" } });
    } else {
      const content = answerObj ?? {};
      this.respond(server, pending.rpcId, { action: "accept", content });
    }
    this.clearPendingRequest(pending);
  }

  private findPendingRequest(threadId: string, requestId: string, projectName?: string): PendingRpc | undefined {
    if (projectName) {
      const state = this.threads.get(this.threadKey(projectName, threadId));
      const fromState = state?.pendingRequests.get(requestId);
      if (fromState) return fromState;
    }
    return [...this.pendingRequests.values()].find((request) => request.sessionId === threadId && String(request.rpcId) === requestId);
  }

  private clearPendingRequest(pending: PendingRpc): void {
    this.pendingRequests.delete(this.requestKey(pending.serverKey, pending.rpcId));
    const state = this.threads.get(this.threadKey(pending.serverKey, pending.sessionId))
      ?? [...this.threads.values()].find((item) => item.projectName === pending.serverKey && item.pendingRequests.has(String(pending.rpcId)));
    if (!state) return;
    const id = String(pending.rpcId);
    state.pendingRequests.delete(id);
    state.pendingPermissions = state.pendingPermissions.filter((item) => item.id !== id);
    state.pendingQuestions = state.pendingQuestions.filter((item) => item.id !== id);
    if (pending.kind === "permission") {
      this.emit("event", { type: "permission-resolved", projectName: state.projectName, sessionId: state.threadId, requestId: id });
    } else {
      this.emit("event", { type: "question-resolved", projectName: state.projectName, sessionId: state.threadId, requestId: id });
    }
    if (state.status === "needs-input" && !state.pendingPermissions.length && !state.pendingQuestions.length) {
      state.status = state.activePrompt ? "running" : (state.lastTurn ? (state.lastTurn.outcome === "completed" ? "completed" : state.lastTurn.outcome === "failed" ? "failed" : "cancelled") : "idle");
    }
    this.emitSession(state);
  }

  // ---------------------------------------------------------------------------------------
  // Thread state and session lifecycle
  // ---------------------------------------------------------------------------------------

  private ensureThreadState(projectName: string, threadId: string, cwd: string): GeminiThreadState {
    const key = this.threadKey(projectName, threadId);
    const existing = this.threads.get(key);
    if (existing) {
      if (cwd) existing.cwd = cwd;
      return existing;
    }
    const state: GeminiThreadState = {
      projectName,
      threadId,
      cwd,
      status: "idle",
      messages: new Map(),
      ledger: { total: emptyUsage(), known: false, tasks: new Map(), taskOrder: [] },
      pendingPermissions: [],
      pendingQuestions: [],
      pendingRequests: new Map(),
      loaded: false,
      historyLoaded: false,
      loadingHistory: false,
      activeAssistantMessageId: undefined,
      streamingMessageIds: new Set(),
      notices: new Map(),
      toolRefs: new Map(),
      availableModels: [],
      configOptions: [],
      availableCommands: [],
      turnCounter: 0,
      requestCounter: 0,
      replayUserMessages: new Map(),
      replayMessageCounter: 0,
    };
    this.threads.set(key, state);
    return state;
  }

  private snapshotFor(state: GeminiThreadState): ChatV2Snapshot {
    return {
      projectName: state.projectName,
      sessionId: state.threadId,
      session: {
        id: state.threadId,
        ...(state.title ? { title: state.title } : {}),
        ...(state.updatedAt !== undefined ? { updatedAt: state.updatedAt } : {}),
        ...(state.model ? { model: state.model } : {}),
      },
      messages: this.sortedMessages(state),
      state: this.stateSnapshot(state),
    };
  }

  private sortedMessages(state: GeminiThreadState): ChatV2Message[] {
    return [...state.messages.values()].sort((a, b) => (a.createdAt ?? 0) - (b.createdAt ?? 0) || a.id.localeCompare(b.id));
  }

  private sortedTasks(ledger: GeminiLedger): GeminiTaskRecord[] {
    return ledger.taskOrder.map((id) => ledger.tasks.get(id)).filter((task): task is GeminiTaskRecord => Boolean(task));
  }

  private taskUsage(task: GeminiTaskRecord): ChatV2Usage {
    return cloneUsage(task.finalOrchestrator ?? task.incremental);
  }

  private sessionUsageState(state: GeminiThreadState): { usage?: ChatV2SessionUsage; tasks?: ChatV2TaskUsage[] } {
    const ledger = state.ledger;
    if (!hasUsage(ledger.total) && !this.sortedTasks(ledger).some((task) => hasUsage(this.taskUsage(task)))) return {};
    const orchestrator = cloneUsage(ledger.total);
    const total = cloneUsage(ledger.total);
    const tasks: ChatV2TaskUsage[] = this.sortedTasks(ledger).filter((task) => hasUsage(this.taskUsage(task))).map((task) => {
      const usage = this.taskUsage(task);
      return {
        id: task.id,
        ...(task.prompt ? { prompt: task.prompt } : {}),
        ...(task.startedAt !== undefined ? { startedAt: task.startedAt } : {}),
        ...(task.completedAt !== undefined ? { completedAt: task.completedAt } : {}),
        orchestrator: usage,
        subagents: [],
        total: usage,
      };
    });
    return {
      usage: { total, orchestrator, subagents: emptyUsage() },
      ...(tasks.length ? { tasks } : {}),
    };
  }

  private stateSnapshot(state: GeminiThreadState): ChatV2SessionState {
    const usage = this.sessionUsageState(state);
    return {
      sessionId: state.threadId,
      status: state.status,
      ...(state.title ? { title: state.title } : {}),
      ...(state.updatedAt !== undefined ? { updatedAt: state.updatedAt } : {}),
      ...(state.error ? { error: state.error } : {}),
      ...(state.model ? { model: state.model } : {}),
      ...(state.contextUsage ? { contextUsage: state.contextUsage } : {}),
      ...(state.lastTurn ? { lastTurn: state.lastTurn } : {}),
      ...(usage.usage ? { usage: usage.usage } : {}),
      ...(usage.tasks?.length ? { tasks: usage.tasks } : {}),
      pendingPermissions: [...state.pendingPermissions],
      pendingQuestions: [...state.pendingQuestions],
    };
  }

  private emitMessage(state: GeminiThreadState, message: ChatV2Message): void {
    state.messages.set(message.id, message);
    if (state.loadingHistory) return;
    this.emit("event", { type: "message-upsert", projectName: state.projectName, sessionId: state.threadId, message });
  }

  private emitPart(state: GeminiThreadState, message: ChatV2Message, part: ChatV2Part): void {
    const current = state.messages.get(message.id) ?? message;
    const existingIndex = current.parts.findIndex((item) => item.id === part.id);
    const parts = existingIndex >= 0
      ? current.parts.map((item) => item.id === part.id ? { ...item, ...part } : item)
      : [...current.parts, part];
    const next: ChatV2Message = { ...current, parts, updatedAt: part.updatedAt ?? current.updatedAt ?? this.now() };
    state.messages.set(next.id, next);
    if (state.loadingHistory) return;
    this.emit("event", { type: "part-upsert", projectName: state.projectName, sessionId: state.threadId, messageId: next.id, part });
  }

  private touchMessage(state: GeminiThreadState, message: ChatV2Message, status: ChatV2MessageStatus, updatedAt = this.now()): void {
    const current = state.messages.get(message.id) ?? message;
    if (current.status === status && (current.updatedAt ?? 0) >= updatedAt) return;
    const next: ChatV2Message = { ...current, status, updatedAt };
    state.messages.set(next.id, next);
    if (state.loadingHistory) return;
    this.emit("event", { type: "message-upsert", projectName: state.projectName, sessionId: state.threadId, message: next });
  }

  private emitSession(state: GeminiThreadState, updatedAt?: number, opts?: { usageOnly?: boolean; notify?: boolean }): void {
    if (updatedAt !== undefined) state.updatedAt = Math.max(state.updatedAt ?? 0, updatedAt);
    const event: ChatV2Event = {
      type: "session",
      projectName: state.projectName,
      sessionId: state.threadId,
      state: this.stateSnapshot(state),
      ...(opts?.usageOnly ? { usageOnly: true } : {}),
      ...(opts?.notify === false ? { notify: false } : {}),
    };
    this.emit("event", event);
  }

  private emitSnapshot(state: GeminiThreadState): ChatV2Snapshot {
    const snapshot = this.snapshotFor(state);
    if (!state.loadingHistory) {
      this.emit("event", { type: "snapshot", projectName: state.projectName, sessionId: state.threadId, snapshot });
    }
    return snapshot;
  }

  private applySessionConfig(state: GeminiThreadState, raw: unknown): void {
    const result = asObj(raw) ?? {};
    const models = asObj(result.models);
    const available = arr(models?.availableModels)
      .map((item) => typeof item === "string" ? item : str(asObj(item)?.modelId) ?? str(asObj(item)?.id) ?? str(asObj(item)?.value))
      .filter((item): item is string => Boolean(item));
    if (available.length) state.availableModels = available;
    const currentModelRaw = str(models?.currentModelId) ?? str(models?.currentModelID);
    if (currentModelRaw) state.currentModelIdRaw = currentModelRaw;
    if (result.configOptions !== undefined) state.configOptions = normalizeConfigOptions(result.configOptions);
    if (result.modes !== undefined) state.modes = asObj(result.modes) ?? state.modes;
    const modes = asObj(state.modes);
    const currentMode = str(modes?.currentModeId) ?? str(modes?.currentModeID);
    if (currentMode) state.currentModeId = currentMode;
    const modelOption = configOption(state, "model");
    const thoughtOption = configOption(state, "thought_level");
    const modeOption = configOption(state, "mode");
    if (!state.currentModeId) {
      const modeValue = str(modeOption?.currentValue);
      if (modeValue) state.currentModeId = modeValue;
    }
    let base = str(modelOption?.currentValue);
    let effort = str(thoughtOption?.currentValue);
    const explicit = currentModelRaw ? splitVariant(currentModelRaw) : undefined;
    if (explicit) {
      base = explicit.base;
      effort = explicit.level;
    } else if (!base && currentModelRaw) {
      base = currentModelRaw;
    }
    if (!base && available.length && !state.model) {
      const first = available.find((id) => !splitVariant(id));
      base = first ?? splitVariant(available[0]!)?.base;
    }
    if (base) {
      state.model = { providerID: "gemini", id: base, ...(effort ? { variant: effort } : {}) };
    } else if (effort && state.model) {
      state.model = { ...state.model, variant: effort };
    }
  }

  private async applyMode(server: GeminiServer, state: GeminiThreadState, requestedMode: string | undefined): Promise<void> {
    const mode = requestedMode?.trim().toLowerCase();
    if (!mode || mode === state.currentModeId) return;
    const modes = asObj(state.modes);
    const offeredFromModes = arr(modes?.availableModes)
      .map((item) => str(asObj(item)?.id) ?? str(item))
      .filter((item): item is string => Boolean(item));
    const offeredFromOptions = optionValues(state.configOptions, "mode");
    const offered = offeredFromModes.length ? offeredFromModes : offeredFromOptions;
    if (offered.length && !offered.includes(mode)) {
      throw new Error(`Gemini mode "${mode}" is not available for this account (available: ${offered.join(", ")}).`);
    }
    try {
      await this.request(server, "session/set_mode", { sessionId: state.threadId, modeId: mode }, 20_000);
    } catch (error) {
      const e = rpcErrorOf(error);
      if (e?.code !== -32601 && !/method not found/i.test(errorMessageOf(error))) throw error;
      const result = await this.request(server, "session/set_config_option", {
        sessionId: state.threadId,
        configId: "mode",
        value: mode,
      }, 20_000);
      if (asObj(result)?.configOptions !== undefined) state.configOptions = normalizeConfigOptions(asObj(result)?.configOptions);
    }
    state.currentModeId = mode;
    const modesObj = asObj(state.modes);
    if (modesObj) state.modes = { ...modesObj, currentModeId: mode };
    const modeOption = configOption(state, "mode");
    if (modeOption) modeOption.currentValue = mode;
    this.emitSession(state, this.now(), { notify: false });
  }

  private async applyModelEffort(
    server: GeminiServer,
    state: GeminiThreadState,
    requestedModel: string | undefined,
    requestedEffort: string | undefined,
  ): Promise<void> {
    const modelInput = requestedModel?.trim() || "";
    const explicit = modelInput ? splitVariant(modelInput) : undefined;
    const requestedBase = explicit?.base ?? (modelInput && modelInput !== "auto" ? modelInput : undefined);
    const requestedVariantEffort = explicit?.level;
    const wantEffort = requestedEffort?.trim() || requestedVariantEffort || undefined;
    if (!requestedBase && !wantEffort) return;
    const base = requestedBase ?? state.model?.id;
    if (!base) return;
    const variants = effortVariantsFor(state.availableModels, base);
    if (variants.length) {
      const level = wantEffort ? clampEffort(variants, wantEffort) : undefined;
      const modelId = level ? `${base}-${level}` : base;
      const needsSwitch = state.model?.id !== base
        || (level ? state.model?.variant !== level : false)
        || (state.currentModelIdRaw !== undefined && state.currentModelIdRaw !== modelId && (requestedBase !== undefined || level !== undefined));
      if (needsSwitch) {
        await this.request(server, "session/set_model", { sessionId: state.threadId, modelId }, 30_000).catch((error) => {
          throw new Error(`Could not switch Gemini model to ${modelId}: ${geminiErrorMessage(error)}`);
        });
        state.currentModelIdRaw = modelId;
      }
      state.model = { providerID: "gemini", id: base, ...(level ? { variant: level } : {}) };
      this.emitSession(state, this.now(), { notify: false });
      return;
    }
    if (requestedBase && state.model?.id !== base) {
      await this.request(server, "session/set_model", { sessionId: state.threadId, modelId: base }, 30_000).catch((error) => {
        throw new Error(`Could not switch Gemini model to ${base}: ${geminiErrorMessage(error)}`);
      });
      state.currentModelIdRaw = base;
      state.model = { providerID: "gemini", id: base };
    }
    if (wantEffort) {
      const offered = optionValues(state.configOptions, "thought_level");
      const level = clampEffort(offered.length ? offered : ACP_EFFORTS, wantEffort);
      if (level) {
        try {
          const result = await this.request(server, "session/set_config_option", {
            sessionId: state.threadId,
            configId: "thought_level",
            value: level,
          }, 20_000);
          const resultObj = asObj(result);
          if (resultObj?.configOptions !== undefined) state.configOptions = normalizeConfigOptions(resultObj.configOptions);
          if (state.model) state.model = { ...state.model, variant: level };
        } catch (error) {
          const e = rpcErrorOf(error);
          if (e?.code === -32602) this.log(`thought_level ${level} rejected for ${base}: ${errorMessageOf(error)}`);
          else throw error;
        }
      }
    }
    this.emitSession(state, this.now(), { notify: false });
  }

  private mcpUrlFor(projectName: string, threadId: string): string {
    // The port is resolved synchronously once the server is listening; ensureMcpServer is awaited
    // before any session is created.
    for (const [token, route] of this.mcpRoutes) {
      if (route.projectName === projectName && route.threadId === threadId) {
        return `http://127.0.0.1:${this.mcpPort}/mcp/${token}`;
      }
    }
    const token = randomUUID().replace(/-/g, "");
    this.mcpRoutes.set(token, { projectName, threadId });
    return `http://127.0.0.1:${this.mcpPort}/mcp/${token}`;
  }

  private async ensureMcpServer(): Promise<number> {
    if (this.mcpPort !== undefined) return this.mcpPort;
    if (this.mcpListening) return this.mcpListening;
    this.mcpListening = new Promise<number>((resolve, reject) => {
      const server = createServer((req, res) => {
        void this.handleMcpHttp(req, res).catch((error) => {
          this.log(`MCP HTTP error: ${errorMessageOf(error)}`);
          if (!res.headersSent) {
            res.statusCode = 500;
            res.setHeader("content-type", "application/json");
            res.end(JSON.stringify({ jsonrpc: "2.0", id: null, error: { code: -32603, message: errorMessageOf(error) } }));
          } else {
            try { res.end(); } catch { /* already closed */ }
          }
        });
      });
      server.once("error", (error) => {
        this.mcpListening = undefined;
        reject(error);
      });
      server.listen(0, "127.0.0.1", () => {
        const address = server.address();
        if (typeof address === "object" && address) {
          this.mcpServer = server;
          this.mcpPort = address.port;
          server.unref?.();
          resolve(address.port);
        } else {
          reject(new Error("Could not bind the Gemini delegation MCP server."));
        }
      });
    });
    return this.mcpListening;
  }

  private async refreshMcpRoute(projectName: string, previousThreadId: string | undefined, newThreadId: string): Promise<void> {
    if (previousThreadId && previousThreadId !== newThreadId) {
      for (const route of this.mcpRoutes.values()) {
        if (route.projectName === projectName && route.threadId === previousThreadId) route.threadId = newThreadId;
      }
    }
    this.mcpUrlFor(projectName, newThreadId);
  }

  private mcpServerEntry(projectName: string, threadId: string): Record<string, unknown> {
    const url = this.mcpUrlFor(projectName, threadId);
    // Use the ACP stdio transport rather than HTTP: all agents must support stdio, and agy acp
    // 1.6.4 regressed HTTP MCP servers passed via session/new. The stdio bridge forwards JSON-RPC
    // lines to the in-process loopback HTTP handler above.
    return {
      name: MCP_SERVER_NAME,
      command: process.execPath,
      args: ["-e", mcpBridgeSource(url)],
      env: [{ name: "ELECTRON_RUN_AS_NODE", value: "1" }],
      timeoutSeconds: -1,
    };
  }

  async ensureThread(
    projectName: string,
    cwd: string,
    existingThreadId?: string,
    title?: string,
    model?: string,
    effort?: string,
  ): Promise<{ id: string; title?: string }> {
    await this.ensureMcpServer();
    const server = await this.ensureServer(projectName, cwd);
    if (existingThreadId) {
      const state = this.ensureThreadState(projectName, existingThreadId, cwd);
      if (title && title !== "New session" && !state.title) state.title = title;
      if (!state.loaded) {
        await this.attachExistingSession(server, state);
      } else if (!server.sessions.has(existingThreadId)) {
        await this.attachExistingSession(server, state);
      }
      const config = this.projectConfigs.get(projectName) ?? {};
      await this.applyModelEffort(server, state, model, effort);
      if (config.mode) await this.applyMode(server, state, config.mode);
      return { id: existingThreadId, ...(state.title ? { title: state.title } : title ? { title } : {}) };
    }
    const created = await this.createNewSession(server, projectName, cwd, title);
    const state = this.ensureThreadState(projectName, created.id, cwd);
    const config = this.projectConfigs.get(projectName) ?? {};
    await this.applyModelEffort(server, state, model, effort);
    if (config.mode) await this.applyMode(server, state, config.mode);
    return { id: created.id, ...(state.title ? { title: state.title } : {}) };
  }

  private async createNewSession(server: GeminiServer, projectName: string, cwd: string, title?: string): Promise<{ id: string; title?: string }> {
    const placeholderThreadId = `__new_${randomUUID()}`;
    const mcpServers = [this.mcpServerEntry(projectName, placeholderThreadId)];
    let result: unknown;
    try {
      result = await this.request(server, "session/new", { cwd, mcpServers }, 60_000);
    } catch (error) {
      throw new Error(`Antigravity could not create a session: ${geminiErrorMessage(error)}`);
    }
    const resultObj = asObj(result) ?? {};
    const id = str(resultObj.sessionId);
    if (!id) throw new Error("Antigravity did not return an ACP session id.");
    server.sessions.add(id);
    await this.refreshMcpRoute(projectName, placeholderThreadId, id);
    const state = this.ensureThreadState(projectName, id, cwd);
    if (title && title !== "New session") state.title = title;
    this.applySessionConfig(state, resultObj);
    state.loaded = true;
    state.historyLoaded = true;
    state.status = "idle";
    state.updatedAt = this.now();
    this.log(`session created project=${projectName} session=${id} model=${state.model?.id ?? "?"}${state.model?.variant ? `/${state.model.variant}` : ""}`);
    return { id, ...(state.title ? { title: state.title } : {}) };
  }

  private async attachExistingSession(server: GeminiServer, state: GeminiThreadState): Promise<void> {
    if (!state.cacheSeeded) {
      state.cacheSeeded = true;
      const cached = await this.cache?.load(this.cacheKey(state.projectName, state.threadId)).catch(() => undefined);
      if (cached) this.seedFromCache(state, cached);
    }
    const hasLocalMessages = state.messages.size > 0;
    if (hasLocalMessages) {
      const result = await this.request(server, "session/resume", {
        sessionId: state.threadId,
        cwd: state.cwd,
        mcpServers: [this.mcpServerEntry(state.projectName, state.threadId)],
      }, 60_000).catch((error) => {
        throw new Error(geminiErrorMessage(error));
      });
      server.sessions.add(state.threadId);
      this.applySessionConfig(state, result);
      state.loaded = true;
      state.historyLoaded = true;
      await this.refreshMcpRoute(state.projectName, undefined, state.threadId);
      return;
    }
    // No cache/local history: load the conversation so the transcript is replayed into state.
    state.loadingHistory = true;
    state.replayMessageCounter = 0;
    state.replayUserMessages.clear();
    try {
      const result = await this.request(server, "session/load", {
        sessionId: state.threadId,
        cwd: state.cwd,
        mcpServers: [this.mcpServerEntry(state.projectName, state.threadId)],
      }, 60_000);
      server.sessions.add(state.threadId);
      this.applySessionConfig(state, result);
      state.loaded = true;
      state.historyLoaded = true;
      if (state.messages.size) state.status = "completed";
      await this.refreshMcpRoute(state.projectName, undefined, state.threadId);
    } catch (error) {
      if (isMissingGeminiSessionError(error)) throw error;
      // Older CLI builds may not support session/load: resume without replay and keep whatever
      // history we have (possibly just the cache seeded above).
      this.log(`session/load failed session=${state.threadId}: ${errorMessageOf(error)}; trying resume`);
      const result = await this.request(server, "session/resume", {
        sessionId: state.threadId,
        cwd: state.cwd,
        mcpServers: [this.mcpServerEntry(state.projectName, state.threadId)],
      }, 60_000).catch((resumeError) => {
        throw new Error(geminiErrorMessage(resumeError));
      });
      server.sessions.add(state.threadId);
      this.applySessionConfig(state, result);
      state.loaded = true;
      state.historyLoaded = true;
      await this.refreshMcpRoute(state.projectName, undefined, state.threadId);
    } finally {
      const now = this.now();
      for (const message of state.messages.values()) {
        if (message.status === "streaming" || message.status === "pending") {
          state.messages.set(message.id, { ...message, status: "completed", updatedAt: now });
        }
        for (const part of message.parts) {
          if (part.status === "streaming" || part.status === "running" || part.status === "pending") {
            this.emitPart(state, message, { ...part, status: part.kind === "text" || part.kind === "reasoning" ? "completed" : part.status, updatedAt: now });
          }
        }
      }
      state.activeAssistantMessageId = undefined;
      state.streamingMessageIds.clear();
      state.notices.clear();
      state.replayUserMessages.clear();
      state.loadingHistory = false;
    }
    this.log(`session loaded project=${state.projectName} session=${state.threadId} messages=${state.messages.size}`);
  }

  /** Recreate a conversation that disappeared from Antigravity behind the same local chat. */
  async recreateMissingSession(
    projectName: string,
    cwd: string,
    lostThreadId: string,
    title?: string,
    model?: string,
    effort?: string,
  ): Promise<{ id: string; title?: string; recoveredFrom: string }> {
    const oldKey = this.threadKey(projectName, lostThreadId);
    const oldState = this.threads.get(oldKey);
    const timer = this.cacheTimers.get(oldKey);
    if (timer) {
      clearTimeout(timer);
      this.cacheTimers.delete(oldKey);
    }
    const liveMessages = oldState && oldState.messages.size ? this.sortedMessages(oldState) : undefined;
    const oldTitle = oldState?.title;
    const oldModel = oldState?.model;
    const oldUpdatedAt = oldState?.updatedAt;
    const oldCache = this.cache
      ? await this.cache.load(this.cacheKey(projectName, lostThreadId)).catch(() => undefined)
      : undefined;
    this.threads.delete(oldKey);
    for (const key of [...this.pendingRequests.keys()]) {
      const pending = this.pendingRequests.get(key);
      if (pending?.serverKey === projectName && pending.sessionId === lostThreadId) this.pendingRequests.delete(key);
    }
    await this.ensureMcpServer();
    const server = await this.ensureServer(projectName, cwd);
    server.sessions.delete(lostThreadId);
    for (const route of this.mcpRoutes.values()) {
      if (route.projectName === projectName && route.threadId === lostThreadId) route.threadId = "";
    }
    const created = await this.createNewSession(server, projectName, cwd, title);
    const nextState = this.ensureThreadState(projectName, created.id, cwd);
    const config = this.projectConfigs.get(projectName) ?? {};
    await this.applyModelEffort(server, nextState, model, effort);
    if (config.mode) await this.applyMode(server, nextState, config.mode);
    const sourceMessages = liveMessages?.length ? liveMessages : oldCache?.messages ?? [];
    if (sourceMessages.length) {
      const carried = sourceMessages.map((message) => ({
        ...message,
        sessionId: created.id,
        parts: (message.parts ?? []).map((part) => ({ ...part, sessionId: created.id, messageId: message.id })),
      }));
      for (const message of carried) nextState.messages.set(message.id, message);
      nextState.preserveLocal = true;
      if (!nextState.title && (oldTitle || oldCache?.title)) nextState.title = oldTitle || oldCache?.title;
      if (!nextState.model && (oldModel || oldCache?.model)) nextState.model = oldModel || oldCache?.model;
      const updatedAt = Math.max(nextState.updatedAt ?? 0, oldUpdatedAt ?? 0, oldCache?.sessionUpdatedAt ?? 0);
      if (updatedAt > 0) nextState.updatedAt = updatedAt;
      if (oldCache) this.seedUsageFromCache(nextState, oldCache);
    }
    if (this.cache) {
      await this.cache.removeKey(this.cacheKey(projectName, lostThreadId)).catch(() => undefined);
      if (sourceMessages.length) {
        await this.saveCache(nextState).catch((error) => this.log(`cache migrate failed project=${projectName} from=${lostThreadId} to=${created.id}: ${errorMessageOf(error)}`));
      }
    }
    this.log(`session recreated project=${projectName} lostSession=${lostThreadId} newSession=${created.id} carriedMessages=${sourceMessages.length}`);
    return { ...created, recoveredFrom: lostThreadId };
  }

  async getSnapshot(projectName: string, cwd: string, threadId: string): Promise<ChatV2Snapshot> {
    await this.ensureThread(projectName, cwd, threadId);
    const state = this.threads.get(this.threadKey(projectName, threadId));
    if (!state) throw new Error("Gemini session state is missing.");
    if (!state.loaded) await this.attachExistingSession(this.servers.get(projectName)!, state);
    if (!state.historyLoaded) {
      // Best-effort refresh after a resume in an older build.
      const server = this.servers.get(projectName);
      if (server) {
        state.loadingHistory = true;
        try {
          const result = await this.request(server, "session/load", {
            sessionId: threadId,
            cwd,
            mcpServers: [this.mcpServerEntry(projectName, threadId)],
          }, 60_000);
          this.applySessionConfig(state, result);
          state.historyLoaded = true;
        } catch {
          state.historyLoaded = true;
        } finally {
          state.loadingHistory = false;
        }
      }
    }
    return this.emitSnapshot(state);
  }

  async cachedSnapshot(projectName: string, threadId: string): Promise<ChatV2Snapshot | undefined> {
    if (!threadId) return undefined;
    const state = this.threads.get(this.threadKey(projectName, threadId));
    if (state && state.messages.size) return this.snapshotFor(state);
    return this.loadCachedSnapshotEntity(projectName, threadId);
  }

  cachedSession(projectName: string, threadId: string): { messages: ChatV2Message[]; state: ChatV2SessionState } | undefined {
    const state = this.threads.get(this.threadKey(projectName, threadId));
    if (!state || !state.messages.size) return undefined;
    return { messages: this.sortedMessages(state), state: this.stateSnapshot(state) };
  }

  hasHistory(projectName: string, threadId: string): boolean {
    return Boolean(this.threads.get(this.threadKey(projectName, threadId))?.historyLoaded);
  }

  // ---------------------------------------------------------------------------------------
  // Prompting and live updates
  // ---------------------------------------------------------------------------------------

  async prompt(
    projectName: string,
    cwd: string,
    threadId: string,
    prompt: string,
    model?: string,
    effort?: string,
    mode?: string,
  ): Promise<{ userMessageId: string }> {
    const server = await this.ensureServer(projectName, cwd);
    if (!server.sessions.has(threadId)) {
      await this.ensureThread(projectName, cwd, threadId, undefined, model, effort);
    }
    const state = this.ensureThreadState(projectName, threadId, cwd);
    if (state.activePrompt) throw new Error("The agent is still working in this session. Wait for it to finish or stop it first.");
    await this.applyMode(server, state, mode ?? this.projectConfigs.get(projectName)?.mode);
    await this.applyModelEffort(server, state, model, effort);
    const config = this.projectConfigs.get(projectName) ?? {};
    if (!mode && config.mode) await this.applyMode(server, state, config.mode);
    const localEchoId = `msg_gemini_${randomUUID().replace(/-/g, "")}`;
    const createdAt = this.now();
    // Close the previous task before starting this one.
    const previousTask = state.ledger.currentTaskId ? state.ledger.tasks.get(state.ledger.currentTaskId) : undefined;
    if (previousTask) {
      previousTask.incremental = cloneUsage(previousTask.incremental);
      previousTask.finalOrchestrator = cloneUsage(previousTask.incremental);
      previousTask.closed = true;
      previousTask.rootDone = true;
      previousTask.completedAt ??= createdAt;
    }
    const task: GeminiTaskRecord = {
      id: localEchoId,
      prompt: prompt.slice(0, 500),
      startedAt: createdAt,
      order: state.ledger.taskOrder.length,
      incremental: emptyUsage(),
    };
    state.ledger.tasks.set(task.id, task);
    state.ledger.taskOrder.push(task.id);
    state.ledger.currentTaskId = task.id;
    state.activePrompt = { startedAt: createdAt, localEchoId, taskId: task.id, hadContent: false };
    state.status = "running";
    state.error = undefined;
    state.lastUsageReport = undefined;
    state.updatedAt = createdAt;
    this.emitMessage(state, {
      id: localEchoId,
      sessionId: threadId,
      role: "user",
      status: "pending",
      createdAt,
      updatedAt: createdAt,
      source: "prompt",
      parts: [{ id: `${localEchoId}:text:0`, messageId: localEchoId, sessionId: threadId, kind: "text", text: prompt, createdAt }],
    });
    this.emitSession(state, createdAt);
    let result: unknown;
    try {
      result = await this.request(server, "session/prompt", {
        sessionId: threadId,
        prompt: [{ type: "text", text: prompt }],
      }, 0).catch((error) => {
        throw new Error(geminiErrorMessage(error));
      });
    } catch (error) {
      // Roll back the optimistic row/task if the prompt never started.
      const active = state.activePrompt;
      state.activePrompt = undefined;
      if (active) {
        state.messages.delete(active.localEchoId);
        this.emit("event", { type: "message-remove", projectName, sessionId: threadId, messageId: active.localEchoId });
        if (!hasUsage(task.incremental)) {
          state.ledger.tasks.delete(task.id);
          state.ledger.taskOrder = state.ledger.taskOrder.filter((id) => id !== task.id);
          if (state.ledger.currentTaskId === task.id) state.ledger.currentTaskId = undefined;
        }
        state.status = previousTask ? (state.lastTurn?.outcome === "failed" ? "failed" : state.lastTurn?.outcome === "cancelled" ? "cancelled" : "completed") : "idle";
        state.error = errorMessageOf(error);
        this.emitSession(state, this.now());
      }
      throw error;
    }
    const active = state.activePrompt;
    if (!active) return { userMessageId: localEchoId };
    const response = asObj(result) ?? {};
    const stopReason = str(response.stopReason) ?? str(response.stop_reason) ?? "end_turn";
    this.applyPromptResponseUsage(state, response.usage);
    this.finishOpenMessages(state);
    this.finishActivePrompt(state, stopReason, response, active);
    return { userMessageId: localEchoId };
  }

  private finishOpenMessages(state: GeminiThreadState): void {
    for (const id of [...state.streamingMessageIds]) {
      this.finishAssistantMessage(state, id);
    }
    state.streamingMessageIds.clear();
    state.activeAssistantMessageId = undefined;
  }

  private finishActivePrompt(state: GeminiThreadState, stopReason: string, response: Json, active: GeminiActivePrompt): void {
    const now = this.now();
    const cancelled = stopReason === "cancelled" || active.cancelled;
    const failure = active.noticeError
      ?? (stopReason === "end_turn" || stopReason === "max_tokens" || stopReason === "max_tokens_turn"
        ? undefined
        : stopReason === "refusal"
          ? "Antigravity refused to complete the request."
          : stopReason === "max_turn_requests"
            ? "Antigravity stopped after reaching the maximum number of requests for this prompt."
            : stopReason === "cancelled"
              ? undefined
              : `Antigravity stopped the turn unexpectedly (stopReason: ${stopReason}).`);
    const emptyTurn = stopReason === "end_turn" && !active.hadContent && !failure;
    const outcome: ChatV2TurnOutcome = failure || emptyTurn
      ? "failed"
      : cancelled || stopReason === "cancelled"
        ? "cancelled"
        : "completed";
    const error = outcome === "failed" ? (failure ?? "Antigravity ended the turn without any reply content.") : undefined;
    const lastTurn: ChatV2TurnSummary = {
      startedAt: active.startedAt,
      endedAt: now,
      durationMs: Math.max(0, now - active.startedAt),
      outcome,
    };
    state.lastTurn = lastTurn;
    const task = state.ledger.tasks.get(active.taskId);
    if (task) {
      task.rootDone = true;
      task.completedAt = now;
      task.finalOrchestrator = cloneUsage(task.incremental);
      task.closed = true;
    }
    if (state.ledger.currentTaskId === active.taskId) state.ledger.currentTaskId = undefined;
    // User echo is complete even if the agent failed.
    const echo = state.messages.get(active.localEchoId);
    if (echo && echo.status === "pending") this.touchMessage(state, echo, "completed", now);
    // Mark lingering tool calls as settled after the turn ends.
    for (const message of state.messages.values()) {
      for (const part of message.parts) {
        if (part.kind !== "tool" || !part.toolName) continue;
        if (part.toolState === "pending" || part.toolState === "running") {
          const nextState = outcome === "completed" ? "completed" : "error";
          this.emitPart(state, message, {
            ...part,
            toolState: nextState,
            ...(nextState === "error" && !part.error ? { error: outcome === "cancelled" ? "Cancelled" : "Interrupted" } : {}),
            updatedAt: now,
          });
        }
      }
    }
    for (const request of state.pendingPermissions) {
      this.emit("event", { type: "permission-resolved", projectName: state.projectName, sessionId: state.threadId, requestId: request.id });
    }
    for (const request of state.pendingQuestions) {
      this.emit("event", { type: "question-resolved", projectName: state.projectName, sessionId: state.threadId, requestId: request.id });
    }
    for (const pending of state.pendingRequests.values()) {
      const server = this.servers.get(pending.serverKey);
      if (server) {
        if (pending.kind === "permission") this.respond(server, pending.rpcId, { outcome: { outcome: "cancelled" } });
        else this.respond(server, pending.rpcId, { action: "cancel" });
      }
      this.pendingRequests.delete(this.requestKey(pending.serverKey, pending.rpcId));
    }
    state.pendingPermissions = [];
    state.pendingQuestions = [];
    state.pendingRequests.clear();
    state.activePrompt = undefined;
    state.error = error;
    state.status = outcome === "completed" ? "completed" : outcome === "failed" ? "failed" : "cancelled";
    state.updatedAt = now;
    if (error) {
      const errorMessageId = `gemini_error_${randomUUID()}`;
      this.emitMessage(state, {
        id: errorMessageId,
        sessionId: state.threadId,
        role: "system",
        status: "completed",
        createdAt: now,
        updatedAt: now,
        parts: [{ id: `${errorMessageId}:error`, messageId: errorMessageId, sessionId: state.threadId, kind: "error", text: error, error, createdAt: now, updatedAt: now }],
      });
    }
    this.emitSession(state, now);
    void this.trackCacheSave(state).catch((error) => this.log(`cache save failed session=${state.threadId}: ${errorMessageOf(error)}`));
    const server = this.servers.get(state.projectName);
    if (server?.restartPending && !this.serverHasActiveTurn(state.projectName)) {
      this.log(`restarting server for changed launch settings project=${state.projectName}`);
      this.stopServer(server, "launch settings changed");
    }
    void response;
  }

  private applyPromptResponseUsage(state: GeminiThreadState, raw: unknown): void {
    if (raw === undefined || raw === null) return;
    const report = parseTurnUsageReport(raw);
    if (!report) return;
    this.applyTurnUsageReport(state, report);
  }

  private applyTurnUsageReport(state: GeminiThreadState, report: { input: number; output: number; read: number; write: number; reasoning: number }): void {
    const previous = state.lastUsageReport ?? { input: 0, output: 0, read: 0, write: 0, reasoning: 0 };
    const deltaReport = {
      input: Math.max(0, report.input - previous.input),
      output: Math.max(0, report.output - previous.output),
      read: Math.max(0, report.read - previous.read),
      write: Math.max(0, report.write - previous.write),
      reasoning: Math.max(0, report.reasoning - previous.reasoning),
    };
    const regressed = report.input < previous.input || report.output < previous.output || report.read < previous.read || report.write < previous.write || report.reasoning < previous.reasoning;
    const delta = regressed ? report : deltaReport;
    state.lastUsageReport = { ...report };
    if (!delta.input && !delta.output && !delta.read && !delta.write && !delta.reasoning) return;
    const usage = usageFromReport(delta);
    state.ledger.total = addUsage(state.ledger.total, usage);
    state.ledger.known = true;
    const task = state.ledger.currentTaskId ? state.ledger.tasks.get(state.ledger.currentTaskId) : undefined;
    if (task) {
      task.incremental = addUsage(task.incremental, usage);
      if (task.closed) task.finalOrchestrator = cloneUsage(task.incremental);
    }
    this.emitSession(state, this.now(), { usageOnly: true, notify: false });
  }

  private handleSessionUpdate(state: GeminiThreadState, update: Json): void {
    const kind = str(update.sessionUpdate) ?? "";
    const now = this.now();
    switch (kind) {
      case "user_message_chunk": {
        const text = str(asObj(update.content)?.text) ?? "";
        if (!text) return;
        const rawId = str(update.messageId) ?? `replay_user_${++state.replayMessageCounter}`;
        if (state.loadingHistory) {
          let entry = state.replayUserMessages.get(rawId);
          if (!entry) {
            const id = `acp_user_${rawId}`;
            entry = { id, text: "", createdAt: now };
            state.replayUserMessages.set(rawId, entry);
            this.emitMessage(state, {
              id,
              sessionId: state.threadId,
              role: "user",
              status: "streaming",
              createdAt: now,
              updatedAt: now,
              parts: [{ id: `${id}:text:0`, messageId: id, sessionId: state.threadId, kind: "text", text: "", createdAt: now, updatedAt: now }],
            });
          }
          entry.text += text;
          const message = state.messages.get(entry.id);
          if (message) {
            const part = message.parts[0];
            if (part) this.emitPart(state, message, { ...part, text: entry.text, updatedAt: now });
          }
          return;
        }
        const echo = state.activePrompt ? state.messages.get(state.activePrompt.localEchoId) : undefined;
        if (echo) {
          if (echo.status === "pending" || echo.status === "streaming") this.touchMessage(state, echo, "completed", now);
          return;
        }
        // A steering/user message echoed by an agent without a local echo: create it once.
        const id = `acp_user_${rawId}`;
        if (!state.messages.has(id)) {
          this.emitMessage(state, {
            id,
            sessionId: state.threadId,
            role: "user",
            status: "completed",
            createdAt: now,
            updatedAt: now,
            parts: [{ id: `${id}:text:0`, messageId: id, sessionId: state.threadId, kind: "text", text, createdAt: now, updatedAt: now }],
          });
        }
        return;
      }
      case "agent_message_chunk": {
        const text = str(asObj(update.content)?.text) ?? "";
        if (!text) return;
        this.applyAgentTextChunk(state, text, str(update.messageId), now);
        return;
      }
      case "agent_thought_chunk": {
        const text = str(asObj(update.content)?.text) ?? "";
        if (!text) return;
        this.applyThoughtChunk(state, text, str(update.messageId), now);
        return;
      }
      case "tool_call":
      case "tool_call_update": {
        this.applyToolCallUpdate(state, update, now);
        return;
      }
      case "plan": {
        this.applyPlanUpdate(state, update, now);
        return;
      }
      case "available_commands_update": {
        state.availableCommands = arr(update.availableCommands)
          .map((item) => str(asObj(item)?.name) ?? str(item))
          .filter((item): item is string => Boolean(item));
        return;
      }
      case "current_mode_update": {
        const mode = str(update.currentModeId) ?? str(update.modeId) ?? str(update.mode);
        if (mode) {
          state.currentModeId = mode;
          const modesObj = asObj(state.modes);
          if (modesObj) state.modes = { ...modesObj, currentModeId: mode };
          const modeOption = configOption(state, "mode");
          if (modeOption) modeOption.currentValue = mode;
          this.emitSession(state, now, { notify: false });
        }
        return;
      }
      case "config_option_update": {
        if (update.configOptions !== undefined) {
          state.configOptions = normalizeConfigOptions(update.configOptions);
          this.applySessionConfig(state, { configOptions: update.configOptions });
          this.emitSession(state, now, { notify: false });
        }
        return;
      }
      case "session_info_update": {
        const title = str(update.title) ?? str(update.name);
        if (title) state.title = title;
        const updatedAt = timestampMs(update.updatedAt) ?? timestampMs(update.updated_at) ?? now;
        state.updatedAt = Math.max(state.updatedAt ?? 0, updatedAt);
        this.emitSession(state, updatedAt, { notify: false });
        return;
      }
      case "usage_update": {
        this.applyUsageUpdate(state, update, now);
        return;
      }
      case "compaction_update": {
        this.applyCompactionUpdate(state, update, now);
        return;
      }
      case "compaction_summary_chunk": {
        // Summary content is optional; track the system row if a future CLI sends it.
        return;
      }
      default:
        return;
    }
  }

  private openAssistantMessage(state: GeminiThreadState, rawId: string | undefined, now: number): ChatV2Message {
    let id: string;
    if (rawId) {
      id = `acp_msg_${rawId}`;
      const existing = state.messages.get(id);
      if (existing) {
        if (existing.status !== "streaming") {
          this.touchMessage(state, existing, "streaming", now);
        }
        state.streamingMessageIds.add(id);
        state.activeAssistantMessageId = id;
        return state.messages.get(id)!;
      }
    } else if (state.activeAssistantMessageId) {
      const existing = state.messages.get(state.activeAssistantMessageId);
      if (existing && existing.status === "streaming") return existing;
      id = `acp_msg_${state.threadId}_${++state.turnCounter}`;
    } else {
      id = `acp_msg_${state.threadId}_${++state.turnCounter}`;
    }
    // Finish a previous streaming message when a new logical message starts.
    if (state.activeAssistantMessageId && state.activeAssistantMessageId !== id) {
      this.finishAssistantMessage(state, state.activeAssistantMessageId);
    }
    const message: ChatV2Message = {
      id,
      sessionId: state.threadId,
      role: "assistant",
      status: "streaming",
      createdAt: now,
      updatedAt: now,
      parts: [],
    };
    state.streamingMessageIds.add(id);
    state.activeAssistantMessageId = id;
    this.emitMessage(state, message);
    return message;
  }

  private applyAgentTextChunk(state: GeminiThreadState, text: string, rawId: string | undefined, now: number): void {
    const message = this.openAssistantMessage(state, rawId, now);
    if (state.loadingHistory) {
      const partId = `${message.id}:text:0`;
      const existing = message.parts.find((part) => part.id === partId);
      this.emitPart(state, message, {
        id: partId,
        messageId: message.id,
        sessionId: state.threadId,
        kind: "text",
        text: `${existing?.text ?? ""}${text}`,
        status: "streaming",
        createdAt: existing?.createdAt ?? now,
        updatedAt: now,
      });
      return;
    }
    let stream = state.notices.get(message.id);
    if (!stream) {
      stream = createNoticeStream();
      state.notices.set(message.id, stream);
    }
    const result = pushNotice(stream, text);
    if (result.error) {
      if (state.activePrompt) state.activePrompt.noticeError = result.error;
      this.noticeFailure(state, result.error);
    }
    if (result.text) {
      if (state.activePrompt) state.activePrompt.hadContent = true;
      const partId = `${message.id}:text:0`;
      const existing = message.parts.find((part) => part.id === partId);
      this.emitPart(state, message, {
        id: partId,
        messageId: message.id,
        sessionId: state.threadId,
        kind: "text",
        text: `${existing?.text ?? ""}${result.text}`,
        status: "streaming",
        createdAt: existing?.createdAt ?? now,
        updatedAt: now,
      });
    }
  }

  private noticeFailure(state: GeminiThreadState, error: string): void {
    this.log(`in-band Antigravity error session=${state.threadId}: ${error}`);
    const server = this.servers.get(state.projectName);
    if (server && state.activePrompt) {
      this.notify(server, "session/cancel", { sessionId: state.threadId });
    }
  }

  private applyThoughtChunk(state: GeminiThreadState, text: string, rawId: string | undefined, now: number): void {
    const message = this.openAssistantMessage(state, rawId, now);
    const partId = `${message.id}:reasoning:0`;
    const existing = message.parts.find((part) => part.id === partId);
    this.emitPart(state, message, {
      id: partId,
      messageId: message.id,
      sessionId: state.threadId,
      kind: "reasoning",
      text: `${existing?.text ?? ""}${text}`,
      status: "streaming",
      createdAt: existing?.createdAt ?? now,
      updatedAt: now,
    });
  }

  private finishAssistantMessage(state: GeminiThreadState, messageId: string, status: ChatV2MessageStatus = "completed"): void {
    const message = state.messages.get(messageId);
    if (!message) return;
    const stream = state.notices.get(messageId);
    if (stream) {
      state.notices.delete(messageId);
      const result = finishNotice(stream);
      if (result.error) {
        if (state.activePrompt) state.activePrompt.noticeError = result.error;
        this.noticeFailure(state, result.error);
      }
      if (result.text) {
        const partId = `${messageId}:text:0`;
        const existing = message.parts.find((part) => part.id === partId);
        this.emitPart(state, message, {
          id: partId,
          messageId,
          sessionId: state.threadId,
          kind: "text",
          text: `${existing?.text ?? ""}${result.text}`,
          status: status === "completed" ? "completed" : "error",
          createdAt: existing?.createdAt ?? this.now(),
          updatedAt: this.now(),
        });
      }
    }
    for (const part of message.parts) {
      if (part.status === "streaming") {
        this.emitPart(state, message, { ...part, status, updatedAt: this.now() });
      }
    }
    const next = state.messages.get(messageId);
    if (next) this.touchMessage(state, next, status);
    state.streamingMessageIds.delete(messageId);
    if (state.activeAssistantMessageId === messageId) state.activeAssistantMessageId = undefined;
  }

  private finishActiveAssistantMessage(state: GeminiThreadState): void {
    if (state.activeAssistantMessageId) this.finishAssistantMessage(state, state.activeAssistantMessageId);
  }

  private applyToolCallUpdate(state: GeminiThreadState, update: Json, now: number): void {
    const toolCallId = str(update.toolCallId) ?? str(update.tool_call_id);
    if (!toolCallId) return;
    const isUpdate = str(update.sessionUpdate) === "tool_call_update";
    let ref = state.toolRefs.get(toolCallId);
    let message = ref ? state.messages.get(ref.messageId) : undefined;
    let existingPart = message ? message.parts.find((part) => part.id === ref!.partId) : undefined;
    if (!message || !existingPart) {
      // ACP can deliver the MCP dispatcher tool_call after the MCP request has already started
      // (and even after it completed). Adopt the synthetic delegation card created by
      // claimDelegationCall instead of rendering a duplicate card for the same call.
      const preName = str(update.name);
      const preArgs = update.rawInput ?? update.args ?? update.arguments;
      if (delegationFromToolCall(preName, preArgs)) {
        for (const candidate of state.messages.values()) {
          for (const candidatePart of candidate.parts) {
            const candidateMeta = asObj(candidatePart.metadata);
            if (candidatePart.kind !== "tool" || candidateMeta?.syntheticDelegation !== true) continue;
            if (candidateMeta.syntheticTaken === true) continue;
            ref = { messageId: candidate.id, partId: candidatePart.id };
            message = candidate;
            existingPart = candidatePart;
            candidateMeta.syntheticTaken = true;
            candidatePart.metadata = candidateMeta;
            state.toolRefs.set(toolCallId, ref);
            break;
          }
          if (existingPart) break;
        }
      }
    }
    if (!message || !existingPart) {
      const messageId = `acp_tool_${toolCallId}`;
      message = state.messages.get(messageId) ?? {
        id: messageId,
        sessionId: state.threadId,
        role: "assistant",
        status: "streaming",
        createdAt: now,
        updatedAt: now,
        parts: [],
      };
      const partId = `${messageId}:tool`;
      existingPart = message.parts.find((part) => part.id === partId);
      ref = { messageId, partId, rawName: existingPart?.metadata?.rawName as string | undefined };
      state.toolRefs.set(toolCallId, ref);
      if (!existingPart) {
        existingPart = {
          id: partId,
          messageId,
          sessionId: state.threadId,
          kind: "tool",
          toolName: "tool",
          toolState: "pending",
          createdAt: now,
          updatedAt: now,
          metadata: {},
        };
        this.emitMessage(state, message);
      }
    }
    if (!ref) ref = { messageId: message.id, partId: existingPart.id };
    const toolRef = ref;
    const metadata = { ...(asObj(existingPart.metadata) ?? {}) };
    const rawName = str(update.name) ?? toolRef.rawName ?? (typeof metadata.rawName === "string" ? metadata.rawName : undefined);
    if (rawName) {
      toolRef.rawName = rawName;
      metadata.rawName = rawName;
    }
    const rawArgs = update.rawInput ?? update.args ?? update.arguments ?? metadata.rawInput;
    if (rawArgs !== undefined) metadata.rawInput = rawArgs;
    const argsObj = asObj(rawArgs) ?? {};
    const unwrappedArgs = rawName ? unwrapToolArguments(rawName, rawArgs).args : argsObj;
    const delegation = delegationFromToolCall(rawName, rawArgs);
    const statusRaw = str(update.status);
    const toolState = toolStateFromAcp(statusRaw, isUpdate ? existingPart.toolState ?? "running" : "pending");
    const title = str(update.title);
    if (title) metadata.title = title;
    const kind = str(update.kind);
    if (kind) metadata.kind = kind;
    if (Array.isArray(update.locations)) metadata.locations = update.locations;
    const toolName = delegation
      ? delegation.tool
      : mapToolName(rawName, unwrappedArgs);
    if (delegation) {
      metadata.delegation = true;
      metadata.delegateBackend = delegation.tool;
      metadata.callerBackend = "gemini";
      metadata.delegationTool = delegation.innerName;
      metadata.context = delegation.context;
      metadata.prompt = short(delegation.prompt, 12_000);
      if (!metadata.delegationCallId) metadata.delegationCallId = toolCallId;
    }
    const input = toolCallInputText(update, unwrappedArgs, delegation) ?? existingPart.input;
    const outputFromUpdate = toolOutputFromUpdate(update);
    const output = outputFromUpdate ?? existingPart.output;
    const errorText = str(update.error) ?? (toolState === "error" ? (outputFromUpdate ?? existingPart.error ?? "Tool failed") : existingPart.error);
    const toolPart: ChatV2Part = {
      ...existingPart,
      id: toolRef.partId,
      messageId: toolRef.messageId,
      sessionId: state.threadId,
      kind: "tool",
      toolName,
      toolState,
      ...(statusRaw ? { status: statusRaw } : {}),
      ...(input ? { input } : {}),
      ...(output ? { output } : {}),
      ...(errorText ? { error: errorText } : {}),
      metadata,
      createdAt: existingPart.createdAt ?? now,
      updatedAt: now,
    };
    this.touchMessage(state, message, toolState === "pending" || toolState === "running" ? "streaming" : toolState === "error" ? "error" : "completed", now);
    if (state.activePrompt) state.activePrompt.hadContent = true;
    this.emitPart(state, message, toolPart);
    // File diffs reported in the tool content appear as patch parts in the same message.
    const diffs = diffBlocksFromUpdate(update);
    if (diffs.length) {
      const existingMessage = state.messages.get(message.id) ?? message;
      const patchParts: ChatV2Part[] = diffs.map((diff, index) => {
        const partId = `${message.id}:patch:${index}`;
        const oldPart = existingMessage.parts.find((part) => part.id === partId);
        const text = [diff.path, diff.oldText !== undefined || diff.newText !== undefined ? `- ${diff.oldText ?? ""}\n+ ${diff.newText ?? ""}`.slice(0, 20_000) : ""].filter(Boolean).join("\n");
        return {
          id: partId,
          messageId: message.id,
          sessionId: state.threadId,
          kind: "patch",
          text,
          status: toolState === "error" ? "error" : "completed",
          createdAt: oldPart?.createdAt ?? now,
          updatedAt: now,
        };
      });
      const current = state.messages.get(message.id) ?? message;
      const withoutOldPatches = current.parts.filter((part) => !part.id.startsWith(`${message.id}:patch:`));
      const nextMessage: ChatV2Message = { ...current, parts: [...withoutOldPatches, ...patchParts], updatedAt: now };
      state.messages.set(nextMessage.id, nextMessage);
      if (!state.loadingHistory) {
        this.emit("event", { type: "message-upsert", projectName: state.projectName, sessionId: state.threadId, message: nextMessage });
      }
    }
  }

  private applyPlanUpdate(state: GeminiThreadState, update: Json, now: number): void {
    const entries = arr(update.entries).map(asObj).filter((item): item is Json => Boolean(item));
    if (!entries.length) return;
    const text = entries.map((entry) => {
      const status = str(entry.status) ?? "pending";
      const content = str(entry.content) ?? "";
      return `[${status}] ${content}`;
    }).join("\n");
    if (!text.trim()) return;
    const messageId = `gemini_plan_${state.threadId}`;
    const existing = state.messages.get(messageId);
    const message: ChatV2Message = existing ?? {
      id: messageId,
      sessionId: state.threadId,
      role: "system",
      status: "completed",
      createdAt: now,
      updatedAt: now,
      parts: [],
    };
    if (!existing) this.emitMessage(state, message);
    const part: ChatV2Part = {
      id: `${messageId}:status`,
      messageId,
      sessionId: state.threadId,
      kind: "status",
      text,
      status: "completed",
      createdAt: existing?.createdAt ?? now,
      updatedAt: now,
    };
    this.emitPart(state, message, part);
    this.touchMessage(state, state.messages.get(messageId) ?? message, "completed", now);
  }

  private applyUsageUpdate(state: GeminiThreadState, update: Json, now: number): void {
    const meta = asObj(update._meta);
    const anti = asObj(meta?.antigravity);
    const turnUsage = anti?.turnUsage;
    if (turnUsage !== undefined) {
      const report = parseTurnUsageReport(turnUsage);
      if (report) this.applyTurnUsageReport(state, report);
    }
    const used = num(update.used);
    const size = num(update.size);
    if (used !== undefined || size !== undefined) {
      const previousUsed = state.usedContextBefore ?? state.contextUsage?.used;
      const limit = size && size > 0 ? size : state.contextUsage?.limit ?? state.ledger.contextWindow ?? 0;
      const nextUsed = used !== undefined ? Math.max(0, used) : (state.contextUsage?.used ?? 0);
      if (limit > 0) {
        state.ledger.contextWindow = limit;
        let compactionCount = state.ledger.compactionCount;
        const suppressDrop = state.suppressDropOnce === true;
        if (suppressDrop) state.suppressDropOnce = false;
        // Antigravity's automatic compaction is silent on ACP: detect the large context drop
        // between model calls and surface it as a compaction marker.
        if (!suppressDrop && previousUsed !== undefined && previousUsed - nextUsed > 10_000 && nextUsed < previousUsed * 0.55) {
          compactionCount = (compactionCount ?? 0) + 1;
          state.ledger.compactionCount = compactionCount;
          this.appendCompactionMarker(state, "Context compacted automatically", now);
        }
        const compactionTrigger = parseCompactionTrigger(this.projectConfigs.get(state.projectName)?.autoCompact, limit);
        const nextContext: ChatV2ContextUsage = {
          used: nextUsed,
          limit,
          ...(compactionTrigger !== undefined ? { compactionTrigger } : {}),
          ...(compactionCount ? { compactionCount } : {}),
        };
        if (!state.contextUsage
          || state.contextUsage.used !== nextContext.used
          || state.contextUsage.limit !== nextContext.limit
          || (state.contextUsage.compactionCount ?? 0) !== (nextContext.compactionCount ?? 0)
          || state.contextUsage.compacted) {
          state.contextUsage = nextContext;
          state.usedContextBefore = nextUsed;
          this.emitSession(state, now, { usageOnly: true, notify: false });
        }
      }
    }
  }

  private appendCompactionMarker(state: GeminiThreadState, text: string, now: number): void {
    const id = `gemini_compaction_${randomUUID()}`;
    const message: ChatV2Message = {
      id,
      sessionId: state.threadId,
      role: "system",
      status: "completed",
      createdAt: now,
      updatedAt: now,
      parts: [{ id: `${id}:status`, messageId: id, sessionId: state.threadId, kind: "status", text, status: "completed", createdAt: now, updatedAt: now }],
    };
    this.emitMessage(state, message);
    if (state.contextUsage) {
      state.contextUsage = {
        ...state.contextUsage,
        ...(state.ledger.compactionCount ? { compactionCount: state.ledger.compactionCount } : {}),
      };
    }
  }

  private applyCompactionUpdate(state: GeminiThreadState, update: Json, now: number): void {
    const compactionId = str(update.compactionId) ?? str(update.compaction_id) ?? randomUUID();
    const status = normalizeEnumKey(str(update.status) ?? "inprogress");
    const messageId = `gemini_compaction_${compactionId}`;
    const text = status === "completed"
      ? "Conversation compacted"
      : status === "failed"
        ? `Compaction failed${str(update.error) ? `: ${str(update.error)}` : ""}`
        : status === "cancelled"
          ? "Compaction cancelled"
          : "Compacting conversation…";
    const existing = state.messages.get(messageId);
    const message: ChatV2Message = existing ?? {
      id: messageId,
      sessionId: state.threadId,
      role: "system",
      status: status === "inprogress" ? "streaming" : "completed",
      createdAt: now,
      updatedAt: now,
      parts: [],
    };
    if (!existing) this.emitMessage(state, message);
    this.emitPart(state, message, {
      id: `${messageId}:status`,
      messageId,
      sessionId: state.threadId,
      kind: "status",
      text,
      status: status === "inprogress" ? "running" : status === "failed" ? "error" : "completed",
      createdAt: existing?.createdAt ?? now,
      updatedAt: now,
    });
    this.touchMessage(state, state.messages.get(messageId) ?? message, status === "inprogress" ? "streaming" : "completed", now);
    if (status === "completed") {
      state.ledger.compactionCount = (state.ledger.compactionCount ?? 0) + 1;
      if (state.contextUsage) {
        state.contextUsage = { ...state.contextUsage, compactionCount: state.ledger.compactionCount, compacted: true };
      }
      this.emitSession(state, now, { usageOnly: true, notify: false });
    }
  }

  async compact(projectName: string, threadId: string): Promise<void> {
    const knownCwd = this.threads.get(this.threadKey(projectName, threadId))?.cwd ?? process.cwd();
    await this.ensureThread(projectName, knownCwd, threadId);
    const server = await this.ensureServer(projectName, knownCwd);
    const state = this.ensureThreadState(projectName, threadId, server.cwd);
    if (state.activePrompt || state.compacting) throw new Error("The agent is still working in this session. Wait for it to finish or stop it first.");
    const previousStatus = state.status;
    const now = this.now();
    const messageId = `gemini_compact_${randomUUID()}`;
    state.compacting = true;
    state.status = "running";
    state.error = undefined;
    state.lastUsageReport = undefined;
    this.emitMessage(state, {
      id: messageId,
      sessionId: threadId,
      role: "system",
      status: "streaming",
      createdAt: now,
      updatedAt: now,
      parts: [{ id: `${messageId}:status`, messageId, sessionId: threadId, kind: "status", text: "Compacting conversation…", status: "running", createdAt: now, updatedAt: now }],
    });
    this.emitSession(state, now, { notify: false });
    try {
      const result = await this.request(server, "session/prompt", {
        sessionId: threadId,
        prompt: [{ type: "text", text: "/compact" }],
      }, 0);
      this.applyPromptResponseUsage(state, asObj(result)?.usage);
      const updatedAt = this.now();
      const message = state.messages.get(messageId);
      if (message) {
        this.emitPart(state, message, {
          id: `${messageId}:status`,
          messageId,
          sessionId: threadId,
          kind: "status",
          text: "Conversation compacted",
          status: "completed",
          createdAt: now,
          updatedAt,
        });
        this.touchMessage(state, message, "completed", updatedAt);
      }
      state.ledger.compactionCount = (state.ledger.compactionCount ?? 0) + 1;
      state.suppressDropOnce = true;
      if (state.contextUsage) {
        state.contextUsage = { ...state.contextUsage, compactionCount: state.ledger.compactionCount, compacted: true };
      }
      state.status = "completed";
      state.updatedAt = updatedAt;
      this.emitSession(state, updatedAt, { notify: false });
      void this.trackCacheSave(state).catch((error) => this.log(`cache save failed session=${threadId}: ${errorMessageOf(error)}`));
    } catch (error) {
      const updatedAt = this.now();
      const message = state.messages.get(messageId);
      if (message) {
        this.emitPart(state, message, {
          id: `${messageId}:status`,
          messageId,
          sessionId: threadId,
          kind: "status",
          text: `Compaction failed: ${errorMessageOf(error)}`,
          status: "error",
          createdAt: now,
          updatedAt,
        });
        this.touchMessage(state, message, "error", updatedAt);
      }
      state.status = previousStatus;
      state.error = errorMessageOf(error);
      this.emitSession(state, updatedAt, { notify: false });
      throw error;
    } finally {
      state.compacting = false;
    }
  }

  async interrupt(projectName: string, _cwd: string, threadId: string): Promise<void> {
    const server = this.servers.get(projectName);
    if (!server) return;
    const state = this.threads.get(this.threadKey(projectName, threadId));
    if (state?.activePrompt) state.activePrompt.cancelled = true;
    if (state) {
      for (const pending of [...state.pendingRequests.values()]) {
        if (pending.kind === "permission") this.respond(server, pending.rpcId, { outcome: { outcome: "cancelled" } });
        else this.respond(server, pending.rpcId, { action: "cancel" });
        this.clearPendingRequest(pending);
      }
    }
    this.opts.onDelegateCancelled?.(projectName, threadId, "Gemini turn interrupted.");
    this.notify(server, "session/cancel", { sessionId: threadId });
  }

  async deleteSession(projectName: string, threadId: string): Promise<void> {
    const server = this.servers.get(projectName);
    const state = this.threads.get(this.threadKey(projectName, threadId));
    if (state?.activePrompt) {
      await this.interrupt(projectName, state.cwd, threadId).catch(() => undefined);
    }
    if (server) {
      if (server.sessions.has(threadId)) {
        await this.request(server, "session/close", { sessionId: threadId }, 10_000).catch(() => undefined);
        server.sessions.delete(threadId);
      }
      await this.request(server, "session/delete", { sessionId: threadId }, 10_000).catch(() => undefined);
    }
    const key = this.threadKey(projectName, threadId);
    const timer = this.cacheTimers.get(key);
    if (timer) {
      clearTimeout(timer);
      this.cacheTimers.delete(key);
    }
    this.threads.delete(key);
    this.cachedUsagePromises.delete(key);
    for (const [token, route] of [...this.mcpRoutes.entries()]) {
      if (route.projectName === projectName && route.threadId === threadId) this.mcpRoutes.delete(token);
    }
    if (this.cache) await this.cache.removeKey(this.cacheKey(projectName, threadId)).catch(() => undefined);
  }

  // ---------------------------------------------------------------------------------------
  // Models and auth info
  // ---------------------------------------------------------------------------------------

  private runCli(args: string[], cwd: string, timeoutMs = 15_000): Promise<{ code: number | null; stdout: string; stderr: string }> {
    return new Promise((resolve, reject) => {
      let child: ChildProcessWithoutNullStreams;
      void this.spawnAgyProcess(args, cwd, "").then((spawned) => {
        child = spawned;
        let stdout = "";
        let stderr = "";
        let settled = false;
        const timer = setTimeout(() => {
          if (settled) return;
          settled = true;
          try { child.kill(); } catch { /* gone */ }
          reject(new Error(`agy ${args.join(" ")} timed out after ${Math.round(timeoutMs / 1000)}s`));
        }, timeoutMs);
        timer.unref?.();
        child.stdout.on("data", (chunk: Buffer) => { stdout += chunk.toString(); });
        child.stderr.on("data", (chunk: Buffer) => { stderr += chunk.toString(); });
        child.once("error", (error) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          reject(error);
        });
        child.once("close", (code) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          resolve({ code, stdout, stderr });
        });
      }, reject);
    });
  }

  private async probeModels(projectName: string, cwd: string): Promise<ModelCatalogEntry[]> {
    try {
      // Use the project's configured executable/env, but the models listing does not need a
      // project config map entry; pass the project only when it exists.
      const result = await this.runCli(["models"], cwd);
      if (result.code !== 0) throw new Error((result.stderr || result.stdout).trim() || `agy models exited with code ${result.code}`);
      return this.parseModelList(result.stdout);
    } catch (error) {
      this.log(`model probe failed: ${errorMessageOf(error)}`);
      return [...this.modelCatalog.values()];
    }
  }

  parseModelList(output: string): ModelCatalogEntry[] {
    const families = new Map<string, { displayName?: string; variants: string[] }>();
    for (const rawLine of output.split(/\r?\n/)) {
      const line = rawLine.replace(/\x1b\[[0-9;]*[A-Za-z]/g, "").trim();
      if (!line) continue;
      if (!line.includes("\t") && /^(?:available|models|usage|warning|error|note)\b/i.test(line)) continue;
      const tab = line.indexOf("\t");
      let id: string;
      let name: string;
      if (tab >= 0) {
        id = line.slice(0, tab).trim();
        name = line.slice(tab + 1).trim();
      } else {
        const spaced = /^(\S+)\s{2,}(.+)$/.exec(line);
        if (spaced) {
          id = spaced[1]!;
          name = spaced[2]!.trim();
        } else {
          const first = line.split(/\s+/)[0] ?? "";
          id = first;
          name = line.slice(first.length).trim();
        }
      }
      if (!id || !/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(id)) continue;
      const split = splitVariant(id);
      if (split) {
        let family = families.get(split.base);
        if (!family) {
          family = { variants: [] };
          families.set(split.base, family);
        }
        if (!family.displayName && name) {
          family.displayName = name.replace(/\s*\((?:None|Low|Medium|High|XHigh|Max)\)\s*$/i, "").trim() || name;
        }
        if (!family.variants.includes(split.level)) family.variants.push(split.level);
      } else {
        const existing = families.get(id);
        if (!existing) families.set(id, { ...(name ? { displayName: name } : {}), variants: [] });
        else if (!existing.displayName && name) existing.displayName = name;
      }
    }
    const effortLabels: Record<string, string> = { low: "Low", medium: "Medium", high: "High", xhigh: "Extra high", max: "Max" };
    const entries: ModelCatalogEntry[] = [];
    let defaultMarked = false;
    for (const [id, family] of families) {
      const variants = EFFORT_ORDER.filter((level) => family.variants.includes(level));
      const defaultVariant = variants.includes("high") ? "high" : variants.includes("medium") ? "medium" : variants[0];
      const isDefault = !defaultMarked && (id === "gemini-4-neon" || (entries.length === 0 && ![...families.keys()].includes("gemini-4-neon")));
      if (isDefault) defaultMarked = true;
      entries.push({
        id,
        variants,
        ...(defaultVariant ? { defaultVariant } : {}),
        variantDescriptions: Object.fromEntries(variants.map((level) => [level, effortLabels[level] ?? level])),
        ...(family.displayName ? { displayName: family.displayName } : {}),
        isDefault,
      });
    }
    // Put the default model first so the picker highlights it naturally.
    entries.sort((a, b) => Number(Boolean(b.isDefault)) - Number(Boolean(a.isDefault)));
    return entries;
  }

  async listModelCatalog(projectName: string, cwd: string): Promise<ModelCatalogEntry[]> {
    const entries = await this.probeModels(projectName, cwd);
    if (entries.length) this.modelCatalog = new Map(entries.map((entry) => [entry.id, entry]));
    return entries;
  }

  async listModels(projectName: string, cwd: string): Promise<string[]> {
    return (await this.listModelCatalog(projectName, cwd)).map((entry) => entry.id);
  }

  resolveEffort(model?: string, effort?: string): string | undefined {
    if (effort?.trim()) return effort.trim();
    if (!model) return undefined;
    const base = splitVariant(model)?.base ?? model;
    const entry = this.modelCatalog.get(base);
    return entry?.defaultVariant ?? entry?.variants[0];
  }

  async getAuthInfo(projectName: string, cwd: string): Promise<OpenCodeAuthInfo> {
    const models = await this.listModels(projectName, cwd).catch(() => []);
    let signedIn: boolean | undefined;
    let credentialText: string | undefined;
    try {
      const status = await this.runCli(["login", "--status"], cwd, 10_000);
      if (status.code === 0) {
        signedIn = true;
        credentialText = (status.stdout || status.stderr).trim() || "Google account signed in";
      } else {
        signedIn = false;
        credentialText = (status.stderr || status.stdout).trim() || "Not signed in";
      }
    } catch (error) {
      credentialText = errorMessageOf(error);
    }
    return {
      mode: "local",
      serverUrl: "agy acp (Google Antigravity CLI)",
      models: { total: models.length, providers: models.length ? [{ id: "gemini", count: models.length }] : [] },
      serverCredentials: [],
      hostCredentials: signedIn ? [credentialText ?? "signed in"] : [],
      hostEnv: [],
      ...(signedIn === false ? { hostCredentialsError: "Not signed in to Antigravity CLI. Run `agy login` or `agy acp --login`." } : {}),
    };
  }

  async restartServer(projectName: string, cwd: string): Promise<void> {
    const server = this.servers.get(projectName);
    if (server) this.stopServer(server, "restarted");
    this.runtime.delete(projectName);
    await this.ensureServer(projectName, cwd);
  }

  // ---------------------------------------------------------------------------------------
  // Delegation MCP server
  // ---------------------------------------------------------------------------------------

  private async handleMcpHttp(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    const match = /^\/mcp\/([a-f0-9]+)$/.exec(url.pathname);
    if (!match) {
      res.statusCode = 404;
      res.end("Not found");
      return;
    }
    if (req.method !== "POST") {
      res.statusCode = req.method === "DELETE" ? 200 : 405;
      if (req.method !== "DELETE") res.setHeader("allow", "POST");
      res.end();
      return;
    }
    const token = match[1]!;
    const route = this.mcpRoutes.get(token);
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of req) {
      const buf = typeof chunk === "string" ? Buffer.from(chunk) : chunk as Buffer;
      size += buf.length;
      if (size > 4 * 1024 * 1024) {
        res.statusCode = 413;
        res.end("Payload too large");
        return;
      }
      chunks.push(buf);
    }
    let payload: unknown;
    try {
      payload = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    } catch {
      res.statusCode = 400;
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } }));
      return;
    }
    const messages = Array.isArray(payload) ? payload : [payload];
    const responses: Record<string, unknown>[] = [];
    for (const raw of messages) {
      const message = asObj(raw);
      if (!message) continue;
      const response = await this.handleMcpMessage(message, route, token);
      if (response) responses.push(response);
    }
    if (!responses.length) {
      res.statusCode = 202;
      res.end();
      return;
    }
    res.statusCode = 200;
    res.setHeader("content-type", "application/json");
    res.setHeader("mcp-session-id", token);
    res.end(JSON.stringify(Array.isArray(payload) ? responses : responses[0]));
  }

  private async handleMcpMessage(message: Json, route: McpRoute | undefined, token: string): Promise<Record<string, unknown> | undefined> {
    const id = message.id;
    const method = str(message.method) ?? "";
    const params = asObj(message.params) ?? {};
    const reply = (result: unknown) => ({ jsonrpc: "2.0", id, result });
    const error = (code: number, msg: string) => ({ jsonrpc: "2.0", id, error: { code, message: msg } });
    if (id === undefined) {
      // Notification (notifications/initialized, etc.) — no JSON-RPC response.
      return undefined;
    }
    if (method === "server/discover") {
      return reply({
        resultType: "complete",
        protocolVersions: ["2026-07-28", "2025-11-25"],
        serverInfo: { name: MCP_SERVER_NAME, version: "1.0.0" },
        capabilities: { tools: {} },
        instructions: "",
      });
    }
    if (method === "initialize") {
      return reply({
        protocolVersion: str(params.protocolVersion) ?? "2025-11-25",
        capabilities: { tools: {} },
        serverInfo: { name: MCP_SERVER_NAME, version: "1.0.0" },
      });
    }
    if (method === "ping") return reply({});
    if (method === "tools/list") {
      return reply({ tools: DELEGATION_TOOLS });
    }
    if (method === "tools/call") {
      if (!route) return error(-32001, "Unknown or expired Gemini delegation session.");
      const toolName = str(params.name) ?? "";
      const args = asObj(params.arguments) ?? {};
      const prompt = str(args.prompt) ?? str(args.task) ?? str(args.message) ?? "";
      if (!prompt.trim()) {
        return reply({ content: [{ type: "text", text: "The prompt argument is required." }], isError: true });
      }
      const context = (str(args.context) ?? "fresh").trim().toLowerCase() === "continue" ? "continue" : "fresh";
      const tool: GeminiDelegationTool | undefined = toolName === "opencode_delegate" ? "opencode" : toolName === "codex_delegate" ? "codex" : undefined;
      if (!tool) {
        return reply({ content: [{ type: "text", text: `Unknown delegation tool: ${toolName}` }], isError: true });
      }
      const state = this.threads.get(this.threadKey(route.projectName, route.threadId));
      const callId = this.claimDelegationCall(state, tool, prompt, context, args);
      this.log(`delegate ${tool} start project=${route.projectName} session=${route.threadId} call=${callId} context=${context} chars=${prompt.length}`);
      try {
        const delegate = tool === "opencode" ? this.opts.delegateToOpenCode : this.opts.delegateToCodex;
        if (!delegate) throw new Error(`Delegation to ${tool === "opencode" ? "OpenCode" : "Codex"} is not configured.`);
        const result = await delegate({
          projectName: route.projectName,
          threadId: route.threadId,
          callId,
          prompt: prompt.trim(),
          context,
          tool,
        });
        const text = result.trim() || "(no output)";
        this.completeDelegationCall(state, callId, text);
        return reply({ content: [{ type: "text", text }] });
      } catch (error) {
        const text = errorMessageOf(error);
        this.failDelegationCall(state, callId, text);
        this.log(`delegate ${tool} failed project=${route.projectName} session=${route.threadId} call=${callId}: ${text}`);
        return reply({ content: [{ type: "text", text }], isError: true });
      }
    }
    return error(-32601, `Method not found: ${method}`);
  }

  private claimDelegationCall(state: GeminiThreadState | undefined, tool: GeminiDelegationTool, prompt: string, context: "fresh" | "continue", args: Json): string {
    if (!state) return `mcp_${randomUUID()}`;
    const promptPreview = promptSummary(prompt) ?? prompt.slice(0, 200);
    const candidates: Array<{ message: ChatV2Message; part: ChatV2Part; callId: string }> = [];
    for (const message of state.messages.values()) {
      for (const part of message.parts) {
        if (part.kind !== "tool" || part.toolName !== tool) continue;
        const metadata = asObj(part.metadata) ?? {};
        if (metadata.delegation !== true) continue;
        if (metadata.delegationClaimed === true) continue;
        if (part.toolState === "completed" || part.toolState === "error") continue;
        const callId = str(metadata.delegationCallId);
        if (!callId) continue;
        candidates.push({ message, part, callId });
      }
    }
    const matched = candidates.find((item) => {
      const metadata = asObj(item.part.metadata) ?? {};
      return str(metadata.prompt)?.startsWith(prompt.slice(0, 200).slice(0, 80)) || metadata.prompt === promptPreview || item.part.input === promptPreview;
    }) ?? candidates[0];
    if (matched) {
      const metadata = { ...(asObj(matched.part.metadata) ?? {}), delegationClaimed: true };
      this.emitPart(state, matched.message, { ...matched.part, metadata, updatedAt: this.now() });
      return matched.callId;
    }
    // The MCP request can arrive before the ACP tool_call notification. Announce a synthetic card
    // so progress and the final answer still have somewhere to land; the later ACP update will
    // find the same call id if the real toolCallId is known (which it is only after the event).
    const callId = `mcp_${randomUUID()}`;
    const messageId = `acp_tool_${callId}`;
    const now = this.now();
    const message: ChatV2Message = {
      id: messageId,
      sessionId: state.threadId,
      role: "assistant",
      status: "streaming",
      createdAt: now,
      updatedAt: now,
      parts: [],
    };
    state.toolRefs.set(callId, { messageId, partId: `${messageId}:tool` });
    this.emitMessage(state, message);
    const part: ChatV2Part = {
      id: `${messageId}:tool`,
      messageId,
      sessionId: state.threadId,
      kind: "tool",
      toolName: tool,
      toolState: "running",
      input: promptPreview,
      metadata: {
        type: "delegation",
        delegation: true,
        delegationClaimed: true,
        syntheticDelegation: true,
        delegateBackend: tool,
        callerBackend: "gemini",
        delegationTool: `${tool}_delegate`,
        delegationCallId: callId,
        context,
        prompt: short(prompt, 12_000),
        rawInput: args,
      },
      createdAt: now,
      updatedAt: now,
    };
    this.emitPart(state, message, part);
    return callId;
  }

  private findDelegationPart(state: GeminiThreadState, callId: string): { message: ChatV2Message; part: ChatV2Part } | undefined {
    for (const message of [...state.messages.values()].reverse()) {
      for (const part of message.parts) {
        if (part.kind !== "tool" || part.toolName === undefined) continue;
        const metadata = asObj(part.metadata) ?? {};
        if (metadata.delegation === true && (metadata.delegationCallId === callId || part.id === `${callId}:tool` || message.id === `acp_tool_${callId}`)) {
          return { message, part };
        }
      }
    }
    for (const message of [...state.messages.values()].reverse()) {
      for (const part of message.parts) {
        if (part.kind !== "tool") continue;
        const metadata = asObj(part.metadata) ?? {};
        if (metadata.delegation === true && (part.toolState === "running" || part.toolState === "pending")) {
          return { message, part };
        }
      }
    }
    return undefined;
  }

  private completeDelegationCall(state: GeminiThreadState | undefined, callId: string, output: string): void {
    if (!state) return;
    const found = this.findDelegationPart(state, callId);
    if (!found) return;
    const metadata = { ...(asObj(found.part.metadata) ?? {}), delegationCallId: callId };
    this.emitPart(state, found.message, {
      ...found.part,
      toolState: "completed",
      output,
      metadata,
      updatedAt: this.now(),
    });
  }

  private failDelegationCall(state: GeminiThreadState | undefined, callId: string, error: string): void {
    if (!state) return;
    const found = this.findDelegationPart(state, callId);
    if (!found) return;
    const metadata = { ...(asObj(found.part.metadata) ?? {}), delegationCallId: callId };
    this.emitPart(state, found.message, {
      ...found.part,
      toolState: "error",
      error,
      metadata,
      updatedAt: this.now(),
    });
  }

  updateDelegationProgress(projectName: string, threadId: string, callId: string, messages: ChatV2Message[]): void {
    const state = this.threads.get(this.threadKey(projectName, threadId));
    if (!state) return;
    const found = this.findDelegationPart(state, callId);
    if (!found) return;
    const metadata = { ...(asObj(found.part.metadata) ?? {}), delegationMessages: messages, delegationCallId: callId };
    this.emitPart(state, found.message, { ...found.part, metadata, updatedAt: this.now() });
    this.relayDelegationMessages(state, callId, messages);
  }

  private relayDelegationMessages(state: GeminiThreadState, callId: string, messages: ChatV2Message[]): void {
    const now = this.now();
    for (const workerMessage of messages) {
      if (workerMessage.role !== "assistant" || workerMessage.status === "streaming") continue;
      const textPart = (workerMessage.parts ?? []).find((part) =>
        part.kind === "text" && part.status !== "streaming" && Boolean(part.text?.trim()));
      if (!textPart) continue;
      const text = textPart.text?.trim() ?? "";
      if (text.length > DELEGATION_RELAY_MAX_CHARS) continue;
      const relayId = `delegation:${callId}:${workerMessage.id}`;
      const existing = state.messages.get(relayId);
      if (existing?.status === "completed" && existing.parts[0]?.text === text) continue;
      const createdAt = workerMessage.createdAt ?? textPart.createdAt ?? existing?.createdAt ?? now;
      const updatedAt = textPart.updatedAt ?? workerMessage.updatedAt ?? createdAt;
      const partId = `${relayId}:text:0`;
      this.emitMessage(state, {
        id: relayId,
        sessionId: state.threadId,
        role: "assistant",
        status: "completed",
        createdAt,
        updatedAt,
        source: "delegation",
        parts: [{
          id: partId,
          messageId: relayId,
          sessionId: state.threadId,
          kind: "text",
          text,
          status: "completed",
          metadata: {
            delegationRelay: true,
            delegationCallId: callId,
            delegationWorkerMessageId: workerMessage.id,
          },
          createdAt,
          updatedAt,
        }],
      });
    }
  }

  // ---------------------------------------------------------------------------------------
  // Cache
  // ---------------------------------------------------------------------------------------

  private cacheKey(projectName: string, threadId: string): string {
    return chatV2CacheKey(projectName, "local", threadId);
  }

  private seedUsageFromCache(state: GeminiThreadState, entry: ChatV2CacheEntry): void {
    if (entry.usage) {
      const own = cloneUsage(entry.usage.orchestrator);
      if (hasUsage(own) || entry.usage.total) {
        state.ledger.total = state.ledger.known ? maxUsage(own, state.ledger.total) : own;
        state.ledger.known = true;
      }
    }
    for (const cachedTask of entry.tasks ?? []) {
      let record = state.ledger.tasks.get(cachedTask.id);
      if (!record) {
        record = {
          id: cachedTask.id,
          ...(cachedTask.prompt ? { prompt: cachedTask.prompt } : {}),
          ...(cachedTask.startedAt !== undefined ? { startedAt: cachedTask.startedAt } : {}),
          ...(cachedTask.completedAt !== undefined ? { completedAt: cachedTask.completedAt } : {}),
          order: state.ledger.taskOrder.length,
          incremental: emptyUsage(),
          closed: true,
        };
        state.ledger.tasks.set(record.id, record);
        state.ledger.taskOrder.push(record.id);
      }
      if (hasUsage(cachedTask.orchestrator)) record.finalOrchestrator = cloneUsage(cachedTask.orchestrator);
      if (!record.incremental || !hasUsage(record.incremental)) record.incremental = cloneUsage(cachedTask.orchestrator);
      if (cachedTask.completedAt !== undefined && record.completedAt === undefined) record.completedAt = cachedTask.completedAt;
      if (record.startedAt === undefined && cachedTask.startedAt !== undefined) record.startedAt = cachedTask.startedAt;
      record.closed = true;
      record.rootDone = true;
    }
  }

  private seedFromCache(state: GeminiThreadState, entry: ChatV2CacheEntry): void {
    if (entry.messages.length) {
      for (const message of entry.messages) {
        state.messages.set(message.id, {
          ...message,
          sessionId: state.threadId,
          parts: (message.parts ?? []).map((part) => ({ ...part, sessionId: state.threadId, messageId: message.id })),
        });
      }
      state.preserveLocal = Boolean(entry.preserveLocal);
    }
    if (entry.title && !state.title) state.title = entry.title;
    if (entry.sessionUpdatedAt) state.updatedAt = Math.max(state.updatedAt ?? 0, entry.sessionUpdatedAt);
    if (entry.model && !state.model) state.model = entry.model;
    if (entry.usage || entry.tasks?.length) this.seedUsageFromCache(state, entry);
  }

  private async loadCachedSnapshotEntity(projectName: string, threadId: string): Promise<ChatV2Snapshot | undefined> {
    if (!this.cache) return undefined;
    const entry = await this.cache.load(this.cacheKey(projectName, threadId)).catch(() => undefined);
    if (!entry?.messages.length) return undefined;
    const state = this.ensureThreadState(projectName, threadId, "");
    this.seedFromCache(state, entry);
    state.status = "completed";
    state.loaded = false;
    state.historyLoaded = true;
    state.cacheSeeded = true;
    return this.snapshotFor(state);
  }

  async cachedUsageSummary(projectName: string, threadId: string): Promise<{ usage?: ChatV2SessionUsage; tasks?: ChatV2TaskUsage[] } | undefined> {
    const state = this.threads.get(this.threadKey(projectName, threadId));
    if (state) {
      const snap = this.stateSnapshot(state);
      if (snap.usage || snap.tasks?.length) return { ...(snap.usage ? { usage: snap.usage } : {}), ...(snap.tasks?.length ? { tasks: snap.tasks } : {}) };
    }
    if (!this.cache) return undefined;
    const key = `${projectName}::${threadId}`;
    const existing = this.cachedUsagePromises.get(key);
    if (existing) return existing;
    const task = (async () => {
      const entry = await this.cache?.load(this.cacheKey(projectName, threadId)).catch(() => undefined);
      if (!entry || (!entry.usage && !entry.tasks?.length)) return undefined;
      return { ...(entry.usage ? { usage: entry.usage } : {}), ...(entry.tasks?.length ? { tasks: entry.tasks } : {}) };
    })();
    this.cachedUsagePromises.set(key, task);
    return task;
  }

  private scheduleCache(state: GeminiThreadState): void {
    if (!this.cache) return;
    const key = this.threadKey(state.projectName, state.threadId);
    const existing = this.cacheTimers.get(key);
    if (existing) clearTimeout(existing);
    const timer = setTimeout(() => {
      this.cacheTimers.delete(key);
      void this.trackCacheSave(state).catch((error) => this.log(`cache save failed session=${state.threadId}: ${errorMessageOf(error)}`));
    }, 600);
    timer.unref?.();
    this.cacheTimers.set(key, timer);
  }

  private trackCacheSave(state: GeminiThreadState): Promise<void> {
    const task = this.saveCache(state).finally(() => {
      this.cacheWrites.delete(task);
    });
    this.cacheWrites.add(task);
    return task;
  }

  private async saveCache(state: GeminiThreadState): Promise<void> {
    if (!this.cache) return;
    const messages = this.sortedMessages(state);
    const snapshotState = this.stateSnapshot(state);
    await this.cache.save({
      projectName: state.projectName,
      mode: "local",
      sessionId: state.threadId,
      sessionUpdatedAt: state.updatedAt,
      ...(state.title ? { title: state.title } : {}),
      ...(state.model ? { model: state.model } : {}),
      messageCount: messages.length,
      ...(messages.at(-1)?.id ? { lastMessageId: messages.at(-1)!.id } : {}),
      messages,
      ...(snapshotState.usage ? { usage: snapshotState.usage } : {}),
      ...(snapshotState.tasks?.length ? { tasks: snapshotState.tasks } : {}),
      ...(state.preserveLocal ? { preserveLocal: true } : {}),
    });
    this.cachedUsagePromises.delete(`${state.projectName}::${state.threadId}`);
  }

  async shutdown(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    for (const timer of this.cacheTimers.values()) clearTimeout(timer);
    this.cacheTimers.clear();
    for (const server of [...this.servers.values()]) this.stopServer(server, "shutdown");
    for (const write of this.cacheWrites) await write.catch(() => undefined);
    if (this.mcpServer) {
      const server = this.mcpServer;
      this.mcpServer = undefined;
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
    this.mcpRoutes.clear();
    this.mcpPort = undefined;
    this.mcpListening = undefined;
  }
}
