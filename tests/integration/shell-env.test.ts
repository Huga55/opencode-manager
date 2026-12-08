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
