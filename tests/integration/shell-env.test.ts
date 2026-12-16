import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { ShellEnvResolver } from "../../electron/shell-env";
import { ChatV2Manager } from "../../electron/chatv2";

/**
 * Routing parity with the user's terminal.
 *
 * Regression: the v2 server was launched as `bash -lc`, which skips `~/.bashrc`; proxies and PATH
 * additions that live there (common for Clash/v2ray setups) were missing, so OpenCode went
 * straight to the provider and answered "This model is not available in your country" even though
 * the same command works in the user's Git Bash window.
 *
 * These tests use the local `/bin/bash` as the "Git Bash" and prove that `~/.bashrc` exports reach
 * the spawned `opencode` process, including PATH (which is how the real binary is found).
 */

const BASH = "/bin/bash";
const canRunBash = process.platform !== "win32" && spawnSync(BASH, ["-c", "exit 0"]).status === 0;
const skip = canRunBash ? false : "requires a POSIX bash to emulate Git Bash";

async function withHome<T>(home: string, task: () => Promise<T>): Promise<T> {
  const previous = process.env.HOME;
  process.env.HOME = home;
  try {
    return await task();
  } finally {
    if (previous === undefined) delete process.env.HOME;
    else process.env.HOME = previous;
  }
}

test("captures ~/.bashrc exports that a plain login shell misses", { skip, timeout: 60_000 }, async () => {
  const home = await mkdtemp(path.join(tmpdir(), "chatv2-home-"));
  await writeFile(path.join(home, ".bashrc"), 'export CHATV2_ROUTING_CHECK="proxy-on"\n', "utf8");

  try {
    await withHome(home, async () => {
      // What the old launcher did: `bash -lc` never reads .bashrc.
      const loginOnly = spawnSync(BASH, ["-lc", 'printf %s "$CHATV2_ROUTING_CHECK"'], { encoding: "utf8" });
      assert.equal(loginOnly.stdout, "", "sanity: -lc must not see .bashrc exports");

      const resolver = new ShellEnvResolver({ bashPath: BASH });
      const env = await resolver.get();
      assert.equal(env?.CHATV2_ROUTING_CHECK, "proxy-on");
      assert.equal(resolver.cached()?.CHATV2_ROUTING_CHECK, "proxy-on");

      const launch = await resolver.launch('printf %s "$CHATV2_ROUTING_CHECK"', false);
      const child = spawnSync(BASH, launch.args, { env: launch.env, encoding: "utf8" });
      assert.equal(child.stdout, "proxy-on", "launched commands inherit the interactive shell environment");
    });
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

test("an sbx executable given as a Windows path survives Git Bash quoting", { skip, timeout: 60_000 }, async () => {
  const root = await mkdtemp(path.join(tmpdir(), "chatv2-sbx-path-"));
  const workspace = path.join(root, "workspace");
  const marker = path.join(root, "sbx-args.txt");
  await mkdir(workspace, { recursive: true });

  // Regression: the executable path was interpolated into the shell command unquoted. Bash strips
  // backslashes, so `C:\Users\…\sbx.exe` became `C:Users…sbx.exe` -> "command not found" (127).
  // A path with backslashes and spaces reproduces the same mangling on POSIX.
  const exe = path.join(root, "C:\\Users\\Jane Doe\\AppData\\Local\\Docker\\Sandboxes\\bin\\sbx.exe");
  await writeFile(exe, `#!/usr/bin/env bash\nprintf '%s\\n' "$*" >> ${JSON.stringify(marker)}\nexit 1\n`, "utf8");
  await chmod(exe, 0o755);

  const manager = new ChatV2Manager({ gitBashPath: BASH });
  try {
    await assert.rejects(
      () => manager.ensureSession("p", workspace, exe, undefined, "sbx path"),
      (error: Error) => {
        assert.doesNotMatch(error.message, /command not found/, "the quoted executable must be found");
        return true;
      },
    );
    const args = await readFile(marker, "utf8");
    assert.match(args, /^run --name /m, "the executable ran with the sandbox arguments");
    assert.match(args, /opencode --/);
  } finally {
    manager.shutdown();
    await new Promise((resolve) => setTimeout(resolve, 300));
    await rm(root, { recursive: true, force: true }).catch(() => undefined);
  }
});

test("sandbox auth: host credentials are exported into an unauthenticated sandbox", { skip, timeout: 120_000 }, async () => {
  const root = await mkdtemp(path.join(tmpdir(), "chatv2-sbx-auth-"));
  const home = path.join(root, "home");
  const bin = path.join(root, "bin");
  const workspace = path.join(root, "workspace");
  const sbxLog = path.join(root, "sbx-log.txt");
  const imported = path.join(root, "imported.json");
  await mkdir(home, { recursive: true });
  await mkdir(bin, { recursive: true });
  await mkdir(workspace, { recursive: true });

  const credentials = JSON.stringify([{
    id: "cred_test",
    integrationID: "opencode",
    label: "Personal",
    active: true,
    value: { type: "key", key: "secret-value" },
  }]);

  const fakeOpencode = path.join(bin, "opencode");
  await writeFile(fakeOpencode, `#!/usr/bin/env bash\nif [[ "$*" == *"auth export"* ]]; then\n  cat <<'JSON'\n${credentials}\nJSON\n  exit 0\nfi\nexit 0\n`, "utf8");
  await chmod(fakeOpencode, 0o755);

  const fakeSbx = path.join(root, "sbx-fake");
  await writeFile(fakeSbx, `#!/usr/bin/env bash
printf '%s\\n' "$*" >> ${JSON.stringify(sbxLog)}
case "$*" in
  *"auth import"*) cat >> ${JSON.stringify(imported)} ;;
  *"auth export"*) echo "[]" ;;
  create*) exit 0 ;;
  run*--detach*) exit 0 ;;
  run*) exit 1 ;;
esac
exit 0
`, "utf8");
  await chmod(fakeSbx, 0o755);

  await writeFile(path.join(home, ".bashrc"), `export PATH=${JSON.stringify(`${bin}:`)}"$PATH"\n`, "utf8");

  const manager = new ChatV2Manager({ gitBashPath: BASH });
  try {
    await withHome(home, async () => {
      await assert.rejects(() => manager.ensureSession("p", workspace, fakeSbx, undefined, "auth test"));
    });
    const log = await readFile(sbxLog, "utf8");
    assert.doesNotMatch(log, /^create /m, "the hanging `sbx create` command must not be used");
    assert.doesNotMatch(log, /--detach/, "the hanging `sbx run --detach` fallback must not be used");
    assert.match(log, /exec .* auth export/, "the sandbox credential store is inspected first");
    assert.match(log, /exec -i .* auth import/, "host credentials are imported into the sandbox");
    assert.deepEqual(JSON.parse(await readFile(imported, "utf8")), JSON.parse(credentials), "the exact host export reaches the sandbox");
  } finally {
    manager.shutdown();
    await new Promise((resolve) => setTimeout(resolve, 300));
    await rm(root, { recursive: true, force: true }).catch(() => undefined);
  }
});

test("model list waits for the server catalog instead of falling back too early", { skip, timeout: 60_000 }, async () => {
  const root = await mkdtemp(path.join(tmpdir(), "chatv2-model-settle-"));
  const home = path.join(root, "home");
  const bin = path.join(root, "bin");
  const workspace = path.join(root, "workspace");
  await mkdir(home, { recursive: true });
  await mkdir(bin, { recursive: true });
  await mkdir(workspace, { recursive: true });

  const serverJs = path.join(root, "fake-model-server.cjs");
  await writeFile(serverJs, `const http = require("node:http");
let modelCalls = 0;
const server = http.createServer((req, res) => {
  res.setHeader("content-type", "application/json");
  if (req.url === "/api/event") {
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.end();
    return;
  }
  if (req.url === "/api/model") {
    modelCalls += 1;
    // The real server answers with an empty catalog until providers settle.
    res.end(JSON.stringify({ data: modelCalls < 3 ? [] : [{ id: "premium", providerID: "demo" }] }));
    return;
  }
  res.end(JSON.stringify({ data: [] }));
});
server.listen(0, "127.0.0.1", () => {
  console.log("server listening on http://127.0.0.1:" + server.address().port);
  console.log("server password test-password");
});
`, "utf8");

  const fakeOpencode = path.join(bin, "opencode");
  await writeFile(fakeOpencode, `#!/usr/bin/env bash\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(serverJs)}\n`, "utf8");
  await chmod(fakeOpencode, 0o755);
  await writeFile(path.join(home, ".bashrc"), `export PATH=${JSON.stringify(`${bin}:`)}"$PATH"\n`, "utf8");

  const manager = new ChatV2Manager({ gitBashPath: BASH });
  try {
    await withHome(home, async () => {
      const models = await manager.listModels("p", workspace, null);
      assert.deepEqual(models, ["demo/premium"], "the settled catalog is returned, not the first empty response");
    });
  } finally {
    manager.shutdown();
    await new Promise((resolve) => setTimeout(resolve, 300));
    await rm(root, { recursive: true, force: true }).catch(() => undefined);
  }
});

test("sandbox auth: an OpenCode 1.x API key is passed to the SBX server via -e", { skip, timeout: 60_000 }, async () => {
  const root = await mkdtemp(path.join(tmpdir(), "chatv2-sbx-v1-key-"));
  const home = path.join(root, "home");
  const bin = path.join(root, "bin");
  const workspace = path.join(root, "workspace");
  const sbxLog = path.join(root, "sbx-log.txt");
  await mkdir(path.join(home, ".local", "share", "opencode"), { recursive: true });
  await mkdir(bin, { recursive: true });
  await mkdir(workspace, { recursive: true });
  await writeFile(path.join(home, ".local", "share", "opencode", "auth.json"), JSON.stringify({ opencode: { type: "api", key: "v1-host-key" } }), "utf8");
  await writeFile(path.join(home, ".bashrc"), `export PATH=${JSON.stringify(`${bin}:`)}"$PATH"\n`, "utf8");

  // A 1.x CLI has no `auth export`; the app must fall back to auth.json.
  const fakeOpencode = path.join(bin, "opencode");
  await writeFile(fakeOpencode, `#!/usr/bin/env bash\nexit 1\n`, "utf8");
  await chmod(fakeOpencode, 0o755);

  const fakeSbx = path.join(root, "sbx-fake");
  await writeFile(fakeSbx, `#!/usr/bin/env bash
printf '%s\\n' "$*" >> ${JSON.stringify(sbxLog)}
case "$*" in
  *"auth export"*) echo "[]" ;;
  create*) exit 0 ;;
  run*"opencode --"*) printf 'server-env-OPENCODE_API_KEY=%s\\n' "\${OPENCODE_API_KEY:-none}" >> ${JSON.stringify(sbxLog)}; exit 1 ;;
  run*) exit 1 ;;
esac
exit 0
`, "utf8");
  await chmod(fakeSbx, 0o755);

  const manager = new ChatV2Manager({ gitBashPath: BASH });
  try {
    await withHome(home, async () => {
      await assert.rejects(() => manager.ensureSession("p", workspace, fakeSbx, undefined, "v1 auth"));
    });
    const log = await readFile(sbxLog, "utf8");
    assert.match(log, /-e OPENCODE_API_KEY/, "the server launch forwards the key by name");
    assert.match(log, /server-env-OPENCODE_API_KEY=v1-host-key/, "the sandbox process receives the 1.x key");
  } finally {
    manager.shutdown();
    await new Promise((resolve) => setTimeout(resolve, 300));
    await rm(root, { recursive: true, force: true }).catch(() => undefined);
  }
});

test("the OpenCode server is spawned with the terminal environment and PATH", { skip, timeout: 120_000 }, async () => {
  const root = await mkdtemp(path.join(tmpdir(), "chatv2-routing-"));
  const home = path.join(root, "home");
  const bin = path.join(root, "bin");
  const workspace = path.join(root, "workspace");
  const marker = path.join(root, "marker.txt");
  await mkdir(home, { recursive: true });
  await mkdir(bin, { recursive: true });
  await mkdir(workspace, { recursive: true });

  const serverJs = path.join(root, "fake-opencode-server.cjs");
  await writeFile(serverJs, `const http = require("node:http");
const server = http.createServer((req, res) => {
  if (req.url === "/api/event") {
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.write('data: {"type":"server.connected"}\\n\\n');
    return;
  }
  res.writeHead(200, { "content-type": "application/json" });
  res.end(JSON.stringify({ data: [] }));
});
server.listen(0, "127.0.0.1", () => {
  console.log("server listening on http://127.0.0.1:" + server.address().port);
  console.log("server password test-password");
});
`, "utf8");

  const fakeOpencode = path.join(bin, "opencode");
  await writeFile(fakeOpencode, `#!/usr/bin/env bash
printf '%s' "$CHATV2_ROUTING_MARKER" > ${JSON.stringify(marker)}
exec ${JSON.stringify(process.execPath)} ${JSON.stringify(serverJs)}
`, "utf8");
  await chmod(fakeOpencode, 0o755);

  // The proxy/config var AND the PATH entry live in .bashrc, exactly like a real Clash setup.
  await writeFile(path.join(home, ".bashrc"), `export CHATV2_ROUTING_MARKER="via-interactive-shell"\nexport PATH=${JSON.stringify(`${bin}:`)}"$PATH"\n`, "utf8");

  const manager = new ChatV2Manager({ gitBashPath: BASH });
  try {
    await withHome(home, async () => {
      const snapshot = await manager.getSnapshot("p", workspace, null, "ses_fake");
      assert.equal(snapshot.state.status, "idle");
      assert.equal(await readFile(marker, "utf8"), "via-interactive-shell", "the spawned opencode saw the .bashrc environment");
    });
  } finally {
    manager.shutdown();
    await new Promise((resolve) => setTimeout(resolve, 300));
    await rm(root, { recursive: true, force: true }).catch(() => undefined);
  }
});
