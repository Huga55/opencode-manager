import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import type {
  ChatV2ContextUsage,
  ChatV2Delivery,
  ChatV2Event,
  ChatV2Message,
  ChatV2ModelRef,
  ChatV2Part,
  ChatV2PermissionRequest,
  ChatV2QuestionRequest,
  ChatV2RunStatus,
  ChatV2SessionState,
  ChatV2SessionUsage,
  ChatV2Snapshot,
  ChatV2SubagentStatus,
  ChatV2TaskUsage,
  ChatV2Usage,
} from "../src/types";
import { parseOpenCodeUsage } from "../src/usage";
import {
  RESTORED_CONTEXT_MARKER,
  V2EventAdapter,
  arr,
  asObj,
  mapMessageInfo,
  mapModelRef,
  num,
  str,
  type Json,
} from "./chatv2-events";
import { ShellEnvResolver } from "./shell-env";
import { ChatV2Cache, chatV2CacheKey, type ChatV2CacheEntry, type ChatV2Transcript } from "./chatv2-cache";
import { reconcilePending } from "./chatv2-interactions";
import { BODY_FILE_PLACEHOLDER, SANDBOX_BRIDGE_SCRIPT, SandboxBridge } from "./sandbox-bridge";

export type { ChatV2Event as V2Event, ChatV2Snapshot as V2Snapshot, ChatV2SessionState as V2SessionState, ChatV2Message as V2Message, ChatV2Part as V2Part, ChatV2ModelRef as V2ModelRef, ChatV2ContextUsage as V2ContextUsage } from "../src/types";
export type V2RunStatus = ChatV2RunStatus;
export type V2Permission = ChatV2PermissionRequest;
export type V2Question = ChatV2QuestionRequest;

/**
 * `opencode models` / the app's project setting use the string form `providerID/modelID`
 * (the model part may itself contain slashes, e.g. `openrouter/anthropic/claude-…`).
 */
export function parseModelRef(model?: string | null): ChatV2ModelRef | undefined {
  if (typeof model !== "string") return undefined;
  const value = model.trim();
  const separator = value.indexOf("/");
  if (separator <= 0 || separator === value.length - 1) return undefined;
  const providerID = value.slice(0, separator);
  if (providerID.includes("#")) return undefined;
  const variantStart = value.indexOf("#", separator + 1);
  const id = value.slice(separator + 1, variantStart === -1 ? undefined : variantStart);
  if (!id) return undefined;
  const variant = variantStart === -1 ? undefined : value.slice(variantStart + 1);
  if (variant !== undefined && (!variant || variant.includes("#"))) return undefined;
  return { providerID, id, ...(variant ? { variant } : {}) };
}

export function formatModelRef(model?: ChatV2ModelRef): string | undefined {
  return model ? `${model.providerID}/${model.id}${model.variant ? `#${model.variant}` : ""}` : undefined;
}

/** OpenCode v2 `/api/model` reports `variants` as `[{ id }]`; older shapes may use a record. */
export function parseModelVariants(raw: unknown): string[] {
  const ids: string[] = [];
  const add = (value: unknown) => {
    const text = typeof value === "string" ? value : str(asObj(value)?.id);
    if (text && !ids.includes(text)) ids.push(text);
  };
  if (Array.isArray(raw)) {
    for (const item of raw) add(item);
  } else {
    const record = asObj(raw);
    if (record) {
      for (const [key, value] of Object.entries(record)) {
        add(str(asObj(value)?.id) ?? key);
      }
    }
  }
  return ids;
}

/** Deterministic SBX sandbox name for a project directory. */
export function sandboxNameForCwd(cwd: string): string {
  const base = (cwd.split(/[\\/]/).filter(Boolean).pop() || "project")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 30) || "project";
  const hash = createHash("sha1").update(cwd.toLowerCase()).digest("hex").slice(0, 8);
  return `opencode-manager-${base}-${hash}`;
}

/**
 * `sbx run --name <existing> --cpus … --memory …` exits with this error: resource limits may
 * only be passed when creating a sandbox. Recovery is to rerun `sbx run` without the limits.
 */
export function isSandboxAlreadyExistsError(message: string): boolean {
  return /already exists/i.test(message) && /can only be used when creating|--(?:memory|cpus)\b/i.test(message);
}

export type V2RuntimeStatus = {
  projectName: string;
  mode: "local" | "sandbox";
  state: "starting" | "running" | "stopping" | "stopped";
  startedAt?: number;
};

/**
 * The OpenCode server no longer knows this session id (a deleted SBX sandbox, wiped storage or a
 * session deleted elsewhere). Callers can recover: the manager re-imports the cached transcript
 * under the same id, and only falls back to creating a brand-new session when that is impossible.
 */
export class V2SessionMissingError extends Error {
  constructor(readonly sessionId: string, message: string) {
    super(message);
    this.name = "V2SessionMissingError";
  }
}

export function isV2SessionMissingError(error: unknown): error is V2SessionMissingError {
  return error instanceof V2SessionMissingError;
}

/** 404 / SessionNotFound anywhere in a wrapped error message (the model switch has no status field). */
export function isMissingSessionMessage(message: string): boolean {
  return /status=404|\bHTTP 404\b|SessionNotFound|Session not found|no longer has session|has no session/i.test(message);
}

function isActiveRunStatus(status: string | undefined): boolean {
  return status === "running" || status === "starting" || status === "waiting" || status === "needs-input";
}

/** Upper bound for one string field in a stored transcript (tool output can be huge). */
const TRANSCRIPT_MAX_STRING = 20_000;
/** Budget for the replay text used when a transcript cannot be imported. */
const REPLAY_MAX_CHARS = 24_000;
/** OpenCode sends an SSE heartbeat every ~15s; silence for this long means the stream is dead. */
const SSE_STALL_TIMEOUT_MS = 45_000;
/** Chat opens load only the newest window; older pages are fetched on demand. */
export const DEFAULT_HISTORY_INITIAL_PAGE_SIZE = 20;
export const DEFAULT_HISTORY_OLDER_PAGE_SIZE = 100;
export const MIN_HISTORY_PAGE_SIZE = 5;
export const MAX_HISTORY_PAGE_SIZE = 200;

function rawMessageTime(value: unknown): number {
  const time = asObj(asObj(value)?.time);
  return num(time?.created) ?? 0;
}

function mergeRawMessages(existing: unknown[], incoming: unknown[]): Json[] {
  const byId = new Map<string, Json>();
  let fallback = 0;
  for (const item of [...existing, ...incoming]) {
    const raw = asObj(item);
    if (!raw) continue;
    const id = str(raw.id) ?? `raw:${fallback++}`;
    byId.set(id, raw);
  }
  return [...byId.values()].sort((left, right) => rawMessageTime(left) - rawMessageTime(right) || String(left.id ?? "").localeCompare(String(right.id ?? "")));
}

function sortChatMessages(messages: ChatV2Message[]): ChatV2Message[] {
  return [...messages].sort((left, right) => (left.createdAt ?? 0) - (right.createdAt ?? 0) || left.id.localeCompare(right.id));
}

/** Drop volatile `native` payloads and cap huge strings so a transcript stays cache-sized. */
export function sanitizeTranscriptMessage(value: unknown): Json {
  const sanitize = (input: unknown): unknown => {
    if (typeof input === "string") {
      return input.length > TRANSCRIPT_MAX_STRING ? `${input.slice(0, TRANSCRIPT_MAX_STRING)}…(truncated)` : input;
    }
    if (Array.isArray(input)) return input.map(sanitize);
    const obj = asObj(input);
    if (!obj) return input;
    const out: Json = {};
    for (const [key, item] of Object.entries(obj)) {
      if (key === "native") continue;
      out[key] = sanitize(item);
    }
    return out;
  };
  return sanitize(value) as Json;
}

/**
 * Compact human-readable transcript used as a last resort when the session cannot be re-imported
 * (older OpenCode server, no cached raw transcript). Text parts are kept verbatim; tool activity
 * is reduced to one line each, and the tail of the conversation wins when the budget is exceeded.
 */
export function formatTranscriptForReplay(messages: ChatV2Message[], maxChars = REPLAY_MAX_CHARS): string {
  const lines: string[] = [];
  for (const message of messages) {
    const texts: string[] = [];
    const tools: string[] = [];
    for (const part of message.parts) {
      if (part.kind === "text" && part.text?.trim()) texts.push(part.text.trim());
      else if (part.kind === "tool" && part.toolName) tools.push(`[tool ${part.toolName}${part.toolState ? `: ${part.toolState}` : ""}]`);
    }
    if (message.role === "user") {
      if (texts.length) lines.push(`User: ${texts.join("\n")}`);
    } else if (message.role === "assistant") {
      if (texts.length) lines.push(`Assistant: ${texts.join("\n")}`);
      if (tools.length) lines.push(`Assistant actions: ${tools.join(" ")}`);
    }
  }
  let text = lines.join("\n\n");
  if (text.length > maxChars) text = `…(earlier messages omitted)…\n\n${text.slice(-maxChars)}`;
  return text;
}

type ServerHandle = {
  key: string;
  projectName: string;
  cwd: string;
  url: string;
  password?: string;
  sandboxExe: string | null;
  sandboxName?: string;
  child: ChildProcessWithoutNullStreams;
  sseAbort?: AbortController;
  ready: Promise<void>;
  /** OpenCode session IDs known on this server; used to re-sync after an SSE reconnect. */
  sessions: Set<string>;
  /** Model labels (`provider/id`) reported by this server; `undefined` until the first fetch. */
  models?: Set<string>;
  /** Variant ids reported for each model label (`provider/id` -> [`low`, `high`, ...]). */
  modelVariants?: Map<string, string[]>;
  /** Set when an SSE drop was seen; cleared once re-synced on `server.connected`. */
  sseDropped?: boolean;
  /** Last full history resync, so a flapping SSE stream cannot re-fetch every session repeatedly. */
  lastResyncAt?: number;
  resyncing?: boolean;
  /** Delayed retry for a failed resync, so a session cannot stay `stale` forever. */
  resyncRetry?: ReturnType<typeof setTimeout>;
  resyncRetries?: number;
  /** True while replacing a failed `sbx run` child with one that omits resource limits. */
  retrying?: boolean;
  /** Persistent in-sandbox HTTP workers for REST calls (avoids one `sbx exec` per request). */
  httpBridge?: SandboxBridge;
  /** False after the server reports that the optional context usage endpoint is absent. */
  contextUsageSupported?: boolean;
  /** True once the server emitted `session.usage.updated` (cumulative usage events supported). */
  usageEventsSupported?: boolean;
};

type ApiResult = { res: Response; bodyText: string; json: unknown };

/**
 * Parse raw `curl -sS -i` output (optionally inside the old exec begin/end markers).
 *
 * A large POST body makes curl send `Expect: 100-continue`; the server's interim `HTTP/1.1 100
 * Continue` block then precedes the real response. Treating that first block as the response
 * turned a successful 200 import into `status=100` and lost the restored session. Skip all 1xx
 * interim responses and parse the final status/headers/body.
 */
