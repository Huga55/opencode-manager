import { app, BrowserWindow, clipboard, dialog, ipcMain, Menu, nativeImage, Notification, protocol, shell, Tray } from "electron";
import { autoUpdater } from "electron-updater";
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { constants, createReadStream, existsSync, watch, type FSWatcher } from "node:fs";
import { Readable } from "node:stream";
import { copyFile, cp, lstat, mkdir, readFile, readdir, realpath, rename, rmdir, stat, unlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { SyncStatus } from "./sync";
import { assertInsideProject, resolveProjectFilePath, resolveProjectMedia, safeFilePath } from "./media";
import { sandboxNameForCwd, type V2Event } from "./chatv2";
import { LogStore, type AppLogLine } from "./logs";
import { sortFileEntries } from "../src/fileSort";
import { ShellEnvResolver } from "./shell-env";
import {
  DEFAULT_MODEL,
  OpenCodeHost,
  projectPath,
  requireProjectSession,
  sandboxExecutable,
  sessionV2Id,
  setSessionV2Id,
  withDefaultModel,
  type AppState,
  type StoredProject,
} from "./host";

declare const __UPDATE_REPOSITORY__: string;

type FileEntry = { name: string; path: string; directory: boolean };

/**
 * Application log: every host/manager line goes to the in-memory tail (live log panel) and to
 * `userData/logs/opencode-manager.log`, so slow sessions can be diagnosed after the fact too.
 */
let logStore: LogStore | undefined;
let logBatch: AppLogLine[] = [];
let logBatchTimer: ReturnType<typeof setTimeout> | undefined;

function queueLogLine(line: AppLogLine) {
  logBatch.push(line);
  if (logBatchTimer) return;
  logBatchTimer = setTimeout(() => {
    logBatchTimer = undefined;
    const batch = logBatch;
    logBatch = [];
    if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send("log:lines", batch);
  }, 120);
  logBatchTimer.unref?.();
}

function appLog(message: string) {
  console.log(message);
  logStore?.push(message);
}

protocol.registerSchemesAsPrivileged([{
  scheme: "ocfile",
  privileges: { standard: true, secure: true, supportFetchAPI: true, corsEnabled: true, stream: true },
}]);

const gitBashCandidates = [
  process.env.PROGRAMFILES && path.join(process.env.PROGRAMFILES, "Git", "bin", "bash.exe"),
  process.env["PROGRAMFILES(X86)"] && path.join(process.env["PROGRAMFILES(X86)"], "Git", "bin", "bash.exe"),
  process.env.LOCALAPPDATA && path.join(process.env.LOCALAPPDATA, "Programs", "Git", "bin", "bash.exe"),
  ...(process.env.PATH ?? "").split(path.delimiter)
    .filter((entry) => /\\Git\\(cmd|bin)$/i.test(entry))
    .map((entry) => path.resolve(entry, "..", "bin", "bash.exe")),
].filter((candidate): candidate is string => Boolean(candidate));
const gitBashPath = gitBashCandidates.find(existsSync);
// The user's interactive Git Bash environment (proxies, PATH, provider vars), captured once and
// reused for every spawned command so the app routes exactly like their terminal does.
const shellEnv = new ShellEnvResolver({ bashPath: gitBashPath, log: (message) => console.log(`[shell] ${message}`) });

/** Locate Codex on Windows even when its npm/install PATH is missing from the Git Bash profile. */
function findCodexExecutable(): string | undefined {
  const explicit = process.env.CODEX_PATH?.trim();
  if (explicit) return explicit;
  if (process.platform !== "win32") return undefined;
  const candidates: string[] = [];
  for (const name of ["codex", "codex.cmd", "codex.exe"]) {
    try {
      const result = spawnSync("where.exe", [name], { encoding: "utf8", windowsHide: true, stdio: ["ignore", "pipe", "ignore"] });
      if (result.status === 0) {
        for (const line of (result.stdout ?? "").split(/\r?\n/)) {
          const value = line.trim();
          if (value) candidates.push(value);
        }
      }
    } catch { /* where.exe unavailable */ }
  }
  const env = process.env;
  if (env.APPDATA) {
    candidates.push(path.join(env.APPDATA, "npm", "codex.cmd"), path.join(env.APPDATA, "npm", "codex.exe"), path.join(env.APPDATA, "npm", "codex"));
  }
  if (env.LOCALAPPDATA) {
    candidates.push(
      path.join(env.LOCALAPPDATA, "Programs", "Codex", "codex.exe"),
      path.join(env.LOCALAPPDATA, "Programs", "codex", "codex.exe"),
      path.join(env.LOCALAPPDATA, "Microsoft", "WinGet", "Links", "codex.exe"),
      path.join(env.LOCALAPPDATA, "Microsoft", "WindowsApps", "codex.exe"),
    );
  }
  if (env.USERPROFILE) {
    candidates.push(
      path.join(env.USERPROFILE, ".local", "bin", "codex.exe"),
      path.join(env.USERPROFILE, ".cargo", "bin", "codex.exe"),
    );
  }
  const existing = [...new Set(candidates)].filter((candidate) => existsSync(candidate));
  return existing.find((candidate) => /\.(?:exe|cmd|bat)$/i.test(candidate)) ?? existing[0];
}

function checkCodexExecutable(executable: string, timeoutMs = 15_000): Promise<{ ok: boolean; diagnostic: string }> {
  return new Promise((resolve) => {
    let child: ChildProcess;
    try {
      child = process.platform === "win32" && /\.(?:cmd|bat)$/i.test(executable)
        ? spawn(process.env.ComSpec || "cmd.exe", ["/d", "/s", "/c", `""${executable}" --version"`], {
          windowsHide: true, windowsVerbatimArguments: true, stdio: ["ignore", "pipe", "pipe"],
        })
        : spawn(executable, ["--version"], { windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
    } catch (error) {
      resolve({ ok: false, diagnostic: `${executable}: ${diagnosticText(error)}` });
      return;
    }
    let stdout = "";
    let stderr = "";
    let settled = false;
    const finish = (result: { ok: boolean; diagnostic: string }) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(result);
    };
    const timer = setTimeout(() => {
      try { child.kill(); } catch { /* already gone */ }
      finish({ ok: false, diagnostic: `${executable}: version check timed out` });
    }, timeoutMs);
    child.stdout?.on("data", (chunk: Buffer) => { stdout += chunk.toString(); });
    child.stderr?.on("data", (chunk: Buffer) => { stderr += chunk.toString(); });
    child.once("error", (error) => finish({ ok: false, diagnostic: `${executable}: ${diagnosticText(error)}` }));
    child.once("close", (code) => {
      const text = (stdout.trim() || stderr.trim()).slice(0, 1000);
      if (code === 0) finish({ ok: true, diagnostic: text || `${executable} --version` });
      else finish({ ok: false, diagnostic: `${executable}: ${text || `exit ${code ?? "unknown"}`}` });
    });
  });
}
/** Locate the Antigravity CLI (`agy`) on Windows; AGY_PATH overrides discovery. */
function findAgyExecutable(): string | undefined {
  const explicit = process.env.AGY_PATH?.trim();
  if (explicit) return explicit;
  if (process.platform !== "win32") return undefined;
  const candidates: string[] = [];
  for (const name of ["agy", "agy.exe", "agy.cmd"]) {
    try {
      const result = spawnSync("where.exe", [name], { encoding: "utf8", windowsHide: true, stdio: ["ignore", "pipe", "ignore"] });
      if (result.status === 0) {
        for (const line of (result.stdout ?? "").split(/\r?\n/)) {
          const value = line.trim();
          if (value) candidates.push(value);
        }
      }
    } catch { /* where.exe unavailable */ }
  }
  const env = process.env;
  if (env.LOCALAPPDATA) {
    candidates.push(
      path.join(env.LOCALAPPDATA, "agy", "bin", "agy.exe"),
      path.join(env.LOCALAPPDATA, "Programs", "Antigravity", "agy.exe"),
      path.join(env.LOCALAPPDATA, "Programs", "Antigravity", "bin", "agy.exe"),
    );
  }
  if (env.APPDATA) {
    candidates.push(path.join(env.APPDATA, "npm", "agy.cmd"), path.join(env.APPDATA, "npm", "agy.exe"), path.join(env.APPDATA, "npm", "agy"));
  }
  if (env.USERPROFILE) {
    candidates.push(
      path.join(env.USERPROFILE, ".local", "bin", "agy.exe"),
      path.join(env.USERPROFILE, ".antigravity", "bin", "agy.exe"),
    );
  }
  const existing = [...new Set(candidates)].filter((candidate) => existsSync(candidate));
  return existing.find((candidate) => /\.(?:exe|cmd|bat)$/i.test(candidate)) ?? existing[0];
}

function runExecutableCapture(executable: string, args: string[], timeoutMs = 15_000): Promise<{ code: number | null; stdout: string; stderr: string; error?: string }> {
  return new Promise((resolve) => {
    let child: ChildProcess;
    try {
      child = process.platform === "win32" && /\.(?:cmd|bat)$/i.test(executable)
        ? spawn(process.env.ComSpec || "cmd.exe", ["/d", "/s", "/c", `""${executable}" ${args.map((arg) => `"${arg.replace(/"/g, '""')}"`).join(" ")}`], {
          windowsHide: true, windowsVerbatimArguments: true, stdio: ["ignore", "pipe", "pipe"],
        })
        : spawn(executable, args, { windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
    } catch (error) {
      resolve({ code: null, stdout: "", stderr: "", error: diagnosticText(error) });
      return;
    }
    let stdout = "";
    let stderr = "";
    let settled = false;
    const finish = (result: { code: number | null; stdout: string; stderr: string; error?: string }) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(result);
    };
    const timer = setTimeout(() => {
      try { child.kill(); } catch { /* gone */ }
      finish({ code: null, stdout, stderr, error: `${executable} ${args.join(" ")} timed out` });
    }, timeoutMs);
    child.stdout?.on("data", (chunk: Buffer) => { stdout += chunk.toString(); });
    child.stderr?.on("data", (chunk: Buffer) => { stderr += chunk.toString(); });
    child.once("error", (error) => finish({ code: null, stdout, stderr, error: diagnosticText(error) }));
    child.once("close", (code) => finish({ code, stdout, stderr }));
  });
}

async function checkAgyExecutable(executable: string, timeoutMs = 15_000): Promise<{ ok: boolean; signedIn?: boolean; diagnostic: string }> {
  const version = await runExecutableCapture(executable, ["--version"], timeoutMs);
  if (version.error || version.code !== 0) {
    const text = (version.stdout.trim() || version.stderr.trim()).slice(0, 1000);
    return { ok: false, diagnostic: `${executable}: ${version.error ?? text ?? `exit ${version.code ?? "unknown"}`}` };
  }
  const versionText = (version.stdout.trim() || version.stderr.trim()).slice(0, 500);
  const status = await runExecutableCapture(executable, ["login", "--status"], Math.min(timeoutMs, 10_000));
  let signedIn: boolean | undefined;
  let authText = "";
  if (!status.error) {
    const statusOutput = (status.stdout.trim() || status.stderr.trim());
    if (status.code === 0) {
      signedIn = true;
      authText = statusOutput.slice(0, 300) || "signed in";
    } else if (/unknown|unrecognized|unsupported|invalid.*(?:flag|argument|option|command).*status/i.test(statusOutput)) {
      signedIn = undefined;
    } else {
      signedIn = false;
      authText = statusOutput.slice(0, 300) || "not signed in";
    }
  }
  return {
    ok: true,
    ...(signedIn !== undefined ? { signedIn } : {}),
    diagnostic: [versionText, authText].filter(Boolean).join(" · "),
  };
}

const children = new Map<string, ChildProcess>();
let projectFileWatch: { projectName: string; watcher: FSWatcher; timer?: NodeJS.Timeout } | undefined;
let fileWatchRequest = 0;
let mainWindow: BrowserWindow | undefined;
let tray: Tray | undefined;
let quitting = false;
let readyToQuit = false;
let trayReady = false;
let shutdownStarted = false;

let host: OpenCodeHost | undefined;
function getHost(): OpenCodeHost {
  if (!host) throw new Error("OpenCode host is not ready.");
  return host;
}
const loadState = (): Promise<AppState> => getHost().loadState();
const saveState = (state: AppState): Promise<void> => getHost().saveState(state);
const publishSyncSnapshot = (): Promise<void> => getHost().publishSyncSnapshot();

function stopProjectFileWatch(): void {
  if (!projectFileWatch) return;
  if (projectFileWatch.timer) clearTimeout(projectFileWatch.timer);
  try {
    projectFileWatch.watcher.close();
  } catch { /* already closed */ }
  projectFileWatch = undefined;
}

async function startProjectFileWatch(projectName: string): Promise<void> {
  const request = ++fileWatchRequest;
  stopProjectFileWatch();
  const state = await loadState();
  if (request !== fileWatchRequest) return;
  if (!state.workspacePath) throw new Error("Choose a projects folder first.");
  if (!state.projects.some((project) => project.name === projectName)) throw new Error("Project not found.");
  const root = projectPath(state.workspacePath, projectName);
  const notify = () => {
    if (request !== fileWatchRequest || !mainWindow || mainWindow.isDestroyed()) return;
    mainWindow.webContents.send("files:changed", { projectName });
  };
  try {
    const watcher = watch(root, { recursive: true }, (_eventType, filename) => {
      const relative = filename ? String(filename) : "";
      const segments = relative.split(/[\\/]+/).filter(Boolean);
      if (segments.includes(".git")) return;
      if (!projectFileWatch || projectFileWatch.watcher !== watcher) return;
      if (projectFileWatch.timer) clearTimeout(projectFileWatch.timer);
      projectFileWatch.timer = setTimeout(() => {
        if (projectFileWatch?.watcher === watcher) projectFileWatch.timer = undefined;
        notify();
      }, 180);
    });
    watcher.on("error", (error) => {
      appLog(`[files] watcher error project=${projectName}: ${error instanceof Error ? error.message : String(error)}`);
      if (projectFileWatch?.watcher === watcher) stopProjectFileWatch();
    });
    projectFileWatch = { projectName, watcher };
  } catch (error) {
    appLog(`[files] could not watch project=${projectName}: ${error instanceof Error ? error.message : String(error)}`);
  }
}

function sendTerminalOutput(
  projectName: string,
  runId: string,
  text: string,
  stream: "command" | "stdout" | "stderr" | "system",
): void {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  mainWindow.webContents.send("terminal:output", { projectName, runId, text, stream });
}

function isInteractiveShellWarning(line: string): boolean {
  return /^bash: (?:cannot set terminal process group \(-1\): Inappropriate ioctl for device|no job control in this shell)$/.test(line.trim());
}

function stripInteractiveShellWarnings(output: string): string {
  return output.split(/\r?\n/).filter((line) => !isInteractiveShellWarning(line)).join("\n").trim();
}

async function runBash(command: string, cwd: string, onData?: (text: string) => void, timeoutMs?: number, interactive = false): Promise<string> {
  if (!gitBashPath) throw new Error("Git Bash is not installed. Install Git for Windows to continue.");
  const launch = await shellEnv.launch(command, interactive);
  return new Promise((resolve, reject) => {
    const child = spawn(gitBashPath, launch.args, { cwd, env: launch.env, windowsHide: true });
    let output = "";
    let settled = false;
    const timer = timeoutMs === undefined ? undefined : setTimeout(() => {
      if (settled) return;
      settled = true;
      child.kill();
      const partialOutput = interactive ? stripInteractiveShellWarnings(output) : output.trim();
      reject(new Error(`Command timed out after ${Math.ceil(timeoutMs / 1000)} seconds.${partialOutput ? `\n${partialOutput}` : ""}`));
    }, timeoutMs);
    const cleanup = () => {
      if (timer) clearTimeout(timer);
    };
    child.stdout.on("data", (chunk: Buffer) => {
      const text = chunk.toString();
      output += text;
      onData?.(text);
    });
    child.stderr.on("data", (chunk: Buffer) => {
      const text = chunk.toString();
      output += text;
      onData?.(text);
    });
    child.once("error", (error) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(error);
    });
    child.once("close", (code) => {
      if (settled) return;
      settled = true;
      cleanup();
      const result = interactive ? stripInteractiveShellWarnings(output) : output.trim();
      if (code === 0) resolve(result);
      else reject(new Error(result || `Command failed with exit code ${code}`));
    });
  });
}

