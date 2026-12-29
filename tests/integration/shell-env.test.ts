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
    res.end(JSON.stringify({ data: modelCalls < 3 ? [] : [{ id: "premium", providerID: "demo", variants: [{ id: "low" }, { id: "high" }, { id: "max" }] }] }));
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
      const catalog = await manager.listModelCatalog("p", workspace, null);
      assert.deepEqual(catalog, [{ id: "demo/premium", variants: ["low", "high", "max"] }]);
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

test("sandbox server omits creation-only limits when the sandbox already exists", { skip, timeout: 120_000 }, async () => {
  const root = await mkdtemp(path.join(tmpdir(), "chatv2-sbx-existing-"));
  const home = path.join(root, "home");
  const bin = path.join(root, "bin");
  const workspace = path.join(root, "workspace");
  const sbxLog = path.join(root, "sbx-log.txt");
  const state = path.join(root, "sandbox-exists");
  const imported = path.join(root, "imported.json");
  const hostCreds = path.join(root, "host-creds.json");
  const serverJs = path.join(root, "fake-sbx-server.cjs");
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
  await writeFile(hostCreds, credentials, "utf8");

  await writeFile(serverJs, `const http = require("node:http");
const server = http.createServer((req, res) => {
  if (req.url === "/api/event") {
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.write('data: {"type":"server.connected"}\\n\\n');
    return;
  }
  if (req.method === "POST" && req.url === "/api/session") {
    req.resume();
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ data: { id: "ses_sandbox_existing", title: "existing" } }));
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
  await writeFile(fakeOpencode, `#!/usr/bin/env bash\nif [[ "$*" == *"auth export"* ]]; then\n  cat ${JSON.stringify(hostCreds)}\n  exit 0\nfi\nexit 1\n`, "utf8");
  await chmod(fakeOpencode, 0o755);

  const fakeSbx = path.join(root, "sbx-fake");
  await writeFile(fakeSbx, `#!/usr/bin/env bash
printf '%s\\n' "$*" >> ${JSON.stringify(sbxLog)}
state=${JSON.stringify(state)}
imported=${JSON.stringify(imported)}
if [ "$1" = "exec" ]; then
  if [ "$2" = "-i" ] && [ "$4" = "bash" ] && [ "$5" = "-lc" ]; then exec bash -c "$6"; fi
  if [ "$3" = "bash" ] && [ "$4" = "-lc" ]; then exec bash -c "$5"; fi
fi
case "$*" in
  *"auth export"*)
    if [ ! -f "$state" ]; then exit 1; fi
    if [ -f "$imported" ]; then cat ${JSON.stringify(hostCreds)}; else echo "[]"; fi
    ;;
  *"auth import"*)
    cat > "$imported"
    ;;
  *"--version"*)
    if [[ "$*" == *"--memory"* || "$*" == *"--cpus"* ]] && [ -f "$state" ]; then
      echo "error: sandbox 'existing' already exists; --memory, --cpus can only be used when creating a new sandbox" >&2
      exit 1
    fi
    touch "$state"
    ;;
  *"serve"*)
    if [[ "$*" == *"--memory"* || "$*" == *"--cpus"* ]] && [ -f "$state" ]; then
      echo "error: sandbox 'existing' already exists; --memory, --cpus can only be used when creating a new sandbox" >&2
      exit 1
    fi
    touch "$state"
    exec ${JSON.stringify(process.execPath)} ${JSON.stringify(serverJs)}
    ;;
esac
exit 0
`, "utf8");
  await chmod(fakeSbx, 0o755);
  await writeFile(path.join(home, ".bashrc"), `export PATH=${JSON.stringify(`${bin}:`)}"$PATH"\n`, "utf8");

  const manager = new ChatV2Manager({ gitBashPath: BASH });
  manager.setSandboxLimits("800m", 1);
  try {
    await withHome(home, async () => {
      const created = await manager.ensureSession("p", workspace, fakeSbx, undefined, "limits test");
      assert.equal(created.id, "ses_sandbox_existing");
    });
    const log = await readFile(sbxLog, "utf8");
    const lines = log.split(/\r?\n/).filter(Boolean);
    assert.ok(lines.some((line) => /^run /.test(line) && /--version/.test(line) && /--cpus 1/.test(line) && /--memory 800m/.test(line)), "creation still receives the configured limits");
    const serveLines = lines.filter((line) => /^run /.test(line) && /\bserve\b/.test(line));
    assert.ok(serveLines.length > 0, "the server was launched through sbx run");
    for (const line of serveLines) {
      assert.doesNotMatch(line, /--cpus|--memory/, "an existing sandbox must not receive creation-only limits");
    }
    assert.match(log, /exec .* auth import/, "host credentials are still imported into the sandbox");
  } finally {
    manager.shutdown();
    await new Promise((resolve) => setTimeout(resolve, 300));
    await rm(root, { recursive: true, force: true }).catch(() => undefined);
  }
});

test("sandbox server retries without limits when the sandbox exists but the probe failed", { skip, timeout: 120_000 }, async () => {
  const root = await mkdtemp(path.join(tmpdir(), "chatv2-sbx-retry-"));
  const home = path.join(root, "home");
  const bin = path.join(root, "bin");
  const workspace = path.join(root, "workspace");
  const sbxLog = path.join(root, "sbx-log.txt");
  const state = path.join(root, "sandbox-exists");
  const serverJs = path.join(root, "fake-sbx-retry-server.cjs");
  await mkdir(home, { recursive: true });
  await mkdir(bin, { recursive: true });
  await mkdir(workspace, { recursive: true });
  await writeFile(state, "exists", "utf8");

  await writeFile(serverJs, `const http = require("node:http");
const server = http.createServer((req, res) => {
  if (req.url === "/api/event") {
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.write('data: {"type":"server.connected"}\\n\\n');
    return;
  }
  if (req.method === "POST" && req.url === "/api/session") {
    req.resume();
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ data: { id: "ses_sandbox_retry", title: "retry" } }));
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
  await writeFile(fakeOpencode, `#!/usr/bin/env bash\nexit 1\n`, "utf8");
  await chmod(fakeOpencode, 0o755);

  const fakeSbx = path.join(root, "sbx-fake");
  await writeFile(fakeSbx, `#!/usr/bin/env bash
printf '%s\\n' "$*" >> ${JSON.stringify(sbxLog)}
state=${JSON.stringify(state)}
if [ "$1" = "exec" ]; then
  if [ "$2" = "-i" ] && [ "$4" = "bash" ] && [ "$5" = "-lc" ]; then exec bash -c "$6"; fi
  if [ "$3" = "bash" ] && [ "$4" = "-lc" ]; then exec bash -c "$5"; fi
fi
case "$*" in
  *"auth export"*) exit 1 ;;
  *"--version"*)
    if [[ "$*" == *"--memory"* || "$*" == *"--cpus"* ]] && [ -f "$state" ]; then
      echo "error: sandbox 'existing' already exists; --memory, --cpus can only be used when creating a new sandbox" >&2
      exit 1
    fi
    exit 0
    ;;
  *"serve"*)
    if [[ "$*" == *"--memory"* || "$*" == *"--cpus"* ]] && [ -f "$state" ]; then
      echo "error: sandbox 'existing' already exists; --memory, --cpus can only be used when creating a new sandbox" >&2
      exit 1
    fi
    exec ${JSON.stringify(process.execPath)} ${JSON.stringify(serverJs)}
    ;;
esac
exit 0
`, "utf8");
  await chmod(fakeSbx, 0o755);
  await writeFile(path.join(home, ".bashrc"), `export PATH=${JSON.stringify(`${bin}:`)}"$PATH"\n`, "utf8");

  const logs: string[] = [];
  const manager = new ChatV2Manager({ gitBashPath: BASH, log: (message) => logs.push(message) });
  manager.setSandboxLimits("800m", 1);
  try {
    await withHome(home, async () => {
      const created = await manager.ensureSession("p", workspace, fakeSbx, undefined, "retry test");
      assert.equal(created.id, "ses_sandbox_retry");
    });
    const log = await readFile(sbxLog, "utf8");
    const serveLines = log.split(/\r?\n/).filter((line) => /^run /.test(line) && /\bserve\b/.test(line));
    assert.equal(serveLines.length, 2, "the failed limited launch is retried once without limits");
    assert.match(serveLines[0]!, /--cpus 1/);
    assert.doesNotMatch(serveLines[1]!, /--cpus|--memory/);
    assert.ok(logs.some((line) => /retrying server launch without resource limits/.test(line)), "the fallback is logged");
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

test("a timed-out sandbox exec kills its whole process tree", { skip, timeout: 60_000 }, async () => {
  const root = await mkdtemp(path.join(tmpdir(), "chatv2-sbx-timeout-"));
  const workspace = path.join(root, "workspace");
  const pidFile = path.join(root, "child.pid");
  await mkdir(workspace, { recursive: true });

  const fakeSbx = path.join(root, "sbx-fake");
  await writeFile(fakeSbx, `#!/usr/bin/env bash
if [ "$1" = "exec" ]; then
  bash -c 'echo $$ > ${JSON.stringify(pidFile)}; exec sleep 60' &
  wait $!
  exit 0
fi
exit 0
`, "utf8");
  await chmod(fakeSbx, 0o755);

  const manager = new ChatV2Manager({ gitBashPath: BASH });
  try {
    const fetchViaSandbox = (manager as unknown as {
      fetchViaSandbox: (server: unknown, url: string, init: undefined, timeoutMs: number) => Promise<unknown>;
    }).fetchViaSandbox.bind(manager);
    const handle = { key: "sandbox::p", projectName: "p", cwd: workspace, sandboxExe: fakeSbx, sandboxName: "sandbox-test", url: "http://127.0.0.1:1" };
    await assert.rejects(
      () => fetchViaSandbox(handle, "http://127.0.0.1:1/api/session", undefined, 1500),
      /timeout after 1500ms/,
    );
    const childPid = Number((await readFile(pidFile, "utf8")).trim());
    assert.ok(childPid > 0, "the fake sbx reached its nested child process");
    let alive = true;
    for (let attempt = 0; attempt < 20 && alive; attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 50));
      try {
        const stat = await readFile(`/proc/${childPid}/stat`, "utf8");
        const state = stat.slice(stat.lastIndexOf(")") + 2, stat.lastIndexOf(")") + 3);
        alive = state !== "Z";
      } catch {
        alive = false;
      }
    }
    assert.equal(alive, false, "the nested sbx/curl/sleep process must not survive a client timeout");
  } finally {
    manager.shutdown();
    await new Promise((resolve) => setTimeout(resolve, 300));
    await rm(root, { recursive: true, force: true }).catch(() => undefined);
  }
});

test("a large sandbox HTTP response survives chunked UTF-8 transfer intact", { skip, timeout: 60_000 }, async () => {
  const root = await mkdtemp(path.join(tmpdir(), "chatv2-sbx-large-"));
  const workspace = path.join(root, "workspace");
  const bodyPath = path.join(root, "body.json");
  const body = JSON.stringify({ data: [{ text: "привет ".repeat(400_000) }] });
  await mkdir(workspace, { recursive: true });
  await writeFile(bodyPath, body, "utf8");

  const fakeSbx = path.join(root, "sbx-fake");
  await writeFile(fakeSbx, `#!/usr/bin/env bash
if [ "$1" = "exec" ]; then
  printf '\\n__CHATV2_HTTP_BEGIN__\\n'
  printf 'HTTP/1.1 200 OK\\r\\ncontent-type: application/json\\r\\n\\r\\n'
  cat ${JSON.stringify(bodyPath)}
  printf '\\n__CHATV2_HTTP_END__\\n'
  exit 0
fi
exit 0
`, "utf8");
  await chmod(fakeSbx, 0o755);

  const manager = new ChatV2Manager({ gitBashPath: BASH });
  try {
    const fetchViaSandbox = (manager as unknown as {
      fetchViaSandbox: (server: unknown, url: string, init: undefined, timeoutMs: number) => Promise<{ res: Response; bodyText: string; json: unknown }>;
    }).fetchViaSandbox.bind(manager);
    const handle = { key: "sandbox::p", projectName: "p", cwd: workspace, sandboxExe: fakeSbx, sandboxName: "sandbox-test", url: "http://127.0.0.1:1" };
    const result = await fetchViaSandbox(handle, "http://127.0.0.1:1/api/session/ses_large/message", undefined, 30_000);
    assert.equal(result.res.status, 200);
    assert.equal(result.bodyText.trimEnd(), body, "multi-MB UTF-8 payload must not be truncated or corrupted");
    assert.deepEqual(result.json, JSON.parse(body));
  } finally {
    manager.shutdown();
    await new Promise((resolve) => setTimeout(resolve, 300));
    await rm(root, { recursive: true, force: true }).catch(() => undefined);
  }
});

test("per-project limits are stored and applied when recreating an existing sandbox", { skip, timeout: 120_000 }, async () => {
  const root = await mkdtemp(path.join(tmpdir(), "chatv2-sbx-recreate-"));
  const home = path.join(root, "home");
  const bin = path.join(root, "bin");
  const workspace = path.join(root, "workspace");
  const sbxLog = path.join(root, "sbx-log.txt");
  const state = path.join(root, "sandbox-exists");
  const imported = path.join(root, "imported.json");
  const hostCreds = path.join(root, "host-creds.json");
  const serverJs = path.join(root, "fake-recreate-server.cjs");
  await mkdir(home, { recursive: true });
  await mkdir(bin, { recursive: true });
  await mkdir(workspace, { recursive: true });

  await writeFile(hostCreds, JSON.stringify([{
    id: "cred_recreate",
    integrationID: "opencode",
    label: "Personal",
    active: true,
    value: { type: "key", key: "secret-value" },
  }]), "utf8");

  await writeFile(serverJs, `const http = require("node:http");
let created = 0;
const server = http.createServer((req, res) => {
  if (req.url === "/api/event") {
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.write('data: {"type":"server.connected"}\\n\\n');
    return;
  }
  if (req.method === "POST" && req.url === "/api/session") {
    req.resume();
    created += 1;
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ data: { id: "ses_recreate_" + created, title: "recreate" } }));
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
  await writeFile(fakeOpencode, `#!/usr/bin/env bash\nif [[ "$*" == *"auth export"* ]]; then\n  cat ${JSON.stringify(hostCreds)}\n  exit 0\nfi\nexit 1\n`, "utf8");
  await chmod(fakeOpencode, 0o755);

  const fakeSbx = path.join(root, "sbx-fake");
  await writeFile(fakeSbx, `#!/usr/bin/env bash
printf '%s\\n' "$*" >> ${JSON.stringify(sbxLog)}
state=${JSON.stringify(state)}
imported=${JSON.stringify(imported)}
if [ "$1" = "exec" ]; then
  if [ "$2" = "-i" ] && [ "$4" = "bash" ] && [ "$5" = "-lc" ]; then exec bash -c "$6"; fi
  if [ "$3" = "bash" ] && [ "$4" = "-lc" ]; then exec bash -c "$5"; fi
fi
case "$*" in
  *"auth export"*)
    if [ ! -f "$state" ]; then exit 1; fi
    if [ -f "$imported" ]; then cat ${JSON.stringify(hostCreds)}; else echo "[]"; fi
    ;;
  *"auth import"*)
    cat > "$imported"
    ;;
  stop*|"stop "*) exit 0 ;;
  rm*)
    rm -f "$state"
    exit 0
    ;;
  *"--version"*)
    if [[ "$*" == *"--memory"* || "$*" == *"--cpus"* ]] && [ -f "$state" ]; then
      echo "error: sandbox 'existing' already exists; --memory, --cpus can only be used when creating a new sandbox" >&2
      exit 1
    fi
    touch "$state"
    ;;
  *"serve"*)
    if [[ "$*" == *"--memory"* || "$*" == *"--cpus"* ]] && [ -f "$state" ]; then
      echo "error: sandbox 'existing' already exists; --memory, --cpus can only be used when creating a new sandbox" >&2
      exit 1
    fi
    touch "$state"
    exec ${JSON.stringify(process.execPath)} ${JSON.stringify(serverJs)}
    ;;
esac
exit 0
`, "utf8");
  await chmod(fakeSbx, 0o755);
  await writeFile(path.join(home, ".bashrc"), `export PATH=${JSON.stringify(`${bin}:`)}"$PATH"\n`, "utf8");

  const manager = new ChatV2Manager({ gitBashPath: BASH });
  manager.setSandboxLimits("800m", 1);
  try {
    await withHome(home, async () => {
      const created = await manager.ensureSession("p", workspace, fakeSbx, undefined, "initial");
      assert.match(created.id, /^ses_recreate_/);
      manager.setProjectSandboxLimits(workspace, "2g", 2);
      await manager.recreateSandbox("p", workspace, fakeSbx);
    });
    const log = await readFile(sbxLog, "utf8");
    const versionRuns = log.split(/\r?\n/).filter((line) => /^run /.test(line) && /--version/.test(line));
    assert.equal(versionRuns.length, 2, "initial creation and recreation both use the --version path");
    assert.match(versionRuns[0]!, /--cpus 1/);
    assert.match(versionRuns[0]!, /--memory 800m/);
    assert.match(versionRuns[1]!, /--cpus 2/, "recreation uses the per-project CPU limit");
    assert.match(versionRuns[1]!, /--memory 2g/, "recreation uses the per-project memory limit");
    assert.match(log, /^rm --force /m, "the old sandbox is removed before recreating");
    assert.match(log, /^stop /m, "the old sandbox is stopped before removal");
  } finally {
    manager.shutdown();
    await new Promise((resolve) => setTimeout(resolve, 300));
    await rm(root, { recursive: true, force: true }).catch(() => undefined);
  }
});

test("chat snapshots load only the newest history page and fetch older pages on demand", { skip, timeout: 60_000 }, async () => {
  const root = await mkdtemp(path.join(tmpdir(), "chatv2-lazy-history-"));
  const home = path.join(root, "home");
  const bin = path.join(root, "bin");
  const workspace = path.join(root, "workspace");
  const requests = path.join(root, "requests.log");
  const serverJs = path.join(root, "fake-lazy-server.cjs");
  await mkdir(home, { recursive: true });
  await mkdir(bin, { recursive: true });
  await mkdir(workspace, { recursive: true });

  await writeFile(serverJs, `const http = require("node:http");
const fs = require("node:fs");
const all = Array.from({ length: 120 }, (_, index) => ({
  id: "msg_" + String(index + 1).padStart(3, "0"),
  type: "user",
  time: { created: index + 1 },
  text: "message " + (index + 1),
}));
const server = http.createServer((req, res) => {
  fs.appendFileSync(${JSON.stringify(requests)}, req.url + "\\n");
  if (req.url === "/api/event") {
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.write('data: {"type":"server.connected"}\\n\\n');
    return;
  }
  const url = new URL(req.url, "http://localhost");
  const messageMatch = /^\\/api\\/session\\/([^/]+)\\/message$/.exec(url.pathname);
  if (messageMatch) {
    const limit = Number(url.searchParams.get("limit") || "200");
    const order = url.searchParams.get("order");
    const cursor = url.searchParams.get("cursor");
    let page;
    let next = null;
    if (cursor && cursor.startsWith("older:")) {
      const end = Number(cursor.slice("older:".length));
      const start = Math.max(0, end - limit);
      page = all.slice(start, end).reverse();
      if (start > 0) next = "older:" + start;
    } else {
      const start = Math.max(0, all.length - limit);
      page = order === "desc" ? all.slice(start).reverse() : all.slice(0, limit);
      if (order === "desc" && start > 0) next = "older:" + start;
    }
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ data: page, cursor: next ? { next } : {} }));
    return;
  }
  if (url.pathname === "/api/experimental/session/ses_lazy/context/usage") {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({
      data: {
        sessionID: "ses_lazy",
        estimatedTotal: 64000,
        compacted: false,
        compactionCount: 0,
        window: { measured: 63000, limit: 100000, compactionTrigger: 85000 },
      },
    }));
    return;
  }
  if (url.pathname === "/api/session/active") {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ data: {} }));
    return;
  }
  if (/^\\/api\\/session\\/([^/]+)$/.test(url.pathname)) {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ data: { id: "ses_lazy", title: "Lazy", time: { updated: 120 } } }));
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
  await writeFile(fakeOpencode, `#!/usr/bin/env bash\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(serverJs)}\n`, "utf8");
  await chmod(fakeOpencode, 0o755);
  await writeFile(path.join(home, ".bashrc"), `export PATH=${JSON.stringify(`${bin}:`)}"$PATH"\n`, "utf8");

  const cacheDir = path.join(root, "cache");
  const manager = new ChatV2Manager({ gitBashPath: BASH, cacheDir });
  let reopened: ChatV2Manager | undefined;
  try {
    await withHome(home, async () => {
      const initial = await manager.getSnapshot("p", workspace, null, "ses_lazy");
      assert.equal(initial.messages.length, 20, "opening the chat loads only the newest window");
      assert.equal(initial.hasOlderHistory, true, "older pages are announced as loadable on demand");
      assert.equal(initial.messages[0]?.id, "msg_101");
      assert.equal(initial.messages.at(-1)?.id, "msg_120");
      assert.deepEqual(initial.state.contextUsage, {
        used: 64000,
        limit: 100000,
        compactionTrigger: 85000,
        compactionCount: 0,
      }, "snapshot carries context-window occupancy separately from message count");

      const beforeOlder = (await readFile(requests, "utf8")).trim().split(/\r?\n/).filter((line) => line.includes("/message?"));
      assert.equal(beforeOlder.length, 1, "initial snapshot makes one message request, not a full-history crawl");
      assert.match(beforeOlder[0]!, /[?&]order=desc(?:&|$)/);
      assert.match(beforeOlder[0]!, /[?&]limit=20(?:&|$)/);
      assert.doesNotMatch(beforeOlder[0]!, /cursor=/);

      const older = await manager.loadOlderHistory("p", workspace, null, "ses_lazy");
      assert.equal(older.messages.length, 120, "older page appends the rest of the transcript");
      assert.equal(older.hasOlderHistory, false, "no older cursor remains after the last page");
      assert.equal(older.messages[0]?.id, "msg_001");
      assert.equal(older.messages.at(-1)?.id, "msg_120");

      // Refreshing after loading older pages must not shrink the loaded timeline back to one page.
      const refreshed = await manager.getSnapshot("p", workspace, null, "ses_lazy");
      assert.equal(refreshed.messages.length, 120);
      assert.equal(refreshed.hasOlderHistory, false);

      // A fresh process/reopen must start lazy again even though the cache saw loaded older pages.
      manager.shutdown();
      reopened = new ChatV2Manager({ gitBashPath: BASH, cacheDir });
      const cacheSnapshots: number[] = [];
      reopened.on("event", (event) => {
        if (event.type === "snapshot" && event.source === "cache") cacheSnapshots.push(event.snapshot.messages.length);
      });
      const reopenedSnap = await reopened.getSnapshot("p", workspace, null, "ses_lazy");
      assert.equal(reopenedSnap.messages.length, 20, "reopening the chat loads only the newest page again");
      assert.equal(reopenedSnap.messages[0]?.id, "msg_101");
      assert.equal(reopenedSnap.hasOlderHistory, true);
      assert.ok(cacheSnapshots.every((count) => count <= 20), "the cache-first snapshot is also limited to the newest page");
    });
    const allRequests = (await readFile(requests, "utf8")).trim().split(/\r?\n/).filter((line) => line.includes("/message?"));
    assert.ok(allRequests.length >= 2, "load-older issued a separate request");
    assert.ok(allRequests.some((line) => /cursor=older%3A100/.test(line)), "older request uses the opaque cursor from the first page");
  } finally {
    reopened?.shutdown();
    manager.shutdown();
    await new Promise((resolve) => setTimeout(resolve, 300));
    await rm(root, { recursive: true, force: true }).catch(() => undefined);
  }
});

test("sandbox SSE abort settles immediately even when an orphan keeps stdout open", { skip, timeout: 30_000 }, async () => {
  const root = await mkdtemp(path.join(tmpdir(), "chatv2-sse-abort-"));
  const workspace = path.join(root, "workspace");
  const pidFile = path.join(root, "orphan.pid");
  const sbxLog = path.join(root, "sbx-log.txt");
  await mkdir(workspace, { recursive: true });

  const fakeSbx = path.join(root, "sbx-fake");
  await writeFile(fakeSbx, `#!/usr/bin/env bash
printf '%s\\n' "$*" >> ${JSON.stringify(sbxLog)}
if [ "$1" = "exec" ]; then
  if [[ "$*" == *"chatv2-sse-"* && "$*" == *"kill"* ]]; then exit 0; fi
  setsid bash -c 'echo $$ > ${JSON.stringify(pidFile)}; exec sleep 30' &
  exit 0
fi
exit 0
`, "utf8");
  await chmod(fakeSbx, 0o755);

  const manager = new ChatV2Manager({ gitBashPath: BASH });
  try {
    const startSseViaSandbox = (manager as unknown as {
      startSseViaSandbox: (server: unknown, projectName: string, url: string, signal: AbortSignal) => Promise<void>;
    }).startSseViaSandbox.bind(manager);
    const abort = new AbortController();
    const handle = { key: "sandbox::p", projectName: "p", cwd: workspace, sandboxExe: fakeSbx, sandboxName: "sandbox-test", url: "http://127.0.0.1:1" };
    const startedAt = Date.now();
    const pending = startSseViaSandbox(handle, "p", "http://127.0.0.1:1/api/event", abort.signal);
    for (let attempt = 0; attempt < 40; attempt += 1) {
      if (await readFile(pidFile, "utf8").catch(() => "")) break;
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    abort.abort();
    await pending;
    assert.ok(Date.now() - startedAt < 2000, "aborting the SSE stream must not wait for the lingering sbx/curl pipe");
    let remoteKill = false;
    for (let attempt = 0; attempt < 40 && !remoteKill; attempt += 1) {
      const log = await readFile(sbxLog, "utf8").catch(() => "");
      remoteKill = log.includes("chatv2-sse-") && log.includes("kill");
      if (!remoteKill) await new Promise((resolve) => setTimeout(resolve, 25));
    }
    assert.equal(remoteKill, true, "aborting SSE also kills the remote curl inside the sandbox");
  } finally {
    const pid = Number((await readFile(pidFile, "utf8").catch(() => "")).trim());
    if (pid > 0) try { process.kill(-pid, "SIGKILL"); } catch { try { process.kill(pid, "SIGKILL"); } catch { /* already gone */ } }
    manager.shutdown();
    await new Promise((resolve) => setTimeout(resolve, 300));
    await rm(root, { recursive: true, force: true }).catch(() => undefined);
  }
});

test("sandbox REST traffic uses persistent bridge workers instead of one sbx exec per request", { skip, timeout: 120_000 }, async () => {
  const root = await mkdtemp(path.join(tmpdir(), "chatv2-sbx-bridge-"));
  const home = path.join(root, "home");
  const bin = path.join(root, "bin");
  const workspace = path.join(root, "workspace");
  const sbxLog = path.join(root, "sbx-log.txt");
  const state = path.join(root, "sandbox-exists");
  const imported = path.join(root, "imported.json");
  const hostCreds = path.join(root, "host-creds.json");
  const promptLog = path.join(root, "prompt-log.jsonl");
  const serverJs = path.join(root, "fake-bridge-server.cjs");
  await mkdir(home, { recursive: true });
  await mkdir(bin, { recursive: true });
  await mkdir(workspace, { recursive: true });
  await writeFile(state, "exists", "utf8");
  await writeFile(imported, "already-imported", "utf8");

  const bigText = "привет ".repeat(60_000);
  await writeFile(hostCreds, JSON.stringify([{
    id: "cred_bridge",
    integrationID: "opencode",
    label: "Personal",
    active: true,
    value: { type: "key", key: "secret-value" },
  }]), "utf8");

  await writeFile(serverJs, `const http = require("node:http");
const fs = require("node:fs");
const bigText = "привет ".repeat(60000);
const all = [
  { id: "msg_1", type: "user", time: { created: 1 }, text: bigText },
  { id: "msg_2", type: "user", time: { created: 2 }, text: "second" },
];
const server = http.createServer((req, res) => {
  if (req.url === "/api/event") {
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.write('data: {"type":"server.connected"}\\n\\n');
    return;
  }
  if (req.url === "/api/slow") {
    setTimeout(() => {
      if (!res.writableEnded) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end('{"ok":true}');
      }
    }, 5000);
    return;
  }
  const url = new URL(req.url, "http://localhost");
  if (req.method === "POST" && url.pathname === "/api/session") {
    req.resume();
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ data: { id: "ses_bridge", title: "bridge" } }));
    return;
  }
  if (req.method === "POST" && url.pathname === "/api/session/ses_bridge/prompt") {
    let body = "";
    req.on("data", (chunk) => { body += chunk; });
    req.on("end", () => {
      fs.appendFileSync(${JSON.stringify(promptLog)}, body + "\\n");
      let id = "msg_bridge";
      let text = "steer";
      try { const parsed = JSON.parse(body); id = parsed.id || id; text = parsed.text || text; } catch {}
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ data: { id, time: { created: 1 }, payload: { text } } }));
    });
    return;
  }
  if (url.pathname === "/api/session/ses_bridge/message") {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ data: all, cursor: { previous: null, next: null } }));
    return;
  }
  if (url.pathname === "/api/session/ses_bridge") {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ data: { id: "ses_bridge", title: "bridge", time: { updated: 2 } } }));
    return;
  }
  if (url.pathname === "/api/session/active") {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ data: {} }));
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
  await writeFile(fakeOpencode, `#!/usr/bin/env bash\nif [[ "$*" == *"auth export"* ]]; then\n  cat ${JSON.stringify(hostCreds)}\n  exit 0\nfi\nexit 1\n`, "utf8");
  await chmod(fakeOpencode, 0o755);

  const fakeSbx = path.join(root, "sbx-fake");
  await writeFile(fakeSbx, `#!/usr/bin/env bash
printf '%s\\n' "$*" >> ${JSON.stringify(sbxLog)}
state=${JSON.stringify(state)}
imported=${JSON.stringify(imported)}
if [ "$1" = "exec" ]; then
  if [ "$2" = "-i" ] && [ "$4" = "bash" ] && [ "$5" = "-lc" ]; then exec bash -c "$6"; fi
  if [ "$3" = "bash" ] && [ "$4" = "-lc" ]; then exec bash -c "$5"; fi
fi
case "$*" in
  *"auth export"*)
    if [ ! -f "$state" ]; then exit 1; fi
    if [ -f "$imported" ]; then cat ${JSON.stringify(hostCreds)}; else echo "[]"; fi
    ;;
  *"auth import"*)
    cat > "$imported"
    ;;
  *"--version"*)
    touch "$state"
    ;;
  *"serve"*)
    exec ${JSON.stringify(process.execPath)} ${JSON.stringify(serverJs)}
    ;;
esac
exit 0
`, "utf8");
  await chmod(fakeSbx, 0o755);
  await writeFile(path.join(home, ".bashrc"), `export PATH=${JSON.stringify(`${bin}:`)}"$PATH"\n`, "utf8");

  const logs: string[] = [];
  const manager = new ChatV2Manager({ gitBashPath: BASH, log: (message) => logs.push(message) });
  try {
    await withHome(home, async () => {
      const created = await manager.ensureSession("p", workspace, fakeSbx, undefined, "bridge", "opencode/big-pickle");
      assert.equal(created.id, "ses_bridge");
      const first = await manager.getSnapshot("p", workspace, fakeSbx, created.id);
      assert.equal(first.messages.length, 2);
      assert.equal(first.messages[0]?.parts[0]?.text, bigText, "multi-hundred-KB UTF-8 response survives the framed bridge");

      const bridgeExecs = async () => (await readFile(sbxLog, "utf8")).trim().split(/\r?\n/).filter((line) => line.startsWith("exec -i ") && line.includes(" bash -lc ")).length;
      const workersAfterFirst = await bridgeExecs();
      assert.ok(workersAfterFirst >= 1, "a persistent bridge worker was opened");
      assert.ok(workersAfterFirst <= 2, `expected at most two pooled workers, got ${workersAfterFirst}`);

      // More snapshots reuse the already running workers instead of spawning sbx exec per request.
      await manager.getSnapshot("p", workspace, fakeSbx, created.id);
      await manager.getSnapshot("p", workspace, fakeSbx, created.id);
      assert.equal(await bridgeExecs(), workersAfterFirst, "subsequent HTTP requests reuse the bridge");

      const steerId = manager.beginPrompt("p", "ses_bridge", "steer now", "steer");
      await manager.prompt("p", workspace, fakeSbx, "ses_bridge", "steer now", steerId, undefined, { delivery: "steer" });
      const promptBodies = (await readFile(promptLog, "utf8")).trim().split(/\r?\n/).filter(Boolean).map((line) => JSON.parse(line) as { delivery?: string; text?: string });
      assert.equal(promptBodies.at(-1)?.delivery, "steer", "follow-up prompts send OpenCode's steer delivery mode");
      assert.equal(promptBodies.at(-1)?.text, "steer now");

      const server = [...(manager as unknown as { servers: Map<string, { url: string; key: string; projectName: string; cwd: string; sandboxExe: string | null; sandboxName?: string; child: unknown; ready: Promise<void>; sessions: Set<string> }> }).servers.values()][0];
      assert.ok(server?.url);
      const apiFetch = (manager as unknown as {
        apiFetch: (handle: unknown, url: string, init: { method: string } | undefined, timeoutMs: number) => Promise<unknown>;
      }).apiFetch.bind(manager);
      await assert.rejects(
        () => apiFetch(server, `${server.url}/api/slow`, { method: "GET" }, 700),
        /timeout after 700ms/,
      );
      // A timed-out worker is discarded; the next request transparently starts a fresh one.
      const afterTimeout = await manager.getSnapshot("p", workspace, fakeSbx, created.id);
      assert.equal(afterTimeout.messages.length, 3, "history plus the locally pending steer row stay visible after recovery");
    });
    assert.ok(logs.some((line) => /sandbox http .* via=bridge/.test(line)), "REST calls go through the bridge");
  } finally {
    manager.shutdown();
    await new Promise((resolve) => setTimeout(resolve, 300));
    await rm(root, { recursive: true, force: true }).catch(() => undefined);
  }
});
