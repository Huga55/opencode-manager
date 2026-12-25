import type {
  ChatV2BackgroundJob,
  ChatV2BackgroundJobStatus,
  ChatV2ContextUsage,
  ChatV2Event,
  ChatV2Message,
  ChatV2MessageKind,
  ChatV2MessageStatus,
  ChatV2ModelRef,
  ChatV2Part,
  ChatV2PermissionRequest,
  ChatV2QuestionRequest,
  ChatV2RunStatus,
  ChatV2SessionState,
  ChatV2Subagent,
  ChatV2SubagentStatus,
  ChatV2TurnOutcome,
} from "../src/types";
import { mergePart } from "../src/partMerge";

/**
 * Chat v2 event adapter.
 *
 * Single place where real OpenCode v2 events (`/api/event` SSE payloads and history
 * `Session.Message.Info` records) are normalized into the Chat v2 model.
 *
 * The adapter also keeps the live part/message accumulator used for streaming updates so
 * emitted `part-upsert` events always carry the full current value and are idempotent:
 * re-delivery of an event can only produce the same state.
 */

export type Json = Record<string, unknown>;

export function asObj(value: unknown): Json | null {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Json) : null;
}
/** Normalize an OpenCode `Model.Ref` (`{providerID,id,variant}`). */
export function mapModelRef(value: unknown): ChatV2ModelRef | undefined {
  const obj = asObj(value);
  if (!obj) return undefined;
  const providerID = str(obj.providerID);
  const id = str(obj.id);
  if (!providerID || !id) return undefined;
  const variant = str(obj.variant);
  return { providerID, id, ...(variant ? { variant } : {}) };
}
export function str(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}
export function num(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}
export function arr(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}
export function short(value: unknown, max = 4000): string | undefined {
  if (value === undefined || value === null) return undefined;
  const text = typeof value === "string" ? value : JSON.stringify(value, null, 2);
  if (!text) return undefined;
  return text.length > max ? `${text.slice(0, max)}\n…(truncated)…` : text;
}

/** OpenCode tool results are `Tool.Content[]` (`{type:"text",text}` or `{type:"file",uri,...}`). */
export function toolContentText(value: unknown): string | undefined {
  const items = arr(value);
  if (!items.length) return undefined;
  const pieces: string[] = [];
  for (const item of items) {
    const content = asObj(item);
    if (!content) continue;
    const kind = str(content.type);
    if (kind === "text") {
      const text = str(content.text);
      if (text) pieces.push(text);
    } else if (kind === "file") {
      const name = str(content.name) ?? str(content.uri) ?? "file";
      pieces.push(`[file] ${name}`);
    }
  }
  return short(pieces.join("\n"));
}

/**
 * Prefix used when a recovered conversation has to travel inside the next prompt (servers without
 * the transcript-import endpoint). The model reads it, the desktop timeline hides it, so the user
 * still sees their own message.
 */
export const RESTORED_CONTEXT_MARKER = "[opencode-manager:restored-context]";
export const RESTORED_CONTEXT_SEPARATOR = "\n\n--- user message ---\n\n";

export function buildRestoredContextPrompt(context: string, prompt: string): string {
  return `${RESTORED_CONTEXT_MARKER}\nThe OpenCode session was lost and has been recreated. This is the earlier conversation, for context only. Continue the dialogue with the new user message at the end.\n\n${context}${RESTORED_CONTEXT_SEPARATOR}${prompt}`;
}

export function stripRestoredContext(text: string): string {
  if (!text.startsWith(RESTORED_CONTEXT_MARKER)) return text;
  const index = text.indexOf(RESTORED_CONTEXT_SEPARATOR);
  return index >= 0 ? text.slice(index + RESTORED_CONTEXT_SEPARATOR.length) : text;
}

function roleForType(type: string): ChatV2MessageKind | null {
  if (type === "user") return "user";
  if (type === "assistant") return "assistant";
  if (type === "system" || type === "synthetic" || type === "skill") return "system";
  if (type === "shell" || type === "tool") return "tool";
  return null;
}

/**
 * Normalize one `Session.Message.Info` record (history) into a Chat v2 message.
 * Used both for history snapshots and for `session.message.content.updated`.
 */
export function mapMessageInfo(
  info: Json,
  opts?: { sessionId?: string; onUnhandled?: (kind: string) => void },
): ChatV2Message | null {
  const id = str(info.id);
  const type = str(info.type);
  if (!id || !type) return null;
  if (type === "synthetic" || type === "system") {
    const text = str(info.text) ?? "";
    // Internal replay context injected by the app is model-visible only; it must never render as
    // a fake user/system bubble in the timeline (including messages created before the marker).
    if ((type === "synthetic" && id.startsWith("msg_restored_")) || text.startsWith(RESTORED_CONTEXT_MARKER)) return null;
  }
  const role = roleForType(type);

  // Marker messages that belong to the session control plane, not to the visible timeline.
  // (`model-switched` / `agent-switched` are the real OpenCode v2 type strings.)
  if (type === "idle" || type === "agent-selected" || type === "agent.selected" || type === "agent-switched"
    || type === "model-selected" || type === "model.selected" || type === "model-switched"
    || type === "location-switched" || type === "location.switched") {
    return null;
  }
  if (!role) {
    opts?.onUnhandled?.(`message.${type}`);
    return null;
  }

  const sessionId = str(info.sessionID) ?? opts?.sessionId ?? "";
  const createdAt = num(asObj(info.time)?.created);
  const completedAt = num(asObj(info.time)?.completed);
  const parts: ChatV2Part[] = [];

  if (type === "user") {
    // History may carry the restored-context prefix (see buildRestoredContextPrompt): the model
    // needed it, the timeline must show only what the user actually typed.
    const text = stripRestoredContext(str(info.text) ?? "");
    if (text) parts.push({ id: `${id}:text:0`, messageId: id, sessionId, kind: "text", text, createdAt });
    for (const [index, file] of arr(info.files).entries()) {
      const attachment = asObj(file);
      if (!attachment) continue;
      const meta = asObj(attachment.metadata);
      const name = str(attachment.name) ?? str(attachment.filename) ?? str(meta?.name) ?? `file ${index + 1}`;
      parts.push({ id: `${id}:file:${index}`, messageId: id, sessionId, kind: "file", text: name, createdAt });
    }
  } else if (type === "assistant") {
    let textCount = 0;
    let reasoningCount = 0;
    for (let index = 0; index < arr(info.content).length; index++) {
      const part = asObj(arr(info.content)[index]);
      if (!part) continue;
      const partType = str(part.type);
      if (partType === "text") {
        parts.push({ id: `${id}:text:${textCount++}`, messageId: id, sessionId, kind: "text", text: str(part.text) ?? "", createdAt });
      } else if (partType === "reasoning") {
        parts.push({ id: `${id}:reasoning:${reasoningCount++}`, messageId: id, sessionId, kind: "reasoning", text: str(part.text) ?? "", createdAt });
      } else if (partType === "tool") {
        const state = asObj(part.state) ?? {};
        const rawStatus = str(state.status);
        const toolState: NonNullable<ChatV2Part["toolState"]> =
          rawStatus === "completed" ? "completed" : rawStatus === "error" ? "error" : rawStatus === "running" ? "running" : "pending";
        parts.push({
          id: str(part.id) ?? `${id}:tool:${index}`,
          messageId: id,
          sessionId,
          kind: "tool",
          toolName: str(part.name) ?? "tool",
          toolState,
          input: short(state.input),
          output: toolContentText(state.content) ?? short(state.content ?? state.output),
          error: str(asObj(state.error)?.message) ?? short(state.error) ?? (toolState === "error" ? toolContentText(state.content) : undefined),
          status: toolState,
          metadata: asObj(state.metadata) ? { ...(asObj(state.metadata) as Json) } : undefined,
          createdAt: num(asObj(part.time)?.created) ?? createdAt,
          updatedAt: num(asObj(part.time)?.completed) ?? num(asObj(part.time)?.ran),
        });
      } else {
        opts?.onUnhandled?.(`part.${partType ?? "unknown"}`);
      }
    }
    const error = asObj(info.error);
    if (error) {
      parts.push({ id: `${id}:error`, messageId: id, sessionId, kind: "error", error: str(error.message) ?? short(error), status: "error", createdAt: completedAt });
    }
    const snapshot = asObj(info.snapshot);
    for (const [index, file] of arr(snapshot?.files).entries()) {
      const path = typeof file === "string" ? file : str(asObj(file)?.path);
      if (!path) continue;
      parts.push({ id: `${id}:patch:${path}`, messageId: id, sessionId, kind: "patch", text: path, createdAt: completedAt });
    }
  } else if (type === "system" || type === "synthetic" || type === "skill") {
    const text = str(info.text);
    if (text) parts.push({ id: `${id}:text:0`, messageId: id, sessionId, kind: "text", text, createdAt });
  } else if (type === "shell") {
    const command = str(info.command);
    if (command) {
      parts.push({
        id: `${id}:shell`, messageId: id, sessionId, kind: "tool", toolName: "shell", input: command,
        output: short(str(asObj(info.output)?.output)), status: str(info.status), toolState: str(info.status) === "exited" ? "completed" : "running",
        createdAt, updatedAt: num(asObj(info.time)?.completed),
      });
    }
  } else if (type === "compaction") {
    const summary = str(info.summary) ?? "";
    parts.push({ id: `${id}:status`, messageId: id, sessionId, kind: "status", status: str(info.status) ?? "compaction", text: summary ? `Compaction: ${summary}` : "Compaction", createdAt });
  }

  const status: ChatV2MessageStatus = role === "assistant"
    ? (completedAt ? "completed" : "streaming")
    : type === "compaction" && str(info.status) === "failed" ? "error" : "completed";

  return { id, sessionId, role, status, createdAt, updatedAt: completedAt ?? num(asObj(info.time)?.streamed) ?? createdAt, parts };
}