function quoteShell(value: string): string {
  return `'${value.replace(/'/g, "'\\''")}'`;
}


function sandboxCommand(state: AppState): string {
  // The executable may be an absolute Windows path (`C:\…\sbx.exe`). Git Bash treats backslashes
  // as escapes, so it must be quoted or the path collapses to `C:Users…sbx.exe` (code 127).
  return `${quoteShell(sandboxExecutable(state))} run`;
}

function diagnosticText(error: unknown): string {
  const text = error instanceof Error ? error.message : String(error);
  return text.length > 1200 ? `${text.slice(0, 1197)}…` : text;
}


async function getEntries(directory: string, relative = ""): Promise<FileEntry[]> {
  const entries = await readdir(directory, { withFileTypes: true });
  return sortFileEntries(entries
    .filter((entry) => entry.name !== ".git")
    .map((entry) => ({
      name: entry.name,
      path: path.posix.join(relative, entry.name),
      directory: entry.isDirectory(),
    })));
}

function createWindow(): void {
  mainWindow = new BrowserWindow({
    width: 1440,
    height: 920,
    minWidth: 960,
    minHeight: 640,
    backgroundColor: "#0d0f12",
    icon: path.join(__dirname, "../../assets/app-icon.ico"),
    title: "OpenCode Manager",
    webPreferences: {
      preload: path.join(__dirname, "../preload/preload.js"),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      // Keep CSS pixels at 1:1 with the OS display scale (Chromium still applies devicePixelRatio).
      // Readability is tuned in src/style.css tokens, not by an implicit zoom factor.
      zoomFactor: 1,
    },
  });

  // Let the app's own window read the clipboard through `navigator.clipboard.read()` — Chromium
  // decodes browser "Copy image" formats reliably, which the new Electron main-process clipboard
  // API does not always expose as image MIME types on Windows.
  const windowSession = mainWindow.webContents.session;
  const allowClipboard = (webContents: unknown, permission: string) =>
    (permission === "clipboard-read" || permission === "clipboard-sanitized-write") && webContents === mainWindow?.webContents;
  windowSession.setPermissionCheckHandler((webContents, permission) => allowClipboard(webContents, permission));
  windowSession.setPermissionRequestHandler((webContents, permission, callback) => callback(allowClipboard(webContents, permission)));
  if (process.env.ELECTRON_RENDERER_URL) {
    void mainWindow.loadURL(process.env.ELECTRON_RENDERER_URL);
  } else {
    void mainWindow.loadFile(path.join(__dirname, "../renderer/index.html"));
  }
  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    void shell.openExternal(url);
    return { action: "deny" };
  });
  mainWindow.on("close", (event) => {
    if (quitting || !trayReady) return;
    event.preventDefault();
    mainWindow?.hide();
  });
}

