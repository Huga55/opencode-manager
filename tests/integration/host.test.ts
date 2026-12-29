import test from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { OpenCodeHost } from "../../electron/host";

/**
 * Host tests that do not need Electron or a display.
 * GUI behaviours (tray, hidden-window streaming) are listed as manual checks; here we verify the
 * host's lifecycle, state persistence and the architectural invariant that it never imports
 * Electron (directly or through its local modules).
 */

test("host never imports Electron directly or through local modules", async () => {
  const root = process.cwd();
  const queue = [path.join(root, "electron/host.ts")];
  const visited = new Set<string>();
  while (queue.length) {
    const file = queue.pop();
    if (!file || visited.has(file)) continue;
    visited.add(file);
    const source = await readFile(file, "utf8");
    assert.ok(!/from\s+["']electron["']/.test(source), `${file} must not import electron`);
    assert.ok(!/require\(\s*["']electron["']\s*\)/.test(source), `${file} must not require electron`);
    for (const match of source.matchAll(/from\s+["'](\.[^"']+)["']/g)) {
      const target = path.resolve(path.dirname(file), match[1]);
      for (const candidate of [`${target}.ts`, path.join(target, "index.ts")]) {
        if (existsSync(candidate)) queue.push(candidate);
      }
    }
  }
  assert.ok(visited.size > 1, "the scan should follow imports");
});

test("host persists state atomically and loads it back", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "opencode-host-"));
  const host = new OpenCodeHost({ userDataPath: dir });
  try {
    const initial = await host.loadState();
    assert.equal(initial.workspacePath, "");
    assert.deepEqual(initial.projects, []);
    assert.equal(initial.sandbox, false);

    await host.saveState({
      workspacePath: "/tmp/workspace",
      projects: [{ name: "demo", model: "", sessions: [], activeSessionId: "" }],
      workspaceProjects: {},
      sandbox: true,
      sandboxPath: "",
      syncEnabled: false,
    });
    const loaded = await host.loadState();
    assert.equal(loaded.workspacePath, "/tmp/workspace");
    assert.equal(loaded.sandbox, true);
    assert.equal(loaded.projects[0].name, "demo");
    assert.equal(loaded.projects[0].model, "opencode/big-pickle", "projects get the default model");
  } finally {
    await host.shutdown();
    await rm(dir, { recursive: true, force: true });
  }
});

test("concurrent state saves are serialized and leave no temporary files", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "opencode-host-"));
  const host = new OpenCodeHost({ userDataPath: dir });
  try {
    const states = Array.from({ length: 24 }, (_, index) => ({
      workspacePath: "/tmp/workspace",
      projects: [{ name: `project-${index}`, model: "opencode/big-pickle", sessions: [], activeSessionId: "" }],
      workspaceProjects: {},
      sandbox: false,
      sandboxPath: "",
      syncEnabled: false,
    }));
    await Promise.all(states.map((state) => host.saveState(state)));
    const loaded = await host.loadState();
    assert.equal(loaded.projects[0]?.name, "project-23", "the last queued save wins");
    const files = await readdir(dir);
    assert.equal(files.some((name) => name.endsWith(".tmp")), false, "temporary files are cleaned up");
  } finally {
    await host.shutdown();
    await rm(dir, { recursive: true, force: true });
  }
});

test("shared read markers and manual session titles persist in host state", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "opencode-host-"));
  const host = new OpenCodeHost({ userDataPath: dir });
  try {
    await host.saveState({
      workspacePath: "/tmp/workspace",
      projects: [{
        name: "demo",
        model: "opencode/big-pickle",
        activeSessionId: "s1",
        sessions: [{ id: "s1", title: "New session", updatedAt: 1000, messages: [] }],
      }],
      workspaceProjects: {},
      sandbox: false,
      sandboxPath: "",
      syncEnabled: false,
    });

    const readEvent = new Promise<{ projectName: string; sessionId: string; seenAt: number }>((resolve) => {
      host.once("session-read", resolve);
    });
    const seenAt = await host.markSessionSeen("demo", "s1");
    assert.ok(seenAt && seenAt > 0);
    assert.deepEqual(await readEvent, { projectName: "demo", sessionId: "s1", seenAt });
    assert.equal((await host.loadState()).projects[0].sessions[0].seenAt, seenAt);

    await host.renameSession("demo", "s1", "My session");
    const renamed = (await host.loadState()).projects[0].sessions[0];
    assert.equal(renamed.title, "My session");
    assert.equal(renamed.titleLocked, true);
  } finally {
    await host.shutdown();
    await rm(dir, { recursive: true, force: true });
  }
});