export type AdapterOptions = {
  emit: (event: ChatV2Event) => void;
  log?: (message: string) => void;
  /** Called when OpenCode announces a fresh SSE stream (`server.connected`). */
  onServerConnected?: () => void;
  /** Injectable clock (tests). */
  now?: () => number;
};

type ShellRef = { sessionKey: string; sessionId: string; callId?: string; messageId?: string; command?: string; cwd?: string; pid?: number };

/** Drop `undefined` fields so a partial update never erases a known value. */
function definedFields<T extends object>(value: T): Partial<T> {
  return Object.fromEntries(Object.entries(value).filter(([, field]) => field !== undefined)) as Partial<T>;
}

const TERMINAL_STATUSES: ChatV2RunStatus[] = ["completed", "failed", "cancelled"];

const MESSAGE_STATUS_RANK: Record<ChatV2MessageStatus, number> = {
  pending: 0,
  streaming: 1,
  completed: 2,
  error: 3,
  cancelled: 3,
};

/** Message status only moves forward: a late/duplicate event must not downgrade a finished row. */
export function preferredStatus(existing: ChatV2MessageStatus | undefined, incoming: ChatV2MessageStatus | undefined): ChatV2MessageStatus | undefined {
  if (!existing) return incoming;
  if (!incoming) return existing;
  return MESSAGE_STATUS_RANK[incoming] >= MESSAGE_STATUS_RANK[existing] ? incoming : existing;
}

type SubagentMeta = {
  parentSessionId: string;
  agent?: string;
  description?: string;
  title?: string;
  status: ChatV2SubagentStatus;
  startedAt?: number;
  updatedAt?: number;
  completedAt?: number;
};

function subagentStatusFromRun(status: ChatV2RunStatus): ChatV2SubagentStatus {
  if (status === "completed") return "completed";
  if (status === "failed") return "failed";
  if (status === "cancelled") return "cancelled";
  if (status === "waiting" || status === "needs-input" || status === "stale") return "waiting";
  return "running";
}

function isTerminalSubagentStatus(status: ChatV2SubagentStatus): boolean {
  return status === "completed" || status === "failed" || status === "cancelled";
}

export class V2EventAdapter {
  private states = new Map<string, ChatV2SessionState>();
  private parts = new Map<string, ChatV2Part>();
  private messages = new Map<string, ChatV2Message>();
  /** Locally echoed user messages that are not confirmed by OpenCode history yet. */
  private localEcho = new Map<string, ChatV2Message>();
  /** Sessions with an `execution.started` that has not reached a terminal execution event yet. */
  private executing = new Set<string>();
  /** Earliest server timestamp of the current user turn, per session. */
  private turnStarts = new Map<string, number>();
  /** OpenCode child sessions (created by the `subagent` tool), keyed by `<project>::<childSessionID>`. */
  private subagents = new Map<string, SubagentMeta>();
  /** Parent session key `<project>::<parentSessionID>` -> direct child session ids. */
  private subagentChildren = new Map<string, Set<string>>();
  /** OpenCode background jobs (shell/image/video/codemode/subagent) keyed by project + job id. */
  private backgroundJobs = new Map<string, ChatV2BackgroundJob>();
  private seenEvents = new Set<string>();
  private unhandled = new Set<string>();
  private shells = new Map<string, ShellRef>();

  constructor(private opts: AdapterOptions) {}

  private now(): number {
    return this.opts.now?.() ?? Date.now();
  }

  private log(message: string) {
    this.opts.log?.(message);
  }

  private logUnhandled(kind: string, sessionId?: string) {
    if (this.unhandled.has(kind)) return;
    this.unhandled.add(kind);
    this.log(`unhandled type=${kind} sessionId=${sessionId ?? "-"}`);
  }

  sessionKey(projectName: string, sessionId: string): string {
    return `${projectName}::${sessionId}`;
  }

  private partKey(projectName: string, sessionId: string, partId: string): string {
    return `${this.sessionKey(projectName, sessionId)}::${partId}`;
  }

  private emit(event: ChatV2Event) {
    this.opts.emit(event);
  }

  // ---------------------------------------------------------------------------------------
  // Session state
  // ---------------------------------------------------------------------------------------

  state(projectName: string, sessionId: string): ChatV2SessionState {
    const key = this.sessionKey(projectName, sessionId);
    let state = this.states.get(key);
    if (!state) {
      state = { sessionId, status: "idle", pendingPermissions: [], pendingQuestions: [] };
      this.states.set(key, state);
    }
    return state;
  }

  stateSnapshot(projectName: string, sessionId: string): ChatV2SessionState {
    const state = this.state(projectName, sessionId);
    return {
      ...state,
      subagents: this.subagentsFor(projectName, sessionId),
      backgroundJobs: this.backgroundJobsFor(projectName, sessionId),
      pendingPermissions: [...state.pendingPermissions],
      pendingQuestions: [...state.pendingQuestions],
    };
  }

  private jobKey(projectName: string, id: string): string {
    return `${projectName}::${id}`;
  }

  private descendantSessionIds(projectName: string, sessionId: string): Set<string> {
    const result = new Set<string>();
    const queue = [sessionId];
    while (queue.length) {
      const current = queue.shift()!;
      if (result.has(current)) continue;
      result.add(current);
      const children = this.subagentChildren.get(this.sessionKey(projectName, current));
      if (children) for (const child of children) if (!result.has(child)) queue.push(child);
    }
    return result;
  }

  private backgroundJobsFor(projectName: string, sessionId: string): ChatV2BackgroundJob[] {
    const owners = this.descendantSessionIds(projectName, sessionId);
    const prefix = `${projectName}::`;
    const list: ChatV2BackgroundJob[] = [];
    for (const [key, job] of this.backgroundJobs) {
      if (!key.startsWith(prefix) || !owners.has(job.sessionId)) continue;
      list.push({ ...job });
    }
    return list.sort((left, right) =>
      (left.startedAt ?? 0) - (right.startedAt ?? 0) || left.id.localeCompare(right.id));
  }

  private parseBackgroundJob(raw: Json): ChatV2BackgroundJob | undefined {
    const id = str(raw.id);
    const sessionId = str(raw.sessionID);
    if (!id || !sessionId) return undefined;
    const kind = str(raw.kind) ?? "shell";
    const rawStatus = str(raw.status);
    const status: ChatV2BackgroundJobStatus = rawStatus === "completed"
      ? "completed"
      : rawStatus === "error"
        ? "error"
        : rawStatus === "cancelled"
          ? "cancelled"
          : "running";
    const time = asObj(raw.time);
    const startedAt = num(time?.started);
    const completedAt = num(time?.completed);
    const title = str(raw.title);
    const command = str(raw.command);
    const shellId = str(raw.shellID);
    const childSessionId = str(raw.childSessionID);
    const agent = str(raw.agent);
    const description = str(raw.description);
    const jobPath = str(raw.path);
    const model = str(raw.model);
    return {
      id,
      sessionId,
      kind,
      status,
      ...(title ? { title } : {}),
      ...(command ? { command } : {}),
      ...(shellId ? { shellId } : {}),
      ...(childSessionId ? { childSessionId } : {}),
      ...(agent ? { agent } : {}),
      ...(description ? { description } : {}),
      ...(jobPath ? { path: jobPath } : {}),
      ...(model ? { model } : {}),
      ...(startedAt !== undefined ? { startedAt } : {}),
      ...(completedAt !== undefined ? { completedAt } : {}),
      ...(completedAt !== undefined ? { updatedAt: completedAt } : startedAt !== undefined ? { updatedAt: startedAt } : {}),
    };
  }

  private notifyBackgroundJobChange(projectName: string, ownerSessionId: string): void {
    const visited = new Set<string>();
    let current: string | undefined = ownerSessionId;
    while (current && !visited.has(current)) {
      visited.add(current);
      this.emit({ type: "session", projectName, sessionId: current, state: this.stateSnapshot(projectName, current), notify: false });
      const meta = this.subagents.get(this.sessionKey(projectName, current));
      current = meta?.parentSessionId;
    }
  }