function showMainWindow(): void {
  if (!mainWindow || mainWindow.isDestroyed()) createWindow();
  if (!mainWindow) return;
  if (mainWindow.isMinimized()) mainWindow.restore();
  mainWindow.show();
  mainWindow.focus();
}

async function createMediaPreview(request: {
  filePath: string;
  projectName: string;
  path: string;
  maxEdge: number;
}): Promise<{ data: Buffer; mime: string } | undefined> {
  const { filePath, projectName, path: requestedPath, maxEdge } = request;
  try {
    const image = nativeImage.createFromPath(filePath);
    if (!image.isEmpty()) {
      const { width, height } = image.getSize();
      const scale = Math.min(1, maxEdge / Math.max(width, height));
      if (scale >= 1) return undefined;
      const resized = image.resize({
        width: Math.max(1, Math.round(width * scale)),
        height: Math.max(1, Math.round(height * scale)),
        quality: "good",
      });
      const data = resized.toJPEG(72);
      if (data.length) return { data, mime: "image/jpeg" };
    }
  } catch {
    /* fall back to the Chromium decoder for formats nativeImage does not support */
  }
  if (!mainWindow || mainWindow.isDestroyed()) return undefined;
  try {
    const url = `ocfile://media?project=${encodeURIComponent(projectName)}&path=${encodeURIComponent(requestedPath)}`;
    const script = `(async () => {
      try {
        const response = await fetch(${JSON.stringify(url)}, { mode: "cors" });
        if (!response.ok) return "";
        const blob = await response.blob();
        const bitmap = await createImageBitmap(blob);
        const scale = Math.min(1, ${maxEdge} / Math.max(bitmap.width, bitmap.height));
        if (!Number.isFinite(scale) || scale >= 1) return "";
        const width = Math.max(1, Math.round(bitmap.width * scale));
        const height = Math.max(1, Math.round(bitmap.height * scale));
        const canvas = document.createElement("canvas");
        canvas.width = width;
        canvas.height = height;
        const context = canvas.getContext("2d");
        if (!context) return "";
        context.drawImage(bitmap, 0, 0, width, height);
        bitmap.close?.();
        return canvas.toDataURL("image/jpeg", 0.72);
      } catch {
        return "";
      }
    })()`;
    const dataUrl = await Promise.race([
      mainWindow.webContents.executeJavaScript(script, true),
      new Promise<string>((resolve) => {
        const timer = setTimeout(() => resolve(""), 8_000);
        timer.unref?.();
      }),
    ]);
    const match = typeof dataUrl === "string"
      ? /^data:(image\/[a-z0-9.+-]+);base64,(.+)$/i.exec(dataUrl)
      : null;
    if (!match) return undefined;
    return { data: Buffer.from(match[2]!, "base64"), mime: match[1]! };
  } catch {
    return undefined;
  }
}

function createTray(): void {
  if (tray) return;
  try {
    const iconPath = path.join(__dirname, "../../assets/app-icon.ico");
    const image = nativeImage.createFromPath(iconPath);
    tray = new Tray(image.isEmpty() ? nativeImage.createEmpty() : image.resize({ width: 16, height: 16 }));
  } catch (error) {
    console.error(`[tray] could not create tray: ${error instanceof Error ? error.message : String(error)}`);
    return;
  }
  trayReady = true;
  tray.setToolTip("OpenCode Manager");
  tray.setContextMenu(Menu.buildFromTemplate([
    { label: "Open", click: () => showMainWindow() },
    { type: "separator" },
    { label: "Quit", click: () => app.quit() },
  ]));
  tray.on("double-click", () => showMainWindow());
}

async function shutdownAll(): Promise<void> {
  if (shutdownStarted) return;
  shutdownStarted = true;
  stopProjectFileWatch();
  for (const [key, child] of children) {
    try { child.kill(); } catch { /* already gone */ }
    children.delete(key);
  }
  await host?.shutdown();
}

// A second instance would try to bind the sync port again and break sharing for both windows.
const singleInstance = app.requestSingleInstanceLock();
if (!singleInstance) {
  app.quit();
} else {
  app.on("second-instance", () => {
    showMainWindow();
  });
}

app.whenReady().then(async () => {
  if (!singleInstance) return;
  logStore = new LogStore(path.join(app.getPath("userData"), "logs", "opencode-manager.log"));
  logStore.on("line", (line: AppLogLine) => queueLogLine(line));
  logStore.push(`[app] OpenCode Manager ${app.getVersion()} starting (electron ${process.versions.electron}, ${process.platform})`);
  host = new OpenCodeHost({
    userDataPath: app.getPath("userData"),
    gitBashPath,
    log: (message) => appLog(message),
    createMediaPreview,
    codexPath: findCodexExecutable() ?? process.env.CODEX_PATH,
    geminiPath: findAgyExecutable() ?? process.env.AGY_PATH,
  });
  protocol.handle("ocfile", async (request) => {
    try {
      const url = new URL(request.url);
      const projectName = url.searchParams.get("project") ?? "";
      const relative = url.searchParams.get("path") ?? "";
      const state = await loadState();
      if (!state.projects.some((project) => project.name === projectName)) return new Response("Not found", { status: 404 });
      const root = projectPath(state.workspacePath, projectName);
      const media = await resolveProjectMedia(root, relative);
      const fileRealPath = media.filePath;
      const mime = media.mime;
      const size = media.size;
      const range = request.headers.get("range");
      if (range) {
        const match = /^bytes=(\d*)-(\d*)$/.exec(range);
        if (!match) return new Response("Invalid range", { status: 416, headers: { "content-range": `bytes */${size}` } });
        const start = match[1] ? Number(match[1]) : 0;
        const end = Math.min(match[2] ? Number(match[2]) : size - 1, size - 1);
        if (!Number.isFinite(start) || start > end || start >= size) {
          return new Response("Invalid range", { status: 416, headers: { "content-range": `bytes */${size}` } });
        }
        const stream = Readable.toWeb(createReadStream(fileRealPath, { start, end })) as unknown as ReadableStream;
        return new Response(stream, {
          status: 206,
          headers: {
            "content-type": mime,
            "content-length": String(end - start + 1),
            "content-range": `bytes ${start}-${end}/${size}`,
            "accept-ranges": "bytes",
            "access-control-allow-origin": "*",
          },
        });
      }
      const stream = Readable.toWeb(createReadStream(fileRealPath)) as unknown as ReadableStream;
      return new Response(stream, {
        headers: {
          "content-type": mime,
          "content-length": String(size),
          "accept-ranges": "bytes",
          "access-control-allow-origin": "*",
        },
      });
    } catch {
      return new Response("Not found", { status: 404 });
    }
  });
  host.on("v2-event", (event: V2Event) => {
    if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send("opencode:v2:event", event);
    // Desktop notification only when the main chat turn finishes. Child subagent updates and
    // parent state refreshes caused by a child/background job must not notify, and a parent
    // that still has active subagents or background jobs is not finished yet.
    if (event.type === "session" && event.notify !== false && !event.subagent
      && (event.state.status === "completed" || event.state.status === "failed" || event.state.status === "cancelled")) {
      const activeSubagents = event.state.subagents?.some((subagent) => subagent.status === "running" || subagent.status === "waiting");
      const activeJobs = event.state.backgroundJobs?.some((job) => job.status === "running");
      if (activeSubagents || activeJobs) return;
      if (!mainWindow?.isFocused() && Notification.isSupported()) {
        const body = event.state.status === "completed"
          ? "Response received"
          : event.state.status === "failed"
            ? "The session ended with an error"
            : "The session was stopped";
        new Notification({ title: `${event.projectName} · ${event.state.title ?? "OpenCode"}`, body }).show();
      }
    }
  });
  host.on("runtime", (status: import("./chatv2").V2RuntimeStatus) => {
    if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send("opencode:v2:runtime", status);
  });
  host.on("sync-status", (status: SyncStatus) => {
    if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send("sync:status", status);
  });
  host.on("session-read", (payload: { projectName: string; sessionId: string; seenAt: number }) => {
    if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send("session:read", payload);
  });
  const { syncError } = await host.initialize();
  Menu.setApplicationMenu(null);
  createWindow();
  createTray();
  if (syncError && mainWindow) {
    mainWindow.once("ready-to-show", () => {
      dialog.showErrorBox("Mobile sharing could not be restored", syncError);
    });
  }
  autoUpdater.on("update-available", (info) => {
    mainWindow?.webContents.send("app:update-status", `Downloading version ${info.version}…`);
    void autoUpdater.downloadUpdate().catch((error: unknown) => {
      const message = error instanceof Error ? error.message : String(error);
      mainWindow?.webContents.send("app:update-status", `Update download failed: ${message}`);
    });
  });
  autoUpdater.on("update-not-available", () => {
    mainWindow?.webContents.send("app:update-status", "You are using the latest version.");
  });
  autoUpdater.on("error", (error) => {
    mainWindow?.webContents.send("app:update-status", `Update failed: ${error.message}`);
  });
  autoUpdater.on("download-progress", (progress) => {
    mainWindow?.webContents.send("app:update-status", `Downloading update: ${Math.round(progress.percent)}%`);
  });
  autoUpdater.on("update-downloaded", (info) => {
    mainWindow?.webContents.send("app:update-status", `Update ${info.version} is ready to install.`);
  });
  const repository = __UPDATE_REPOSITORY__.split("/");
  if (repository.length === 2 && repository.every(Boolean)) {
    autoUpdater.setFeedURL({
      provider: "generic",
      url: `https://github.com/${repository[0]}/${repository[1]}/releases/latest/download`,
    });
    autoUpdater.autoDownload = false;
    autoUpdater.autoInstallOnAppQuit = true;
  }
});

