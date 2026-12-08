import test from "node:test";
import assert from "node:assert/strict";
import { reconcilePending } from "../../electron/chatv2-interactions";

type Item = { id: string };

test("a single empty fetch does not hide a visible question", () => {
  const current: Item[] = [{ id: "q1" }];
  const first = reconcilePending(current, [], 0);
  assert.deepEqual(first.items, current);
  assert.equal(first.emptyStreak, 1);

  // A second authoritative empty response confirms the question is really gone.
  const second = reconcilePending(first.items, [], first.emptyStreak);
  assert.deepEqual(second.items, []);
  assert.equal(second.emptyStreak, 0);
});

test("a non-empty authoritative list replaces the pending cards immediately", () => {
  const current: Item[] = [{ id: "q1" }];
  const fetched: Item[] = [{ id: "q2" }, { id: "q3" }];
  const result = reconcilePending(current, fetched, 1);
  assert.deepEqual(result.items, fetched);
  assert.equal(result.emptyStreak, 0);
});

test("a failed fetch (undefined) never clears the card", () => {
  const current: Item[] = [{ id: "q1" }];
  const result = reconcilePending(current, undefined, 5);
  assert.deepEqual(result.items, current);
  assert.equal(result.emptyStreak, 5);
});

test("an empty result with nothing pending stays empty", () => {
  const result = reconcilePending([], [], 0);
  assert.deepEqual(result.items, []);
  assert.equal(result.emptyStreak, 0);
});

test("the clearing threshold is configurable", () => {
  const current: Item[] = [{ id: "p1" }];
  const first = reconcilePending(current, [], 0, 3);
  assert.deepEqual(first.items, current);
  const second = reconcilePending(first.items, [], first.emptyStreak, 3);
  assert.deepEqual(second.items, current);
  const third = reconcilePending(second.items, [], second.emptyStreak, 3);
  assert.deepEqual(third.items, []);
});
