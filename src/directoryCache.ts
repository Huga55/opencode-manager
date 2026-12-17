/**
 * Cache keys for loaded subdirectories of the project file tree.
 *
 * The key is a JSON tuple so project names and directory paths cannot collide. Refresh code must
 * select entries through these helpers rather than a `${project}::` prefix: the old string prefix
 * never matched the JSON keys, so expanded folders were never reloaded and external file changes
 * stayed invisible until the folder was collapsed and reopened.
 */
export function directoryCacheKey(projectName: string, directoryPath: string): string {
  return JSON.stringify([projectName, directoryPath]);
}

export function directoryCacheEntry(key: string): { projectName: string; directory: string } | undefined {
  try {
    const parsed: unknown = JSON.parse(key);
    if (Array.isArray(parsed) && typeof parsed[0] === "string" && typeof parsed[1] === "string") {
      return { projectName: parsed[0], directory: parsed[1] };
    }
  } catch {
    /* not a cache key */
  }
  return undefined;
}

/** Loaded directories belonging to one project, ready to be re-listed on refresh. */
export function directoryCacheEntriesForProject(keys: Iterable<string>, projectName: string): Array<{ key: string; directory: string }> {
  const entries: Array<{ key: string; directory: string }> = [];
  for (const key of keys) {
    const entry = directoryCacheEntry(key);
    if (entry?.projectName === projectName) entries.push({ key, directory: entry.directory });
  }
  return entries;
}