test("per-project SBX keep-alive flag persists, clears, and migrates legacy session pins", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "opencode-host-"));
  const host = new OpenCodeHost({ userDataPath: dir });
  try {
    await host.saveState({
      workspacePath: "/tmp/workspace",
      projects: [{
        name: "demo",
        model: "opencode/big-pickle",
        activeSessionId: "s1",
        sessions: [
          // Legacy shape from when keep-alive lived on sessions.
          { id: "s1", title: "First", updatedAt: 1000, messages: [], keepSandboxAlive: true } as never,
          { id: "s2", title: "Second", updatedAt: 900, messages: [] },
        ],
      }],
      workspaceProjects: {},
      sandbox: true,
      sandboxPath: "",
      syncEnabled: false,
    });

    const migrated = (await host.loadState()).projects[0];
    assert.equal(migrated.keepSandboxAlive, true, "a legacy session pin promotes to the project");
    assert.equal("keepSandboxAlive" in migrated.sessions[0], false, "the session field is dropped");

    await host.setProjectKeepSandboxAlive("demo", false);
    assert.equal((await host.loadState()).projects[0].keepSandboxAlive, undefined);

    await host.setProjectKeepSandboxAlive("demo", true);
    assert.equal((await host.loadState()).projects[0].keepSandboxAlive, true);
    assert.equal((await host.loadState()).projects[0].sessions.some((session) => "keepSandboxAlive" in session), false);

    await assert.rejects(() => host.setProjectKeepSandboxAlive("missing", true), /Project not found\./);

    await host.setProjectFavorite("demo", true);
    assert.equal((await host.loadState()).projects[0].favorite, true);
    await host.setProjectFavorite("demo", false);
    assert.equal((await host.loadState()).projects[0].favorite, undefined);
    await assert.rejects(() => host.setProjectFavorite("missing", true), /Project not found\./);

    await host.setProjectCodexEffort("demo", "low");
    assert.equal((await host.loadState()).projects[0].codexEffort, "low");
    await host.setProjectCodexEffort("demo", "");
    assert.equal((await host.loadState()).projects[0].codexEffort, undefined);
    await assert.rejects(() => host.setProjectCodexEffort("missing", "low"), /Project not found\./);

    await host.setProjectCodexServiceTier("demo", "fast");
    assert.equal((await host.loadState()).projects[0].codexServiceTier, "fast");
    await host.setProjectCodexServiceTier("demo", "");
    assert.equal((await host.loadState()).projects[0].codexServiceTier, undefined);
    await assert.rejects(() => host.setProjectCodexServiceTier("missing", "fast"), /Project not found\./);

    await host.setProjectCodexSummary("demo", "concise");
    assert.equal((await host.loadState()).projects[0].codexSummary, "concise");
    await host.setProjectCodexSummary("demo", "");
    assert.equal((await host.loadState()).projects[0].codexSummary, undefined);
    await assert.rejects(() => host.setProjectCodexSummary("demo", "verbose"), /Unknown Codex reasoning summary/);

    await host.setProjectCodexSandbox("demo", "none");
    assert.equal((await host.loadState()).projects[0].codexSandbox, "none");
    await host.setProjectCodexSandbox("demo", "");
    assert.equal((await host.loadState()).projects[0].codexSandbox, undefined);
    await assert.rejects(() => host.setProjectCodexSandbox("demo", "invalid"), /Unknown Codex Windows sandbox mode/);
  } finally {
    await host.shutdown();
    await rm(dir, { recursive: true, force: true });
  }
});

test("a stale state save cannot revert the session selected on the desktop", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "opencode-host-"));
  const host = new OpenCodeHost({ userDataPath: dir });
  try {
    await host.saveState({
      workspacePath: "/tmp/workspace",
      projects: [{
        name: "demo",
        model: "opencode/big-pickle",
        activeSessionId: "s1",
        sessions: [
          { id: "s1", title: "OpenCode chat", updatedAt: 1000, messages: [] },
          { id: "s2", backend: "codex", title: "Codex chat", updatedAt: 900, messages: [] },
        ],
      }],
      workspaceProjects: {},
      sandbox: false,
      sandboxPath: "",
      syncEnabled: false,
    });

    const stale = await host.loadState();
    await host.selectSession("demo", "s2");
    assert.equal((await host.loadState()).projects[0].activeSessionId, "s2");

    // Simulate an async OpenCode activity/seen update that loaded state before the user clicked
    // the Codex chat and saves it afterwards.
    stale.projects[0].sessions[0].seenAt = 123;
    await host.saveState(stale);
    const loaded = await host.loadState();
    assert.equal(loaded.projects[0].activeSessionId, "s2", "the newer desktop selection wins over stale saves");
    assert.equal(loaded.projects[0].sessions[0].seenAt, 123, "the unrelated stale field still persists");
    await assert.rejects(() => host.selectSession("demo", "missing"), /Session not found\./);
  } finally {
    await host.shutdown();
    await rm(dir, { recursive: true, force: true });
  }
});