  /** Apply one `experimental.job.updated` / `/api/experimental/job` entry. */
  upsertBackgroundJob(projectName: string, raw: Json, notify = true): ChatV2BackgroundJob | undefined {
    const parsed = this.parseBackgroundJob(raw);
    if (!parsed) return undefined;
    const key = this.jobKey(projectName, parsed.id);
    const existing = this.backgroundJobs.get(key);
    const now = this.now();
    const completedAt = parsed.status === "running"
      ? undefined
      : parsed.completedAt ?? existing?.completedAt ?? now;
    const startedAt = parsed.startedAt ?? existing?.startedAt ?? now;
    const updatedAt = parsed.status === "running"
      ? parsed.updatedAt ?? startedAt
      : parsed.updatedAt ?? completedAt ?? now;
    const next: ChatV2BackgroundJob = {
      ...existing,
      ...definedFields(parsed),
      id: parsed.id,
      sessionId: parsed.sessionId,
      kind: parsed.kind,
      status: parsed.status,
      startedAt,
      ...(completedAt !== undefined ? { completedAt } : {}),
      updatedAt,
    };
    if (completedAt === undefined) delete next.completedAt;
    this.backgroundJobs.set(key, next);
    if (notify) this.notifyBackgroundJobChange(projectName, next.sessionId);
    return next;
  }

  /** Replace stored jobs for `sessionId` and its child subagents with an authoritative API list. */
  seedBackgroundJobs(projectName: string, sessionId: string, rawJobs: unknown[]): void {
    const owners = this.descendantSessionIds(projectName, sessionId);
    const prefix = `${projectName}::`;
    for (const [key, job] of [...this.backgroundJobs]) {
      if (key.startsWith(prefix) && owners.has(job.sessionId)) this.backgroundJobs.delete(key);
    }
    for (const raw of rawJobs) {
      const info = asObj(raw);
      if (info) this.upsertBackgroundJob(projectName, info, false);
    }
  }

  /** True while an active background job belongs to any of the given sessions (or the project). */
  hasActiveBackgroundJobs(projectName: string, sessionIds?: Set<string>): boolean {
    const prefix = `${projectName}::`;
    for (const [key, job] of this.backgroundJobs) {
      if (!key.startsWith(prefix) || job.status !== "running") continue;
      if (sessionIds && !sessionIds.has(job.sessionId)) continue;
      return true;
    }
    return false;
  }

  hasActiveBackgroundJobsForSession(projectName: string, sessionId: string): boolean {
    const owners = this.descendantSessionIds(projectName, sessionId);
    const prefix = `${projectName}::`;
    for (const [key, job] of this.backgroundJobs) {
      if (key.startsWith(prefix) && owners.has(job.sessionId) && job.status === "running") return true;
    }
    return false;
  }

  /** The server process is gone: unfinished jobs cannot complete, so stop showing them as running. */
  markBackgroundJobsStopped(projectName: string, sessionIds?: Set<string>): void {
    const prefix = `${projectName}::`;
    const now = this.now();
    const owners = new Set<string>();
    for (const [key, job] of [...this.backgroundJobs]) {
      if (!key.startsWith(prefix) || job.status !== "running") continue;
      if (sessionIds && !sessionIds.has(job.sessionId)) continue;
      this.backgroundJobs.set(key, { ...job, status: "cancelled", completedAt: now, updatedAt: now });
      owners.add(job.sessionId);
    }
    for (const owner of owners) this.notifyBackgroundJobChange(projectName, owner);
  }

  // ---------------------------------------------------------------------------------------
  // Background subagents (OpenCode child sessions)
  // ---------------------------------------------------------------------------------------

  /**
   * Register an OpenCode child session as a subagent of `parentSessionId`.
   *
   * OpenCode v2 runs the `subagent` tool in the background: the tool call returns immediately
   * with the child session id and the parent execution finishes, while the child keeps spending
   * tokens and emitting its own SSE events. The parent must therefore keep exposing the child's
   * status instead of looking idle/completed.
   */
  registerSubagent(
    projectName: string,
    parentSessionId: string,
    childSessionId: string,
    info?: {
      agent?: string;
      description?: string;
      title?: string;
      status?: ChatV2SubagentStatus;
      startedAt?: number;
      updatedAt?: number;
      completedAt?: number;
    },
    notify = true,
  ): void {
    if (!parentSessionId || !childSessionId || parentSessionId === childSessionId) return;
    const childKey = this.sessionKey(projectName, childSessionId);
    const existing = this.subagents.get(childKey);
    const now = this.now();
    const status = info?.status ?? existing?.status ?? "running";
    const meta: SubagentMeta = {
      ...existing,
      parentSessionId,
      ...(info?.agent !== undefined ? { agent: info.agent } : {}),
      ...(info?.description !== undefined ? { description: info.description } : {}),
      ...(info?.title !== undefined ? { title: info.title } : {}),
      status,
      ...(info?.startedAt !== undefined ? { startedAt: existing?.startedAt ?? info.startedAt } : {}),
      ...(info?.updatedAt !== undefined ? { updatedAt: Math.max(existing?.updatedAt ?? 0, info.updatedAt) } : { updatedAt: existing?.updatedAt ?? now }),
      ...(isTerminalSubagentStatus(status) ? { completedAt: info?.completedAt ?? existing?.completedAt ?? now } : { completedAt: undefined }),
    };
    if (meta.startedAt === undefined) meta.startedAt = now;
    if (meta.completedAt === undefined) delete meta.completedAt;
    this.subagents.set(childKey, meta);
    let children = this.subagentChildren.get(this.sessionKey(projectName, parentSessionId));
    if (!children) {
      children = new Set<string>();
      this.subagentChildren.set(this.sessionKey(projectName, parentSessionId), children);
    }
    children.add(childSessionId);

    const childState = this.state(projectName, childSessionId);
    if (info?.title) childState.title = info.title;
    if (info?.updatedAt) childState.updatedAt = Math.max(childState.updatedAt ?? 0, info.updatedAt);
    if (info?.status) childState.status = info.status === "completed" ? "completed" : info.status === "failed" ? "failed" : info.status === "cancelled" ? "cancelled" : info.status === "waiting" ? "needs-input" : "running";

    if (notify) this.notifySubagentParent(projectName, childSessionId);
  }

  /** Raw child session ids owned by `parentSessionId` (used to interrupt them with the parent). */
  subagentSessionIds(projectName: string, parentSessionId: string, activeOnly = false): string[] {
    const children = this.subagentChildren.get(this.sessionKey(projectName, parentSessionId));
    if (!children) return [];
    const ids = [...children];
    if (!activeOnly) return ids;
    return ids.filter((childId) => {
      const meta = this.subagents.get(this.sessionKey(projectName, childId));
      return meta?.status === "running" || meta?.status === "waiting";
    });
  }

  isSubagentSession(projectName: string, sessionId: string): boolean {
    return this.subagents.has(this.sessionKey(projectName, sessionId));
  }

  /** True while at least one child session of this project (optionally scoped) is running or waiting. */
  hasActiveSubagents(projectName: string, sessionIds?: Set<string>): boolean {
    const prefix = `${projectName}::`;
    for (const [key, meta] of this.subagents) {
      if (!key.startsWith(prefix)) continue;
      if (sessionIds && !sessionIds.has(key.slice(prefix.length))) continue;
      if (meta.status === "running" || meta.status === "waiting") return true;
    }
    return false;
  }

  /**
   * The server process/sandbox is gone, so any child that still looked running has stopped with
   * it. Mark it cancelled and notify the parent; otherwise the UI would keep an endless subagent
   * loader after the container died.
   */
  markSubagentsStopped(projectName: string, sessionIds?: Set<string>): void {
    const prefix = `${projectName}::`;
    const now = this.now();
    for (const [key, meta] of this.subagents) {
      if (!key.startsWith(prefix)) continue;
      const childId = key.slice(prefix.length);
      if (sessionIds && !sessionIds.has(childId)) continue;
      if (meta.status !== "running" && meta.status !== "waiting") continue;
      meta.status = "cancelled";
      meta.completedAt = now;
      meta.updatedAt = now;
      const childState = this.states.get(key);
      if (childState) childState.status = "cancelled";
      this.notifySubagentParent(projectName, childId);
    }
  }

  /**
   * The server process/sandbox exited unexpectedly while sessions were in flight. Fail root
   * sessions (and finish streaming messages) so the UI stops spinning and shows the real reason;
   * active subagents are already handled by `markSubagentsStopped`.
   */
  markServerStopped(projectName: string, sessionIds: Iterable<string>, reason: string): void {
    for (const sessionId of new Set(sessionIds)) {
      if (this.subagents.has(this.sessionKey(projectName, sessionId))) continue;
      const state = this.state(projectName, sessionId);
      const inFlight = state.status === "running" || state.status === "starting" || state.status === "waiting"
        || state.status === "needs-input" || state.status === "stale";
      if (!inFlight) continue;
      this.executing.delete(this.sessionKey(projectName, sessionId));
      this.finishTurn(projectName, sessionId, "failed");
      for (const permission of state.pendingPermissions) {
        this.emit({ type: "permission-resolved", projectName, sessionId, requestId: permission.id });
      }
      state.pendingPermissions = [];
      this.setStatus(projectName, sessionId, "failed", reason);
    }
  }

