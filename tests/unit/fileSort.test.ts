import test from "node:test";
import assert from "node:assert/strict";
import { compareFileEntries, sortFileEntries } from "../../src/fileSort";

const names = (entries: Array<{ name: string; directory: boolean }>) => entries.map((entry) => entry.name);

test("file sorting keeps numeric suffixes in natural order", () => {
  const entries = ["1_10", "1_2", "1_1", "1", "1_1_2", "1_1_1"].map((name) => ({ name, directory: false }));
  assert.deepEqual(names(sortFileEntries(entries)), [
    "1",
    "1_1",
    "1_1_1",
    "1_1_2",
    "1_2",
    "1_10",
  ]);
});

test("file sorting runs numbers numerically across separators and extensions", () => {
  const entries = ["file10", "file2", "1_2.md", "1_1.md", "1_2", "1_1", "1_10.md", "1_10"].map((name) => ({ name, directory: false }));
  assert.deepEqual(names(sortFileEntries(entries)), [
    "1_1",
    "1_1.md",
    "1_2",
    "1_2.md",
    "1_10",
    "1_10.md",
    "file2",
    "file10",
  ]);
});

test("file sorting places folders above files without mutating the input", () => {
  const entries = [
    { name: "10_file.txt", directory: false },
    { name: "2_folder", directory: true },
    { name: "1_folder", directory: true },
    { name: "2_file.txt", directory: false },
  ];
  const sorted = sortFileEntries(entries);
  assert.deepEqual(names(sorted), ["1_folder", "2_folder", "2_file.txt", "10_file.txt"]);
  assert.deepEqual(names(entries), ["10_file.txt", "2_folder", "1_folder", "2_file.txt"]);
});

test("file sorting is case-insensitive and deterministic for equal names", () => {
  assert.equal(compareFileEntries({ name: "Alpha", directory: false }, { name: "alpha", directory: false }), compareFileEntries({ name: "Alpha", directory: false }, { name: "alpha", directory: false }));
  assert.ok(compareFileEntries({ name: "alpha", directory: false }, { name: "beta", directory: false }) < 0);
  assert.ok(compareFileEntries({ name: "folder", directory: true }, { name: "file", directory: false }) < 0);
});