test("initialize and shutdown are idempotent (single host, no double registration)", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "opencode-host-"));
  const host = new OpenCodeHost({ userDataPath: dir });
  try {
    const first = await host.initialize();
    assert.deepEqual(first, {});
    // A second initialize must not create a second sync server (or bind a second listener).
    const second = await host.initialize();
    assert.deepEqual(second, {});
    assert.equal(host.getSyncStatus().enabled, false);
  } finally {
    // Repeated shutdown must be safe (tray quit + before-quit + error paths).
    await host.shutdown();
    await host.shutdown();
    assert.equal(host.isShuttingDown, true);
    await rm(dir, { recursive: true, force: true });
  }
});

test("per-project SBX limits persist and load from host state", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "opencode-host-"));
  const host = new OpenCodeHost({ userDataPath: dir });
  try {
    await host.saveState({
      workspacePath: "/tmp/workspace",
      projects: [{
        name: "limits",
        model: "opencode/big-pickle",
        activeSessionId: "s1",
        sessions: [{ id: "s1", title: "Session", updatedAt: 1, messages: [] }],
        sandboxMemory: "2g",
        sandboxCpus: 2,
      }, {
        name: "defaults",
        model: "opencode/big-pickle",
        activeSessionId: "s2",
        sessions: [{ id: "s2", title: "Session", updatedAt: 1, messages: [] }],
      }],
      workspaceProjects: {},
      sandbox: true,
      sandboxPath: "",
      sandboxMemory: "800m",
      sandboxCpus: 1,
      syncEnabled: false,
    });
    const loaded = await host.loadState();
    assert.equal(loaded.projects[0].sandboxMemory, "2g");
    assert.equal(loaded.projects[0].sandboxCpus, 2);
    assert.equal(loaded.projects[1].sandboxMemory, undefined);
    assert.equal(loaded.projects[1].sandboxCpus, undefined);
  } finally {
    await host.shutdown();
    await rm(dir, { recursive: true, force: true });
  }
});

test("history page size settings persist and validate", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "opencode-host-"));
  const host = new OpenCodeHost({ userDataPath: dir });
  try {
    const initial = await host.loadState();
    assert.equal(initial.historyInitialPageSize, 20, "chat open defaults to the newest 20 records");
    assert.equal(initial.historyOlderPageSize, 100);

    await host.setHistoryPageSizes(10, 50);
    const saved = await host.loadState();
    assert.equal(saved.historyInitialPageSize, 10);
    assert.equal(saved.historyOlderPageSize, 50);

    await assert.rejects(() => host.setHistoryPageSizes(4, 50), /between 5 and 200/);
    await assert.rejects(() => host.setHistoryPageSizes(10, 201), /between 5 and 200/);
    await assert.rejects(() => host.setHistoryPageSizes(10.5, 50), /whole number/);
  } finally {
    await host.shutdown();
    await rm(dir, { recursive: true, force: true });
  }
});

