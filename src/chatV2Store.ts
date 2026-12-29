import type {
  ChatV2BackgroundJob,
  ChatV2ContextUsage,
  ChatV2Event,
  ChatV2Message,
  ChatV2Part,
  ChatV2SessionState,
  ChatV2SessionUsage,
  ChatV2Snapshot,
  ChatV2Subagent,
} from "./types";
import { mergeMessageParts, preferredMessageStatus } from "./partMerge";
import { mergeTaskUsageLists, usageTotalTokens } from "./usage";

/**
 * Chat v2 renderer store.
 *
 * The renderer never talks to OpenCode directly: main process emits normalized `ChatV2Event`s
 * and this reducer is the only place that turns them into UI state. Keeping it pure makes the
 * ordering/dedup behaviour unit-testable without Electron.
 */

export function v2Key(projectName: string, sessionId: string): string {
  return `${projectName}::${sessionId}`;
}

export function emptySessionState(sessionId: string): ChatV2SessionState {
  return { sessionId, status: "idle", subagents: [], backgroundJobs: [], pendingPermissions: [], pendingQuestions: [] };
}

function mergeBackgroundJobs(current?: ChatV2BackgroundJob[], incoming?: ChatV2BackgroundJob[]): ChatV2BackgroundJob[] | undefined {
  if (!incoming) return current;
  if (!current?.length) return incoming;
  const byId = new Map<string, ChatV2BackgroundJob>();
  for (const item of current) byId.set(item.id, item);
  // Authoritative server/live entries win, but keep a live job the incoming snapshot missed.
  for (const item of incoming) byId.set(item.id, item);
  return [...byId.values()].sort((left, right) =>
    (left.startedAt ?? 0) - (right.startedAt ?? 0) || left.id.localeCompare(right.id));
}

function mergeSubagents(current?: ChatV2Subagent[], incoming?: ChatV2Subagent[]): ChatV2Subagent[] | undefined {
  if (!incoming) return current;
  if (!current?.length) return incoming;
  const byId = new Map<string, ChatV2Subagent>();
  for (const item of current) byId.set(item.sessionId, item);
  // Authoritative server/live entries win, but keep a live subagent the incoming snapshot missed.
  for (const item of incoming) byId.set(item.sessionId, item);
  return [...byId.values()].sort((left, right) => (left.startedAt ?? 0) - (right.startedAt ?? 0) || left.sessionId.localeCompare(right.sessionId));
}

export function emptySnapshot(projectName: string, sessionId: string): ChatV2Snapshot {
  return { projectName, sessionId, messages: [], state: emptySessionState(sessionId) };
}

export type ContextUsageLevel = "low" | "good" | "warn" | "danger";

/** 0–<30% pale green, 30–<60% bright green, 60–<80% yellow, >=80% red. */
export function contextUsageLevel(percent: number): ContextUsageLevel {
  if (!Number.isFinite(percent)) return "low";
  if (percent >= 80) return "danger";
  if (percent >= 60) return "warn";
  if (percent >= 30) return "good";
  return "low";
}

export type CompactReminderLevel = "warning" | "urgent";

/** Absolute token thresholds catch huge-window models before a percentage looks scary. */
export const COMPACT_WARNING_TOKENS = 100_000;
export const COMPACT_URGENT_TOKENS = 200_000;
/** Percentage bands only apply after a meaningful absolute size. */
export const COMPACT_PERCENT_MIN_TOKENS = 20_000;
export const COMPACT_WARNING_PERCENT = 45;
export const COMPACT_URGENT_PERCENT = 75;

/** Context size at which the compact button starts hinting or turns red. */
export function compactReminderLevel(usage?: Pick<ChatV2ContextUsage, "used" | "limit"> | null): CompactReminderLevel | undefined {
  if (!usage || !Number.isFinite(usage.used) || !Number.isFinite(usage.limit) || usage.limit <= 0 || usage.used <= 0) return undefined;
  const percent = (usage.used / usage.limit) * 100;
  if (usage.used >= COMPACT_URGENT_TOKENS || (usage.used >= COMPACT_PERCENT_MIN_TOKENS && percent >= COMPACT_URGENT_PERCENT)) return "urgent";
  if (usage.used >= COMPACT_WARNING_TOKENS || (usage.used >= COMPACT_PERCENT_MIN_TOKENS && percent >= COMPACT_WARNING_PERCENT)) return "warning";
  return undefined;
}

/** Rough serialized-history thresholds used by the toolbar badge (not exact token counts). */
export const SESSION_WEIGHT_WARN_BYTES = 2 * 1024 * 1024;
export const SESSION_WEIGHT_DANGER_BYTES = 8 * 1024 * 1024;
export const SESSION_WEIGHT_WARN_MESSAGES = 150;
export const SESSION_WEIGHT_DANGER_MESSAGES = 350;

export type SessionWeightLevel = "ok" | "warn" | "danger";
export type SessionWeight = {
  messages: number;
  bytes: number;
  level: SessionWeightLevel;
};