app.on("window-all-closed", () => {
  // With a tray, closing the window only hides it: the host, OpenCode server and sync stay alive.
  // Without a tray (e.g. a headless display), keep the previous behaviour and quit.
  if (!trayReady) app.quit();
});

app.on("before-quit", (event) => {
  if (readyToQuit) return;
  event.preventDefault();
  if (quitting) return;
  quitting = true;
  void shutdownAll().finally(() => {
    readyToQuit = true;
    app.quit();
  });
});

app.on("activate", () => showMainWindow());

ipcMain.handle("sync:get-status", () => getHost().getSyncStatus());
ipcMain.handle("sync:start", () => getHost().startSync());
ipcMain.handle("sync:refresh-code", () => getHost().refreshPairingCode());
ipcMain.handle("sync:stop", () => getHost().stopSync());
ipcMain.handle("sync:revoke-device", (_event, deviceId: string) => getHost().revokeDevice(deviceId));
ipcMain.handle("sync:set-device-prompt-permission", (_event, deviceId: string, allowed: boolean) =>
  getHost().setDevicePromptPermission(deviceId, allowed));
ipcMain.handle("sync:test-notification", (_event, deviceId: string) => getHost().sendTestNotification(deviceId));

ipcMain.handle("voice:start-dictation", async (): Promise<{ ok: boolean; error?: string }> => {
  if (process.platform !== "win32") return { ok: false, error: "Desktop voice input uses Windows voice typing (Win+H)." };
  const script = [
    "$ErrorActionPreference='Stop'",
    "$sig = '[DllImport(\"user32.dll\")] public static extern void keybd_event(byte bVk, byte bScan, uint dwFlags, UIntPtr dwExtraInfo);'",
    "$k = Add-Type -MemberDefinition $sig -Name Keyboard -Namespace Win32 -PassThru",
    "$k::keybd_event(0x5B,0,0,[UIntPtr]::Zero)",
    "Start-Sleep -Milliseconds 40",
    "$k::keybd_event(0x48,0,0,[UIntPtr]::Zero)",
    "Start-Sleep -Milliseconds 40",
    "$k::keybd_event(0x48,0,2,[UIntPtr]::Zero)",
    "$k::keybd_event(0x5B,0,2,[UIntPtr]::Zero)",
  ].join("; ");
  const encoded = Buffer.from(script, "utf16le").toString("base64");
  return await new Promise((resolve) => {
    const child = spawn("powershell.exe", ["-NoProfile", "-EncodedCommand", encoded], { windowsHide: true });
    let stderr = "";
    child.stderr.on("data", (chunk: Buffer) => { stderr += chunk.toString(); });
    child.once("error", (error) => resolve({ ok: false, error: error.message }));
    child.once("close", (code) => resolve(code === 0
      ? { ok: true }
      : { ok: false, error: stderr.trim() || `Windows voice typing could not be started (exit code ${code ?? "unknown"}).` }));
  });
});

ipcMain.handle("sync:allow-firewall", async (): Promise<{ ok: boolean; error?: string }> => {
  if (process.platform !== "win32") return { ok: false, error: "Windows Firewall is only available on Windows." };
  const script = [
    "$ErrorActionPreference='Stop'",
    "Remove-NetFirewallRule -DisplayName 'OpenCode Manager Sync' -ErrorAction SilentlyContinue",
    "New-NetFirewallRule -DisplayName 'OpenCode Manager Sync' -Direction Inbound -Protocol TCP -LocalPort 47621 -Action Allow -Profile Any -RemoteAddress LocalSubnet,100.64.0.0/10 | Out-Null",
  ].join("; ");
  const encode = (value: string) => Buffer.from(value, "utf16le").toString("base64");
  const outer = `Start-Process powershell.exe -Verb RunAs -Wait -ArgumentList '-NoProfile','-EncodedCommand','${encode(script)}'`;
  return await new Promise((resolve) => {
    const child = spawn("powershell.exe", ["-NoProfile", "-EncodedCommand", encode(outer)], { windowsHide: true });
    let stderr = "";
    child.stderr.on("data", (chunk: Buffer) => { stderr += chunk.toString(); });
    child.once("error", (error) => resolve({ ok: false, error: error.message }));
    child.once("close", (code) => resolve(code === 0
      ? { ok: true }
      : { ok: false, error: stderr.trim() || `Firewall setup was cancelled or failed (exit code ${code ?? "unknown"}).` }));
  });
});