test("mobile sync snapshot shares session groups, context usage, subagents and SBX limits", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "opencode-host-"));
  const host = new OpenCodeHost({ userDataPath: dir });
  try {
    await host.saveState({
      workspacePath: "/tmp/workspace",
      projects: [{
        name: "demo",
        model: "opencode/big-pickle",
        activeSessionId: "s1",
        sandboxMemory: "2g",
        sandboxCpus: 3,
        sessions: [
          { id: "s1", title: "Grouped", updatedAt: 2000, group: "Task A", sandboxOpencodeV2Id: "oc1", messages: [] },
          { id: "s2", title: "Plain", updatedAt: 1000, messages: [] },
        ],
      }, {
        name: "defaults",
        model: "opencode/big-pickle",
        activeSessionId: "s3",
        sessions: [{ id: "s3", title: "Defaults", updatedAt: 500, messages: [] }],
      }],
      workspaceProjects: {},
      sandbox: true,
      sandboxPath: "",
      sandboxMemory: "800m",
      sandboxCpus: 1,
      syncEnabled: false,
    });

    const internals = host as unknown as {
      getChatV2(): { adapter: {
        addLocalUserMessage(projectName: string, sessionId: string, message: unknown): void;
        setContextUsage(projectName: string, sessionId: string, usage: { used: number; limit: number }, emit: boolean): void;
        registerSubagent(projectName: string, parentSessionId: string, childSessionId: string, info: Record<string, unknown>, notify: boolean): void;
        noteSessionUsage(projectName: string, sessionId: string, usage: Record<string, unknown>, opts?: { emit?: boolean }): boolean;
      } };
      buildSyncSnapshot(): Promise<{ projects: Array<Record<string, any>> }>;
    };
    const adapter = internals.getChatV2().adapter;
    adapter.addLocalUserMessage("demo", "oc1", {
      id: "m1",
      sessionId: "oc1",
      role: "user",
      status: "completed",
      createdAt: 1,
      updatedAt: 2,
      parts: [{ id: "p1", messageId: "m1", sessionId: "oc1", kind: "text", text: "hello" }],
    });
    adapter.setContextUsage("demo", "oc1", { used: 42000, limit: 100000 }, false);
    adapter.registerSubagent("demo", "oc1", "child1", {
      agent: "explore",
      description: "Find relevant files",
      status: "running",
      startedAt: 10,
      usage: { input: 200, output: 20, reasoning: 0, cacheRead: 0, cacheWrite: 0, cost: 0.01 },
    }, false);
    adapter.noteSessionUsage("demo", "oc1", { input: 1000, output: 100, reasoning: 0, cacheRead: 0, cacheWrite: 0, cost: 0.05 }, { emit: false });

    const snapshot = await internals.buildSyncSnapshot();
    const project = snapshot.projects.find((item) => item.name === "demo");
    assert.ok(project);
    assert.equal(project.runtimeMode, "sandbox");
    assert.equal(project.sandboxMemory, "2g", "per-project memory overrides the global default");
    assert.equal(project.sandboxCpus, 3, "per-project CPUs override the global default");
    const grouped = project.sessions.find((session: any) => session.id === "s1");
    assert.equal(grouped.group, "Task A");
    assert.deepEqual(grouped.contextUsage, { used: 42000, limit: 100000 });
    assert.equal(grouped.subagents?.[0]?.agent, "explore");
    assert.equal(grouped.subagents?.[0]?.description, "Find relevant files");
    assert.equal(grouped.subagents?.[0]?.status, "running");
    assert.equal(grouped.subagents?.[0]?.usage?.input, 200);
    assert.equal(grouped.usage?.orchestrator.input, 1000, "orchestrator usage reaches the phone snapshot");
    assert.equal(grouped.usage?.subagents.input, 200, "subagent usage reaches the phone snapshot");
    assert.equal(grouped.usage?.total.input, 1200);
    assert.equal(grouped.tasks?.[0]?.id, "m1");
    assert.equal(grouped.tasks?.[0]?.subagents?.[0]?.sessionId, "child1");
    assert.equal(project.sessions.find((session: any) => session.id === "s2").group, undefined);

    const defaults = snapshot.projects.find((item) => item.name === "defaults");
    assert.ok(defaults);
    assert.equal(defaults.sandboxMemory, "800m", "projects without overrides inherit global limits");
    assert.equal(defaults.sandboxCpus, 1);
  } finally {
    await host.shutdown();
    await rm(dir, { recursive: true, force: true });
  }
});