// Messages are mostly immutable between store updates (only the streaming message gets a new
// object), so serializing each message once keeps the badge cheap even for multi-megabyte chats.
const messageWeights = new WeakMap<ChatV2Message, number>();

function messageWeight(message: ChatV2Message): number {
  const cached = messageWeights.get(message);
  if (cached !== undefined) return cached;
  let size = 0;
  try { size = JSON.stringify(message).length; } catch { size = 0; }
  messageWeights.set(message, size);
  return size;
}

/**
 * Estimate how heavy a session's loaded transcript is. The toolbar badge turns yellow/red so
 * large histories are visible before they hurt context windows or constrained SBX sandboxes.
 */
export function sessionWeight(messages: ChatV2Message[]): SessionWeight {
  let bytes = 0;
  for (const message of messages) bytes += messageWeight(message);
  const count = messages.length;
  const level: SessionWeightLevel = count >= SESSION_WEIGHT_DANGER_MESSAGES || bytes >= SESSION_WEIGHT_DANGER_BYTES
    ? "danger"
    : count >= SESSION_WEIGHT_WARN_MESSAGES || bytes >= SESSION_WEIGHT_WARN_BYTES
      ? "warn"
      : "ok";
  return { messages: count, bytes, level };
}

function definedFields<T extends object>(value: T): Partial<T> {
  return Object.fromEntries(Object.entries(value).filter(([, field]) => field !== undefined)) as Partial<T>;
}

function upsertPart(parts: ChatV2Part[], part: ChatV2Part): ChatV2Part[] {
  const index = parts.findIndex((item) => item.id === part.id);
  if (index < 0) return [...parts, part];
  const next = [...parts];
  next[index] = { ...next[index], ...definedFields(part) };
  return next;
}

/** Stable chronological order for history/snapshot payloads (live deltas keep insertion order). */
function sortMessages(messages: ChatV2Message[]): ChatV2Message[] {
  return [...messages].sort((a, b) => (a.createdAt ?? 0) - (b.createdAt ?? 0) || a.id.localeCompare(b.id));
}

function upsertMessage(messages: ChatV2Message[], message: ChatV2Message): ChatV2Message[] {
  const index = messages.findIndex((item) => item.id === message.id);
  if (index < 0) return [...messages, message];
  const next = [...messages];
  const existing = next[index];
  next[index] = {
    ...existing,
    ...definedFields(message),
    parts: message.parts && message.parts.length ? message.parts : existing.parts,
  };
  return next;
}

/** Apply one normalized OpenCode event. Pure: returns the same object when nothing changed. */
export function applyV2Event(current: ChatV2Snapshot | undefined, event: ChatV2Event): ChatV2Snapshot {
  const base = current ?? emptySnapshot(event.projectName, event.sessionId);
  switch (event.type) {
    case "snapshot": {
      if (!current) return { ...event.snapshot, messages: sortMessages(event.snapshot.messages) };
      // A cache snapshot or a partial server snapshot may arrive after live SSE events.
      // Never let fewer messages erase a live, already completed answer.
      if (event.source === "cache" || event.snapshot.messages.length < current.messages.length) {
        return mergeV2Snapshot(current, event.snapshot);
      }
      return { ...event.snapshot, messages: sortMessages(event.snapshot.messages) };
    }
    case "session":
      return {
        ...base,
        state: event.state,
        session: {
          id: event.sessionId,
          title: event.state?.title ?? base.session?.title,
          updatedAt: event.state?.updatedAt ?? base.session?.updatedAt,
        },
      };
    case "message-upsert":
      return { ...base, messages: upsertMessage(base.messages, event.message) };
    case "message-remove":
      return { ...base, messages: base.messages.filter((message) => message.id !== event.messageId) };
    case "part-upsert": {
      const messages = [...base.messages];
      let index = messages.findIndex((message) => message.id === event.messageId);
      if (index < 0) {
        // OpenCode emits parts before the message row exists; create a streaming placeholder
        // that the later `message-upsert` fills in (same stable ID, so nothing is duplicated).
        messages.push({ id: event.messageId, sessionId: event.sessionId, role: "assistant", status: "streaming", parts: [] });
        index = messages.length - 1;
      }
      messages[index] = { ...messages[index], parts: upsertPart(messages[index].parts || [], event.part) };
      return { ...base, messages };
    }
    case "permission": {
      const state = base.state;
      const pendingPermissions = state.pendingPermissions.some((item) => item.id === event.request.id)
        ? state.pendingPermissions
        : [...state.pendingPermissions, event.request];
      return { ...base, state: { ...state, status: "needs-input", pendingPermissions } };
    }
    case "permission-resolved": {
      const state = base.state;
      return { ...base, state: { ...state, pendingPermissions: state.pendingPermissions.filter((item) => item.id !== event.requestId) } };
    }
    case "question": {
      const state = base.state;
      const pendingQuestions = state.pendingQuestions.some((item) => item.id === event.request.id)
        ? state.pendingQuestions
        : [...state.pendingQuestions, event.request];
      return { ...base, state: { ...state, status: "needs-input", pendingQuestions } };
    }
    case "question-resolved": {
      const state = base.state;
      return { ...base, state: { ...state, pendingQuestions: state.pendingQuestions.filter((item) => item.id !== event.requestId) } };
    }
    case "error": {
      return { ...base, state: { ...base.state, status: "failed", error: event.error } };
    }
    default:
      return base;
  }
}