ipcMain.handle("app:get-state", async () => {
  const state = await loadState();
  if (state.workspacePath) {
    const directories = await readdir(state.workspacePath, { withFileTypes: true });
    const known = new Set(state.projects.map((project) => project.name));
    for (const directory of directories) {
      if (directory.isDirectory() && !known.has(directory.name)) {
        state.projects.push({ name: directory.name, model: DEFAULT_MODEL, sessions: [], activeSessionId: "" });
      }
    }
    if (state.projects.some((project) => !known.has(project.name))) await saveState(state);
  }
  const projects = await Promise.all(state.projects.map(async (project) => {
    const location = projectPath(state.workspacePath, project.name);
    let files: FileEntry[] = [];
    try {
      files = await getEntries(location);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
    return { ...project, files };
  }));
  return { ...state, projects, gitBashInstalled: Boolean(gitBashPath), version: app.getVersion() };
});

ipcMain.handle("workspace:choose", async () => {
  const result = await dialog.showOpenDialog({ properties: ["openDirectory", "createDirectory"] });
  if (result.canceled || !result.filePaths[0]) return null;
  const state = await loadState();
  if (state.workspacePath) state.workspaceProjects[state.workspacePath] = state.projects;
  state.workspacePath = result.filePaths[0];
  state.projects = withDefaultModel(state.workspaceProjects[state.workspacePath] ?? []);
  await saveState(state);
  publishSyncSnapshot();
  return state.workspacePath;
});

ipcMain.handle("workspace:set", async (_event, directory: string) => {
  const resolved = path.resolve(directory);
  await mkdir(resolved, { recursive: true });
  const state = await loadState();
  if (state.workspacePath) state.workspaceProjects[state.workspacePath] = state.projects;
  state.workspacePath = resolved;
  state.projects = withDefaultModel(state.workspaceProjects[resolved] ?? []);
  await saveState(state);
  publishSyncSnapshot();
  return resolved;
});

ipcMain.handle("app:set-sandbox", async (_event, sandbox: boolean) => {
  const state = await loadState();
  state.sandbox = sandbox;
  await saveState(state);
});

ipcMain.handle("app:set-sandbox-limits", async (_event, memory: string, cpus: number) => {
  await getHost().setSandboxLimits(memory, cpus);
});

ipcMain.handle("app:set-history-page-sizes", async (_event, initial: number, older: number) => {
  await getHost().setHistoryPageSizes(initial, older);
});

ipcMain.handle("project:recreate-sandbox", async (_event, projectName: string, memory: string, cpus: number) => {
  await getHost().recreateProjectSandbox(projectName, memory, cpus);
});

ipcMain.handle("sandbox:choose-executable", async () => {
  const result = await dialog.showOpenDialog({
    title: "Select the SBX executable",
    properties: ["openFile"],
    filters: [{ name: "Windows executable", extensions: ["exe"] }],
  });
  if (result.canceled || !result.filePaths[0]) return null;
  const selected = result.filePaths[0];
  const state = await loadState();
  state.sandboxPath = selected;
  await saveState(state);
  return selected;
});

ipcMain.handle("project:create", async (_event, name: string) => {
  const state = await loadState();
  if (!state.workspacePath) throw new Error("Choose a projects folder first.");
  const normalized = name.trim();
  if (!normalized || normalized === "." || normalized === ".." || /[<>:"/\\|?*\x00-\x1f]/.test(normalized)) {
    throw new Error("Enter a valid project name.");
  }
  const destination = projectPath(state.workspacePath, normalized);
  await mkdir(destination, { recursive: false });
  const project: StoredProject = {
    name: normalized,
    model: DEFAULT_MODEL,
    sessions: [],
    activeSessionId: "",
  };
  state.projects.push(project);
  await saveState(state);
  publishSyncSnapshot();
  return { ...project, files: [] };
});

ipcMain.handle("project:open", async (_event, name: string) => {
  const state = await loadState();
  const project = state.projects.find((item) => item.name === name);
  if (!project) throw new Error("Project not found.");
  return { ...project, files: await getEntries(projectPath(state.workspacePath, name)) };
});

ipcMain.handle("file:list-directory", async (_event, projectName: string, relative: string) => {
  const state = await loadState();
  if (!state.projects.some((project) => project.name === projectName)) throw new Error("Project not found.");
  const root = projectPath(state.workspacePath, projectName);
  const location = safeFilePath(root, relative);
  const [rootRealPath, locationRealPath, info] = await Promise.all([
    realpath(root),
    realpath(location),
    stat(location),
  ]);
  const relativeToRoot = path.relative(rootRealPath, locationRealPath);
  if (relativeToRoot === ".." || relativeToRoot.startsWith(`..${path.sep}`) || path.isAbsolute(relativeToRoot)) {
    throw new Error("File path is outside the project.");
  }
  if (!info.isDirectory()) throw new Error("This item is not a folder.");
  const relativeDirectory = path.relative(root, location).split(path.sep).join("/");
  return getEntries(locationRealPath, relativeDirectory);
});

ipcMain.handle("file:watch", async (_event, projectName: string | null) => {
  if (!projectName) {
    fileWatchRequest += 1;
    stopProjectFileWatch();
    return;
  }
  await startProjectFileWatch(projectName);
});

ipcMain.handle("session:create", async (_event, projectName: string, backend?: "opencode" | "codex" | "gemini") => getHost().createSession(projectName, "New session", false, backend));

ipcMain.handle("session:select", async (_event, projectName: string, sessionId: string) =>
  getHost().selectSession(projectName, sessionId));

ipcMain.handle("session:delete", async (_event, projectName: string, sessionId: string) =>
  getHost().deleteSession(projectName, sessionId));

ipcMain.handle("session:mark-seen", (_event, projectName: string, sessionId: string) =>
  getHost().markSessionSeen(projectName, sessionId));

ipcMain.handle("session:rename", async (_event, projectName: string, sessionId: string, title: string) =>
  getHost().renameSession(projectName, sessionId, title));

ipcMain.handle("project:set-keep-sandbox-alive", async (_event, projectName: string, enabled: boolean) =>
  getHost().setProjectKeepSandboxAlive(projectName, enabled));

ipcMain.handle("project:set-favorite", async (_event, projectName: string, favorite: boolean) =>
  getHost().setProjectFavorite(projectName, favorite));

ipcMain.handle("project:set-codex-effort", async (_event, projectName: string, effort: string) =>
  getHost().setProjectCodexEffort(projectName, effort));

ipcMain.handle("project:set-codex-service-tier", async (_event, projectName: string, tier: string) =>
  getHost().setProjectCodexServiceTier(projectName, tier));

ipcMain.handle("project:set-codex-summary", async (_event, projectName: string, summary: string) =>
  getHost().setProjectCodexSummary(projectName, summary));

ipcMain.handle("project:set-codex-sandbox", async (_event, projectName: string, sandbox: string) =>
  getHost().setProjectCodexSandbox(projectName, sandbox));

ipcMain.handle("project:set-gemini-mode", async (_event, projectName: string, mode: string) =>
  getHost().setProjectGeminiMode(projectName, mode));

ipcMain.handle("project:set-gemini-effort", async (_event, projectName: string, effort: string) =>
  getHost().setProjectGeminiEffort(projectName, effort));

ipcMain.handle("project:set-gemini-sandbox", async (_event, projectName: string, enabled: boolean) =>
  getHost().setProjectGeminiSandbox(projectName, enabled));

ipcMain.handle("project:set-gemini-auto-compact", async (_event, projectName: string, value: string) =>
  getHost().setProjectGeminiAutoCompact(projectName, value));

ipcMain.handle("session:set-group", async (_event, projectName: string, sessionId: string, group: string) =>
  getHost().setSessionGroup(projectName, sessionId, group));

ipcMain.handle("session:rename-group", async (_event, projectName: string, from: string, to: string) =>
  getHost().renameSessionGroup(projectName, from, to));

ipcMain.handle("file:create", async (_event, projectName: string, name: string) => {
  const state = await loadState();
  if (!state.projects.some((project) => project.name === projectName)) throw new Error("Project not found.");
  const root = projectPath(state.workspacePath, projectName);
  const destination = safeFilePath(root, name.trim());
  if (destination === root || !name.trim()) throw new Error("Enter a file name.");
  const [rootRealPath, parentRealPath] = await Promise.all([realpath(root), realpath(path.dirname(destination))]);
  assertInsideProject(rootRealPath, parentRealPath);
  const safeDestination = path.join(parentRealPath, path.basename(destination));
  await writeFile(safeDestination, "", { flag: "wx" });
  return { path: path.relative(rootRealPath, safeDestination).split(path.sep).join("/"), content: "" };
});

ipcMain.handle("file:create-directory", async (_event, projectName: string, name: string) => {
  const state = await loadState();
  if (!state.projects.some((project) => project.name === projectName)) throw new Error("Project not found.");
  const root = projectPath(state.workspacePath, projectName);
  const destination = safeFilePath(root, name.trim());
  if (destination === root || !name.trim()) throw new Error("Enter a folder name.");
  const [rootRealPath, parentRealPath] = await Promise.all([realpath(root), realpath(path.dirname(destination))]);
  assertInsideProject(rootRealPath, parentRealPath);
  const safeDestination = path.join(parentRealPath, path.basename(destination));
  await mkdir(safeDestination, { recursive: false });
  return { name: path.basename(safeDestination), path: path.relative(rootRealPath, safeDestination).split(path.sep).join("/"), directory: true };
});

ipcMain.handle("file:read", async (_event, projectName: string, relative: string) => {
  const state = await loadState();
  const root = projectPath(state.workspacePath, projectName);
  const location = safeFilePath(root, relative);
  const info = await stat(location);
  if (!info.isFile()) throw new Error("This item is not a file.");
  const buffer = await readFile(location);
  // Any text-like file is editable, regardless of extension. Reject binaries by a NUL byte or
  // a cluster of control characters in the first block.
  let controlBytes = 0;
  for (const byte of buffer.subarray(0, Math.min(buffer.length, 8192))) {
    if (byte === 0) return { editable: false, content: "" };
    if (byte < 7 || (byte > 13 && byte < 32)) controlBytes += 1;
  }
  if (controlBytes > 4) return { editable: false, content: "" };
  return { editable: true, content: buffer.toString("utf8") };
});

ipcMain.handle("file:open-external", async (_event, projectName: string, relative: string) => {
  const state = await loadState();
  if (!state.projects.some((project) => project.name === projectName)) throw new Error("Project not found.");
  if (!state.workspacePath) throw new Error("Choose a projects folder first.");
  const root = projectPath(state.workspacePath, projectName);
  const locationRealPath = await resolveProjectFilePath(root, relative);
  const error = await shell.openPath(locationRealPath);
  if (error) throw new Error(error);
});

ipcMain.handle("file:write", async (_event, projectName: string, relative: string, content: string) => {
  const state = await loadState();
  const location = safeFilePath(projectPath(state.workspacePath, projectName), relative);
  await writeFile(location, content, "utf8");
});

async function deleteEntryRecursive(target: string): Promise<void> {
  const info = await lstat(target);
  if (!info.isDirectory()) {
    await unlink(target);
    return;
  }
  const children = await readdir(target);
  for (const child of children) {
    await deleteEntryRecursive(path.join(target, child));
  }
  await rmdir(target);
}

ipcMain.handle("file:delete", async (_event, projectName: string, relative: string) => {
  const state = await loadState();
  const root = projectPath(state.workspacePath, projectName);
  const location = safeFilePath(root, relative);
  const [rootRealPath, parentRealPath] = await Promise.all([
    realpath(root),
    realpath(path.dirname(location)),
  ]);
  const parentRelative = path.relative(rootRealPath, parentRealPath);
  if (parentRelative === ".." || parentRelative.startsWith(`..${path.sep}`) || path.isAbsolute(parentRelative)) {
    throw new Error("File path is outside the project.");
  }
  await deleteEntryRecursive(path.join(parentRealPath, path.basename(location)));
});

ipcMain.handle("file:transfer", async (_event, projectName: string, source: string, destinationDirectory: string, move: boolean) => {
  const state = await loadState();
  if (!state.projects.some((project) => project.name === projectName)) throw new Error("Project not found.");
  const root = projectPath(state.workspacePath, projectName);
  const sourcePath = safeFilePath(root, source);
  const destinationPath = safeFilePath(root, destinationDirectory);
  const [rootRealPath, sourceRealPath, destinationRealPath] = await Promise.all([
    realpath(root),
    realpath(sourcePath),
    realpath(destinationPath),
  ]);
  assertInsideProject(rootRealPath, sourceRealPath);
  assertInsideProject(rootRealPath, destinationRealPath);
  const destinationInfo = await stat(destinationRealPath);
  if (!destinationInfo.isDirectory()) throw new Error("Destination is not a folder.");
  const sourceInfo = await lstat(sourceRealPath);
  if (sourceInfo.isSymbolicLink()) throw new Error("Cannot move or copy symbolic links.");
  if (sourceInfo.isDirectory()) {
    const relative = path.relative(sourceRealPath, destinationRealPath);
    if (!relative || (!relative.startsWith("..") && !path.isAbsolute(relative))) {
      throw new Error("Cannot move or copy a folder into itself.");
    }
  }
  const target = path.join(destinationRealPath, path.basename(sourceRealPath));
  if (existsSync(target)) throw new Error("An item with the same name already exists in the destination folder.");
  if (move) await rename(sourceRealPath, target);
  else await cp(sourceRealPath, target, { recursive: sourceInfo.isDirectory(), errorOnExist: true, force: false });
  return {
    name: path.basename(target),
    path: path.relative(rootRealPath, target).split(path.sep).join("/"),
    directory: sourceInfo.isDirectory(),
  } satisfies FileEntry;
});

ipcMain.handle("clipboard:write-text", async (_event, text: string) => {
  await clipboard.writeText(String(text));
  return true;
});

ipcMain.handle("file:rename", async (_event, projectName: string, source: string, newName: string) => {
  const state = await loadState();
  if (!state.projects.some((project) => project.name === projectName)) throw new Error("Project not found.");
  const root = projectPath(state.workspacePath, projectName);
  const sourcePath = safeFilePath(root, source);
  const trimmed = newName.trim();
  if (!trimmed || trimmed === "." || trimmed === ".." || /[<>:"/\\|?*\x00-\x1f]/.test(trimmed)) {
    throw new Error("Enter a valid file name.");
  }
  const rootRealPath = await realpath(root);
  let sourceRealPath: string;
  try {
    sourceRealPath = await realpath(sourcePath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      throw new Error(`File or folder no longer exists: ${source}. Refresh the file tree and try again.`);
    }
    throw error;
  }
  assertInsideProject(rootRealPath, sourceRealPath);
  const parentRealPath = await realpath(path.dirname(sourceRealPath));
  const target = path.join(parentRealPath, trimmed);
  assertInsideProject(rootRealPath, target);
  if (existsSync(target)) throw new Error("An item with this name already exists.");
  const info = await lstat(sourceRealPath).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") {
      throw new Error(`File or folder no longer exists: ${source}. Refresh the file tree and try again.`);
    }
    throw error;
  });
  if (info.isSymbolicLink()) throw new Error("Cannot rename symbolic links.");
  await rename(sourceRealPath, target);
  return {
    name: trimmed,
    path: path.relative(rootRealPath, target).split(path.sep).join("/"),
    directory: info.isDirectory(),
  } satisfies FileEntry;
});