test("a Codex session can reserve an OpenCode contractor with a pinned model", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "opencode-host-"));
  const host = new OpenCodeHost({ userDataPath: dir });
  try {
    await host.saveState({
      workspacePath: "/tmp/workspace",
      projects: [{
        name: "demo",
        model: "opencode/big-pickle#high",
        activeSessionId: "oc1",
        sessions: [
          { id: "cx1", backend: "codex", title: "Codex main", updatedAt: 3000, messages: [] },
          { id: "cx2", backend: "codex", title: "Codex second", updatedAt: 2900, messages: [] },
          { id: "oc1", title: "OpenCode worker", updatedAt: 2800, messages: [] },
        ],
      }],
      workspaceProjects: {},
      sandbox: false,
      sandboxPath: "",
      syncEnabled: false,
    });

    await host.setCodexContractor("demo", "cx1", "oc1");
    let state = await host.loadState();
    let project = state.projects[0];
    assert.equal(project.sessions.find((session) => session.id === "cx1")?.codexContractorSessionId, "oc1");
    assert.equal(project.sessions.find((session) => session.id === "cx1")?.codexContractorModel, "opencode/big-pickle#high");
    assert.equal(project.activeSessionId, "cx1", "binding moves the active selection off the reserved OpenCode chat");

    await host.setProjectModel("demo", "opencode/other");
    assert.equal((await host.loadState()).projects[0].sessions.find((session) => session.id === "cx1")?.codexContractorModel, "opencode/big-pickle#high", "the contractor model stays pinned");
    await host.setCodexContractor("demo", "cx1", "oc1", "opencode/other#low");
    assert.equal((await host.loadState()).projects[0].sessions.find((session) => session.id === "cx1")?.codexContractorModel, "opencode/other#low", "the bound contractor model can be changed on the fly");
    await host.setCodexContractor("demo", "cx1", "oc1");
    assert.equal((await host.loadState()).projects[0].sessions.find((session) => session.id === "cx1")?.codexContractorModel, "opencode/other#low", "saving the same binding without a model keeps the current contractor model");
    await assert.rejects(() => host.promptV2("demo", "oc1", "use as chat", false), /reserved as a Codex contractor/);
    await assert.rejects(() => host.setCodexContractor("demo", "cx2", "oc1"), /already reserved/);
    await assert.rejects(() => host.setCodexContractor("demo", "oc1", "cx1"), /Only a Codex session/);

    await host.setCodexContractor("demo", "cx1", "");
    state = await host.loadState();
    project = state.projects[0];
    assert.equal(project.sessions.find((session) => session.id === "cx1")?.codexContractorSessionId, undefined);
    assert.equal(project.sessions.find((session) => session.id === "cx1")?.codexContractorModel, undefined);

    await host.setCodexContractor("demo", "cx1", "oc1");
    await host.deleteSession("demo", "oc1");
    state = await host.loadState();
    project = state.projects[0];
    assert.equal(project.sessions.some((session) => session.id === "oc1"), false);
    assert.equal(project.sessions.find((session) => session.id === "cx1")?.codexContractorSessionId, undefined, "deleting the contractor clears the Codex binding");
  } finally {
    await host.shutdown();
    await rm(dir, { recursive: true, force: true });
  }
});

test("sessions can be grouped, moved out of a group and a group renamed", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "opencode-host-"));
  const host = new OpenCodeHost({ userDataPath: dir });
  try {
    await host.saveState({
      workspacePath: "/tmp/workspace",
      projects: [{
        name: "demo",
        model: "opencode/big-pickle",
        activeSessionId: "s1",
        sessions: [
          { id: "s1", title: "First", updatedAt: 2000, messages: [] },
          { id: "s2", title: "Second", updatedAt: 1900, messages: [] },
          { id: "s3", title: "Third", updatedAt: 1800, messages: [] },
        ],
      }],
      workspaceProjects: {},
      sandbox: false,
      sandboxPath: "",
      syncEnabled: false,
    });

    await host.setSessionGroup("demo", "s1", "  Video   reels ");
    await host.setSessionGroup("demo", "s2", "Video reels");
    let sessions = (await host.loadState()).projects[0].sessions;
    assert.equal(sessions.find((session) => session.id === "s1")?.group, "Video reels");
    assert.equal(sessions.find((session) => session.id === "s2")?.group, "Video reels");
    assert.equal(sessions.find((session) => session.id === "s3")?.group, undefined);

    await host.renameSessionGroup("demo", "Video reels", "Task A");
    sessions = (await host.loadState()).projects[0].sessions;
    assert.equal(sessions.find((session) => session.id === "s1")?.group, "Task A");
    assert.equal(sessions.find((session) => session.id === "s2")?.group, "Task A");

    await host.setSessionGroup("demo", "s1", "");
    assert.equal((await host.loadState()).projects[0].sessions.find((session) => session.id === "s1")?.group, undefined);
    await host.renameSessionGroup("demo", "Task A", "");
    sessions = (await host.loadState()).projects[0].sessions;
    assert.equal(sessions.every((session) => session.group === undefined), true);
    await assert.rejects(() => host.renameSessionGroup("demo", "missing", "X"), /Group not found\./);
  } finally {
    await host.shutdown();
    await rm(dir, { recursive: true, force: true });
  }
});
