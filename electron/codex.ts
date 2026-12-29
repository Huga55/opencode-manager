import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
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
  ChatV2Subagent,
  ChatV2SubagentStatus,
  ChatV2TaskUsage,
  ChatV2TurnOutcome,
  ChatV2TurnSummary,
  ChatV2Usage,
  ModelCatalogEntry,
} from "../src/types";
import { addUsage, cloneUsage, emptyUsage, hasUsage, maxUsage, subtractUsage, sumUsage } from "../src/usage";
import { ChatV2Cache, chatV2CacheKey, type ChatV2CacheEntry } from "./chatv2-cache";
import { ShellEnvResolver } from "./shell-env";
import { arr, asObj, num, short, str, type Json } from "./chatv2-events";

/**
 * Codex backend (host-only MVP).
 *
 * Codex exposes a JSON-RPC 2.0 `app-server` over stdio (threads/turns/items). This manager
 * normalizes its events into the same Chat v2 snapshots/events the OpenCode manager emits, so
 * the desktop chat, usage accounting, mobile sync and notifications can be shared unchanged.
 */

export type CodexDelegationRequest = {
  projectName: string;
  threadId: string;
  callId: string;
  turnId?: string;
  prompt: string;
  /** `fresh` discards the temporary OpenCode session; `continue` keeps/reuses it per Codex thread. */
  context: "fresh" | "continue";
};

export type CodexManagerOptions = {
  gitBashPath?: string;
  cacheDir?: string;
  log?: (message: string) => void;
  now?: () => number;
  executable?: string;
  /** Execute a delegated task through the project's OpenCode backend and return its answer. */
  delegateToOpenCode?: (request: CodexDelegationRequest) => Promise<string>;
  /** Codex cancelled a dynamic tool call without waiting for its response. */
  onDelegateCancelled?: (projectName: string) => void;
};

const OPENCODE_DELEGATE_TOOL = {
  type: "function",
  name: "opencode_delegate",
  description: [
    "Delegate a self-contained subtask to the OpenCode agent running on the same project.",
    "OpenCode uses the user's OpenCode model and quota, works on the same files, and returns its final answer to you.",
    "Use it to save Codex quota on mechanical edits, documentation, test runs, repository searches/summaries, or independent verification.",
    "Each call starts with empty OpenCode context by default (context: \"fresh\"), resetting any earlier hidden conversation for this caller; the latest hidden session is kept so follow-up questions (for example, asking what the worker did) can reuse its transcript.",
    "Give the worker the exact file paths, identifiers, API endpoints and commands it needs. Do not ask it to discover or scan the whole project; the worker is instructed to read only files directly required by the task.",
    "Use context: \"continue\" when a follow-up task or question should reuse the same hidden OpenCode conversation from earlier calls by this same Codex thread/subagent; the first \"continue\" call starts that conversation and later ones keep its context. A \"fresh\" call resets any kept conversation for this caller.",
    "Never keep a delegation open just to wait or poll: if an external event is not ready, have the worker return a short WAITING status instead of busy-waiting, and do not call this tool repeatedly to poll.",
    "This tool is synchronous and has no later callback: once it returns, OpenCode cannot notify you or resume on its own. Never tell the user you are waiting for a later OpenCode notification; continue now, or call this tool again later (optionally with context: \"continue\") when needed.",
    "Different Codex subagents have separate OpenCode conversations.",
    "Only one delegated task runs at a time; wait for the result and verify the changes before finishing the user's task.",
  ].join(" "),
  inputSchema: {
    type: "object",
    properties: {
      prompt: {
        type: "string",
        description: "Complete, self-contained instructions and context for the OpenCode agent.",
      },
      context: {
        type: "string",
        enum: ["fresh", "continue"],
        description: "Use fresh (default) for an independent task with empty context. Use continue to keep/reuse this caller's hidden OpenCode conversation across follow-up tasks; a fresh call resets it.",
      },
    },
    required: ["prompt"],
    additionalProperties: false,
  },
  deferLoading: false,
};

export type CodexRuntimeStatus = {
  projectName: string;
  mode: "local";
  state: "starting" | "running" | "stopping" | "stopped";
  startedAt?: number;
};

type CodexTaskRecord = {
  id: string;
  turnId?: string;
  prompt?: string;
  startedAt?: number;
  completedAt?: number;
  order: number;
  base?: ChatV2Usage;
  incremental: ChatV2Usage;
  finalOrchestrator?: ChatV2Usage;
  closed?: boolean;
  rootDone?: boolean;
  subagentIds: Set<string>;
};

type CodexThreadLedger = {
  cumulative: ChatV2Usage;
  known: boolean;
  tasks: Map<string, CodexTaskRecord>;
  taskOrder: string[];
  currentTaskId?: string;
  contextWindow?: number;
  compactionCount?: number;
};

type PendingRequest = {
  serverKey: string;
  rpcId: number | string;
  streamKey: string;
  threadId: string;
  turnId?: string;
  kind: "permission" | "question";
  method: string;
  params: Json;
};

type ThreadTurn = {
  turnId: string;
  taskId?: string;
  startedAt: number;
  completedAt?: number;
  outcome?: ChatV2TurnOutcome;
};

type CodexThreadState = {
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
  ledger: CodexThreadLedger;
  activeTurnId?: string;
  turns: Map<string, ThreadTurn>;
  pendingTurnTaskId?: string;
  pendingLocalEcho?: { id: string; text: string; createdAt: number };
  pendingPermissions: ChatV2PermissionRequest[];
  pendingQuestions: ChatV2QuestionRequest[];
  pendingRequests: Map<string, PendingRequest>;
  parentThreadId?: string;
  subagentAgent?: string;
  subagentDescription?: string;
  subagentStatus?: ChatV2SubagentStatus;
  subagentStartedAt?: number;
  subagentCompletedAt?: number;
  historyLoaded: boolean;
  loaded: boolean;
  cacheSeeded?: boolean;
  /** Messages carried over from a lost Codex thread; keep them ahead of server history. */
  preserveLocal?: boolean;
  /** Incremented when the server reports `model/rerouted`, so a prompt response cannot undo it. */
  modelRerouteVersion?: number;
};

type RpcPending = {
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
  timer?: ReturnType<typeof setTimeout>;
};

type CodexServer = {
  key: string;
  projectName: string;
  cwd: string;
  child: ChildProcessWithoutNullStreams;
  ready: Promise<void>;
  nextId: number;
  pending: Map<number, RpcPending>;
  buffer: string;
  threads: Set<string>;
  focusThreadId?: string;
  closing: boolean;
  startedAt: number;
};

function codexQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

function errorMessageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Codex says this when a stored thread id no longer exists (thread deleted, state wiped, etc.). */
export function isMissingCodexThreadError(error: unknown): boolean {
  const message = errorMessageOf(error).toLowerCase();
  return message.includes("thread not found")
    || message.includes("no such thread")
    || message.includes("unknown thread")
    || message.includes("thread does not exist")
    || /thread\b.*\bnot found\b/.test(message);
}

/** Known Codex Windows sandbox failures where another sandbox implementation may still work. */
export function isCodexWindowsSandboxError(error: unknown): boolean {
  const message = errorMessageOf(error).toLowerCase();
  return message.includes("helper_unknown_error")
    || message.includes("setup refresh had errors")
    || message.includes("windows sandbox failed")
    || message.includes("failed to prepare fs sandbox")
    || message.includes("failed to prepare windows sandbox")
    || message.includes("windows unelevated restricted-token sandbox")
    || message.includes("refusing to run unsandboxed")
    || message.includes("apply deny-read acls")
    || /unknown variant.*mxc|mxc.*(?:unavailable|unsupported|not available|not supported)/.test(message);
}

const WINDOWS_SANDBOX_FALLBACKS = ["mxc", "unelevated"] as const;

/** Worker messages up to this size are relayed live into the parent Codex chat. */
const DELEGATION_RELAY_MAX_CHARS = 1000;

function timestampMs(value: unknown): number | undefined {
  const n = num(value);
  if (n === undefined || n <= 0) return undefined;
  return n < 100_000_000_000 ? Math.round(n * 1000) : Math.round(n);
}

function textFromUnknown(value: unknown): string {
  if (typeof value === "string") return value;
  const obj = asObj(value);
  if (!obj) return "";
  return str(obj.text) ?? str(obj.value) ?? str(obj.content) ?? "";
}

function contentTexts(raw: unknown): string {
  return arr(raw).map((item) => textFromUnknown(item)).filter(Boolean).join("\n");
}

/** Convert Codex `TokenUsageBreakdown` into the app's usage shape (no USD cost from Codex). */
export function codexUsageBreakdown(raw: unknown): ChatV2Usage | undefined {
  const obj = asObj(raw);
  if (!obj) return undefined;
  if ("input" in obj || "cacheRead" in obj) {
    const input = num(obj.input) ?? 0;
    const output = num(obj.output) ?? 0;
    const reasoning = num(obj.reasoning) ?? 0;
    const cacheRead = num(obj.cacheRead) ?? 0;
    const cacheWrite = num(obj.cacheWrite) ?? 0;
    const cost = num(obj.cost);
    return { input, output, reasoning, cacheRead, cacheWrite, ...(cost !== undefined ? { cost } : {}) };
  }
  const inputTokens = num(obj.inputTokens) ?? 0;
  const cached = num(obj.cachedInputTokens) ?? 0;
  const cacheWrite = num(obj.cacheWriteInputTokens) ?? 0;
  const outputTokens = num(obj.outputTokens) ?? 0;
  const reasoning = num(obj.reasoningOutputTokens) ?? 0;
  return {
    input: Math.max(0, inputTokens - cached - cacheWrite),
    output: Math.max(0, outputTokens - reasoning),
    reasoning: Math.max(0, reasoning),
    cacheRead: Math.max(0, cached),
    cacheWrite: Math.max(0, cacheWrite),
  };
}

function mapItemToolState(status: string | undefined, fallback: "completed" | "failed" | "declined" | "running" = "completed"): "running" | "completed" | "error" | "pending" {
  if (!status) return fallback === "completed" ? "completed" : fallback === "running" ? "running" : "error";
  if (status === "inProgress" || status === "in_progress" || status === "running" || status === "pending") return status === "pending" ? "pending" : "running";
  if (status === "completed") return "completed";
  if (status === "failed" || status === "declined" || status === "interrupted") return "error";
  return "completed";
}

function subagentStatusFromTurn(status: string | undefined): ChatV2SubagentStatus {
  if (status === "failed") return "failed";
  if (status === "interrupted") return "cancelled";
  if (status === "completed") return "completed";
  return "running";
}

function isTerminalSubagentStatus(status: ChatV2SubagentStatus | undefined): boolean {
  return status === "completed" || status === "failed" || status === "cancelled";
}

function normalizeEnumKey(value: string): string {
  return value.replace(/[_\-\s]+/g, "").toLowerCase();
}

/** Map Codex `CollabAgentStatus` / tool-call states onto the app's subagent states. */
function collabAgentStatusFromRaw(raw: unknown): ChatV2SubagentStatus | undefined {
  const status = str(raw) ?? str(asObj(raw)?.status);
  if (!status) return undefined;
  switch (normalizeEnumKey(status)) {
    case "pendinginit":
      return "waiting";
    case "running":
    case "inprogress":
      return "running";
    case "completed":
      return "completed";
    case "interrupted":
    case "cancelled":
    case "canceled":
    case "shutdown":
      return "cancelled";
    case "errored":
    case "failed":
    case "notfound":
      return "failed";
    default:
      return undefined;
  }
}

function collabToolCallStatusFromRaw(raw: unknown): ChatV2SubagentStatus | undefined {
  const status = str(raw);
  if (!status) return undefined;
  switch (normalizeEnumKey(status)) {
    case "inprogress":
      return "running";
    case "completed":
      return "completed";
    case "failed":
      return "failed";
    case "interrupted":
      return "cancelled";
    default:
      return collabAgentStatusFromRaw(status);
  }
}

function collabToolTitle(raw: string | undefined): string {
  switch (raw ? normalizeEnumKey(raw) : "") {
    case "spawnagent": return "spawn agent";
    case "sendinput": return "send input";
    case "resumeagent": return "resume agent";
    case "wait": return "wait for agent";
    case "closeagent": return "close agent";
    case "sendmessage": return "send message";
    case "followuptask": return "follow-up task";
    case "interruptagent": return "interrupt agent";
    case "listagents": return "list agents";
    default: return raw ?? "subagent";
  }
}

/** First meaningful line of a subagent prompt, used only as a compact card title. */
function promptSummary(raw: string | undefined): string | undefined {
  const line = raw?.split(/\r?\n/).map((entry) => entry.replace(/\s+/g, " ").trim()).find(Boolean);
  if (!line) return undefined;
  return line.length > 120 ? `${line.slice(0, 117)}…` : line;
}

function agentPathLabel(raw: string | undefined): string | undefined {
  const trimmed = raw?.trim();
  if (!trimmed) return undefined;
  const segments = trimmed.split(/[\\/]+/).filter(Boolean);
  return segments.at(-1) ?? trimmed;
}

function messageTime(message: ChatV2Message): number {
  return message.createdAt ?? message.updatedAt ?? 0;
}

export class CodexManager extends EventEmitter {
  private servers = new Map<string, CodexServer>();
  private starting = new Map<string, Promise<CodexServer>>();
  private runtime = new Map<string, CodexRuntimeStatus>();
  private threads = new Map<string, CodexThreadState>();
  private threadServers = new Map<string, string>();
  private threadParents = new Map<string, string>();
  private modelCatalog = new Map<string, ModelCatalogEntry>();
  private enrichingThreads = new Set<string>();
  private enrichAttempts = new Map<string, number>();
  private pendingRequests = new Map<string, PendingRequest>();
  /** Projects whose default Windows sandbox failed; stores the working mode (mxc / unelevated). */
  private windowsSandboxOverrides = new Map<string, string>();
  /** Explicit per-project sandbox selection (`mxc`, `elevated`, `unelevated`, `none`; absent = auto). */
  private projectSandboxModes = new Map<string, string>();
  private cache?: ChatV2Cache;
  private cacheTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private cacheWrites = new Set<Promise<void>>();
  private cachedUsagePromises = new Map<string, Promise<{ usage?: ChatV2SessionUsage; tasks?: ChatV2TaskUsage[] } | undefined>>();
  private shellEnv: ShellEnvResolver;
  private executable: string;
  private closed = false;

  constructor(private opts: CodexManagerOptions) {
    super();
    this.executable = opts.executable || process.env.CODEX_PATH || "codex";
    this.shellEnv = new ShellEnvResolver({ bashPath: opts.gitBashPath, log: (message) => this.log(message) });
    if (opts.cacheDir) {
      this.cache = new ChatV2Cache(opts.cacheDir, { log: (message) => this.log(`cache: ${message}`) });
    }
  }

  private now(): number {
    return this.opts.now?.() ?? Date.now();
  }

  private log(message: string): void {
    this.opts.log?.(`[codex] ${message.replace(/^\[codex\]\s*/, "")}`);
  }

  private threadKey(projectName: string, threadId: string): string {
    return `${projectName}::${threadId}`;
  }

  private requestKey(streamKey: string, id: number | string): string {
    return `${streamKey}::${String(id)}`;
  }

  private setRuntime(projectName: string, state: CodexRuntimeStatus["state"]): void {
    const previous = this.runtime.get(projectName);
    if (previous?.state === state) return;
    const next: CodexRuntimeStatus = {
      projectName,
      mode: "local",
      state,
      ...(state === "starting" ? { startedAt: this.now() } : previous?.startedAt ? { startedAt: previous.startedAt } : {}),
    };
    this.runtime.set(projectName, next);
    this.emit("runtime", next);
  }

  getRuntime(projectName: string): CodexRuntimeStatus {
    return this.runtime.get(projectName) ?? { projectName, mode: "local", state: "stopped" };
  }

  isSubagentThread(projectName: string, threadId: string): boolean {
    const state = this.threads.get(this.threadKey(projectName, threadId));
    return Boolean(state?.parentThreadId);
  }

  /** Walk Codex subagent parent links to the root user-facing thread id. */
  rootThreadId(projectName: string, threadId: string): string {
    let current = threadId;
    const visited = new Set<string>();
    while (!visited.has(current)) {
      visited.add(current);
      const state = this.threads.get(this.threadKey(projectName, current));
      const parent = state?.parentThreadId ?? this.threadParents.get(current);
      if (!parent) return current;
      current = parent;
    }
    return current;
  }

