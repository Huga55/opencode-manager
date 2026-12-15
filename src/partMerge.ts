import type { ChatV2Message, ChatV2MessageStatus, ChatV2Part } from "./types";

/**
 * Monotonic merge helpers shared by the server-side accumulator (history snapshot + live SSE)
 * and the renderer store (HTTP snapshot merge).
 *
 * Streamed text is append-only, so the longer of two values that share a prefix is always the
 * newer one. A snapshot (history / resolved HTTP response) wins when the two diverged. Statuses
 * only move forward (pending < streaming/running < completed < error/cancelled), so a stale live
 * value can never downgrade a completed part — this is what used to leave a finished answer
 * truncated with an activity spinner still running after an SSE hiccup.
 */

const MESSAGE_STATUS_RANK: Record<ChatV2MessageStatus, number> = {
  pending: 0,
  streaming: 1,
  completed: 2,
  error: 3,
  cancelled: 3,
};

export function preferredMessageStatus(
  current: ChatV2MessageStatus | undefined,
  incoming: ChatV2MessageStatus | undefined,
): ChatV2MessageStatus | undefined {
  if (!current) return incoming;
  if (!incoming) return current;
  return MESSAGE_STATUS_RANK[incoming] >= MESSAGE_STATUS_RANK[current] ? incoming : current;
}

const PART_STATUS_RANK: Record<string, number> = {
  pending: 0,
  streaming: 1,
  running: 1,
  completed: 2,
  exited: 2,
  error: 3,
  failed: 3,
  cancelled: 3,
};

function statusRank(status: string | undefined): number {
  if (!status) return -1;
  return PART_STATUS_RANK[status] ?? 0;
}

/** Pick the newer of two append-only strings; divergence prefers `authoritative` by default. */
export function pickPartText(
  authoritative: string | undefined,
  live: string | undefined,
  preferLiveOnDivergence = false,
): string | undefined {
  if (!authoritative) return live;
  if (!live) return authoritative;
  if (authoritative === live) return authoritative;
  if (live.startsWith(authoritative)) return live;
  if (authoritative.startsWith(live)) return authoritative;
  return preferLiveOnDivergence ? live : authoritative;
}

/**
 * Merge one persisted/snapshot part with a live/current part.
 *
 * `authoritative` is the snapshot side (server history or resolved HTTP response), `live` is the
 * streamed/current state. Text fields take the newer prefix-consistent value; statuses take the
 * most advanced value; divergence falls back to the authoritative snapshot.
 */
export function mergePart(authoritative: ChatV2Part, live: ChatV2Part, preferLiveOnDivergence = false): ChatV2Part {
  const authoritativeStatus = statusRank(authoritative.status) >= statusRank(live.status) ? authoritative : live;
  const authoritativeTool = statusRank(authoritative.toolState) >= statusRank(live.toolState) ? authoritative : live;
  const errorSource = statusRank(authoritative.status) >= statusRank(live.status) ? authoritative : live;
  return {
    ...live,
    ...authoritative,
    id: authoritative.id,
    messageId: authoritative.messageId,
    sessionId: authoritative.sessionId,
    kind: authoritative.kind ?? live.kind,
    text: pickPartText(authoritative.text, live.text, preferLiveOnDivergence),
    input: pickPartText(authoritative.input, live.input, preferLiveOnDivergence),
    output: pickPartText(authoritative.output, live.output, preferLiveOnDivergence),
    toolName: authoritative.toolName ?? live.toolName,
    status: authoritativeStatus.status,
    toolState: authoritativeTool.toolState,
    error: errorSource.error ?? authoritative.error ?? live.error,
    metadata: authoritative.metadata ?? live.metadata,
    createdAt: authoritative.createdAt ?? live.createdAt,
    updatedAt: Math.max(authoritative.updatedAt ?? 0, live.updatedAt ?? 0) || undefined,
  };
}

/** Merge the parts arrays of a message, keeping order and appending live-only parts. */
export function mergeMessageParts(
  authoritativeParts: ChatV2Part[],
  liveParts: ChatV2Part[],
  preferLiveOnDivergence = false,
): ChatV2Part[] {
  const parts = authoritativeParts.map((part) => ({ ...part }));
  for (const live of liveParts) {
    const index = parts.findIndex((item) => item.id === live.id);
    if (index < 0) parts.push({ ...live });
    else parts[index] = mergePart(parts[index], live, preferLiveOnDivergence);
  }
  return parts;
}

/** Merge a message row field-wise without letting stale live statuses regress the snapshot. */
export function mergeMessageRow(authoritative: ChatV2Message, live: ChatV2Message): ChatV2Message {
  return {
    ...live,
    ...authoritative,
    status: preferredMessageStatus(live.status, authoritative.status),
    createdAt: authoritative.createdAt ?? live.createdAt,
    updatedAt: Math.max(authoritative.updatedAt ?? 0, live.updatedAt ?? 0) || undefined,
    parts: mergeMessageParts(authoritative.parts ?? [], live.parts ?? []),
  };
}
