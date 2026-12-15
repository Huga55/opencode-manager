import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { ChatV2Manager } from "../../electron/chatv2";
import { applyV2Event, mergeV2Snapshot } from "../../src/chatV2Store";
import type { ChatV2Event, ChatV2Snapshot } from "../../src/types";

/**
 * Full mirror pipeline against a real OpenCode server, without Electron:
 *
 *   OpenCode SSE -> V2EventAdapter -> ChatV2Manager events -> (session id mapping)
 *                -> applyV2Event (the exact reducer App.tsx uses) -> store
 *
 * This is the closest possible check of the reported symptoms in this environment:
 * the user's row must exist in the UI store before the prompt POST resolves, and the run
 * status must reach `completed` without ever going back to `running`.
 */

const PROJECT = "chatv2-pipeline";
const LOCAL_SESSION = "ses_local_pipeline";
const PROMPT = "Reply with exactly the single word PONG. Do not use any tools.";

const which = spawnSync(process.platform === "win32" ? "where" : "sh", process.platform === "win32" ? ["opencode"] : ["-c", "command -v opencode"], { encoding: "utf8" });
const skip = process.env.CHATV2_SKIP_E2E
  ? "CHATV2_SKIP_E2E set"
  : (which.status === 0 && which.stdout.trim() ? false : "opencode CLI is not installed");

function sleep(ms: number) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

test("renderer store: instant user row, no error flash, terminal status stays terminal", { skip, timeout: 300_000 }, async () => {
  const cwd = await mkdtemp(path.join(tmpdir(), "chatv2-pipeline-"));
  const manager = new ChatV2Manager({
    gitBashPath: process.env.SHELL || "/bin/bash",
    log: process.env.CHATV2_E2E_LOG ? (message) => console.log(message) : undefined,
  });

  let store: ChatV2Snapshot | undefined;
  const statusLog: string[] = [];
  let signalDone: (() => void) | undefined;
  const done = new Promise<void>((resolve) => { signalDone = resolve; });

  manager.on("event", (event: ChatV2Event) => {
    const mapped = { ...event, sessionId: LOCAL_SESSION } as ChatV2Event;
    store = applyV2Event(store, mapped);
    if (event.type === "session") statusLog.push(event.state.status);
    if (event.type === "snapshot") statusLog.push(event.snapshot.state.status);
    if (store.state.status === "completed") signalDone?.();
  });

  try {
    const created = await manager.ensureSession(PROJECT, cwd, null, undefined, "pipeline");
    const ocSession = created.id;
    await manager.getSnapshot(PROJECT, cwd, null, ocSession);

    const messageId = manager.beginPrompt(PROJECT, ocSession, PROMPT);
    // Synchronously after the click: the reducer already holds the user's row.
    assert.ok(store, "the event listener must have received the optimistic message");
    assert.equal(store?.messages.length, 1);
    assert.equal(store?.messages[0].id, messageId);
    assert.equal(store?.messages[0].role, "user");
    assert.equal(store?.messages[0].parts[0]?.text, PROMPT);
    assert.equal(store?.state.status, "starting");

    const result = await manager.prompt(PROJECT, cwd, null, ocSession, PROMPT, messageId);
    assert.equal(result.userMessageId, messageId);
    // Still exactly one user row after the server confirmed it: the optimistic row was reused.
    assert.equal(store?.messages.filter((message) => message.role === "user").length, 1);

    const completed = await new Promise<boolean>((resolve) => {
      const timer = setTimeout(() => resolve(false), 180_000);
      timer.unref?.();
      void done.then(() => { clearTimeout(timer); resolve(true); });
    });
    assert.ok(completed, `run never completed; statuses=${statusLog.join(" -> ")} store=${store?.state.status}`);
    assert.equal(store?.state.status, "completed");
    assert.ok(store?.state.lastTurn, "a completed turn reports its total duration");
    assert.equal(store?.state.lastTurn?.outcome, "completed");
    assert.ok((store?.state.lastTurn?.durationMs ?? 0) > 0, "duration is positive");
    assert.equal(store?.state.error, undefined, "a successful run must not surface an error");

    const assistant = (store?.messages ?? []).filter((message) => message.role === "assistant");
    assert.equal(assistant.length, 1);
    const text = assistant[0].parts.filter((part) => part.kind === "text").map((part) => part.text).join("");
    assert.match(text, /PONG/);

    // The phone sync snapshot reads the adapter's message rows (`cachedSession`), not the desktop
    // store: they must carry the streamed answer as well.
    const mobileRows = manager.cachedSession(PROJECT, ocSession)?.messages ?? [];
    const mobileText = mobileRows
      .filter((message) => message.role === "assistant")
      .flatMap((message) => message.parts.filter((part) => part.kind === "text").map((part) => part.text ?? ""))
      .join("");
    assert.match(mobileText, /PONG/, "adapter rows used by phone sync contain the live answer");

    // No duplicate rows and stable part ids (the store is keyed by OpenCode identifiers).
    assert.equal(new Set((store?.messages ?? []).map((message) => message.id)).size, store?.messages.length);
    assert.equal(new Set(assistant[0].parts.map((part) => part.id)).size, assistant[0].parts.length);

    // A late snapshot response must not flip the finished run back to running.
    const fresh = await manager.getSnapshot(PROJECT, cwd, null, ocSession);
    store = mergeV2Snapshot(store, { ...fresh, sessionId: LOCAL_SESSION, state: { ...fresh.state, sessionId: LOCAL_SESSION } });
    assert.equal(store.state.status, "completed");

    const completedAt = statusLog.lastIndexOf("completed");
    assert.ok(completedAt >= 0, `missing completed status: ${statusLog.join(" -> ")}`);
    assert.ok(!statusLog.slice(completedAt + 1).includes("running"), `status regressed after completion: ${statusLog.join(" -> ")}`);
  } finally {
    manager.shutdown();
    await sleep(500);
    await rm(cwd, { recursive: true, force: true }).catch(() => undefined);
  }
});
