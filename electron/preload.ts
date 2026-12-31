import { contextBridge, ipcRenderer, webUtils } from "electron";
import type { AppLogLine, ImportedFile, SyncStatus, TerminalOutput } from "../src/types";

contextBridge.exposeInMainWorld("opencode", {
  getState: () => ipcRenderer.invoke("app:get-state"),
  chooseWorkspace: () => ipcRenderer.invoke("workspace:choose"),
  chooseSandboxExecutable: () => ipcRenderer.invoke("sandbox:choose-executable"),
  setWorkspace: (path: string) => ipcRenderer.invoke("workspace:set", path),
  setSandbox: (sandbox: boolean) => ipcRenderer.invoke("app:set-sandbox", sandbox),
  setSandboxLimits: (memory: string, cpus: number) => ipcRenderer.invoke("app:set-sandbox-limits", memory, cpus),
  setHistoryPageSizes: (initial: number, older: number) =>
    ipcRenderer.invoke("app:set-history-page-sizes", initial, older),
  recreateProjectSandbox: (project: string, memory: string, cpus: number) =>
    ipcRenderer.invoke("project:recreate-sandbox", project, memory, cpus),
  createProject: (name: string) => ipcRenderer.invoke("project:create", name),
  openProject: (name: string) => ipcRenderer.invoke("project:open", name),
  setProjectBackend: (project: string, backend: "opencode" | "codex" | "gemini") =>
    ipcRenderer.invoke("project:set-backend", project, backend),
  setSessionBackend: (project: string, sessionId: string, backend: "opencode" | "codex" | "gemini") =>
    ipcRenderer.invoke("session:set-backend", project, sessionId, backend),
  setCodexContractor: (project: string, codexSessionId: string, contractorSessionId: string, model?: string) =>
    ipcRenderer.invoke("session:set-codex-contractor", project, codexSessionId, contractorSessionId, model),
  compactSession: (project: string, sessionId: string, sandbox: boolean) =>
    ipcRenderer.invoke("session:compact", project, sessionId, sandbox),
  getProjectDiff: (project: string) => ipcRenderer.invoke("project:git-diff", project),
  createSession: (project: string, backend?: "opencode" | "codex" | "gemini") => ipcRenderer.invoke("session:create", project, backend),
  selectSession: (project: string, sessionId: string) =>
    ipcRenderer.invoke("session:select", project, sessionId),
  deleteSession: (project: string, sessionId: string) =>
    ipcRenderer.invoke("session:delete", project, sessionId),
  markSessionSeen: (project: string, sessionId: string) =>
    ipcRenderer.invoke("session:mark-seen", project, sessionId),
  renameSession: (project: string, sessionId: string, title: string) =>
    ipcRenderer.invoke("session:rename", project, sessionId, title),
  setProjectKeepSandboxAlive: (project: string, enabled: boolean) =>
    ipcRenderer.invoke("project:set-keep-sandbox-alive", project, enabled),
  setProjectFavorite: (project: string, favorite: boolean) =>
    ipcRenderer.invoke("project:set-favorite", project, favorite),
  setProjectCodexEffort: (project: string, effort: string) =>
    ipcRenderer.invoke("project:set-codex-effort", project, effort),
  setProjectCodexServiceTier: (project: string, tier: string) =>
    ipcRenderer.invoke("project:set-codex-service-tier", project, tier),
  setProjectCodexSummary: (project: string, summary: string) =>
    ipcRenderer.invoke("project:set-codex-summary", project, summary),
  setProjectCodexSandbox: (project: string, sandbox: string) =>
    ipcRenderer.invoke("project:set-codex-sandbox", project, sandbox),
  setProjectGeminiMode: (project: string, mode: string) =>
    ipcRenderer.invoke("project:set-gemini-mode", project, mode),
  setProjectGeminiEffort: (project: string, effort: string) =>
    ipcRenderer.invoke("project:set-gemini-effort", project, effort),
  setProjectGeminiSandbox: (project: string, enabled: boolean) =>
    ipcRenderer.invoke("project:set-gemini-sandbox", project, enabled),
  setProjectGeminiAutoCompact: (project: string, value: string) =>
    ipcRenderer.invoke("project:set-gemini-auto-compact", project, value),
  setSessionGroup: (project: string, sessionId: string, group: string) =>
    ipcRenderer.invoke("session:set-group", project, sessionId, group),
  renameSessionGroup: (project: string, from: string, to: string) =>
    ipcRenderer.invoke("session:rename-group", project, from, to),
  createFile: (project: string, name: string) =>
    ipcRenderer.invoke("file:create", project, name),
  createDirectory: (project: string, name: string) =>
    ipcRenderer.invoke("file:create-directory", project, name),
  listDirectory: (project: string, path: string) =>
    ipcRenderer.invoke("file:list-directory", project, path),
  watchProjectFiles: (project: string | null) =>
    ipcRenderer.invoke("file:watch", project),
  onFilesChanged: (callback: (payload: { projectName: string }) => void) => {
    const listener = (_event: Electron.IpcRendererEvent, payload: { projectName: string }) => callback(payload);
    ipcRenderer.on("files:changed", listener);
    return () => ipcRenderer.removeListener("files:changed", listener);
  },
  readFile: (project: string, path: string) =>
    ipcRenderer.invoke("file:read", project, path),
  openFileExternally: (project: string, path: string) =>
    ipcRenderer.invoke("file:open-external", project, path),
  writeFile: (project: string, path: string, content: string) =>
    ipcRenderer.invoke("file:write", project, path, content),
  deleteFile: (project: string, path: string) =>
    ipcRenderer.invoke("file:delete", project, path),
  transferFile: (project: string, source: string, destinationDirectory: string, move: boolean) =>
    ipcRenderer.invoke("file:transfer", project, source, destinationDirectory, move),
  pasteClipboard: (project: string, destinationDirectory: string) =>
    ipcRenderer.invoke("file:paste-clipboard", project, destinationDirectory),
  pasteImage: (project: string, destinationDirectory: string, bytes: Uint8Array, mime?: string) =>
    ipcRenderer.invoke("file:paste-image", project, destinationDirectory, bytes, mime),
  renameFile: (project: string, source: string, newName: string) =>
    ipcRenderer.invoke("file:rename", project, source, newName),
  copyText: (text: string) => ipcRenderer.invoke("clipboard:write-text", text),
  addDroppedFiles: (project: string, files: ImportedFile[], directory: string) =>
    ipcRenderer.invoke("file:add-dropped", project, files, directory),
  droppedFilePaths: (files: File[]) => files.map((file) => webUtils.getPathForFile(file)),
  getModels: (project: string) =>
    ipcRenderer.invoke("opencode:models", project),
  getSbxInfo: (project: string) => ipcRenderer.invoke("sbx:info", project),
  checkEnvironment: () => ipcRenderer.invoke("opencode:check"),
  setModel: (project: string, model: string, backend?: "opencode" | "codex" | "gemini") =>
    ipcRenderer.invoke("project:set-model", project, model, backend),
  v2EnsureSession: (project: string, sessionId: string, sandbox: boolean) =>
    ipcRenderer.invoke("opencode:v2:ensure-session", project, sessionId, sandbox),
  v2GetSnapshot: (project: string, sessionId: string, sandbox: boolean) =>
    ipcRenderer.invoke("opencode:v2:get-snapshot", project, sessionId, sandbox),
  v2LoadOlderHistory: (project: string, sessionId: string, sandbox: boolean) =>
    ipcRenderer.invoke("opencode:v2:load-older-history", project, sessionId, sandbox),
  v2ListModels: (project: string, sandbox: boolean, backend?: "opencode" | "codex" | "gemini") =>
    ipcRenderer.invoke("opencode:v2:models", project, sandbox, backend),
  v2ListModelCatalog: (project: string, sandbox: boolean, backend?: "opencode" | "codex" | "gemini") =>
    ipcRenderer.invoke("opencode:v2:model-catalog", project, sandbox, backend),
  v2AuthInfo: (project: string, sandbox: boolean, backend?: "opencode" | "codex" | "gemini") =>
    ipcRenderer.invoke("opencode:v2:auth-info", project, sandbox, backend),
  v2Restart: (project: string, sandbox: boolean) =>
    ipcRenderer.invoke("opencode:v2:restart", project, sandbox),
  v2SendPrompt: (project: string, sessionId: string, prompt: string, sandbox: boolean, delivery?: "steer" | "queue") =>
    ipcRenderer.invoke("opencode:v2:prompt", project, sessionId, prompt, sandbox, delivery),
  v2Interrupt: (project: string, sessionId: string, sandbox: boolean) =>
    ipcRenderer.invoke("opencode:v2:interrupt", project, sessionId, sandbox),
  v2ReplyPermission: (project: string, sessionId: string, requestId: string, reply: "once" | "always" | "reject", sandbox: boolean) =>
    ipcRenderer.invoke("opencode:v2:reply-permission", project, sessionId, requestId, reply, sandbox),
  v2ReplyQuestion: (project: string, sessionId: string, questionId: string, answer: unknown, sandbox: boolean) =>
    ipcRenderer.invoke("opencode:v2:reply-question", project, sessionId, questionId, answer, sandbox),
  onV2Runtime: (callback: (status: { projectName: string; mode: "local" | "sandbox"; state: "starting" | "running" | "stopping" | "stopped"; startedAt?: number }) => void) => {
    const listener = (_event: Electron.IpcRendererEvent, status: { projectName: string; mode: "local" | "sandbox"; state: "starting" | "running" | "stopping" | "stopped"; startedAt?: number }) => callback(status);
    ipcRenderer.on("opencode:v2:runtime", listener);
    return () => ipcRenderer.removeListener("opencode:v2:runtime", listener);
  },
  onV2Event: (callback: (event: any) => void) => {
    const listener = (_event: Electron.IpcRendererEvent, data: any) => callback(data);
    ipcRenderer.on("opencode:v2:event", listener);
    return () => ipcRenderer.removeListener("opencode:v2:event", listener);
  },
  runTerminalCommand: (project: string, runId: string, command: string) =>
    ipcRenderer.invoke("terminal:run", project, runId, command),
  cancelTerminalCommand: (runId: string) =>
    ipcRenderer.invoke("terminal:cancel", runId),
  onTerminalOutput: (callback: (data: TerminalOutput) => void) => {
    const listener = (_event: Electron.IpcRendererEvent, data: TerminalOutput) => callback(data);
    ipcRenderer.on("terminal:output", listener);
    return () => ipcRenderer.removeListener("terminal:output", listener);
  },
  getSyncStatus: () => ipcRenderer.invoke("sync:get-status"),
  startSync: () => ipcRenderer.invoke("sync:start"),
  refreshSyncCode: () => ipcRenderer.invoke("sync:refresh-code"),
  stopSync: () => ipcRenderer.invoke("sync:stop"),
  revokeSyncDevice: (deviceId: string) => ipcRenderer.invoke("sync:revoke-device", deviceId),
  setSyncDevicePromptPermission: (deviceId: string, allowed: boolean) =>
    ipcRenderer.invoke("sync:set-device-prompt-permission", deviceId, allowed),
  testSyncNotification: (deviceId: string) => ipcRenderer.invoke("sync:test-notification", deviceId),
  allowSyncFirewall: () => ipcRenderer.invoke("sync:allow-firewall"),
  startVoiceTyping: () => ipcRenderer.invoke("voice:start-dictation"),
  onSyncStatus: (callback: (status: SyncStatus) => void) => {
    const listener = (_event: Electron.IpcRendererEvent, status: SyncStatus) => callback(status);
    ipcRenderer.on("sync:status", listener);
    return () => ipcRenderer.removeListener("sync:status", listener);
  },
  onSessionRead: (callback: (payload: { projectName: string; sessionId: string; seenAt: number }) => void) => {
    const listener = (_event: Electron.IpcRendererEvent, payload: { projectName: string; sessionId: string; seenAt: number }) => callback(payload);
    ipcRenderer.on("session:read", listener);
    return () => ipcRenderer.removeListener("session:read", listener);
  },
  checkForUpdates: () => ipcRenderer.invoke("app:check-updates"),
  installUpdate: () => ipcRenderer.invoke("app:install-update"),
  onUpdateStatus: (callback: (status: string) => void) => {
    const listener = (_event: Electron.IpcRendererEvent, status: string) => callback(status);
    ipcRenderer.on("app:update-status", listener);
    return () => ipcRenderer.removeListener("app:update-status", listener);
  },
  getLogs: (limit?: number) => ipcRenderer.invoke("logs:get", limit),
  clearLogs: () => ipcRenderer.invoke("logs:clear"),
  openLogsFolder: () => ipcRenderer.invoke("logs:open-folder"),
  onLogLines: (callback: (lines: AppLogLine[]) => void) => {
    const listener = (_event: Electron.IpcRendererEvent, lines: AppLogLine[]) => callback(lines);
    ipcRenderer.on("log:lines", listener);
    return () => ipcRenderer.removeListener("log:lines", listener);
  },
});
