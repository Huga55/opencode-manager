import test from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm } from "node:fs/promises";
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
