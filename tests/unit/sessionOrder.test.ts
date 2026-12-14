import test from "node:test";
import assert from "node:assert/strict";
import { mergeSessionUpdatedAt, sortSessionsByActivity } from "../../src/sessionOrder";

test("sessions are ordered by newest activity first", () => {
  const sessions = [
    { id: "ses_old", updatedAt: 100 },
    { id: "ses_new", updatedAt: 300 },
    { id: "ses_mid", updatedAt: 200 },
  ];
  assert.deepEqual(sortSessionsByActivity(sessions).map((session) => session.id), ["ses_new", "ses_mid", "ses_old"]);
  // Input is not mutated.
  assert.deepEqual(sessions.map((session) => session.id), ["ses_old", "ses_new", "ses_mid"]);
});

test("equal timestamps keep a stable order instead of swapping", () => {
  const sessions = [
    { id: "ses_b", updatedAt: 500 },
    { id: "ses_a", updatedAt: 500 },
  ];
  assert.deepEqual(sortSessionsByActivity(sessions).map((session) => session.id), ["ses_a", "ses_b"]);
});

test("updatedAt never moves backwards when a refresh carries an older server timestamp", () => {
  // Local activity bumped to Date.now() = 1000; the server snapshot reports 900.
  const merged = mergeSessionUpdatedAt(1000, 900);
  assert.equal(merged, 1000, "a refreshed session must not drop below an already newer stamp");
  // A real newer server timestamp still wins.
  assert.equal(mergeSessionUpdatedAt(1000, 1500), 1500);
  // Missing values fall back to the known one.
  assert.equal(mergeSessionUpdatedAt(1000, undefined), 1000);
  assert.equal(mergeSessionUpdatedAt(undefined, 900), 900);
});

test("a refresh cannot make a session jump above newest and fall back", () => {
  const before = [
    { id: "ses_newest", updatedAt: 2000 },
    { id: "ses_refreshed", updatedAt: 1000 },
  ];
  const after = before.map((session) => session.id === "ses_refreshed"
    ? { ...session, updatedAt: mergeSessionUpdatedAt(session.updatedAt, 900) ?? session.updatedAt }
    : session);
  assert.deepEqual(sortSessionsByActivity(after).map((session) => session.id), ["ses_newest", "ses_refreshed"]);
});
