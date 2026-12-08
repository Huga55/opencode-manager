import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import type {
  ChatV2Event,
  ChatV2Message,
  ChatV2ModelRef,
  ChatV2Part,
  ChatV2PermissionRequest,
  ChatV2QuestionRequest,
  ChatV2RunStatus,
  ChatV2SessionState,
  ChatV2Snapshot,
} from "../src/types";
import {
  V2EventAdapter,
  arr,
  asObj,
  mapMessageInfo,
  mapModelRef,
  num,
  str,
  type Json,
} from "./chatv2-events";
import { ShellEnvResolver } from "./shell-env";
import { ChatV2Cache, chatV2CacheKey } from "./chatv2-cache";
import { reconcilePending } from "./chatv2-interactions";

export type { ChatV2Event as V2Event, ChatV2Snapshot as V2Snapshot, ChatV2SessionState as V2SessionState, ChatV2Message as V2Message, ChatV2Part as V2Part, ChatV2ModelRef as V2ModelRef } from "../src/types";
export type V2RunStatus = ChatV2RunStatus;
export type V2Permission = ChatV2PermissionRequest;
export type V2Question = ChatV2QuestionRequest;

/**
 * `opencode models` / the app's project setting use the string form `providerID/modelID`
 * (the model part may itself contain slashes, e.g. `openrouter/anthropic/claude-…`).
 */
export function parseModelRef(model?: string | null): ChatV2ModelRef | undefined {
  if (typeof model !== "string") return undefined;
  const value = model.trim();
  const separator = value.indexOf("/");
  if (separator <= 0 || separator === value.length - 1) return undefined;
  return { providerID: value.slice(0, separator), id: value.slice(separator + 1) };
}

export function formatModelRef(model?: ChatV2ModelRef): string | undefined {
  return model ? `${model.providerID}/${model.id}` : undefined;
}

type ServerHandle = {
  key: string;
  cwd: string;
  url: string;
  password?: string;
  sandboxExe: string | null;
  sandboxName?: string;
  child: ChildProcessWithoutNullStreams;
  sseAbort?: AbortController;
  ready: Promise<void>;
  /** OpenCode session IDs known on this server; used to re-sync after an SSE reconnect. */
  sessions: Set<string>;
  /** Set when an SSE drop was seen; cleared once re-synced on `server.connected`. */
  sseDropped?: boolean;
};

type ApiResult = { res: Response; bodyText: string; json: unknown };

export class ChatV2Manager extends EventEmitter {
  private servers = new Map<string, ServerHandle>();
  /** In-flight `ensureSession` calls, so a snapshot and the first prompt cannot create two sessions. */
  private ensuring = new Map<string, Promise<{ id: string; title?: string }>>();
  /** Last model applied per `<server>::<session>`, so a prompt does not re-switch every time. */
  private appliedModels = new Map<string, string>();
  /** Sessions whose history has been loaded from OpenCode in this process (adapter is fresh). */
  private historyLoaded = new Set<string>();
  /** Consecutive authoritative empty lists, so one transient empty response cannot hide a card. */
  private emptyFormStreak = new Map<string, number>();
  private emptyPermissionStreak = new Map<string, number>();
  private adapter: V2EventAdapter;
  private shellEnv: ShellEnvResolver;
  private cache?: ChatV2Cache;

  constructor(private opts: {
    gitBashPath: string | undefined;
    cacheDir?: string;
    log?: (msg: string) => void;
    now?: () => number;
  }) {
    super();
    this.adapter = new V2EventAdapter({
      emit: (event) => this.emit("event", event),
      log: (message) => this.log(message),
      now: opts.now,
    });
    // Use the user's real Git Bash environment (not just the login profile) so proxies, PATH and
    // provider variables match what works in their terminal.
    this.shellEnv = new ShellEnvResolver({ bashPath: opts.gitBashPath, log: (message) => this.log(message) });
    if (opts.cacheDir) {
      this.cache = new ChatV2Cache(opts.cacheDir, { log: (message) => this.log(`cache: ${message}`) });
    }
  }

  private log(msg: string) { this.opts.log?.(`[chatv2] ${msg.replace(/^\[chatv2\]\s*/, "")}`); }

  private errMsg(err: unknown): string {
    const e = err as { message?: unknown; cause?: { message?: unknown; code?: unknown; syscall?: unknown } };
    const parts = [e?.message ? String(e.message) : String(err)];
    const cause = e?.cause;
    if (cause) {
      const causeMessage = cause.message ? String(cause.message) : String(cause);
      const code = cause.code ? ` code=${String(cause.code)}` : "";
      const syscall = cause.syscall ? ` syscall=${String(cause.syscall)}` : "";
      parts.push(`cause=${causeMessage}${code}${syscall}`);
    }
    return parts.join(" | ");
  }

  private authHeaders(server: ServerHandle, extra?: Record<string, string>): Record<string, string> {
    const headers: Record<string, string> = { ...(extra ?? {}) };
    if (server.password) headers.Authorization = `Basic ${Buffer.from(`opencode:${server.password}`).toString("base64")}`;
    return headers;
  }