  hasActiveRun(projectName: string): boolean {
    for (const state of this.threads.values()) {
      if (state.projectName !== projectName || state.parentThreadId) continue;
      if (state.status === "running" || state.status === "starting" || state.status === "waiting" || state.status === "needs-input") return true;
    }
    return false;
  }

  // ---------------------------------------------------------------------------------------
  // App-server process and JSON-RPC transport
  // ---------------------------------------------------------------------------------------

  private async ensureServer(projectName: string, cwd: string): Promise<CodexServer> {
    if (this.closed) throw new Error("Codex manager is shut down.");
    const existing = this.servers.get(projectName);
    if (existing && !existing.closing && existing.cwd === cwd) {
      await existing.ready;
      return existing;
    }
    if (existing && existing.cwd !== cwd) this.stopServer(existing, "working directory changed");
    const pendingStart = this.starting.get(projectName);
    if (pendingStart) return pendingStart;
    const task = this.startServer(projectName, cwd).finally(() => {
      if (this.starting.get(projectName) === task) this.starting.delete(projectName);
    });
    this.starting.set(projectName, task);
    return task;
  }

  private async spawnCodex(cwd: string): Promise<ChildProcessWithoutNullStreams> {
    const executable = this.executable;
    const absolute = executable.includes("/") || executable.includes("\\") || /^[A-Za-z]:/.test(executable);
    if (process.platform === "win32" && absolute) {
      const cached = this.shellEnv.cached();
      const env = {
        ...process.env,
        ...(cached ?? {}),
        PATH: cached?.PATH ?? process.env.PATH,
      };
      if (/\.(?:cmd|bat)$/i.test(executable)) {
        return spawn(process.env.ComSpec || "cmd.exe", ["/d", "/s", "/c", `""${executable}" app-server"`], {
          cwd, env, windowsHide: true, windowsVerbatimArguments: true, stdio: ["pipe", "pipe", "pipe"],
        });
      }
      return spawn(executable, ["app-server"], {
        cwd, env, windowsHide: true, stdio: ["pipe", "pipe", "pipe"],
      });
    }
    const command = `${codexQuote(executable)} app-server`;
    if (this.opts.gitBashPath) {
      const launch = await this.shellEnv.launch(command, true);
      return spawn(this.opts.gitBashPath, launch.args, {
        cwd,
        env: launch.env,
        windowsHide: true,
        stdio: ["pipe", "pipe", "pipe"],
      });
    }
    return spawn(executable, ["app-server"], {
      cwd,
      env: process.env,
      windowsHide: true,
      stdio: ["pipe", "pipe", "pipe"],
    });
  }

  setExecutable(executable?: string): void {
    this.executable = executable?.trim() || process.env.CODEX_PATH || "codex";
  }

  setProjectSandboxMode(projectName: string, mode: string): void {
    const normalized = mode.trim().toLowerCase();
    const previous = this.projectSandboxModes.get(projectName);
    if (normalized && normalized !== "auto") this.projectSandboxModes.set(projectName, normalized);
    else this.projectSandboxModes.delete(projectName);
    if (previous !== normalized) this.windowsSandboxOverrides.delete(projectName);
  }

  private async startServer(projectName: string, cwd: string): Promise<CodexServer> {
    this.setRuntime(projectName, "starting");
    const child = await this.spawnCodex(cwd);
    const server: CodexServer = {
      key: projectName,
      projectName,
      cwd,
      child,
      ready: Promise.resolve(),
      nextId: 1,
      pending: new Map(),
      buffer: "",
      threads: new Set(),
      closing: false,
      startedAt: this.now(),
    };
    this.servers.set(projectName, server);
    let stderr = "";
    let stderrCarry = "";
    const stdoutDecoder = new StringDecoder("utf8");
    const stderrDecoder = new StringDecoder("utf8");
    child.stderr.on("data", (chunk: Buffer) => {
      const text = stderrDecoder.write(chunk);
      stderr = `${stderr}${text}`.slice(-2000);
      stderrCarry += text;
      const lines = stderrCarry.split(/\r?\n/);
      stderrCarry = lines.pop() ?? "";
      for (const line of lines) {
        if (line.trim()) this.log(`stderr: ${line.slice(0, 500)}`);
        if (line.includes("dynamic tool call was cancelled before receiving a response")) {
          try {
            this.opts.onDelegateCancelled?.(projectName);
          } catch (error) {
            this.log(`onDelegateCancelled failed: ${errorMessageOf(error)}`);
          }
        }
      }
    });
    child.stdout.on("data", (chunk: Buffer) => this.handleStdout(server, stdoutDecoder.write(chunk)));
    child.on("error", (error) => {
      this.log(`process error: ${errorMessageOf(error)}`);
      this.failServer(server, `Codex process error: ${errorMessageOf(error)}`);
    });
    child.on("close", (code, signal) => {
      const stdoutTail = stdoutDecoder.end();
      if (stdoutTail) this.handleStdout(server, stdoutTail);
      const stderrTail = stderrDecoder.end();
      if (stderrTail) stderr = `${stderr}${stderrTail}`.slice(-2000);
      if (server.closing) return;
      const reason = stderr.trim().split(/\r?\n/).slice(-2).join(" | ");
      this.failServer(server, `Codex app-server exited (code ${code ?? "null"}${signal ? `, ${signal}` : ""})${reason ? `: ${reason}` : ""}`);
    });
    server.ready = (async () => {
      const response = await this.request(server, "initialize", {
        clientInfo: { name: "opencode_manager", title: "OpenCode Manager", version: "1.15.0" },
        capabilities: { experimentalApi: true },
      }, 60_000);
      // Current app-server uses the `initialized` notification after the response; older builds
      // may ignore it, so a write (not a request) is safe in both directions.
      this.write(server, { method: "initialized" });
      if (this.servers.get(projectName) !== server) throw new Error(response ? "Codex server replaced" : "Codex server replaced");
      if (child.exitCode !== null || child.killed) throw new Error("Codex app-server exited before initialization.");
      this.setRuntime(projectName, "running");
    })();
    try {
      await server.ready;
      return server;
    } catch (error) {
      this.stopServer(server, "startup failed");
      throw new Error(`Failed to start Codex app-server (${cwd}): ${errorMessageOf(error)}`);
    }
  }

  private stopServer(server: CodexServer, reason: string): void {
    if (server.closing) return;
    server.closing = true;
    if (this.servers.get(server.projectName) === server) this.servers.delete(server.projectName);
    for (const pending of server.pending.values()) {
      if (pending.timer) clearTimeout(pending.timer);
      pending.reject(new Error(`Codex server stopped: ${reason}`));
    }
    server.pending.clear();
    try { server.child.stdin.end(); } catch { /* already closed */ }
    try { server.child.kill(); } catch { /* already gone */ }
    this.setRuntime(server.projectName, "stopped");
  }