export function parseCurlHttpResult(output: string, stripMarkers: boolean): ApiResult {
  const begin = "__CHATV2_HTTP_BEGIN__";
  const end = "__CHATV2_HTTP_END__";
  const beginAt = stripMarkers ? output.indexOf(begin) : -1;
  const endAt = stripMarkers ? output.indexOf(end) : -1;
  const payload = beginAt >= 0 && endAt > beginAt
    ? output.slice(beginAt + begin.length, endAt)
    : output;
  let normalized = payload.replace(/\r\n/g, "\n").replace(/^\n+/, "");
  // Drop any non-HTTP banner text (sbx progress/output) before the first status line.
  const firstStatus = /^HTTP\/\d(?:\.\d)?\s+\d{3}/im.exec(normalized);
  if (firstStatus && firstStatus.index > 0) normalized = normalized.slice(firstStatus.index).replace(/^\n+/, "");
  let status = 200;
  let bodyText = normalized;
  let head = "";
  let remaining = normalized;
  for (let guard = 0; guard < 8; guard++) {
    const separator = remaining.indexOf("\n\n");
    const block = separator >= 0 ? remaining.slice(0, separator) : "";
    const statusLine = block.split("\n").find((line) => /^HTTP\//i.test(line.trim())) ?? "";
    const match = /^HTTP\/\d(?:\.\d)?\s+(\d{3})/i.exec(statusLine.trim());
    if (!match) break;
    const code = Number(match[1]);
    status = code;
    head = block;
    bodyText = separator >= 0 ? remaining.slice(separator + 2) : "";
    // Informational 1xx response (100 Continue, 103 Early Hints): the final response follows.
    if (code >= 100 && code < 200 && separator >= 0 && /^HTTP\//im.test(bodyText)) {
      remaining = bodyText.replace(/^\n+/, "");
      continue;
    }
    break;
  }
  const statusLine = head.split("\n").find((line) => /^HTTP\//i.test(line.trim())) ?? "";
  const match = /^HTTP\/\d(?:\.\d)?\s+(\d{3})/i.exec(statusLine.trim());
  if (match) status = Number(match[1]);
  let json: unknown = null;
  try { json = bodyText ? JSON.parse(bodyText) : null; } catch { json = null; }
  const res = { ok: status >= 200 && status < 300, status, text: async () => bodyText } as unknown as Response;
  return { res, bodyText, json };
}

/** Lazy history pagination state per `<server key>::<sessionId>`. */
type HistoryPagingState = {
  /** Cursor for the next older page; undefined once the whole transcript was loaded. */
  olderCursor?: string;
  /** Raw OpenCode message records loaded so far, kept for a complete restore transcript. */
  raw: Json[];
  /** True once every older page has been loaded. */
  complete: boolean;
  /** True after at least one older page was appended, so a refresh keeps the advanced cursor. */
  loadedOlder: boolean;
};

type ShellCommandOptions = {
  /** Reset the timeout on every output chunk (inactivity timeout instead of total runtime). */
  idleTimeout?: boolean;
  /** Receive complete output lines (never enable for commands that may print secrets). */
  onLine?: (line: string, stream: "stdout" | "stderr") => void;
  /** Periodic progress callback while the command is running. */
  heartbeatMs?: number;
  onHeartbeat?: (elapsedSeconds: number, lastLine: string | undefined) => void;
};

type V1AuthEntry = { type?: string; key?: string; access?: string; refresh?: string; expires?: number };

export class ChatV2Manager extends EventEmitter {
  private servers = new Map<string, ServerHandle>();
  private runtime = new Map<string, V2RuntimeStatus>();
  private lastActivity = new Map<string, number>();
  private idleSweep?: ReturnType<typeof setInterval>;
  private readonly idleTimeoutMs = 20 * 60 * 1000;
  private snapshotRequests = new Map<string, Promise<ChatV2Snapshot>>();
  private sandboxMemory = "";
  private sandboxCpus = 0;
  /** Raw OpenCode message page sizes: newest page on chat open, page per "load older". */
  private historyInitialPageSize = DEFAULT_HISTORY_INITIAL_PAGE_SIZE;
  private historyOlderPageSize = DEFAULT_HISTORY_OLDER_PAGE_SIZE;
  /** Per-project overrides keyed by lower-cased workspace cwd; persist in host state. */
  private projectSandboxLimits = new Map<string, { memory: string; cpus: number }>();
  /** In-flight server starts, so two concurrent snapshots cannot spawn two servers (and two sandboxes). */
  private starting = new Map<string, Promise<ServerHandle>>();
  /** In-flight `ensureSession` calls, so a snapshot and the first prompt cannot create two sessions. */
  private ensuring = new Map<string, Promise<{ id: string; title?: string }>>();
  /** Last model applied per `<server>::<session>`, so a prompt does not re-switch every time. */
  private appliedModels = new Map<string, string>();
  /** Sessions whose history has been loaded from OpenCode in this process (adapter is fresh). */
  private historyLoaded = new Set<string>();
  /** Lazy pagination cursor/raw accumulator per server key and session. */
  private historyPaging = new Map<string, HistoryPagingState>();
  /** Deduplicate background context-usage refresh probes per server/session. */
  private contextUsageRefreshes = new Map<string, Promise<void>>();
  /** Deduplicate Session.Info usage refresh probes (fallback for servers without usage events). */
  private usageRefreshes = new Map<string, Promise<void>>();
  /** Debounced usage/task cache persistence per `<project>::<session>`. */
  private usageSaveTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private usageLocations = new Map<string, { projectName: string; mode: "local" | "sandbox"; sessionId: string }>();
  private usagePersistedSignatures = new Map<string, string>();
  private cachedUsagePromises = new Map<string, Promise<{ usage?: ChatV2SessionUsage; tasks?: ChatV2TaskUsage[] } | undefined>>();
  /** Consecutive authoritative empty lists, so one transient empty response cannot hide a card. */
  private emptyFormStreak = new Map<string, number>();
  private emptyPermissionStreak = new Map<string, number>();
  private interactionRechecks = new Map<string, ReturnType<typeof setTimeout>>();
  private pendingInteractionWatch = new Map<string, ReturnType<typeof setTimeout>>();
  private adapter: V2EventAdapter;
  private shellEnv: ShellEnvResolver;
  private cache?: ChatV2Cache;

  constructor(private opts: {
    gitBashPath: string | undefined;
    cacheDir?: string;
    log?: (msg: string) => void;
    now?: () => number;
    /** True while the project's SBX sandbox stays alive through idle periods. */
    keepSandboxAlive?: (projectName: string) => boolean | Promise<boolean>;
  }) {
    super();
    this.adapter = new V2EventAdapter({
      emit: (event) => {
        this.emit("event", event);
        this.scheduleUsageCacheSave(event);
        if (event.type === "question" || event.type === "permission") {
          this.watchPendingInteractions(event.projectName, event.sessionId);
        }
      },
      log: (message) => this.log(message),
      now: opts.now,
    });
    // Use the user's real Git Bash environment (not just the login profile) so proxies, PATH and
    // provider variables match what works in their terminal.
    this.shellEnv = new ShellEnvResolver({ bashPath: opts.gitBashPath, log: (message) => this.log(message) });
    this.idleSweep = setInterval(() => { void this.sweepIdleServers(); }, 60_000);
    this.idleSweep.unref?.();
    if (opts.cacheDir) {
      this.cache = new ChatV2Cache(opts.cacheDir, { log: (message) => this.log(`cache: ${message}`) });
    }
  }

  private log(msg: string) { this.opts.log?.(`[chatv2] ${msg.replace(/^\[chatv2\]\s*/, "")}`); }

  private setRuntime(key: string, projectName: string, mode: "local" | "sandbox", state: V2RuntimeStatus["state"]): void {
    const previous = this.runtime.get(key);
    if (previous?.state === state && previous.projectName === projectName) return;
    const next: V2RuntimeStatus = {
      projectName,
      mode,
      state,
      ...(state === "starting" ? { startedAt: Date.now() } : previous?.startedAt ? { startedAt: previous.startedAt } : {}),
    };
    this.runtime.set(key, next);
    this.emit("runtime", next);
  }

  setSandboxLimits(memory: string, cpus: number): void {
    this.sandboxMemory = memory.trim().toLowerCase();
    this.sandboxCpus = Math.max(0, Math.trunc(cpus));
  }

  setHistoryPageSizes(initial: number, older: number): void {
    const clamp = (value: number, fallback: number) => Number.isFinite(value)
      ? Math.min(MAX_HISTORY_PAGE_SIZE, Math.max(MIN_HISTORY_PAGE_SIZE, Math.trunc(value)))
      : fallback;
    this.historyInitialPageSize = clamp(initial, DEFAULT_HISTORY_INITIAL_PAGE_SIZE);
    this.historyOlderPageSize = clamp(older, DEFAULT_HISTORY_OLDER_PAGE_SIZE);
  }

  /** Set/clear the per-project limits override (used when the sandbox is recreated). */
  setProjectSandboxLimits(cwd: string, memory?: string, cpus?: number): void {
    const key = cwd.toLowerCase();
    if (memory === undefined && cpus === undefined) {
      this.projectSandboxLimits.delete(key);
      return;
    }
    this.projectSandboxLimits.set(key, {
      memory: (memory ?? "").trim().toLowerCase(),
      cpus: Math.max(0, Math.trunc(cpus ?? 0)),
    });
  }

  /** Replace all per-project overrides from persisted host state. */
  replaceProjectSandboxLimits(limits: Map<string, { memory: string; cpus: number }>): void {
    this.projectSandboxLimits.clear();
    for (const [cwd, value] of limits) {
      this.projectSandboxLimits.set(cwd.toLowerCase(), {
        memory: value.memory.trim().toLowerCase(),
        cpus: Math.max(0, Math.trunc(value.cpus)),
      });
    }
  }

  private sandboxLimitsFor(cwd: string): { memory: string; cpus: number } {
    return this.projectSandboxLimits.get(cwd.toLowerCase()) ?? {
      memory: this.sandboxMemory,
      cpus: this.sandboxCpus,
    };
  }

  getRuntime(projectName: string, cwd: string, sandboxExe: string | null): V2RuntimeStatus {
    const mode: "local" | "sandbox" = sandboxExe ? "sandbox" : "local";
    const key = `${mode}::${cwd.toLowerCase()}`;
    return this.runtime.get(key) ?? { projectName, mode, state: this.servers.has(key) ? "running" : "stopped" };
  }

  private touchServer(key: string): void {
    this.lastActivity.set(key, Date.now());
  }

  private serverHasActiveWork(server: ServerHandle): boolean {
    this.trackSubagentSessions(server);
    // A running subagent is a child session, and the parent session may already be `completed`.
    // Check both the tracked child sessions and the per-parent subagent list so an idle sweep can
    // never stop the SBX container while a subagent is still working.
    if (this.adapter.hasActiveSubagents(server.projectName, server.sessions)) return true;
    if (this.adapter.hasActiveBackgroundJobs(server.projectName)) return true;
    for (const sessionId of server.sessions) {
      const state = this.adapter.stateSnapshot(server.projectName, sessionId);
      if (state.status === "running" || state.status === "starting" || state.status === "waiting" || state.status === "needs-input") return true;
      if (state.pendingPermissions.length || state.pendingQuestions.length) return true;
      if (state.subagents?.some((subagent) => subagent.status === "running" || subagent.status === "waiting")) return true;
      if (state.backgroundJobs?.some((job) => job.status === "running")) return true;
    }
    return false;
  }

  /** Make sure child sessions referenced by local state are tracked on the server handle too. */
  private trackSubagentSessions(server: ServerHandle): void {
    for (const sessionId of [...server.sessions]) {
      const state = this.adapter.stateSnapshot(server.projectName, sessionId);
      for (const subagent of state.subagents ?? []) server.sessions.add(subagent.sessionId);
    }
  }

  private async sweepIdleServers(): Promise<void> {
    const now = Date.now();
    for (const [key, server] of [...this.servers]) {
      if (this.runtime.get(key)?.state === "starting") continue;
      const last = this.lastActivity.get(key);
      if (last === undefined) {
        this.lastActivity.set(key, now);
        continue;
      }
      if (now - last < this.idleTimeoutMs) continue;
      const keepAlive = await this.isSandboxKeepAlive(server);
      if (this.servers.get(key) !== server) continue;
      if (keepAlive) continue;
      // OpenCode's active list is authoritative for running agents AND their background subagent
      // child sessions. Ask the server before trusting local status: a stale local "running" must
      // not keep the container alive forever, and a real background subagent must keep it alive.
      const active = await this.fetchActiveSessions(server).catch(() => null);
      if (this.servers.get(key) !== server) continue;
      if (active === null) continue;
      if (active.size > 0) continue;
      if (this.serverHasActiveWork(server)) {
        // The local session/subagent status may be stale (missed SSE event or old server handle).
        // Reconcile it with the server; if it is still genuinely active/pending after that, keep
        // the container.
        this.trackSubagentSessions(server);
        await this.resyncServer(server, server.projectName);
        if (this.servers.get(key) !== server) continue;
        if (this.serverHasActiveWork(server)) continue;
      }
      this.log(`idle stop ${key} after ${Math.round((now - last) / 60000)}m`);
      this.setRuntime(key, server.projectName, server.sandboxExe ? "sandbox" : "local", "stopping");
      this.cleanupServer(key);
    }
  }

  private async isSandboxKeepAlive(server: ServerHandle): Promise<boolean> {
    if (!server.sandboxExe || !this.opts.keepSandboxAlive) return false;
    try {
      return (await this.opts.keepSandboxAlive(server.projectName)) === true;
    } catch (error) {
      this.log(`keep-alive check failed for ${server.projectName}: ${this.errMsg(error)}`);
      return false;
    }
  }

  private errMsg(err: unknown): string {
    const e = err as { message?: unknown; cause?: { message?: unknown; code?: unknown; syscall?: unknown } };
    const parts = [e?.message ? String(e.message) : String(err)];
    const cause = e?.cause;
    if (cause) {
      const causeMessage = cause.message ? String(cause.message) : String(cause);
      const code = cause.code ? ` code=${String(cause.code)}` : "";
      const syscall = cause.syscall ? ` syscall=${String(cause.syscall)}` : "";
      parts.push(`cause=${causeMessage}${code}${syscall}`);
    }
    return parts.join(" | ");
  }

  private authHeaders(server: ServerHandle, extra?: Record<string, string>): Record<string, string> {
    const headers: Record<string, string> = { ...(extra ?? {}) };
    if (server.password) headers.Authorization = `Basic ${Buffer.from(`opencode:${server.password}`).toString("base64")}`;
    return headers;
  }

  private async fetchJson(url: string, init: RequestInit | undefined, timeoutMs: number): Promise<ApiResult> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(new Error(`timeout after ${timeoutMs}ms`)), timeoutMs);
    try {
      const res = await fetch(url, { ...(init ?? {}), signal: controller.signal });
      const bodyText = await res.text().catch(() => "");
      let json: unknown = null;
      try { json = bodyText ? JSON.parse(bodyText) : null; } catch { json = null; }
      return { res, bodyText, json };
    } finally {
      clearTimeout(timer);
    }
  }

  private shellQuote(value: string): string {
    return `'${value.replace(/'/g, `'\\''`)}'`;
  }

  /**
   * The `sbx` executable is either a bare command name or an absolute Windows path chosen in the
   * app (`C:\Users\…\sbx.exe`). Commands are executed by Git Bash, which treats backslashes as
   * escape characters, so an unquoted path collapses to `C:Users…sbx.exe` (bash: command not
   * found, exit 127). Always quote it: the whole path (including spaces) is then passed verbatim.
   */
  private sandboxExeCommand(exe: string): string {
    return this.shellQuote(exe);
  }

  /**
   * Deterministic sbx sandbox name per workspace. We own this sandbox for Chat v2 so the
   * OpenCode server and all HTTP/SSE probes run in the SAME microVM (same localhost).
   */
  private sandboxName(cwd: string): string {
    return sandboxNameForCwd(cwd);
  }

  /** Run an arbitrary command inside the given sandbox via `sbx exec` (same VM as the server). */
  private sandboxExecCommand(server: { sandboxExe: string | null; sandboxName?: string }, inner: string, withStdin = false): string {
    if (!server.sandboxExe) throw new Error("Missing sandbox command for sandbox transport.");
    if (!server.sandboxName) throw new Error("Missing sandbox name for sandbox transport.");
    const exec = withStdin ? "exec -i" : "exec";
    return `${this.sandboxExeCommand(server.sandboxExe)} ${exec} ${this.shellQuote(server.sandboxName)} bash -lc ${this.shellQuote(inner)}`;
  }

  /**
   * Killing the host-side `sbx exec` client does not reliably terminate the `curl` running
   * inside the Linux VM (notably on Windows), leaking an SSE connection on every reconnect.
   * The SSE wrapper records its PID; kill that remote PID via a short best-effort exec.
   */
  private cleanupRemoteSse(server: ServerHandle, tag: string): void {
    if (!this.opts.gitBashPath || !server.sandboxExe || !server.sandboxName) return;
    const pidFile = `/tmp/${tag}.pid`;
    const quotedFile = this.shellQuote(pidFile);
    const script = `if [ -f ${quotedFile} ]; then pid=$(cat ${quotedFile} 2>/dev/null); if [ -n "$pid" ]; then kill "$pid" 2>/dev/null; fi; rm -f ${quotedFile}; fi`;
    try {
      const command = `${this.sandboxExeCommand(server.sandboxExe)} exec ${this.shellQuote(server.sandboxName)} bash -lc ${this.shellQuote(script)}`;
      void this.runShellCommand(command, server.cwd, 5000).catch(() => undefined);
    } catch { /* best effort */ }
  }

  /**
   * Kill a spawned Git Bash process AND its children. On Windows `child.kill()` only kills bash:
   * the nested `sbx.exe` process stayed alive after a timeout, kept working on the same sandbox
   * name and made every later attempt hang behind the orphan.
   */
  private killChildTree(child: { pid?: number; killed?: boolean; kill: () => boolean }, processGroup = false): void {
    if (process.platform === "win32" && child.pid) {
      try {
        const killer = spawn("taskkill", ["/pid", String(child.pid), "/T", "/F"], { windowsHide: true, stdio: "ignore" });
        killer.once("error", () => { /* fall back to child.kill below */ });
      } catch { /* fall back to child.kill below */ }
    } else if (process.platform !== "win32" && processGroup && child.pid) {
      // The launcher was spawned detached, so its pid is the process-group id: kill bash + sbx + curl
      // instead of leaving a hung `sbx exec` holding the sandbox connection.
      try { process.kill(-child.pid, "SIGKILL"); } catch { /* group already gone */ }
    }
    try { if (!child.killed) child.kill(); } catch { /* already gone */ }
  }

  /**
   * Run a command through Git Bash and return stdout. `input` is written to stdin (never logged).
   * Output is never logged by default because auth export/import commands print credentials; pass
   * `options.onLine` only for safe commands like sandbox preparation.
   */
  private runShellCommand(command: string, cwd: string, timeoutMs: number, input?: string, options?: ShellCommandOptions): Promise<string> {
    if (!this.opts.gitBashPath) return Promise.reject(new Error("Git Bash is not installed. Install Git for Windows to continue."));
    return this.shellEnv.launch(command, true).then((launch) => new Promise<string>((resolve, reject) => {
      const child = spawn(this.opts.gitBashPath!, launch.args, { cwd, env: launch.env, windowsHide: true, stdio: ["pipe", "pipe", "pipe"] });
      let out = "";
      let err = "";
      let settled = false;
      let timer: ReturnType<typeof setTimeout> | undefined;
      let heartbeat: ReturnType<typeof setInterval> | undefined;
      const startedAt = Date.now();
      let tail = "";
      const lineBuffers: Record<"stdout" | "stderr", string> = { stdout: "", stderr: "" };
      const emitLine = (stream: "stdout" | "stderr", line: string) => {
        const text = line.trim();
        if (!text) return;
        try { options?.onLine?.(text, stream); } catch { /* logging must never break the command */ }
      };
      const feedLines = (stream: "stdout" | "stderr", text: string) => {
        if (!options?.onLine) return;
        const parts = (lineBuffers[stream] + text).split(/\r\n|\n|\r/);
        lineBuffers[stream] = parts.pop() ?? "";
        for (const part of parts) emitLine(stream, part);
      };
      const flushLines = () => {
        if (!options?.onLine) return;
        for (const stream of ["stdout", "stderr"] as const) {
          if (lineBuffers[stream]) emitLine(stream, lineBuffers[stream]);
          lineBuffers[stream] = "";
        }
      };
      const finish = (fn: () => void) => {
        if (settled) return;
        settled = true;
        if (timer) clearTimeout(timer);
        if (heartbeat) clearInterval(heartbeat);
        fn();
      };
      const armTimer = () => {
        if (timer) clearTimeout(timer);
        timer = setTimeout(() => {
          this.killChildTree(child);
          const detail = options?.idleTimeout && tail.trim() ? ` Latest output: ${tail.trim().slice(-400)}` : "";
          const kind = options?.idleTimeout ? " without new output" : "";
          finish(() => reject(new Error(`timed out after ${timeoutMs}ms${kind}${detail}`)));
        }, timeoutMs);
        timer.unref?.();
      };
      armTimer();
      if (options?.heartbeatMs && options.onHeartbeat) {
        const beat = () => {
          const lines = tail.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
          const lastLine = lines.length ? lines[lines.length - 1] : undefined;
          try { options.onHeartbeat!(Math.round((Date.now() - startedAt) / 1000), lastLine); } catch { /* */ }
        };
        heartbeat = setInterval(beat, options.heartbeatMs);
        heartbeat.unref?.();
      }
      const onChunk = (stream: "stdout" | "stderr", chunk: Buffer) => {
        const text = chunk.toString();
        if (stream === "stdout") out += text;
        else err += text;
        if (options?.idleTimeout) tail = (tail + text).slice(-800);
        feedLines(stream, text);
        if (options?.idleTimeout) armTimer();
      };
      child.stdout.on("data", (chunk: Buffer) => onChunk("stdout", chunk));
      child.stderr.on("data", (chunk: Buffer) => onChunk("stderr", chunk));
      child.once("error", (error) => finish(() => reject(error)));
      child.once("close", (code) => finish(() => {
        flushLines();
        if (code === 0) resolve(out);
        else reject(new Error((err.trim() || out.trim() || `exited with code ${code ?? "unknown"}`).slice(0, 400)));
      }));
      // The payload may contain provider secrets: it is only piped to the child, never logged.
      child.stdin.on("error", () => { /* the child may exit before reading */ });
      child.stdin.end(input ?? "");
    }));
  }

  /** Integration IDs present in `opencode auth export` JSON (values are never logged). */
  private credentialIntegrationIds(json: string): Set<string> {
    const ids = new Set<string>();
    try {
      const parsed: unknown = JSON.parse(json);
      if (Array.isArray(parsed)) {
        for (const item of parsed) {
          const integrationID = asObj(item)?.integrationID;
          if (typeof integrationID === "string" && integrationID) ids.add(integrationID);
        }
      }
    } catch { /* not a credential export */ }
    return ids;
  }

  /**
   * OpenCode 1.x stores credentials in `auth.json` (`$XDG_DATA_HOME` or `~/.local/share`).
   * A v1 host is common even when the sandbox runs v2, so the app reads that file directly.
   * Values stay in memory and are never logged; only provider ids are exposed as diagnostics.
   */
  private async readHostV1Auth(cwd: string): Promise<Record<string, V1AuthEntry> | undefined> {
    for (const command of [
      'cat "${XDG_DATA_HOME:-$HOME/.local/share}/opencode/auth.json"',
      'cat "$HOME/.local/share/opencode/auth.json"',
    ]) {
      const result = await this.tryShell(command, cwd, 15000);
      if (result.error || !result.output.trim()) continue;
      try {
        const parsed: unknown = JSON.parse(result.output);
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) return parsed as Record<string, V1AuthEntry>;
      } catch { /* try the next location */ }
    }
    return undefined;
  }

  /** The Go/Zen account key from a 1.x `auth.json` (v1 id `opencode`, v2 id `opencode-go`). */
  private v1ApiKey(auth: Record<string, V1AuthEntry> | undefined): string | undefined {
    for (const provider of ["opencode-go", "opencode"]) {
      const entry = auth?.[provider];
      if (!entry) continue;
      if ((entry.type === "api" || entry.type === "zen") && typeof entry.key === "string" && entry.key.trim()) {
        return entry.key.trim();
      }
    }
    return undefined;
  }

  /** Convert a 1.x OAuth entry into the v2 `auth import` shape (the only shape v2 can ingest). */
  private v1OAuthCredential(auth: Record<string, V1AuthEntry> | undefined): string | undefined {
    const entry = auth?.opencode ?? auth?.["opencode-go"];
    if (!entry || entry.type !== "oauth") return undefined;
    if (typeof entry.access !== "string" || typeof entry.refresh !== "string" || typeof entry.expires !== "number") return undefined;
    return JSON.stringify([{
      id: `cred_${randomUUID().replace(/-/g, "").slice(0, 26)}`,
      integrationID: "opencode",
      label: "OpenCode 1.x",
      active: true,
      value: { type: "oauth", methodID: "device", refresh: entry.refresh, access: entry.access, expires: entry.expires },
    }]);
  }

  /** Run a command, returning either stdout or a short error (never the credential payload). */
  private async tryShell(command: string, cwd: string, timeoutMs: number): Promise<{ output: string; error?: string }> {
    try {
      return { output: await this.runShellCommand(command, cwd, timeoutMs) };
    } catch (error) {
      return { output: "", error: this.errMsg(error) };
    }
  }

  /**
   * Read stored credentials from the host. The default command talks to OpenCode's background
   * service (the same store a Git Bash TUI uses); `--standalone` reads the database directly and is
   * the fallback for installs where the service is unavailable.
   */
  private async exportHostCredentials(cwd: string): Promise<{ integrations: string[]; output: string; error?: string }> {
    let lastError: string | undefined;
    for (const command of ["opencode auth export", "opencode --standalone auth export"]) {
      const result = await this.tryShell(command, cwd, 30000);
      if (!result.error) return { integrations: [...this.credentialIntegrationIds(result.output)], output: result.output };
      lastError = result.error;
    }
    return { integrations: [], output: "", ...(lastError ? { error: lastError } : {}) };
  }

  private async exportSandboxCredentials(sandboxExe: string, sandboxName: string, cwd: string): Promise<{ integrations: string[]; output: string; error?: string }> {
    const exe = this.sandboxExeCommand(sandboxExe);
    const name = this.shellQuote(sandboxName);
    let lastError: string | undefined;
    for (const command of [
      `${exe} exec ${name} opencode auth export`,
      `${exe} exec ${name} opencode --standalone auth export`,
    ]) {
      const result = await this.tryShell(command, cwd, 60000);
      if (!result.error) return { integrations: [...this.credentialIntegrationIds(result.output)], output: result.output };
      lastError = result.error;
    }
    return { integrations: [], output: "", ...(lastError ? { error: lastError } : {}) };
  }

  private async importSandboxCredentials(sandboxExe: string, sandboxName: string, cwd: string, payload: string): Promise<void> {
    const exe = this.sandboxExeCommand(sandboxExe);
    const name = this.shellQuote(sandboxName);
    let lastError: unknown;
    for (const command of [
      `${exe} exec -i ${name} opencode --standalone auth import`,
      `${exe} exec -i ${name} opencode auth import`,
    ]) {
      try {
        await this.runShellCommand(command, cwd, 60000, payload);
        return;
      } catch (error) {
        lastError = error;
      }
    }
    throw lastError instanceof Error ? lastError : new Error(String(lastError));
  }

  private sandboxLimitArgs(cwd?: string): string {
    const limits = cwd ? this.sandboxLimitsFor(cwd) : { memory: this.sandboxMemory, cpus: this.sandboxCpus };
    return [
      limits.cpus > 0 ? `--cpus ${limits.cpus}` : "",
      limits.memory ? `--memory ${this.shellQuote(limits.memory)}` : "",
    ].filter(Boolean).join(" ");
  }

  /**
   * Give the sandbox the OpenCode credentials the user already has in Git Bash.
   *
   * OpenCode stores credentials in its own data directory: the host database is not shared with
   * the sandbox, so premium models fail there even though the same account works in a terminal.
   * Official `opencode auth export` / `auth import` bridge the credential store. It runs before
   * the in-sandbox server starts, and only adds integrations the sandbox does not have yet, so a
   * token refreshed inside the sandbox is never overwritten by a stale host copy.
   */
  private async prepareSandboxAuth(sandboxExe: string, sandboxName: string, cwd: string): Promise<boolean> {
    const exe = this.sandboxExeCommand(sandboxExe);
    const name = this.shellQuote(sandboxName);
    const host = await this.exportHostCredentials(cwd);
    const v1 = await this.readHostV1Auth(cwd);
    let credentialsPayload = host.integrations.length ? host.output : undefined;
    let hostIds = host.integrations;
    if (!hostIds.length) {
      // A v1 host cannot export v2 credentials; its OAuth entry is still convertible.
      const oauth = this.v1OAuthCredential(v1);
      if (oauth) {
        credentialsPayload = oauth;
        hostIds = ["opencode"];
      }
    }
    let existing = await this.exportSandboxCredentials(sandboxExe, sandboxName, cwd);
    let sandboxExists = !existing.error;
    if (!sandboxExists) {
      // The sandbox does not exist yet (or cannot be probed). Create it through the same
      // `sbx run ... -- <args>` path as the server launch: `sbx create` hangs silently on current
      // kit-based sbx builds, and `run --detach` kept an attached agent alive. `--version` exits
      // immediately while leaving the sandbox initialized for the server and auth import below.
      const limits = this.sandboxLimitArgs(cwd);
      const effectiveLimits = this.sandboxLimitsFor(cwd);
      const createCommand = `${exe} run --name ${name}${limits ? ` ${limits}` : ""} opencode -- '--version'`;
      this.log(`sandbox auth: preparing sandbox name=${sandboxName} cpus=${effectiveLimits.cpus || "auto"} memory=${effectiveLimits.memory || "auto"}`);
      try {
        await this.runShellCommand(createCommand, cwd, 180000, undefined, {
          idleTimeout: true,
          onLine: (line) => this.log(`sbx prepare [${sandboxName}]: ${line.slice(0, 500)}`),
          heartbeatMs: 30_000,
          onHeartbeat: (elapsed, lastLine) => {
            this.log(`sbx prepare [${sandboxName}]: still preparing (${elapsed}s, no new output)${lastLine ? ` last=${lastLine.slice(0, 200)}` : ""}`);
          },
        });
      } catch (error) {
        const message = this.errMsg(error);
        if (isSandboxAlreadyExistsError(message)) {
          // The sandbox already exists, so it simply does not accept creation-only limits.
          this.log(`sandbox auth: sandbox already exists, continuing name=${sandboxName}`);
        } else {
          this.log(`sandbox auth: sandbox preparation failed name=${sandboxName}: ${message}`);
        }
      }
      existing = await this.exportSandboxCredentials(sandboxExe, sandboxName, cwd);
      sandboxExists = !existing.error;
    }
    if (!hostIds.length) {
      if (v1 && Object.keys(v1).length) {
        this.log(`sandbox auth: host 1.x auth.json providers=${Object.keys(v1).join(",")} apiKey=${Boolean(this.v1ApiKey(v1))}`);
      } else if (host.error) {
        this.log(`sandbox auth: host export failed name=${sandboxName} error=${host.error}`);
      } else {
        this.log(`sandbox auth: host has no stored credentials name=${sandboxName}`);
      }
      return sandboxExists;
    }
    if (existing.error) this.log(`sandbox auth: sandbox export failed name=${sandboxName} error=${existing.error}`);
    const missing = hostIds.filter((id) => !existing.integrations.includes(id));
    if (!missing.length) {
      this.log(`sandbox auth: credentials already present name=${sandboxName} integrations=${existing.integrations.join(",")}`);
      return sandboxExists;
    }
    await this.importSandboxCredentials(sandboxExe, sandboxName, cwd, credentialsPayload!);
    const after = await this.exportSandboxCredentials(sandboxExe, sandboxName, cwd);
    this.log(`sandbox auth: imported host credentials name=${sandboxName} added=${missing.join(",")} ok=${missing.every((id) => after.integrations.includes(id))}`);
    return sandboxExists;
  }

  private async readCredentials(server: ServerHandle): Promise<string[]> {
    try {
      const { res, json } = await this.apiFetch(server, `${server.url}/api/credential`, { method: "GET", headers: this.authHeaders(server) }, 10000);
      if (!res.ok) return [];
      return [...new Set(arr(asObj(json)?.data).map((item) => str(asObj(item)?.integrationID)).filter((id): id is string => Boolean(id)))];
    } catch {
      return [];
    }
  }

  /** Diagnostic: which stored integrations the ACTIVE server can see (IDs only, never values). */
  private async logServerCredentials(server: ServerHandle): Promise<void> {
    const integrations = await this.readCredentials(server);
    this.log(`server stored credentials=${integrations.length}${integrations.length ? ` integrations=${integrations.join(",")}` : " (none)"}`);
  }

  /** Info for the `/connect` command: server catalog + credential visibility on host and sandbox. */
  /** Provider env var names that are non-empty inside the sandbox (values never leave it). */
  private async readSandboxEnv(sandboxExe: string, sandboxName: string, cwd: string): Promise<string[]> {
    const keys = ["OPENCODE_API_KEY", "OPENAI_API_KEY", "ANTHROPIC_API_KEY", "GOOGLE_GENERATIVE_AI_API_KEY", "GROQ_API_KEY", "OPENROUTER_API_KEY", "XAI_API_KEY", "GITHUB_TOKEN"];
    const script = keys.map((key) => `[ -n "\${${key}:-}" ] && printf '%s\\n' ${key}`).join("; ");
    const command = `${this.sandboxExeCommand(sandboxExe)} exec ${this.shellQuote(sandboxName)} bash -lc ${this.shellQuote(script)}`;
    const result = await this.tryShell(command, cwd, 60000);
    return result.error ? [] : result.output.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  }

  async getAuthInfo(projectName: string, cwd: string, sandboxExe: string | null): Promise<import("../src/types").OpenCodeAuthInfo> {
    const server = await this.ensureServer(projectName, cwd, sandboxExe);
    await server.ready;
    // Same wait/settle logic as the model picker, so the dialog does not report an empty catalog
    // while the server is still loading providers.
    const labels = await this.listModels(projectName, cwd, sandboxExe);
    const counts = new Map<string, number>();
    for (const label of labels) {
      const provider = label.split("/")[0];
      counts.set(provider, (counts.get(provider) ?? 0) + 1);
    }
    const host = await this.exportHostCredentials(cwd);
    const v1 = await this.readHostV1Auth(cwd);
    const v1OpencodeType = v1?.opencode?.type ?? v1?.["opencode-go"]?.type;
    const hostVersion = (await this.tryShell("opencode --version", cwd, 15000)).output.trim().split(/\r?\n/)[0];
    let sandboxCredentials: string[] | undefined;
    let sandboxCredentialsError: string | undefined;
    let sandboxEnv: string[] | undefined;
    let sandboxVersion: string | undefined;
    if (sandboxExe && server.sandboxName) {
      const sandbox = await this.exportSandboxCredentials(sandboxExe, server.sandboxName, cwd);
      sandboxCredentials = sandbox.integrations.sort();
      sandboxCredentialsError = sandbox.error;
      sandboxEnv = (await this.readSandboxEnv(sandboxExe, server.sandboxName, cwd)).sort();
      const versionCommand = `${this.sandboxExeCommand(sandboxExe)} exec ${this.shellQuote(server.sandboxName)} opencode --version`;
      sandboxVersion = (await this.tryShell(versionCommand, cwd, 30000)).output.trim().split(/\r?\n/)[0];
    }
    return {
      mode: sandboxExe ? "sandbox" : "local",
      ...(server.sandboxName ? { sandboxName: server.sandboxName } : {}),
      serverUrl: server.url,
      models: { total: labels.length, providers: [...counts.entries()].map(([id, count]) => ({ id, count })).sort((left, right) => right.count - left.count) },
      serverCredentials: (await this.readCredentials(server)).sort(),
      hostCredentials: host.integrations.sort(),
      ...(host.error ? { hostCredentialsError: host.error } : {}),
      ...(v1 ? { hostV1Credentials: Object.keys(v1).sort() } : {}),
      ...(v1OpencodeType ? { hostV1OpencodeType: v1OpencodeType } : {}),
      hostEnv: Object.keys(this.shellEnv.cached() ?? {})
        .filter((key) => /^(OPENCODE_API_KEY|OPENAI_API_KEY|ANTHROPIC_API_KEY|GOOGLE_GENERATIVE_AI_API_KEY|GROQ_API_KEY|OPENROUTER_API_KEY|XAI_API_KEY|GITHUB_TOKEN)$/i.test(key))
        .sort(),
      ...(hostVersion ? { hostVersion } : {}),
      ...(sandboxCredentials ? { sandboxCredentials } : {}),
      ...(sandboxCredentialsError ? { sandboxCredentialsError } : {}),
      ...(sandboxEnv ? { sandboxEnv } : {}),
      ...(sandboxVersion ? { sandboxVersion } : {}),
    };
  }

  /**
   * Restart the OpenCode server for a workspace (used by `/connect` after changing shell env or
   * sbx secrets). Re-captures the interactive shell environment, but keeps the sandbox itself.
   */
  async restartServer(projectName: string, cwd: string, sandboxExe: string | null): Promise<void> {
    const mode = sandboxExe ? "sandbox" : "local";
    const key = `${mode}::${cwd.toLowerCase()}`;
    const server = this.servers.get(key);
    if (server) {
      try { server.httpBridge?.close(); } catch { /* already closed */ }
      try { server.sseAbort?.abort(); } catch { /* already gone */ }
      try { if (!server.child.killed) server.child.kill(); } catch { /* already gone */ }
      this.servers.delete(key);
    }
    this.starting.delete(key);
    this.shellEnv.reset();
    if (sandboxExe) {
      // Stop the sandbox so the next `sbx run` starts it with the freshly captured environment and
      // sbx secrets (a killed `sbx run` child can leave the in-sandbox server alive).
      const name = this.sandboxName(cwd);
      await this.tryShell(`${this.sandboxExeCommand(sandboxExe)} stop ${this.shellQuote(name)}`, cwd, 60000);
    }
    await this.ensureServer(projectName, cwd, sandboxExe);
  }

  /**
   * Stop and remove the project's SBX sandbox, then start a fresh one with the project's limits.
   * SBX accepts `--memory`/`--cpus` only while creating a sandbox, so changing limits on an
   * existing one requires this full recreate. Host workspace files survive; sandbox-internal
   * state is wiped and cached chats are restored by the normal session recovery path.
   */
  async recreateSandbox(projectName: string, cwd: string, sandboxExe: string | null): Promise<void> {
    if (!sandboxExe) throw new Error("SBX mode is disabled. Switch the project to SBX mode first.");
    if (!this.opts.gitBashPath) throw new Error("Git Bash is not installed. Install Git for Windows to continue.");
    const key = `sandbox::${cwd.toLowerCase()}`;
    if (this.starting.has(key)) {
      throw new Error("The SBX sandbox is still starting. Wait for it to finish before recreating.");
    }
    const name = this.sandboxName(cwd);
    const limits = this.sandboxLimitsFor(cwd);
    const server = this.servers.get(key);
    if (server) {
      this.setRuntime(key, projectName, "sandbox", "stopping");
      // The explicit `sbx stop`/`rm` below owns teardown; avoid cleanupServer spawning its own
      // fire-and-forget stop that could race with recreate.
      this.cleanupServer(key, undefined, { stopSandbox: false });
    }
    const exe = this.sandboxExeCommand(sandboxExe);
    const quotedName = this.shellQuote(name);
    this.log(`recreating sandbox name=${name} memory=${limits.memory || "auto"} cpus=${limits.cpus || "auto"}`);
    await this.tryShell(`${exe} stop ${quotedName}`, cwd, 60000);
    const removed = await this.tryShell(`${exe} rm --force ${quotedName}`, cwd, 180000);
    if (removed.error && !/not found|no such|does not exist/i.test(removed.error)) {
      this.setRuntime(key, projectName, "sandbox", "stopped");
      throw new Error(`Failed to remove SBX sandbox ${name}: ${removed.error}`);
    }
    this.shellEnv.reset();
    const next = await this.ensureServer(projectName, cwd, sandboxExe);
    try {
      await next.ready;
    } catch (error) {
      if (this.servers.get(key) === next) this.cleanupServer(key);
      throw error;
    }
    this.log(`sandbox recreated name=${name} memory=${limits.memory || "auto"} cpus=${limits.cpus || "auto"}`);
  }

  private async fetchViaSandbox(server: ServerHandle, url: string, init: RequestInit | undefined, timeoutMs: number): Promise<ApiResult> {
    if (!this.opts.gitBashPath) throw new Error("Git Bash is not installed. Install Git for Windows to continue.");
    if (!server.sandboxExe) throw new Error("Missing sandbox command for sandbox transport.");
    const method = String(init?.method ?? "GET").toUpperCase();
    const headers = (init?.headers as Record<string, string> | undefined) ?? {};
    const body = typeof init?.body === "string" ? init.body : undefined;
    // Build a curl command executed INSIDE the managed sandbox so it can reach 127.0.0.1 there.
    const curlArgs: string[] = ["curl", "-sS", "-i", "-H", "Expect:", "--max-time", String(Math.max(5, Math.ceil(timeoutMs / 1000))), "-X", method];
    for (const [key, value] of Object.entries(headers)) {
      curlArgs.push("-H", `${key}: ${value}`);
    }
    if (body !== undefined) {
      // Keep request bodies out of the Windows/sandbox command line. Large prompts and JSON with
      // quotes used to be truncated or mangled, which OpenCode reported as "Expected a valid JSON
      // body". The body is streamed to `sbx exec -i` over stdin instead.
      curlArgs.push("--data-binary", "@-");
    }
    curlArgs.push(url);
    const curl = curlArgs.map((argument) => this.shellQuote(argument)).join(" ");
    // Wrap output in markers so any `sbx exec` banner/progress text can't be mistaken for the
    // HTTP response. The exit code of curl is preserved.
    const inner = `printf '\\n__CHATV2_HTTP_BEGIN__\\n'; ${curl}; __chatv2_code=$?; printf '\\n__CHATV2_HTTP_END__\\n'; exit $__chatv2_code`;
    const command = this.sandboxExecCommand(server, inner, body !== undefined);
    const safeCmd = command.replace(/(Authorization:\s*Basic\s+)[A-Za-z0-9+/=]+/gi, "$1[redacted]");
    this.log(`sandbox http ${method} ${url} cmd=${safeCmd}`);
    const startedAt = Date.now();
    const launch = await this.shellEnv.launch(command, true);
    const posix = process.platform !== "win32";
    const output = await new Promise<string>((resolve, reject) => {
      const child = spawn(this.opts.gitBashPath!, launch.args, {
        cwd: server.cwd,
        env: launch.env,
        windowsHide: true,
        detached: posix,
        stdio: ["pipe", "pipe", "pipe"],
      });
      if (body !== undefined) {
        child.stdin.on("error", () => { /* child may exit before consuming stdin */ });
        child.stdin.write(body);
        child.stdin.end();
      }
      const outChunks: Buffer[] = [];
      const errChunks: Buffer[] = [];
      let outBytes = 0;
      const outText = () => Buffer.concat(outChunks).toString("utf8");
      const errText = () => Buffer.concat(errChunks).toString("utf8");
      const timer = setTimeout(() => {
        this.killChildTree(child, posix);
        const err = errText();
        const buf = Buffer.concat(outChunks, Math.min(outBytes, 4096)).toString("utf8");
        const detail = [err.trim() ? `stderr=${err.trim().slice(0, 400)}` : "", buf.trim() ? `stdout=${buf.trim().slice(0, 400)}` : ""].filter(Boolean).join(" | ");
        reject(new Error(`timeout after ${timeoutMs}ms${detail ? ` (${detail})` : ""}`));
      }, timeoutMs);
      // Accumulate Buffers instead of concatenating decoded chunks: large session-history pages
      // (tens of MB) must neither go quadratic nor split UTF-8 characters at chunk boundaries.
      child.stdout.on("data", (chunk: Buffer) => { outChunks.push(chunk); outBytes += chunk.length; });
      child.stderr.on("data", (chunk: Buffer) => { errChunks.push(chunk); });
      child.once("error", (error) => { clearTimeout(timer); reject(error); });
      child.once("close", (code) => {
        clearTimeout(timer);
        const buf = outText();
        const err = errText();
        if (code === 0 || buf.includes("\r\n\r\n") || buf.includes("\n\n")) resolve(buf);
        else reject(new Error(err.trim() || buf.trim() || `sandbox curl exited with code ${code ?? "unknown"}`));
      });
    });

    const elapsedMs = Date.now() - startedAt;
    if (elapsedMs > 5_000 || output.length > 1_000_000) {
      this.log(`sandbox http slow response ${method} ${url} ms=${elapsedMs} chars=${output.length}`);
    }
    return parseCurlHttpResult(output, true);
  }

  private getSandboxBridge(server: ServerHandle): SandboxBridge {
    if (server.httpBridge) return server.httpBridge;
    if (!this.opts.gitBashPath) throw new Error("Git Bash is not installed. Install Git for Windows to continue.");
    const posix = process.platform !== "win32";
    const bridge = new SandboxBridge({
      spawnWorker: async () => {
        const command = this.sandboxExecCommand(server, SANDBOX_BRIDGE_SCRIPT, true);
        const launch = await this.shellEnv.launch(command, true);
        return { bashPath: this.opts.gitBashPath!, args: launch.args, env: launch.env, cwd: server.cwd, posix };
      },
      killChild: (child, processGroup) => this.killChildTree(child, processGroup),
      maxWorkers: 2,
      log: (message) => this.log(`sandbox bridge ${server.projectName}: ${message}`),
    });
    server.httpBridge = bridge;
    return bridge;
  }

  private async fetchViaSandboxBridge(server: ServerHandle, url: string, init: RequestInit | undefined, timeoutMs: number): Promise<ApiResult> {
    if (!this.opts.gitBashPath) throw new Error("Git Bash is not installed. Install Git for Windows to continue.");
    if (!server.sandboxExe) throw new Error("Missing sandbox command for sandbox transport.");
    const method = String(init?.method ?? "GET").toUpperCase();
    const headers = (init?.headers as Record<string, string> | undefined) ?? {};
    const body = typeof init?.body === "string" ? init.body : undefined;
    // Curl argv for the persistent in-sandbox worker. Bodies are streamed after the framed
    // request line so large prompts never touch the Windows/sandbox command line.
    const curlArgs: string[] = ["-sS", "-i", "-H", "Expect:", "--max-time", String(Math.max(5, Math.ceil(timeoutMs / 1000))), "-X", method];
    for (const [key, value] of Object.entries(headers)) {
      curlArgs.push("-H", `${key}: ${value}`);
    }
    if (body !== undefined) curlArgs.push("--data-binary", BODY_FILE_PLACEHOLDER);
    curlArgs.push(url);
    this.log(`sandbox http ${method} ${url} via=bridge`);
    const startedAt = Date.now();
    const result = await this.getSandboxBridge(server).request({ curlArgs, body, timeoutMs });
    const elapsedMs = Date.now() - startedAt;
    const hasHeaders = result.output.includes("\r\n\r\n") || result.output.includes("\n\n");
    if (result.exitCode !== 0 && !hasHeaders) {
      const err = result.stderr.trim();
      const out = result.output.trim();
      throw new Error(err || out || `sandbox curl exited with code ${result.exitCode}`);
    }
    if (elapsedMs > 5_000 || result.output.length > 1_000_000) {
      this.log(`sandbox http slow response ${method} ${url} ms=${elapsedMs} chars=${result.output.length}`);
    }
    return parseCurlHttpResult(result.output, false);
  }

  private async apiFetch(server: ServerHandle, url: string, init: RequestInit | undefined, timeoutMs: number): Promise<ApiResult> {
    this.touchServer(server.key);
    if (server.sandboxExe) return this.fetchViaSandboxBridge(server, url, init, timeoutMs);
    return this.fetchJson(url, init, timeoutMs);
  }

  private async waitForHealthy(server: ServerHandle, mode: string): Promise<void> {
    const started = Date.now();
    // Sandbox probes go through `sbx exec`, which adds process/VM round-trip overhead on every
    // call. Give that transport a little more room; the deadline still fails fast instead of
    // hanging when the server genuinely never comes up.
    const timeoutMs = server.sandboxExe ? 20000 : 15000;
    const probeTimeoutMs = server.sandboxExe ? 5000 : 3000;
    let lastErr = "";
    while (Date.now() - started < timeoutMs) {
      if (server.child.exitCode !== null) {
        throw new Error(`OpenCode serve exited before health check passed (${mode}, code ${server.child.exitCode}, url=${server.url})`);
      }
      try {
        const { res } = await this.apiFetch(server, `${server.url}/api/session`, { method: "GET", headers: this.authHeaders(server) }, probeTimeoutMs);
        if (res.ok) return;
        if (res.status === 401 && !server.password) {
          lastErr = "HTTP 401 (waiting for server password)";
        } else if (res.status === 401) {
          throw new Error(`OpenCode serve rejected credentials (${mode}, url=${server.url}): HTTP 401`);
        } else {
          this.log(`health probe got HTTP ${res.status} url=${server.url} (treating as reachable)`);
          return;
        }
        lastErr = `HTTP ${res.status}`;
      } catch (error) {
        lastErr = this.errMsg(error);
      }
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
    throw new Error(`OpenCode serve health check timed out (${mode}, url=${server.url}, waited ${timeoutMs}ms${lastErr ? `, last error: ${lastErr}` : ""})`);
  }

  private async ensureServer(projectName: string, cwd: string, sandboxExe: string | null): Promise<ServerHandle> {
    const mode: "local" | "sandbox" = sandboxExe ? "sandbox" : "local";
    const key = `${mode}::${cwd.toLowerCase()}`;
    const existing = this.servers.get(key);
    if (existing) {
      if (existing.retrying || (existing.child.exitCode === null && !existing.child.killed)) {
        this.setRuntime(key, projectName, mode, "running");
        this.touchServer(key);
        return existing;
      }
      this.log(`discarding stale server handle mode=${mode} pid=${existing.child.pid ?? "unknown"} url=${existing.url || "(none)"}`);
      this.cleanupServer(key);
    }
    const inFlight = this.starting.get(key);
    if (inFlight) return inFlight;
    this.setRuntime(key, projectName, mode, "starting");
    this.touchServer(key);
    const task = this.startServer(projectName, cwd, sandboxExe, mode, key)
      .then((handle) => {
        this.setRuntime(key, projectName, mode, "running");
        this.touchServer(key);
        return handle;
      })
      .catch((error: unknown) => {
        this.setRuntime(key, projectName, mode, "stopped");
        throw error;
      })
      .finally(() => { if (this.starting.get(key) === task) this.starting.delete(key); });
    this.starting.set(key, task);
    return task;
  }

  private async startServer(projectName: string, cwd: string, sandboxExe: string | null, mode: string, key: string): Promise<ServerHandle> {
    if (!this.opts.gitBashPath) throw new Error("Git Bash is not installed. Install Git for Windows to continue.");
    const args = ["serve", "--hostname", "127.0.0.1", "--port", "0"];
    const quotedArgs = args.map((argument) => this.shellQuote(argument)).join(" ");
    const serverInner = `opencode ${quotedArgs}`;
    // Sandbox mode: `sbx run --name <name> opencode -- serve ...` creates (or restarts) a
    // dedicated sandbox for this workspace and runs the OpenCode server INSIDE it.
    const sandboxName = sandboxExe ? this.sandboxName(cwd) : undefined;
    let sandboxReady = false;
    if (sandboxExe && sandboxName) {
      // Host credentials are not visible inside the sandbox; bridge them before the server starts.
      // This also tells us whether the sandbox already exists: `sbx run` only accepts `--cpus`
      // and `--memory` while creating a new sandbox, and rejects them for an existing one.
      try { sandboxReady = await this.prepareSandboxAuth(sandboxExe, sandboxName, cwd); }
      catch (error) { this.log(`sandbox auth prep failed name=${sandboxName}: ${this.errMsg(error)}`); }
    }
    // Pass the OpenCode API key from the user's Git Bash into the agent session (`-e KEY` takes the
    // value from the current environment, so the secret never appears in the command line). This
    // is what enables OpenCode Zen/Go models in SBX when the host login is env-based rather than
    // stored via `opencode auth login`. A 1.x host keeps that key in auth.json, so read it too.
    let hostOpencodeKey = sandboxExe ? (this.shellEnv.cached() ?? process.env).OPENCODE_API_KEY : undefined;
    let keySource = "Git Bash";
    if (sandboxExe && !hostOpencodeKey) {
      const v1Key = this.v1ApiKey(await this.readHostV1Auth(cwd));
      if (v1Key) {
        hostOpencodeKey = v1Key;
        keySource = "OpenCode 1.x auth.json";
      }
    }
    const sandboxEnvArgs = sandboxExe && hostOpencodeKey ? " -e OPENCODE_API_KEY" : "";
    if (sandboxEnvArgs) this.log(`sandbox env passthrough: OPENCODE_API_KEY (from ${keySource})`);
    const buildCommand = (includeLimits: boolean): string => {
      const sandboxLimits = sandboxExe && includeLimits ? this.sandboxLimitArgs(cwd) : "";
      return sandboxExe && sandboxName
        ? `${this.sandboxExeCommand(sandboxExe)} run --name ${this.shellQuote(sandboxName)}${sandboxLimits ? ` ${sandboxLimits}` : ""}${sandboxEnvArgs} opencode -- ${quotedArgs}`
        : serverInner;
    };
    // On POSIX hosts the launcher is a shell, so the real `opencode serve` process is a
    // grandchild. Make the launcher a process-group leader so cleanup can stop the whole tree
    // instead of leaving orphaned servers behind. Windows keeps the plain spawn (the app target).
    const posix = process.platform !== "win32";
    const spawnServerChild = async (includeLimits: boolean) => {
      const command = buildCommand(includeLimits);
      this.log(`starting server mode=${mode} project=${projectName} cwd=${cwd} cmd=${command}`);
      const launch = await this.shellEnv.launch(command, Boolean(sandboxExe));
      const spawnEnv = hostOpencodeKey ? { ...(launch.env ?? process.env), OPENCODE_API_KEY: hostOpencodeKey } : launch.env;
      const child = spawn(this.opts.gitBashPath!, launch.args, {
        cwd,
        env: spawnEnv,
        windowsHide: true,
        detached: posix,
        stdio: ["pipe", "pipe", "pipe"],
      });
      this.log(`server spawned pid=${child.pid ?? "unknown"} mode=${mode} cwd=${cwd}`);
      return child;
    };
    // Only pass creation-only limits when the sandbox did not exist yet. If the probe failed and
    // it turns out to exist after all, the close handler retries once without limits.
    const initialLimits = Boolean(sandboxExe && sandboxName) && !sandboxReady;
    const child = await spawnServerChild(initialLimits);

    let resolvedUrl = "";
    let readySettled = false;
    let readyResolve!: () => void;
    let readyReject!: (error: Error) => void;
    const ready = new Promise<void>((resolve, reject) => { readyResolve = resolve; readyReject = reject; });
    const handle: ServerHandle = { key, projectName, cwd, url: "", password: undefined, sandboxExe, sandboxName, child, ready, sessions: new Set<string>() };
    this.servers.set(key, handle);

    const failReady = (error: Error) => {
      if (readySettled) return;
      readySettled = true;
      readyReject(error);
    };
    const succeedReady = () => {
      if (readySettled) return;
      readySettled = true;
      readyResolve();
    };

    let buf = "";
    const recent: string[] = [];
    const pushRecent = (line: string) => {
      const safe = line.trim().replace(/(server password\s+)\S+/i, "$1[redacted]");
      if (!safe) return;
      recent.push(safe.slice(0, 500));
      if (recent.length > 20) recent.shift();
    };
    // Safety net only: a hung process with no progress for 3 minutes fails instead of leaving the
    // UI in "Starting server…" forever. Progress output (new SBX kit/VM setup can be slow) resets
    // the timer, so a healthy long initialization is not killed by an arbitrary total deadline.
    const startupTimeoutMs = 180000;
    let startupWatchdog: ReturnType<typeof setTimeout> | undefined;
    let startupHeartbeat: ReturnType<typeof setInterval> | undefined;
    const startedAt = Date.now();
    const stopStartupTimers = () => {
      if (startupHeartbeat) { clearInterval(startupHeartbeat); startupHeartbeat = undefined; }
      if (startupWatchdog) { clearTimeout(startupWatchdog); startupWatchdog = undefined; }
    };
    const startStartupHeartbeat = () => {
      if (startupHeartbeat) clearInterval(startupHeartbeat);
      startupHeartbeat = setInterval(() => {
        if (resolvedUrl) return;
        const last = recent.length ? recent[recent.length - 1] : "(no output)";
        this.log(`[serve:${mode}:pid=${handle.child.pid ?? "?"}] still waiting for listening URL (${Math.round((Date.now() - startedAt) / 1000)}s), last=${last.slice(0, 200)}`);
      }, 30_000);
      startupHeartbeat.unref?.();
    };
    const armStartupWatchdog = () => {
      if (startupWatchdog) clearTimeout(startupWatchdog);
      startupWatchdog = setTimeout(() => {
        if (resolvedUrl) return;
        const tail = recent.length ? ` Recent output: ${recent.slice(-8).join(" | ")}` : "";
        failReady(new Error(`Timed out waiting for OpenCode serve to report listening URL (${mode}, pid=${handle.child.pid ?? "unknown"}, cwd=${cwd}, no output for ${Math.round(startupTimeoutMs / 1000)}s).${tail}`));
        this.killChildTree(handle.child);
      }, startupTimeoutMs);
      startupWatchdog.unref?.();
    };
    let retriedWithoutLimits = false;
    const retryWithoutLimits = () => {
      retriedWithoutLimits = true;
      handle.retrying = true;
      stopStartupTimers();
      this.log(`sandbox already exists name=${sandboxName}; retrying server launch without resource limits`);
      void spawnServerChild(false).then((next) => {
        if (this.servers.get(key) !== handle) {
          this.killChildTree(next);
          return;
        }
        handle.child = next;
        handle.retrying = false;
        attachChild(next, false);
      }).catch((error: unknown) => {
        const err = error instanceof Error ? error : new Error(String(error));
        handle.retrying = false;
        failReady(new Error(`Failed to start OpenCode serve without sandbox limits (${mode}, cwd=${cwd}): ${this.errMsg(err)}`));
        this.cleanupIfCurrent(key, handle);
      });
    };
    const attachChild = (child: ChildProcessWithoutNullStreams, includeLimits: boolean) => {
      buf = "";
      startStartupHeartbeat();
      armStartupWatchdog();
      const onData = (chunk: Buffer) => {
        if (!resolvedUrl) armStartupWatchdog();
        const text = chunk.toString();
        buf += text;
        const lines = buf.split(/\r?\n/);
        buf = lines.pop() ?? "";
        for (const line of lines) {
          if (line.trim()) {
            const safe = line.trim().replace(/(server password\s+)\S+/i, "$1[redacted]");
            this.log(`[serve:${mode}:pid=${child.pid ?? "?"}] ${safe.slice(0, 500)}`);
            pushRecent(line);
          }
          const passwordMatch = /server password\s+(\S+)/i.exec(line);
          if (passwordMatch && !handle.password) {
            handle.password = passwordMatch[1];
            this.log(`server password captured pid=${child.pid ?? "unknown"} mode=${mode}`);
          }
          const urlMatch = /listening on (https?:\/\/[^\s]+)/i.exec(line);
          if (urlMatch && !resolvedUrl) {
            resolvedUrl = urlMatch[1].replace(/\/+$/, "");
            stopStartupTimers();
            handle.url = resolvedUrl;
            this.log(`server reported url=${resolvedUrl} pid=${child.pid ?? "unknown"} mode=${mode}`);
            void this.waitForHealthy(handle, mode).then(() => {
              this.log(`server healthy url=${resolvedUrl} pid=${child.pid ?? "unknown"} mode=${mode}`);
              void this.logServerCredentials(handle);
              succeedReady();
              this.startSse(handle, projectName).catch((error) => this.log(`sse start failed: ${this.errMsg(error)}`));
            }).catch((error) => {
              const err = error instanceof Error ? error : new Error(String(error));
              this.log(`server health check failed url=${resolvedUrl} pid=${child.pid ?? "unknown"} mode=${mode}: ${this.errMsg(err)}`);
              failReady(err);
              this.cleanupIfCurrent(key, handle);
            });
          }
        }
      };
      child.stdout.on("data", onData);
      child.stderr.on("data", onData);
      const formatRecentExit = (lines: string[]) => lines
        .map((line) => line
          .replace(/\u001b\[[0-9;]*[A-Za-z]/g, "")
          .replace(/\u001b\][^\u0007]*(?:\u0007|\u001b\\)/g, "")
          .replace(/[\u0000-\u001f]/g, " ")
          .trim())
        .filter(Boolean)
        .join(" | ")
        .slice(0, 300);
      child.on("error", (error) => {
        if (handle.child !== child) return;
        stopStartupTimers();
        const err = error instanceof Error ? error : new Error(String(error));
        if (!resolvedUrl) failReady(new Error(`Failed to start OpenCode serve (${mode}, cwd=${cwd}): ${this.errMsg(err)}`));
        const failureReason = resolvedUrl && readySettled
          ? `OpenCode server process error (${mode}): ${this.errMsg(err)}`
          : undefined;
        this.cleanupIfCurrent(key, handle, failureReason);
      });
      child.on("close", (code, signal) => {
        if (handle.child !== child) return;
        stopStartupTimers();
        this.log(`server exited pid=${child.pid ?? "unknown"} mode=${mode} code=${code ?? "null"} signal=${signal ?? "null"} url=${resolvedUrl || "(none)"}`);
        if (!resolvedUrl) {
          if (includeLimits && !retriedWithoutLimits && isSandboxAlreadyExistsError(recent.join("\n"))) {
            retryWithoutLimits();
            return;
          }
          const tail = recent.length ? ` Recent output: ${recent.slice(-8).join(" | ")}` : "";
          failReady(new Error(`OpenCode serve exited before becoming ready (${mode}, code ${code ?? "unknown"}, signal ${signal ?? "unknown"}, cwd=${cwd}).${tail} Check that 'opencode serve' works in this project.`));
        }
        const recentExit = formatRecentExit(recent.slice(-2));
        const failureReason = resolvedUrl && readySettled
          ? `OpenCode server stopped unexpectedly (${mode}, code ${code ?? "null"}${signal ? `, signal ${signal}` : ""})${recentExit ? `: ${recentExit}` : ""}`
          : undefined;
        this.cleanupIfCurrent(key, handle, failureReason);
      });
    };
    attachChild(child, initialLimits);
    return handle;
  }

  private cleanupIfCurrent(key: string, handle: ServerHandle, failureReason?: string) {
    // A killed/restarted child fires `close` later; it must not tear down the replacement server.
    if (this.servers.get(key) === handle) this.cleanupServer(key, failureReason);
  }

  private cleanupServer(key: string, failureReason?: string, options?: { stopSandbox?: boolean }) {
    const server = this.servers.get(key);
    if (!server) return;
    this.servers.delete(key);
    try { server.httpBridge?.close(); } catch { /* already closed */ }
    this.setRuntime(key, server.projectName, server.sandboxExe ? "sandbox" : "local", "stopped");
    this.lastActivity.delete(key);
    this.historyLoaded.clear();
    for (const mapKey of [...this.historyPaging.keys()]) {
      if (mapKey.startsWith(`${key}::`)) this.historyPaging.delete(mapKey);
    }
    for (const mapKey of [...this.contextUsageRefreshes.keys()]) {
      if (mapKey.startsWith(`${key}::`)) this.contextUsageRefreshes.delete(mapKey);
    }
    for (const mapKey of [...this.usageRefreshes.keys()]) {
      if (mapKey.startsWith(`${key}::`)) this.usageRefreshes.delete(mapKey);
    }
    this.emptyFormStreak.clear();
    this.emptyPermissionStreak.clear();
    for (const timer of this.interactionRechecks.values()) clearTimeout(timer);
    this.interactionRechecks.clear();
    for (const timer of this.pendingInteractionWatch.values()) clearTimeout(timer);
    this.pendingInteractionWatch.clear();
    if (server.resyncRetry) clearTimeout(server.resyncRetry);
    for (const mapKey of [...this.appliedModels.keys()]) {
      if (mapKey.startsWith(`${key}::`)) this.appliedModels.delete(mapKey);
    }
    // If the server died while a background subagent was active, its child process died with it.
    this.adapter.markBackgroundJobsStopped(server.projectName, server.sessions);
    this.adapter.markSubagentsStopped(server.projectName, server.sessions);
    if (failureReason) this.adapter.markServerStopped(server.projectName, server.sessions, failureReason);
    try { server.sseAbort?.abort(); } catch { /* */ }
    if (process.platform !== "win32" && server.child.pid) {
      // Kill the whole process group (shell + `opencode serve`) so no server is orphaned.
      try { process.kill(-server.child.pid, "SIGTERM"); } catch { /* already gone */ }
    }
    this.killChildTree(server.child);
    // Stop the managed sandbox so we do not leave the in-sandbox OpenCode server running
    // after the host-side `sbx exec` child is gone. `sbx exec` will restart it on demand.
    if (options?.stopSandbox !== false && server.sandboxExe && server.sandboxName && this.opts.gitBashPath) {
      const command = `${this.sandboxExeCommand(server.sandboxExe)} stop ${this.shellQuote(server.sandboxName)}`;
      this.log(`stopping sandbox name=${server.sandboxName} cmd=${command}`);
      try {
        const launch = this.shellEnv.launchSync(command, true);
        const stopper = spawn(this.opts.gitBashPath, launch.args, { cwd: server.cwd, env: launch.env, windowsHide: true, stdio: "ignore" });
        stopper.once("error", (error) => this.log(`sandbox stop failed name=${server.sandboxName}: ${this.errMsg(error)}`));
      } catch (error) {
        this.log(`sandbox stop spawn failed name=${server.sandboxName}: ${this.errMsg(error)}`);
      }
    }
  }

  private async startSse(server: ServerHandle, projectNameHint: string) {
    if (!server.url) return;
    const abort = new AbortController();
    server.sseAbort = abort;
    const url = `${server.url}/api/event`;
    this.log(`sse connect ${url} mode=${server.sandboxExe ? "sandbox" : "local"}`);
    let reconnectDelay = 1_500;
    while (!abort.signal.aborted) {
      const connectedAt = Date.now();
      let failureReason = "stream closed";
      let stallReason: string | undefined;
      try {
        if (server.sandboxExe) {
          await this.startSseViaSandbox(server, projectNameHint, url, abort.signal);
        } else {
          // OpenCode sends a `: heartbeat` comment every ~15s. No bytes for 45s means the stream
          // is silently dead (common with long-lived sandbox `curl`), so abort and reconnect —
          // otherwise this client never sees messages sent from the phone again.
          const attemptAbort = new AbortController();
          const onOuterAbort = () => attemptAbort.abort();
          abort.signal.addEventListener("abort", onOuterAbort, { once: true });
          let lastDataAt = Date.now();
          const stallTimer = setInterval(() => {
            if (Date.now() - lastDataAt <= SSE_STALL_TIMEOUT_MS) return;
            stallReason = `no SSE data for ${Math.round(SSE_STALL_TIMEOUT_MS / 1000)}s`;
            attemptAbort.abort(new Error(stallReason));
          }, 5_000);
          stallTimer.unref?.();
          try {
            const res = await fetch(url, { headers: this.authHeaders(server, { Accept: "text/event-stream" }), signal: attemptAbort.signal });
            if (!res.ok || !res.body) throw new Error(`SSE HTTP ${res.status}`);
            const reader = res.body.getReader();
            const decoder = new TextDecoder();
            let buf = "";
            let dataLines: string[] = [];
            const flush = () => {
              if (!dataLines.length) return;
              const data = dataLines.join("\n");
              dataLines = [];
              this.handleSseData(projectNameHint, server, data);
            };
            while (!attemptAbort.signal.aborted) {
              const { value, done } = await reader.read();
              if (done) break;
              lastDataAt = Date.now();
              buf += decoder.decode(value, { stream: true });
              const lines = buf.split(/\r?\n/);
              buf = lines.pop() ?? "";
              for (const line of lines) {
                if (line === "") { flush(); continue; }
                if (line.startsWith("data:")) dataLines.push(line.slice(5).trimStart());
              }
            }
            if (!abort.signal.aborted && !attemptAbort.signal.aborted) throw new Error("stream closed");
          } finally {
            clearInterval(stallTimer);
            abort.signal.removeEventListener("abort", onOuterAbort);
          }
        }
      } catch (error) {
        if (abort.signal.aborted) return;
        failureReason = stallReason ?? this.errMsg(error);
        this.log(`sse error ${failureReason}`);
      }
      if (abort.signal.aborted) return;
      // Both clean stream ends and errors mean we must reconnect AND reconcile history,
      // because any events that happened while disconnected would otherwise be lost.
      this.markSseDropped(server, projectNameHint, failureReason);
      if (Date.now() - connectedAt > 30_000) reconnectDelay = 1_500;
      await new Promise((resolve) => setTimeout(resolve, reconnectDelay));
      reconnectDelay = Math.min(reconnectDelay * 2, 30_000);
    }
  }

  private markSseDropped(server: ServerHandle, projectName: string, reason: string) {
    server.sseDropped = true;
    this.log(`sse lost; reconnecting reason=${reason}`);
    let marked = 0;
    for (const sessionId of server.sessions) {
      const state = this.adapter.stateSnapshot(projectName, sessionId);
      // Only a run that was in flight can have changed while the stream was down. An idle session
      // keeps its last authoritative status: marking it `stale` used to leave the UI on
      // "refreshing…" forever, because the reconnect only re-syncs active sessions.
      if (!isActiveRunStatus(state.status) && !state.pendingPermissions.length && !state.pendingQuestions.length) continue;
      this.adapter.markConnectionLost(projectName, sessionId, "Connection lost. Reconnecting…");
      marked++;
    }
    if (marked) this.log(`sse lost; marked ${marked} in-flight session(s) as stale`);
  }

  /** Re-fetch authoritative history + state for sessions that may have changed while disconnected. */
  private async resyncServer(server: ServerHandle, projectName: string): Promise<void> {
    if (server.resyncing) return;
    server.resyncing = true;
    this.trackSubagentSessions(server);
    try {
      // Only sessions that may have changed while the stream was down need a full fetch.
      // Re-fetching every idle history was the main source of repeated `sbx exec curl` load.
      // Two cheap probes decide which idle sessions changed: the server's active list (a run
      // started from the phone) and the session list's `time.updated` (messages added while this
      // desktop was disconnected — previously such sessions stayed frozen forever).
      const [active, listed] = await Promise.all([this.fetchActiveSessions(server), this.fetchSessionList(server)]);
      const ids = [...server.sessions].filter((sessionId) => {
        const state = this.adapter.stateSnapshot(projectName, sessionId);
        if (state.status === "stale") return true;
        if (isActiveRunStatus(state.status)) return true;
        if (state.pendingPermissions.length > 0 || state.pendingQuestions.length > 0) return true;
        if (active?.has(sessionId)) return true;
        const serverUpdatedAt = listed?.get(sessionId);
        if (serverUpdatedAt !== undefined && (!state.updatedAt || serverUpdatedAt > state.updatedAt)) return true;
        return false;
      });
      this.log(`sse reconnected; re-syncing ${ids.length} of ${server.sessions.size} session(s) mode=${server.sandboxExe ? "sandbox" : "local"}`);
      let failed = false;
      for (const sessionId of ids) {
        try {
          await this.getSnapshot(projectName, server.cwd, server.sandboxExe, sessionId);
        } catch (error) {
          failed = true;
          this.log(`resync failed sessionId=${sessionId}: ${this.errMsg(error)}`);
          // A session that cannot be restored no longer exists here: stop polling it.
          if (isV2SessionMissingError(error)) server.sessions.delete(sessionId);
        }
      }
      // A failed resync would otherwise leave the session on "refreshing…" until the next SSE
      // drop, so retry a few times in the background.
      if (failed && (server.resyncRetries ?? 0) < 3) {
        server.resyncRetries = (server.resyncRetries ?? 0) + 1;
        this.scheduleResyncRetry(server, projectName);
      } else if (!failed) {
        server.resyncRetries = 0;
      }
    } finally {
      server.resyncing = false;
    }
  }

  private scheduleResyncRetry(server: ServerHandle, projectName: string): void {
    if (server.resyncRetry) return;
    this.log(`resync retry scheduled mode=${server.sandboxExe ? "sandbox" : "local"} attempt=${server.resyncRetries ?? 0}`);
    server.resyncRetry = setTimeout(() => {
      server.resyncRetry = undefined;
      void this.resyncServer(server, projectName);
    }, 15_000);
    server.resyncRetry.unref?.();
  }

  private async startSseViaSandbox(server: ServerHandle, projectNameHint: string, url: string, signal: AbortSignal): Promise<void> {
    if (!this.opts.gitBashPath) throw new Error("Git Bash is not installed. Install Git for Windows to continue.");
    if (!server.sandboxExe) throw new Error("Missing sandbox command for sandbox SSE.");
    // Run curl inside the managed sandbox so it can reach the sandbox-local OpenCode server.
    const curlArgs = ["curl", "-sS", "-N", "-H", "Accept: text/event-stream"];
    const auth = this.authHeaders(server);
    for (const [key, value] of Object.entries(auth)) curlArgs.push("-H", `${key}: ${value}`);
    curlArgs.push(url);
    const curl = curlArgs.map((argument) => this.shellQuote(argument)).join(" ");
    const sseTag = `chatv2-sse-${randomUUID().replace(/-/g, "").slice(0, 16)}`;
    const pidFile = `/tmp/${sseTag}.pid`;
    const inner = `printf '%s' "$$" > ${this.shellQuote(pidFile)}; exec ${curl}`;
    const command = this.sandboxExecCommand(server, inner);
    const safeCmd = command.replace(/(Authorization:\s*Basic\s+)[A-Za-z0-9+/=]+/gi, "$1[redacted]");
    this.log(`sse sandbox connect ${url} cmd=${safeCmd}`);

    const launch = await this.shellEnv.launch(command, true);
    const posix = process.platform !== "win32";
    await new Promise<void>((resolve, reject) => {
      const child = spawn(this.opts.gitBashPath!, launch.args, {
        cwd: server.cwd,
        env: launch.env,
        windowsHide: true,
        detached: posix,
        stdio: ["pipe", "pipe", "pipe"],
      });
      let buf = "";
      let err = "";
      let dataLines: string[] = [];
      let lastDataAt = Date.now();
      let stalled = false;
      let settled = false;
      let stallTimer: ReturnType<typeof setInterval> | undefined;
      const settle = (action: () => void) => {
        if (settled) return;
        settled = true;
        if (stallTimer) clearInterval(stallTimer);
        signal.removeEventListener("abort", onAbort);
        action();
      };
      const flush = () => {
        if (!dataLines.length) return;
        const data = dataLines.join("\n");
        dataLines = [];
        this.handleSseData(projectNameHint, server, data);
      };
      const onAbort = () => {
        this.killChildTree(child, posix);
        this.cleanupRemoteSse(server, sseTag);
        // Do not wait for the pipe to close: on Windows a hung `sbx exec` can keep stdout open
        // for minutes after its bash/sbx was killed, which used to block SSE reconnection for
        // the entire outage. The promise must settle immediately so the reconnect loop runs.
        if (signal.aborted) settle(() => resolve());
      };
      signal.addEventListener("abort", onAbort, { once: true });
      // A stalled `sbx exec curl` never exits on its own; without this watchdog the desktop would
      // silently stop receiving events for the whole project.
      stallTimer = setInterval(() => {
        if (settled || stalled || Date.now() - lastDataAt <= SSE_STALL_TIMEOUT_MS) return;
        stalled = true;
        if (stallTimer) clearInterval(stallTimer);
        this.log(`sse sandbox stalled for ${Math.round(SSE_STALL_TIMEOUT_MS / 1000)}s; reconnecting`);
        onAbort();
        settle(() => reject(new Error(`sandbox SSE stalled (no data for ${Math.round(SSE_STALL_TIMEOUT_MS / 1000)}s)`)));
      }, 5_000);
      stallTimer.unref?.();
      child.stdout.on("data", (chunk: Buffer) => {
        if (settled) return;
        lastDataAt = Date.now();
        buf += chunk.toString();
        const lines = buf.split(/\r?\n/);
        buf = lines.pop() ?? "";
        for (const line of lines) {
          if (line === "") { flush(); continue; }
          if (line.startsWith("data:")) dataLines.push(line.slice(5).trimStart());
        }
      });
      child.stderr.on("data", (chunk: Buffer) => { err += chunk.toString(); });
      child.once("error", (error) => {
        settle(() => reject(error));
      });
      child.once("close", (code) => {
        if (settled) return;
        if (stalled) { settle(() => reject(new Error(`sandbox SSE stalled (no data for ${Math.round(SSE_STALL_TIMEOUT_MS / 1000)}s)`))); return; }
        if (signal.aborted) { settle(() => resolve()); return; }
        if (code === 0) { settle(() => resolve()); return; }
        settle(() => reject(new Error(err.trim() || `sandbox SSE exited with code ${code ?? "unknown"}`)));
      });
    });
  }

  private handleSseData(projectNameHint: string, server: ServerHandle, data: string) {
    this.touchServer(server.key);
    let parsed: unknown;
    try { parsed = JSON.parse(data); } catch { return; }
    const obj = asObj(parsed);
    if (!obj) return;
    const type = str(obj.type);
    if (!type) return;

    // Reconciliation after reconnect: server.connected is emitted on every new SSE connection.
    if (type === "server.connected") {
      if (server.sseDropped) {
        server.sseDropped = false;
        const now = Date.now();
        // A flapping `sbx exec` SSE stream can reconnect every few seconds; re-fetching every
        // session each time was both expensive and pointless. Reconcile at most once per 30s.
        if (!server.lastResyncAt || now - server.lastResyncAt > 30_000) {
          server.lastResyncAt = now;
          void this.resyncServer(server, projectNameHint);
        } else {
          // Throttled, not skipped: still reconcile shortly so events missed during the flap are
          // picked up instead of staying lost until the next drop.
          this.scheduleResyncRetry(server, projectNameHint);
        }
      }
      return;
    }

    this.adapter.handleRaw(projectNameHint, obj);
    if (type === "session.usage.updated") server.usageEventsSupported = true;
    // Remember child sessions on the server handle as soon as they are created, so reconnect
    // resync and idle-work checks treat them as first-class sessions without waiting for a
    // parent snapshot.
    const payload = asObj(obj.data) ?? obj;
    const eventSessionId = str(payload.sessionID)
      ?? str(asObj(payload.form)?.sessionID)
      ?? str(asObj(payload.info)?.sessionID)
      ?? str(asObj(asObj(payload.info)?.metadata)?.sessionID);
    if (eventSessionId && this.adapter.isSubagentSession(projectNameHint, eventSessionId)) {
      server.sessions.add(eventSessionId);
    }
    if (type === "experimental.job.updated") {
      const info = asObj(payload.info);
      if (str(info?.status) && str(info?.status) !== "running") {
        // A finished background job can flip the parent from hidden waiting back to idle/completed;
        // refresh shortly so the stale "waiting" status does not linger when no other event follows.
        const timer = setTimeout(() => {
          void this.resyncServer(server, projectNameHint).catch((error) => {
            this.log(`job resync failed project=${projectNameHint}: ${this.errMsg(error)}`);
          });
        }, 400);
        timer.unref?.();
      }
    }
    if (eventSessionId && (type === "session.step.ended"
      || type === "session.execution.started" || type === "session.execution.succeeded" || type === "session.execution.failed" || type === "session.execution.interrupted"
      || type === "session.compaction.ended" || type === "session.compaction.failed")) {
      this.refreshContextUsage(server, projectNameHint, eventSessionId);
    }
    if (eventSessionId && (
      type === "session.usage.recorded"
      || type === "session.compaction.ended" || type === "session.compaction.failed"
      || type === "session.execution.succeeded" || type === "session.execution.failed" || type === "session.execution.interrupted"
      || (!server.usageEventsSupported && type === "session.step.ended")
    )) {
      this.refreshSessionUsage(server, projectNameHint, eventSessionId);
    }
    const metadataChildId = str(asObj(payload.metadata)?.sessionID);
    if (metadataChildId && this.adapter.isSubagentSession(projectNameHint, metadataChildId)) {
      server.sessions.add(metadataChildId);
    }
  }

  // ---------------------------------------------------------------------------------------
  // Sessions
  // ---------------------------------------------------------------------------------------

  async ensureSession(projectName: string, cwd: string, sandboxExe: string | null, existingId?: string, title?: string, model?: string): Promise<{ id: string; title?: string; model?: ChatV2ModelRef }> {
    // Deduplicate concurrent callers: a session snapshot (fired when the chat opens) and the
    // first prompt can both arrive with no stored OpenCode ID yet; without this they would each
    // create a session and the prompt could land in a different one than the UI watches.
    const key = `${sandboxExe ? "sandbox" : "local"}::${cwd.toLowerCase()}::${existingId ?? "new"}`;
    const inFlight = this.ensuring.get(key);
    if (inFlight) return inFlight;
    const task = this.ensureSessionInner(projectName, cwd, sandboxExe, existingId, title, model)
      .finally(() => { this.ensuring.delete(key); });
    this.ensuring.set(key, task);
    return task;
  }

  private async ensureSessionInner(projectName: string, cwd: string, sandboxExe: string | null, existingId?: string, title?: string, model?: string): Promise<{ id: string; title?: string; model?: ChatV2ModelRef }> {
    const server = await this.ensureServer(projectName, cwd, sandboxExe);
    await server.ready;
    this.log(`ensureSession start mode=${sandboxExe ? "sandbox" : "local"} url=${server.url} cwd=${cwd} existingId=${existingId ?? "(none)"} model=${model ?? "(server default)"}`);
    if (existingId) {
      // Verify it exists. A 404 means OpenCode lost it (deleted SBX sandbox, wiped storage): try to
      // re-import the cached transcript under the SAME id, so the agent keeps its context. Any
      // other failure is transient (server starting, auth) and must not fork the session.
      try {
        let { res, json } = await this.apiFetch(server, `${server.url}/api/session/${encodeURIComponent(existingId)}`, { method: "GET", headers: this.authHeaders(server) }, 10000);
        if (res.status === 404) {
          this.log(`existing session missing id=${existingId} url=${server.url}; restoring transcript`);
          if (await this.restoreSessionInner(server, projectName, existingId)) {
            ({ res, json } = await this.apiFetch(server, `${server.url}/api/session/${encodeURIComponent(existingId)}`, { method: "GET", headers: this.authHeaders(server) }, 10000));
          }
        }
        if (res.ok) {
          // Endpoint envelope: { data: Session.Info }.
          const info = asObj(asObj(json)?.data);
          server.sessions.add(existingId);
          this.adapter.setTitle(projectName, existingId, str(info?.title) ?? title, num(asObj(info?.time)?.updated));
          this.adapter.setModel(projectName, existingId, mapModelRef(info?.model), false);
          let applied: ChatV2ModelRef | undefined;
          try {
            // Opening the chat must not fail when the selected model is unavailable on this
            // server (e.g. SBX before its catalog settles): show the history, fail at prompt.
            const requested = parseModelRef(model);
            if (requested) await this.ensureModelAvailable(server, requested);
            applied = await this.applyModel(projectName, server, existingId, model);
          } catch (error) {
            this.log(`session model not applied id=${existingId} url=${server.url}: ${this.errMsg(error)}`);
            applied = mapModelRef(info?.model);
          }
          this.log(`ensureSession reused existing session id=${existingId} url=${server.url} model=${formatModelRef(applied) ?? formatModelRef(mapModelRef(info?.model)) ?? "(unknown)"}`);
          return { id: existingId, title: str(info?.title) ?? title, model: applied };
        }
        if (res.status !== 404) {
          throw new Error(`OpenCode server could not verify session ${existingId} (url=${server.url}): HTTP ${res.status}`);
        }
        this.log(`existing session not reusable id=${existingId} status=${res.status} url=${server.url}`);
        // Do not keep polling a session id that no longer exists on this server.
        server.sessions.delete(existingId);
      } catch (error) {
        throw new Error(`Failed to verify existing OpenCode session on ${server.url} (session ${existingId}): ${this.errMsg(error)}`);
      }
    }
    const body: Record<string, unknown> = {};
    if (title) body.title = title;
    // Pin the model explicitly. Without it OpenCode falls back to an implicit server default
    // (possibly another provider such as OpenRouter) instead of the model selected in the app.
    const modelRef = parseModelRef(model);
    if (modelRef) body.model = modelRef;
    try {
      const { res, bodyText, json } = await this.apiFetch(server, `${server.url}/api/session`, {
        method: "POST",
        headers: this.authHeaders(server, { "content-type": "application/json" }),
        body: JSON.stringify(body),
      }, 15000);
      if (!res.ok) throw new Error(`HTTP ${res.status}${bodyText ? `: ${bodyText.slice(0, 300)}` : ""}`);
      const info = asObj(asObj(json)?.data);
      const id = str(info?.id);
      if (!id) throw new Error(`OpenCode session.create returned no id (url=${server.url}, body=${bodyText.slice(0, 300)})`);
      server.sessions.add(id);
      this.adapter.setTitle(projectName, id, str(info?.title) ?? title);
      const createdModel = mapModelRef(info?.model) ?? modelRef;
      this.adapter.setModel(projectName, id, createdModel, false);
      // Only treat the model as applied when the server actually kept it; otherwise the prompt
      // path must switch explicitly (and will verify availability first).
      if (modelRef && createdModel && createdModel.providerID === modelRef.providerID && createdModel.id === modelRef.id) {
        this.appliedModels.set(`${server.key}::${id}`, formatModelRef(modelRef)!);
      }
      this.log(`ensureSession created session id=${id} url=${server.url} model=${formatModelRef(createdModel) ?? "(server default)"}`);
      return { id, title: str(info?.title) ?? title, model: createdModel };
    } catch (error) {
      throw new Error(`Failed to create OpenCode session on ${server.url} (cwd=${cwd}): ${this.errMsg(error)}`);
    }
  }

  /**
   * Pin the session to the model selected in the app (`project.model`, e.g. `opencode/big-pickle`).
   *
   * A session created without an explicit model keeps an implicit server default. In sandbox
   * images that default can be an OpenRouter model, which then fails with provider errors such as
   * "This model is not available in your country" even though the user works with OpenCode models.
   * The switch applies from the next model call on, so it is safe to call right before a prompt.
   */
  private async applyModel(projectName: string, server: ServerHandle, sessionId: string, model?: string): Promise<ChatV2ModelRef | undefined> {
    const ref = parseModelRef(model);
    if (!ref) return undefined;
    const label = formatModelRef(ref)!;
    const cacheKey = `${server.key}::${sessionId}`;
    if (this.appliedModels.get(cacheKey) === label) return ref;
    const url = `${server.url}/api/session/${encodeURIComponent(sessionId)}/model`;
    try {
      const { res, bodyText } = await this.apiFetch(server, url, {
        method: "POST",
        headers: this.authHeaders(server, { "content-type": "application/json" }),
        body: JSON.stringify({ model: ref }),
      }, 15000);
      if (res.status === 404) {
        // The model was never the problem: the session itself is gone on this server.
        throw new V2SessionMissingError(sessionId, `OpenCode has no session ${sessionId} (url=${url}): ${bodyText.slice(0, 300)}`);
      }
      if (!res.ok) throw new Error(`HTTP ${res.status}${bodyText ? `: ${bodyText.slice(0, 300)}` : ""}`);
      this.appliedModels.set(cacheKey, label);
      this.adapter.setModel(projectName, sessionId, ref);
      this.log(`session model set sessionId=${sessionId} model=${label}`);
      return ref;
    } catch (error) {
      if (isV2SessionMissingError(error)) throw error;
      throw new Error(`OpenCode server rejected the selected model '${label}' (session=${sessionId}, url=${url}): ${this.errMsg(error)}`);
    }
  }

  /** Session.Info-shaped metadata for a transcript whose original info is not cached. */  private transcriptInfo(
    sessionId: string,
    title: string | undefined,
    model: ChatV2ModelRef | undefined,
    updatedAt?: number,
    location?: { directory?: string; projectID?: string },
  ): Json {
    const created = updatedAt ?? Date.now();
    return {
      id: sessionId,
      projectID: location?.projectID ?? "restored",
      cost: 0,
      tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
      time: { created, updated: created },
      ...(title ? { title } : {}),
      ...(model ? { model } : {}),
      // `Session.Info.location` is required by the import endpoint.
      ...(location?.directory ? { location: { directory: location.directory } } : {}),
    };
  }

  /** Read-back check used to confirm that a session really exists on the active server. */
  private async sessionExists(server: ServerHandle, sessionId: string): Promise<boolean> {
    try {
      const { res } = await this.apiFetch(server, `${server.url}/api/session/${encodeURIComponent(sessionId)}`, { method: "GET", headers: this.authHeaders(server) }, 10000);
      return res.ok;
    } catch {
      return false;
    }
  }

  /** Current server location (its directory inside the VM and the derived project id). */
  private async readLocation(server: ServerHandle): Promise<{ directory?: string; projectID?: string } | undefined> {
    try {
      const { res, json } = await this.apiFetch(server, `${server.url}/api/location`, { method: "GET", headers: this.authHeaders(server) }, 10000);
      if (!res.ok) return undefined;
      const data = asObj(asObj(json)?.data);
      return {
        ...(str(data?.directory) ? { directory: str(data?.directory) } : {}),
        ...(str(asObj(data?.project)?.id) ? { projectID: str(asObj(data?.project)?.id) } : {}),
      };
    } catch {
      return undefined;
    }
  }

  /**
   * Re-create a lost OpenCode session from the cached transcript, keeping the SAME session id and
   * the full message history. Returns true when the server now has the session again.
   */
  async restoreSession(projectName: string, cwd: string, sandboxExe: string | null, sessionId: string): Promise<boolean> {
    const server = await this.ensureServer(projectName, cwd, sandboxExe);
    await server.ready;
    return this.restoreSessionInner(server, projectName, sessionId);
  }

  private async restoreSessionInner(server: ServerHandle, projectName: string, sessionId: string): Promise<boolean> {
    if (!this.cache) return false;
    const mode = server.sandboxExe ? "sandbox" : "local";
    const cached = await this.cache.load(chatV2CacheKey(projectName, mode, sessionId)).catch(() => undefined);
    let transcript: { info: Json; messages: unknown[] } | undefined = cached?.transcript;
    if (!transcript && cached?.messages.length) {
      const location = await this.readLocation(server);
      if (!location?.directory) {
        this.log(`session restore skipped sessionId=${sessionId} mode=${mode} (server location unavailable; using context replay instead)`);
        return false;
      }
      transcript = {
        info: this.transcriptInfo(sessionId, cached.title, cached.model, cached.sessionUpdatedAt, location),
        messages: this.synthesizeTranscriptMessages(cached.messages, cached.model),
      };
    }
    if (!transcript || !transcript.messages.length) {
      this.log(`session restore skipped sessionId=${sessionId} mode=${mode} (no cached transcript)`);
      return false;
    }
    // The import endpoint validates a full Session.Info; an older cache copy may lack `location`.
    if (!asObj(transcript.info.location)) {
      const location = await this.readLocation(server);
      if (location?.directory) {
        transcript = {
          info: {
            ...transcript.info,
            ...(location.projectID ? { projectID: location.projectID } : {}),
            location: { directory: location.directory },
          },
          messages: transcript.messages,
        };
      }
    }
    const url = `${server.url}/api/experimental/session/import`;
    const postImport = async (payload: { info: Json; messages: unknown[] }) => this.apiFetch(server, url, {
      method: "POST",
      headers: this.authHeaders(server, { "content-type": "application/json" }),
      body: JSON.stringify(payload),
    }, 45000);
    try {
      let { res, bodyText } = await postImport(transcript);
      if (!res.ok && (res.status === 400 || res.status === 404)) {
        // The transcript was exported inside an older sandbox whose workspace path no longer
        // matches this VM. Retry anchored at the current location; the import recomputes projectID.
        const location = await this.readLocation(server);
        if (location?.directory) {
          this.log(`session restore retrying at current location sessionId=${sessionId} directory=${location.directory}`);
          ({ res, bodyText } = await postImport({
            info: {
              ...transcript.info,
              ...(location.projectID ? { projectID: location.projectID } : {}),
              location: { directory: location.directory },
            },
            messages: transcript.messages,
          }));
        }
      }
      if (res.ok || res.status === 409) {
        // 409 means some of these message ids already exist (another session holds them), so the
        // only reliable success signal is the session being readable again.
        const exists = await this.sessionExists(server, sessionId);
        if (exists) {
          this.appliedModels.delete(`${server.key}::${sessionId}`);
          this.log(`session restore imported sessionId=${sessionId} mode=${mode} messages=${transcript.messages.length} status=${res.status}`);
          return true;
        }
        this.log(`session restore rejected sessionId=${sessionId} mode=${mode} status=${res.status} (messages already exist elsewhere): ${bodyText.slice(0, 300)}`);
        return false;
      }
      this.log(`session restore failed sessionId=${sessionId} mode=${mode} status=${res.status}: ${bodyText.slice(0, 300)}`);
    } catch (error) {
      this.log(`session restore failed sessionId=${sessionId} mode=${mode}: ${this.errMsg(error)}`);
    }
    return false;
  }

  /**
   * Build OpenCode message records from the normalized cache (caches written before raw
   * transcripts were stored). The import endpoint validates its payload, so the shape mirrors a
   * real export: user text, assistant text content (with a model ref) and an idle marker.
   */
  private synthesizeTranscriptMessages(messages: ChatV2Message[], model?: ChatV2ModelRef): Json[] {
    const modelRef = model ?? { providerID: "opencode", id: "default" };
    const records: Json[] = [];
    for (const message of messages) {
      const createdAt = message.createdAt ?? Date.now();
      if (message.role === "user") {
        const text = message.parts.filter((part) => part.kind === "text").map((part) => part.text ?? "").join("\n").trim();
        if (text) records.push({ id: message.id, time: { created: createdAt }, type: "user", text });
        continue;
      }
      if (message.role !== "assistant") continue;
      const content = message.parts
        .filter((part) => part.kind === "text" && part.text?.trim())
        .map((part) => ({ type: "text", text: part.text }));
      records.push({
        id: message.id,
        time: { created: createdAt, ...(message.updatedAt ? { completed: message.updatedAt } : {}) },
        type: "assistant",
        agent: "build",
        model: modelRef,
        content,
        finish: "stop",
        cost: 0,
        tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
      });
      records.push({ id: `${message.id}_idle`, time: { created: message.updatedAt ?? createdAt }, type: "idle", outcome: "succeeded" });
    }
    return records;
  }


  /**
   * Direct child sessions of a session (OpenCode's `subagent` tool creates a child session that runs
   * in the background). Fetched on every parent snapshot so a reopened chat still knows which
   * background agents are running and which already finished.
   */
  private async fetchChildSessions(server: ServerHandle, sessionId: string): Promise<Json[]> {
    try {
      const query = new URLSearchParams();
      query.set("parentID", sessionId);
      query.set("limit", "100");
      query.set("order", "asc");
      const { res, json } = await this.apiFetch(server, `${server.url}/api/session?${query.toString()}`, { method: "GET", headers: this.authHeaders(server) }, 15000);
      if (!res.ok) return [];
      return arr(asObj(json)?.data).map(asObj).filter((item): item is Json => Boolean(item));
    } catch (error) {
      this.log(`child session probe failed sessionId=${sessionId}: ${this.errMsg(error)}`);
      return [];
    }
  }

  /** All descendant subagent sessions (recursive) so nested child usage is included in totals. */
  private async fetchDescendantSessions(server: ServerHandle, sessionId: string): Promise<Json[]> {
    const result: Json[] = [];
    const seen = new Set<string>([sessionId]);
    const queue: Array<{ id: string; depth: number }> = [{ id: sessionId, depth: 0 }];
    while (queue.length) {
      const item = queue.shift()!;
      if (item.depth >= 8) continue;
      const children = await this.fetchChildSessions(server, item.id);
      for (const child of children) {
        const childId = str(child.id);
        if (!childId || seen.has(childId)) continue;
        seen.add(childId);
        result.push(child);
        queue.push({ id: childId, depth: item.depth + 1 });
      }
    }
    return result;
  }

  /** Session id → server `time.updated`, used to detect changes made while SSE was down. */
  private async fetchSessionList(server: ServerHandle): Promise<Map<string, number> | null> {
    try {
      const { res, json } = await this.apiFetch(server, `${server.url}/api/session?limit=200&order=desc`, { method: "GET", headers: this.authHeaders(server) }, 15000);
      if (!res.ok) return null;
      const result = new Map<string, number>();
      for (const item of arr(asObj(json)?.data)) {
        const info = asObj(item);
        const id = str(info?.id);
        if (!id) continue;
        result.set(id, num(asObj(info?.time)?.updated) ?? 0);
      }
      return result;
    } catch (error) {
      this.log(`session list probe failed: ${this.errMsg(error)}`);
      return null;
    }
  }

  /**
   * Read the active-epoch context occupancy (used/limit/compaction trigger) from OpenCode's
   * optional diagnostics endpoint. This is the direct signal for "time to start a new session";
   * it is not a token/cost ledger. Older servers without the route simply report nothing.
   */
  private async fetchContextUsage(server: ServerHandle, sessionId: string): Promise<ChatV2ContextUsage | undefined> {
    if (server.contextUsageSupported === false) return undefined;
    try {
      const { res, json } = await this.apiFetch(
        server,
        `${server.url}/api/experimental/session/${encodeURIComponent(sessionId)}/context/usage`,
        { method: "GET", headers: this.authHeaders(server) },
        10000,
      );
      if (!res.ok) {
        if (res.status === 404 || res.status === 405 || res.status === 501) server.contextUsageSupported = false;
        else this.log(`context usage probe failed sessionId=${sessionId} status=${res.status}`);
        return undefined;
      }
      server.contextUsageSupported = true;
      const data = asObj(asObj(json)?.data);
      if (!data) return undefined;
      const window = asObj(data.window);
      const limit = num(window?.limit);
      const measured = num(window?.measured) ?? 0;
      const estimated = num(data.estimatedTotal) ?? 0;
      const used = Math.max(measured, estimated);
      if (!limit || limit <= 0 || used <= 0) return undefined;
      const compactionTrigger = num(window?.compactionTrigger);
      const compactionCount = num(data.compactionCount);
      return {
        used,
        limit,
        ...(compactionTrigger !== undefined && compactionTrigger > 0 ? { compactionTrigger } : {}),
        ...(compactionCount !== undefined ? { compactionCount } : {}),
        ...(data.compacted === true ? { compacted: true } : {}),
      };
    } catch (error) {
      this.log(`context usage probe failed sessionId=${sessionId}: ${this.errMsg(error)}`);
      return undefined;
    }
  }

  /** Refresh context occupancy after a step/execution/compaction event without blocking SSE. */
  private refreshContextUsage(server: ServerHandle, projectName: string, sessionId: string): void {
    const key = `${server.key}::${sessionId}`;
    if (this.contextUsageRefreshes.has(key)) return;
    const task = this.fetchContextUsage(server, sessionId)
      .then((usage) => {
        if (!usage || this.servers.get(server.key) !== server) return;
        this.adapter.setContextUsage(projectName, sessionId, usage);
      })
      .catch((error) => {
        this.log(`context usage refresh failed sessionId=${sessionId}: ${this.errMsg(error)}`);
      })
      .finally(() => {
        if (this.contextUsageRefreshes.get(key) === task) this.contextUsageRefreshes.delete(key);
      });
    this.contextUsageRefreshes.set(key, task);
  }

  /** Read cumulative `Session.Info` usage (fallback when SSE usage events are unavailable). */
  private async fetchSessionUsage(server: ServerHandle, sessionId: string): Promise<ChatV2Usage | undefined> {
    try {
      const { res, json } = await this.apiFetch(
        server,
        `${server.url}/api/session/${encodeURIComponent(sessionId)}`,
        { method: "GET", headers: this.authHeaders(server) },
        10000,
      );
      if (!res.ok) return undefined;
      const info = asObj(asObj(json)?.data);
      if (!info) return undefined;
      return parseOpenCodeUsage(info.tokens, num(info.cost));
    } catch (error) {
      this.log(`usage probe failed sessionId=${sessionId}: ${this.errMsg(error)}`);
      return undefined;
    }
  }

  /** Refresh cumulative usage after a terminal/compaction/recorded event without blocking SSE. */
  private refreshSessionUsage(server: ServerHandle, projectName: string, sessionId: string): void {
    const key = `${server.key}::${sessionId}`;
    if (this.usageRefreshes.has(key)) return;
    const task = this.fetchSessionUsage(server, sessionId)
      .then((usage) => {
        if (!usage || this.servers.get(server.key) !== server) return;
        this.adapter.noteSessionUsage(projectName, sessionId, usage, { emit: true });
      })
      .catch((error) => {
        this.log(`usage refresh failed sessionId=${sessionId}: ${this.errMsg(error)}`);
      })
      .finally(() => {
        if (this.usageRefreshes.get(key) === task) this.usageRefreshes.delete(key);
      });
    this.usageRefreshes.set(key, task);
  }

  /** `/api/session/active` is the only authoritative in-flight signal OpenCode exposes. */
  private async fetchActiveSessions(server: ServerHandle): Promise<Set<string> | null> {
    try {
      const { res, json } = await this.apiFetch(server, `${server.url}/api/session/active`, { method: "GET", headers: this.authHeaders(server) }, 10000);
      if (!res.ok) return null;
      return new Set(Object.keys(asObj(asObj(json)?.data) ?? {}));
    } catch (error) {
      this.log(`session/active probe failed: ${this.errMsg(error)}`);
      return null;
    }
  }

  /**
   * Active and unconsumed background jobs for a session and its subagent children. While such a
   * job runs the agent may be idle between turns (waiting for an API/shell/subagent result without
   * spending tokens) — this is the only server signal that tells the UI it is still waiting.
   */
  private async fetchBackgroundJobs(server: ServerHandle, sessionId: string): Promise<Json[] | null> {
    try {
      const query = new URLSearchParams({ sessionID: sessionId, descendants: "true" });
      const { res, json } = await this.apiFetch(
        server,
        `${server.url}/api/experimental/job?${query.toString()}`,
        { method: "GET", headers: this.authHeaders(server) },
        10000,
      );
      if (!res.ok) return null;
      return arr(asObj(json)?.data).map(asObj).filter((item): item is Json => Boolean(item));
    } catch (error) {
      this.log(`background job probe failed sessionId=${sessionId}: ${this.errMsg(error)}`);
      return null;
    }
  }

  /** Messages currently known for a session (no network round-trip). */
  cachedSession(projectName: string, sessionId: string): { messages: ChatV2Message[]; state: ChatV2SessionState } | undefined {
    const messages = this.adapter.sessionMessages(sessionId);
    if (!messages.length) return undefined;
    return { messages, state: this.adapter.stateSnapshot(projectName, sessionId) };
  }

  /**
   * Usage/task summary from memory or the local cache, without starting OpenCode. Used by mobile
   * sync for sessions whose history has not been opened on the desktop since restart.
   */
  async cachedUsageSummary(
    projectName: string,
    mode: "local" | "sandbox",
    sessionId: string,
  ): Promise<{ usage?: ChatV2SessionUsage; tasks?: ChatV2TaskUsage[] } | undefined> {
    const inMemory = this.adapter.stateSnapshot(projectName, sessionId);
    if (inMemory.usage || inMemory.tasks?.length) {
      return { ...(inMemory.usage ? { usage: inMemory.usage } : {}), ...(inMemory.tasks?.length ? { tasks: inMemory.tasks } : {}) };
    }
    if (!this.cache) return undefined;
    const key = `${mode}::${projectName}::${sessionId}`;
    const pending = this.cachedUsagePromises.get(key);
    if (pending) return pending;
    const task = (async () => {
      const entry = await this.cache?.load(chatV2CacheKey(projectName, mode, sessionId)).catch(() => undefined);
      if (!entry || (!entry.usage && !entry.tasks?.length)) return undefined;
      this.adapter.seedUsageFromCache(projectName, sessionId, entry.usage, entry.tasks);
      const state = this.adapter.stateSnapshot(projectName, sessionId);
      if (!state.usage && !state.tasks?.length) return undefined;
      return { ...(state.usage ? { usage: state.usage } : {}), ...(state.tasks?.length ? { tasks: state.tasks } : {}) };
    })();
    this.cachedUsagePromises.set(key, task);
    return task;
  }

  private scheduleUsageCacheSave(event: ChatV2Event): void {
    if (!this.cache || event.type !== "session") return;
    if (!event.state.usage && !event.state.tasks?.length) return;
    if (this.adapter.isSubagentSession(event.projectName, event.sessionId)) return;
    const locationKey = `${event.projectName}::${event.sessionId}`;
    const location = this.usageLocations.get(locationKey);
    if (!location) return;
    const signature = JSON.stringify([event.state.usage, event.state.tasks]);
    if (this.usagePersistedSignatures.get(locationKey) === signature) return;
    const existing = this.usageSaveTimers.get(locationKey);
    if (existing) clearTimeout(existing);
    const timer = setTimeout(() => {
      this.usageSaveTimers.delete(locationKey);
      void this.persistUsageCache(location);
    }, 500);
    timer.unref?.();
    this.usageSaveTimers.set(locationKey, timer);
  }

  /** Persist the latest usage/tasks into the existing cache entry without dropping history. */
  private async persistUsageCache(location: { projectName: string; mode: "local" | "sandbox"; sessionId: string }): Promise<void> {
    if (!this.cache) return;
    const { projectName, mode, sessionId } = location;
    const state = this.adapter.stateSnapshot(projectName, sessionId);
    if (!state.usage && !state.tasks?.length) return;
    const key = chatV2CacheKey(projectName, mode, sessionId);
    const existing = await this.cache.load(key).catch(() => undefined);
    const messages = existing?.messages ?? this.adapter.sessionMessages(sessionId);
    const locationKey = `${projectName}::${sessionId}`;
    const signature = JSON.stringify([state.usage, state.tasks]);
    if (this.usagePersistedSignatures.get(locationKey) === signature && existing?.savedAt) return;
    try {
      await this.cache.save({
        projectName,
        mode,
        sessionId,
        sessionUpdatedAt: existing?.sessionUpdatedAt ?? state.updatedAt,
        title: existing?.title ?? state.title,
        model: existing?.model ?? state.model,
        messageCount: messages.length,
        lastMessageId: messages.at(-1)?.id,
        messages,
        ...(existing?.historyComplete === false ? { historyComplete: false } : {}),
        ...(existing?.preserveLocal ? { preserveLocal: true } : {}),
        ...(existing?.transcript ? { transcript: existing.transcript } : {}),
        ...(state.usage ? { usage: state.usage } : {}),
        ...(state.tasks?.length ? { tasks: state.tasks } : {}),
      });
      this.usagePersistedSignatures.set(locationKey, signature);
    } catch (error) {
      this.log(`usage cache write failed sessionId=${sessionId}: ${this.errMsg(error)}`);
    }
  }

  /** True when the OpenCode session id belongs to a subagent child session. */
  isSubagentSession(projectName: string, sessionId: string): boolean {
    return this.adapter.isSubagentSession(projectName, sessionId);
  }

  sessionRootId(projectName: string, sessionId: string): string {
    return this.adapter.sessionRootId(projectName, sessionId);
  }

  /** Direct child session ids of a parent session (used by Stop to cancel active subagents too). */
  subagentSessionIds(projectName: string, sessionId: string, activeOnly = false): string[] {
    return this.adapter.subagentSessionIds(projectName, sessionId, activeOnly);
  }

  /**
   * Compact replay text for a session whose history only survives on disk. Used when the transcript
   * cannot be imported (older server): the text is injected as a synthetic message so the model
   * still reads the prior conversation before answering the new prompt.
   */
  async cachedContextText(projectName: string, mode: "local" | "sandbox", sessionId: string, maxChars = REPLAY_MAX_CHARS): Promise<string> {
    const cached = await this.cache?.load(chatV2CacheKey(projectName, mode, sessionId)).catch(() => undefined);
    const messages = cached?.messages?.length ? cached.messages : this.adapter.sessionMessages(sessionId);
    return formatTranscriptForReplay(messages, maxChars);
  }

  /** Add a model-visible message the user did not type (`resume:false` → delivered with the next run). */
  async injectContext(projectName: string, cwd: string, sandboxExe: string | null, sessionId: string, text: string): Promise<void> {
    if (!text.trim()) return;
    const server = await this.ensureServer(projectName, cwd, sandboxExe);
    await server.ready;
    const url = `${server.url}/api/session/${encodeURIComponent(sessionId)}/synthetic`;
    const id = `msg_restored_${createHash("sha1").update(`${projectName}\0${sessionId}\0${text}`).digest("hex").slice(0, 24)}`;
    const syntheticText = `${RESTORED_CONTEXT_MARKER}\nRestored conversation context from an earlier session.\n\n${text}`;
    const { res, bodyText } = await this.apiFetch(server, url, {
      method: "POST",
      headers: this.authHeaders(server, { "content-type": "application/json" }),
      body: JSON.stringify({ id, text: syntheticText, description: "Restored conversation context", resume: false }),
    }, 20000);
    if (!res.ok) {
      throw new Error(`OpenCode rejected the restored context (status=${res.status})${bodyText ? `: ${bodyText.slice(0, 300)}` : ""}`);
    }
    this.log(`session restore injected context sessionId=${sessionId} chars=${text.length}`);
  }

  /** True when the adapter holds a full history snapshot for the session (kept fresh by SSE). */
  hasHistory(projectName: string, sessionId: string): boolean {
    return this.historyLoaded.has(`${projectName}::${sessionId}`);
  }

  async getSnapshot(projectName: string, cwd: string, sandboxExe: string | null, sessionId: string): Promise<ChatV2Snapshot> {
    const key = `${sandboxExe ? "sandbox" : "local"}::${projectName}::${sessionId}`;
    const existing = this.snapshotRequests.get(key);
    if (existing) return existing;
    const task = this.getSnapshotInner(projectName, cwd, sandboxExe, sessionId)
      .finally(() => {
        if (this.snapshotRequests.get(key) === task) this.snapshotRequests.delete(key);
      });
    this.snapshotRequests.set(key, task);
    return task;
  }

  private async getSnapshotInner(projectName: string, cwd: string, sandboxExe: string | null, sessionId: string): Promise<ChatV2Snapshot> {
    const mode = sandboxExe ? "sandbox" : "local";
    const cacheKey = chatV2CacheKey(projectName, mode, sessionId);
    this.usageLocations.set(`${projectName}::${sessionId}`, { projectName, mode, sessionId });

    // Cache-first display: show the locally cached history immediately (marked `stale`), then
    // replace it with the authoritative OpenCode snapshot below. Never wait for the server/VM to
    // start when a valid cache exists.
    if (this.cache) {
      const cached = await this.cache.load(cacheKey);
      if (cached && (cached.usage || cached.tasks?.length)) {
        this.adapter.seedUsageFromCache(projectName, sessionId, cached.usage, cached.tasks);
      }
      if (cached?.messages.length) {
        const cachedMessages = cached.messages.length > this.historyInitialPageSize
          ? cached.messages.slice(-this.historyInitialPageSize)
          : cached.messages;
        this.log(`snapshot cache hit mode=${mode} sessionId=${sessionId} messages=${cachedMessages.length}/${cached.messages.length} ageMs=${Date.now() - cached.savedAt}`);
        const cachedUsage = this.adapter.stateSnapshot(projectName, sessionId);
        this.emit("event", {
          type: "snapshot",
          projectName,
          sessionId,
          source: "cache",
          snapshot: {
            projectName,
            sessionId,
            session: { id: sessionId, title: cached.title, updatedAt: cached.sessionUpdatedAt, ...(cached.model ? { model: cached.model } : {}) },
            messages: cachedMessages,
            hasOlderHistory: cached.messages.length > cachedMessages.length || cached.historyComplete === false,
            state: {
              sessionId,
              status: "stale",
              title: cached.title,
              updatedAt: cached.sessionUpdatedAt,
              ...(cached.model ? { model: cached.model } : {}),
              ...(cachedUsage.usage ? { usage: cachedUsage.usage } : {}),
              ...(cachedUsage.tasks?.length ? { tasks: cachedUsage.tasks } : {}),
              pendingPermissions: [],
              pendingQuestions: [],
            },
          },
        });
      } else {
        this.log(`snapshot cache miss mode=${mode} sessionId=${sessionId}`);
      }
    }

    const server = await this.ensureServer(projectName, cwd, sandboxExe);
    await server.ready;
    server.sessions.add(sessionId);
    this.log(`snapshot start mode=${mode} url=${server.url} sessionId=${sessionId}`);
    try {
      return await this.fetchSnapshot(server, projectName, sessionId, mode, cacheKey);
    } catch (error) {
      if (!isV2SessionMissingError(error)) throw error;
      this.log(`snapshot session missing sessionId=${sessionId}; restoring transcript`);
      if (!(await this.restoreSessionInner(server, projectName, sessionId))) throw error;
      server.sessions.add(sessionId);
      return this.fetchSnapshot(server, projectName, sessionId, mode, cacheKey);
    }
  }

  private async fetchSnapshot(server: ServerHandle, projectName: string, sessionId: string, mode: "local" | "sandbox", cacheKey: string): Promise<ChatV2Snapshot> {
    // Session metadata, history and pending interactions are independent REST calls. In sandbox
    // mode each call is a separate `sbx exec` (hundreds of milliseconds), so running them
    // concurrently removes most of the "session is refreshing…" delay.
    const infoPromise = (async (): Promise<Json | null> => {
      try {
        const { res, json } = await this.apiFetch(server, `${server.url}/api/session/${encodeURIComponent(sessionId)}`, { method: "GET", headers: this.authHeaders(server) }, 10000);
        if (res.ok) return asObj(asObj(json)?.data);
        if (res.status === 404) {
          throw new V2SessionMissingError(sessionId, `OpenCode no longer has session ${sessionId} (url=${server.url})`);
        }
        this.log(`snapshot session info failed status=${res.status} sessionId=${sessionId}`);
      } catch (error) {
        if (isV2SessionMissingError(error)) throw error;
        this.log(`snapshot session info error sessionId=${sessionId}: ${this.errMsg(error)}`);
      }
      return null;
    })();

    const pagingKey = `${server.key}::${sessionId}`;
    const historyPromise = (async () => {
      // Lazy history: load only the newest page here. Older pages are fetched on demand by
      // `loadOlderHistory`, so opening a huge chat does not transfer tens of megabytes through
      // `sbx exec`. The server still owns the full model context; this only changes what the UI
      // fetches.
      const messages: ChatV2Message[] = [];
      let historyOk = false;
      let historyComplete = false;
      let rawMessages: Json[] = [];
      let hasOlder = false;
      // Long sessions (hundreds of messages with tool output) produce multi-megabyte JSON pages;
      // OpenCode can take seconds just to serialize one page, and `sbx exec` adds transfer time.
      // The old 15s cap timed out every snapshot, leaving the chat stuck on stale cache.
      const pageTimeoutMs = server.sandboxExe ? 90_000 : 30_000;
      const existingPaging = this.historyPaging.get(pagingKey);
      const query = new URLSearchParams();
      const initialLimit = this.historyInitialPageSize;
      query.set("limit", String(initialLimit));
      query.set("order", "desc");
      try {
        const { res, json } = await this.apiFetch(server, `${server.url}/api/session/${encodeURIComponent(sessionId)}/message?${query.toString()}`, { method: "GET", headers: this.authHeaders(server) }, pageTimeoutMs);
        if (!res.ok) {
          this.log(`snapshot messages page failed status=${res.status} sessionId=${sessionId}`);
        } else {
          historyOk = true;
          const body = asObj(json);
          rawMessages = arr(body?.data).map((item) => asObj(item)).filter((item): item is Json => Boolean(item));
          for (const raw of rawMessages) {
            const mapped = mapMessageInfo(raw, { sessionId, onUnhandled: (kind) => this.log(`unhandled type=${kind} sessionId=${sessionId}`) });
            if (!mapped) continue;
            mapped.sessionId = sessionId;
            for (const part of mapped.parts) part.sessionId = sessionId;
            messages.push(mapped);
          }
          // OpenCode returns both cursor tokens even on the last page; following one yields an
          // empty page. A short page therefore means there is no older page left.
          const next = rawMessages.length >= initialLimit ? str(asObj(body?.cursor)?.next) : undefined;
          let paging: HistoryPagingState;
          if (existingPaging?.loadedOlder) {
            // Keep the already advanced older-page cursor; the newest page may overlap pages we
            // already have, but must not reset the user's loaded history.
            paging = {
              ...existingPaging,
              raw: mergeRawMessages(existingPaging.raw, rawMessages),
            };
          } else {
            paging = {
              olderCursor: next,
              raw: mergeRawMessages([], rawMessages),
              complete: !next,
              loadedOlder: false,
            };
          }
          this.historyPaging.set(pagingKey, paging);
          historyComplete = paging.complete;
          hasOlder = Boolean(paging.olderCursor);
        }
      } catch (error) {
        this.log(`snapshot messages error sessionId=${sessionId}: ${this.errMsg(error)}`);
      }
      const paging = this.historyPaging.get(pagingKey);
      return {
        messages,
        rawMessages,
        historyOk,
        historyComplete,
        hasOlder,
        loadedOlder: Boolean(paging?.loadedOlder),
        pagingRaw: paging?.raw ?? [],
      };
    })();

    const [sessionInfo, history, needsRecheck, contextUsage] = await Promise.all([
      infoPromise,
      historyPromise,
      this.refreshPendingInteractions(server, projectName, sessionId),
      this.fetchContextUsage(server, sessionId),
    ]);
    if (contextUsage) this.adapter.setContextUsage(projectName, sessionId, contextUsage, false);
    const { messages, rawMessages, historyOk, historyComplete, hasOlder, loadedOlder, pagingRaw } = history;
    // The newest page comes back descending (`order=desc`); the timeline is chronological.
    messages.sort((left, right) => (left.createdAt ?? 0) - (right.createdAt ?? 0) || left.id.localeCompare(right.id));
    // Authoritative history only (no optimistic/local rows): this is what the cache may store.
    const historyMessages = messages.length ? [...messages] : [];

    // Locally accepted user messages that history does not contain yet (sent just now) are read
    // *after* every network round-trip (see below) so a prompt sent while this snapshot was in
    // flight is not dropped from the emitted snapshot.

    const state = this.adapter.state(projectName, sessionId);
    if (sessionInfo) {
      state.title = str(sessionInfo.title) ?? state.title;
      state.updatedAt = num(asObj(sessionInfo.time)?.updated) ?? state.updatedAt;
      this.adapter.setModel(projectName, sessionId, mapModelRef(sessionInfo.model), false);
    }

    if (needsRecheck) this.scheduleInteractionRecheck(server, projectName, sessionId);
    const pendingAfterRefresh = this.adapter.state(projectName, sessionId);
    if (pendingAfterRefresh.pendingQuestions.length || pendingAfterRefresh.pendingPermissions.length) {
      this.watchPendingInteractions(projectName, sessionId);
    }

    // Derive the run status from authoritative server state, never from "an assistant message
    // exists". `/api/session/active` is the live signal; `outcome` is the terminal outcome.
    // `time.busy > time.idle` is NOT reliable: OpenCode only updates `time.idle` for some runs,
    // so an old completed session can keep busy > idle forever.
    const [active, childSessions, backgroundJobs] = await Promise.all([
      this.fetchActiveSessions(server),
      this.fetchDescendantSessions(server, sessionId),
      this.fetchBackgroundJobs(server, sessionId),
    ]);
    const now = Date.now();
    for (const child of childSessions) {
      const childId = str(child.id);
      const parentId = str(child.parentID) ?? sessionId;
      if (!childId || childId === sessionId) continue;
      const childTime = asObj(child.time);
      const outcome = str(child.outcome);
      const existingStatus = this.adapter.state(projectName, childId).status;
      const childUpdatedAt = num(childTime?.updated) ?? num(childTime?.created) ?? 0;
      const childUsage = parseOpenCodeUsage(child.tokens, num(child.cost));
      // OpenCode's active list is authoritative; a recent child may not be listed yet for a few
      // seconds right after creation. Do not keep an old "running" status alive after a container
      // restart, or the UI shows a permanently spinning subagent.
      const recent = childUpdatedAt > 0 && now - childUpdatedAt < 60_000;
      const status: ChatV2SubagentStatus = active?.has(childId)
        ? "running"
        : outcome === "failed"
          ? "failed"
          : outcome === "interrupted"
            ? "cancelled"
            : outcome === "succeeded"
              ? "completed"
              : num(childTime?.idle) !== undefined
                ? "completed"
                : recent && (existingStatus === "running" || existingStatus === "starting")
                  ? "running"
                  : recent && (existingStatus === "needs-input" || existingStatus === "waiting")
                    ? "waiting"
                    : existingStatus === "completed" || existingStatus === "failed" || existingStatus === "cancelled"
                      ? existingStatus
                      : "cancelled";
      this.adapter.registerSubagent(projectName, parentId, childId, {
        ...(str(child.agent) ? { agent: str(child.agent) } : {}),
        ...(str(child.title) ? { title: str(child.title) } : {}),
        status,
        ...(num(childTime?.created) !== undefined ? { startedAt: num(childTime?.created) } : {}),
        ...(num(childTime?.updated) !== undefined ? { updatedAt: num(childTime?.updated) } : {}),
        ...(num(childTime?.idle) !== undefined ? { completedAt: num(childTime?.idle) } : {}),
        ...(childUsage ? { usage: childUsage } : {}),
      }, false);
      // Let reconnect/mark-stale logic include active background children as well.
      server.sessions.add(childId);
    }
    if (backgroundJobs) this.adapter.seedBackgroundJobs(projectName, sessionId, backgroundJobs);
    const waitingOnBackground = this.adapter.hasActiveBackgroundJobsForSession(projectName, sessionId);
    // A chat whose OpenCode session had to be recreated (transcript import unavailable) still
    // owns its locally cached rows: keep them in front of the new server history, for the desktop
    // timeline, the phone sync and the disk cache alike. A partial (lazy) server page also keeps
    // older cached rows so refreshing the newest window never shrinks the loaded timeline.
    let carried: ChatV2Message[] = [];
    let preserveLocal = false;
    let previousCache: ChatV2CacheEntry | undefined;
    if (this.cache && historyOk) {
      previousCache = await this.cache.load(cacheKey).catch(() => undefined);
      if (previousCache?.messages.length) {
        if (previousCache.preserveLocal) preserveLocal = true;
        // A fresh open/restart shows only the newest window. Older cached rows are carried only
        // when the user already loaded them in this process, when the history request failed, or
        // for a locally preserved transcript that the server no longer has.
        if ((historyOk && loadedOlder) || !historyOk || preserveLocal) {
          const known = new Set(messages.map((message) => message.id));
          carried = previousCache.messages.filter((message) => !known.has(message.id)).map((message) => ({
            ...message,
            sessionId,
            parts: (message.parts ?? []).map((part) => ({ ...part, sessionId, messageId: message.id })),
          }));
        }
      }
    }
    // From here on everything is synchronous, so the snapshot cannot miss a prompt that was
    // accepted between the history fetch and this point.
    const pending = this.adapter.localMessages(projectName, sessionId);
    for (const message of pending) {
      if (!messages.some((item) => item.id === message.id)) messages.push(message);
    }
    const byTime = (left: ChatV2Message, right: ChatV2Message) =>
      (left.createdAt ?? 0) - (right.createdAt ?? 0) || left.id.localeCompare(right.id);
    const displayMessages = carried.length
      ? [...carried, ...messages].sort(byTime)
      : messages;
    const awaitingDelivery = pending.some((message) => message.status === "pending");
    const infoTime = asObj(sessionInfo?.time);
    const busyAt = num(infoTime?.busy);
    const idleAt = num(infoTime?.idle);
    const outcome = str(sessionInfo?.outcome);
    const hasPending = state.pendingPermissions.length > 0 || state.pendingQuestions.length > 0;
    const running = active ? active.has(sessionId) : (busyAt !== undefined && (idleAt === undefined || busyAt > idleAt));
    // A partial/failed history fetch must never erase messages already shown from the cache or
    // live stream. Only a complete history replaces the timeline authoritatively.
    const historyAuthoritative = historyOk && historyComplete && !loadedOlder;
    const reconciled = this.adapter.seedSnapshot(projectName, sessionId, displayMessages, !historyAuthoritative);
    this.adapter.seedUsageSnapshot(projectName, sessionId, {
      infoUsage: parseOpenCodeUsage(asObj(sessionInfo?.tokens), num(sessionInfo?.cost)),
      messages: reconciled,
    });
    if (historyOk) this.historyLoaded.add(`${projectName}::${sessionId}`);
    const hasStreaming = reconciled.some((message) => message.role === "assistant" && message.status === "streaming");
    let status: ChatV2RunStatus;
    if (active !== null) {
      // `/api/session/active` is authoritative: a session missing from the list is idle, even if
      // its last persisted assistant row still looks "streaming" after a killed/interrupted run.
      if (active.has(sessionId)) status = "running";
      else if (hasPending) status = "needs-input";
      else if (outcome === "failed") status = "failed";
      else if (outcome === "interrupted") status = "cancelled";
      else if (outcome === "succeeded") status = "completed";
      else if (awaitingDelivery) status = "starting";
      else if (reconciled.some((message) => message.role === "assistant")) status = "completed";
      else status = "idle";
    } else {
      if (running) status = "running";
      else if (hasPending) status = "needs-input";
      else if (outcome === "failed") status = "failed";
      else if (outcome === "interrupted") status = "cancelled";
      else if (outcome === "succeeded") status = "completed";
      else if (awaitingDelivery) status = "starting";
      else if (hasStreaming) status = "running";
      else if (reconciled.some((message) => message.role === "assistant")) status = "completed";
      else status = "idle";
    }
    if (waitingOnBackground && status !== "running" && status !== "starting" && status !== "needs-input") {
      status = "waiting";
    }

    const nextState: ChatV2SessionState = {
      ...this.adapter.stateSnapshot(projectName, sessionId),
      status,
      error: status === "failed" ? (str(asObj(sessionInfo?.error)?.message) ?? state.error) : undefined,
    };
    // Whole-turn duration from OpenCode timestamps: the triggering user message and the turn's
    // idle marker (`time.idle` / idle message). Never derived from the final assistant message.
    const turnIdleAt = num(asObj(sessionInfo?.time)?.idle);
    const lastUser = [...historyMessages].reverse().find((message) => message.role === "user");
    if (!running && !waitingOnBackground && status !== "starting" && outcome && turnIdleAt !== undefined && lastUser?.createdAt !== undefined) {
      nextState.lastTurn = {
        startedAt: lastUser.createdAt,
        endedAt: turnIdleAt,
        durationMs: Math.max(0, turnIdleAt - lastUser.createdAt),
        outcome: outcome === "failed" ? "failed" : outcome === "interrupted" ? "cancelled" : "completed",
      };
    } else if (running || waitingOnBackground || status === "starting") {
      nextState.lastTurn = undefined;
    }
    // The adapter now holds the reconciled timeline (history + live overlay).
    Object.assign(this.adapter.state(projectName, sessionId), nextState);
    // A direct snapshot of a child session (e.g. reconnect resync) must also refresh its status
    // inside the parent's subagent list.
    this.adapter.noteSessionState(projectName, sessionId);

    const snapshot: ChatV2Snapshot = {
      projectName,
      sessionId,
      session: {
        id: sessionId,
        title: nextState.title ?? str(sessionInfo?.title),
        updatedAt: nextState.updatedAt ?? num(asObj(sessionInfo?.time)?.updated),
        ...(nextState.model ? { model: nextState.model } : {}),
      },
      messages: reconciled,
      state: nextState,
      hasOlderHistory: hasOlder,
    };
    // Persist only the authoritative history; statuses/questions/permissions are never cached.
    if (this.cache && historyOk) {
      // Keep OpenCode's own message projection next to the normalized one: if this session is
      // ever lost (deleted SBX sandbox, wiped storage) it can be re-imported verbatim, so the
      // agent keeps its full context instead of starting from an empty conversation.
      let transcriptRaw: Json[] | undefined;
      if (historyComplete && pagingRaw.length) {
        transcriptRaw = pagingRaw;
      } else if (previousCache?.transcript) {
        // A lazy first page must not replace an existing full transcript with a partial one.
        transcriptRaw = mergeRawMessages(previousCache.transcript.messages, rawMessages);
      }
      const transcript: ChatV2Transcript | undefined = transcriptRaw?.length
        ? {
          info: sessionInfo ?? previousCache?.transcript?.info ?? this.transcriptInfo(sessionId, snapshot.session?.title, nextState.model, nextState.updatedAt),
          messages: transcriptRaw.map(sanitizeTranscriptMessage),
        }
        : undefined;
      const cachedHistory = carried.length
        ? [...carried, ...historyMessages].sort(byTime)
        : historyMessages;
      await this.cache.save({
        projectName,
        mode,
        sessionId,
        sessionUpdatedAt: num(asObj(sessionInfo?.time)?.updated) ?? nextState.updatedAt,
        title: snapshot.session?.title,
        model: nextState.model,
        messageCount: cachedHistory.length,
        lastMessageId: cachedHistory.at(-1)?.id,
        messages: cachedHistory,
        ...(nextState.usage ? { usage: nextState.usage } : {}),
        ...(nextState.tasks?.length ? { tasks: nextState.tasks } : {}),
        ...(historyComplete ? {} : { historyComplete: false }),
        ...(preserveLocal ? { preserveLocal: true } : {}),
        ...(transcript ? { transcript } : {}),
      }).catch((error) => this.log(`cache write failed sessionId=${sessionId}: ${this.errMsg(error)}`));
    }
    this.emit("event", { type: "snapshot", projectName, sessionId, source: "server", snapshot } satisfies ChatV2Event);
    return snapshot;
  }

  /**
   * Fetch the next older page of history on demand. The server transcript/context is already
   * complete; this only appends older browser/cache rows so opening a chat stays fast.
   */
  async loadOlderHistory(projectName: string, cwd: string, sandboxExe: string | null, sessionId: string): Promise<ChatV2Snapshot> {
    const mode = sandboxExe ? "sandbox" : "local";
    const server = await this.ensureServer(projectName, cwd, sandboxExe);
    await server.ready;
    const pagingKey = `${server.key}::${sessionId}`;
    let paging = this.historyPaging.get(pagingKey);
    if (!paging) {
      // After an app restart the cursor map is empty; load the newest page once to seed it.
      await this.getSnapshot(projectName, cwd, sandboxExe, sessionId);
      paging = this.historyPaging.get(pagingKey);
    }
    const cursor = paging?.olderCursor;
    if (!paging || !cursor) {
      const state = this.adapter.stateSnapshot(projectName, sessionId);
      return {
        projectName,
        sessionId,
        session: {
          id: sessionId,
          ...(state.title ? { title: state.title } : {}),
          ...(state.updatedAt !== undefined ? { updatedAt: state.updatedAt } : {}),
          ...(state.model ? { model: state.model } : {}),
        },
        messages: this.adapter.sessionMessages(sessionId),
        state: { ...state, sessionId },
        hasOlderHistory: false,
      };
    }
    const pageTimeoutMs = server.sandboxExe ? 90_000 : 30_000;
    const olderLimit = this.historyOlderPageSize;
    const query = new URLSearchParams();
    query.set("limit", String(olderLimit));
    query.set("cursor", cursor);
    this.log(`loading older history sessionId=${sessionId} mode=${mode} limit=${olderLimit}`);
    const { res, json, bodyText } = await this.apiFetch(
      server,
      `${server.url}/api/session/${encodeURIComponent(sessionId)}/message?${query.toString()}`,
      { method: "GET", headers: this.authHeaders(server) },
      pageTimeoutMs,
    );
    if (!res.ok) throw new Error(`OpenCode could not load older messages (status=${res.status})${bodyText ? `: ${bodyText.slice(0, 200)}` : ""}`);
    const body = asObj(json);
    const rawItems = arr(body?.data).map((item) => asObj(item)).filter((item): item is Json => Boolean(item));
    const older: ChatV2Message[] = [];
    for (const raw of rawItems) {
      const mapped = mapMessageInfo(raw, { sessionId, onUnhandled: (kind) => this.log(`unhandled type=${kind} sessionId=${sessionId}`) });
      if (!mapped) continue;
      mapped.sessionId = sessionId;
      for (const part of mapped.parts) part.sessionId = sessionId;
      older.push(mapped);
    }
    const nextCursor = rawItems.length >= olderLimit ? str(asObj(body?.cursor)?.next) : undefined;
    paging = {
      ...paging,
      olderCursor: nextCursor,
      complete: !nextCursor,
      loadedOlder: true,
      raw: mergeRawMessages(paging.raw, rawItems),
    };
    this.historyPaging.set(pagingKey, paging);

    const known = new Set(older.map((message) => message.id));
    const merged = sortChatMessages([
      ...older,
      ...this.adapter.sessionMessages(sessionId).filter((message) => !known.has(message.id)),
    ]);
    const reconciled = this.adapter.seedSnapshot(projectName, sessionId, merged, true);
    const state = this.adapter.stateSnapshot(projectName, sessionId);
    const snapshot: ChatV2Snapshot = {
      projectName,
      sessionId,
      session: {
        id: sessionId,
        ...(state.title ? { title: state.title } : {}),
        ...(state.updatedAt !== undefined ? { updatedAt: state.updatedAt } : {}),
        ...(state.model ? { model: state.model } : {}),
      },
      messages: reconciled,
      state: { ...state, sessionId },
      hasOlderHistory: Boolean(paging.olderCursor),
    };
    if (this.cache) {
      const cacheKey = chatV2CacheKey(projectName, mode, sessionId);
      const previous = await this.cache.load(cacheKey).catch(() => undefined);
      let transcript: ChatV2Transcript | undefined;
      const transcriptRaw = paging.complete
        ? paging.raw
        : mergeRawMessages(previous?.transcript?.messages ?? [], rawItems);
      if (transcriptRaw.length) {
        transcript = {
          info: previous?.transcript?.info ?? this.transcriptInfo(sessionId, state.title, state.model, state.updatedAt),
          messages: transcriptRaw.map(sanitizeTranscriptMessage),
        };
      }
      await this.cache.save({
        projectName,
        mode,
        sessionId,
        sessionUpdatedAt: state.updatedAt,
        title: state.title,
        model: state.model,
        messageCount: reconciled.length,
        lastMessageId: reconciled.at(-1)?.id,
        messages: reconciled,
        ...(state.usage ? { usage: state.usage } : {}),
        ...(state.tasks?.length ? { tasks: state.tasks } : {}),
        ...(paging.complete ? {} : { historyComplete: false }),
        ...(previous?.preserveLocal ? { preserveLocal: true } : {}),
        ...(transcript ? { transcript } : {}),
      }).catch((error) => this.log(`cache write failed sessionId=${sessionId}: ${this.errMsg(error)}`));
    }
    this.emit("event", { type: "snapshot", projectName, sessionId, source: "server", snapshot } satisfies ChatV2Event);
    return snapshot;
  }

  // ---------------------------------------------------------------------------------------
  // Prompting
  // ---------------------------------------------------------------------------------------

  /**
   * Emit the optimistic user row + `starting` status, before any network call.
   * Returns the client-generated message ID.
   */
  beginPrompt(projectName: string, sessionId: string, text: string, delivery?: ChatV2Delivery): string {
    const messageId = `msg_${randomUUID().replace(/-/g, "")}`;
    const createdAt = Date.now();
    // A follow-up (steer/queue) joins an active run: keep its status and turn timer intact.
    if (delivery === "steer" || delivery === "queue") {
      const status = this.adapter.stateSnapshot(projectName, sessionId).status;
      if (status !== "running" && status !== "starting" && status !== "waiting" && status !== "needs-input") {
        this.adapter.setStatus(projectName, sessionId, "starting");
      }
    } else {
      // A new user task: the previous run's duration must not linger in the UI.
      this.adapter.resetTurn(projectName, sessionId);
      this.adapter.setStatus(projectName, sessionId, "starting");
    }
    this.adapter.addLocalUserMessage(projectName, sessionId, {
      id: messageId,
      sessionId,
      role: "user",
      status: "pending",
      createdAt,
      updatedAt: createdAt,
      source: "prompt",
      parts: [{ id: `${messageId}:text:0`, messageId, sessionId, kind: "text", text, createdAt }],
    });
    return messageId;
  }

  /** Remove an optimistic user row that OpenCode never accepted (stale session retry, failure). */
  dropPrompt(projectName: string, sessionId: string, messageId: string, resetStatus = false): void {
    this.adapter.dropLocalUserMessage(projectName, sessionId, messageId);
    if (resetStatus && this.adapter.state(projectName, sessionId).status === "starting") {
      this.adapter.setStatus(projectName, sessionId, "idle");
    }
  }

  /**
   * Send a user prompt. The user message is rendered immediately (see `beginPrompt`) with a
   * client-generated OpenCode message ID (`^msg_`), which the prompt endpoint accepts and treats
   * as idempotent ("sending the same ID again returns the original item"). That keeps the
   * optimistic row identical to the message OpenCode later reports — no fake message and no
   * text-based reconciliation.
   */
  async prompt(
    projectName: string,
    cwd: string,
    sandboxExe: string | null,
    sessionId: string,
    text: string,
    messageId?: string,
    model?: string,
    opts?: { sendText?: string; delivery?: ChatV2Delivery },
  ): Promise<{ userMessageId: string }> {
    const mode = sandboxExe ? "sandbox" : "local";
    const delivery = opts?.delivery;
    messageId ??= this.beginPrompt(projectName, sessionId, text, delivery);
    this.usageLocations.set(`${projectName}::${sessionId}`, { projectName, mode, sessionId });
    const createdAt = Date.now();
    const statusBefore = this.adapter.state(projectName, sessionId).status;
    // `sendText` lets the host attach recovered context to the prompt without changing what the
    // user typed (the timeline keeps `text`).
    const requestText = opts?.sendText ?? text;
    // True only once the prompt request itself is sent. Pre-flight failures (server/model) must
    // not be recorded as a failed turn.
    let turnStarted = false;

    const send = async (): Promise<{ userMessageId: string }> => {
      turnStarted = false;
      const server = await this.ensureServer(projectName, cwd, sandboxExe);
      await server.ready;
      if (server.child.exitCode !== null || server.child.killed) {
        this.cleanupServer(server.key);
        throw new Error(`OpenCode serve process is not running before prompt (${mode}, pid=${server.child.pid ?? "unknown"}, url=${server.url || "(none)"}, cwd=${cwd}).`);
      }
      server.sessions.add(sessionId);
      // Verify the model exists on this server BEFORE starting a turn. Sandbox servers load their
      // provider catalog asynchronously, and a switch/prompt against a not-yet-registered model
      // fails mid-turn with "Model unavailable", leaving a failed turn in the session history.
      const requestedModel = parseModelRef(model);
      if (requestedModel) await this.ensureModelAvailable(server, requestedModel);
      // The model must be set on the session (the prompt body has no model field). Doing it before
      // every prompt also fixes sessions that were created earlier with the implicit default.
      const appliedModel = await this.applyModel(projectName, server, sessionId, model);
      const url = `${server.url}/api/session/${encodeURIComponent(sessionId)}/prompt`;
      this.log(`prompt start mode=${mode} pid=${server.child.pid ?? "unknown"} url=${url} sessionId=${sessionId} messageId=${messageId} chars=${requestText.length}${requestText.length !== text.length ? ` (user chars=${text.length}, restored context attached)` : ""} model=${formatModelRef(appliedModel) ?? "(server default)"}${delivery ? ` delivery=${delivery}` : ""}`);
      turnStarted = true;
      const { res, bodyText, json } = await this.apiFetch(server, url, {
        method: "POST",
        headers: this.authHeaders(server, { "content-type": "application/json" }),
        body: JSON.stringify({ id: messageId, text: requestText, resume: true, ...(delivery ? { delivery } : {}) }),
      }, 30000);
      if (!res.ok) {
        // Rejected before the prompt was queued: not a failed turn.
        turnStarted = false;
        const detail = bodyText.slice(0, 500);
        throw new Error(`Prompt request rejected by OpenCode server (${mode}, url=${url}, session=${sessionId}, status=${res.status})${detail ? `: ${detail}` : ""}`);
      }
      const info = asObj(asObj(json)?.data);
      const confirmedId = str(info?.id) ?? messageId;
      if (confirmedId !== messageId) {
        this.adapter.dropLocalUserMessage(projectName, sessionId, messageId);
      }
      this.adapter.confirmLocalUserMessage(projectName, sessionId, confirmedId, "pending", {
        id: confirmedId,
        sessionId,
        role: "user",
        status: "pending",
        createdAt: num(asObj(info?.time)?.created) ?? createdAt,
        // With attached context the server stores the full prompt; the UI keeps the user's text.
        parts: [{ id: `${confirmedId}:text:0`, messageId: confirmedId, sessionId, kind: "text", text: opts?.sendText ? text : (str(asObj(info?.payload)?.text) ?? text), createdAt }],
      });
      this.log(`prompt accepted mode=${mode} url=${url} sessionId=${sessionId} messageId=${confirmedId} status=${res.status}`);
      // Execution events may already have finished the turn; never regress a terminal status.
      if (this.adapter.state(projectName, sessionId).status === "starting") {
        this.adapter.setStatus(projectName, sessionId, "running");
      }
      return { userMessageId: confirmedId };
    };

    try {
      return await send();
    } catch (error) {
      // A deleted SBX sandbox / wiped storage leaves the local session pointing at an OpenCode id
      // that no longer exists. Re-import the cached transcript under the SAME id and retry once, so
      // the first message after the loss still works and the agent keeps the whole context.
      if (!turnStarted && (isV2SessionMissingError(error) || isMissingSessionMessage(this.errMsg(error)))) {
        this.log(`prompt session missing sessionId=${sessionId}; restoring transcript and retrying once`);
        try {
          if (await this.restoreSession(projectName, cwd, sandboxExe, sessionId)) {
            return await send();
          }
          this.log(`prompt session restore unavailable sessionId=${sessionId}; caller may recreate it`);
        } catch (retryError) {
          error = retryError;
        }
      }
      this.adapter.dropLocalUserMessage(projectName, sessionId, messageId);
      const err = error instanceof Error ? error : new Error(String(error));
      const wrapped = new Error(`Failed to send prompt to OpenCode server (${mode}, session=${sessionId}, cwd=${cwd}): ${this.errMsg(err)}`);
      const current = this.adapter.state(projectName, sessionId).status;
      if (!turnStarted) {
        // Nothing was sent: leave the session as it was instead of storing a failed turn.
        this.adapter.setStatus(projectName, sessionId, delivery ? statusBefore : "idle");
      } else if (!delivery && current !== "completed" && current !== "cancelled") {
        // A failed steer request must not kill/restart the run that was already in progress.
        this.adapter.setStatus(projectName, sessionId, "failed", wrapped.message);
      }
      this.log(`prompt failed ${wrapped.message}`);
      throw wrapped;
    }
  }

  /** Queue OpenCode's `/compact` summary for a session (`POST /api/session/{id}/compact`). */
  async compact(projectName: string, cwd: string, sandboxExe: string | null, sessionId: string): Promise<void> {
    const mode = sandboxExe ? "sandbox" : "local";
    const server = await this.ensureServer(projectName, cwd, sandboxExe);
    await server.ready;
    const url = `${server.url}/api/session/${encodeURIComponent(sessionId)}/compact`;
    const { res, bodyText } = await this.apiFetch(server, url, {
      method: "POST",
      headers: this.authHeaders(server, { "content-type": "application/json" }),
      body: JSON.stringify({ delivery: "steer" }),
    }, 15000);
    if (!res.ok) throw new Error(`OpenCode rejected compaction (${mode}, status=${res.status})${bodyText ? `: ${bodyText.slice(0, 300)}` : ""}`);
    this.log(`compact requested mode=${mode} sessionId=${sessionId}`);
  }

  async interrupt(projectName: string, cwd: string, sandboxExe: string | null, sessionId: string): Promise<void> {
    const mode = sandboxExe ? "sandbox" : "local";
    const server = await this.ensureServer(projectName, cwd, sandboxExe);
    await server.ready;
    const url = `${server.url}/api/session/${encodeURIComponent(sessionId)}/interrupt`;
    this.log(`interrupt start mode=${mode} url=${url} sessionId=${sessionId}`);
    try {
      const { res, bodyText } = await this.apiFetch(server, url, { method: "POST", headers: this.authHeaders(server) }, 10000);
      if (!res.ok && res.status !== 404) {
        throw new Error(`HTTP ${res.status}${bodyText ? `: ${bodyText.slice(0, 300)}` : ""}`);
      }
      // The orchestrator's Stop button must also stop background subagents and background jobs;
      // otherwise they keep working/waiting after the parent session is interrupted.
      const runningJobs = this.adapter.stateSnapshot(projectName, sessionId).backgroundJobs ?? [];
      for (const job of runningJobs) {
        if (job.status !== "running") continue;
        const jobUrl = `${server.url}/api/experimental/job/${encodeURIComponent(job.id)}/cancel`;
        try {
          await this.apiFetch(server, jobUrl, { method: "POST", headers: this.authHeaders(server) }, 10000);
        } catch (error) {
          this.log(`cancel background job failed job=${job.id}: ${this.errMsg(error)}`);
        }
      }
      for (const childId of this.adapter.subagentSessionIds(projectName, sessionId, true)) {
        const childUrl = `${server.url}/api/session/${encodeURIComponent(childId)}/interrupt`;
        try {
          await this.apiFetch(server, childUrl, { method: "POST", headers: this.authHeaders(server) }, 10000);
        } catch (error) {
          this.log(`interrupt subagent failed sessionId=${childId}: ${this.errMsg(error)}`);
        }
      }
      const status = this.adapter.state(projectName, sessionId).status;
      if (status === "running" || status === "starting" || status === "waiting") {
        this.adapter.setStatus(projectName, sessionId, "cancelled");
      }
      this.log(`interrupt ok mode=${mode} url=${url} sessionId=${sessionId}`);
    } catch (error) {
      throw new Error(`Failed to interrupt OpenCode session (${mode}, url=${url}, session=${sessionId}): ${this.errMsg(error)}`);
    }
  }

  /**
   * Delete a session in OpenCode and drop every local trace (adapter state, cache, model cache).
   * A running session is interrupted first and given a short grace period; if OpenCode still
   * refuses the delete, the error is surfaced and the local record is left untouched.
   */
  async deleteSession(projectName: string, cwd: string, sandboxExe: string | null, sessionId: string): Promise<void> {
    const mode = sandboxExe ? "sandbox" : "local";
    const server = await this.ensureServer(projectName, cwd, sandboxExe);
    await server.ready;
    const url = `${server.url}/api/session/${encodeURIComponent(sessionId)}`;
    this.log(`delete session start mode=${mode} sessionId=${sessionId}`);
    try {
      const active = await this.fetchActiveSessions(server);
      const state = this.adapter.state(projectName, sessionId);
      const running = active
        ? active.has(sessionId)
        : state.status === "running" || state.status === "starting" || state.status === "waiting" || state.status === "needs-input";
      if (running) {
        this.log(`delete session interrupt first sessionId=${sessionId}`);
        await this.apiFetch(server, `${url}/interrupt`, { method: "POST", headers: this.authHeaders(server) }, 10000)
          .catch((error) => this.log(`delete session interrupt failed: ${this.errMsg(error)}`));
        for (let attempt = 0; attempt < 10; attempt++) {
          await new Promise((resolve) => setTimeout(resolve, 500));
          const current = await this.fetchActiveSessions(server);
          if (!current || !current.has(sessionId)) break;
        }
      }
      const { res, bodyText } = await this.apiFetch(server, url, { method: "DELETE", headers: this.authHeaders(server) }, 15000);
      if (!res.ok && res.status !== 404) {
        throw new Error(`HTTP ${res.status}${bodyText ? `: ${bodyText.slice(0, 300)}` : ""}`);
      }
    } catch (error) {
      throw new Error(`Failed to delete OpenCode session (${mode}, url=${url}, session=${sessionId}): ${this.errMsg(error)}`);
    }
    // OpenCode is gone (or already gone): drop local state and every cache entry for this session.
    this.adapter.resetSession(projectName, sessionId);
    this.historyLoaded.delete(`${projectName}::${sessionId}`);
    this.emptyFormStreak.delete(`${projectName}::${sessionId}`);
    this.emptyPermissionStreak.delete(`${projectName}::${sessionId}`);
    for (const mapKey of [...this.appliedModels.keys()]) {
      if (mapKey.endsWith(`::${sessionId}`)) this.appliedModels.delete(mapKey);
    }
    await this.cache?.removeKey(chatV2CacheKey(projectName, mode, sessionId));
    this.log(`delete session done mode=${mode} sessionId=${sessionId}`);
  }

  /** Drop a cached history entry (used when a session is deleted in either mode). */
  async clearCache(projectName: string, mode: "local" | "sandbox", sessionId: string): Promise<void> {
    await this.cache?.removeKey(chatV2CacheKey(projectName, mode, sessionId));
  }

  /**
   * Keep the locally cached timeline when a lost OpenCode session had to be recreated with a new
   * id: the messages move to the new cache key, so reopening the chat (even after an app restart)
   * still shows the full local history until the new server session grows its own.
   */
  async migrateCache(projectName: string, mode: "local" | "sandbox", fromSessionId: string, toSessionId: string): Promise<void> {
    if (!this.cache || !fromSessionId || !toSessionId || fromSessionId === toSessionId) return;
    const fromKey = chatV2CacheKey(projectName, mode, fromSessionId);
    const entry = await this.cache.load(fromKey).catch(() => undefined);
    if (!entry?.messages.length) return;
    // Re-stamp every row to the new session id: the adapter and the phone sync both filter by it.
    const messages = entry.messages.map((message) => ({
      ...message,
      sessionId: toSessionId,
      parts: (message.parts ?? []).map((part) => ({ ...part, sessionId: toSessionId, messageId: message.id })),
    }));
    // The raw transcript belongs to the lost id (`info.id`), so it is not carried over: the new
    // session writes its own transcript from its authoritative history.
    await this.cache.save({
      projectName,
      mode,
      sessionId: toSessionId,
      sessionUpdatedAt: entry.sessionUpdatedAt,
      title: entry.title,
      model: entry.model,
      messageCount: messages.length,
      lastMessageId: messages.at(-1)?.id,
      messages,
      ...(entry.usage ? { usage: entry.usage } : {}),
      ...(entry.tasks?.length ? { tasks: entry.tasks } : {}),
      // These rows exist only locally now: keep them as a prefix of future snapshots.
      preserveLocal: true,
    }).catch((error) => this.log(`cache migrate failed from=${fromSessionId} to=${toSessionId}: ${this.errMsg(error)}`));
    await this.cache.removeKey(fromKey);
    this.log(`cache migrated from lost session from=${fromSessionId} to=${toSessionId} messages=${entry.messages.length}`);
  }

  /**
   * Fetch the server's model catalog once. The server reports an empty list until its providers
   * settle (plugins/auth load asynchronously), which is why callers poll instead of trusting one
   * response.
   */
  private async readModels(server: ServerHandle): Promise<{
    status: number;
    bodyText: string;
    models: Set<string>;
    variants: Map<string, string[]>;
  }> {
    const { res, bodyText, json } = await this.apiFetch(server, `${server.url}/api/model`, { method: "GET", headers: this.authHeaders(server) }, 15000);
    const models = new Set<string>();
    const variants = new Map<string, string[]>();
    for (const item of arr(asObj(json)?.data)) {
      const model = asObj(item);
      const providerID = str(model?.providerID);
      // `Model.Info.id` is the identifier a session switch accepts (`Model.Ref.id`); `modelID` is
      // the canonical family name and collapses variants (e.g. `…-pro`/`…-fast`) into one entry.
      const id = str(model?.id) ?? str(model?.modelID);
      if (!providerID || !id) continue;
      const label = `${providerID}/${id}`;
      models.add(label);
      variants.set(label, parseModelVariants(model?.variants));
    }
    if (models.size) {
      server.models = models;
      server.modelVariants = variants;
    }
    return { status: res.status, bodyText, models, variants };
  }

  private modelAvailableInCatalog(server: ServerHandle, ref: ChatV2ModelRef): boolean {
    const base = `${ref.providerID}/${ref.id}`;
    if (!server.models?.has(base)) return false;
    if (!ref.variant || ref.variant === "default") return true;
    const variants = server.modelVariants?.get(base);
    // Older servers may not expose variants in `/api/model`; do not reject a variant they may support.
    if (!variants?.length) return true;
    return variants.includes(ref.variant);
  }

  /**
   * Wait until the selected model exists on the ACTIVE server. Sandbox servers need several
   * seconds to load providers/credentials, and switching to (or prompting with) a model that the
   * catalog does not contain yet ends as `Model unavailable` in the middle of a turn. Failing
   * here instead keeps the failed turn out of the session history.
   */
  private async ensureModelAvailable(server: ServerHandle, ref: ChatV2ModelRef): Promise<void> {
    const label = formatModelRef(ref)!;
    const base = `${ref.providerID}/${ref.id}`;
    if (this.modelAvailableInCatalog(server, ref)) return;
    const deadline = Date.now() + (server.sandboxExe ? 25000 : 12000);
    let lastSize = -1;
    let stableSince = Date.now();
    while (Date.now() < deadline) {
      const { models } = await this.readModels(server).catch(() => ({ models: new Set<string>() }));
      if (this.modelAvailableInCatalog(server, ref)) return;
      if (models.size) {
        // The catalog is filled incrementally (free models first, then signed-in providers), so
        // only fail once it stopped growing and the model is still missing.
        if (models.size !== lastSize) {
          lastSize = models.size;
          stableSince = Date.now();
        } else if (Date.now() - stableSince > (server.sandboxExe ? 12000 : 4000)) {
          break;
        }
      }
      await new Promise((resolve) => setTimeout(resolve, 500));
    }
    const variants = server.modelVariants?.get(base) ?? [];
    if (server.models?.has(base) && ref.variant && ref.variant !== "default" && variants.length && !variants.includes(ref.variant)) {
      throw new Error(`Model variant '${ref.variant}' is not available for '${base}'. Available variants: ${variants.join(", ")}.`);
    }
    const detail = server.models?.size
      ? "The active OpenCode server does not offer this model."
      : "The active OpenCode server did not report any models; check OpenCode authorization and the model catalog.";
    const hint = server.sandboxExe && server.sandboxName
      ? `Sign in inside the sandbox (sbx exec -it ${server.sandboxName} opencode auth login) or configure sbx secrets.`
      : "Choose another model or sign in to OpenCode.";
    throw new Error(`Model '${label}' is not available on the active OpenCode server (${server.sandboxExe ? "sandbox" : "local"}, url=${server.url}). ${detail} ${hint}`);
  }

  private sortedModelCatalog(models: Set<string>, variants: Map<string, string[]>): import("../src/types").ModelCatalogEntry[] {
    return [...models].sort().map((id) => ({ id, variants: variants.get(id) ?? [] }));
  }

  /**
   * Models and their variant ids available to the ACTIVE OpenCode server.
   * The string form matches the app's model setting: `providerID/modelID[#variant]`.
   */
  async listModelCatalog(projectName: string, cwd: string, sandboxExe: string | null): Promise<import("../src/types").ModelCatalogEntry[]> {
    const server = await this.ensureServer(projectName, cwd, sandboxExe);
    await server.ready;
    const first = await this.readModels(server);
    if (first.status < 200 || first.status >= 300) {
      throw new Error(`OpenCode model list failed (HTTP ${first.status})${first.bodyText ? `: ${first.bodyText.slice(0, 300)}` : ""}`);
    }
    let models = first.models;
    let variants = first.variants;
    if (models.size && !server.sandboxExe) return this.sortedModelCatalog(models, variants);
    const deadline = Date.now() + (server.sandboxExe ? 20000 : 10000);
    let lastSize = models.size;
    let stableSince = Date.now();
    while (Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 500));
      const next = await this.readModels(server).catch(() => undefined);
      if (!next) continue;
      if (next.models.size) {
        models = next.models;
        variants = next.variants;
      }
      if (!models.size) continue;
      // In SBX the list grows while providers/credentials load, so return the settled catalog
      // (free models alone would hide the subscribed ones in the picker).
      if (!server.sandboxExe) break;
      if (models.size !== lastSize) {
        lastSize = models.size;
        stableSince = Date.now();
      } else if (Date.now() - stableSince > 4000) {
        break;
      }
    }
    return this.sortedModelCatalog(models, variants);
  }

  async listModels(projectName: string, cwd: string, sandboxExe: string | null): Promise<string[]> {
    return (await this.listModelCatalog(projectName, cwd, sandboxExe)).map((entry) => entry.id);
  }

  /**
   * Reconcile visible forms/permissions with the server. Returns true when an empty response
   * needs one confirmation re-check; the second empty response clears the stale card.
   */
  private async refreshPendingInteractions(server: ServerHandle, projectName: string, sessionId: string): Promise<boolean> {
    let needsRecheck = false;
    const stateKey = `${projectName}::${sessionId}`;
    try {
      const { res, json } = await this.apiFetch(server, `${server.url}/api/session/${encodeURIComponent(sessionId)}/form`, { method: "GET", headers: this.authHeaders(server) }, 10000);
      if (res.ok) {
        const items = Array.isArray(json) ? json : arr(asObj(json)?.data);
        const questions: ChatV2QuestionRequest[] = [];
        for (const item of items) {
          const form = asObj(item);
          if (!form) continue;
          const id = str(form.id);
          if (!id) continue;
          questions.push({ id, sessionID: sessionId, title: str(form.title) ?? "Question", fields: form.fields, metadata: asObj(form.metadata) ?? undefined });
        }
        const previousQuestions = this.adapter.state(projectName, sessionId).pendingQuestions;
        const reconciled = reconcilePending(previousQuestions, questions, this.emptyFormStreak.get(stateKey) ?? 0);
        this.emptyFormStreak.set(stateKey, reconciled.emptyStreak);
        this.adapter.replacePendingQuestions(projectName, sessionId, reconciled.items);
        for (const previous of previousQuestions) {
          if (!reconciled.items.some((item) => item.id === previous.id)) {
            this.adapter.resolveQuestion(projectName, sessionId, previous.id);
          }
        }
        if (questions.length === 0 && previousQuestions.length > 0 && reconciled.items.length > 0) needsRecheck = true;
      }
    } catch { /* endpoint shape may vary; keep the visible card */ }
    try {
      const { res, json } = await this.apiFetch(server, `${server.url}/api/session/${encodeURIComponent(sessionId)}/permission`, { method: "GET", headers: this.authHeaders(server) }, 10000);
      if (res.ok) {
        const items = Array.isArray(json) ? json : arr(asObj(json)?.data);
        const permissions: ChatV2PermissionRequest[] = [];
        for (const item of items) {
          const permission = asObj(item);
          if (!permission) continue;
          const id = str(permission.id);
          if (!id) continue;
          permissions.push({ id, sessionId, action: str(permission.action) ?? "permission", resources: arr(permission.resources).map(String), message: str(permission.message), metadata: asObj(permission.metadata) ?? undefined });
        }
        const previousPermissions = this.adapter.state(projectName, sessionId).pendingPermissions;
        const reconciled = reconcilePending(previousPermissions, permissions, this.emptyPermissionStreak.get(stateKey) ?? 0);
        this.emptyPermissionStreak.set(stateKey, reconciled.emptyStreak);
        this.adapter.replacePendingPermissions(projectName, sessionId, reconciled.items);
        for (const previous of previousPermissions) {
          if (!reconciled.items.some((item) => item.id === previous.id)) {
            this.adapter.resolvePermission(projectName, sessionId, previous.id);
          }
        }
        if (permissions.length === 0 && previousPermissions.length > 0 && reconciled.items.length > 0) needsRecheck = true;
      }
    } catch { /* keep the visible card */ }
    return needsRecheck;
  }

  private scheduleInteractionRecheck(server: ServerHandle, projectName: string, sessionId: string): void {
    const key = `${projectName}::${sessionId}`;
    if (this.interactionRechecks.has(key)) return;
    const timer = setTimeout(() => {
      this.interactionRechecks.delete(key);
      void this.refreshPendingInteractions(server, projectName, sessionId)
        .catch((error: unknown) => this.log(`interaction recheck failed sessionId=${sessionId}: ${this.errMsg(error)}`));
    }, 1500);
    this.interactionRechecks.set(key, timer);
  }

  /** While a form/permission is visible, periodically confirm it still exists on the server. */
  private watchPendingInteractions(projectName: string, sessionId: string): void {
    const key = `${projectName}::${sessionId}`;
    if (this.pendingInteractionWatch.has(key)) return;
    const tick = async () => {
      const state = this.adapter.state(projectName, sessionId);
      if (!state.pendingQuestions.length && !state.pendingPermissions.length) {
        this.pendingInteractionWatch.delete(key);
        return;
      }
      const server = [...this.servers.values()].find((handle) => handle.sessions.has(sessionId));
      if (!server) {
        this.pendingInteractionWatch.delete(key);
        return;
      }
      try {
        const needsRecheck = await this.refreshPendingInteractions(server, projectName, sessionId);
        if (needsRecheck) this.scheduleInteractionRecheck(server, projectName, sessionId);
      } catch (error) {
        this.log(`interaction watch failed sessionId=${sessionId}: ${this.errMsg(error)}`);
      }
      const next = this.adapter.state(projectName, sessionId);
      if (next.pendingQuestions.length || next.pendingPermissions.length) {
        this.pendingInteractionWatch.set(key, setTimeout(() => { void tick(); }, 15_000));
      } else {
        this.pendingInteractionWatch.delete(key);
      }
    };
    this.pendingInteractionWatch.set(key, setTimeout(() => { void tick(); }, 5_000));
  }

  /** Authoritative check whether OpenCode still has work running for this session. */
  async isSessionRunning(projectName: string, cwd: string, sandboxExe: string | null, sessionId: string): Promise<boolean> {
    const server = await this.ensureServer(projectName, cwd, sandboxExe);
    await server.ready;
    const active = await this.fetchActiveSessions(server);
    if (!active) return false;
    return active.has(sessionId);
  }

  async replyPermission(projectName: string, cwd: string, sandboxExe: string | null, sessionId: string, requestId: string, reply: "once" | "always" | "reject"): Promise<void> {
    const mode = sandboxExe ? "sandbox" : "local";
    const server = await this.ensureServer(projectName, cwd, sandboxExe);
    await server.ready;
    const url = `${server.url}/api/session/${encodeURIComponent(sessionId)}/permission/${encodeURIComponent(requestId)}/reply`;
    this.log(`permission reply start mode=${mode} url=${url} requestId=${requestId} decision=${reply}`);
    try {
      const { res, bodyText } = await this.apiFetch(server, url, {
        method: "POST",
        headers: this.authHeaders(server, { "content-type": "application/json" }),
        body: JSON.stringify({ decision: reply }),
      }, 10000);
      if (res.status === 404 && /permission.*not found/i.test(bodyText)) {
        this.adapter.resolvePermission(projectName, sessionId, requestId);
        this.log(`permission reply already resolved mode=${mode} requestId=${requestId}`);
        return;
      }
      if (!res.ok) throw new Error(`HTTP ${res.status}${bodyText ? `: ${bodyText.slice(0, 300)}` : ""}`);
      this.adapter.resolvePermission(projectName, sessionId, requestId);
      this.log(`permission reply ok mode=${mode} requestId=${requestId}`);
    } catch (error) {
      throw new Error(`Failed to reply to OpenCode permission (${mode}, url=${url}, requestId=${requestId}): ${this.errMsg(error)}`);
    }
  }

  async replyQuestion(projectName: string, cwd: string, sandboxExe: string | null, sessionId: string, questionId: string, answer: unknown): Promise<void> {
    const mode = sandboxExe ? "sandbox" : "local";
    const server = await this.ensureServer(projectName, cwd, sandboxExe);
    await server.ready;
    const url = `${server.url}/api/session/${encodeURIComponent(sessionId)}/form/${encodeURIComponent(questionId)}/reply`;
    this.log(`question reply start mode=${mode} url=${url} questionId=${questionId}`);
    try {
      const { res, bodyText } = await this.apiFetch(server, url, {
        method: "POST",
        headers: this.authHeaders(server, { "content-type": "application/json" }),
        body: JSON.stringify({ answer }),
      }, 15000);
      if (res.status === 404 && /form.*not found/i.test(bodyText)) {
        this.adapter.resolveQuestion(projectName, sessionId, questionId);
        this.log(`question reply already resolved mode=${mode} questionId=${questionId}`);
        return;
      }
      if (!res.ok) throw new Error(`HTTP ${res.status}${bodyText ? `: ${bodyText.slice(0, 300)}` : ""}`);
      this.adapter.resolveQuestion(projectName, sessionId, questionId);
      this.log(`question reply ok mode=${mode} questionId=${questionId}`);
    } catch (error) {
      throw new Error(`Failed to reply to OpenCode question (${mode}, url=${url}, questionId=${questionId}): ${this.errMsg(error)}`);
    }
  }

  shutdown() {
    if (this.idleSweep) {
      clearInterval(this.idleSweep);
      this.idleSweep = undefined;
    }
    for (const key of [...this.servers.keys()]) this.cleanupServer(key);
  }
}
