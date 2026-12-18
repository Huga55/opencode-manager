export type SortableFileEntry = { name: string; directory: boolean };

/**
 * Filesystem ordering used by both the main process and the renderer: folders first, then a
 * natural, case-insensitive name order so `1_2` sorts before `1_10` and `1_1` stays next to `1`.
 * `localeCompare` without `numeric` treats `1_10` as text and puts it before `1_2`.
 */
const fileNameCollator = new Intl.Collator(undefined, { numeric: true, sensitivity: "base" });

export function compareFileEntries(left: SortableFileEntry, right: SortableFileEntry): number {
  if (left.directory !== right.directory) return left.directory ? -1 : 1;
  const byName = fileNameCollator.compare(left.name, right.name);
  if (byName !== 0) return byName;
  // Stable, locale-independent tie-breaker for names the collator treats as equal (`a` vs `A`).
  return left.name < right.name ? -1 : left.name > right.name ? 1 : 0;
}

export function sortFileEntries<T extends SortableFileEntry>(entries: readonly T[]): T[] {
  return [...entries].sort(compareFileEntries);
}
