import type {
  ChatV2Event,
  ChatV2Message,
  ChatV2Part,
  ChatV2SessionState,
  ChatV2Snapshot,
} from "./types";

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
  return { sessionId, status: "idle", pendingPermissions: [], pendingQuestions: [] };
}

export function emptySnapshot(projectName: string, sessionId: string): ChatV2Snapshot {
  return { projectName, sessionId, messages: [], state: emptySessionState(sessionId) };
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
    const parts = [...message.parts];
    for (const part of live.parts || []) {
      const index = parts.findIndex((item) => item.id === part.id);
      if (index < 0) parts.push(part);
      else parts[index] = { ...parts[index], ...definedFields(part) };
    }
    return { ...message, ...definedFields(live), parts };
  });
  for (const message of current.messages) {
    if (!messages.some((item) => item.id === message.id)) messages.push(message);
  }

  // Cache snapshots do not contain the turn summary. A snapshot arriving after live completion
  // must not erase the "Agent time" line that the live event already established.
  // `stale` is a placeholder ("refreshing…"), never a live run state: an authoritative snapshot
  // must be able to clear it even when it carries fewer messages (e.g. a session that had to be
  // recreated in OpenCode, where the local history stays on screen).
  const active = liveHasActivity(current) && current.state.status !== "stale";
  const currentRunActive = current.state.status === "running" || current.state.status === "starting" || current.state.status === "waiting";
  const lastTurn = snapshot.state.lastTurn ?? (currentRunActive ? undefined : current.state.lastTurn);
  const baseState = active
    ? { ...snapshot.state, status: current.state.status, error: current.state.error, pendingPermissions: current.state.pendingPermissions, pendingQuestions: current.state.pendingQuestions, model: current.state.model ?? snapshot.state.model }
    : snapshot.state;
  return {
    ...snapshot,
    messages: sortMessages(messages),
    // Live events are newer than a HTTP snapshot that may have been built before they were
    // applied. Once live state has real content (or a non-idle status), it owns the run status;
    // the snapshot only fills in session metadata. This is what stops a slow history fetch from
    // resurrecting "running" after the turn already completed.
    state: { ...baseState, lastTurn },
    session: snapshot.session ? { ...snapshot.session, ...definedFields({ title: current.session?.title ?? snapshot.session.title, updatedAt: Math.max(current.session?.updatedAt ?? 0, snapshot.session.updatedAt ?? 0) || undefined }) } : current.session,
  };
}

function liveHasActivity(snapshot: ChatV2Snapshot): boolean {
  return snapshot.state.status !== "idle" || snapshot.messages.length > 0;
}
