import test from "node:test";
import assert from "node:assert/strict";
import {
  directoryCacheEntriesForProject,
  directoryCacheEntry,
  directoryCacheKey,
} from "../../src/directoryCache";

test("directory cache keys round-trip project and nested directory paths", () => {
  const key = directoryCacheKey("video-creator-reels", "src/components");
  assert.deepEqual(directoryCacheEntry(key), {
    projectName: "video-creator-reels",
    directory: "src/components",
  });
});

test("refresh selects loaded directories of the selected project", () => {
  const keys = [
    directoryCacheKey("demo", "src"),
    directoryCacheKey("demo", "src/ui"),
    directoryCacheKey("demo-2", "src"),
    "not-a-cache-key",
  ];
  // Regression: refresh used to filter keys with `${project}::`, which never matched the JSON
  // cache keys, so expanded folders were never re-listed and external changes stayed invisible.
  assert.deepEqual(directoryCacheEntriesForProject(keys, "demo"), [
    { key: directoryCacheKey("demo", "src"), directory: "src" },
    { key: directoryCacheKey("demo", "src/ui"), directory: "src/ui" },
  ]);
});

test("directory cache keys survive special characters without colliding", () => {
  const first = directoryCacheKey("a::b", "c");
  const second = directoryCacheKey("a", "b::c");
  assert.notEqual(first, second);
  assert.deepEqual(directoryCacheEntry(first), { projectName: "a::b", directory: "c" });
  assert.deepEqual(directoryCacheEntry(second), { projectName: "a", directory: "b::c" });
});
