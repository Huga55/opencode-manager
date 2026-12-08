import type { ChatV2Message, ChatV2Part } from "../src/types";
import type { SyncActivity, SyncBlock, SyncSnapshot } from "./sync";

/**
 * Adapter from the normalized Chat v2 store to the existing mobile sync protocol.
 *
 * The phone protocol predates Chat v2 and only understands: role/content/status/startedAt/
 * durationMs plus a flat `activities` list. We therefore keep the wire protocol unchanged:
 * text parts become `content`, technical parts become `activities` (same ids as OpenCode parts),
 * and message status is mapped to the four states the phone knows. No synthetic messages are
 * created here; filtering only drops rows that would render as empty.
 */

export type SyncMessage = SyncSnapshot["projects"][number]["sessions"][number]["messages"][number];

const TECHNICAL_KINDS = new Set<ChatV2Part["kind"]>(["tool", "reasoning", "patch", "status"]);

function truncate(value: string | undefined, max = 2000): string | undefined {
  if (!value) return undefined;
  return value.length > max ? `${value.slice(0, max)}…` : value;
}

export function v2PartToSyncActivity(part: ChatV2Part): SyncActivity | undefined {
  if (!TECHNICAL_KINDS.has(part.kind)) return undefined;
  const title = part.kind === "reasoning"
    ? "Reasoning"
    : part.kind === "patch"
      ? "File change"
      : part.kind === "status"
        ? "Status"
        : (part.toolName ?? "Tool");
  const detail = truncate(part.error ?? part.output ?? part.input ?? part.text);
  const status: SyncActivity["status"] = part.toolState === "error" || part.status === "error"
    ? "error"
    : part.toolState === "running" || part.toolState === "pending" || part.status === "running" || part.status === "pending"
      ? "running"
      : "completed";
  return {
    id: part.id,
    title,
    ...(detail ? { detail } : {}),
    status,
    kind: part.kind as SyncActivity["kind"],
    ...(part.toolName ? { toolName: part.toolName } : {}),
    ...(part.createdAt !== undefined ? { createdAt: part.createdAt } : {}),
    ...(part.updatedAt !== undefined ? { updatedAt: part.updatedAt } : {}),
  };
}

/** Ordered block used by the phone to collapse activity exactly like the desktop feed. */
export function v2PartToSyncBlock(part: ChatV2Part): SyncBlock | undefined {
  const activity = v2PartToSyncActivity(part);
  if (activity) return { type: "activity", ...activity };
  if (part.kind === "text") {
    return part.text ? { type: "text", id: part.id, text: part.text, ...(part.createdAt ? { createdAt: part.createdAt } : {}) } : undefined;
  }
  if (part.kind === "error") {
    const text = part.error ?? part.text;
    return text ? { type: "error", id: part.id, text, ...(part.createdAt ? { createdAt: part.createdAt } : {}) } : undefined;
  }
  if (part.kind === "file" && part.text) {
    return { type: "text", id: part.id, text: `[file] ${part.text}`, ...(part.createdAt ? { createdAt: part.createdAt } : {}) };
  }
  return undefined;
}

export function v2MessageToSync(message: ChatV2Message): SyncMessage | undefined {
  const texts = message.parts.filter((part) => part.kind === "text").map((part) => part.text ?? "").filter(Boolean);
  const blocks = message.parts.map(v2PartToSyncBlock).filter((block): block is SyncBlock => Boolean(block));
  if (message.role === "user") {
    const files = message.parts.filter((part) => part.kind === "file").map((part) => part.text).filter(Boolean);
    const content = [...texts, ...files.map((file) => `[file] ${file}`)].join("\n");
    return {
      id: message.id,
      role: "user",
      content,
      status: "completed",
      ...(blocks.length ? { blocks } : {}),
      ...(message.createdAt ? { startedAt: message.createdAt } : {}),
    };
  }
  const content = texts.join("\n");
  const activities = message.parts.map(v2PartToSyncActivity).filter((activity): activity is SyncActivity => Boolean(activity));
  if (!content && !activities.length) return undefined;
  const hasRunningActivity = activities.some((activity) => activity.status === "running");
  const status: SyncMessage["status"] = message.status === "error"
    ? "error"
    : message.status === "cancelled"
      ? "cancelled"
      : message.status === "completed"
        ? "completed"
        : message.status === "streaming" || message.status === "pending" || hasRunningActivity
          ? "running"
          : "completed";
  const durationMs = message.createdAt !== undefined && message.updatedAt !== undefined
    ? Math.max(0, message.updatedAt - message.createdAt)
    : undefined;
  return {
    id: message.id,
    role: "assistant",
    content,
    status,
    ...(message.createdAt ? { startedAt: message.createdAt } : {}),
    ...(durationMs !== undefined ? { durationMs } : {}),
    ...(activities.length ? { activities } : {}),
    ...(blocks.length ? { blocks } : {}),
  };
}

/** Map the last N normalized messages to the phone snapshot format, preserving order. */
export function mapV2MessagesToSync(messages: ChatV2Message[], limit = 100): SyncMessage[] {
  const mapped: SyncMessage[] = [];
  for (const message of messages) {
    const item = v2MessageToSync(message);
    if (item) mapped.push(item);
  }
  return mapped.slice(-limit);
}

/** Run status for the phone: only the four states its UI understands. */
export function v2RunStatusToSync(status: string): "running" | "completed" | "error" | "cancelled" {
  if (status === "completed") return "completed";
  if (status === "failed") return "error";
  if (status === "cancelled") return "cancelled";
  return "running";
}

export type V2SyncPartEvent = {
  /** OpenCode message id: the phone must bind text/activity to THIS message, not the last one. */
  messageId: string;
  /** OpenCode part id: lets the phone update the matching block inside the message. */
  partId: string;
  createdAt?: number;
  text?: string;
  activity?: SyncActivity;
};

/**
 * Routes live parts to sync events. Text is sent as a delta of the accumulated part value (the
 * phone protocol appends text), and every event carries the OpenCode message id so a streaming
 * message boundary can never be mistaken for the previous assistant message.
 */
export class V2PartRouter {
  private sent = new Map<string, number>();

  route(part: ChatV2Part): V2SyncPartEvent | undefined {
    if (part.kind === "text") {
      const text = part.text ?? "";
      const sent = this.sent.get(part.id) ?? 0;
      if (text.length <= sent) return undefined;
      // A completed text part seen for the first time was almost certainly restored from a
      // snapshot (e.g. after a reconnect) — sending it as a delta would duplicate it. The
      // authoritative snapshot already carries it; the next terminal snapshot reconciles.
      if (sent === 0 && part.status === "completed") {
        this.sent.set(part.id, text.length);
        return undefined;
      }
      this.sent.set(part.id, text.length);
      return {
        messageId: part.messageId,
        partId: part.id,
        ...(part.createdAt !== undefined ? { createdAt: part.createdAt } : {}),
        text: text.slice(sent),
      };
    }
    const activity = v2PartToSyncActivity(part);
    return activity ? { messageId: part.messageId, partId: part.id, activity } : undefined;
  }
}