  private failServer(server: CodexServer, reason: string): void {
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
      if (state.projectName !== server.projectName || state.parentThreadId) continue;
      if (state.status === "running" || state.status === "starting" || state.status === "waiting" || state.status === "needs-input") {
        state.status = "failed";
        state.error = reason;
        state.lastTurn = state.lastTurn ? { ...state.lastTurn, outcome: "failed" } : state.lastTurn;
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

  private write(server: CodexServer, message: Record<string, unknown>): void {
    if (server.child.stdin.destroyed || server.child.killed) throw new Error("Codex app-server is not running.");
    server.child.stdin.write(`${JSON.stringify(message)}\n`);
  }

  private request(server: CodexServer, method: string, params: Record<string, unknown>, timeoutMs = 30_000): Promise<unknown> {
    const id = server.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        server.pending.delete(id);
        reject(new Error(`Codex ${method} timed out after ${Math.round(timeoutMs / 1000)}s`));
      }, timeoutMs);
      timer.unref?.();
      server.pending.set(id, { resolve, reject, timer });
      try {
        this.write(server, { method, id, params });
      } catch (error) {
        clearTimeout(timer);
        server.pending.delete(id);
        reject(error instanceof Error ? error : new Error(String(error)));
      }
    });
  }

  private respond(server: CodexServer, id: number | string, result: unknown): void {
    try {
      this.write(server, { id, result });
    } catch (error) {
      this.log(`response to request ${String(id)} failed: ${errorMessageOf(error)}`);
    }
  }

  private respondError(server: CodexServer, id: number | string, message: string, code = -32601): void {
    try {
      this.write(server, { id, error: { code, message } });
    } catch (error) {
      this.log(`error response to request ${String(id)} failed: ${errorMessageOf(error)}`);
    }
  }

  private handleStdout(server: CodexServer, chunk: string): void {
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

  private handleResponse(server: CodexServer, msg: Json): void {
    const id = num(msg.id);
    if (id === undefined) return;
    const pending = server.pending.get(id);
    if (!pending) return;
    server.pending.delete(id);
    if (pending.timer) clearTimeout(pending.timer);
    const error = asObj(msg.error);
    if (error) {
      pending.reject(new Error(str(error.message) ?? `Codex JSON-RPC error ${String(error.code ?? "")}`.trim()));
      return;
    }
    pending.resolve(msg.result);
  }

  // ---------------------------------------------------------------------------------------
  // Server-initiated requests (approvals and user input)
  // ---------------------------------------------------------------------------------------

  private handleServerRequest(server: CodexServer, msg: Json): void {
    const method = str(msg.method) ?? "";
    const rpcId = msg.id as number | string;
    const params = asObj(msg.params) ?? {};
    const streamKey = server.key;
    const threadId = str(params.threadId) ?? str(params.thread_id) ?? server.focusThreadId ?? "";
    let state = threadId ? this.threads.get(this.threadKey(server.projectName, threadId)) : undefined;
    if (!state && threadId && this.findActiveRootThread(server, threadId)) {
      state = this.stateForThreadEvent(server, threadId);
    }
    if (!state) {
      this.log(`server request ${method} for unknown thread ${threadId || "(none)"}; declining`);
      if (method.includes("requestApproval")) this.respond(server, rpcId, { decision: "decline" });
      else if (method === "item/tool/requestUserInput") this.respond(server, rpcId, { answers: {} });
      else this.respondError(server, rpcId, `Unsupported request: ${method}`);
      return;
    }

    if (method === "item/tool/call") {
      const tool = str(params.tool) ?? "";
      const delegate = this.opts.delegateToOpenCode;
      if (tool !== "opencode_delegate" || !delegate) {
        this.respond(server, rpcId, { success: false, errorMessage: `Unsupported dynamic tool: ${tool || "(unknown)"}` });
        return;
      }
      const args = asObj(params.arguments) ?? {};
      const prompt = str(args.prompt) ?? str(args.task) ?? str(args.message) ?? "";
      if (!prompt.trim()) {
        this.respond(server, rpcId, { success: false, errorMessage: "The prompt argument is required." });
        return;
      }
      const callId = str(params.callId) ?? str(params.call_id) ?? String(rpcId);
      const turnId = str(params.turnId) ?? str(params.turn_id);
      const rawContext = (str(args.context) ?? str(args.contextMode) ?? "fresh").trim().toLowerCase();
      if (rawContext !== "fresh" && rawContext !== "continue") {
        this.respond(server, rpcId, { success: false, errorMessage: 'The context argument must be "fresh" or "continue".' });
        return;
      }
      const context = rawContext;
      this.log(`delegate start thread=${threadId} call=${callId} context=${context} chars=${prompt.length}`);
      void delegate({ projectName: server.projectName, threadId, callId, ...(turnId ? { turnId } : {}), prompt: prompt.trim(), context })
        .then((text) => {
          this.respond(server, rpcId, { success: true, contentItems: [{ type: "inputText", text }] });
          this.log(`delegate ok thread=${threadId} call=${callId} context=${context} chars=${text.length}`);
        })
        .catch((error: unknown) => {
          const message = errorMessageOf(error);
          this.log(`delegate failed thread=${threadId} call=${callId}: ${message}`);
          this.respond(server, rpcId, { success: false, errorMessage: `OpenCode delegation failed: ${message}` });
        });
      return;
    }

    if (method === "item/commandExecution/requestApproval" || method === "item/fileChange/requestApproval") {
      const requestId = String(rpcId);
      const isCommand = method === "item/commandExecution/requestApproval";
      const command = str(params.command);
      const cwd = str(params.cwd);
      const reason = str(params.reason);
      const permission: ChatV2PermissionRequest = {
        id: requestId,
        sessionId: threadId,
        action: isCommand ? "command" : "file change",
        resources: isCommand
          ? (command ? [command] : [params.networkApprovalContext ? "network" : "command"])
          : [str(params.grantRoot) ?? str(params.itemId) ?? "workspace"],
        ...(reason ? { message: reason } : isCommand && command ? { message: command } : {}),
        metadata: { ...params, codexMethod: method },
      };
      const pending: PendingRequest = {
        serverKey: streamKey,
        rpcId,
        streamKey,
        threadId,
        turnId: str(params.turnId) ?? str(params.turn_id),
        kind: "permission",
        method,
        params,
      };
      state.pendingRequests.set(requestId, pending);
      this.pendingRequests.set(this.requestKey(streamKey, rpcId), pending);
      if (!state.pendingPermissions.some((item) => item.id === requestId)) state.pendingPermissions.push(permission);
      state.status = "needs-input";
      this.emit("event", { type: "permission", projectName: state.projectName, sessionId: threadId, request: permission });
      this.emitSession(state);
      return;
    }

    if (method === "item/tool/requestUserInput") {
      const requestId = String(rpcId);
      const questions = arr(params.questions).map(asObj).filter((item): item is Json => Boolean(item));
      const fields = questions.map((question) => {
        const id = str(question.id) ?? "answer";
        const options = arr(question.options).map(asObj).filter((item): item is Json => Boolean(item)).map((option) => {
          const label = str(option.label) ?? textFromUnknown(option);
          return { value: label, label, ...(str(option.description) ? { description: str(option.description) } : {}) };
        }).filter((option) => option.value);
        return {
          key: id,
          type: "string",
          title: str(question.header) ?? str(question.question) ?? id,
          description: str(question.question) ?? str(question.header) ?? undefined,
          ...(options.length ? { options } : {}),
          ...(question.isOther === true ? { custom: true, placeholder: "Other answer" } : {}),
          required: false,
        };
      });
      const request: ChatV2QuestionRequest = {
        id: requestId,
        sessionID: threadId,
        title: str(questions[0]?.header) ?? str(questions[0]?.question) ?? "Codex question",
        fields,
        metadata: { ...params, codexMethod: method },
      };
      const pending: PendingRequest = {
        serverKey: streamKey,
        rpcId,
        streamKey,
        threadId,
        turnId: str(params.turnId) ?? str(params.turn_id),
        kind: "question",
        method,
        params,
      };
      state.pendingRequests.set(requestId, pending);
      this.pendingRequests.set(this.requestKey(streamKey, rpcId), pending);
      if (!state.pendingQuestions.some((item) => item.id === requestId)) state.pendingQuestions.push(request);
      state.status = "needs-input";
      this.emit("event", { type: "question", projectName: state.projectName, sessionId: threadId, request });
      this.emitSession(state);
      return;
    }

    if (method === "item/permissions/requestApproval") {
      // MVP: per-tool permission requests are declined rather than blocking the turn.
      this.respond(server, rpcId, { permissions: {} });
      return;
    }

    this.log(`unsupported Codex server request: ${method}`);
    if (method.includes("requestApproval")) this.respond(server, rpcId, { decision: "decline" });
    else if (method.includes("elicitation")) this.respond(server, rpcId, { action: "decline", content: null });
    else this.respondError(server, rpcId, `Unsupported request: ${method}`);
  }

  async replyPermission(threadId: string, requestId: string, reply: "once" | "always" | "reject", projectName?: string): Promise<void> {
    const pending = this.findPendingRequest(threadId, requestId, projectName);
    if (!pending) throw new Error("No pending Codex approval for this request.");
    const server = this.servers.get(pending.serverKey);
    if (!server) throw new Error("Codex app-server is not running.");
    const decision = reply === "once" ? "accept" : reply === "always" ? "acceptForSession" : "decline";
    this.respond(server, pending.rpcId, { decision });
    this.clearPendingRequest(pending);
  }

  async replyQuestion(threadId: string, questionId: string, answer: unknown, projectName?: string): Promise<void> {
    const pending = this.findPendingRequest(threadId, questionId, projectName);
    if (!pending) throw new Error("No pending Codex question for this request.");
    const server = this.servers.get(pending.serverKey);
    if (!server) throw new Error("Codex app-server is not running.");
    const answerObj = asObj(answer) ?? {};
    const answers: Record<string, { answers: string[] }> = {};
    const questions = arr(pending.params.questions).map(asObj).filter((item): item is Json => Boolean(item));
    for (const question of questions) {
      const id = str(question.id);
      if (!id || !(id in answerObj)) continue;
      const raw = answerObj[id];
      const values = (Array.isArray(raw) ? raw : [raw]).flatMap((value) => {
        if (Array.isArray(value)) return value;
        return [value];
      }).map((value) => typeof value === "string" ? value : String(value ?? "")).filter(Boolean);
      if (values.length) answers[id] = { answers: values };
    }
    if (!Object.keys(answers).length) {
      // Fallback for free-form answers keyed by "answer" or raw values.
      for (const question of questions) {
        const id = str(question.id);
        if (!id) continue;
        const raw = answerObj[id] ?? answerObj.answer ?? Object.values(answerObj)[0];
        if (raw === undefined || raw === null || raw === "") continue;
        const values = (Array.isArray(raw) ? raw : [raw]).map(String).filter(Boolean);
        if (values.length) answers[id] = { answers: values };
      }
    }
    this.respond(server, pending.rpcId, { answers });
    this.clearPendingRequest(pending);
  }

  private findPendingRequest(threadId: string, requestId: string, projectName?: string): PendingRequest | undefined {
    if (projectName) {
      const state = this.threads.get(this.threadKey(projectName, threadId));
      const fromState = state?.pendingRequests.get(requestId);
      if (fromState) return fromState;
    }
    return [...this.pendingRequests.values()].find((request) => request.threadId === threadId && String(request.rpcId) === requestId);
  }

  private clearPendingRequest(pending: PendingRequest): void {
    const key = this.requestKey(pending.streamKey, pending.rpcId);
    this.pendingRequests.delete(key);
    const state = this.threads.get(this.threadKey(this.projectNameForThread(pending.threadId), pending.threadId));
    if (!state) return;
    state.pendingRequests.delete(String(pending.rpcId));
    state.pendingPermissions = state.pendingPermissions.filter((item) => item.id !== String(pending.rpcId));
    state.pendingQuestions = state.pendingQuestions.filter((item) => item.id !== String(pending.rpcId));
    if (pending.kind === "permission") {
      this.emit("event", { type: "permission-resolved", projectName: state.projectName, sessionId: state.threadId, requestId: String(pending.rpcId) });
    } else {
      this.emit("event", { type: "question-resolved", projectName: state.projectName, sessionId: state.threadId, requestId: String(pending.rpcId) });
    }
    if (state.status === "needs-input" && !state.pendingPermissions.length && !state.pendingQuestions.length) {
      state.status = state.activeTurnId ? "running" : (state.lastTurn ? "completed" : "idle");
    }
    this.emitSession(state);
  }

  private projectNameForThread(threadId: string): string {
    for (const state of this.threads.values()) if (state.threadId === threadId) return state.projectName;
    return "";
  }

  // ---------------------------------------------------------------------------------------
  // Thread state, usage ledger and snapshots
  // ---------------------------------------------------------------------------------------

  private ensureThreadState(projectName: string, threadId: string, cwd: string): CodexThreadState {
    const key = this.threadKey(projectName, threadId);
    let state = this.threads.get(key);
    if (!state) {
      state = {
        projectName,
        threadId,
        cwd,
        status: "idle",
        messages: new Map(),
        ledger: { cumulative: emptyUsage(), known: false, tasks: new Map(), taskOrder: [] },
        turns: new Map(),
        pendingPermissions: [],
        pendingQuestions: [],
        pendingRequests: new Map(),
        historyLoaded: false,
        loaded: false,
      };
      this.threads.set(key, state);
      this.threadServers.set(this.threadKey(projectName, threadId), projectName);
    }
    return state;
  }

  private ensureLedger(state: CodexThreadState): CodexThreadLedger {
    return state.ledger;
  }

  private createTask(state: CodexThreadState, opts: { id?: string; turnId?: string; prompt?: string; startedAt?: number; activate?: boolean }): CodexTaskRecord {
    const ledger = state.ledger;
    let task = opts.id ? ledger.tasks.get(opts.id) : undefined;
    if (task) {
      if (opts.prompt && !task.prompt) task.prompt = opts.prompt;
      if (task.startedAt === undefined && opts.startedAt !== undefined) task.startedAt = opts.startedAt;
      if (opts.turnId && !task.turnId) task.turnId = opts.turnId;
      if (opts.activate && !task.closed && ledger.currentTaskId !== task.id) this.activateTask(state, task.id, opts.startedAt);
      return task;
    }
    const id = opts.id ?? `task_${randomUUID()}`;
    task = {
      id,
      ...(opts.turnId ? { turnId: opts.turnId } : {}),
      ...(opts.prompt ? { prompt: opts.prompt } : {}),
      ...(opts.startedAt !== undefined ? { startedAt: opts.startedAt } : {}),
      order: ledger.taskOrder.length,
      incremental: emptyUsage(),
      subagentIds: new Set<string>(),
    };
    ledger.tasks.set(id, task);
    ledger.taskOrder.push(id);
    if (opts.activate) this.activateTask(state, id, opts.startedAt);
    return task;
  }

  private activateTask(state: CodexThreadState, taskId: string, at?: number): void {
    const ledger = state.ledger;
    const task = ledger.tasks.get(taskId);
    if (!task || task.closed) return;
    const previousId = ledger.currentTaskId;
    if (previousId && previousId !== taskId) {
      const previous = ledger.tasks.get(previousId);
      if (previous && !previous.closed) {
        previous.finalOrchestrator = this.taskOrchestratorUsage(state, previous);
        previous.closed = true;
        if (previous.completedAt === undefined) previous.completedAt = at ?? task.startedAt ?? this.now();
      }
    }
    ledger.currentTaskId = taskId;
    task.finalOrchestrator = undefined;
    if (ledger.known) {
      if (task.base === undefined) task.base = subtractUsage(ledger.cumulative, task.incremental);
    } else {
      task.base = undefined;
    }
  }

  private taskOrchestratorUsage(state: CodexThreadState, task: CodexTaskRecord): ChatV2Usage {
    if (task.finalOrchestrator) return cloneUsage(task.finalOrchestrator);
    if (task.base && state.ledger.known) return subtractUsage(state.ledger.cumulative, task.base);
    return cloneUsage(task.incremental);
  }

  private sortedTasks(ledger: CodexThreadLedger): CodexTaskRecord[] {
    return ledger.taskOrder
      .map((id) => ledger.tasks.get(id))
      .filter((task): task is CodexTaskRecord => Boolean(task))
      .sort((left, right) => (left.startedAt ?? 0) - (right.startedAt ?? 0) || left.order - right.order || left.id.localeCompare(right.id));
  }

  private childThreadIds(projectName: string, threadId: string): Set<string> {
    const result = new Set<string>();
    const queue = [threadId];
    while (queue.length) {
      const current = queue.shift()!;
      if (result.has(current)) continue;
      for (const [child, parent] of this.threadParents) {
        if (parent !== current) continue;
        if (!this.threads.has(this.threadKey(projectName, child))) continue;
        if (!result.has(child)) { result.add(child); queue.push(child); }
      }
    }
    return result;
  }

  private threadOwnUsage(state: CodexThreadState): ChatV2Usage {
    return cloneUsage(state.ledger.cumulative);
  }

  private sessionUsageState(state: CodexThreadState): { usage?: ChatV2SessionUsage; tasks?: ChatV2TaskUsage[] } {
    const own = this.threadOwnUsage(state);
    const children = this.childThreadIds(state.projectName, state.threadId);
    const childUsages = [...children].map((childId) => this.threads.get(this.threadKey(state.projectName, childId))).filter((child): child is CodexThreadState => Boolean(child)).map((child) => this.threadOwnUsage(child));
    const subagentsTotal = sumUsage(childUsages);
    const total = addUsage(own, subagentsTotal);
    if (!hasUsage(total) && !state.ledger.known) return {};
    const usage: ChatV2SessionUsage = { total, orchestrator: own, subagents: subagentsTotal };
    const tasks: ChatV2TaskUsage[] = [];
    if (!state.parentThreadId) {
      for (const task of this.sortedTasks(state.ledger)) {
        const orchestrator = this.taskOrchestratorUsage(state, task);
        const subagents = [...task.subagentIds].map((childId) => this.subagentUsage(state.projectName, childId)).filter((item): item is ChatV2TaskUsage["subagents"][number] => Boolean(item));
        const taskTotal = addUsage(orchestrator, sumUsage(subagents.map((subagent) => subagent.usage)));
        tasks.push({
          id: task.id,
          ...(task.prompt ? { prompt: task.prompt } : {}),
          ...(task.startedAt !== undefined ? { startedAt: task.startedAt } : {}),
          ...(task.completedAt !== undefined ? { completedAt: task.completedAt } : {}),
          orchestrator,
          subagents,
          total: taskTotal,
        });
      }
    }
    return { usage, ...(tasks.length ? { tasks } : {}) };
  }

  private terminalStatusFromThreadState(state: CodexThreadState): ChatV2SubagentStatus | undefined {
    if (state.activeTurnId || state.status === "running" || state.status === "starting" || state.status === "waiting" || state.status === "needs-input") return undefined;
    const outcome = state.lastTurn?.outcome;
    if (outcome === "failed" || outcome === "cancelled" || outcome === "completed") return outcome;
    if (state.status === "failed" || state.status === "cancelled" || state.status === "completed") return state.status;
    return undefined;
  }

  private effectiveSubagentStatus(child: CodexThreadState): ChatV2SubagentStatus {
    if (isTerminalSubagentStatus(child.subagentStatus)) return child.subagentStatus!;
    const derived = this.terminalStatusFromThreadState(child);
    return derived ?? child.subagentStatus ?? "running";
  }

  private subagentUsage(projectName: string, childThreadId: string): ChatV2TaskUsage["subagents"][number] | undefined {
    const child = this.threads.get(this.threadKey(projectName, childThreadId));
    if (!child) return undefined;
    return {
      sessionId: childThreadId,
      ...(child.parentThreadId ? { parentSessionId: child.parentThreadId } : {}),
      ...(child.subagentAgent ? { agent: child.subagentAgent } : {}),
      ...(child.title ? { title: child.title } : {}),
      ...(child.subagentDescription ? { description: child.subagentDescription } : {}),
      status: child.parentThreadId ? this.effectiveSubagentStatus(child) : child.subagentStatus,
      usage: this.threadOwnUsage(child),
    };
  }

  private subagentsFor(state: CodexThreadState): ChatV2Subagent[] {
    const direct = [...this.threadParents.entries()].filter(([child, parent]) => parent === state.threadId && this.threads.has(this.threadKey(state.projectName, child))).map(([child]) => child);
    return direct.map((childId) => {
      const child = this.threads.get(this.threadKey(state.projectName, childId))!;
      return {
        sessionId: childId,
        parentSessionId: state.threadId,
        ...(child.subagentAgent ? { agent: child.subagentAgent } : {}),
        ...(child.subagentDescription ? { description: child.subagentDescription } : {}),
        ...(child.title ? { title: child.title } : {}),
        status: this.effectiveSubagentStatus(child),
        ...(child.subagentStartedAt !== undefined ? { startedAt: child.subagentStartedAt } : {}),
        ...(child.updatedAt !== undefined ? { updatedAt: child.updatedAt } : {}),
        ...(child.subagentCompletedAt !== undefined ? { completedAt: child.subagentCompletedAt } : {}),
        ...(hasUsage(this.threadOwnUsage(child)) ? { usage: this.threadOwnUsage(child) } : {}),
      };
    });
  }

  private reconcileInactiveSubagents(state: CodexThreadState): void {
    if (state.activeTurnId) return;
    if (state.status === "running" || state.status === "starting" || state.status === "waiting" || state.status === "needs-input") return;
    const outcome: ChatV2TurnOutcome = state.status === "failed" ? "failed" : state.status === "cancelled" ? "cancelled" : "completed";
    this.finalizeLingeringSubagents(state, outcome, state.lastTurn?.endedAt ?? this.now());
  }

  stateSnapshot(state: CodexThreadState): ChatV2SessionState {
    // History/cache loading can resurrect a subagent that never received child events or whose
    // parent turn ended long ago. Never expose a non-terminal child on an inactive root.
    this.reconcileInactiveSubagents(state);
    const usageState = this.sessionUsageState(state);
    const snapshot: ChatV2SessionState = {
      sessionId: state.threadId,
      status: state.status,
      ...(state.title ? { title: state.title } : {}),
      ...(state.updatedAt !== undefined ? { updatedAt: state.updatedAt } : {}),
      ...(state.error ? { error: state.error } : {}),
      ...(state.model ? { model: state.model } : {}),
      ...(state.contextUsage ? { contextUsage: state.contextUsage } : {}),
      ...(state.lastTurn ? { lastTurn: state.lastTurn } : {}),
      subagents: this.subagentsFor(state),
      backgroundJobs: [],
      ...(usageState.usage ? { usage: usageState.usage } : {}),
      ...(usageState.tasks?.length ? { tasks: usageState.tasks } : {}),
      pendingPermissions: [...state.pendingPermissions],
      pendingQuestions: [...state.pendingQuestions],
    };
    return snapshot;
  }

  private sortedMessages(state: CodexThreadState): ChatV2Message[] {
    return [...state.messages.values()]
      .map((message) => ({ ...message, parts: [...message.parts] }))
      .sort((left, right) => messageTime(left) - messageTime(right) || left.id.localeCompare(right.id));
  }

  private snapshotFor(state: CodexThreadState): ChatV2Snapshot {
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
      hasOlderHistory: false,
    };
  }

  private emitSession(state: CodexThreadState, updatedAt?: number, opts?: { usageOnly?: boolean; notify?: boolean }): void {
    if (updatedAt !== undefined) state.updatedAt = updatedAt;
    const event: ChatV2Event = {
      type: "session",
      projectName: state.projectName,
      sessionId: state.threadId,
      state: this.stateSnapshot(state),
      ...(opts?.notify === false || opts?.usageOnly ? { notify: false } : {}),
      ...(opts?.usageOnly ? { usageOnly: true } : {}),
    };
    this.emit("event", event);
    this.scheduleCache(state);
  }

  private emitSnapshot(state: CodexThreadState): ChatV2Snapshot {
    const snapshot = this.snapshotFor(state);
    this.emit("event", { type: "snapshot", projectName: state.projectName, sessionId: state.threadId, source: "server", snapshot });
    this.scheduleCache(state);
    return snapshot;
  }

  private emitMessage(state: CodexThreadState, message: ChatV2Message): void {
    state.messages.set(message.id, message);
    this.emit("event", { type: "message-upsert", projectName: state.projectName, sessionId: state.threadId, message });
  }

  private emitPart(state: CodexThreadState, message: ChatV2Message, part: ChatV2Part): void {
    const index = message.parts.findIndex((item) => item.id === part.id);
    if (index < 0) message.parts = [...message.parts, part];
    else message.parts = message.parts.map((item, i) => i === index ? part : item);
    state.messages.set(message.id, message);
    this.emit("event", { type: "part-upsert", projectName: state.projectName, sessionId: state.threadId, messageId: message.id, part });
  }

  private updateMessage(state: CodexThreadState, message: ChatV2Message): void {
    state.messages.set(message.id, message);
    this.emit("event", { type: "message-upsert", projectName: state.projectName, sessionId: state.threadId, message });
  }

  // ---------------------------------------------------------------------------------------
  // Thread lifecycle and history
  // ---------------------------------------------------------------------------------------

  async ensureThread(projectName: string, cwd: string, existingThreadId?: string, title?: string, model?: string): Promise<{ id: string; title?: string }> {
    const server = await this.ensureServer(projectName, cwd);
    if (existingThreadId) {
      const state = this.ensureThreadState(projectName, existingThreadId, cwd);
      this.threadServers.set(this.threadKey(projectName, existingThreadId), server.key);
      server.threads.add(existingThreadId);
      if (!state.loaded) {
        try {
          const result = await this.resumeThread(server, projectName, {
            threadId: existingThreadId,
            ...(model ? { model } : {}),
            cwd,
          });
          this.applyThreadPayload(state, result, server);
          state.loaded = true;
        } catch (error) {
          if (isMissingCodexThreadError(error)) {
            this.log(`thread/resume: thread missing, recreating project=${projectName} lostThread=${existingThreadId}: ${errorMessageOf(error)}`);
            const recreated = await this.recreateMissingThread(projectName, cwd, existingThreadId, title, model);
            return { id: recreated.id, ...(recreated.title ? { title: recreated.title } : {}) };
          }
          this.log(`thread/resume failed thread=${existingThreadId}: ${errorMessageOf(error)}`);
          throw error;
        }
      }
      return { id: existingThreadId, ...(state.title ? { title: state.title } : title ? { title } : {}) };
    }
    const created = await this.startThread(projectName, cwd, title, model);
    return { id: created.id, ...(created.title ? { title: created.title } : {}) };
  }

  private async withWindowsSandboxFallback<T>(
    projectName: string,
    action: string,
    send: (sandboxMode: string | undefined) => Promise<T>,
  ): Promise<T> {
    const explicit = this.projectSandboxModes.get(projectName);
    const preferred = this.windowsSandboxOverrides.get(projectName);
    const candidates: Array<string | undefined> = explicit
      ? [explicit]
      : preferred
        ? [preferred, ...WINDOWS_SANDBOX_FALLBACKS.filter((mode) => mode !== preferred)]
        : [undefined, ...WINDOWS_SANDBOX_FALLBACKS];
    let lastError: unknown;
    for (let index = 0; index < candidates.length; index += 1) {
      const mode = candidates[index];
      try {
        const result = await send(mode);
        if (!explicit) {
          if (mode && mode !== "none") this.windowsSandboxOverrides.set(projectName, mode);
          else this.windowsSandboxOverrides.delete(projectName);
        }
        if (index > 0 && mode) this.log(`${action} succeeded with ${mode} Windows sandbox project=${projectName}`);
        return result;
      } catch (error) {
        lastError = error;
        if (!isCodexWindowsSandboxError(error)) throw error;
        const nextMode = candidates[index + 1];
        if (!nextMode) break;
        this.log(`${action} Windows sandbox failed with mode=${mode ?? "default"}, retrying with ${nextMode} project=${projectName}: ${errorMessageOf(error)}`);
      }
    }
    throw lastError instanceof Error ? lastError : new Error(String(lastError));
  }

  private threadSandboxParams(sandboxMode: string | undefined): { config?: Record<string, unknown>; sandbox?: string } {
    if (sandboxMode === "none") return { sandbox: "danger-full-access" };
    return sandboxMode ? { config: { "windows.sandbox": sandboxMode } } : {};
  }

  private async resumeThread(server: CodexServer, projectName: string, params: Record<string, unknown>): Promise<unknown> {
    const baseConfig = asObj(params.config) ?? {};
    return this.withWindowsSandboxFallback(projectName, "thread/resume", (sandboxMode) => {
      const sandboxParams = this.threadSandboxParams(sandboxMode);
      const config = sandboxParams.config ? { ...baseConfig, ...sandboxParams.config } : baseConfig;
      return this.request(server, "thread/resume", {
        ...params,
        ...(Object.keys(config).length ? { config } : {}),
        ...(sandboxParams.sandbox ? { sandbox: sandboxParams.sandbox } : {}),
      }, 60_000);
    });
  }

  /** Start a fresh Codex thread; used for new chats and for recovering a lost thread id. */
  private async startThread(projectName: string, cwd: string, title?: string, model?: string): Promise<{ id: string; title?: string }> {
    const server = await this.ensureServer(projectName, cwd);
    const result = await this.withWindowsSandboxFallback(projectName, "thread/start", (sandboxMode) => {
      const sandboxParams = this.threadSandboxParams(sandboxMode);
      return this.request(server, "thread/start", {
        cwd,
        ...(model ? { model } : {}),
        ...sandboxParams,
        serviceName: "opencode_manager",
        dynamicTools: [OPENCODE_DELEGATE_TOOL],
      }, 60_000);
    });
    const thread = asObj(asObj(result)?.thread);
    const id = str(thread?.id);
    if (!id) throw new Error("Codex did not return a thread id.");
    const state = this.ensureThreadState(projectName, id, cwd);
    this.threadServers.set(this.threadKey(projectName, id), server.key);
    server.threads.add(id);
    state.loaded = true;
    state.status = "idle";
    this.applyThreadPayload(state, result, server);
    if (title && title !== "New session") state.title = title;
    return { id, ...(state.title ? { title: state.title } : {}) };
  }

  /**
   * Recreate a Codex thread that vanished on the server (deleted / wiped state) behind the same
   * local chat. Existing in-memory or cached messages are carried into the new thread so the chat
   * keeps its timeline instead of failing every prompt with `thread not found`.
   */
  async recreateMissingThread(projectName: string, cwd: string, lostThreadId: string, title?: string, model?: string): Promise<{ id: string; title?: string; recoveredFrom: string }> {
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
    this.threadServers.delete(oldKey);
    try {
      this.servers.get(projectName)?.threads.delete(lostThreadId);
    } catch { /* server may be gone */ }
    const created = await this.startThread(projectName, cwd, title, model);
    const nextState = this.ensureThreadState(projectName, created.id, cwd);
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
      if (oldCache) this.seedCachedUsage(nextState, oldCache);
    }
    if (this.cache) {
      await this.cache.removeKey(this.cacheKey(projectName, lostThreadId)).catch(() => undefined);
      if (sourceMessages.length) {
        await this.saveCache(nextState).catch((error) => this.log(`cache migrate failed project=${projectName} from=${lostThreadId} to=${created.id}: ${errorMessageOf(error)}`));
      }
    }
    this.log(`thread recreated project=${projectName} lostThread=${lostThreadId} newThread=${created.id} carriedMessages=${sourceMessages.length}`);
    return { ...created, recoveredFrom: lostThreadId };
  }

  private applyThreadPayload(state: CodexThreadState, rawResult: unknown, server: CodexServer): void {
    const result = asObj(rawResult) ?? {};
    const thread = asObj(result.thread) ?? result;
    const title = str(thread.name) ?? str(thread.title) ?? str(thread.preview);
    if (title) state.title = title;
    const updatedAt = timestampMs(thread.updatedAt ?? thread.updated_at) ?? timestampMs(asObj(thread.time)?.updated);
    if (updatedAt !== undefined) state.updatedAt = updatedAt;
    const model = str(result.model) ?? str(thread.model);
    const effort = str(result.reasoningEffort) ?? str(result.reasoning_effort)
      ?? str(thread.reasoningEffort) ?? str(thread.reasoning_effort);
    if (model) {
      state.model = {
        providerID: str(result.modelProvider) ?? str(thread.modelProvider) ?? "codex",
        id: model,
        ...(effort ? { variant: effort } : {}),
      };
    } else if (effort && state.model) {
      state.model = { ...state.model, variant: effort };
    }
    const turns = arr(thread.turns);
    if (turns.length) this.importHistoryTurns(state, turns);
    const parentId = str(thread.parentThreadId) ?? str(thread.parent_thread_id);
    if (parentId && parentId !== state.threadId) this.registerSubagentThread(state.projectName, parentId, state.threadId, {
      agent: str(thread.agentNickname) ?? str(thread.agentRole) ?? undefined,
      title,
      status: this.subagentStatusForThread(thread),
    });
    state.historyLoaded = true;
    state.loaded = true;
    if (!state.activeTurnId) {
      const lastTurn = [...state.turns.values()].filter((turn) => turn.outcome).sort((a, b) => (a.startedAt ?? 0) - (b.startedAt ?? 0)).at(-1);
      if (lastTurn?.outcome) {
        state.status = lastTurn.outcome === "completed" ? "completed" : lastTurn.outcome === "failed" ? "failed" : "cancelled";
      } else if (turns.length) {
        state.status = "completed";
      }
      if (thread.status && typeof thread.status === "object") {
        const type = str(asObj(thread.status)?.type);
        if (type === "active" || type === "running") state.status = "running";
      }
    }
    this.threadServers.set(this.threadKey(state.projectName, state.threadId), server.key);
  }

  private subagentStatusForThread(thread: Json): ChatV2SubagentStatus {
    const status = thread.status;
    if (typeof status === "string") {
      if (status === "failed") return "failed";
      if (status === "cancelled" || status === "interrupted") return "cancelled";
      if (status === "completed" || status === "idle" || status === "notLoaded") return "completed";
      return "running";
    }
    const type = str(asObj(status)?.type);
    if (type === "failed") return "failed";
    if (type === "cancelled" || type === "interrupted") return "cancelled";
    if (type === "idle" || type === "notLoaded" || type === "completed") return "completed";
    return "running";
  }

  private importHistoryTurns(state: CodexThreadState, turns: unknown[]): void {
    const existingMessages = new Set(state.messages.keys());
    for (const rawTurn of turns) {
      const turn = asObj(rawTurn);
      if (!turn) continue;
      const turnId = str(turn.id) ?? `turn_${randomUUID()}`;
      const startedAt = timestampMs(turn.startedAt ?? turn.started_at) ?? state.updatedAt ?? this.now();
      const completedAt = timestampMs(turn.completedAt ?? turn.completed_at);
      const status = str(turn.status);
      const outcome = status === "completed" ? "completed" : status === "interrupted" ? "cancelled" : status === "failed" ? "failed" : undefined;
      state.turns.set(turnId, { turnId, startedAt, ...(completedAt !== undefined ? { completedAt } : {}), ...(outcome ? { outcome } : {}) });
      if (outcome) {
        const durationMs = num(turn.durationMs) ?? (completedAt !== undefined ? Math.max(0, completedAt - startedAt) : undefined);
        if (durationMs !== undefined) state.lastTurn = { startedAt, endedAt: completedAt ?? startedAt + durationMs, durationMs, outcome };
      }
      let taskId: string | undefined;
      const items = arr(turn.items);
      for (let index = 0; index < items.length; index++) {
        const item = asObj(items[index]);
        if (!item) continue;
        const itemId = str(item.id) ?? `${turnId}:item:${index}`;
        const itemAt = timestampMs(item.startedAtMs ?? item.started_at_ms) ?? startedAt + index;
        if (str(item.type) === "userMessage" && !taskId) {
          const text = contentTexts(item.content);
          taskId = itemId;
          const task = this.createTask(state, { id: itemId, turnId, prompt: text.slice(0, 500), startedAt: itemAt });
          task.completedAt = completedAt;
          task.closed = true;
          task.rootDone = outcome === "completed" || outcome === "failed" || outcome === "cancelled";
          task.finalOrchestrator = cloneUsage(task.incremental);
          const turnRecord = state.turns.get(turnId);
          if (turnRecord) turnRecord.taskId = taskId;
        }
        if (existingMessages.has(itemId)) continue;
        this.applyCodexItem(state, item, { history: true, createdAt: itemAt, turnId });
      }
      if (!taskId) {
        taskId = `turn_${turnId}`;
        const task = this.createTask(state, { id: taskId, turnId, startedAt });
        task.completedAt = completedAt;
        task.closed = true;
        task.rootDone = Boolean(outcome);
        const turnRecord = state.turns.get(turnId);
        if (turnRecord) turnRecord.taskId = taskId;
      }
    }
  }

  async getSnapshot(projectName: string, cwd: string, threadId: string): Promise<ChatV2Snapshot> {
    const server = await this.ensureServer(projectName, cwd);
    const state = this.ensureThreadState(projectName, threadId, cwd);
    this.threadServers.set(this.threadKey(projectName, threadId), server.key);
    server.threads.add(threadId);
    if (!state.loaded || !state.historyLoaded) {
      try {
        const result = await this.resumeThread(server, projectName, {
          threadId,
          ...(state.model?.id ? { model: state.model.id } : {}),
          cwd,
        });
        this.applyThreadPayload(state, result, server);
      } catch (error) {
        this.log(`thread/resume failed thread=${threadId}: ${errorMessageOf(error)}`);
        try {
          const read = await this.request(server, "thread/read", { threadId, includeTurns: true }, 60_000);
          this.applyThreadPayload(state, read, server);
        } catch (readError) {
          this.log(`thread/read failed thread=${threadId}: ${errorMessageOf(readError)}`);
          const cached = await this.loadCachedSnapshot(projectName, threadId);
          if (cached) return cached;
          throw error;
        }
      }
    }
    if (!state.cacheSeeded) {
      state.cacheSeeded = true;
      const cached = await this.cache?.load(this.cacheKey(projectName, threadId)).catch(() => undefined);
      if (cached) {
        this.seedCachedUsage(state, cached);
        if (cached.preserveLocal && cached.messages.length) {
          for (const message of cached.messages) {
            if (state.messages.has(message.id)) continue;
            state.messages.set(message.id, {
              ...message,
              sessionId: threadId,
              parts: (message.parts ?? []).map((part) => ({ ...part, sessionId: threadId, messageId: message.id })),
            });
          }
          state.preserveLocal = true;
        }
      }
    }
    const snapshot = this.emitSnapshot(state);
    return snapshot;
  }

  /** Attach the hidden OpenCode worker's live transcript to its Codex delegation card. */
  updateDelegationProgress(projectName: string, threadId: string, callId: string, messages: ChatV2Message[]): void {
    const state = this.threads.get(this.threadKey(projectName, threadId));
    if (!state) return;
    let message = state.messages.get(callId);
    let part = message?.parts.find((item) => item.id === `${callId}:tool`);
    if (!message || !part) {
      for (const candidate of [...state.messages.values()].reverse()) {
        const found = candidate.parts.find((item) => item.kind === "tool" && item.toolName === "opencode");
        if (!found) continue;
        message = candidate;
        part = found;
        break;
      }
    }
    if (!message || !part) return;
    const metadata = asObj(part.metadata) ?? {};
    this.emitPart(state, message, {
      ...part,
      metadata: { ...metadata, delegationMessages: messages },
      updatedAt: this.now(),
    });
    this.relayDelegationMessages(state, callId, messages);
  }

  /**
   * Surface short finalized OpenCode worker messages directly in the parent Codex chat while the
   * delegation is still running, instead of hiding them inside the collapsed work log.
   */
  private relayDelegationMessages(state: CodexThreadState, callId: string, messages: ChatV2Message[]): void {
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

  private seedCachedUsage(state: CodexThreadState, entry: ChatV2CacheEntry): void {
    if (entry.usage) {
      const own = cloneUsage(entry.usage.orchestrator);
      if (hasUsage(own) || entry.usage.total) {
        state.ledger.cumulative = state.ledger.known ? maxUsage(own, state.ledger.cumulative) : own;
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
          subagentIds: new Set<string>(),
        };
        state.ledger.tasks.set(cachedTask.id, record);
        state.ledger.taskOrder.push(cachedTask.id);
      }
      if (hasUsage(cachedTask.orchestrator) && (!record.finalOrchestrator || !hasUsage(record.finalOrchestrator))) {
        record.finalOrchestrator = cloneUsage(cachedTask.orchestrator);
      }
      if (cachedTask.completedAt !== undefined && record.completedAt === undefined) record.completedAt = cachedTask.completedAt;
      if (!record.closed && state.ledger.currentTaskId !== record.id) record.closed = true;
      for (const subagent of cachedTask.subagents) {
        const parentId = subagent.parentSessionId ?? state.threadId;
        if (subagent.sessionId !== state.threadId) {
          const existing = this.threads.get(this.threadKey(state.projectName, subagent.sessionId));
          const knownTerminal = existing
            ? (isTerminalSubagentStatus(existing.subagentStatus) ? existing.subagentStatus! : this.terminalStatusFromThreadState(existing))
            : undefined;
          let status: ChatV2SubagentStatus = subagent.status === "failed" || subagent.status === "cancelled" || subagent.status === "completed" || subagent.status === "waiting" || subagent.status === "running"
            ? subagent.status
            : "completed";
          const parentActive = state.status === "running" || state.status === "starting" || state.status === "waiting" || state.status === "needs-input" || Boolean(state.activeTurnId);
          // A cached "running"/"waiting" child from the previous process has no live event source
          // anymore; do not resurrect a permanent spinner when the thread is loaded later.
          if ((status === "running" || status === "waiting") && !parentActive) status = "completed";
          if (knownTerminal && (status === "running" || status === "waiting")) status = knownTerminal;
          this.registerSubagentThread(state.projectName, parentId, subagent.sessionId, {
            ...(subagent.agent ? { agent: subagent.agent } : {}),
            ...(subagent.title ? { title: subagent.title } : {}),
            ...(subagent.description ? { description: subagent.description } : {}),
            status,
          });
          const child = this.ensureThreadState(state.projectName, subagent.sessionId, state.cwd);
          const usage = cloneUsage(subagent.usage);
          if (hasUsage(usage)) {
            child.ledger.cumulative = child.ledger.known ? maxUsage(usage, child.ledger.cumulative) : usage;
            child.ledger.known = true;
          }
        }
        record.subagentIds.add(subagent.sessionId);
      }
    }
  }

  async loadOlderHistory(projectName: string, cwd: string, threadId: string): Promise<ChatV2Snapshot> {
    const state = this.threads.get(this.threadKey(projectName, threadId));
    if (state) return this.snapshotFor(state);
    return this.getSnapshot(projectName, cwd, threadId);
  }

  cachedSession(projectName: string, threadId: string): { messages: ChatV2Message[]; state: ChatV2SessionState } | undefined {
    const state = this.threads.get(this.threadKey(projectName, threadId));
    if (!state || !state.messages.size) return undefined;
    return { messages: this.sortedMessages(state), state: this.stateSnapshot(state) };
  }

  /** In-memory or on-disk snapshot used when the Codex server cannot resume a thread right now. */
  async cachedSnapshot(projectName: string, threadId: string): Promise<ChatV2Snapshot | undefined> {
    if (!threadId) return undefined;
    const state = this.threads.get(this.threadKey(projectName, threadId));
    if (state && state.messages.size) return this.snapshotFor(state);
    return this.loadCachedSnapshot(projectName, threadId);
  }

  hasHistory(projectName: string, threadId: string): boolean {
    return Boolean(this.threads.get(this.threadKey(projectName, threadId))?.historyLoaded);
  }

  async prompt(
    projectName: string,
    cwd: string,
    threadId: string,
    prompt: string,
    _messageId?: string,
    model?: string,
    effort?: string,
    serviceTier?: string,
    summary?: string,
  ): Promise<{ userMessageId: string }> {
    const server = await this.ensureServer(projectName, cwd);
    const state = this.ensureThreadState(projectName, threadId, cwd);
    this.threadServers.set(this.threadKey(projectName, threadId), server.key);
    server.threads.add(threadId);
    server.focusThreadId = threadId;
    const localEchoId = `msg_codex_${randomUUID().replace(/-/g, "")}`;
    const createdAt = this.now();
    state.pendingLocalEcho = { id: localEchoId, text: prompt, createdAt };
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
    // Create and activate the task BEFORE sending the request: Codex can emit usage events
    // before its turn/start response arrives, and the baseline must exist first.
    const task = this.createTask(state, { id: localEchoId, prompt: prompt.slice(0, 500), startedAt: createdAt, activate: true });
    state.pendingTurnTaskId = task.id;
    // Surface work immediately: the app-server can take several seconds to answer turn/start.
    const previousStatus = state.status;
    const previousError = state.error;
    state.status = "running";
    state.error = undefined;
    state.updatedAt = createdAt;
    this.emitSession(state, createdAt);
    const rerouteVersion = state.modelRerouteVersion ?? 0;
    const turnResult = await this.request(server, "turn/start", {
      threadId,
      input: [{ type: "text", text: prompt }],
      cwd,
      ...(model ? { model } : {}),
      ...(effort ? { effort } : {}),
      // `null` explicitly clears a previously selected speed tier; omission would keep it.
      ...(serviceTier !== undefined ? { serviceTier: serviceTier.trim() || null } : {}),
      ...(summary !== undefined ? { summary: summary.trim() || "auto" } : {}),
    }, 60_000).catch((error) => {
      state.pendingLocalEcho = undefined;
      state.pendingTurnTaskId = undefined;
      state.status = previousStatus;
      state.error = previousError;
      if (state.messages.delete(localEchoId)) {
        this.emit("event", { type: "message-remove", projectName, sessionId: threadId, messageId: localEchoId });
      }
      if (!state.ledger.tasks.has(localEchoId) || !hasUsage(this.taskOrchestratorUsage(state, state.ledger.tasks.get(localEchoId)!))) {
        state.ledger.tasks.delete(localEchoId);
        state.ledger.taskOrder = state.ledger.taskOrder.filter((id) => id !== localEchoId);
        if (state.ledger.currentTaskId === localEchoId) state.ledger.currentTaskId = undefined;
      }
      this.emitSession(state, this.now());
      throw error;
    });
    const turn = asObj(asObj(turnResult)?.turn) ?? asObj(turnResult);
    const turnId = str(turn?.id) ?? `turn_${randomUUID()}`;
    server.focusThreadId = threadId;
    state.activeTurnId = turnId;
    state.pendingTurnTaskId = undefined;
    state.status = "running";
    state.error = undefined;
    state.updatedAt = createdAt;
    if (model || effort) {
      const serverRerouted = (state.modelRerouteVersion ?? 0) !== rerouteVersion;
      const modelId = serverRerouted && state.model?.id ? state.model.id : (model ?? state.model?.id);
      if (modelId) {
        const modelChanged = Boolean(model && state.model?.id && state.model.id !== model);
        const variant = effort ?? (serverRerouted || !modelChanged ? state.model?.variant : undefined);
        state.model = {
          providerID: state.model?.providerID ?? "codex",
          id: modelId,
          ...(variant ? { variant } : {}),
        };
      }
    }
    if (!this.ledgerHasTask(state, turnId)) {
      const currentTaskId = state.ledger.currentTaskId;
      if (currentTaskId && state.ledger.tasks.has(currentTaskId)) {
        const current = state.ledger.tasks.get(currentTaskId)!;
        current.turnId ??= turnId;
        state.turns.set(turnId, { turnId, taskId: current.id, startedAt: timestampMs(turn?.startedAt) ?? createdAt });
      } else {
        const nextTask = this.createTask(state, { id: turnId, turnId, prompt: prompt.slice(0, 500), startedAt: createdAt, activate: true });
        state.turns.set(turnId, { turnId, taskId: nextTask.id, startedAt: timestampMs(turn?.startedAt) ?? createdAt });
      }
    }
    this.emitSession(state, createdAt);
    return { userMessageId: localEchoId };
  }

  private ledgerHasTask(state: CodexThreadState, turnId: string): boolean {
    if (state.turns.has(turnId)) return true;
    return [...state.turns.values()].some((turn) => turn.turnId === turnId);
  }


  async compact(projectName: string, threadId: string): Promise<void> {
    const server = this.servers.get(projectName);
    if (!server) throw new Error("Codex app-server is not running.");
    await this.request(server, "thread/compact/start", { threadId }, 15_000);
  }

  async interrupt(projectName: string, _cwd: string, threadId: string): Promise<void> {
    const server = this.servers.get(projectName);
    if (!server) return;
    const state = this.threads.get(this.threadKey(projectName, threadId));
    const turnId = state?.activeTurnId;
    if (!turnId) return;
    await this.request(server, "turn/interrupt", { threadId, turnId }, 15_000).catch((error) => {
      this.log(`turn/interrupt failed thread=${threadId}: ${errorMessageOf(error)}`);
    });
  }

  async deleteSession(projectName: string, threadId: string): Promise<void> {
    const server = this.servers.get(projectName);
    if (server) {
      await this.request(server, "thread/delete", { threadId }, 15_000).catch(async (error) => {
        this.log(`thread/delete failed thread=${threadId}: ${errorMessageOf(error)}`);
        await this.request(server, "thread/archive", { threadId }, 15_000).catch(() => undefined);
      });
    }
    this.threads.delete(this.threadKey(projectName, threadId));
    this.cache?.removeKey(chatV2CacheKey(projectName, "local", threadId)).catch(() => undefined);
  }

  async listModelCatalog(projectName: string, cwd: string): Promise<ModelCatalogEntry[]> {
    try {
      const server = await this.ensureServer(projectName, cwd);
      const result = await this.request(server, "model/list", { limit: 100, includeHidden: false }, 20_000);
      const data = arr(asObj(result)?.data).map(asObj).filter((item): item is Json => Boolean(item));
      const entries: ModelCatalogEntry[] = [];
      for (const item of data) {
        const id = str(item.id) ?? str(item.model) ?? str(item.displayName);
        if (!id) continue;
        const variantDescriptions: Record<string, string> = {};
        const variants = arr(item.supportedReasoningEfforts).map((raw) => {
          const option = asObj(raw);
          const effort = str(option?.reasoningEffort) ?? str(option?.reasoning_effort) ?? str(raw);
          const description = str(option?.description);
          if (effort && description) variantDescriptions[effort] = description;
          return effort;
        }).filter((value): value is string => Boolean(value));
        const defaultVariant = str(item.defaultReasoningEffort) ?? str(item.default_reasoning_effort);
        const rawServiceTiers = arr(item.serviceTiers);
        const parsedServiceTiers = rawServiceTiers
          .map((raw) => {
            const tier = asObj(raw);
            const tierId = str(tier?.id);
            if (!tierId) return null;
            const name = str(tier?.name) ?? tierId;
            const description = str(tier?.description);
            return { id: tierId, name, ...(description ? { description } : {}) };
          })
          .filter((tier): tier is NonNullable<typeof tier> => Boolean(tier));
        // Older app-server builds exposed only the id list via `additionalSpeedTiers`.
        const legacyTiers = arr(item.additionalSpeedTiers ?? item.additional_speed_tiers)
          .map((raw) => str(raw))
          .filter((id): id is string => Boolean(id))
          .map((id) => ({ id, name: id === "fast" ? "Fast" : id }));
        const serviceTiers = parsedServiceTiers.length ? parsedServiceTiers : legacyTiers;
        const defaultServiceTier = str(item.defaultServiceTier) ?? str(item.default_service_tier);
        const description = str(item.description);
        const displayName = str(item.displayName) ?? str(item.display_name);
        const inputModalities = arr(item.inputModalities)
          .map((value) => str(value))
          .filter((value): value is string => Boolean(value));
        const upgradeInfo = asObj(item.upgradeInfo) ?? asObj(item.upgrade_info);
        const upgradeModel = str(item.upgrade) ?? str(upgradeInfo?.model);
        const upgradeMessage = str(upgradeInfo?.message) ?? str(upgradeInfo?.upgradeCopy) ?? str(upgradeInfo?.upgrade_copy);
        const isDefault = item.isDefault === true || item.is_default === true;
        entries.push({
          id,
          variants: [...new Set(variants)],
          ...(defaultVariant ? { defaultVariant } : {}),
          ...(Object.keys(variantDescriptions).length ? { variantDescriptions } : {}),
          ...(displayName ? { displayName } : {}),
          ...(description ? { description } : {}),
          ...(serviceTiers.length ? { serviceTiers } : {}),
          ...(defaultServiceTier ? { defaultServiceTier } : {}),
          ...(inputModalities.length ? { inputModalities } : {}),
          ...(isDefault ? { isDefault } : {}),
          ...(upgradeModel ? { upgradeModel } : {}),
          ...(upgradeMessage ? { upgradeMessage } : {}),
        });
      }
      if (entries.length) {
        this.modelCatalog = new Map(entries.map((entry) => [entry.id, entry]));
      }
      return entries;
    } catch (error) {
      this.log(`model/list failed: ${errorMessageOf(error)}`);
      return [];
    }
  }

  /** Resolve the effort sent to Codex: explicit selection, otherwise the model catalog default. */
  resolveEffort(model?: string, effort?: string): string | undefined {
    if (effort?.trim()) return effort.trim();
    if (!model) return undefined;
    const entry = this.modelCatalog.get(model);
    return entry?.defaultVariant ?? entry?.variants[0];
  }

  async listModels(projectName: string, cwd: string): Promise<string[]> {
    return (await this.listModelCatalog(projectName, cwd)).map((entry) => entry.id);
  }

  async getAuthInfo(projectName: string, cwd: string): Promise<import("../src/types").OpenCodeAuthInfo> {
    const models = await this.listModels(projectName, cwd).catch(() => []);
    return {
      mode: "local",
      serverUrl: "codex app-server",
      models: { total: models.length, providers: models.length ? [{ id: "openai", count: models.length }] : [] },
      serverCredentials: [],
      hostCredentials: [],
      hostEnv: [],
    };
  }

  async restartServer(projectName: string, cwd: string): Promise<void> {
    const server = this.servers.get(projectName);
    if (server) this.stopServer(server, "restarted");
    this.runtime.delete(projectName);
    await this.ensureServer(projectName, cwd);
  }

  // ---------------------------------------------------------------------------------------
  // Live notifications
  // ---------------------------------------------------------------------------------------

  private resolveThreadId(server: CodexServer, params: Json): string | undefined {
    const direct = str(params.threadId) ?? str(params.thread_id);
    if (direct) return direct;
    const turn = asObj(params.turn);
    const turnId = str(params.turnId) ?? str(params.turn_id) ?? str(turn?.id);
    if (turnId) {
      for (const state of this.threads.values()) {
        if (state.projectName === server.projectName && state.turns.has(turnId)) return state.threadId;
      }
    }
    if (server.focusThreadId) return server.focusThreadId;
    if (server.threads.size === 1) return [...server.threads][0];
    return undefined;
  }

  private handleNotification(server: CodexServer, msg: Json): void {
    const method = str(msg.method) ?? "";
    const params = asObj(msg.params) ?? {};
    if (method === "serverRequest/resolved") {
      const threadId = str(params.threadId) ?? str(params.thread_id) ?? this.resolveThreadId(server, params);
      const requestId = params.requestId ?? params.request_id;
      if (threadId && requestId !== undefined) {
        const state = this.threads.get(this.threadKey(server.projectName, threadId));
        const pending = state?.pendingRequests.get(String(requestId)) ?? [...this.pendingRequests.values()].find((item) => item.streamKey === server.key && String(item.rpcId) === String(requestId));
        if (pending) this.clearPendingRequest(pending);
      }
      return;
    }
    if (method === "thread/started") {
      const thread = asObj(params.thread) ?? params;
      const threadId = str(thread.id);
      if (!threadId) return;
      const existing = this.threads.get(this.threadKey(server.projectName, threadId));
      if (existing) {
        const parentId = str(thread.parentThreadId) ?? str(thread.parent_thread_id);
        if (parentId && parentId !== threadId) {
          this.registerSubagentThread(server.projectName, parentId, threadId, {
            agent: str(thread.agentNickname) ?? str(thread.agentRole),
            title: str(thread.name) ?? str(thread.preview),
            status: this.subagentStatusForThread(thread),
          });
        }
        return;
      }
      const parentId = str(thread.parentThreadId) ?? str(thread.parent_thread_id);
      if (!parentId) return;
      const child = this.ensureThreadState(server.projectName, threadId, server.cwd);
      child.title = str(thread.name) ?? str(thread.preview) ?? child.title;
      child.updatedAt = timestampMs(thread.updatedAt) ?? this.now();
      this.threadServers.set(this.threadKey(server.projectName, threadId), server.key);
      server.threads.add(threadId);
      this.registerSubagentThread(server.projectName, parentId, threadId, {
        agent: str(thread.agentNickname) ?? str(thread.agentRole),
        title: child.title,
        status: this.subagentStatusForThread(thread),
      });
      return;
    }
    if (method === "thread/name/updated" || method === "thread/updated") {
      const threadId = str(params.threadId) ?? str(asObj(params.thread)?.id);
      const state = threadId ? this.threads.get(this.threadKey(server.projectName, threadId)) : undefined;
      if (state) {
        const title = str(params.name) ?? str(params.title) ?? str(asObj(params.thread)?.name);
        if (title) state.title = title;
        const at = this.now();
        state.updatedAt = at;
        if (state.parentThreadId) this.publishSubagentChange(state, at);
        else this.emitSession(state);
      }
      return;
    }
    if (method === "thread/status/changed") {
      const threadId = str(params.threadId) ?? str(params.thread_id);
      if (!threadId) return;
      let state = this.threads.get(this.threadKey(server.projectName, threadId));
      if (!state) {
        const parent = this.findActiveRootThread(server, threadId);
        if (!parent) return;
        state = this.stateForThreadEvent(server, threadId);
      }
      const status = str(asObj(params.status)?.type) ?? str(params.status);
      const statusKey = status ? normalizeEnumKey(status) : "";
      if (statusKey === "active") {
        state.status = "running";
      } else if (statusKey === "idle") {
        // Trust the thread-level idle state even if turn/completed was missed; otherwise a
        // stale activeTurnId keeps a subagent (and the composer spinner) alive forever.
        state.activeTurnId = undefined;
        state.status = state.lastTurn?.outcome === "failed"
          ? "failed"
          : state.lastTurn?.outcome === "cancelled"
            ? "cancelled"
            : state.messages.size
              ? "completed"
              : "idle";
      } else if (statusKey === "systemerror") {
        state.activeTurnId = undefined;
        state.status = "failed";
        state.error ??= str(params.error) ?? "Codex thread entered a system error state";
      }
      const at = this.now();
      if (state.parentThreadId) {
        let next: ChatV2SubagentStatus;
        if (state.status === "running") next = "running";
        else if (state.status === "failed") next = "failed";
        else if (state.status === "cancelled") next = "cancelled";
        else if (state.status === "completed") next = "completed";
        else next = state.subagentStatus === "waiting" ? "waiting" : (state.subagentStatus ?? "running");
        if (state.status === "idle" && !state.messages.size) next = "cancelled";
        this.setSubagentStatus(state, next, at);
      } else {
        if (state.status === "completed" || state.status === "failed" || state.status === "cancelled") {
          this.finalizeLingeringSubagents(state, state.status, at);
        }
        this.emitSession(state, at);
      }
      return;
    }
    if (method === "thread/closed" || method === "thread/archived" || method === "thread/deleted") {
      const threadId = str(params.threadId) ?? str(params.thread_id) ?? str(asObj(params.thread)?.id);
      const state = threadId ? this.threads.get(this.threadKey(server.projectName, threadId)) : undefined;
      if (state?.parentThreadId && !isTerminalSubagentStatus(state.subagentStatus)) {
        const derived = this.terminalStatusFromThreadState(state);
        this.setSubagentStatus(state, derived ?? "cancelled", this.now());
      }
      return;
    }
    if (method === "thread/tokenUsage/updated") {
      const threadId = str(params.threadId) ?? str(params.thread_id);
      if (!threadId) return;
      this.handleTokenUsage(server, threadId, params);
      return;
    }
    if (method === "turn/started") {
      const threadId = this.resolveThreadId(server, params);
      if (!threadId) return;
      this.handleTurnStarted(server, threadId, params);
      return;
    }
    if (method === "turn/completed") {
      const threadId = this.resolveThreadId(server, params);
      if (!threadId) return;
      this.handleTurnCompleted(server, threadId, params);
      return;
    }
    if (method === "model/rerouted") {
      const threadId = this.resolveThreadId(server, params);
      if (!threadId) return;
      const state = this.threads.get(this.threadKey(server.projectName, threadId));
      const toModel = str(params.toModel) ?? str(params.to_model);
      if (state && toModel) {
        state.model = { ...(state.model ?? { providerID: "codex", id: toModel }), id: toModel };
        state.modelRerouteVersion = (state.modelRerouteVersion ?? 0) + 1;
        state.updatedAt = this.now();
        this.log(`model rerouted thread=${threadId} from=${str(params.fromModel) ?? str(params.from_model) ?? "?"} to=${toModel}`);
        this.emitSession(state, state.updatedAt, { notify: false });
      }
      return;
    }
    if (method === "turn/failed" || method === "turn/error") {
      const threadId = this.resolveThreadId(server, params);
      if (!threadId) return;
      this.handleTurnCompleted(server, threadId, params, "failed");
      return;
    }
    if (method === "turn/diff/updated" || method === "turn/plan/updated" || method === "item/mcpToolCall/progress") {
      const threadId = this.resolveThreadId(server, params);
      if (!threadId) return;
      const state = this.threads.get(this.threadKey(server.projectName, threadId));
      if (!state) return;
      if (method === "turn/plan/updated") {
        const explanation = str(params.explanation);
        const plan = arr(params.plan).map(asObj).filter((item): item is Json => Boolean(item)).map((item) => `${str(item.step) ?? ""} [${str(item.status) ?? ""}]`).join("\n");
        if (explanation || plan) {
          const messageId = `turn_plan_${str(params.turnId) ?? state.activeTurnId ?? "current"}`;
          const text = [explanation, plan].filter(Boolean).join("\n");
          const existing = state.messages.get(messageId);
          if (existing) {
            this.updateMessage(state, { ...existing, parts: [{ id: `${messageId}:status`, messageId, sessionId: threadId, kind: "status", text, status: "running" }], updatedAt: this.now() });
          } else {
            this.emitMessage(state, { id: messageId, sessionId: threadId, role: "system", status: "streaming", createdAt: this.now(), updatedAt: this.now(), parts: [{ id: `${messageId}:status`, messageId, sessionId: threadId, kind: "status", text, status: "running" }] });
          }
        }
      }
      return;
    }
    if (method === "item/started" || method === "item/completed") {
      const threadId = this.resolveThreadId(server, params);
      if (!threadId) return;
      const item = asObj(params.item) ?? asObj(params);
      if (!item) return;
      this.handleItemEvent(server, threadId, method === "item/started", item, params);
      return;
    }
    const lowerMethod = method.toLowerCase();
    if (lowerMethod === "item/agentmessage/delta" || lowerMethod.includes("/delta") || lowerMethod.endsWith("delta")) {
      const threadId = this.resolveThreadId(server, params);
      if (!threadId) return;
      const itemId = str(params.itemId) ?? str(params.item_id);
      const delta = str(params.delta) ?? str(params.text);
      if (!itemId || delta === undefined) return;
      this.handleItemDelta(server, threadId, method, itemId, delta, params);
      return;
    }
    // Known bookkeeping notifications that need no UI state.
    if (method.startsWith("thread/") || method.startsWith("account/") || method.startsWith("config") || method === "deprecationNotice") return;
    if (method.startsWith("item/")) return;
    this.log(`unhandled notification ${method}`);
  }

  private handleTokenUsage(server: CodexServer, threadId: string, params: Json): void {
    const state = this.stateForThreadEvent(server, threadId);
    const tokenUsage = asObj(params.tokenUsage) ?? asObj(params.token_usage) ?? asObj(params);
    const totalRaw = asObj(tokenUsage?.total) ?? asObj(tokenUsage?.totalTokenUsage);
    const lastRaw = asObj(tokenUsage?.last) ?? asObj(tokenUsage?.lastTokenUsage);
    const total = codexUsageBreakdown(totalRaw);
    const last = codexUsageBreakdown(lastRaw);
    if (total) {
      const had = state.ledger.known;
      const next = had ? maxUsage(total, state.ledger.cumulative) : cloneUsage(total);
      if (!had || JSON.stringify(next) !== JSON.stringify(state.ledger.cumulative)) {
        const before = cloneUsage(state.ledger.cumulative);
        state.ledger.cumulative = next;
        state.ledger.known = true;
        if (state.ledger.currentTaskId) {
          const task = state.ledger.tasks.get(state.ledger.currentTaskId);
          if (task && !task.closed && !task.base) {
            const prior = state.ledger.taskOrder.some((id) => id !== task.id);
            task.base = prior ? subtractUsage(next, task.incremental) : cloneUsage(before);
            if (prior && !hasUsage(before) && !hasUsage(task.incremental)) task.base = emptyUsage();
            if (!prior) task.base = emptyUsage();
          }
        }
        if (!state.parentThreadId) {
          this.emitSession(state, this.now(), { usageOnly: true, notify: false });
        } else {
          this.propagateChildUsage(state);
        }
      }
    }
    const windowSize = num(tokenUsage?.modelContextWindow) ?? num(tokenUsage?.model_context_window) ?? num(params.modelContextWindow) ?? num(params.model_context_window);
    if (windowSize && windowSize > 0) {
      state.ledger.contextWindow = windowSize;
      const used = last ? (last.input + last.output + last.reasoning + last.cacheRead + last.cacheWrite) : 0;
      const nextContext: ChatV2ContextUsage = {
        used: Math.max(0, used),
        limit: windowSize,
        ...(state.ledger.compactionCount ? { compactionCount: state.ledger.compactionCount } : {}),
      };
      if (!state.contextUsage || state.contextUsage.used !== nextContext.used || state.contextUsage.limit !== nextContext.limit || (state.contextUsage.compactionCount ?? 0) !== (nextContext.compactionCount ?? 0)) {
        state.contextUsage = nextContext;
        if (!state.parentThreadId) this.emitSession(state, this.now(), { usageOnly: true, notify: false });
        else this.propagateChildUsage(state);
      }
    }
  }

  private propagateChildUsage(child: CodexThreadState): void {
    const parentId = child.parentThreadId;
    if (!parentId) return;
    const parent = this.threads.get(this.threadKey(child.projectName, parentId));
    if (!parent) return;
    let current: CodexThreadState | undefined = parent;
    const visited = new Set<string>();
    while (current && !visited.has(current.threadId)) {
      visited.add(current.threadId);
      if (current.parentThreadId) {
        this.threadParents.set(child.threadId, parentId);
      }
      const rootTask = current.ledger.currentTaskId
        ? current.ledger.tasks.get(current.ledger.currentTaskId)
        : [...this.sortedTasks(current.ledger)].reverse().find((task) => !task.closed);
      if (rootTask && !rootTask.closed) rootTask.subagentIds.add(child.threadId);
      if (!current.parentThreadId) {
        current.updatedAt = this.now();
        this.emitSession(current, current.updatedAt, { usageOnly: true, notify: false });
        break;
      }
      current = this.threads.get(this.threadKey(current.projectName, current.parentThreadId));
    }
    this.emitSession(child, child.updatedAt, { notify: false });
  }

  private findActiveRootThread(server: CodexServer, excludeThreadId: string): CodexThreadState | undefined {
    const active = [...this.threads.values()].filter((state) =>
      state.projectName === server.projectName
      && !state.parentThreadId
      && state.threadId !== excludeThreadId
      && (state.status === "running" || state.status === "starting" || state.status === "waiting" || state.status === "needs-input" || Boolean(state.activeTurnId)));
    if (server.focusThreadId) {
      const focused = active.find((state) => state.threadId === server.focusThreadId);
      if (focused) return focused;
    }
    return active.sort((left, right) => (right.updatedAt ?? 0) - (left.updatedAt ?? 0))[0];
  }

  /**
   * Resolve live event state. Current Codex app-server builds can stream a spawned child's
   * turn/item events before sending `thread/started` (and some builds never announce the child),
   * so an unknown thread that runs while a root thread is active is attached as its subagent.
   */
  private stateForThreadEvent(server: CodexServer, threadId: string): CodexThreadState {
    const key = this.threadKey(server.projectName, threadId);
    const existing = this.threads.get(key);
    if (existing) return existing;
    if (!server.threads.has(threadId)) {
      const parent = this.findActiveRootThread(server, threadId);
      if (parent) {
        this.ensureThreadState(server.projectName, threadId, parent.cwd || server.cwd);
        this.threadServers.set(key, server.key);
        server.threads.add(threadId);
        this.registerSubagentThread(server.projectName, parent.threadId, threadId, {
          status: "running",
          startedAt: this.now(),
        });
        this.maybeEnrichSubagent(server.projectName, threadId);
        return this.threads.get(key)!;
      }
    }
    return this.ensureThreadState(server.projectName, threadId, server.cwd);
  }

  private publishSubagentChange(child: CodexThreadState, at: number): void {
    child.updatedAt = at;
    this.emitSession(child, at, { notify: false });
    let current = child.parentThreadId
      ? this.threads.get(this.threadKey(child.projectName, child.parentThreadId))
      : undefined;
    const visited = new Set<string>();
    while (current && !visited.has(current.threadId)) {
      visited.add(current.threadId);
      current.updatedAt = at;
      this.emitSession(current, at, { notify: false });
      current = current.parentThreadId
        ? this.threads.get(this.threadKey(current.projectName, current.parentThreadId))
        : undefined;
    }
  }

  private setSubagentStatus(child: CodexThreadState, status: ChatV2SubagentStatus, at = this.now()): boolean {
    const terminal = isTerminalSubagentStatus(status);
    const changed = child.subagentStatus !== status
      || (terminal && child.subagentCompletedAt === undefined)
      || (!terminal && child.subagentCompletedAt !== undefined);
    child.subagentStatus = status;
    if (terminal) child.subagentCompletedAt ??= at;
    else child.subagentCompletedAt = undefined;
    if (changed) this.publishSubagentChange(child, at);
    return changed;
  }

  private maybeEnrichSubagent(projectName: string, childThreadId: string): void {
    const key = this.threadKey(projectName, childThreadId);
    if (this.enrichingThreads.has(key)) return;
    const attempts = this.enrichAttempts.get(key) ?? 0;
    if (attempts >= 2) return;
    const server = this.servers.get(projectName);
    if (!server) return;
    this.enrichAttempts.set(key, attempts + 1);
    this.enrichingThreads.add(key);
    void this.request(server, "thread/read", { threadId: childThreadId, includeTurns: false }, 15_000).then((result) => {
      const raw = asObj(asObj(result)?.thread) ?? asObj(result);
      if (!raw) return;
      const child = this.threads.get(key);
      if (!child) return;
      const nickname = str(raw.agentNickname) ?? str(raw.agent_nickname);
      const role = str(raw.agentRole) ?? str(raw.agent_role);
      const agent = [nickname, role].filter(Boolean).join(" · ");
      if (agent) child.subagentAgent = agent;
      const title = str(raw.name) ?? str(raw.title) ?? str(raw.preview);
      if (title && !child.title) child.title = title;
      const parentId = str(raw.parentThreadId) ?? str(raw.parent_thread_id);
      if (parentId && parentId !== child.threadId && parentId !== child.parentThreadId) {
        this.registerSubagentThread(projectName, parentId, child.threadId, {
          status: child.subagentStatus ?? "running",
        });
      } else {
        this.publishSubagentChange(child, this.now());
      }
    }).catch((error) => {
      this.log(`thread/read subagent ${childThreadId} failed: ${errorMessageOf(error)}`);
    }).finally(() => {
      this.enrichingThreads.delete(key);
    });
  }

  private registerSubagentThread(projectName: string, parentThreadId: string, childThreadId: string, info: { agent?: string; title?: string; description?: string; status?: ChatV2SubagentStatus; startedAt?: number }): void {
    if (!parentThreadId || !childThreadId || parentThreadId === childThreadId) return;
    const parent = this.threads.get(this.threadKey(projectName, parentThreadId));
    const child = this.ensureThreadState(projectName, childThreadId, parent?.cwd ?? process.cwd());
    this.threadParents.set(childThreadId, parentThreadId);
    child.parentThreadId = parentThreadId;
    if (info.agent) child.subagentAgent = info.agent;
    if (info.description && !child.subagentDescription) child.subagentDescription = info.description;
    if (info.title && !child.title) child.title = info.title;
    const nextStatus = info.status ?? child.subagentStatus ?? "running";
    child.subagentStatus = nextStatus;
    if (info.startedAt !== undefined) child.subagentStartedAt = info.startedAt;
    else child.subagentStartedAt ??= this.now();
    if (isTerminalSubagentStatus(nextStatus)) child.subagentCompletedAt ??= this.now();
    else child.subagentCompletedAt = undefined;
    let root = parent;
    let rootId = parentThreadId;
    const visited = new Set<string>();
    while (root?.parentThreadId && !visited.has(root.threadId)) {
      visited.add(root.threadId);
      rootId = root.parentThreadId;
      root = this.threads.get(this.threadKey(projectName, rootId));
    }
    const task = root?.ledger.currentTaskId ? root.ledger.tasks.get(root.ledger.currentTaskId) : undefined;
    if (task && !task.closed) task.subagentIds.add(childThreadId);
    else if (!parent && parentThreadId) {
      const parentTask = this.ensureThreadState(projectName, parentThreadId, process.cwd());
      const fallback = parentTask.ledger.currentTaskId ? parentTask.ledger.tasks.get(parentTask.ledger.currentTaskId) : undefined;
      if (fallback && !fallback.closed) fallback.subagentIds.add(childThreadId);
    }
    this.publishSubagentChange(child, this.now());
  }

  private handleTurnStarted(server: CodexServer, threadId: string, params: Json): void {
    const state = this.stateForThreadEvent(server, threadId);
    const turn = asObj(params.turn) ?? params;
    const turnId = str(turn.id) ?? str(params.turnId) ?? `turn_${randomUUID()}`;
    const startedAt = timestampMs(turn.startedAt ?? turn.started_at) ?? this.now();
    state.activeTurnId = turnId;
    state.status = "running";
    state.error = undefined;
    state.updatedAt = startedAt;
    if (state.parentThreadId) {
      state.subagentStatus = "running";
      state.subagentCompletedAt = undefined;
    }
    if (!state.turns.has(turnId)) {
      const pendingTaskId = state.pendingTurnTaskId;
      const currentTaskId = state.ledger.currentTaskId;
      const existing = (pendingTaskId ? state.ledger.tasks.get(pendingTaskId) : undefined)
        ?? (currentTaskId ? state.ledger.tasks.get(currentTaskId) : undefined);
      if (existing && !existing.closed && (!existing.turnId || existing.turnId === turnId)) {
        existing.turnId ??= turnId;
        state.turns.set(turnId, { turnId, taskId: existing.id, startedAt });
      } else {
        const created = this.createTask(state, { id: turnId, turnId, startedAt, activate: true });
        state.turns.set(turnId, { turnId, taskId: created.id, startedAt });
      }
    }
    if (state.parentThreadId) this.publishSubagentChange(state, startedAt);
    else this.emitSession(state, startedAt);
  }

  private handleTurnCompleted(server: CodexServer, threadId: string, params: Json, forcedOutcome?: ChatV2TurnOutcome): void {
    const state = this.stateForThreadEvent(server, threadId);
    const turn = asObj(params.turn) ?? params;
    const turnId = str(turn.id) ?? str(params.turnId) ?? state.activeTurnId ?? "";
    const rawStatus = str(turn.status) ?? str(params.status);
    const outcome: ChatV2TurnOutcome = forcedOutcome ?? (rawStatus === "interrupted" ? "cancelled" : rawStatus === "failed" ? "failed" : "completed");
    const completedAt = timestampMs(turn.completedAt ?? turn.completed_at) ?? this.now();
    const turnRecord = turnId ? state.turns.get(turnId) : undefined;
    const startedAt = timestampMs(turn.startedAt ?? turn.started_at) ?? turnRecord?.startedAt ?? completedAt;
    const durationMs = num(turn.durationMs) ?? Math.max(0, completedAt - startedAt);
    state.lastTurn = { startedAt, endedAt: completedAt, durationMs, outcome };
    if (turnId) {
      state.turns.set(turnId, { turnId, taskId: turnRecord?.taskId, startedAt, completedAt, outcome });
    }
    const taskId = turnRecord?.taskId ?? state.ledger.currentTaskId;
    if (taskId) {
      const task = state.ledger.tasks.get(taskId);
      if (task) {
        task.rootDone = true;
        task.completedAt = completedAt;
      }
    }
    state.activeTurnId = undefined;
    state.status = outcome === "completed" ? "completed" : outcome === "failed" ? "failed" : "cancelled";
    state.error = outcome === "failed" ? (str(asObj(turn.error)?.message) ?? str(turn.error) ?? "Codex turn failed") : undefined;
    state.updatedAt = completedAt;
    const childStatus: ChatV2SubagentStatus = outcome === "completed" ? "completed" : outcome === "failed" ? "failed" : "cancelled";
    if (state.parentThreadId) {
      state.subagentStatus = childStatus;
      state.subagentCompletedAt = completedAt;
      const childLedgerTask = state.ledger.tasks.get(state.ledger.currentTaskId ?? "");
      if (childLedgerTask) {
        childLedgerTask.rootDone = true;
        childLedgerTask.completedAt = completedAt;
      }
      this.emitSession(state, completedAt, { notify: false });
      this.propagateChildUsage(state);
      return;
    }
    this.finalizeLingeringSubagents(state, outcome, completedAt);
    for (const request of state.pendingPermissions) {
      this.emit("event", { type: "permission-resolved", projectName: state.projectName, sessionId: threadId, requestId: request.id });
    }
    for (const request of state.pendingQuestions) {
      this.emit("event", { type: "question-resolved", projectName: state.projectName, sessionId: threadId, requestId: request.id });
    }
    state.pendingPermissions = [];
    state.pendingQuestions = [];
    state.pendingRequests.clear();
    this.emitSession(state, completedAt);
    void this.trackCacheSave(state).catch((error) => this.log(`cache save failed thread=${threadId}: ${errorMessageOf(error)}`));
  }

  private trackCacheSave(state: CodexThreadState): Promise<void> {
    const task = this.saveCache(state).finally(() => {
      this.cacheWrites.delete(task);
    });
    this.cacheWrites.add(task);
    return task;
  }

  private finalizeLingeringSubagents(root: CodexThreadState, outcome: ChatV2TurnOutcome, at: number): void {
    for (const childId of this.childThreadIds(root.projectName, root.threadId)) {
      const child = this.threads.get(this.threadKey(root.projectName, childId));
      if (!child || isTerminalSubagentStatus(child.subagentStatus)) continue;
      const derived = this.terminalStatusFromThreadState(child);
      const next: ChatV2SubagentStatus = derived ?? (outcome === "failed" ? "failed" : "cancelled");
      child.subagentStatus = next;
      child.subagentCompletedAt ??= at;
      child.activeTurnId = undefined;
      child.status = next;
      child.updatedAt = at;
    }
  }

  private handleItemEvent(server: CodexServer, threadId: string, started: boolean, item: Json, params: Json): void {
    const state = this.stateForThreadEvent(server, threadId);
    const itemId = str(item.id) ?? `item_${randomUUID()}`;
    const turnId = str(params.turnId) ?? str(params.turn_id) ?? state.activeTurnId;
    if (turnId) state.activeTurnId ??= turnId;
    if (started) {
      this.applyCodexItem(state, { ...item, id: itemId }, { started: true, turnId, createdAt: timestampMs(item.startedAtMs ?? item.started_at_ms) ?? this.now() });
    } else {
      this.applyCodexItem(state, { ...item, id: itemId }, { started: false, turnId, createdAt: timestampMs(item.startedAtMs ?? item.started_at_ms) ?? this.now(), completedAt: timestampMs(item.completedAtMs ?? item.completed_at_ms) ?? this.now() });
      if (state.activeTurnId) {
        // A completed item is enough to refresh context/usage-derived widgets.
        this.emitSession(state, this.now());
      }
    }
  }

  private collabThreadIds(item: Json): string[] {
    const ids = new Set<string>();
    const add = (value: unknown) => {
      const id = str(value);
      if (id) ids.add(id);
    };
    add(item.newThreadId);
    add(item.new_thread_id);
    add(item.receiverThreadId);
    add(item.receiver_thread_id);
    add(item.agentThreadId);
    add(item.agent_thread_id);
    for (const key of ["receiverThreadIds", "receiver_thread_ids", "threadIds", "thread_ids"]) {
      for (const value of arr(item[key])) add(value);
    }
    for (const key of ["agentsStates", "agents_states"]) {
      const states = asObj(item[key]);
      if (states) for (const id of Object.keys(states)) add(id);
    }
    for (const raw of arr(item.agents)) {
      const agent = asObj(raw);
      if (!agent) continue;
      add(agent.threadId);
      add(agent.thread_id);
      add(agent.id);
    }
    return [...ids];
  }

  private collabAgentStates(item: Json): Map<string, ChatV2SubagentStatus> {
    const states = new Map<string, ChatV2SubagentStatus>();
    for (const key of ["agentsStates", "agents_states"]) {
      const raw = asObj(item[key]);
      if (!raw) continue;
      for (const [threadId, value] of Object.entries(raw)) {
        const status = collabAgentStatusFromRaw(value);
        if (status) states.set(threadId, status);
      }
    }
    return states;
  }

  private applyCollabThreads(state: CodexThreadState, item: Json, opts: { started: boolean; history?: boolean; createdAt?: number; completedAt?: number }): string[] {
    const projectName = state.projectName;
    const senderId = str(item.senderThreadId) ?? str(item.sender_thread_id) ?? state.threadId;
    const parent = this.threads.get(this.threadKey(projectName, senderId)) ?? state;
    const childIds = this.collabThreadIds(item);
    const states = this.collabAgentStates(item);
    const legacyStatus = collabAgentStatusFromRaw(item.agentStatus ?? item.agent_status);
    const callStatus = opts.started ? "running" : collabToolCallStatusFromRaw(item.status ?? "completed") ?? "running";
    const tool = normalizeEnumKey(str(item.tool) ?? "");
    const agent = str(item.agentNickname) ?? str(item.agent_nickname) ?? str(item.agentRole) ?? str(item.agent_role);
    const description = promptSummary(str(item.prompt) ?? str(item.message));
    const startedAt = timestampMs(item.startedAtMs ?? item.started_at_ms) ?? opts.createdAt ?? this.now();
    for (const childId of childIds) {
      if (!childId || childId === parent.threadId || childId === state.threadId) continue;
      const existing = this.threads.get(this.threadKey(projectName, childId));
      let status = states.get(childId) ?? legacyStatus;
      if (!status) {
        if (tool === "spawnagent" || tool === "resumeagent") {
          status = callStatus === "failed" ? "failed" : callStatus === "cancelled" ? "cancelled" : "running";
        } else if (tool === "closeagent" || tool === "interruptagent") {
          status = callStatus === "failed" ? "failed" : "cancelled";
        } else if (callStatus === "failed") {
          status = "failed";
        } else {
          status = existing?.subagentStatus ?? "running";
        }
      }
      const knownTerminal = existing
        ? (isTerminalSubagentStatus(existing.subagentStatus) ? existing.subagentStatus! : this.terminalStatusFromThreadState(existing))
        : undefined;
      if (knownTerminal && status === "running"
        && tool !== "resumeagent" && tool !== "followuptask" && tool !== "followup") {
        status = knownTerminal;
      }
      this.registerSubagentThread(projectName, parent.threadId, childId, {
        ...(agent ? { agent } : {}),
        ...(description && !existing?.subagentDescription ? { description } : {}),
        status,
        startedAt: existing?.subagentStartedAt ?? startedAt,
      });
      const child = this.threads.get(this.threadKey(projectName, childId));
      if (child && child.subagentStatus !== status) this.setSubagentStatus(child, status, opts.completedAt ?? this.now());
      if (!opts.history) this.maybeEnrichSubagent(projectName, childId);
    }
    return childIds;
  }

  private applySubAgentActivity(state: CodexThreadState, item: Json, opts: { history?: boolean; createdAt?: number; completedAt?: number }): void {
    const childId = str(item.agentThreadId) ?? str(item.agent_thread_id);
    if (!childId || childId === state.threadId) return;
    const kind = normalizeEnumKey(str(item.kind) ?? "");
    const at = opts.completedAt ?? opts.createdAt ?? this.now();
    const existing = this.threads.get(this.threadKey(state.projectName, childId));
    const status: ChatV2SubagentStatus = kind === "completed"
      ? "completed"
      : kind === "interrupted"
        ? "cancelled"
        : kind === "started"
          ? "running"
          : existing?.subagentStatus ?? "running";
    const label = agentPathLabel(str(item.agentPath) ?? str(item.agent_path));
    this.registerSubagentThread(state.projectName, state.threadId, childId, {
      ...(label && !existing?.title ? { title: label } : {}),
      status,
      startedAt: existing?.subagentStartedAt ?? at,
    });
    const child = this.threads.get(this.threadKey(state.projectName, childId));
    if (child && child.subagentStatus !== status) this.setSubagentStatus(child, status, at);
    if (!opts.history) this.maybeEnrichSubagent(state.projectName, childId);
  }

  private handleItemDelta(server: CodexServer, threadId: string, method: string, itemId: string, delta: string, params: Json): void {
    const state = this.stateForThreadEvent(server, threadId);
    const lowerMethod = method.toLowerCase();
    // Command stdout/stderr streams belong in the shell tool card — never as an assistant text
    // bubble. Unknown item deltas are likewise ignored rather than rendered as chat messages.
    if (lowerMethod === "item/commandexecution/outputdelta") {
      const message = state.messages.get(itemId);
      const existingPart = message?.parts.find((part) => part.id === `${itemId}:tool`);
      if (!message || !existingPart) return;
      const combined = `${existingPart.output ?? ""}${delta}`;
      const output = combined.length > 20_000 ? `${combined.slice(0, 20_000)}\n…(truncated)` : combined;
      this.emitPart(state, message, { ...existingPart, output, updatedAt: this.now() });
      return;
    }
    if (lowerMethod === "item/filechange/outputdelta") return;
    if (lowerMethod === "item/plan/delta") {
      const now = this.now();
      let message = state.messages.get(itemId);
      if (!message) {
        message = { id: itemId, sessionId: threadId, role: "system", status: "streaming", createdAt: now, updatedAt: now, parts: [] };
        this.emitMessage(state, message);
      }
      const partId = `${itemId}:status`;
      const existingPart = message.parts.find((part) => part.id === partId);
      this.emitPart(state, message, {
        id: partId,
        messageId: itemId,
        sessionId: threadId,
        kind: "status",
        text: `${existingPart?.text ?? ""}${delta}`,
        status: "running",
        createdAt: existingPart?.createdAt ?? now,
        updatedAt: now,
      });
      return;
    }
    const reasoning = lowerMethod.includes("reasoning");
    const agentMessage = lowerMethod.includes("agentmessage");
    if (!reasoning && !agentMessage) return;
    let message = state.messages.get(itemId);
    if (!message) {
      message = {
        id: itemId,
        sessionId: threadId,
        role: "assistant",
        status: "streaming",
        createdAt: this.now(),
        updatedAt: this.now(),
        parts: [],
      };
      this.emitMessage(state, message);
    }
    const partId = `${itemId}:${reasoning ? "reasoning:0" : "text:0"}`;
    const existingPart = message.parts.find((part) => part.id === partId);
    const kind: ChatV2Part["kind"] = reasoning
      ? "reasoning"
      : existingPart?.kind ?? "text";
    const nextPart: ChatV2Part = {
      ...(existingPart ?? {}),
      id: partId,
      messageId: itemId,
      sessionId: threadId,
      kind,
      text: `${existingPart?.text ?? ""}${delta}`,
      status: "streaming",
      createdAt: existingPart?.createdAt ?? this.now(),
      updatedAt: this.now(),
    };
    this.emitPart(state, message, nextPart);
    if (state.status === "idle" || state.status === "completed" || state.status === "cancelled" || state.status === "failed") {
      state.status = "running";
      this.emitSession(state);
    }
  }

  /** Convert one Codex ThreadItem into normalized Chat v2 messages/parts. */
  private applyCodexItem(
    state: CodexThreadState,
    item: Json,
    opts: { started?: boolean; history?: boolean; turnId?: string; createdAt?: number; completedAt?: number },
  ): void {
    const id = str(item.id) ?? `item_${randomUUID()}`;
    const type = str(item.type) ?? "unknown";
    const createdAt = opts.createdAt ?? timestampMs(item.startedAtMs ?? item.started_at_ms) ?? this.now();
    const completedAt = opts.completedAt ?? timestampMs(item.completedAtMs ?? item.completed_at_ms);
    const liveStarted = opts.started === true;
    const typeKey = normalizeEnumKey(type);

    if (typeKey === "subagentactivity") {
      this.applySubAgentActivity(state, item, { history: opts.history, createdAt, completedAt });
      return;
    }

    if (type === "userMessage") {
      const text = contentTexts(item.content);
      if (!text && !arr(item.content).length) return;
      if (state.pendingLocalEcho) {
        const localId = state.pendingLocalEcho.id;
        state.pendingLocalEcho = undefined;
        if (state.messages.delete(localId)) {
          this.emit("event", { type: "message-remove", projectName: state.projectName, sessionId: state.threadId, messageId: localId });
        }
        // Rename the provisional task to the real user item id so the UI anchors usage
        // under the user message and cache keys match thread/read history.
        const turnId = opts.turnId ?? state.activeTurnId;
        const turnTaskId = turnId ? state.turns.get(turnId)?.taskId : undefined;
        const task = (turnTaskId ? state.ledger.tasks.get(turnTaskId) : undefined)
          ?? state.ledger.tasks.get(localId)
          ?? (state.activeTurnId ? state.ledger.tasks.get(state.ledger.currentTaskId ?? "") : undefined);
        if (task && task.id !== id) {
          const oldId = task.id;
          state.ledger.tasks.delete(oldId);
          task.id = id;
          state.ledger.tasks.set(id, task);
          state.ledger.taskOrder = state.ledger.taskOrder.map((taskId) => taskId === oldId ? id : taskId);
          if (state.ledger.currentTaskId === oldId) state.ledger.currentTaskId = id;
          if (state.pendingTurnTaskId === oldId) state.pendingTurnTaskId = id;
          for (const turnEntry of state.turns.values()) {
            if (turnEntry.taskId === oldId) turnEntry.taskId = id;
          }
        }
      }
      const parts: ChatV2Part[] = [];
      arr(item.content).forEach((rawPart, index) => {
        const part = asObj(rawPart);
        if (!part) return;
        const partType = str(part.type);
        if (partType === "text") {
          const value = str(part.text) ?? "";
          if (value) parts.push({ id: `${id}:text:${index}`, messageId: id, sessionId: state.threadId, kind: "text", text: value, createdAt });
        } else if (partType === "image" || partType === "localImage") {
          const value = str(part.url) ?? str(part.path) ?? "[image]";
          parts.push({ id: `${id}:file:${index}`, messageId: id, sessionId: state.threadId, kind: "file", text: value, createdAt });
        } else if (partType === "skill" || partType === "mention") {
          const value = str(part.name) ?? str(part.path) ?? str(part.text) ?? "";
          if (value) parts.push({ id: `${id}:text:${index}`, messageId: id, sessionId: state.threadId, kind: "text", text: `@${value}`, createdAt });
        }
      });
      if (!parts.length) return;
      const message: ChatV2Message = { id, sessionId: state.threadId, role: "user", status: "completed", createdAt, updatedAt: completedAt ?? createdAt, parts };
      this.emitMessage(state, message);
      const task = state.ledger.tasks.get(id)
        ?? (opts.turnId ? state.ledger.tasks.get(state.turns.get(opts.turnId)?.taskId ?? "") : undefined)
        ?? (state.pendingTurnTaskId ? state.ledger.tasks.get(state.pendingTurnTaskId) : undefined);
      if (task && !task.prompt) {
        task.prompt = parts.filter((part) => part.kind === "text").map((part) => part.text ?? "").join("\n").slice(0, 500);
        if (opts.turnId && !task.turnId) task.turnId = opts.turnId;
      }
      return;
    }

    if (type === "agentMessage") {
      const text = str(item.text) ?? contentTexts(item.content);
      const phase = normalizeEnumKey(str(item.phase) ?? "");
      const commentary = phase === "commentary";
      let message = state.messages.get(id);
      if (!message) {
        message = {
          id,
          sessionId: state.threadId,
          role: "assistant",
          status: liveStarted ? "streaming" : completedAt ? "completed" : "streaming",
          createdAt,
          updatedAt: completedAt ?? createdAt,
          parts: [],
        };
        this.emitMessage(state, message);
      }
      const partId = `${id}:text:0`;
      const existingPart = message.parts.find((entry) => entry.id === partId);
      const nextText = text || "";
      if (nextText) {
        const part: ChatV2Part = {
          id: partId,
          messageId: id,
          sessionId: state.threadId,
          kind: existingPart?.kind ?? "text",
          text: nextText,
          ...(commentary ? { metadata: { ...(existingPart?.metadata ?? {}), commentary: true } } : existingPart?.metadata ? { metadata: existingPart.metadata } : {}),
          status: liveStarted ? "streaming" : "completed",
          createdAt: existingPart?.createdAt ?? createdAt,
          updatedAt: completedAt ?? this.now(),
        };
        this.emitPart(state, message, part);
      }
      const nextStatus = liveStarted ? "streaming" : completedAt ? "completed" : message.parts.some((part) => part.status === "streaming") ? "streaming" : "completed";
      if (message.status !== nextStatus) {
        message.status = nextStatus;
        if (completedAt !== undefined) message.updatedAt = completedAt;
        this.updateMessage(state, message);
      }
      return;
    }

    if (type === "reasoning") {
      const text = contentTexts(item.summary) || contentTexts(item.content) || textFromUnknown(item);
      const partId = `${id}:reasoning:0`;
      const existing = state.messages.get(id);
      const message: ChatV2Message = existing ?? {
        id,
        sessionId: state.threadId,
        role: "assistant",
        status: liveStarted ? "streaming" : "completed",
        createdAt,
        updatedAt: completedAt ?? createdAt,
        parts: [],
      };
      if (!existing) this.emitMessage(state, message);
      this.emitPart(state, message, {
        id: partId,
        messageId: id,
        sessionId: state.threadId,
        kind: "reasoning",
        text: text || existing?.parts.find((part) => part.id === partId)?.text || "",
        status: liveStarted ? "streaming" : "completed",
        createdAt: existing?.parts.find((part) => part.id === partId)?.createdAt ?? createdAt,
        updatedAt: completedAt ?? this.now(),
      });
      if (!liveStarted) {
        message.status = "completed";
        message.updatedAt = completedAt ?? this.now();
        this.updateMessage(state, message);
      }
      return;
    }

    const toolMessage = (parts: ChatV2Part[], messageStatus: ChatV2MessageStatus = liveStarted ? "streaming" : "completed"): void => {
      const existing = state.messages.get(id);
      const message: ChatV2Message = existing ?? {
        id,
        sessionId: state.threadId,
        role: "assistant",
        status: messageStatus,
        createdAt,
        updatedAt: completedAt ?? createdAt,
        parts: [],
      };
      if (!existing) this.emitMessage(state, message);
      for (const part of parts) this.emitPart(state, message, part);
      message.status = messageStatus;
      if (completedAt !== undefined || !liveStarted) message.updatedAt = completedAt ?? this.now();
      this.updateMessage(state, message);
    };

    if (type === "commandExecution") {
      const status = str(item.status);
      const toolState = mapItemToolState(status, "completed");
      const command = str(item.command) ?? "";
      const output = str(item.aggregatedOutput) ?? str(item.aggregated_output);
      const exitCode = num(item.exitCode) ?? num(item.exit_code);
      const durationMs = num(item.durationMs) ?? num(item.duration_ms);
      toolMessage([{
        id: `${id}:tool`,
        messageId: id,
        sessionId: state.threadId,
        kind: "tool",
        toolName: "shell",
        toolState,
        status: status ?? undefined,
        input: command,
        ...(output ? { output } : {}),
        ...(toolState === "error" ? { error: exitCode !== undefined ? `exit code ${exitCode}` : status ?? "command failed" } : {}),
        metadata: { ...(str(item.cwd) ? { cwd: str(item.cwd) } : {}), ...(exitCode !== undefined ? { exit: exitCode } : {}), ...(durationMs !== undefined ? { durationMs } : {}), itemId: id },
        createdAt,
        updatedAt: completedAt ?? this.now(),
      }]);
      return;
    }

    if (type === "fileChange") {
      const status = str(item.status);
      const toolState = mapItemToolState(status, "completed");
      const changes = arr(item.changes).map(asObj).filter((change): change is Json => Boolean(change));
      const parts: ChatV2Part[] = changes.length ? changes.map((change, index) => {
        const path = str(change.path) ?? str(asObj(change.kind)?.movePath) ?? `file ${index + 1}`;
        const diff = str(change.diff) ?? "";
        return {
          id: `${id}:patch:${index}`,
          messageId: id,
          sessionId: state.threadId,
          kind: "patch" as const,
          text: diff ? `${path}\n${diff}` : path,
          status: toolState === "error" ? "error" : liveStarted ? "running" : "completed",
          createdAt,
          updatedAt: completedAt ?? this.now(),
        };
      }) : [{
        id: `${id}:patch:0`,
        messageId: id,
        sessionId: state.threadId,
        kind: "patch" as const,
        text: "file change",
        status: toolState === "error" ? "error" : "completed",
        createdAt,
        updatedAt: completedAt ?? this.now(),
      }];
      toolMessage(parts);
      return;
    }

    if (typeKey === "collabtoolcall") {
      const childIds = this.applyCollabThreads(state, item, {
        started: liveStarted,
        history: opts.history,
        createdAt,
        completedAt,
      });
      // Subagent spawn/send/wait/close cards are coordination noise in the parent transcript:
      // their work and status live in the subagent card. Only surface a failed call that never
      // produced a child, so real spawn errors are still visible.
      const toolState = mapItemToolState(str(item.status), liveStarted ? "running" : "completed");
      if (toolState === "error" && childIds.length === 0 && !opts.history) {
        const label = collabToolTitle(str(item.tool));
        toolMessage([{
          id: `${id}:tool`,
          messageId: id,
          sessionId: state.threadId,
          kind: "tool",
          toolName: "subagent",
          toolState,
          status: str(item.status) ?? "failed",
          error: str(item.error) ?? `${label} failed`,
          metadata: { type: "collabToolCall", itemId: id, tool: str(item.tool) },
          createdAt,
          updatedAt: completedAt ?? this.now(),
        }]);
      }
      return;
    }

    if (type === "dynamicToolCall") {
      const status = str(item.status);
      const toolState = mapItemToolState(status, liveStarted ? "running" : "completed");
      const tool = str(item.tool) ?? str(item.name) ?? "tool";
      const args = asObj(item.arguments);
      const delegate = tool === "opencode_delegate";
      const existingPart = state.messages.get(id)?.parts.find((part) => part.id === `${id}:tool`);
      const existingPrompt = str(existingPart?.metadata?.prompt);
      const contextMode = (str(args?.context) ?? str(existingPart?.metadata?.context) ?? "fresh").trim().toLowerCase() === "continue"
        ? "continue"
        : "fresh";
      const rawPrompt = delegate
        ? (str(args?.prompt) ?? str(args?.task) ?? str(args?.message) ?? existingPrompt ?? existingPart?.input ?? "")
        : "";
      const input = delegate
        ? (promptSummary(rawPrompt) ?? existingPart?.input)
        : (short(item.arguments) ?? existingPart?.input);
      const outputText = contentTexts(item.contentItems);
      const output = outputText
        ? short(outputText, delegate ? 12_000 : 4000)
        : short(item.result ?? item.output ?? item.content) ?? existingPart?.output;
      const metadata = asObj(existingPart?.metadata) ?? {};
      toolMessage([{
        id: `${id}:tool`,
        messageId: id,
        sessionId: state.threadId,
        kind: "tool",
        toolName: delegate ? "opencode" : tool,
        toolState,
        status: status ?? undefined,
        ...(input ? { input } : {}),
        ...(output ? { output } : {}),
        ...(toolState === "error" ? { error: str(item.error) ?? status ?? `${tool} failed` } : {}),
        metadata: {
          ...metadata,
          type: "dynamicToolCall",
          itemId: id,
          tool,
          ...(delegate ? { context: contextMode } : {}),
          ...(delegate && rawPrompt ? { prompt: short(rawPrompt, 12_000) } : {}),
        },
        createdAt,
        updatedAt: completedAt ?? this.now(),
      }]);
      return;
    }

    if (type === "mcpToolCall" || type === "webSearch" || type === "imageView") {
      const status = str(item.status);
      const toolState = mapItemToolState(status, "completed");
      const toolName = type === "mcpToolCall"
        ? [str(item.server), str(item.tool)].filter(Boolean).join(".") || "mcp"
        : type === "webSearch"
          ? "webSearch"
          : type === "imageView"
            ? "imageView"
            : str(item.name) ?? str(item.tool) ?? type;
      const input = short(item.arguments ?? item.action ?? item.query ?? item.path ?? item.tool ?? item);
      const output = short(item.result ?? item.output ?? item.aggregatedOutput ?? item.content);
      toolMessage([{
        id: `${id}:tool`,
        messageId: id,
        sessionId: state.threadId,
        kind: "tool",
        toolName,
        toolState,
        status: status ?? undefined,
        ...(input ? { input } : {}),
        ...(output ? { output } : {}),
        ...(toolState === "error" ? { error: str(item.error) ?? status ?? `${toolName} failed` } : {}),
        metadata: { ...item, type, itemId: id },
        createdAt,
        updatedAt: completedAt ?? this.now(),
      }]);
      return;
    }

    if (type === "contextCompaction") {
      state.ledger.compactionCount = (state.ledger.compactionCount ?? 0) + (liveStarted ? 0 : 1);
      if (state.contextUsage) {
        state.contextUsage = {
          ...state.contextUsage,
          ...(state.ledger.compactionCount ? { compactionCount: state.ledger.compactionCount } : {}),
        };
      }
      if (!state.messages.has(id)) {
        this.emitMessage(state, {
          id,
          sessionId: state.threadId,
          role: "system",
          status: liveStarted ? "streaming" : "completed",
          createdAt,
          updatedAt: completedAt ?? createdAt,
          parts: [{ id: `${id}:status`, messageId: id, sessionId: state.threadId, kind: "status", text: liveStarted ? "Compacting conversation…" : "Conversation compacted", status: liveStarted ? "running" : "completed", createdAt, updatedAt: completedAt ?? this.now() }],
        });
      } else if (!liveStarted) {
        const message = state.messages.get(id)!;
        message.status = "completed";
        message.parts = [{ id: `${id}:status`, messageId: id, sessionId: state.threadId, kind: "status", text: "Conversation compacted", status: "completed", createdAt, updatedAt: completedAt ?? this.now() }];
        this.updateMessage(state, message);
      }
      return;
    }

    if (type === "plan") {
      const text = str(item.text) ?? contentTexts(item.content);
      if (text) {
        const messageId = id;
        const existing = state.messages.get(messageId);
        const message: ChatV2Message = existing ?? { id: messageId, sessionId: state.threadId, role: "system", status: liveStarted ? "streaming" : "completed", createdAt, updatedAt: completedAt ?? createdAt, parts: [] };
        if (!existing) this.emitMessage(state, message);
        this.emitPart(state, message, { id: `${messageId}:status`, messageId, sessionId: state.threadId, kind: "status", text, status: liveStarted ? "running" : "completed", createdAt, updatedAt: completedAt ?? this.now() });
      }
      return;
    }

    if (type === "hookPrompt") {
      const text = contentTexts(item.fragments) || str(item.text) || "";
      if (text) {
        this.emitMessage(state, {
          id: `${id}:hook`,
          sessionId: state.threadId,
          role: "user",
          status: "completed",
          createdAt,
          updatedAt: completedAt ?? createdAt,
          parts: [{ id: `${id}:text:0`, messageId: id, sessionId: state.threadId, kind: "text", text, createdAt }],
        });
      }
      return;
    }

    // Unknown item types are rendered as a small status part instead of being silently lost.
    if (!opts.history) {
      const messageId = id;
      const existing = state.messages.get(messageId);
      const message: ChatV2Message = existing ?? { id: messageId, sessionId: state.threadId, role: "assistant", status: liveStarted ? "streaming" : "completed", createdAt, updatedAt: completedAt ?? createdAt, parts: [] };
      if (!existing) this.emitMessage(state, message);
      this.emitPart(state, message, { id: `${messageId}:status`, messageId, sessionId: state.threadId, kind: "status", text: type, status: liveStarted ? "running" : "completed", createdAt, updatedAt: completedAt ?? this.now() });
    }
  }

  // ---------------------------------------------------------------------------------------
  // Cache (usage/tasks survive desktop restarts and seed the phone list)
  // ---------------------------------------------------------------------------------------

  private cacheKey(projectName: string, threadId: string): string {
    return chatV2CacheKey(projectName, "local", threadId);
  }

  private scheduleCache(state: CodexThreadState): void {
    if (!this.cache) return;
    const key = this.threadKey(state.projectName, state.threadId);
    if (state.parentThreadId) return;
    const existing = this.cacheTimers.get(key);
    if (existing) clearTimeout(existing);
    const timer = setTimeout(() => {
      this.cacheTimers.delete(key);
      void this.trackCacheSave(state).catch((error) => this.log(`cache save failed thread=${state.threadId}: ${errorMessageOf(error)}`));
    }, 600);
    timer.unref?.();
    this.cacheTimers.set(key, timer);
  }

  private async saveCache(state: CodexThreadState): Promise<void> {
    if (!this.cache || state.parentThreadId) return;
    const messages = this.sortedMessages(state);
    const snapshotState = this.stateSnapshot(state);
    const entry = {
      projectName: state.projectName,
      mode: "local" as const,
      sessionId: state.threadId,
      sessionUpdatedAt: state.updatedAt,
      title: state.title,
      model: state.model,
      messageCount: messages.length,
      lastMessageId: messages.at(-1)?.id,
      messages,
      ...(snapshotState.usage ? { usage: snapshotState.usage } : {}),
      ...(snapshotState.tasks?.length ? { tasks: snapshotState.tasks } : {}),
      ...(state.preserveLocal ? { preserveLocal: true } : {}),
    };
    await this.cache.save(entry);
    this.cachedUsagePromises.delete(`${state.projectName}::${state.threadId}`);
  }

  private async loadCachedSnapshot(projectName: string, threadId: string): Promise<ChatV2Snapshot | undefined> {
    if (!this.cache) return undefined;
    const entry = await this.cache.load(this.cacheKey(projectName, threadId)).catch(() => undefined);
    if (!entry?.messages.length) return undefined;
    const state = this.ensureThreadState(projectName, threadId, "");
    for (const message of entry.messages) state.messages.set(message.id, message);
    if (entry.title) state.title = entry.title;
    if (entry.sessionUpdatedAt) state.updatedAt = entry.sessionUpdatedAt;
    if (entry.model) state.model = entry.model;
    state.status = "completed";
    this.seedCachedUsage(state, entry);
    if (entry.preserveLocal) state.preserveLocal = true;
    state.cacheSeeded = true;
    return this.snapshotFor(state);
  }

  async cachedUsageSummary(projectName: string, threadId: string): Promise<{ usage?: ChatV2SessionUsage; tasks?: ChatV2TaskUsage[] } | undefined> {
    const inMemory = this.threads.get(this.threadKey(projectName, threadId));
    if (inMemory) {
      const snap = this.stateSnapshot(inMemory);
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

  async shutdown(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    for (const timer of this.cacheTimers.values()) clearTimeout(timer);
    this.cacheTimers.clear();
    for (const server of [...this.servers.values()]) this.stopServer(server, "shutdown");
    await Promise.allSettled([...this.cacheWrites]);
    for (const state of this.threads.values()) {
      if (state.ledger.tasks.size) await this.saveCache(state).catch(() => undefined);
    }
  }
}