/**
 * Merge a REST snapshot into live state.
 *
 * A snapshot request can resolve *after* newer SSE events (slow history fetch while the model
 * streams). Blindly replacing the store with the older snapshot used to leave the UI stuck on a
 * stale status or drop freshly streamed text. When live events arrived while the request was in
 * flight, live messages win and missing ones (e.g. the optimistic user message) are kept.
 */
export function mergeV2Snapshot(current: ChatV2Snapshot | undefined, snapshot: ChatV2Snapshot): ChatV2Snapshot {
  if (!current) return snapshot;

  const messages = snapshot.messages.map((message) => {
    const live = current.messages.find((item) => item.id === message.id);
    if (!live) return message;
    // Monotonic merge: whichever side saw more streamed text (longer prefix-consistent value)
    // wins, and statuses only move forward. A stalled live stream can therefore never truncate a
    // full snapshot answer or revive a finished tool's spinner — and a slow old snapshot cannot
    // shorten a fresher live stream either.
    return {
      ...message,
      ...definedFields(live),
      status: preferredMessageStatus(live.status, message.status),
      createdAt: message.createdAt ?? live.createdAt,
      updatedAt: Math.max(message.updatedAt ?? 0, live.updatedAt ?? 0) || undefined,
      // In the renderer store the live copy is usually ahead of a cache snapshot; on a genuine
      // divergence (rare) keep live. A server snapshot's longer prefix still wins, so a stalled
      // stream cannot truncate it.
      parts: mergeMessageParts(message.parts, live.parts || [], true),
    };
  });
  for (const message of current.messages) {
    if (!messages.some((item) => item.id === message.id)) messages.push(message);
  }

  // Cache snapshots do not contain the turn summary, and an old HTTP snapshot may have been built
  // before live events. Run-status rules:
  //  - `stale` is only a placeholder, never overwritten by either side's stale value;
  //  - a terminal status (completed/failed/cancelled) is never downgraded to running by an older
  //    snapshot, while a newer terminal snapshot clears a stuck live `running`;
  //  - non-terminal pending UI state (permissions/questions) survives from the live side.
  const TERMINAL = new Set(["completed", "failed", "cancelled"]);
  let status = snapshot.state.status;
  if (current.state.status === "stale" && snapshot.state.status !== "stale") status = snapshot.state.status;
  else if (snapshot.state.status === "stale") status = current.state.status;
  else if (TERMINAL.has(current.state.status)) status = current.state.status;
  else if (TERMINAL.has(snapshot.state.status)) status = snapshot.state.status;
  const statusFromCurrent = status === current.state.status;
  const lastTurn = snapshot.state.lastTurn ?? (TERMINAL.has(status) ? current.state.lastTurn : undefined);
  const backgroundJobs = mergeBackgroundJobs(current.state.backgroundJobs, snapshot.state.backgroundJobs);
  if (backgroundJobs?.some((job) => job.status === "running") && status !== "running" && status !== "starting" && status !== "needs-input") {
    status = "waiting";
  }
  const pickUsage = (left?: ChatV2SessionUsage, right?: ChatV2SessionUsage): ChatV2SessionUsage | undefined => {
    if (!left) return right;
    if (!right) return left;
    return usageTotalTokens(right.total) >= usageTotalTokens(left.total) ? right : left;
  };
  const usage = pickUsage(snapshot.state.usage, current.state.usage);
  const tasks = mergeTaskUsageLists(current.state.tasks, snapshot.state.tasks);
  return {
    ...snapshot,
    messages: sortMessages(messages),
    state: {
      ...snapshot.state,
      status,
      error: statusFromCurrent ? (current.state.error ?? snapshot.state.error) : (snapshot.state.error ?? current.state.error),
      subagents: mergeSubagents(current.state.subagents, snapshot.state.subagents),
      backgroundJobs,
      ...(usage ? { usage } : {}),
      ...(tasks?.length ? { tasks } : {}),
      pendingPermissions: current.state.pendingPermissions.length ? current.state.pendingPermissions : snapshot.state.pendingPermissions,
      pendingQuestions: current.state.pendingQuestions.length ? current.state.pendingQuestions : snapshot.state.pendingQuestions,
      model: current.state.model ?? snapshot.state.model,
      contextUsage: snapshot.state.contextUsage ?? current.state.contextUsage,
      lastTurn,
    },
    session: snapshot.session ? { ...snapshot.session, ...definedFields({ title: current.session?.title ?? snapshot.session.title, updatedAt: Math.max(current.session?.updatedAt ?? 0, snapshot.session.updatedAt ?? 0) || undefined }) } : current.session,
  };
}