  /** Re-read a child session's state after an HTTP snapshot and propagate it to its parent. */
  noteSessionState(projectName: string, sessionId: string): void {
    this.syncSubagentStatus(projectName, sessionId);
  }

  subagentsFor(projectName: string, parentSessionId: string): ChatV2Subagent[] {
    const children = this.subagentChildren.get(this.sessionKey(projectName, parentSessionId));
    if (!children?.size) return [];
    const list: ChatV2Subagent[] = [];
    for (const sessionId of children) {
      const key = this.sessionKey(projectName, sessionId);
      const meta = this.subagents.get(key);
      if (!meta) continue;
      const childState = this.states.get(key);
      list.push({
        sessionId,
        parentSessionId: meta.parentSessionId,
        ...(meta.agent ? { agent: meta.agent } : {}),
        ...(meta.description ? { description: meta.description } : {}),
        ...(meta.title ? { title: meta.title } : {}),
        status: meta.status,
        ...(meta.startedAt !== undefined ? { startedAt: meta.startedAt } : {}),
        ...(meta.updatedAt !== undefined || childState?.updatedAt !== undefined
          ? { updatedAt: Math.max(meta.updatedAt ?? 0, childState?.updatedAt ?? 0) }
          : {}),
        ...(meta.completedAt !== undefined ? { completedAt: meta.completedAt } : {}),
      });
    }
    return list.sort((left, right) => (left.startedAt ?? 0) - (right.startedAt ?? 0) || left.sessionId.localeCompare(right.sessionId));
  }

  private syncSubagentStatus(projectName: string, sessionId: string): void {
    const key = this.sessionKey(projectName, sessionId);
    const meta = this.subagents.get(key);
    if (!meta) return;
    const childState = this.state(projectName, sessionId);
    const next = subagentStatusFromRun(childState.status);
    if (meta.status !== next) {
      meta.status = next;
      if (isTerminalSubagentStatus(next)) meta.completedAt = this.now();
      else delete meta.completedAt;
    }
    meta.updatedAt = this.now();
    this.notifySubagentParent(projectName, sessionId);
  }

  private notifySubagentParent(projectName: string, sessionId: string): void {
    const meta = this.subagents.get(this.sessionKey(projectName, sessionId));
    if (!meta) return;
    if (!this.states.has(this.sessionKey(projectName, meta.parentSessionId))) return;
    this.emit({
      type: "session",
      projectName,
      sessionId: meta.parentSessionId,
      state: this.stateSnapshot(projectName, meta.parentSessionId),
      // This is a child-state refresh for the parent UI, not a parent turn completion notification.
      notify: false,
    });
  }

  private registerSubagentFromTool(
    projectName: string,
    sessionId: string,
    callId: string,
    metadata: Json | null,
  ): void {
    const childId = str(metadata?.sessionID);
    if (!childId) return;
    const part = this.parts.get(this.partKey(projectName, sessionId, callId));
    const name = (part?.toolName ?? "").toLowerCase();
    if (name !== "subagent" && name !== "task") return;
    let agent: string | undefined;
    let description: string | undefined;
    if (part?.input) {
      try {
        const parsed = asObj(JSON.parse(part.input));
        agent = str(parsed?.agent) ?? str(parsed?.subagent_type);
        description = str(parsed?.description);
      } catch { /* input is still streaming or not JSON */ }
    }
    this.registerSubagent(projectName, sessionId, childId, {
      ...(agent ? { agent } : {}),
      ...(description ? { description } : {}),
      status: "running",
      startedAt: this.now(),
    });
  }

  /**
   * Single status update path. Emits a full `session` event so the renderer can derive the
   * input/stop button state from the store instead of guessing from individual events.
   */
  setStatus(projectName: string, sessionId: string, status: ChatV2RunStatus, error?: string): void {
    const state = this.state(projectName, sessionId);
    let next = status;
    // A completed turn cannot still be waiting for a form. OpenCode can omit the form.replied
    // event, and keeping the old card made the UI try to answer a 404 form forever. Permissions
    // stay in needs-input until explicitly answered (some OpenCode builds finish the execution
    // while the permission prompt is still live).
    if ((next === "completed" || next === "failed" || next === "cancelled") && state.pendingQuestions.length) {
      const staleQuestions = state.pendingQuestions;
      state.pendingQuestions = [];
      for (const question of staleQuestions) {
        this.emit({ type: "question-resolved", projectName, sessionId, requestId: question.id });
      }
    }
    // While OpenCode is waiting for a human, an execution event must not make the UI look done.
    if ((next === "completed" || next === "idle") && (state.pendingPermissions.length || state.pendingQuestions.length)) {
      next = "needs-input";
    }
    const nextError = error !== undefined ? error : (next === "failed" ? state.error : undefined);
    if (state.status === next && state.error === nextError) return;
    state.status = next;
    state.error = nextError;
    this.finalizeMessages(projectName, sessionId, next);
    this.emit({ type: "session", projectName, sessionId, state: this.stateSnapshot(projectName, sessionId) });
    this.syncSubagentStatus(projectName, sessionId);
  }

  /**
   * Streaming/tool events imply activity, but a replayed event from an already finished turn must
   * not resurrect `running` (that is exactly how the status used to get stuck). Promotion is
   * allowed from non-terminal states, and from any state while OpenCode has an execution open.
   */
  private markRunning(projectName: string, sessionId: string): void {
    const status = this.state(projectName, sessionId).status;
    const executing = this.executing.has(this.sessionKey(projectName, sessionId));
    if (executing || status === "starting" || status === "idle" || status === "waiting" || status === "stale") {
      this.setStatus(projectName, sessionId, "running");
    }
  }

  /** A new user task begins: drop the previous turn duration, stop tracking the old start. */
  resetTurn(projectName: string, sessionId: string): void {
    const state = this.state(projectName, sessionId);
    state.lastTurn = undefined;
    this.turnStarts.delete(this.sessionKey(projectName, sessionId));
  }

  /**
   * Remember the earliest OpenCode/server timestamp for the current turn.
   * Terminal states are never reopened, so a late prompt confirmation cannot erase a finished
   * duration or restart the clock.
   */
  noteTurnStart(projectName: string, sessionId: string, at?: number): void {
    const status = this.state(projectName, sessionId).status;
    if (status === "completed" || status === "failed" || status === "cancelled") return;
    const key = this.sessionKey(projectName, sessionId);
    const timestamp = at ?? this.now();
    const existing = this.turnStarts.get(key);
    if (existing === undefined || timestamp < existing) this.turnStarts.set(key, timestamp);
  }

  /** The current user task reached a terminal state: store the whole-turn duration. */
  finishTurn(projectName: string, sessionId: string, outcome: ChatV2TurnOutcome, at?: number): void {
    const key = this.sessionKey(projectName, sessionId);
    const startedAt = this.turnStarts.get(key);
    this.turnStarts.delete(key);
    if (startedAt === undefined) return;
    const endedAt = at ?? this.now();
    this.state(projectName, sessionId).lastTurn = {
      startedAt,
      endedAt,
      durationMs: Math.max(0, endedAt - startedAt),
      outcome,
    };
  }

  /** Mark in-flight assistant messages as finished when the execution reaches a terminal state. */
  private finalizeMessages(projectName: string, sessionId: string, status: ChatV2RunStatus): void {
    if (!TERMINAL_STATUSES.includes(status)) return;
    const finalStatus: ChatV2MessageStatus = status === "completed" ? "completed" : status === "failed" ? "error" : "cancelled";
    for (const message of [...this.messages.values()]) {
      if (message.sessionId !== sessionId || message.role !== "assistant" || message.status !== "streaming") continue;
      this.updateMessage(projectName, { ...message, status: finalStatus });
    }
  }

  setTitle(projectName: string, sessionId: string, title?: string, updatedAt?: number) {
    const state = this.state(projectName, sessionId);
    if (title) state.title = title;
    if (updatedAt) state.updatedAt = updatedAt;
    const meta = this.subagents.get(this.sessionKey(projectName, sessionId));
    if (meta && title && meta.title !== title) {
      meta.title = title;
      meta.updatedAt = this.now();
      this.notifySubagentParent(projectName, sessionId);
    }
  }

  setActiveMessage(projectName: string, sessionId: string, messageId?: string) {
    this.state(projectName, sessionId).activeMessageId = messageId;
  }

  /** Mirror the context-window occupancy reported by the server's context usage probe. */
  setContextUsage(projectName: string, sessionId: string, usage: ChatV2ContextUsage | undefined, emit = true): void {
    const state = this.state(projectName, sessionId);
    const previous = state.contextUsage;
    const same = usage && previous
      && usage.used === previous.used
      && usage.limit === previous.limit
      && usage.compactionTrigger === previous.compactionTrigger
      && (usage.compactionCount ?? 0) === (previous.compactionCount ?? 0)
      && Boolean(usage.compacted) === Boolean(previous.compacted);
    if (!usage && !previous) return;
    if (same) return;
    if (usage) state.contextUsage = usage;
    else delete state.contextUsage;
    if (emit) this.emit({ type: "session", projectName, sessionId, state: this.stateSnapshot(projectName, sessionId) });
  }

