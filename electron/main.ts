import { app, BrowserWindow, dialog, ipcMain, Menu, nativeImage, Notification, shell, Tray } from "electron";
import { autoUpdater } from "electron-updater";
import { spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { constants, existsSync } from "node:fs";
import { copyFile, lstat, mkdir, readFile, readdir, realpath, rename, stat, unlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { StringDecoder } from "node:string_decoder";
import type { SyncStatus } from "./sync";
import type { V2Event } from "./chatv2";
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
  type StoredMessage,
  type StoredSession,
  type StoredProject,
} from "./host";

declare const __UPDATE_REPOSITORY__: string;

type ChatActivity = { id: string; title: string; detail?: string; status: "running" | "completed" | "error" };
type ChatProgress = "launching" | "waiting" | "working";
type RawOutputCapture = {
  stdout: Buffer[];
  stderr: Buffer[];
  stdoutBytes: number;
  stderrBytes: number;
  stdoutTruncated: boolean;
  stderrTruncated: boolean;
};
type RawPromptOutput = {
  stdout: string;
  stderr: string;
  stdoutTruncated: boolean;
  stderrTruncated: boolean;
};
type PromptOutput = {
  projectName: string;
  sessionId: string;
  sessionTitle: string;
  messageId?: string;
  sourceDevice?: string;
  startedMessages?: StoredMessage[];
  text?: string;
  activity?: ChatActivity;
  progress?: ChatProgress;
  status?: StoredMessage["status"];
  rawOutputAvailable?: boolean;
  durationMs?: number;
};
type PromptOutputUpdate = Omit<PromptOutput, "projectName" | "sessionId" | "sessionTitle" | "messageId" | "sourceDevice">;
type FileEntry = { name: string; path: string; directory: boolean };
type JsonObject = Record<string, unknown>;

const rawOutputDirectory = path.join(app.getPath("userData"), "raw-output");
const maxRawOutputBytesPerStream = 5 * 1024 * 1024;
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
const children = new Map<string, ChildProcess>();
const cancelledPrompts = new Set<string>();
const activePromptSessions = new Set<string>();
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
const publishSyncSnapshot = (): void => getHost().publishSyncSnapshot();






function rawOutputFilePath(messageId: string): string {
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(messageId)) {
    throw new Error("Invalid raw output message ID.");
  }
  return path.join(rawOutputDirectory, `${messageId}.json`);
}

function captureRawOutput(capture: RawOutputCapture, stream: "stdout" | "stderr", chunk: Buffer): void {
  const bytesKey = stream === "stdout" ? "stdoutBytes" : "stderrBytes";
  const truncatedKey = stream === "stdout" ? "stdoutTruncated" : "stderrTruncated";
  const remaining = Math.max(0, maxRawOutputBytesPerStream - capture[bytesKey]);
  const captured = chunk.subarray(0, remaining);
  if (captured.length) {
    capture[stream].push(Buffer.from(captured));
    capture[bytesKey] += captured.length;
  }
  if (captured.length < chunk.length) capture[truncatedKey] = true;
}

async function writeRawOutput(messageId: string, capture: RawOutputCapture): Promise<void> {
  await mkdir(rawOutputDirectory, { recursive: true });
  const output: Record<string, string | boolean> = {
    stdout: Buffer.concat(capture.stdout).toString("base64"),
    stderr: Buffer.concat(capture.stderr).toString("base64"),
    stdoutTruncated: capture.stdoutTruncated,
    stderrTruncated: capture.stderrTruncated,
  };
  await writeFile(rawOutputFilePath(messageId), JSON.stringify(output), "utf8");
}