  private async fetchJson(url: string, init: RequestInit | undefined, timeoutMs: number): Promise<ApiResult> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(new Error(`timeout after ${timeoutMs}ms`)), timeoutMs);
    try {
      const res = await fetch(url, { ...(init ?? {}), signal: controller.signal });
      const bodyText = await res.text().catch(() => "");
      let json: unknown = null;
      try { json = bodyText ? JSON.parse(bodyText) : null; } catch { json = null; }
      return { res, bodyText, json };
    } finally {
      clearTimeout(timer);
    }
  }

  private shellQuote(value: string): string {
    return `'${value.replace(/'/g, `'\\''`)}'`;
  }

  /**
   * The `sbx` executable is either a bare command name or an absolute Windows path chosen in the
   * app (`C:\Users\…\sbx.exe`). Commands are executed by Git Bash, which treats backslashes as
   * escape characters, so an unquoted path collapses to `C:Users…sbx.exe` (bash: command not
   * found, exit 127). Always quote it: the whole path (including spaces) is then passed verbatim.
   */
  private sandboxExeCommand(exe: string): string {
    return this.shellQuote(exe);
  }

  /**
   * Deterministic sbx sandbox name per workspace. We own this sandbox for Chat v2 so the
   * OpenCode server and all HTTP/SSE probes run in the SAME microVM (same localhost).
   */
  private sandboxName(cwd: string): string {
    const base = (cwd.split(/[\\/]/).filter(Boolean).pop() || "project")
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 30) || "project";
    const hash = createHash("sha1").update(cwd.toLowerCase()).digest("hex").slice(0, 8);
    return `opencode-manager-${base}-${hash}`;
  }

  /** Run an arbitrary command inside the given sandbox via `sbx exec` (same VM as the server). */
  private sandboxExecCommand(server: { sandboxExe: string | null; sandboxName?: string }, inner: string): string {
    if (!server.sandboxExe) throw new Error("Missing sandbox command for sandbox transport.");
    if (!server.sandboxName) throw new Error("Missing sandbox name for sandbox transport.");
    return `${this.sandboxExeCommand(server.sandboxExe)} exec ${this.shellQuote(server.sandboxName)} bash -lc ${this.shellQuote(inner)}`;
  }

  private async fetchViaSandbox(server: ServerHandle, url: string, init: RequestInit | undefined, timeoutMs: number): Promise<ApiResult> {
    if (!this.opts.gitBashPath) throw new Error("Git Bash is not installed. Install Git for Windows to continue.");
    if (!server.sandboxExe) throw new Error("Missing sandbox command for sandbox transport.");
    const method = String(init?.method ?? "GET").toUpperCase();
    const headers = (init?.headers as Record<string, string> | undefined) ?? {};
    const body = typeof init?.body === "string" ? init.body : undefined;
    // Build a curl command executed INSIDE the managed sandbox so it can reach 127.0.0.1 there.
    const curlArgs: string[] = ["curl", "-sS", "-i", "--max-time", "5", "-X", method];
    for (const [key, value] of Object.entries(headers)) {
      curlArgs.push("-H", `${key}: ${value}`);
    }
    if (body !== undefined) {
      curlArgs.push("--data-binary", body);
    }
    curlArgs.push(url);
    const curl = curlArgs.map((argument) => this.shellQuote(argument)).join(" ");
    // Wrap output in markers so any `sbx exec` banner/progress text can't be mistaken for the
    // HTTP response. The exit code of curl is preserved.
    const inner = `printf '\\n__CHATV2_HTTP_BEGIN__\\n'; ${curl}; __chatv2_code=$?; printf '\\n__CHATV2_HTTP_END__\\n'; exit $__chatv2_code`;
    const command = this.sandboxExecCommand(server, inner);
    const safeCmd = command.replace(/(Authorization:\s*Basic\s+)[A-Za-z0-9+/=]+/gi, "$1[redacted]");
    this.log(`sandbox http ${method} ${url} cmd=${safeCmd}`);
    const launch = await this.shellEnv.launch(command, true);
    const output = await new Promise<string>((resolve, reject) => {
      const child = spawn(this.opts.gitBashPath!, launch.args, { cwd: server.cwd, env: launch.env, windowsHide: true, stdio: ["pipe", "pipe", "pipe"] });
      let buf = "";
      let err = "";
      const timer = setTimeout(() => {
        try { if (!child.killed) child.kill(); } catch { /* */ }
        const detail = [err.trim() ? `stderr=${err.trim().slice(0, 400)}` : "", buf.trim() ? `stdout=${buf.trim().slice(0, 400)}` : ""].filter(Boolean).join(" | ");
        reject(new Error(`timeout after ${timeoutMs}ms${detail ? ` (${detail})` : ""}`));
      }, timeoutMs);
      child.stdout.on("data", (chunk: Buffer) => { buf += chunk.toString(); });
      child.stderr.on("data", (chunk: Buffer) => { err += chunk.toString(); });
      child.once("error", (error) => { clearTimeout(timer); reject(error); });
      child.once("close", (code) => {
        clearTimeout(timer);
        if (code === 0 || buf.includes("\r\n\r\n") || buf.includes("\n\n")) resolve(buf);
        else reject(new Error(err.trim() || buf.trim() || `sandbox curl exited with code ${code ?? "unknown"}`));
      });
    });

    const begin = "__CHATV2_HTTP_BEGIN__";
    const end = "__CHATV2_HTTP_END__";
    const beginAt = output.indexOf(begin);
    const endAt = output.indexOf(end);
    const payload = beginAt >= 0 && endAt > beginAt
      ? output.slice(beginAt + begin.length, endAt)
      : output;
    const normalized = payload.replace(/\r\n/g, "\n").replace(/^\n/, "");
    const separator = normalized.indexOf("\n\n");
    const head = separator >= 0 ? normalized.slice(0, separator) : "";
    const bodyText = separator >= 0 ? normalized.slice(separator + 2) : normalized;
    const statusLine = head.split("\n").find((line) => /^HTTP\//i.test(line.trim())) ?? "";
    const match = /HTTP\/\d(?:\.\d)?\s+(\d{3})/i.exec(statusLine);
    const status = match ? Number(match[1]) : 200;
    let json: unknown = null;
    try { json = bodyText ? JSON.parse(bodyText) : null; } catch { json = null; }
    const res = { ok: status >= 200 && status < 300, status, text: async () => bodyText } as unknown as Response;
    return { res, bodyText, json };
  }

  private async apiFetch(server: ServerHandle, url: string, init: RequestInit | undefined, timeoutMs: number): Promise<ApiResult> {
    if (server.sandboxExe) return this.fetchViaSandbox(server, url, init, timeoutMs);
    return this.fetchJson(url, init, timeoutMs);
  }

  private async waitForHealthy(server: ServerHandle, mode: string): Promise<void> {
    const started = Date.now();
    // Sandbox probes go through `sbx exec`, which adds process/VM round-trip overhead on every
    // call. Give that transport a little more room; the deadline still fails fast instead of
    // hanging when the server genuinely never comes up.
    const timeoutMs = server.sandboxExe ? 20000 : 15000;
    const probeTimeoutMs = server.sandboxExe ? 5000 : 3000;
    let lastErr = "";
    while (Date.now() - started < timeoutMs) {
      if (server.child.exitCode !== null) {
        throw new Error(`OpenCode serve exited before health check passed (${mode}, code ${server.child.exitCode}, url=${server.url})`);
      }
      try {
        const { res } = await this.apiFetch(server, `${server.url}/api/session`, { method: "GET", headers: this.authHeaders(server) }, probeTimeoutMs);
        if (res.ok) return;
        if (res.status === 401 && !server.password) {
          lastErr = "HTTP 401 (waiting for server password)";
        } else if (res.status === 401) {
          throw new Error(`OpenCode serve rejected credentials (${mode}, url=${server.url}): HTTP 401`);
        } else {
          this.log(`health probe got HTTP ${res.status} url=${server.url} (treating as reachable)`);
          return;
        }
        lastErr = `HTTP ${res.status}`;
      } catch (error) {
        lastErr = this.errMsg(error);
      }
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
    throw new Error(`OpenCode serve health check timed out (${mode}, url=${server.url}, waited ${timeoutMs}ms${lastErr ? `, last error: ${lastErr}` : ""})`);
  }

  private async ensureServer(projectName: string, cwd: string, sandboxExe: string | null): Promise<ServerHandle> {
    const mode = sandboxExe ? "sandbox" : "local";
    const key = `${mode}::${cwd.toLowerCase()}`;
    const existing = this.servers.get(key);
    if (existing) {
      if (existing.child.exitCode === null && !existing.child.killed) return existing;
      this.log(`discarding stale server handle mode=${mode} pid=${existing.child.pid ?? "unknown"} url=${existing.url || "(none)"}`);
      this.cleanupServer(key);
    }

    if (!this.opts.gitBashPath) throw new Error("Git Bash is not installed. Install Git for Windows to continue.");
    const args = ["serve", "--hostname", "127.0.0.1", "--port", "0"];
    const quotedArgs = args.map((argument) => this.shellQuote(argument)).join(" ");
    const serverInner = `opencode ${quotedArgs}`;
    // Sandbox mode: `sbx run --name <name> opencode -- serve ...` creates (or restarts) a
    // dedicated sandbox for this workspace and runs the OpenCode server INSIDE it.
    const sandboxName = sandboxExe ? this.sandboxName(cwd) : undefined;
    const command = sandboxExe && sandboxName
      ? `${this.sandboxExeCommand(sandboxExe)} run --name ${this.shellQuote(sandboxName)} opencode -- ${quotedArgs}`
      : serverInner;

    this.log(`starting server mode=${mode} project=${projectName} cwd=${cwd} cmd=${command}`);
    // On POSIX hosts the launcher is a shell, so the real `opencode serve` process is a
    // grandchild. Make the launcher a process-group leader so cleanup can stop the whole tree
    // instead of leaving orphaned servers behind. Windows keeps the plain spawn (the app target).
    const posix = process.platform !== "win32";
    const launch = await this.shellEnv.launch(command, Boolean(sandboxExe));
    const child = spawn(this.opts.gitBashPath, launch.args, {
      cwd,
      env: launch.env,
      windowsHide: true,
      detached: posix,
      stdio: ["pipe", "pipe", "pipe"],
    });
    this.log(`server spawned pid=${child.pid ?? "unknown"} mode=${mode} cwd=${cwd}`);

    let resolvedUrl = "";
    let readySettled = false;
    let readyResolve!: () => void;
    let readyReject!: (error: Error) => void;
    const ready = new Promise<void>((resolve, reject) => { readyResolve = resolve; readyReject = reject; });
    const handle: ServerHandle = { key, cwd, url: "", password: undefined, sandboxExe, sandboxName, child, ready, sessions: new Set<string>() };
    this.servers.set(key, handle);

    const failReady = (error: Error) => {
      if (readySettled) return;
      readySettled = true;
      readyReject(error);
    };
    const succeedReady = () => {
      if (readySettled) return;
      readySettled = true;
      readyResolve();
    };

    let buf = "";
    const recent: string[] = [];
    const pushRecent = (line: string) => {
      const safe = line.trim().replace(/(server password\s+)\S+/i, "$1[redacted]");
      if (!safe) return;
      recent.push(safe.slice(0, 500));
      if (recent.length > 20) recent.shift();
    };
    const onData = (chunk: Buffer) => {
      const text = chunk.toString();
      buf += text;
      const lines = buf.split(/\r?\n/);
      buf = lines.pop() ?? "";
      for (const line of lines) {
        if (line.trim()) {
          const safe = line.trim().replace(/(server password\s+)\S+/i, "$1[redacted]");
          this.log(`[serve:${mode}:pid=${child.pid ?? "?"}] ${safe.slice(0, 500)}`);
          pushRecent(line);
        }
        const passwordMatch = /server password\s+(\S+)/i.exec(line);
        if (passwordMatch && !handle.password) {
          handle.password = passwordMatch[1];
          this.log(`server password captured pid=${child.pid ?? "unknown"} mode=${mode}`);
        }
        const urlMatch = /listening on (https?:\/\/[^\s]+)/i.exec(line);
        if (urlMatch && !resolvedUrl) {
          resolvedUrl = urlMatch[1].replace(/\/+$/, "");
          handle.url = resolvedUrl;
          this.log(`server reported url=${resolvedUrl} pid=${child.pid ?? "unknown"} mode=${mode}`);
          void this.waitForHealthy(handle, mode).then(() => {
            this.log(`server healthy url=${resolvedUrl} pid=${child.pid ?? "unknown"} mode=${mode}`);
            succeedReady();
            this.startSse(handle, projectName).catch((error) => this.log(`sse start failed: ${this.errMsg(error)}`));
          }).catch((error) => {
            const err = error instanceof Error ? error : new Error(String(error));
            this.log(`server health check failed url=${resolvedUrl} pid=${child.pid ?? "unknown"} mode=${mode}: ${this.errMsg(err)}`);
            failReady(err);
            this.cleanupServer(key);
          });
        }
      }
    };
    child.stdout.on("data", onData);
    child.stderr.on("data", onData);
    child.on("error", (error) => {
      const err = error instanceof Error ? error : new Error(String(error));
      if (!resolvedUrl) failReady(new Error(`Failed to start OpenCode serve (${mode}, cwd=${cwd}): ${this.errMsg(err)}`));
      this.cleanupServer(key);
    });
    child.on("close", (code, signal) => {
      this.log(`server exited pid=${child.pid ?? "unknown"} mode=${mode} code=${code ?? "null"} signal=${signal ?? "null"} url=${resolvedUrl || "(none)"}`);
      if (!resolvedUrl) {
        const tail = recent.length ? ` Recent output: ${recent.slice(-8).join(" | ")}` : "";
        failReady(new Error(`OpenCode serve exited before becoming ready (${mode}, code ${code ?? "unknown"}, signal ${signal ?? "unknown"}, cwd=${cwd}).${tail} Check that 'opencode serve' works in this project.`));
      }
      this.cleanupServer(key);
    });

    const startupWatchdog = setTimeout(() => {
      if (!resolvedUrl) {
        failReady(new Error(`Timed out waiting for OpenCode serve to report listening URL (${mode}, pid=${child.pid ?? "unknown"}, cwd=${cwd}).`));
        try { if (!child.killed) child.kill(); } catch { /* */ }
      }
    }, 30000);
    // Do not keep the event loop alive once the server is up (and let `unref` keep tests snappy).
    startupWatchdog.unref?.();
    handle.child.once("close", () => clearTimeout(startupWatchdog));
    return handle;
  }

  private cleanupServer(key: string) {
    const server = this.servers.get(key);
    if (!server) return;
    this.servers.delete(key);
    this.historyLoaded.clear();
    this.emptyFormStreak.clear();
    this.emptyPermissionStreak.clear();
    for (const mapKey of [...this.appliedModels.keys()]) {
      if (mapKey.startsWith(`${key}::`)) this.appliedModels.delete(mapKey);
    }
    try { server.sseAbort?.abort(); } catch { /* */ }
    if (process.platform !== "win32" && server.child.pid) {
      // Kill the whole process group (shell + `opencode serve`) so no server is orphaned.
      try { process.kill(-server.child.pid, "SIGTERM"); } catch { /* already gone */ }
    }
    try { if (!server.child.killed) server.child.kill(); } catch { /* */ }
    // Stop the managed sandbox so we do not leave the in-sandbox OpenCode server running
    // after the host-side `sbx exec` child is gone. `sbx exec` will restart it on demand.
    if (server.sandboxExe && server.sandboxName && this.opts.gitBashPath) {
      const command = `${this.sandboxExeCommand(server.sandboxExe)} stop ${this.shellQuote(server.sandboxName)}`;
      this.log(`stopping sandbox name=${server.sandboxName} cmd=${command}`);
      try {
        const launch = this.shellEnv.launchSync(command, true);
        const stopper = spawn(this.opts.gitBashPath, launch.args, { cwd: server.cwd, env: launch.env, windowsHide: true, stdio: "ignore" });
        stopper.once("error", (error) => this.log(`sandbox stop failed name=${server.sandboxName}: ${this.errMsg(error)}`));
      } catch (error) {
        this.log(`sandbox stop spawn failed name=${server.sandboxName}: ${this.errMsg(error)}`);
      }
    }
  }

  private async startSse(server: ServerHandle, projectNameHint: string) {
    if (!server.url) return;
    const abort = new AbortController();
    server.sseAbort = abort;
    const url = `${server.url}/api/event`;
    this.log(`sse connect ${url} mode=${server.sandboxExe ? "sandbox" : "local"}`);
    while (!abort.signal.aborted) {
      let failureReason = "stream closed";
      try {
        if (server.sandboxExe) {
          await this.startSseViaSandbox(server, projectNameHint, url, abort.signal);
        } else {
          const res = await fetch(url, { headers: this.authHeaders(server, { Accept: "text/event-stream" }), signal: abort.signal });
          if (!res.ok || !res.body) throw new Error(`SSE HTTP ${res.status}`);
          const reader = res.body.getReader();
          const decoder = new TextDecoder();
          let buf = "";
          let dataLines: string[] = [];
          const flush = () => {
            if (!dataLines.length) return;
            const data = dataLines.join("\n");
            dataLines = [];
            this.handleSseData(projectNameHint, server, data);
          };
          while (!abort.signal.aborted) {
            const { value, done } = await reader.read();
            if (done) break;
            buf += decoder.decode(value, { stream: true });
            const lines = buf.split(/\r?\n/);
            buf = lines.pop() ?? "";
            for (const line of lines) {
              if (line === "") { flush(); continue; }
              if (line.startsWith("data:")) dataLines.push(line.slice(5).trimStart());
            }
          }
        }
      } catch (error) {
        if (abort.signal.aborted) return;
        failureReason = this.errMsg(error);
        this.log(`sse error ${failureReason}`);
      }
      if (abort.signal.aborted) return;
      // Both clean stream ends and errors mean we must reconnect AND reconcile history,
      // because any events that happened while disconnected would otherwise be lost.
      this.markSseDropped(server, projectNameHint, failureReason);
      await new Promise((resolve) => setTimeout(resolve, 1500));
    }
  }

  private markSseDropped(server: ServerHandle, projectName: string, reason: string) {
    server.sseDropped = true;
    this.log(`sse lost; reconnecting reason=${reason}`);
    for (const sessionId of server.sessions) {
      this.adapter.markConnectionLost(projectName, sessionId, "Connection lost. Reconnecting…");
    }
  }

  /** Re-fetch authoritative history + state for every session known on this server and emit snapshots. */
  private async resyncServer(server: ServerHandle, projectName: string): Promise<void> {
    const ids = [...server.sessions];
    this.log(`sse reconnected; re-syncing ${ids.length} session(s) mode=${server.sandboxExe ? "sandbox" : "local"}`);
    for (const sessionId of ids) {
      try {
        await this.getSnapshot(projectName, server.cwd, server.sandboxExe, sessionId);
      } catch (error) { this.log(`resync failed sessionId=${sessionId}: ${this.errMsg(error)}`); }
    }
  }

  private async startSseViaSandbox(server: ServerHandle, projectNameHint: string, url: string, signal: AbortSignal): Promise<void> {
    if (!this.opts.gitBashPath) throw new Error("Git Bash is not installed. Install Git for Windows to continue.");
    if (!server.sandboxExe) throw new Error("Missing sandbox command for sandbox SSE.");
    // Run curl inside the managed sandbox so it can reach the sandbox-local OpenCode server.
    const curlArgs = ["curl", "-sS", "-N", "-H", "Accept: text/event-stream"];
    const auth = this.authHeaders(server);
    for (const [key, value] of Object.entries(auth)) curlArgs.push("-H", `${key}: ${value}`);
    curlArgs.push(url);
    const inner = curlArgs.map((argument) => this.shellQuote(argument)).join(" ");
    const command = this.sandboxExecCommand(server, inner);
    const safeCmd = command.replace(/(Authorization:\s*Basic\s+)[A-Za-z0-9+/=]+/gi, "$1[redacted]");
    this.log(`sse sandbox connect ${url} cmd=${safeCmd}`);

    const launch = await this.shellEnv.launch(command, true);
    await new Promise<void>((resolve, reject) => {
      const child = spawn(this.opts.gitBashPath!, launch.args, { cwd: server.cwd, env: launch.env, windowsHide: true, stdio: ["pipe", "pipe", "pipe"] });
      let buf = "";
      let err = "";
      let dataLines: string[] = [];
      const flush = () => {
        if (!dataLines.length) return;
        const data = dataLines.join("\n");
        dataLines = [];
        this.handleSseData(projectNameHint, server, data);
      };
      const onAbort = () => {
        try { if (!child.killed) child.kill(); } catch { /* */ }
      };
      signal.addEventListener("abort", onAbort, { once: true });
      child.stdout.on("data", (chunk: Buffer) => {
        buf += chunk.toString();
        const lines = buf.split(/\r?\n/);
        buf = lines.pop() ?? "";
        for (const line of lines) {
          if (line === "") { flush(); continue; }
          if (line.startsWith("data:")) dataLines.push(line.slice(5).trimStart());
        }
      });
      child.stderr.on("data", (chunk: Buffer) => { err += chunk.toString(); });
      child.once("error", (error) => {
        signal.removeEventListener("abort", onAbort);
        reject(error);
      });
      child.once("close", (code) => {
        signal.removeEventListener("abort", onAbort);
        if (signal.aborted) { resolve(); return; }
        if (code === 0) { resolve(); return; }
        reject(new Error(err.trim() || `sandbox SSE exited with code ${code ?? "unknown"}`));
      });
    });
  }

  private handleSseData(projectNameHint: string, server: ServerHandle, data: string) {
    let parsed: unknown;
    try { parsed = JSON.parse(data); } catch { return; }
    const obj = asObj(parsed);
    if (!obj) return;
    const type = str(obj.type);
    if (!type) return;

    // Reconciliation after reconnect: server.connected is emitted on every new SSE connection.
    if (type === "server.connected") {
      if (server.sseDropped) {
        server.sseDropped = false;
        void this.resyncServer(server, projectNameHint);
      }
      return;
    }

    this.adapter.handleRaw(projectNameHint, obj);
  }

  // ---------------------------------------------------------------------------------------
  // Sessions
  // ---------------------------------------------------------------------------------------

  async ensureSession(projectName: string, cwd: string, sandboxExe: string | null, existingId?: string, title?: string, model?: string): Promise<{ id: string; title?: string; model?: ChatV2ModelRef }> {
    // Deduplicate concurrent callers: a session snapshot (fired when the chat opens) and the
    // first prompt can both arrive with no stored OpenCode ID yet; without this they would each
    // create a session and the prompt could land in a different one than the UI watches.
    const key = `${sandboxExe ? "sandbox" : "local"}::${cwd.toLowerCase()}::${existingId ?? "new"}`;
    const inFlight = this.ensuring.get(key);
    if (inFlight) return inFlight;
    const task = this.ensureSessionInner(projectName, cwd, sandboxExe, existingId, title, model)
      .finally(() => { this.ensuring.delete(key); });
    this.ensuring.set(key, task);
    return task;
  }

  private async ensureSessionInner(projectName: string, cwd: string, sandboxExe: string | null, existingId?: string, title?: string, model?: string): Promise<{ id: string; title?: string; model?: ChatV2ModelRef }> {
    const server = await this.ensureServer(projectName, cwd, sandboxExe);
    await server.ready;
    this.log(`ensureSession start mode=${sandboxExe ? "sandbox" : "local"} url=${server.url} cwd=${cwd} existingId=${existingId ?? "(none)"} model=${model ?? "(server default)"}`);
    if (existingId) {
      // verify it exists; if not, create new
      try {
        const { res, json } = await this.apiFetch(server, `${server.url}/api/session/${encodeURIComponent(existingId)}`, { method: "GET", headers: this.authHeaders(server) }, 10000);
        if (res.ok) {
          // Endpoint envelope: { data: Session.Info }.
          const info = asObj(asObj(json)?.data);
          server.sessions.add(existingId);
          this.adapter.setTitle(projectName, existingId, str(info?.title) ?? title, num(asObj(info?.time)?.updated));
          this.adapter.setModel(projectName, existingId, mapModelRef(info?.model), false);
          const applied = await this.applyModel(projectName, server, existingId, model);
          this.log(`ensureSession reused existing session id=${existingId} url=${server.url} model=${formatModelRef(applied) ?? formatModelRef(mapModelRef(info?.model)) ?? "(unknown)"}`);
          return { id: existingId, title: str(info?.title) ?? title, model: applied };
        }
        this.log(`existing session not reusable id=${existingId} status=${res.status} url=${server.url}`);
      } catch (error) {
        throw new Error(`Failed to verify existing OpenCode session on ${server.url} (session ${existingId}): ${this.errMsg(error)}`);
      }
    }
    const body: Record<string, unknown> = {};
    if (title) body.title = title;
    // Pin the model explicitly. Without it OpenCode falls back to an implicit server default
    // (possibly another provider such as OpenRouter) instead of the model selected in the app.
    const modelRef = parseModelRef(model);
    if (modelRef) body.model = modelRef;
    try {
      const { res, bodyText, json } = await this.apiFetch(server, `${server.url}/api/session`, {
        method: "POST",
        headers: this.authHeaders(server, { "content-type": "application/json" }),
        body: JSON.stringify(body),
      }, 15000);
      if (!res.ok) throw new Error(`HTTP ${res.status}${bodyText ? `: ${bodyText.slice(0, 300)}` : ""}`);
      const info = asObj(asObj(json)?.data);
      const id = str(info?.id);
      if (!id) throw new Error(`OpenCode session.create returned no id (url=${server.url}, body=${bodyText.slice(0, 300)})`);
      server.sessions.add(id);
      this.adapter.setTitle(projectName, id, str(info?.title) ?? title);
      const createdModel = mapModelRef(info?.model) ?? modelRef;
      this.adapter.setModel(projectName, id, createdModel, false);
      if (modelRef) this.appliedModels.set(`${server.key}::${id}`, formatModelRef(modelRef)!);
      this.log(`ensureSession created session id=${id} url=${server.url} model=${formatModelRef(createdModel) ?? "(server default)"}`);
      return { id, title: str(info?.title) ?? title, model: createdModel };
    } catch (error) {
      throw new Error(`Failed to create OpenCode session on ${server.url} (cwd=${cwd}): ${this.errMsg(error)}`);
    }
  }

  /**
   * Pin the session to the model selected in the app (`project.model`, e.g. `opencode/big-pickle`).
   *
   * A session created without an explicit model keeps an implicit server default. In sandbox
   * images that default can be an OpenRouter model, which then fails with provider errors such as
   * "This model is not available in your country" even though the user works with OpenCode models.
   * The switch applies from the next model call on, so it is safe to call right before a prompt.
   */
  private async applyModel(projectName: string, server: ServerHandle, sessionId: string, model?: string): Promise<ChatV2ModelRef | undefined> {
    const ref = parseModelRef(model);
    if (!ref) return undefined;
    const label = formatModelRef(ref)!;
    const cacheKey = `${server.key}::${sessionId}`;
    if (this.appliedModels.get(cacheKey) === label) return ref;
    const url = `${server.url}/api/session/${encodeURIComponent(sessionId)}/model`;
    try {
      const { res, bodyText } = await this.apiFetch(server, url, {
        method: "POST",
        headers: this.authHeaders(server, { "content-type": "application/json" }),
        body: JSON.stringify({ model: ref }),
      }, 15000);
      if (!res.ok) throw new Error(`HTTP ${res.status}${bodyText ? `: ${bodyText.slice(0, 300)}` : ""}`);
      this.appliedModels.set(cacheKey, label);
      this.adapter.setModel(projectName, sessionId, ref);
      this.log(`session model set sessionId=${sessionId} model=${label}`);
      return ref;
    } catch (error) {
      throw new Error(`OpenCode server rejected the selected model '${label}' (session=${sessionId}, url=${url}): ${this.errMsg(error)}`);
    }
  }

  /** `/api/session/active` is the only authoritative in-flight signal OpenCode exposes. */
  private async fetchActiveSessions(server: ServerHandle): Promise<Set<string> | null> {
    try {
      const { res, json } = await this.apiFetch(server, `${server.url}/api/session/active`, { method: "GET", headers: this.authHeaders(server) }, 10000);
      if (!res.ok) return null;
      return new Set(Object.keys(asObj(asObj(json)?.data) ?? {}));
    } catch (error) {
      this.log(`session/active probe failed: ${this.errMsg(error)}`);
      return null;
    }
  }

  /** Messages currently known for a session (no network round-trip). */
  cachedSession(projectName: string, sessionId: string): { messages: ChatV2Message[]; state: ChatV2SessionState } | undefined {
    const messages = this.adapter.sessionMessages(sessionId);
    if (!messages.length) return undefined;
    return { messages, state: this.adapter.stateSnapshot(projectName, sessionId) };
  }

  /** True when the adapter holds a full history snapshot for the session (kept fresh by SSE). */
  hasHistory(projectName: string, sessionId: string): boolean {
    return this.historyLoaded.has(`${projectName}::${sessionId}`);
  }

  async getSnapshot(projectName: string, cwd: string, sandboxExe: string | null, sessionId: string): Promise<ChatV2Snapshot> {
    const mode = sandboxExe ? "sandbox" : "local";
    const cacheKey = chatV2CacheKey(projectName, mode, sessionId);

    // Cache-first display: show the locally cached history immediately (marked `stale`), then
    // replace it with the authoritative OpenCode snapshot below. Never wait for the server/VM to
    // start when a valid cache exists.
    if (this.cache) {
      const cached = await this.cache.load(cacheKey);
      if (cached?.messages.length) {
        this.log(`snapshot cache hit mode=${mode} sessionId=${sessionId} messages=${cached.messages.length} ageMs=${Date.now() - cached.savedAt}`);
        this.emit("event", {
          type: "snapshot",
          projectName,
          sessionId,
          source: "cache",
          snapshot: {
            projectName,
            sessionId,
            session: { id: sessionId, title: cached.title, updatedAt: cached.sessionUpdatedAt, ...(cached.model ? { model: cached.model } : {}) },
            messages: cached.messages,
            state: {
              sessionId,
              status: "stale",
              title: cached.title,
              updatedAt: cached.sessionUpdatedAt,
              ...(cached.model ? { model: cached.model } : {}),
              pendingPermissions: [],
              pendingQuestions: [],
            },
          },
        });
      } else {
        this.log(`snapshot cache miss mode=${mode} sessionId=${sessionId}`);
      }
    }

    const server = await this.ensureServer(projectName, cwd, sandboxExe);
    await server.ready;
    server.sessions.add(sessionId);
    this.log(`snapshot start mode=${mode} url=${server.url} sessionId=${sessionId}`);

    // session info
    let sessionInfo: Json | null = null;
    try {
      const { res, json } = await this.apiFetch(server, `${server.url}/api/session/${encodeURIComponent(sessionId)}`, { method: "GET", headers: this.authHeaders(server) }, 10000);
      if (res.ok) sessionInfo = asObj(asObj(json)?.data);
      else this.log(`snapshot session info failed status=${res.status} sessionId=${sessionId}`);
    } catch (error) { this.log(`snapshot session info error sessionId=${sessionId}: ${this.errMsg(error)}`); }

    // messages (fetch all pages, oldest first)
    const messages: ChatV2Message[] = [];
    let cursor: string | undefined;
    let guard = 0;
    let historyOk = false;
    let historyComplete = true;
    while (guard++ < 20) {
      const query = new URLSearchParams();
      query.set("limit", "200");
      if (!cursor) query.set("order", "asc");
      if (cursor) query.set("cursor", cursor);
      try {
        const { res, json } = await this.apiFetch(server, `${server.url}/api/session/${encodeURIComponent(sessionId)}/message?${query.toString()}`, { method: "GET", headers: this.authHeaders(server) }, 15000);
        if (!res.ok) { historyComplete = false; this.log(`snapshot messages page failed status=${res.status} sessionId=${sessionId}`); break; }
        historyOk = true;
        const body = asObj(json);
        for (const item of arr(body?.data)) {
          const mapped = mapMessageInfo(asObj(item) ?? {}, { sessionId, onUnhandled: (kind) => this.log(`unhandled type=${kind} sessionId=${sessionId}`) });
          if (!mapped) continue;
          mapped.sessionId = sessionId;
          for (const part of mapped.parts) part.sessionId = sessionId;
          messages.push(mapped);
        }
        const next = str(asObj(body?.cursor)?.next);
        if (!next) break;
        cursor = next;
      } catch (error) {
        historyComplete = false;
        this.log(`snapshot messages error sessionId=${sessionId}: ${this.errMsg(error)}`);
        break;
      }
    }
    // Authoritative history only (no optimistic/local rows): this is what the cache may store.
    const historyMessages = messages.length ? [...messages] : [];

    // Locally accepted user messages that history does not contain yet (sent just now) are read
    // *after* every network round-trip (see below) so a prompt sent while this snapshot was in
    // flight is not dropped from the emitted snapshot.

    const state = this.adapter.state(projectName, sessionId);
    if (sessionInfo) {
      state.title = str(sessionInfo.title) ?? state.title;
      state.updatedAt = num(asObj(sessionInfo.time)?.updated) ?? state.updatedAt;
      this.adapter.setModel(projectName, sessionId, mapModelRef(sessionInfo.model), false);
    }

    // best-effort refresh of pending questions
    try {
      const { res, json } = await this.apiFetch(server, `${server.url}/api/session/${encodeURIComponent(sessionId)}/form`, { method: "GET", headers: this.authHeaders(server) }, 10000);
      if (res.ok) {
        const items = Array.isArray(json) ? json : arr(asObj(json)?.data);
        const questions: ChatV2QuestionRequest[] = [];
        for (const item of items) {
          const form = asObj(item);
          if (!form) continue;
          const id = str(form.id);
          if (!id) continue;
          questions.push({ id, sessionID: sessionId, title: str(form.title) ?? "Question", fields: form.fields, metadata: asObj(form.metadata) ?? undefined });
        }
        const stateKey = `${projectName}::${sessionId}`;
        const reconciled = reconcilePending(this.adapter.state(projectName, sessionId).pendingQuestions, questions, this.emptyFormStreak.get(stateKey) ?? 0);
        this.emptyFormStreak.set(stateKey, reconciled.emptyStreak);
        this.adapter.replacePendingQuestions(projectName, sessionId, reconciled.items);
      }
    } catch { /* endpoint shape may vary; keep the visible card */ }
    // best-effort refresh of pending permissions
    try {
      const { res, json } = await this.apiFetch(server, `${server.url}/api/session/${encodeURIComponent(sessionId)}/permission`, { method: "GET", headers: this.authHeaders(server) }, 10000);
      if (res.ok) {
        const items = Array.isArray(json) ? json : arr(asObj(json)?.data);
        const permissions: ChatV2PermissionRequest[] = [];
        for (const item of items) {
          const permission = asObj(item);
          if (!permission) continue;
          const id = str(permission.id);
          if (!id) continue;
          permissions.push({ id, sessionId, action: str(permission.action) ?? "permission", resources: arr(permission.resources).map(String), message: str(permission.message), metadata: asObj(permission.metadata) ?? undefined });
        }
        const stateKey = `${projectName}::${sessionId}`;
        const reconciled = reconcilePending(this.adapter.state(projectName, sessionId).pendingPermissions, permissions, this.emptyPermissionStreak.get(stateKey) ?? 0);
        this.emptyPermissionStreak.set(stateKey, reconciled.emptyStreak);
        this.adapter.replacePendingPermissions(projectName, sessionId, reconciled.items);
      }
    } catch { /* keep the visible card */ }

    // Derive the run status from authoritative server state, never from "an assistant message
    // exists". `/api/session/active` is the live signal; `outcome` is the terminal outcome.
    // `time.busy > time.idle` is NOT reliable: OpenCode only updates `time.idle` for some runs,
    // so an old completed session can keep busy > idle forever.
    const active = await this.fetchActiveSessions(server);
    // From here on everything is synchronous, so the snapshot cannot miss a prompt that was
    // accepted between the history fetch and this point.
    const pending = this.adapter.localMessages(projectName, sessionId);
    for (const message of pending) {
      if (!messages.some((item) => item.id === message.id)) messages.push(message);
    }
    const awaitingDelivery = pending.some((message) => message.status === "pending");
    const infoTime = asObj(sessionInfo?.time);
    const busyAt = num(infoTime?.busy);
    const idleAt = num(infoTime?.idle);
    const outcome = str(sessionInfo?.outcome);
    const hasPending = state.pendingPermissions.length > 0 || state.pendingQuestions.length > 0;
    const running = active ? active.has(sessionId) : (busyAt !== undefined && (idleAt === undefined || busyAt > idleAt));
    const reconciled = this.adapter.seedSnapshot(projectName, sessionId, messages);
    if (historyOk) this.historyLoaded.add(`${projectName}::${sessionId}`);
    const hasStreaming = reconciled.some((message) => message.role === "assistant" && message.status === "streaming");
    let status: ChatV2RunStatus;
    if (running) status = "running";
    else if (hasPending) status = "needs-input";
    else if (outcome === "failed") status = "failed";
    else if (outcome === "interrupted") status = "cancelled";
    else if (outcome === "succeeded") status = "completed";
    else if (awaitingDelivery) status = "starting";
    else if (hasStreaming) status = "running";
    else if (reconciled.some((message) => message.role === "assistant")) status = "completed";
    else status = "idle";

    const nextState: ChatV2SessionState = {
      ...this.adapter.stateSnapshot(projectName, sessionId),
      status,
      error: status === "failed" ? (str(asObj(sessionInfo?.error)?.message) ?? state.error) : undefined,
    };
    // Whole-turn duration from OpenCode timestamps: the triggering user message and the turn's
    // idle marker (`time.idle` / idle message). Never derived from the final assistant message.
    const turnIdleAt = num(asObj(sessionInfo?.time)?.idle);
    const lastUser = [...historyMessages].reverse().find((message) => message.role === "user");
    if (!running && status !== "starting" && outcome && turnIdleAt !== undefined && lastUser?.createdAt !== undefined) {
      nextState.lastTurn = {
        startedAt: lastUser.createdAt,
        endedAt: turnIdleAt,
        durationMs: Math.max(0, turnIdleAt - lastUser.createdAt),
        outcome: outcome === "failed" ? "failed" : outcome === "interrupted" ? "cancelled" : "completed",
      };
    } else if (running || status === "starting") {
      nextState.lastTurn = undefined;
    }
    // The adapter now holds the reconciled timeline (history + live overlay).
    Object.assign(this.adapter.state(projectName, sessionId), nextState);

    const snapshot: ChatV2Snapshot = {
      projectName,
      sessionId,
      session: {
        id: sessionId,
        title: nextState.title ?? str(sessionInfo?.title),
        updatedAt: nextState.updatedAt ?? num(asObj(sessionInfo?.time)?.updated),
        ...(nextState.model ? { model: nextState.model } : {}),
      },
      messages: reconciled,
      state: nextState,
    };
    // Persist only the authoritative history; statuses/questions/permissions are never cached.
    if (this.cache && historyOk && historyComplete) {
      await this.cache.save({
        projectName,
        mode,
        sessionId,
        sessionUpdatedAt: num(asObj(sessionInfo?.time)?.updated) ?? nextState.updatedAt,
        title: snapshot.session?.title,
        model: nextState.model,
        messageCount: historyMessages.length,
        lastMessageId: historyMessages.at(-1)?.id,
        messages: historyMessages,
      }).catch((error) => this.log(`cache write failed sessionId=${sessionId}: ${this.errMsg(error)}`));
    }
    this.emit("event", { type: "snapshot", projectName, sessionId, source: "server", snapshot } satisfies ChatV2Event);
    return snapshot;
  }

  // ---------------------------------------------------------------------------------------
  // Prompting
  // ---------------------------------------------------------------------------------------

  /**
   * Emit the optimistic user row + `starting` status, before any network call.
   * Returns the client-generated message ID.
   */
  beginPrompt(projectName: string, sessionId: string, text: string): string {
    const messageId = `msg_${randomUUID().replace(/-/g, "")}`;
    const createdAt = Date.now();
    // A new user task: the previous run's duration must not linger in the UI.
    this.adapter.resetTurn(projectName, sessionId);
    this.adapter.addLocalUserMessage(projectName, sessionId, {
      id: messageId,
      sessionId,
      role: "user",
      status: "pending",
      createdAt,
      updatedAt: createdAt,
      source: "prompt",
      parts: [{ id: `${messageId}:text:0`, messageId, sessionId, kind: "text", text, createdAt }],
    });
    this.adapter.setStatus(projectName, sessionId, "starting");
    return messageId;
  }

  /** Remove an optimistic user row that OpenCode never accepted (stale session retry, failure). */
  dropPrompt(projectName: string, sessionId: string, messageId: string): void {
    this.adapter.dropLocalUserMessage(projectName, sessionId, messageId);
  }

  /**
   * Send a user prompt. The user message is rendered immediately (see `beginPrompt`) with a
   * client-generated OpenCode message ID (`^msg_`), which the prompt endpoint accepts and treats
   * as idempotent ("sending the same ID again returns the original item"). That keeps the
   * optimistic row identical to the message OpenCode later reports — no fake message and no
   * text-based reconciliation.
   */
  async prompt(
    projectName: string,
    cwd: string,
    sandboxExe: string | null,
    sessionId: string,
    text: string,
    messageId = this.beginPrompt(projectName, sessionId, text),
    model?: string,
  ): Promise<{ userMessageId: string }> {
    const mode = sandboxExe ? "sandbox" : "local";
    const createdAt = Date.now();

    try {
      const server = await this.ensureServer(projectName, cwd, sandboxExe);
      await server.ready;
      if (server.child.exitCode !== null || server.child.killed) {
        this.cleanupServer(server.key);
        throw new Error(`OpenCode serve process is not running before prompt (${mode}, pid=${server.child.pid ?? "unknown"}, url=${server.url || "(none)"}, cwd=${cwd}).`);
      }
      server.sessions.add(sessionId);
      // The model must be set on the session (the prompt body has no model field). Doing it before
      // every prompt also fixes sessions that were created earlier with the implicit default.
      const appliedModel = await this.applyModel(projectName, server, sessionId, model);
      const url = `${server.url}/api/session/${encodeURIComponent(sessionId)}/prompt`;
      this.log(`prompt start mode=${mode} pid=${server.child.pid ?? "unknown"} url=${url} sessionId=${sessionId} messageId=${messageId} chars=${text.length} model=${formatModelRef(appliedModel) ?? "(server default)"}`);
      const { res, bodyText, json } = await this.apiFetch(server, url, {
        method: "POST",
        headers: this.authHeaders(server, { "content-type": "application/json" }),
        body: JSON.stringify({ id: messageId, text, resume: true }),
      }, 30000);
      if (!res.ok) {
        const detail = bodyText.slice(0, 500);
        throw new Error(`Prompt request rejected by OpenCode server (${mode}, url=${url}, session=${sessionId}, status=${res.status})${detail ? `: ${detail}` : ""}`);
      }
      const info = asObj(asObj(json)?.data);
      const confirmedId = str(info?.id) ?? messageId;
      if (confirmedId !== messageId) {
        this.adapter.dropLocalUserMessage(projectName, sessionId, messageId);
      }
      this.adapter.confirmLocalUserMessage(projectName, sessionId, confirmedId, "pending", {
        id: confirmedId,
        sessionId,
        role: "user",
        status: "pending",
        createdAt: num(asObj(info?.time)?.created) ?? createdAt,
        parts: [{ id: `${confirmedId}:text:0`, messageId: confirmedId, sessionId, kind: "text", text: str(asObj(info?.payload)?.text) ?? text, createdAt }],
      });
      this.log(`prompt accepted mode=${mode} url=${url} sessionId=${sessionId} messageId=${confirmedId} status=${res.status}`);
      // Execution events may already have finished the turn; never regress a terminal status.
      if (this.adapter.state(projectName, sessionId).status === "starting") {
        this.adapter.setStatus(projectName, sessionId, "running");
      }
      return { userMessageId: confirmedId };
    } catch (error) {
      this.adapter.dropLocalUserMessage(projectName, sessionId, messageId);
      const err = error instanceof Error ? error : new Error(String(error));
      const wrapped = new Error(`Failed to send prompt to OpenCode server (${mode}, session=${sessionId}, cwd=${cwd}): ${this.errMsg(err)}`);
      const current = this.adapter.state(projectName, sessionId).status;
      if (current !== "completed" && current !== "cancelled") {
        this.adapter.setStatus(projectName, sessionId, "failed", wrapped.message);
      }
      this.log(`prompt failed ${wrapped.message}`);
      throw wrapped;
    }
  }

  async interrupt(projectName: string, cwd: string, sandboxExe: string | null, sessionId: string): Promise<void> {
    const mode = sandboxExe ? "sandbox" : "local";
    const server = await this.ensureServer(projectName, cwd, sandboxExe);
    await server.ready;
    const url = `${server.url}/api/session/${encodeURIComponent(sessionId)}/interrupt`;
    this.log(`interrupt start mode=${mode} url=${url} sessionId=${sessionId}`);
    try {
      const { res, bodyText } = await this.apiFetch(server, url, { method: "POST", headers: this.authHeaders(server) }, 10000);
      if (!res.ok && res.status !== 404) {
        throw new Error(`HTTP ${res.status}${bodyText ? `: ${bodyText.slice(0, 300)}` : ""}`);
      }
      const status = this.adapter.state(projectName, sessionId).status;
      if (status === "running" || status === "starting" || status === "waiting") {
        this.adapter.setStatus(projectName, sessionId, "cancelled");
      }
      this.log(`interrupt ok mode=${mode} url=${url} sessionId=${sessionId}`);
    } catch (error) {
      throw new Error(`Failed to interrupt OpenCode session (${mode}, url=${url}, session=${sessionId}): ${this.errMsg(error)}`);
    }
  }

  /**
   * Delete a session in OpenCode and drop every local trace (adapter state, cache, model cache).
   * A running session is interrupted first and given a short grace period; if OpenCode still
   * refuses the delete, the error is surfaced and the local record is left untouched.
   */
  async deleteSession(projectName: string, cwd: string, sandboxExe: string | null, sessionId: string): Promise<void> {
    const mode = sandboxExe ? "sandbox" : "local";
    const server = await this.ensureServer(projectName, cwd, sandboxExe);
    await server.ready;
    const url = `${server.url}/api/session/${encodeURIComponent(sessionId)}`;
    this.log(`delete session start mode=${mode} sessionId=${sessionId}`);
    try {
      const active = await this.fetchActiveSessions(server);
      const state = this.adapter.state(projectName, sessionId);
      const running = active
        ? active.has(sessionId)
        : state.status === "running" || state.status === "starting" || state.status === "waiting" || state.status === "needs-input";
      if (running) {
        this.log(`delete session interrupt first sessionId=${sessionId}`);
        await this.apiFetch(server, `${url}/interrupt`, { method: "POST", headers: this.authHeaders(server) }, 10000)
          .catch((error) => this.log(`delete session interrupt failed: ${this.errMsg(error)}`));
        for (let attempt = 0; attempt < 10; attempt++) {
          await new Promise((resolve) => setTimeout(resolve, 500));
          const current = await this.fetchActiveSessions(server);
          if (!current || !current.has(sessionId)) break;
        }
      }
      const { res, bodyText } = await this.apiFetch(server, url, { method: "DELETE", headers: this.authHeaders(server) }, 15000);
      if (!res.ok && res.status !== 404) {
        throw new Error(`HTTP ${res.status}${bodyText ? `: ${bodyText.slice(0, 300)}` : ""}`);
      }
    } catch (error) {
      throw new Error(`Failed to delete OpenCode session (${mode}, url=${url}, session=${sessionId}): ${this.errMsg(error)}`);
    }
    // OpenCode is gone (or already gone): drop local state and every cache entry for this session.
    this.adapter.resetSession(projectName, sessionId);
    this.historyLoaded.delete(`${projectName}::${sessionId}`);
    this.emptyFormStreak.delete(`${projectName}::${sessionId}`);
    this.emptyPermissionStreak.delete(`${projectName}::${sessionId}`);
    for (const mapKey of [...this.appliedModels.keys()]) {
      if (mapKey.endsWith(`::${sessionId}`)) this.appliedModels.delete(mapKey);
    }
    await this.cache?.removeKey(chatV2CacheKey(projectName, mode, sessionId));
    this.log(`delete session done mode=${mode} sessionId=${sessionId}`);
  }

  /** Drop a cached history entry (used when a session is deleted in either mode). */
  async clearCache(projectName: string, mode: "local" | "sandbox", sessionId: string): Promise<void> {
    await this.cache?.removeKey(chatV2CacheKey(projectName, mode, sessionId));
  }

  /**
   * Models available to the ACTIVE OpenCode server (same auth/config the server uses).
   * The string form matches the app's model setting: `providerID/modelID`.
   */
  async listModels(projectName: string, cwd: string, sandboxExe: string | null): Promise<string[]> {
    const server = await this.ensureServer(projectName, cwd, sandboxExe);
    await server.ready;
    const { res, bodyText, json } = await this.apiFetch(server, `${server.url}/api/model`, { method: "GET", headers: this.authHeaders(server) }, 15000);
    if (!res.ok) throw new Error(`OpenCode model list failed (HTTP ${res.status})${bodyText ? `: ${bodyText.slice(0, 300)}` : ""}`);
    const models = new Set<string>();
    for (const item of arr(asObj(json)?.data)) {
      const model = asObj(item);
      const providerID = str(model?.providerID);
      const id = str(model?.modelID) ?? str(model?.id);
      if (providerID && id) models.add(`${providerID}/${id}`);
    }
    return [...models].sort();
  }

  async replyPermission(projectName: string, cwd: string, sandboxExe: string | null, sessionId: string, requestId: string, reply: "once" | "always" | "reject"): Promise<void> {
    const mode = sandboxExe ? "sandbox" : "local";
    const server = await this.ensureServer(projectName, cwd, sandboxExe);
    await server.ready;
    const url = `${server.url}/api/session/${encodeURIComponent(sessionId)}/permission/${encodeURIComponent(requestId)}/reply`;
    this.log(`permission reply start mode=${mode} url=${url} requestId=${requestId} decision=${reply}`);
    try {
      const { res, bodyText } = await this.apiFetch(server, url, {
        method: "POST",
        headers: this.authHeaders(server, { "content-type": "application/json" }),
        body: JSON.stringify({ decision: reply }),
      }, 10000);
      if (!res.ok) throw new Error(`HTTP ${res.status}${bodyText ? `: ${bodyText.slice(0, 300)}` : ""}`);
      this.adapter.resolvePermission(projectName, sessionId, requestId);
      this.log(`permission reply ok mode=${mode} requestId=${requestId}`);
    } catch (error) {
      throw new Error(`Failed to reply to OpenCode permission (${mode}, url=${url}, requestId=${requestId}): ${this.errMsg(error)}`);
    }
  }

  async replyQuestion(projectName: string, cwd: string, sandboxExe: string | null, sessionId: string, questionId: string, answer: unknown): Promise<void> {
    const mode = sandboxExe ? "sandbox" : "local";
    const server = await this.ensureServer(projectName, cwd, sandboxExe);
    await server.ready;
    const url = `${server.url}/api/session/${encodeURIComponent(sessionId)}/form/${encodeURIComponent(questionId)}/reply`;
    this.log(`question reply start mode=${mode} url=${url} questionId=${questionId}`);
    try {
      const { res, bodyText } = await this.apiFetch(server, url, {
        method: "POST",
        headers: this.authHeaders(server, { "content-type": "application/json" }),
        body: JSON.stringify({ answer }),
      }, 15000);
      if (!res.ok) throw new Error(`HTTP ${res.status}${bodyText ? `: ${bodyText.slice(0, 300)}` : ""}`);
      this.adapter.resolveQuestion(projectName, sessionId, questionId);
      this.log(`question reply ok mode=${mode} questionId=${questionId}`);
    } catch (error) {
      throw new Error(`Failed to reply to OpenCode question (${mode}, url=${url}, questionId=${questionId}): ${this.errMsg(error)}`);
    }
  }

  shutdown() {
    for (const key of [...this.servers.keys()]) this.cleanupServer(key);
  }
}
