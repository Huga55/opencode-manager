/**
 * Reconciliation of pending OpenCode questions/permissions.
 *
 * A snapshot re-fetches `/form` and `/permission`. A single successful-but-empty response can be
 * transient (eventual consistency after a reconnect), and clearing the card then makes it
 * "disappear and reappear" when the next event arrives. Keep the visible card until either a
 * terminal event removed it or an authoritative empty response is confirmed twice. A failed fetch
 * (undefined) never clears anything — a network hiccup is not an answer.
 */
export type PendingReconcile<T> = {
  items: T[];
  emptyStreak: number;
};

export function reconcilePending<T extends { id: string }>(
  current: T[],
  fetched: T[] | undefined,
  emptyStreak: number,
  minEmptyBeforeClear = 2,
): PendingReconcile<T> {
  if (fetched === undefined) return { items: current, emptyStreak };
  if (fetched.length > 0) return { items: fetched, emptyStreak: 0 };
  const streak = emptyStreak + 1;
  if (current.length > 0 && streak < minEmptyBeforeClear) return { items: current, emptyStreak: streak };
  return { items: [], emptyStreak: 0 };
}