async function removeRawOutput(messageId: string): Promise<void> {
  try {
    await unlink(rawOutputFilePath(messageId));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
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

function stripTerminalControlSequences(value: string): string {
  return value
    .replace(/\u001b\][^\u0007]*(?:\u0007|\u001b\\)/g, "")
    .replace(/\u001b\[[0-?]*[ -/]*[@-~]/g, "")
    .replace(/\u001b\\/g, "")
    .replace(/\u0007/g, "");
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

function toGitBashPath(value: string): string {
  const resolved = path.resolve(value);
  if (/^[A-Za-z]:\\/.test(resolved)) {
    return `/${resolved[0].toLowerCase()}${resolved.slice(2).replace(/\\/g, "/")}`;
  }
  return resolved.replace(/\\/g, "/");
}


function sandboxCommand(state: AppState): string {
  // The executable may be an absolute Windows path (`C:\…\sbx.exe`). Git Bash treats backslashes
  // as escapes, so it must be quoted or the path collapses to `C:Users…sbx.exe` (code 127).
  return `${quoteShell(sandboxExecutable(state))} run`;
}

function asObject(value: unknown): JsonObject | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? value as JsonObject
    : null;
}

function stringValue(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

function diagnosticText(error: unknown): string {
  const text = error instanceof Error ? error.message : String(error);
  return text.length > 1200 ? `${text.slice(0, 1197)}…` : text;
}

function summarizeInput(value: unknown): string | undefined {
  const input = asObject(value);
  if (!input) return undefined;
  const summary = Object.entries(input)
    .filter(([key]) => /^(path|file_?path|directory|command|pattern|query|url|name|limit|offset)$/i.test(key))
    .map(([key, item]) => `${key}: ${typeof item === "string" ? item : JSON.stringify(item)}`)
    .join(" · ");
  return summary.length > 240 ? `${summary.slice(0, 237)}…` : summary || undefined;
}


function safeFilePath(root: string, relativePath: string): string {
  const target = path.resolve(root, relativePath);
  if (target !== root && !target.startsWith(`${root}${path.sep}`)) {
    throw new Error("File path is outside the project.");
  }
  return target;
}

function assertInsideProject(root: string, target: string): void {
  const relative = path.relative(root, target);
  if (relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
    throw new Error("File path is outside the project.");
  }
}

async function getEntries(directory: string, relative = ""): Promise<FileEntry[]> {
  const entries = await readdir(directory, { withFileTypes: true });
  return entries
    .filter((entry) => entry.name !== ".git")
    .map((entry) => ({
      name: entry.name,
      path: path.posix.join(relative, entry.name),
      directory: entry.isDirectory(),
    }))
    .sort((a, b) => Number(b.directory) - Number(a.directory) || a.name.localeCompare(b.name));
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
    },
  });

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
  for (const [key, child] of children) {
    try { child.kill(); } catch { /* already gone */ }
    children.delete(key);
  }
  await host?.shutdown();
}