/**
 * Windows shell clipboard contents that Electron's W3C-style clipboard API does not expose:
 * the CF_HDROP file list (files copied in Explorer) and a bitmap (screenshots, "Copy image" in
 * some browsers/dialogs). Read through PowerShell on an STA thread; images are saved to a temp
 * PNG and returned as the path to clean up after reading. Any failure means "nothing there".
 */
async function readWindowsClipboard(): Promise<{ files: string[]; imagePath?: string }> {
  if (process.platform !== "win32") return { files: [] };
  const script = [
    "$ErrorActionPreference = 'Stop'",
    "[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false)",
    "$OutputEncoding = [Console]::OutputEncoding",
    "Add-Type -AssemblyName System.Windows.Forms",
    "Add-Type -AssemblyName System.Drawing",
    "$files = $null",
    "for ($i = 0; $i -lt 5 -and $null -eq $files; $i++) { try { $files = [System.Windows.Forms.Clipboard]::GetFileDropList() } catch { Start-Sleep -Milliseconds 80 } }",
    "if ($files -and $files.Count -gt 0) { foreach ($file in $files) { [Console]::Out.WriteLine('FILE:' + $file) }; exit 0 }",
    "$image = $null",
    "for ($i = 0; $i -lt 5 -and $null -eq $image; $i++) { try { if ([System.Windows.Forms.Clipboard]::ContainsImage()) { $image = [System.Windows.Forms.Clipboard]::GetImage() } } catch { Start-Sleep -Milliseconds 80 } }",
    "if ($null -ne $image) { $path = Join-Path ([System.IO.Path]::GetTempPath()) ('opencode-paste-' + [guid]::NewGuid().ToString('N') + '.png'); $image.Save($path, [System.Drawing.Imaging.ImageFormat]::Png); [Console]::Out.WriteLine('IMAGE:' + $path) }",
  ].join("\n");
  // `-EncodedCommand` (UTF-16LE base64) avoids every Windows command-line quoting hazard.
  const encoded = Buffer.from(script, "utf16le").toString("base64");
  try {
    const output = await new Promise<string>((resolve, reject) => {
      const child = spawn("powershell.exe", ["-NoLogo", "-NoProfile", "-NonInteractive", "-STA", "-EncodedCommand", encoded], { windowsHide: true });
      let stdout = "";
      let stderr = "";
      child.stdout.on("data", (chunk: Buffer) => { stdout += chunk.toString("utf8"); });
      child.stderr.on("data", (chunk: Buffer) => { stderr += chunk.toString(); });
      child.once("error", reject);
      child.once("close", (code) => code === 0
        ? resolve(stdout)
        : reject(new Error(stderr.trim() || `PowerShell exited with code ${code ?? "unknown"}`)));
    });
    const files: string[] = [];
    let imagePath: string | undefined;
    for (const rawLine of output.split(/\r?\n/)) {
      const line = rawLine.replace(/^\uFEFF/, "").trim();
      if (line.startsWith("FILE:")) files.push(line.slice(5));
      else if (line.startsWith("IMAGE:")) imagePath = line.slice(6);
    }
    return { files, ...(imagePath ? { imagePath } : {}) };
  } catch (error) {
    appLog(`[clipboard] shell clipboard unavailable: ${error instanceof Error ? error.message : String(error)}`);
    return { files: [] };
  }
}

/** `name`, then `name (2)`, `name (3)`… — like Explorer, so paste never fails on a collision. */
function uniqueChildName(directory: string, name: string): string {
  if (!existsSync(path.join(directory, name))) return name;
  const extension = path.extname(name);
  const base = extension ? name.slice(0, -extension.length) : name;
  for (let index = 2; index < 1_000; index++) {
    const candidate = `${base} (${index})${extension}`;
    if (!existsSync(path.join(directory, candidate))) return candidate;
  }
  throw new Error("Could not find a free file name in the destination folder.");
}

/** Recursively copy one clipboard entry (never following symlinks, skipping `.git`). */
async function copyClipboardEntry(
  rootRealPath: string,
  directoryRealPath: string,
  source: string,
  name: string,
  topLevel = true,
): Promise<FileEntry> {
  const sourceInfo = await lstat(source).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") throw new Error(`The clipboard item no longer exists: ${source}`);
    throw error;
  });
  if (sourceInfo.isSymbolicLink()) throw new Error(`Cannot paste symbolic link: ${source}`);
  if (!sourceInfo.isFile() && !sourceInfo.isDirectory()) throw new Error(`Cannot paste unsupported item: ${source}`);
  if (topLevel && sourceInfo.isDirectory()) {
    const sourceRealPath = await realpath(source);
    if (directoryRealPath === sourceRealPath || directoryRealPath.startsWith(`${sourceRealPath}${path.sep}`)) {
      throw new Error("Cannot paste a folder into itself.");
    }
  }
  const target = path.join(directoryRealPath, uniqueChildName(directoryRealPath, name));
  assertInsideProject(rootRealPath, target);
  if (sourceInfo.isDirectory()) {
    await mkdir(target);
    for (const child of await readdir(source, { withFileTypes: true })) {
      if (child.name === ".git") continue;
      await copyClipboardEntry(rootRealPath, target, path.join(source, child.name), child.name, false);
    }
  } else {
    await copyFile(source, target, constants.COPYFILE_EXCL);
  }
  return {
    name: path.basename(target),
    path: path.relative(rootRealPath, target).split(path.sep).join("/"),
    directory: sourceInfo.isDirectory(),
  };
}

/** Validate the paste destination and return real paths inside the project. */
async function resolvePasteDestination(projectName: string, destinationDirectory: string): Promise<{ rootRealPath: string; destinationRealPath: string }> {
  const state = await loadState();
  if (!state.projects.some((project) => project.name === projectName)) throw new Error("Project not found.");
  const root = projectPath(state.workspacePath, projectName);
  const destination = safeFilePath(root, destinationDirectory);
  const [rootRealPath, destinationRealPath] = await Promise.all([realpath(root), realpath(destination)]);
  assertInsideProject(rootRealPath, destinationRealPath);
  const info = await stat(destinationRealPath);
  if (!info.isDirectory()) throw new Error("Destination is not a folder.");
  return { rootRealPath, destinationRealPath };
}

function imageExtensionForMime(mime: string | undefined): string {
  switch (mime) {
    case "image/jpeg":
    case "image/jpg":
      return ".jpg";
    case "image/webp":
      return ".webp";
    case "image/gif":
      return ".gif";
    case "image/bmp":
      return ".bmp";
    default:
      return ".png";
  }
}

/** Write pasted bytes into the folder with a timestamp name and Explorer-like collision suffix. */
async function writePastedBytes(rootRealPath: string, destinationRealPath: string, data: Uint8Array, extension: string): Promise<FileEntry> {
  const stamp = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
  const name = uniqueChildName(destinationRealPath, `pasted-${stamp}${extension}`);
  const target = path.join(destinationRealPath, name);
  assertInsideProject(rootRealPath, target);
  await writeFile(target, data, { flag: "wx" });
  return {
    name,
    path: path.relative(rootRealPath, target).split(path.sep).join("/"),
    directory: false,
  };
}

/**
 * Image bytes read in the renderer through `navigator.clipboard.read()` (Chromium decodes
 * browser "Copy image" formats reliably, including images the main-process clipboard API or
 * PowerShell cannot decode).
 */
ipcMain.handle("file:paste-image", async (
  _event,
  projectName: string,
  destinationDirectory: string,
  bytes: Uint8Array | ArrayBuffer,
  mime?: string,
): Promise<FileEntry[]> => {
  const data = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  if (!data.byteLength) throw new Error("Clipboard image is empty.");
  if (data.byteLength > 64 * 1024 * 1024) throw new Error("Clipboard image is too large (limit 64 MB).");
  const { rootRealPath, destinationRealPath } = await resolvePasteDestination(projectName, destinationDirectory);
  const entry = await writePastedBytes(rootRealPath, destinationRealPath, data, imageExtensionForMime(mime));
  appLog(`[clipboard] pasted image source=renderer bytes=${data.byteLength} file=${entry.path}`);
  return [entry];
});

