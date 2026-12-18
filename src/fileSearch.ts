export type FileSearchMatch = { start: number; end: number };

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** Case-insensitive, non-overlapping matches with offsets into the original file content. */
export function findFileSearchMatches(content: string, query: string): FileSearchMatch[] {
  if (!content || !query) return [];
  const matcher = new RegExp(escapeRegExp(query), "gi");
  const matches: FileSearchMatch[] = [];
  for (let match = matcher.exec(content); match; match = matcher.exec(content)) {
    if (!match[0].length) {
      matcher.lastIndex += 1;
      continue;
    }
    matches.push({ start: match.index, end: match.index + match[0].length });
  }
  return matches;
}

/** Move through matches with wrap-around; `delta` is +1 for next and -1 for previous. */
export function stepFileSearchMatch(current: number, delta: number, total: number): number {
  if (total <= 0) return 0;
  const normalized = ((current % total) + total) % total;
  return (normalized + (delta % total) + total) % total;
}