app.whenReady().then(async () => {
  host = new OpenCodeHost({
    userDataPath: app.getPath("userData"),
    gitBashPath,
    log: (message) => console.log(message),
    onLegacyPrompt: async (request) => {
      const state = await getHost().loadState();
      if (children.has(request.sessionId)) throw new Error("Stop the running session before sending another prompt.");
      const window = mainWindow;
      if (!window || window.isDestroyed()) throw new Error("The desktop app is not ready.");
      await runPrompt(
        request.projectName,
        request.sessionId,
        request.prompt,
        state.sandbox,
        (output) => window.webContents.send("opencode:output", output),
        request.deviceName,
      );
    },
  });
  host.on("v2-event", (event: V2Event) => {
    if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send("opencode:v2:event", event);
  });
  host.on("sync-status", (status: SyncStatus) => {
    if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send("sync:status", status);
  });
  const { syncError } = await host.initialize();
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

ipcMain.handle("app:set-chat-version", async (_event, version: string) => {
  // The phone switches to the new history source immediately (no window dependency).
  getHost().setChatVersion(version === "v2" ? "v2" : "legacy");
});

ipcMain.handle("app:set-sandbox", async (_event, sandbox: boolean) => {
  const state = await loadState();
  state.sandbox = sandbox;
  await saveState(state);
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

ipcMain.handle("session:create", async (_event, projectName: string) => {
  const state = await loadState();
  const project = state.projects.find((item) => item.name === projectName);
  if (!project) throw new Error("Project not found.");
  const session: StoredSession = {
    id: `local_${randomUUID()}`,
    title: "New session",
    updatedAt: Date.now(),
    messages: [],
  };
  project.sessions.unshift(session);
  project.activeSessionId = session.id;
  await saveState(state);
  publishSyncSnapshot();
  return session;
});

ipcMain.handle("session:select", async (_event, projectName: string, sessionId: string) => {
  const state = await loadState();
  const project = state.projects.find((item) => item.name === projectName);
  if (!project?.sessions.some((session) => session.id === sessionId)) throw new Error("Session not found.");
  project.activeSessionId = sessionId;
  await saveState(state);
  publishSyncSnapshot();
});

ipcMain.handle("session:delete", async (_event, projectName: string, sessionId: string) => {
  const state = await loadState();
  const project = state.projects.find((item) => item.name === projectName);
  const sessionIndex = project?.sessions.findIndex((session) => session.id === sessionId) ?? -1;
  if (!project || sessionIndex < 0) throw new Error("Session not found.");
  if (children.has(sessionId)) throw new Error("Stop the running session before deleting it.");
  const session = project.sessions[sessionIndex];
  await getHost().deleteV2Session(projectName, sessionId, state.sandbox);
  for (const message of session.messages) {
    if (message.id && message.rawOutputAvailable) await removeRawOutput(message.id);
  }
  project.sessions.splice(sessionIndex, 1);
  if (project.activeSessionId === sessionId) {
    project.activeSessionId = project.sessions[0]?.id ?? "";
  }
  await saveState(state);
  publishSyncSnapshot();
});

ipcMain.handle("opencode:get-raw-output", async (_event, projectName: string, sessionId: string, messageId: string) => {
  const state = await loadState();
  const message = state.projects.find((item) => item.name === projectName)
    ?.sessions.find((item) => item.id === sessionId)
    ?.messages.find((item) => item.id === messageId && item.role === "assistant");
  if (!message?.rawOutputAvailable) throw new Error("Raw output is not available for this message.");

  const parsed: unknown = JSON.parse(await readFile(rawOutputFilePath(messageId), "utf8"));
  const stored = asObject(parsed);
  if (
    !stored ||
    typeof stored.stdout !== "string" ||
    typeof stored.stderr !== "string" ||
    typeof stored.stdoutTruncated !== "boolean" ||
    typeof stored.stderrTruncated !== "boolean"
  ) {
    throw new Error("Saved raw output is invalid.");
  }
  return {
    stdout: Buffer.from(stored.stdout, "base64").toString("utf8"),
    stderr: Buffer.from(stored.stderr, "base64").toString("utf8"),
    stdoutTruncated: stored.stdoutTruncated,
    stderrTruncated: stored.stderrTruncated,
  } satisfies RawPromptOutput;
});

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
  const supported = new Set([".txt", ".md", ".mdx", ".markdown", ".json", ".yaml", ".yml", ".toml", ".xml", ".csv", ".log", ".ini", ".js", ".ts", ".tsx", ".jsx", ".css", ".html", ".py", ".sh", ".sql"]);
  if (!supported.has(path.extname(location).toLowerCase())) {
    return { editable: false, content: "" };
  }
  return { editable: true, content: await readFile(location, "utf8") };
});

ipcMain.handle("file:write", async (_event, projectName: string, relative: string, content: string) => {
  const state = await loadState();
  const location = safeFilePath(projectPath(state.workspacePath, projectName), relative);
  await writeFile(location, content, "utf8");
});

ipcMain.handle("file:delete", async (_event, projectName: string, relative: string) => {
  const state = await loadState();
  const root = projectPath(state.workspacePath, projectName);
  const location = safeFilePath(root, relative);
  const [rootRealPath, parentRealPath, info] = await Promise.all([
    realpath(root),
    realpath(path.dirname(location)),
    lstat(location),
  ]);
  const parentRelative = path.relative(rootRealPath, parentRealPath);
  if (parentRelative === ".." || parentRelative.startsWith(`..${path.sep}`) || path.isAbsolute(parentRelative)) {
    throw new Error("File path is outside the project.");
  }
  if (!info.isFile()) throw new Error("This item is not a file.");
  await unlink(location);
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

ipcMain.handle("project:set-model", async (_event, projectName: string, model: string) => {
  const state = await loadState();
  const project = state.projects.find((item) => item.name === projectName);
  if (!project) throw new Error("Project not found.");
  project.model = model;
  await saveState(state);
});

ipcMain.handle("opencode:models", async (_event, projectName: string) => {
  const state = await loadState();
  const root = projectPath(state.workspacePath, projectName);
  return (await runBash("opencode models", root)).split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
});

ipcMain.handle("opencode:check", async () => {
  const state = await loadState();
  if (!state.workspacePath) throw new Error("Choose a projects folder first.");
  if (!gitBashPath) return { opencode: false, sandbox: false };
  const root = state.workspacePath;
  const [opencodeResult, sandboxResult] = await Promise.all([
    runBash("command -v opencode && opencode --version", root, undefined, 15_000)
      .then((output) => ({ ok: true, diagnostic: output.trim() }), (error: unknown) => ({ ok: false, diagnostic: diagnosticText(error) })),
    runBash(`${sandboxCommand(state)} --help`, root, undefined, 15_000, true)
      .then((output) => ({ ok: true, diagnostic: output.trim() }), (error: unknown) => ({ ok: false, diagnostic: diagnosticText(error) })),
  ]);
  return {
    opencode: opencodeResult.ok,
    sandbox: sandboxResult.ok,
    opencodeDiagnostic: opencodeResult.diagnostic,
    sandboxDiagnostic: sandboxResult.diagnostic,
  };
});

async function runPrompt(
  projectName: string,
  sessionId: string,
  prompt: string,
  sandbox: boolean,
  sendOutput: (output: PromptOutput) => void,
  sourceDevice?: string,
): Promise<void> {
  if (activePromptSessions.has(sessionId) || children.has(sessionId)) {
    throw new Error("Stop the running session before sending another prompt.");
  }
  activePromptSessions.add(sessionId);
  try {
    await runPromptInternal(projectName, sessionId, prompt, sandbox, sendOutput, sourceDevice);
  } finally {
    activePromptSessions.delete(sessionId);
  }
}

async function runPromptInternal(
  projectName: string,
  sessionId: string,
  prompt: string,
  sandbox: boolean,
  sendOutput: (output: PromptOutput) => void,
  sourceDevice?: string,
): Promise<void> {
  const state = await loadState();
  const project = state.projects.find((item) => item.name === projectName);
  const session = project?.sessions.find((item) => item.id === sessionId);
  if (!project || !session) throw new Error("Select a valid project session.");
  if (children.has(sessionId)) throw new Error("Stop the running session before sending another prompt.");
  const opencodeId = sandbox ? session.sandboxOpencodeId : session.opencodeId;
  const args = ["run"];
  if (opencodeId) args.push("--session", quoteShell(opencodeId));
  if (project.model) args.push("--model", quoteShell(project.model));
  args.push("--format", "json");
  args.push(quoteShell(prompt));
  const command = sandbox
    ? `${sandboxCommand(state)} opencode -- ${args.join(" ")}`
    : `opencode ${args.join(" ")}`;
  if (!gitBashPath) throw new Error("Git Bash is not installed. Install Git for Windows to continue.");
  cancelledPrompts.delete(sessionId);
  const startedAt = Date.now();
  const userMessage: StoredMessage = {
    role: "user",
    content: prompt,
    ...(sourceDevice ? { sourceDevice } : {}),
  };
  const assistantMessageId = randomUUID();
  const assistantMessage: StoredMessage = {
    id: assistantMessageId,
    role: "assistant",
    content: "",
    status: "running",
    progress: "launching",
    startedAt,
    activities: [],
  };
  session.messages.push(userMessage, assistantMessage);
  session.updatedAt = startedAt;
  if (session.title === "New session") session.title = prompt.slice(0, 48) || "New session";
  await saveState(state);
  publishSyncSnapshot();
  const workingDirectory = projectPath(state.workspacePath, projectName);
  const launchActivity: ChatActivity = {
    id: "launcher",
    title: "Git Bash",
    detail: `${sandbox ? "sbx run opencode" : "opencode"} · ${workingDirectory}`,
    status: "running",
  };
  const emitOutput = (output: PromptOutputUpdate) => {
    const event: PromptOutput = {
      projectName,
      sessionId,
      sessionTitle: session.title,
      messageId: assistantMessage.id,
      ...(sourceDevice ? { sourceDevice } : {}),
      ...output,
    };
    sendOutput(event);
    getHost().publishSyncEvent(event);
    if (
      output.status &&
      Notification.isSupported() &&
      !mainWindow?.isFocused()
    ) {
      const body = output.status === "completed"
        ? "Response received"
        : output.status === "error"
          ? "The session ended with an error"
          : output.status === "cancelled"
            ? "The session was stopped"
            : null;
      if (body) {
        new Notification({ title: `${projectName} · ${session.title}`, body }).show();
      }
    }
  };
  assistantMessage.activities = [launchActivity];
  sendTerminalOutput(
    projectName,
    assistantMessageId,
    `\n--- OpenCode process: ${session.title} | session ${sessionId} | model ${project.model} ---\ncwd: ${workingDirectory}\n`,
    "system",
  );
  emitOutput({ startedMessages: [userMessage, assistantMessage], activity: launchActivity, progress: "launching" });
  const launch = await shellEnv.launch(command, sandbox);
  const child = spawn(gitBashPath, launch.args, {
    cwd: workingDirectory,
    env: launch.env,
    windowsHide: true,
    stdio: ["ignore", "pipe", "pipe"],
  });
  children.set(sessionId, child);
  let lastOutputAt = startedAt;
  let eventSequence = 0;
  let rootSessionID = opencodeId;
  let streamError: string | undefined;
  const setProgress = (progress: ChatProgress) => {
    if (assistantMessage.progress === progress) return;
    assistantMessage.progress = progress;
    emitOutput({ progress });
  };
  child.once("spawn", () => {
    lastOutputAt = Date.now();
    const activity: ChatActivity = { ...launchActivity, status: "completed" };
    assistantMessage.activities = [activity];
    emitOutput({ activity, progress: "waiting" });
    setProgress("waiting");
  });
  const heartbeat = setInterval(() => {
    if (Date.now() - lastOutputAt >= 8_000) setProgress("waiting");
  }, 4_000);
  const rawOutputCapture: RawOutputCapture = {
    stdout: [],
    stderr: [],
    stdoutBytes: 0,
    stderrBytes: 0,
    stdoutTruncated: false,
    stderrTruncated: false,
  };
  const stdoutDecoder = new StringDecoder("utf8");
  const stderrDecoder = new StringDecoder("utf8");
  let terminalOutputFlushed = false;
  const flushTerminalOutput = () => {
    if (terminalOutputFlushed) return;
    terminalOutputFlushed = true;
    const stdoutTail = stdoutDecoder.end();
    const stderrTail = stderrDecoder.end();
    if (stdoutTail) sendTerminalOutput(projectName, assistantMessageId, stdoutTail, "stdout");
    if (stderrTail) sendTerminalOutput(projectName, assistantMessageId, stderrTail, "stderr");
  };
  let pending = "";
  const output = (chunk: Buffer) => {
    captureRawOutput(rawOutputCapture, "stdout", chunk);
    const terminalText = stdoutDecoder.write(chunk);
    if (terminalText) sendTerminalOutput(projectName, assistantMessageId, terminalText, "stdout");
    lastOutputAt = Date.now();
    pending += chunk.toString();
    const lines = pending.split(/\r?\n/);
    pending = lines.pop() ?? "";
    for (const line of lines) emitLine(line);
  };
  let stderrPending = "";
  let stderrCount = 0;
  let stdoutLogCount = 0;
  let stderrOutput = "";
  let stderrTruncated = false;
  const emitStderrLine = (line: string) => {
    const detail = line.trim();
    if (!detail || isInteractiveShellWarning(detail)) return;
    emitActivity({
      id: `stderr-${stderrCount++}`,
      title: "OpenCode CLI",
      detail: detail.length > 240 ? `${detail.slice(0, 237)}…` : detail,
      status: "running",
    });
  };
  const outputError = (chunk: Buffer) => {
    captureRawOutput(rawOutputCapture, "stderr", chunk);
    const terminalText = stderrDecoder.write(chunk);
    if (terminalText) sendTerminalOutput(projectName, assistantMessageId, terminalText, "stderr");
    lastOutputAt = Date.now();
    const text = chunk.toString();
    stderrOutput += text;
    if (stderrOutput.length > 16_000) {
      stderrOutput = stderrOutput.slice(-16_000);
      stderrTruncated = true;
    }
    stderrPending += text;
    const lines = stderrPending.split(/\r?\n/);
    stderrPending = lines.pop() ?? "";
    for (const line of lines) emitStderrLine(line);
  };
  const emitActivity = (activity: ChatActivity) => {
    const activities = assistantMessage.activities ?? [];
    const existing = activities.findIndex((item) => item.id === activity.id);
    if (existing < 0) activities.push(activity);
    else activities[existing] = activity;
    assistantMessage.activities = activities;
    setProgress("working");
    emitOutput({ activity, progress: "working" });
  };
  const emitPlainText = (text: string) => {
    const outputText = `${text}\n`;
    assistantMessage.content += outputText;
    setProgress("working");
    emitOutput({ text: outputText, progress: "working" });
  };
  const emitLine = (line: string) => {
    const cleanLine = stripTerminalControlSequences(line).trimEnd();
    if (!cleanLine.trim()) return;
    const logMatch = /timestamp=\d{4}-\d{2}-\d{2}T\S+\s+level=(?:TRACE|DEBUG|INFO|WARN|ERROR|FATAL)\b/i.exec(cleanLine);
    if (logMatch?.index !== undefined) {
      const precedingText = cleanLine.slice(0, logMatch.index).trimEnd();
      if (precedingText.trim()) emitPlainText(precedingText);
      const logLine = cleanLine.slice(logMatch.index);
      const level = /\blevel=(ERROR|FATAL)\b/i.test(logLine);
      emitActivity({
        id: `stdout-log-${stdoutLogCount++}`,
        title: "OpenCode CLI",
        detail: logLine.length > 240 ? `${logLine.slice(0, 237)}…` : logLine,
        status: level ? "error" : "completed",
      });
      return;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(cleanLine) as unknown;
    } catch (error) {
      if (!(error instanceof SyntaxError)) throw error;
      emitPlainText(cleanLine);
      return;
    }
    const eventData = asObject(parsed);
    if (!eventData) {
      emitPlainText(cleanLine);
      return;
    }

    const sessionID = stringValue(eventData.sessionID);
    if (sessionID) {
      if (!rootSessionID) rootSessionID = sessionID;
      if (sessionID === rootSessionID) {
        if (sandbox) session.sandboxOpencodeId = sessionID;
        else session.opencodeId = sessionID;
      }
    }
    const isRootSessionEvent = !sessionID || !rootSessionID || sessionID === rootSessionID;
    const type = stringValue(eventData.type) ?? "";
    const part = asObject(eventData.part) ?? {};
    const partID = stringValue(part.id);

    if (type === "text" && typeof part.text === "string") {
      assistantMessage.content += part.text;
      setProgress("working");
      emitOutput({ text: part.text, progress: "working" });
      return;
    }

    if (type === "step_start") {
      emitActivity({ id: partID ?? `step-${Date.now()}`, title: "Thinking", status: "running" });
      return;
    }

    if (type === "step_finish") {
      const tokens = asObject(part.tokens);
      const time = asObject(part.time);
      const elapsedSeconds = time && typeof time.start === "number" && typeof time.end === "number"
        ? Math.max(0, Math.round((time.end - time.start) / 1000))
        : undefined;
      const metrics = [
        elapsedSeconds === undefined ? undefined : `${elapsedSeconds}s`,
        tokens && typeof tokens.total === "number" ? `${tokens.total} tokens` : undefined,
        typeof part.cost === "number" ? `$${part.cost.toFixed(4)}` : undefined,
      ].filter((item): item is string => Boolean(item));
      emitActivity({
        id: partID ?? `step-${Date.now()}`,
        title: "Step complete",
        detail: [stringValue(part.reason) ?? "Response step finished", ...metrics].join(" · "),
        status: "completed",
      });
      return;
    }

    if (type === "tool_use" || part.type === "tool") {
      const state = asObject(part.state) ?? {};
      const tool = stringValue(part.tool) ?? "Tool";
      const status = stringValue(state.status);
      emitActivity({
        id: stringValue(part.callID) ?? partID ?? `tool-${Date.now()}`,
        title: stringValue(state.title) ?? tool,
        detail: summarizeInput(state.input),
        status: status === "completed" ? "completed" : status === "error" ? "error" : "running",
      });
      return;
    }

    if (type === "error") {
      const error = asObject(eventData.error);
      const errorMessage = stringValue(error?.message) ?? stringValue(eventData.message) ?? stringValue(eventData.error);
      if (isRootSessionEvent) streamError = errorMessage;
      emitActivity({
        id: `error-${Date.now()}`,
        title: "OpenCode error",
        detail: errorMessage ?? "OpenCode reported an error.",
        status: "error",
      });
      return;
    }
    if (type) {
      const detail = stringValue(eventData.message) ?? stringValue(part.title) ?? stringValue(part.type);
      emitActivity({
        id: stringValue(eventData.id) ?? `${type}-${eventSequence++}`,
        title: `OpenCode event: ${type}`,
        detail,
        status: "running",
      });
    }
  };
  child.stdout.on("data", output);
  child.stderr.on("data", outputError);
  let exitCode: number | null;
  try {
    exitCode = await new Promise<number | null>((resolve, reject) => {
      child.once("error", reject);
      child.once("close", resolve);
    });
  } catch (error) {
    flushTerminalOutput();
    sendTerminalOutput(
      projectName,
      assistantMessageId,
      `OpenCode process error: ${error instanceof Error ? error.message : String(error)}\n`,
      "stderr",
    );
    assistantMessage.status = "error";
    assistantMessage.progress = undefined;
    assistantMessage.durationMs = Date.now() - startedAt;
    session.updatedAt = Date.now();
    await saveState(state);
    emitOutput({
      status: "error",
      durationMs: assistantMessage.durationMs,
    });
    publishSyncSnapshot();
    throw error;
  } finally {
    children.delete(sessionId);
    clearInterval(heartbeat);
  }
  flushTerminalOutput();
  if (pending.trim()) emitLine(pending);
  if (stderrPending.trim()) emitStderrLine(stderrPending);
  try {
    await writeRawOutput(assistantMessageId, rawOutputCapture);
    assistantMessage.rawOutputAvailable = true;
  } catch (reason) {
    emitActivity({
      id: "raw-output-save-error",
      title: "Raw output capture failed",
      detail: reason instanceof Error ? reason.message : String(reason),
      status: "error",
    });
  }
  const stdoutDetails = assistantMessage.content.trim();
  const hadAssistantText = Boolean(stdoutDetails);
  const stderrDetails = stripInteractiveShellWarnings(stderrOutput);
  const failureOutput = [streamError, stderrDetails].filter(Boolean).join("\n");
  const usageLimit = /Free usage limit reached\.[^\r\n]*/i
    .exec(stripTerminalControlSequences(failureOutput))?.[0].trim();
  const visibleFailure = usageLimit && !assistantMessage.content.includes(usageLimit)
    ? `${assistantMessage.content.trim() ? "\n\n" : ""}[OpenCode error] ${usageLimit}`
    : undefined;
  if (visibleFailure) assistantMessage.content += visibleFailure;
  session.updatedAt = Date.now();
  if (session.title === "New session") session.title = prompt.slice(0, 48) || "New session";
  const cancelled = cancelledPrompts.delete(sessionId);
  sendTerminalOutput(
    projectName,
    assistantMessageId,
    cancelled ? "OpenCode process stopped.\n" : `OpenCode process exited with code ${exitCode ?? "unknown"}.\n`,
    "system",
  );
  const emptyResponse = exitCode === 0 && !streamError && !cancelled && !hadAssistantText;
  const emptyResponseNotice = emptyResponse
    ? "OpenCode completed successfully but did not send any text to the chat. The selected model or provider may have returned an empty response; check it or try another model."
    : undefined;
  if (emptyResponseNotice) assistantMessage.content = emptyResponseNotice;
  assistantMessage.status = cancelled ? "cancelled" : exitCode === 0 && !streamError && !emptyResponse ? "completed" : "error";
  assistantMessage.progress = undefined;
  assistantMessage.durationMs = Date.now() - startedAt;
  await saveState(state);
  emitOutput({
    ...(visibleFailure ? { text: visibleFailure } : {}),
    ...(emptyResponseNotice ? { text: emptyResponseNotice } : {}),
    status: assistantMessage.status,
    rawOutputAvailable: assistantMessage.rawOutputAvailable,
    durationMs: assistantMessage.durationMs,
  });
  publishSyncSnapshot();
  if ((exitCode !== 0 || streamError || emptyResponse) && !cancelled) {
    const diagnostics = [
      streamError,
      stdoutDetails
        ? `OpenCode output:\n${stdoutDetails.length > 8_000 ? `[Earlier output omitted]\n${stdoutDetails.slice(-8_000)}` : stdoutDetails}`
        : "",
      stderrDetails ? `${stderrTruncated ? "[Earlier stderr omitted]\n" : ""}${stderrDetails}` : "",
    ].filter(Boolean);
    const failure = emptyResponse
      ? "OpenCode completed without returning any text."
      : exitCode !== 0
      ? `OpenCode exited with code ${exitCode ?? "unknown"}.`
      : "OpenCode reported an error.";
    throw new Error([failure, ...diagnostics].join("\n"));
  }
}

ipcMain.handle("opencode:prompt", async (event, projectName: string, sessionId: string, prompt: string, sandbox: boolean) =>
  runPrompt(projectName, sessionId, prompt, sandbox, (output) => event.sender.send("opencode:output", output)));

ipcMain.handle("opencode:cancel", (_event, sessionId: string) => {
  const child = children.get(sessionId);
  if (child) {
    cancelledPrompts.add(sessionId);
    child.kill();
  }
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

ipcMain.handle("app:install-update", () => autoUpdater.quitAndInstall());



ipcMain.handle("opencode:v2:ensure-session", async (_event, projectName: string, sessionId: string, sandbox: boolean) =>
  getHost().ensureV2Session(projectName, sessionId, sandbox));

ipcMain.handle("opencode:v2:get-snapshot", async (_event, projectName: string, sessionId: string, sandbox: boolean) =>
  getHost().getV2Snapshot(projectName, sessionId, sandbox));

ipcMain.handle("opencode:v2:models", async (_event, projectName: string, sandbox: boolean) =>
  getHost().listV2Models(projectName, sandbox));

ipcMain.handle("opencode:v2:prompt", async (_event, projectName: string, sessionId: string, prompt: string, sandbox: boolean) =>
  getHost().promptV2(projectName, sessionId, prompt, sandbox));

ipcMain.handle("opencode:v2:interrupt", async (_event, projectName: string, sessionId: string, sandbox: boolean) =>
  getHost().interruptV2(projectName, sessionId, sandbox));

ipcMain.handle("opencode:v2:reply-permission", async (_event, projectName: string, sessionId: string, requestId: string, reply: "once" | "always" | "reject", sandbox: boolean) =>
  getHost().replyPermissionV2(projectName, sessionId, requestId, reply, sandbox));

ipcMain.handle("opencode:v2:reply-question", async (_event, projectName: string, sessionId: string, questionId: string, answer: unknown, sandbox: boolean) =>
  getHost().replyQuestionV2(projectName, sessionId, questionId, answer, sandbox));
