import type { Session } from "./types";

/**
 * Sidebar session order: most recently active first. Ties fall back to the id so the order is
 * stable across re-renders and two sessions updated in the same millisecond cannot swap places.
 */
export function sortSessionsByActivity<T extends Pick<Session, "id" | "updatedAt">>(sessions: T[]): T[] {
  return [...sessions].sort((left, right) => (right.updatedAt ?? 0) - (left.updatedAt ?? 0) || left.id.localeCompare(right.id));
}

/**
 * `updatedAt` drives the sidebar order and must never move backwards. A local activity bump is
 * `Date.now()` (prompt sent, run finished), while an OpenCode snapshot carries the server's
 * `time.updated`, which can be a moment earlier. Applying the server value verbatim made a
 * refreshed session jump above the newest one and then fall back down again.
 */
export function mergeSessionUpdatedAt(current: number | undefined, incoming: number | undefined): number | undefined {
  if (incoming === undefined) return current;
  if (current === undefined) return incoming;
  return Math.max(current, incoming);
}
