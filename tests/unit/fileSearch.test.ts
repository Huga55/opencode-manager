import test from "node:test";
import assert from "node:assert/strict";
import { findFileSearchMatches, stepFileSearchMatch } from "../../src/fileSearch";

test("file search finds case-insensitive matches with original offsets", () => {
  const content = "One two one\nONE two";
  assert.deepEqual(findFileSearchMatches(content, "one"), [
    { start: 0, end: 3 },
    { start: 8, end: 11 },
    { start: 12, end: 15 },
  ]);
});

test("file search escapes regex characters and supports non-overlapping matches", () => {
  assert.deepEqual(findFileSearchMatches("price a.b [x] c++ $5 a.b", "a.b"), [
    { start: 6, end: 9 },
    { start: 21, end: 24 },
  ]);
  assert.deepEqual(findFileSearchMatches("aaaa", "aa"), [
    { start: 0, end: 2 },
    { start: 2, end: 4 },
  ]);
});

test("file search ignores empty input and wraps navigation", () => {
  assert.deepEqual(findFileSearchMatches("content", ""), []);
  assert.deepEqual(findFileSearchMatches("", "query"), []);
  assert.equal(stepFileSearchMatch(0, 1, 3), 1);
  assert.equal(stepFileSearchMatch(2, 1, 3), 0);
  assert.equal(stepFileSearchMatch(0, -1, 3), 2);
  assert.equal(stepFileSearchMatch(0, 1, 0), 0);
});