  /** Mirror the model the session is actually configured with (TUI model indicator). */
  setModel(projectName: string, sessionId: string, model: ChatV2ModelRef | undefined, emit = true) {
    const state = this.state(projectName, sessionId);
    if (!model) return;
    if (state.model?.providerID === model.providerID && state.model?.id === model.id && state.model?.variant === model.variant) return;
    state.model = model;
    if (emit) this.emit({ type: "session", projectName, sessionId, state: this.stateSnapshot(projectName, sessionId) });
  }

  // ---------------------------------------------------------------------------------------
  // Messages and parts
  // ---------------------------------------------------------------------------------------

  /** Messages currently known for a session (no network), used by desktop sync. */
  sessionMessages(sessionId: string): ChatV2Message[] {
    return [...this.messages.values()]
      .filter((message) => message.sessionId === sessionId)
      .sort((a, b) => (a.createdAt ?? 0) - (b.createdAt ?? 0));
  }

  /**
   * Seed the live accumulator from an authoritative history snapshot.
   *
   * History can lag the SSE stream (a message that is still streaming may be persisted without its
   * newest text). Live parts are therefore overlaid on top of the history rows instead of being
   * discarded, so a mid-run snapshot/resync can never make streamed text disappear. Returns the
   * reconciled message list, which is what the snapshot event must carry.
   */
  seedSnapshot(projectName: string, sessionId: string, messages: ChatV2Message[], preserveMissing = false): ChatV2Message[] {
    const sessionKey = this.sessionKey(projectName, sessionId);
    const live = new Map<string, ChatV2Message>();
    for (const message of this.messages.values()) if (message.sessionId === sessionId) live.set(message.id, message);
    // The accumulator keeps parts separately from the message rows, so collect them first.
    const liveParts = new Map<string, ChatV2Part[]>();
    for (const part of this.parts.values()) {
      if (part.sessionId !== sessionId) continue;
      const list = liveParts.get(part.messageId) ?? [];
      list.push(part);
      liveParts.set(part.messageId, list);
    }
    for (const key of [...this.parts.keys()]) {
      if (key.startsWith(`${sessionKey}::`)) this.parts.delete(key);
    }
    for (const key of [...this.messages.keys()]) {
      if (this.messages.get(key)?.sessionId === sessionId) this.messages.delete(key);
    }

    const reconciled: ChatV2Message[] = [];
    const merge = (message: ChatV2Message): ChatV2Message => {
      const prior = live.get(message.id);
      const streamed = liveParts.get(message.id);
      if (!prior && !streamed?.length) return message;
      const parts = message.parts.map((part) => ({ ...part, sessionId, messageId: message.id }));
      for (const livePart of streamed ?? []) {
        const index = parts.findIndex((item) => item.id === livePart.id);
        const normalizedLive = { ...livePart, sessionId, messageId: message.id };
        if (index < 0) parts.push(normalizedLive);
        else {
          // Monotonic merge: live SSE can be ahead of persisted history (normal streaming) or
          // behind it (the stream stalled and missed the tail). Longer prefix-consistent text wins
          // and the more advanced status wins, so a lagging live copy can never truncate the
          // answer or revive a finished tool's spinner. Creation time stays OpenCode's.
          parts[index] = {
            ...mergePart(parts[index], normalizedLive),
            createdAt: parts[index].createdAt ?? normalizedLive.createdAt,
          };
        }
      }
      return {
        ...message,
        ...definedFields(prior ?? {}),
        createdAt: message.createdAt ?? prior?.createdAt,
        status: preferredStatus(prior?.status, message.status),
        parts,
      };
    };

    for (const incoming of messages) {
      const merged = merge(incoming);
      // History confirms this row; it no longer needs to be carried as a local echo.
      this.localEcho.delete(merged.id);
      reconciled.push(merged);
      this.messages.set(merged.id, merged);
      for (const part of merged.parts) {
        this.parts.set(this.partKey(projectName, sessionId, part.id), { ...part, sessionId, messageId: merged.id });
      }
    }
    // Keep rows that only the live stream knows about (just-sent message, in-flight assistant).
    // A history fetch can race the persistence of a just-finished answer: dropping such a row made
    // the answer vanish from both the desktop and the phone snapshot while the turn summary stayed.
    const newestHistoryAt = messages.reduce((max, message) => Math.max(max, message.createdAt ?? 0), 0);
    const now = this.now();
    for (const message of live.values()) {
      if (reconciled.some((item) => item.id === message.id)) continue;
      const awaitedByHistory = this.localEcho.has(message.id);
      const hasContent = (liveParts.get(message.id) ?? message.parts).some((part) =>
        (part.kind === "text" && Boolean(part.text?.trim())) || part.kind === "tool" || part.kind === "error");
      // Only the tail can lag: history has at least the user row of this turn, and the live answer
      // is newer than the newest persisted row and recent (never resurrects compacted history).
      const laggingHistory = hasContent
        && newestHistoryAt > 0
        && message.createdAt !== undefined
        && now - message.createdAt < 10 * 60_000
        && message.createdAt >= newestHistoryAt;
      if (!preserveMissing && !awaitedByHistory && message.status !== "pending" && message.status !== "streaming" && !laggingHistory) continue;
      const parts = liveParts.get(message.id) ?? message.parts;
      const kept = { ...message, parts: parts.length ? parts : message.parts };
      reconciled.push(kept);
      this.messages.set(kept.id, kept);
      for (const part of kept.parts) {
        this.parts.set(this.partKey(projectName, sessionId, part.id), { ...part, sessionId, messageId: kept.id });
      }
    }
    return reconciled;
  }

  /** Messages echoed locally that authoritative history has not confirmed yet. */
  localMessages(projectName: string, sessionId: string): ChatV2Message[] {
    return [...this.localEcho.values()].filter((message) => message.sessionId === sessionId);
  }

  /** Optimistic user message with the real client-generated OpenCode message ID. */
  addLocalUserMessage(projectName: string, sessionId: string, message: ChatV2Message) {
    this.messages.set(message.id, message);
    this.localEcho.set(message.id, message);
    this.emit({ type: "message-upsert", projectName, sessionId, message });
  }

  confirmLocalUserMessage(projectName: string, sessionId: string, messageId: string, status: ChatV2MessageStatus, message?: ChatV2Message) {
    // The row stays in `localEcho` until history reports it (see `seedSnapshot`): a snapshot
    // taken right after delivery must still contain it.
    const existing = this.messages.get(messageId);
    const base = message ?? existing;
    if (!base) return;
    const merged = existing
      ? { ...existing, ...base, parts: base.parts.length ? base.parts : existing.parts }
      : base;
    this.updateMessage(projectName, { ...merged, sessionId, status: preferredStatus(existing?.status, status) });
    // The server's message timestamp is the real start of the user task.
    this.noteTurnStart(projectName, sessionId, merged.createdAt);
  }

  dropLocalUserMessage(projectName: string, sessionId: string, messageId: string) {
    this.localEcho.delete(messageId);
    if (this.messages.delete(messageId)) {
      this.emit({ type: "message-remove", projectName, sessionId, messageId });
    }
  }

  private updateMessage(projectName: string, message: ChatV2Message) {
    const existing = this.messages.get(message.id);
    const next = existing ? { ...message, status: preferredStatus(existing.status, message.status) } : message;
    this.messages.set(next.id, next);
    this.emit({ type: "message-upsert", projectName, sessionId: next.sessionId, message: next });
  }

  /** Ensure a message row exists so parts have a parent (OpenCode emits parts before history). */
  private ensureMessage(
    projectName: string,
    sessionId: string,
    messageId: string,
    role: ChatV2MessageKind,
    status: ChatV2MessageStatus = "streaming",
  ): ChatV2Message {
    const existing = this.messages.get(messageId);
    if (existing) {
      const nextStatus = preferredStatus(existing.status, status) ?? status;
      if (existing.status === nextStatus) return existing;
      const next = { ...existing, status: nextStatus };
      this.messages.set(messageId, next);
      this.emit({ type: "message-upsert", projectName, sessionId, message: next });
      return next;
    }
    const created: ChatV2Message = { id: messageId, sessionId, role, status, parts: [], createdAt: this.now() };
    this.messages.set(messageId, created);
    this.emit({ type: "message-upsert", projectName, sessionId, message: created });
    return created;
  }