ipcMain.handle("file:paste-clipboard", async (_event, projectName: string, destinationDirectory: string): Promise<FileEntry[]> => {
  const { rootRealPath, destinationRealPath } = await resolvePasteDestination(projectName, destinationDirectory);
  appLog(`[clipboard] paste request project=${projectName} dir=${destinationDirectory || "(root)"} platform=${process.platform}`);

  const items = await clipboard.read().catch((error: unknown) => {
    appLog(`[clipboard] clipboard.read() failed: ${error instanceof Error ? error.message : String(error)}`);
    return [];
  });
  appLog(`[clipboard] async items=${items.map((item) => item.types.join("+")).join(" | ") || "(none)"}`);

  // 1) Files exposed as a URI list (some apps/shells only publish file:// URIs).
  for (const item of items) {
    if (!item.types.includes("text/uri-list")) continue;
    const blob = await item.getType("text/uri-list").catch(() => null);
    if (!blob || typeof (blob as Blob).text !== "function") continue;
    const list = await (blob as Blob).text().catch(() => "");
    const paths: string[] = [];
    for (const line of list.split(/\r?\n/)) {
      const value = line.trim();
      if (!value || value.startsWith("#") || !value.startsWith("file://")) continue;
      try { paths.push(fileURLToPath(value)); } catch { /* not a local file */ }
    }
    if (paths.length) {
      const entries: FileEntry[] = [];
      for (const source of paths) {
        entries.push(await copyClipboardEntry(rootRealPath, destinationRealPath, source, path.basename(source)));
      }
      return entries;
    }
  }

  // 2) Windows shell clipboard: Explorer's file list (CF_HDROP) and bitmap images (CF_DIB), which
  //    the W3C-style Electron clipboard does not always publish as URI/image MIME types.
  let data: Buffer | undefined;
  let extension = ".png";
  const shellClipboard = await readWindowsClipboard();
  if (shellClipboard.files.length) {
    const entries: FileEntry[] = [];
    for (const source of shellClipboard.files) {
      entries.push(await copyClipboardEntry(rootRealPath, destinationRealPath, source, path.basename(source)));
    }
    return entries;
  }
  if (shellClipboard.imagePath) {
    const imagePath = shellClipboard.imagePath;
    try {
      data = await readFile(imagePath);
    } catch (error) {
      appLog(`[clipboard] could not read the pasted image: ${error instanceof Error ? error.message : String(error)}`);
      data = undefined;
    } finally {
      await unlink(imagePath).catch(() => undefined);
    }
  }

  // 3) Image from the async clipboard items (webp/jpeg and platforms without the shell path).
  if (!data) {
    for (const item of items) {
      const imageType = item.types.find((type) => type.startsWith("image/"));
      if (!imageType) continue;
      const blob = await item.getType(imageType).catch(() => null);
      // Electron returns its own Blob implementation, so structural checks beat `instanceof Blob`.
      if (!blob || typeof (blob as Blob).arrayBuffer !== "function") continue;
      data = Buffer.from(await (blob as Blob).arrayBuffer());
      extension = imageType === "image/jpeg" ? ".jpg" : imageType === "image/webp" ? ".webp" : ".png";
      break;
    }
  }

  // 4) Plain text. A single path (Explorer's "Copy as path") is pasted as that file/folder.
  if (!data) {
    const text = await clipboard.readText();
    if (!text) throw new Error("Clipboard has no files, image or text to paste.");
    const asPath = text.trim().replace(/^"(.*)"$/s, "$1");
    if (!/[\r\n]/.test(asPath) && asPath && existsSync(asPath)) {
      return [await copyClipboardEntry(rootRealPath, destinationRealPath, asPath, path.basename(asPath))];
    }
    data = Buffer.from(text, "utf8");
    extension = ".txt";
  }
  const entry = await writePastedBytes(rootRealPath, destinationRealPath, data, extension);
  appLog(`[clipboard] pasted file source=main bytes=${data.byteLength} file=${entry.path}`);
  return [entry];
});

ipcMain.handle(
  "file:add-dropped",
  async (
    _event,
    projectName: string,
    files: Array<{ sourcePath: string; relativePath: string }>,
    relativeDirectory = "",
  ) => {
    const state = await loadState();
    if (!state.projects.some((project) => project.name === projectName)) throw new Error("Project not found.");
    if (!Array.isArray(files) || typeof relativeDirectory !== "string") throw new Error("Invalid dropped files.");
    const root = projectPath(state.workspacePath, projectName);
    const targetDirectory = safeFilePath(root, relativeDirectory);
    const [rootRealPath, targetRealPath, targetInfo] = await Promise.all([
      realpath(root),
      realpath(targetDirectory),
      stat(targetDirectory),
    ]);
    assertInsideProject(rootRealPath, targetRealPath);
    if (!targetInfo.isDirectory()) throw new Error("This item is not a folder.");

    const copyEntry = async (source: string, destination: string): Promise<FileEntry> => {
      const sourceInfo = await lstat(source);
      if (sourceInfo.isSymbolicLink()) throw new Error(`Cannot import symbolic link: ${source}`);
      const destinationParent = await realpath(path.dirname(destination));
      assertInsideProject(rootRealPath, destinationParent);
      const safeDestination = path.join(destinationParent, path.basename(destination));
      if (sourceInfo.isDirectory()) {
        await mkdir(safeDestination, { recursive: false });
        for (const child of await readdir(source, { withFileTypes: true })) {
          if (child.name === ".git") continue;
          await copyEntry(path.join(source, child.name), path.join(safeDestination, child.name));
        }
        return {
          name: path.basename(safeDestination),
          path: path.relative(rootRealPath, safeDestination).split(path.sep).join("/"),
          directory: true,
        };
      }
      if (!sourceInfo.isFile()) throw new Error(`Cannot import unsupported file system entry: ${source}`);
      await copyFile(source, safeDestination, constants.COPYFILE_EXCL);
      return {
        name: path.basename(safeDestination),
        path: path.relative(rootRealPath, safeDestination).split(path.sep).join("/"),
        directory: false,
      };
    };

    const ensureSafeDirectory = async (directory: string) => {
      const relative = path.relative(targetRealPath, directory);
      assertInsideProject(targetRealPath, directory);
      let current = targetRealPath;
      for (const segment of relative.split(path.sep).filter(Boolean)) {
        current = path.join(current, segment);
        try {
          await mkdir(current);
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
        }
        const info = await lstat(current);
        if (info.isSymbolicLink() || !info.isDirectory()) throw new Error("Cannot import files through a project symlink.");
        const currentRealPath = await realpath(current);
        assertInsideProject(rootRealPath, currentRealPath);
        current = currentRealPath;
      }
    };
    const imported = new Map<string, FileEntry>();
    for (const file of files) {
      if (
        !file || typeof file.sourcePath !== "string" || typeof file.relativePath !== "string" ||
        path.isAbsolute(file.relativePath) ||
        file.relativePath.split(/[\\/]/).some((segment) => !segment || segment === "." || segment === "..")
      ) {
        throw new Error("Invalid dropped file path.");
      }
      const segments = file.relativePath.split(/[\\/]/);
      if (segments.includes(".git")) continue;
      const destination = safeFilePath(targetRealPath, file.relativePath);
      await ensureSafeDirectory(path.dirname(destination));
      const copied = await copyEntry(file.sourcePath, destination);
      const topName = segments[0];
      const topRelativePath = path.relative(rootRealPath, path.join(targetRealPath, topName)).split(path.sep).join("/");
      const existing = imported.get(topName);
      imported.set(topName, {
        name: topName,
        path: topRelativePath,
        directory: Boolean(existing?.directory || segments.length > 1 || copied.directory),
      });
    }
    return [...imported.values()];
  },
);

ipcMain.handle("project:set-model", async (_event, projectName: string, model: string, backend?: "opencode" | "codex" | "gemini") =>
  getHost().setProjectModel(projectName, model, false, backend));
ipcMain.handle("project:set-backend", async (_event, projectName: string, backend: "opencode" | "codex" | "gemini") =>
  getHost().setProjectBackend(projectName, backend));
ipcMain.handle("session:set-backend", async (_event, projectName: string, sessionId: string, backend: "opencode" | "codex" | "gemini") =>
  getHost().setSessionBackend(projectName, sessionId, backend));
ipcMain.handle("session:set-codex-contractor", async (_event, projectName: string, codexSessionId: string, contractorSessionId: string, model?: string) =>
  getHost().setCodexContractor(projectName, codexSessionId, contractorSessionId, model));
ipcMain.handle("session:compact", async (_event, projectName: string, sessionId: string, sandbox: boolean) =>
  getHost().compactSession(projectName, sessionId, sandbox));
ipcMain.handle("project:git-diff", async (_event, projectName: string) =>
  getHost().getProjectDiff(projectName));

ipcMain.handle("sbx:info", async (_event, projectName: string) => {
  const state = await loadState();
  const project = state.projects.find((item) => item.name === projectName);
  if (!project) throw new Error("Project not found.");
  const cwd = projectPath(state.workspacePath, projectName);
  const name = sandboxNameForCwd(cwd);
  if (!state.sandbox) {
    return { ok: true, name, output: "Local mode — this project runs in a normal OpenCode process, without an SBX sandbox." };
  }
  const exe = quoteShell(sandboxExecutable(state));
  const sandbox = quoteShell(name);
  try {
    const inspect = await runBash(`${exe} inspect ${sandbox}`, cwd, undefined, 20_000, true);
    const memory = await runBash(`${exe} exec ${sandbox} free -h`, cwd, undefined, 20_000, true)
      .catch((error: unknown) => `free failed: ${diagnosticText(error)}`);
    const cpu = await runBash(`${exe} exec ${sandbox} top -b -n 1 | head -n 15`, cwd, undefined, 20_000, true)
      .catch((error: unknown) => `top failed: ${diagnosticText(error)}`);
    return {
      ok: true,
      name,
      output: `${inspect.trim()}\n\n=== MEMORY (free -h) ===\n${memory.trim()}\n\n=== CPU / PROCESSES (top) ===\n${cpu.trim()}`,
    };
  } catch (error) {
    return { ok: false, name, output: "", error: diagnosticText(error) };
  }
});

ipcMain.handle("opencode:models", async (_event, projectName: string) => {
  const state = await loadState();
  const root = projectPath(state.workspacePath, projectName);
  return (await runBash("opencode models", root)).split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
});