  private upsertPart(projectName: string, sessionId: string, messageId: string, patch: Omit<ChatV2Part, "sessionId" | "messageId"> & { sessionId?: string; messageId?: string }): ChatV2Part {
    const key = this.partKey(projectName, sessionId, patch.id);
    const existing = this.parts.get(key);
    const base: ChatV2Part = existing ?? {
      id: patch.id,
      messageId,
      sessionId,
      kind: patch.kind,
    };
    const defined: Record<string, unknown> = {};
    for (const [field, value] of Object.entries(patch)) {
      if (value !== undefined) defined[field] = value;
    }
    const next: ChatV2Part = {
      ...base,
      ...defined,
      id: patch.id,
      messageId,
      sessionId,
      kind: patch.kind,
      updatedAt: this.now(),
    };
    this.parts.set(key, next);
    // Keep the message row's parts in sync. `sessionMessages()` (phone sync + cache snapshots)
    // reads message rows, not this side map; leaving them stale meant a snapshot taken at
    // completion could still carry the partial answer from an earlier mid-run history fetch.
    const row = this.messages.get(messageId);
    if (row) {
      const rowParts = row.parts ?? [];
      const index = rowParts.findIndex((item) => item.id === next.id);
      const nextParts = index < 0 ? [...rowParts, next] : rowParts.map((item, i) => (i === index ? next : item));
      this.messages.set(messageId, { ...row, parts: nextParts });
    }
    this.emit({ type: "part-upsert", projectName, sessionId, messageId, part: next });
    return next;
  }

  /** Resolve the assistant message that owns a tool call id (shell events omit the message id). */
  private messageIdForCall(sessionId: string, callId: string): string | undefined {
    for (const part of this.parts.values()) {
      if (part.sessionId === sessionId && part.id === callId && this.messages.has(part.messageId)) return part.messageId;
    }
    return undefined;
  }

  /** Append a streaming delta to a text-ish field and emit the accumulated value. */
  private appendPart(
    projectName: string,
    sessionId: string,
    messageId: string,
    id: string,
    kind: ChatV2Part["kind"],
    field: "text" | "input",
    delta: string,
    extra?: Partial<ChatV2Part>,
  ): ChatV2Part {
    const key = this.partKey(projectName, sessionId, id);
    const existing = this.parts.get(key);
    const value = `${existing?.[field] ?? ""}${delta}`;
    return this.upsertPart(projectName, sessionId, messageId, { ...extra, id, kind, [field]: value } as Omit<ChatV2Part, "sessionId">);
  }

  /**
   * Replace a streaming field with the authoritative final value from OpenCode.
   * When the terminal event carries no value, the accumulated text is kept (and only the status
   * changes) instead of blanking what the user can already see.
   */
  private replacePart(
    projectName: string,
    sessionId: string,
    messageId: string,
    id: string,
    kind: ChatV2Part["kind"],
    field: "text" | "input",
    value: string | undefined,
    extra?: Partial<ChatV2Part>,
  ): ChatV2Part {
    const patch: Record<string, unknown> = { ...extra, id, kind };
    if (value !== undefined) patch[field] = value;
    return this.upsertPart(projectName, sessionId, messageId, patch as Omit<ChatV2Part, "sessionId">);
  }

  // ---------------------------------------------------------------------------------------
  // Raw event dispatch
  // ---------------------------------------------------------------------------------------

  /**
   * Handle one parsed SSE event. Duplicate event IDs are dropped (OpenCode replays durable
   * events across reconnects) and every applied event is session-scoped.
   */
  handleRaw(projectName: string, parsed: unknown): void {
    const obj = asObj(parsed);
    if (!obj) return;
    const type = str(obj.type);
    if (!type) return;

    const id = str(obj.id);
    if (id) {
      if (this.seenEvents.has(id)) return;
      this.seenEvents.add(id);
      if (this.seenEvents.size > 20000) {
        // Bound memory without losing recent replay protection.
        let drop = this.seenEvents.size - 15000;
        for (const value of this.seenEvents) {
          if (drop-- <= 0) break;
          this.seenEvents.delete(value);
        }
      }
    }

    const payload = asObj(obj.data) ?? obj;
    const sessionId = str(payload.sessionID)
      ?? str(asObj(payload.form)?.sessionID)
      ?? str(asObj(asObj(payload.info)?.metadata)?.sessionID);

    if (type === "server.connected") {
      this.opts.onServerConnected?.();
      return;
    }
    if (type === "experimental.job.updated") {
      const info = asObj(payload.info);
      if (info) this.upsertBackgroundJob(projectName, info);
      return;
    }
    // `shell.exited` carries no session id at all (only `{id, exit, status}`), so it must be
    // resolved through the shell registry before the session guard below.
    if (type === "shell.exited") {
      const shellId = str(payload.id);
      const shell = shellId ? this.shells.get(shellId) : undefined;
      const messageId = shell?.callId ? (shell.messageId ?? this.messageIdForCall(shell.sessionId, shell.callId)) : undefined;
      if (shell?.callId && messageId) {
        const status = str(payload.status) ?? "exited";
        this.upsertPart(projectName, shell.sessionId, messageId, {
          id: shell.callId,
          kind: "tool",
          toolState: status === "exited" ? "completed" : "error",
          status,
          metadata: { shellID: shellId, exit: num(payload.exit), command: shell.command, cwd: shell.cwd, pid: shell.pid },
        });
      }
      return;
    }
    if (!sessionId) {
      // Global server events (config/provider/model/...) carry no session; nothing to mirror.
      return;
    }

    if (type === "session.created" || type === "session.renamed" || type === "session.updated") {
      const info = asObj(payload.info);
      const title = str(payload.title) ?? str(info?.title);
      const updatedAt = num(payload.time) ?? num(asObj(info?.time)?.updated);
      this.setTitle(projectName, sessionId, title, updatedAt);
      this.setModel(projectName, sessionId, mapModelRef(info?.model) ?? mapModelRef(payload.model), false);
      this.emit({ type: "session", projectName, sessionId, state: this.stateSnapshot(projectName, sessionId) });
      const parentID = str(payload.parentID) ?? str(info?.parentID);
      if (type === "session.created" && parentID) {
        this.registerSubagent(projectName, parentID, sessionId, {
          ...(str(payload.agent) || str(info?.agent) ? { agent: str(payload.agent) ?? str(info?.agent) } : {}),
          ...(title ? { title } : {}),
          status: "running",
          startedAt: num(obj.created),
          updatedAt,
        });
      }
      return;
    }
    // The TUI also switches the model per session; mirror it so the UI never shows a stale one.
    if (type === "session.model.selected") {
      this.setModel(projectName, sessionId, mapModelRef(payload.model) ?? mapModelRef(asObj(payload.info)?.model));
      return;
    }

    // ---- Execution lifecycle -------------------------------------------------------------
    if (type === "session.execution.started") {
      this.executing.add(this.sessionKey(projectName, sessionId));
      this.noteTurnStart(projectName, sessionId, num(obj.created));
      this.setStatus(projectName, sessionId, "running");
      return;
    }
    if (type === "session.execution.succeeded") {
      this.executing.delete(this.sessionKey(projectName, sessionId));
      this.finishTurn(projectName, sessionId, "completed", num(obj.created));
      this.setStatus(projectName, sessionId, "completed");
      return;
    }
    if (type === "session.execution.failed") {
      this.executing.delete(this.sessionKey(projectName, sessionId));
      this.finishTurn(projectName, sessionId, "failed", num(obj.created));
      const message = str(asObj(payload.error)?.message) ?? str(payload.error) ?? "Execution failed";
      this.setStatus(projectName, sessionId, "failed", message);
      return;
    }
    if (type === "session.execution.interrupted") {
      this.executing.delete(this.sessionKey(projectName, sessionId));
      this.finishTurn(projectName, sessionId, "cancelled", num(obj.created));
      this.setStatus(projectName, sessionId, "cancelled");
      return;
    }
    // Present in some OpenCode builds as the terminal signal for a session turn. Ignored while
    // an execution is still marked active, so a spurious mid-turn idle cannot end the run.
    if (type === "session.idle") {
      if (!this.executing.has(this.sessionKey(projectName, sessionId))) {
        this.finishTurn(projectName, sessionId, "completed", num(obj.created));
        this.setStatus(projectName, sessionId, "completed");
      }
      return;
    }
    if (type === "session.retry.scheduled") {
      this.setStatus(projectName, sessionId, "waiting");
      return;
    }
    if (type === "session.step.failed") {
      const messageId = str(payload.assistantMessageID);
      const message = str(asObj(payload.error)?.message) ?? short(payload.error) ?? "Step failed";
      if (messageId) {
        this.ensureMessage(projectName, sessionId, messageId, "assistant");
        this.upsertPart(projectName, sessionId, messageId, {
          id: `${messageId}:error`,
          kind: "error",
          error: message,
          status: "error",
        });
      }
      return;
    }

    // ---- User inbox ----------------------------------------------------------------------
    if (type === "session.inbox.enqueued") {
      const inboxId = str(payload.inboxID);
      const item = asObj(payload.item);
      if (inboxId && item && str(item.type) === "user") {
        const itemPayload = asObj(item.payload);
        const text = str(itemPayload?.text) ?? "";
        const createdAt = num(asObj(payload.time)?.created) ?? this.now();
        const message: ChatV2Message = {
          id: inboxId,
          sessionId,
          role: "user",
          createdAt,
          updatedAt: createdAt,
          status: "pending",
          parts: [{ id: `${inboxId}:text:0`, messageId: inboxId, sessionId, kind: "text", text, createdAt }],
        };
        this.updateMessage(projectName, message);
      }
      return;
    }
    if (type === "session.inbox.delivered") {
      const inboxId = str(payload.inboxID);
      if (inboxId) this.confirmLocalUserMessage(projectName, sessionId, inboxId, "completed");
      return;
    }
    if (type === "session.inbox.cancelled") {
      const inboxId = str(payload.inboxID);
      if (inboxId) this.confirmLocalUserMessage(projectName, sessionId, inboxId, "cancelled");
      return;
    }
    if (type === "session.inbox.delivery.changed") return;

    // ---- Streaming text / reasoning ------------------------------------------------------
    if (type === "session.text.started" || type === "session.text.delta" || type === "session.text.ended") {
      const messageId = str(payload.assistantMessageID);
      if (!messageId) return;
      const ordinal = num(payload.ordinal) ?? 0;
      const partId = `${messageId}:text:${ordinal}`;
      this.setActiveMessage(projectName, sessionId, messageId);
      this.ensureMessage(projectName, sessionId, messageId, "assistant");
      if (type === "session.text.started") {
        this.upsertPart(projectName, sessionId, messageId, { id: partId, kind: "text", text: "", status: "streaming" });
        this.markRunning(projectName, sessionId);
      } else if (type === "session.text.delta") {
        this.appendPart(projectName, sessionId, messageId, partId, "text", "text", str(payload.delta) ?? "", { status: "streaming" });
        this.markRunning(projectName, sessionId);
      } else {
        this.replacePart(projectName, sessionId, messageId, partId, "text", "text", str(payload.text), { status: "completed" });
      }
      return;
    }
    if (type === "session.reasoning.started" || type === "session.reasoning.delta" || type === "session.reasoning.ended") {
      const messageId = str(payload.assistantMessageID);
      if (!messageId) return;
      const ordinal = num(payload.ordinal) ?? 0;
      const partId = `${messageId}:reasoning:${ordinal}`;
      this.ensureMessage(projectName, sessionId, messageId, "assistant");
      if (type === "session.reasoning.started") {
        this.upsertPart(projectName, sessionId, messageId, { id: partId, kind: "reasoning", text: "", status: "streaming" });
      } else if (type === "session.reasoning.delta") {
        this.appendPart(projectName, sessionId, messageId, partId, "reasoning", "text", str(payload.delta) ?? "", { status: "streaming" });
      } else {
        this.replacePart(projectName, sessionId, messageId, partId, "reasoning", "text", str(payload.text), { status: "completed" });
      }
      return;
    }

    // ---- Tools ----------------------------------------------------------------------------
    if (type === "session.tool.input.started") {
      const messageId = str(payload.assistantMessageID);
      const callId = str(payload.id);
      if (!messageId || !callId) return;
      this.ensureMessage(projectName, sessionId, messageId, "assistant");
      this.upsertPart(projectName, sessionId, messageId, {
        id: callId,
        kind: "tool",
        toolName: str(payload.name) ?? "tool",
        toolState: "pending",
        status: "pending",
        input: "",
        createdAt: this.now(),
      });
      this.markRunning(projectName, sessionId);
      return;
    }
    if (type === "session.tool.input.delta") {
      const messageId = str(payload.assistantMessageID);
      const callId = str(payload.id);
      if (!messageId || !callId) return;
      this.appendPart(projectName, sessionId, messageId, callId, "tool", "input", str(payload.delta) ?? "", {
        toolState: "pending",
        status: "pending",
      });
      return;
    }
    if (type === "session.tool.input.ended") {
      const messageId = str(payload.assistantMessageID);
      const callId = str(payload.id);
      if (!messageId || !callId) return;
      this.replacePart(projectName, sessionId, messageId, callId, "tool", "input", str(payload.text), {
        toolState: "pending",
        status: "pending",
      });
      return;
    }
    if (type === "session.tool.called") {
      const messageId = str(payload.assistantMessageID);
      const callId = str(payload.id);
      if (!messageId || !callId) return;
      this.ensureMessage(projectName, sessionId, messageId, "assistant");
      // Prefer the streamed `input` JSON (identical to what OpenCode received); only format the
      // structured value when the input stream was not captured.
      const streamed = this.parts.get(this.partKey(projectName, sessionId, callId))?.input;
      const input = streamed ? undefined : (payload.input === undefined ? undefined : short(payload.input));
      this.upsertPart(projectName, sessionId, messageId, {
        id: callId,
        kind: "tool",
        ...(input !== undefined ? { input } : {}),
        toolState: "running",
        status: "running",
      });
      this.markRunning(projectName, sessionId);
      return;
    }
    if (type === "session.tool.progress") {
      const messageId = str(payload.assistantMessageID);
      const callId = str(payload.id);
      if (!messageId || !callId) return;
      const metadata = asObj(payload.metadata);
      const shellId = str(metadata?.shellID);
      const shell = shellId ? this.shells.get(shellId) : undefined;
      this.upsertPart(projectName, sessionId, messageId, {
        id: callId,
        kind: "tool",
        toolState: "running",
        status: "running",
        metadata: {
          ...(shell ? { shellID: shellId, command: shell.command, cwd: shell.cwd, pid: shell.pid } : {}),
          ...(metadata ?? {}),
        },
      });
      this.registerSubagentFromTool(projectName, sessionId, callId, metadata);
      return;
    }
    if (type === "session.tool.success" || type === "session.tool.failed") {
      const messageId = str(payload.assistantMessageID);
      const callId = str(payload.id) ?? str(payload.callID);
      if (!messageId || !callId) return;
      const ok = type === "session.tool.success";
      const metadata = asObj(payload.metadata);
      const output = toolContentText(payload.content) ?? short(payload.content);
      this.upsertPart(projectName, sessionId, messageId, {
        id: callId,
        kind: "tool",
        toolState: ok ? "completed" : "error",
        status: ok ? "completed" : "error",
        ...(output !== undefined ? { output } : {}),
        error: ok ? undefined : (str(asObj(payload.error)?.message) ?? short(payload.error)),
        metadata: metadata ? { ...metadata } : undefined,
      });
      if (ok) this.registerSubagentFromTool(projectName, sessionId, callId, metadata);
      return;
    }
    if (type === "session.tool.durable") {
      const messageId = str(payload.assistantMessageID);
      const callId = str(payload.id);
      if (!messageId || !callId) return;
      this.upsertPart(projectName, sessionId, messageId, {
        id: callId,
        kind: "tool",
        metadata: { ...(this.parts.get(this.partKey(projectName, sessionId, callId))?.metadata ?? {}), ...(asObj(payload.data) ?? {}) },
      });
      return;
    }

    // ---- Shell (bash tool execution details) ---------------------------------------------
    if (type === "shell.created" || type === "session.shell.started") {
      const info = asObj(payload.info) ?? asObj(payload.shell) ?? payload;
      const shellId = str(info.id);
      const metadata = asObj(info.metadata);
      const callId = str(metadata?.callID);
      if (shellId) {
        // `shell.created` carries only the call id; use the owning assistant message so this
        // update never fabricates a phantom assistant row keyed by the tool call id.
        const messageId = callId ? this.messageIdForCall(sessionId, callId) : undefined;
        this.shells.set(shellId, {
          sessionKey: this.sessionKey(projectName, sessionId),
          sessionId,
          callId,
          messageId,
          command: str(info.command),
          cwd: str(info.cwd),
          pid: num(info.pid),
        });
        if (callId && messageId) {
          this.upsertPart(projectName, sessionId, messageId, {
            id: callId,
            kind: "tool",
            toolState: "running",
            status: "running",
            metadata: { shellID: shellId, command: str(info.command), cwd: str(info.cwd), pid: num(info.pid) },
          });
        }
      }
      return;
    }
    if (type === "shell.exited" || type === "session.shell.ended") {
      const info = asObj(payload.shell) ?? payload;
      const shellId = str(info.id) ?? str(payload.id);
      const shell = shellId ? this.shells.get(shellId) : undefined;
      if (!shell?.callId) return;
      const messageId = shell.messageId ?? this.messageIdForCall(sessionId, shell.callId);
      if (!messageId) return;
      const exit = num(payload.exit) ?? num(info.exit);
      const output = str(asObj(payload.output)?.output) ?? str(asObj(info.output)?.output);
      this.upsertPart(projectName, sessionId, messageId, {
        id: shell.callId,
        kind: "tool",
        toolState: "completed",
        status: "completed",
        ...(output !== undefined ? { output: short(output) } : {}),
        metadata: { shellID: shellId, exit, command: shell.command, cwd: shell.cwd, pid: shell.pid },
      });
      return;
    }

    // ---- Steps / message updates ----------------------------------------------------------
    if (type === "session.step.started" || type === "session.step.first-token" || type === "session.step.streamed" || type === "session.step.ended") {
      const messageId = str(payload.assistantMessageID);
      if (!messageId) return;
      this.ensureMessage(projectName, sessionId, messageId, "assistant");
      // A step ending does not end the assistant message or the run: the same message can span
      // several steps. Files touched by the step are surfaced as patch parts (paths only —
      // OpenCode does not provide a diff here, so none is invented).
      if (type === "session.step.ended") {
        for (const file of arr(payload.files)) {
          const filePath = typeof file === "string" ? file : str(asObj(file)?.path);
          if (!filePath) continue;
          this.upsertPart(projectName, sessionId, messageId, {
            id: `${messageId}:patch:${filePath}`,
            kind: "patch",
            text: filePath,
            status: "completed",
          });
        }
      }
      return;
    }
    if (type === "session.message.content.updated") {
      const messageId = str(payload.messageID);
      if (!messageId) return;
      const message = mapMessageInfo(
        { id: messageId, type: "assistant", sessionID: sessionId, content: payload.content, time: { created: this.messages.get(messageId)?.createdAt } },
        { sessionId, onUnhandled: (kind) => this.logUnhandled(kind, sessionId) },
      );
      if (!message) return;
      const stored = this.messages.get(messageId);
      if (stored?.status === "streaming") message.status = "streaming";
      // The content update is the whole projection of this message: resync the side part map so a
      // later history merge cannot overlay older streamed parts over this newer content.
      for (const key of [...this.parts.keys()]) {
        const part = this.parts.get(key);
        if (part?.sessionId === sessionId && part.messageId === messageId) this.parts.delete(key);
      }
      for (const part of message.parts) {
        this.parts.set(this.partKey(projectName, sessionId, part.id), { ...part, sessionId, messageId });
      }
      this.updateMessage(projectName, message);
      return;
    }

    // ---- Permissions ----------------------------------------------------------------------
    if (type === "permission.asked") {
      const request: ChatV2PermissionRequest = {
        id: str(payload.id) ?? str(obj.id) ?? "",
        sessionId,
        action: str(payload.action) ?? "permission",
        resources: arr(payload.resources).map(String),
        message: str(payload.message),
        metadata: asObj(payload.metadata) ?? undefined,
      };
      if (!request.id) return;
      const state = this.state(projectName, sessionId);
      if (!state.pendingPermissions.some((item) => item.id === request.id)) state.pendingPermissions.push(request);
      state.status = "needs-input";
      this.emit({ type: "permission", projectName, sessionId, request });
      this.emit({ type: "session", projectName, sessionId, state: this.stateSnapshot(projectName, sessionId) });
      this.syncSubagentStatus(projectName, sessionId);
      return;
    }
    if (type === "permission.replied" || type === "permission.rejected") {
      const requestId = str(payload.requestID) ?? str(payload.id) ?? str(obj.id);
      if (!requestId) return;
      this.resolvePermission(projectName, sessionId, requestId);
      return;
    }

    // ---- Forms / questions ----------------------------------------------------------------
    if (type === "form.created") {
      const form = asObj(payload.form) ?? payload;
      const request: ChatV2QuestionRequest = {
        id: str(form.id) ?? "",
        sessionID: sessionId,
        title: str(form.title) ?? "Question",
        fields: form.fields,
        metadata: asObj(form.metadata) ?? undefined,
      };
      if (!request.id) return;
      const state = this.state(projectName, sessionId);
      if (!state.pendingQuestions.some((item) => item.id === request.id)) state.pendingQuestions.push(request);
      state.status = "needs-input";
      this.emit({ type: "question", projectName, sessionId, request });
      this.emit({ type: "session", projectName, sessionId, state: this.stateSnapshot(projectName, sessionId) });
      this.syncSubagentStatus(projectName, sessionId);
      return;
    }
    if (type === "form.replied" || type === "form.cancelled" || type === "form.canceled") {
      const form = asObj(payload.form) ?? payload;
      const questionId = str(form.id) ?? str(payload.id);
      if (questionId) this.resolveQuestion(projectName, sessionId, questionId);
      return;
    }

    // ---- Compaction -----------------------------------------------------------------------
    if (type === "session.compaction.started" || type === "session.compaction.ended" || type === "session.compaction.failed") {
      const messageId = str(payload.inputID) ?? str(payload.assistantMessageID);
      if (!messageId) return;
      this.ensureMessage(projectName, sessionId, messageId, "assistant");
      const text = type === "session.compaction.started" ? "Compacting conversation…"
        : type === "session.compaction.failed" ? `Compaction failed${str(payload.error) ? `: ${str(payload.error)}` : ""}`
          : "Conversation compacted";
      this.upsertPart(projectName, sessionId, messageId, {
        id: `${messageId}:compaction`,
        kind: "status",
        text,
        status: type === "session.compaction.started" ? "running" : type === "session.compaction.failed" ? "error" : "completed",
      });
      return;
    }
    if (type === "session.compaction.delta") return;

    // Event types that are deliberately not mirrored into the timeline (control plane only).
    if (type === "session.instructions.updated" || type === "session.usage.updated" || type === "session.viewed"
      || type === "session.synthetic" || type === "session.skill.activated" || type === "session.deleted"
      || type === "session.forked" || type === "session.archived" || type === "session.unarchived"
      || type === "session.moved" || type === "session.agent.selected"
      || type === "session.metadata.updated" || type === "session.permissions" || type === "session.revert.staged"
      || type === "session.revert.cleared" || type === "session.revert.committed" || type === "session.usage.recorded"
      || type === "session.inbox.delivery.changed") {
      return;
    }

    this.logUnhandled(`event.${type}`, sessionId);
  }