ipcMain.handle("opencode:check", async () => {
  const state = await loadState();
  if (!state.workspacePath) throw new Error("Choose a projects folder first.");
  if (!gitBashPath) return { opencode: false, sandbox: false, codex: false, gemini: false, geminiDiagnostic: "Git Bash is not installed.", codexDiagnostic: "Git Bash is not installed." };
  const root = state.workspacePath;
  const discoveredCodex = findCodexExecutable();
  const discoveredAgy = findAgyExecutable();
  const checkCodex = async (): Promise<{ ok: boolean; diagnostic: string; executable?: string }> => {
    if (discoveredCodex && (path.isAbsolute(discoveredCodex) || /[\\/]/.test(discoveredCodex))) {
      const direct = await checkCodexExecutable(discoveredCodex);
      if (direct.ok) return { ...direct, executable: discoveredCodex };
      // An absolute path found via `where.exe` may be a shim that needs the interactive Git Bash
      // environment (or may simply fail); fall back to the user's shell so working terminals match.
      const viaBash = await runBash("codex --version || codex.exe --version || codex.cmd --version", root, undefined, 15_000)
        .then((output) => ({ ok: true, diagnostic: output.trim() }), (error: unknown) => ({ ok: false, diagnostic: diagnosticText(error) }));
      if (viaBash.ok) return viaBash;
      return { ok: false, diagnostic: `${direct.diagnostic} | ${viaBash.diagnostic}` };
    }
    return runBash("codex --version || codex.exe --version || codex.cmd --version", root, undefined, 15_000)
      .then((output) => ({ ok: true, diagnostic: output.trim() }), (error: unknown) => ({ ok: false, diagnostic: diagnosticText(error) }));
  };
  const checkGemini = async (): Promise<{ ok: boolean; signedIn?: boolean; diagnostic: string; executable?: string }> => {
    if (discoveredAgy && (path.isAbsolute(discoveredAgy) || /[\\/]/.test(discoveredAgy))) {
      const direct = await checkAgyExecutable(discoveredAgy);
      if (direct.ok) return { ...direct, executable: discoveredAgy };
      const viaBash = await runBash("agy --version || agy.exe --version || agy.cmd --version", root, undefined, 15_000)
        .then((output) => ({ ok: true, diagnostic: output.trim() }), (error: unknown) => ({ ok: false, diagnostic: diagnosticText(error) }));
      if (viaBash.ok) return viaBash;
      return { ok: false, diagnostic: `${direct.diagnostic} | ${viaBash.diagnostic}` };
    }
    return runBash("agy --version || agy.exe --version || agy.cmd --version", root, undefined, 15_000)
      .then(async (output) => {
        const status = await runBash("agy login --status || agy.exe login --status", root, undefined, 10_000)
          .then((text) => ({ signedIn: true, text: text.trim() }), (error: unknown) => ({ signedIn: false, text: diagnosticText(error) }));
        return { ok: true, signedIn: status.signedIn, diagnostic: [output.trim(), status.text].filter(Boolean).join(" · ") };
      }, (error: unknown) => ({ ok: false, diagnostic: diagnosticText(error) }));
  };
  const [opencodeResult, sandboxResult, codexResult, geminiResult] = await Promise.all([
    runBash("command -v opencode && opencode --version", root, undefined, 15_000)
      .then((output) => ({ ok: true, diagnostic: output.trim() }), (error: unknown) => ({ ok: false, diagnostic: diagnosticText(error) })),
    runBash(`${sandboxCommand(state)} --help`, root, undefined, 15_000, true)
      .then((output) => ({ ok: true, diagnostic: output.trim() }), (error: unknown) => ({ ok: false, diagnostic: diagnosticText(error) })),
    checkCodex(),
    checkGemini(),
  ]);
  if (codexResult.ok) host?.setCodexPath(codexResult.executable);
  if (geminiResult.ok) host?.setGeminiPath(geminiResult.executable);
  return {
    opencode: opencodeResult.ok,
    sandbox: sandboxResult.ok,
    codex: codexResult.ok,
    gemini: geminiResult.ok,
    ...(geminiResult.signedIn !== undefined ? { geminiSignedIn: geminiResult.signedIn } : {}),
    opencodeDiagnostic: opencodeResult.diagnostic,
    sandboxDiagnostic: sandboxResult.diagnostic,
    codexDiagnostic: codexResult.diagnostic,
    geminiDiagnostic: geminiResult.diagnostic,
  };
});

ipcMain.handle("terminal:run", async (event, projectName: string, runId: string, command: string) => {
  const state = await loadState();
  if (!state.projects.some((project) => project.name === projectName)) {
    throw new Error("Project not found.");
  }
  if (!command.trim()) throw new Error("Enter a terminal command.");
  if (!gitBashPath) throw new Error("Git Bash is not installed. Install Git for Windows to continue.");
  const childKey = `terminal:${runId}`;
  if (children.has(childKey)) throw new Error("This terminal command is already running.");
  const child = spawn(gitBashPath, ["-lic", command], {
    cwd: projectPath(state.workspacePath, projectName),
    env: shellEnv.spawnEnv(),
    windowsHide: true,
  });
  children.set(childKey, child);
  const sendOutput = (text: string, stream: "stdout" | "stderr") => {
    event.sender.send("terminal:output", { projectName, runId, text, stream });
  };
  let pendingStderr = "";
  child.stdout.on("data", (chunk: Buffer) => {
    sendOutput(chunk.toString(), "stdout");
  });
  child.stderr.on("data", (chunk: Buffer) => {
    pendingStderr += chunk.toString();
    const lines = pendingStderr.split(/\r?\n/);
    pendingStderr = lines.pop() ?? "";
    const visibleLines = lines.filter((line) => !isInteractiveShellWarning(line));
    if (visibleLines.length) sendOutput(`${visibleLines.join("\n")}\n`, "stderr");
  });
  try {
    return await new Promise<number | null>((resolve, reject) => {
      child.once("error", reject);
      child.once("close", (code) => {
        if (pendingStderr && !isInteractiveShellWarning(pendingStderr)) sendOutput(pendingStderr, "stderr");
        resolve(code);
      });
    });
  } finally {
    children.delete(childKey);
  }
});

ipcMain.handle("terminal:cancel", (_event, runId: string) => {
  const child = children.get(`terminal:${runId}`);
  if (child) child.kill();
});

ipcMain.handle("app:check-updates", async () => {
  const repository = __UPDATE_REPOSITORY__.split("/");
  if (repository.length !== 2 || !repository.every(Boolean)) {
    throw new Error("Update checks are unavailable in this build. Configure GITHUB_REPOSITORY in the release workflow.");
  }
  const result = await autoUpdater.checkForUpdates();
  return { version: result?.updateInfo.version ?? app.getVersion() };
});

ipcMain.handle("app:install-update", () => autoUpdater.quitAndInstall(true, true));

ipcMain.handle("logs:get", (_event, limit?: number) => logStore?.tail(typeof limit === "number" ? limit : undefined) ?? []);
ipcMain.handle("logs:clear", async () => { await logStore?.clear(); });
ipcMain.handle("logs:open-folder", () => {
  if (logStore) shell.showItemInFolder(logStore.path);
});



ipcMain.handle("opencode:v2:ensure-session", async (_event, projectName: string, sessionId: string, sandbox: boolean) =>
  getHost().ensureV2Session(projectName, sessionId, sandbox));

ipcMain.handle("opencode:v2:get-snapshot", async (_event, projectName: string, sessionId: string, sandbox: boolean) =>
  getHost().getV2Snapshot(projectName, sessionId, sandbox));

ipcMain.handle("opencode:v2:load-older-history", async (_event, projectName: string, sessionId: string, sandbox: boolean) =>
  getHost().loadOlderV2History(projectName, sessionId, sandbox));

ipcMain.handle("opencode:v2:models", async (_event, projectName: string, sandbox: boolean, backend?: "opencode" | "codex" | "gemini") =>
  getHost().listV2Models(projectName, sandbox, backend));
ipcMain.handle("opencode:v2:model-catalog", async (_event, projectName: string, sandbox: boolean, backend?: "opencode" | "codex" | "gemini") =>
  getHost().listV2ModelCatalog(projectName, sandbox, backend));
ipcMain.handle("opencode:v2:auth-info", async (_event, projectName: string, sandbox: boolean, backend?: "opencode" | "codex" | "gemini") =>
  getHost().getV2AuthInfo(projectName, sandbox, backend));
ipcMain.handle("opencode:v2:restart", async (_event, projectName: string, sandbox: boolean) =>
  getHost().restartV2Server(projectName, sandbox));

ipcMain.handle("opencode:v2:prompt", async (_event, projectName: string, sessionId: string, prompt: string, sandbox: boolean, delivery?: "steer" | "queue") =>
  getHost().promptV2(projectName, sessionId, prompt, sandbox, false, delivery));

ipcMain.handle("opencode:v2:interrupt", async (_event, projectName: string, sessionId: string, sandbox: boolean) =>
  getHost().interruptV2(projectName, sessionId, sandbox));

ipcMain.handle("opencode:v2:reply-permission", async (_event, projectName: string, sessionId: string, requestId: string, reply: "once" | "always" | "reject", sandbox: boolean) =>
  getHost().replyPermissionV2(projectName, sessionId, requestId, reply, sandbox));

ipcMain.handle("opencode:v2:reply-question", async (_event, projectName: string, sessionId: string, questionId: string, answer: unknown, sandbox: boolean) =>
  getHost().replyQuestionV2(projectName, sessionId, questionId, answer, sandbox));