  // ---------------------------------------------------------------------------------------
  // Resolution helpers shared by live events and IPC replies
  // ---------------------------------------------------------------------------------------

  resolvePermission(projectName: string, sessionId: string, requestId: string) {
    const state = this.state(projectName, sessionId);
    state.pendingPermissions = state.pendingPermissions.filter((item) => item.id !== requestId);
    if (!state.pendingPermissions.length && !state.pendingQuestions.length && state.status === "needs-input") {
      state.status = "running";
    }
    this.emit({ type: "permission-resolved", projectName, sessionId, requestId });
    this.emit({ type: "session", projectName, sessionId, state: this.stateSnapshot(projectName, sessionId) });
    this.syncSubagentStatus(projectName, sessionId);
  }

  resolveQuestion(projectName: string, sessionId: string, questionId: string) {
    const state = this.state(projectName, sessionId);
    state.pendingQuestions = state.pendingQuestions.filter((item) => item.id !== questionId);
    if (!state.pendingPermissions.length && !state.pendingQuestions.length && state.status === "needs-input") {
      state.status = "running";
    }
    this.emit({ type: "question-resolved", projectName, sessionId, requestId: questionId });
    this.emit({ type: "session", projectName, sessionId, state: this.stateSnapshot(projectName, sessionId) });
    this.syncSubagentStatus(projectName, sessionId);
  }

  replacePendingQuestions(projectName: string, sessionId: string, questions: ChatV2QuestionRequest[]) {
    this.state(projectName, sessionId).pendingQuestions = questions;
  }

  replacePendingPermissions(projectName: string, sessionId: string, permissions: ChatV2PermissionRequest[]) {
    this.state(projectName, sessionId).pendingPermissions = permissions;
  }

  markConnectionLost(projectName: string, sessionId: string, reason: string) {
    const state = this.state(projectName, sessionId);
    state.status = "stale";
    state.error = reason;
    this.emit({ type: "session", projectName, sessionId, state: this.stateSnapshot(projectName, sessionId) });
  }

  /** Forget per-session bookkeeping when a session is closed/reset. */
  resetSession(projectName: string, sessionId: string) {
    const sessionKey = this.sessionKey(projectName, sessionId);
    const ownedSessions = this.descendantSessionIds(projectName, sessionId);
    for (const [key, job] of [...this.backgroundJobs]) {
      if (key.startsWith(`${projectName}::`) && ownedSessions.has(job.sessionId)) this.backgroundJobs.delete(key);
    }
    for (const [key, part] of this.parts) if (key.startsWith(`${sessionKey}::`)) this.parts.delete(key);
    for (const [key, message] of this.messages) if (message.sessionId === sessionId) this.messages.delete(key);
    for (const [key, message] of this.localEcho) if (message.sessionId === sessionId) this.localEcho.delete(key);
    for (const childId of this.subagentChildren.get(sessionKey) ?? []) {
      this.subagents.delete(this.sessionKey(projectName, childId));
      this.subagentChildren.delete(this.sessionKey(projectName, childId));
    }
    this.subagentChildren.delete(sessionKey);
    const self = this.subagents.get(sessionKey);
    if (self) {
      this.subagentChildren.get(this.sessionKey(projectName, self.parentSessionId))?.delete(sessionId);
      this.subagents.delete(sessionKey);
    }
    this.executing.delete(sessionKey);
    this.turnStarts.delete(sessionKey);
    this.states.delete(sessionKey);
  }
}
