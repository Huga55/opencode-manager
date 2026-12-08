import { contextBridge, ipcRenderer, webUtils } from "electron";
import type { ImportedFile, RawPromptOutput, SyncStatus, TerminalOutput } from "../src/types";

contextBridge.exposeInMainWorld("opencode", {
  getState: () => ipcRenderer.invoke("app:get-state"),
  chooseWorkspace: () => ipcRenderer.invoke("workspace:choose"),
  chooseSandboxExecutable: () => ipcRenderer.invoke("sandbox:choose-executable"),
  setWorkspace: (path: string) => ipcRenderer.invoke("workspace:set", path),
  setSandbox: (sandbox: boolean) => ipcRenderer.invoke("app:set-sandbox", sandbox),
  setChatVersion: (version: "legacy" | "v2") => ipcRenderer.invoke("app:set-chat-version", version),
  createProject: (name: string) => ipcRenderer.invoke("project:create", name),
  openProject: (name: string) => ipcRenderer.invoke("project:open", name),
  createSession: (project: string) => ipcRenderer.invoke("session:create", project),
  selectSession: (project: string, sessionId: string) =>
    ipcRenderer.invoke("session:select", project, sessionId),
  deleteSession: (project: string, sessionId: string) =>
    ipcRenderer.invoke("session:delete", project, sessionId),
  createFile: (project: string, name: string) =>
    ipcRenderer.invoke("file:create", project, name),
  createDirectory: (project: string, name: string) =>
    ipcRenderer.invoke("file:create-directory", project, name),
  listDirectory: (project: string, path: string) =>
    ipcRenderer.invoke("file:list-directory", project, path),
  readFile: (project: string, path: string) =>
    ipcRenderer.invoke("file:read", project, path),
  writeFile: (project: string, path: string, content: string) =>
    ipcRenderer.invoke("file:write", project, path, content),
  deleteFile: (project: string, path: string) =>
    ipcRenderer.invoke("file:delete", project, path),
  addDroppedFiles: (project: string, files: ImportedFile[], directory: string) =>
    ipcRenderer.invoke("file:add-dropped", project, files, directory),
  droppedFilePaths: (files: File[]) => files.map((file) => webUtils.getPathForFile(file)),
  getModels: (project: string) =>
    ipcRenderer.invoke("opencode:models", project),
  checkEnvironment: () => ipcRenderer.invoke("opencode:check"),
  setModel: (project: string, model: string) =>
    ipcRenderer.invoke("project:set-model", project, model),
  sendPrompt: (project: string, sessionId: string, prompt: string, sandbox: boolean) =>
    ipcRenderer.invoke("opencode:prompt", project, sessionId, prompt, sandbox),
  getRawOutput: (project: string, sessionId: string, messageId: string): Promise<RawPromptOutput> =>
    ipcRenderer.invoke("opencode:get-raw-output", project, sessionId, messageId),
  cancelPrompt: (sessionId: string) =>
    ipcRenderer.invoke("opencode:cancel", sessionId),
  v2EnsureSession: (project: string, sessionId: string, sandbox: boolean) =>
    ipcRenderer.invoke("opencode:v2:ensure-session", project, sessionId, sandbox),
  v2GetSnapshot: (project: string, sessionId: string, sandbox: boolean) =>
    ipcRenderer.invoke("opencode:v2:get-snapshot", project, sessionId, sandbox),
  v2ListModels: (project: string, sandbox: boolean) =>
    ipcRenderer.invoke("opencode:v2:models", project, sandbox),
  v2SendPrompt: (project: string, sessionId: string, prompt: string, sandbox: boolean) =>
    ipcRenderer.invoke("opencode:v2:prompt", project, sessionId, prompt, sandbox),
  v2Interrupt: (project: string, sessionId: string, sandbox: boolean) =>
    ipcRenderer.invoke("opencode:v2:interrupt", project, sessionId, sandbox),
  v2ReplyPermission: (project: string, sessionId: string, requestId: string, reply: "once" | "always" | "reject", sandbox: boolean) =>
    ipcRenderer.invoke("opencode:v2:reply-permission", project, sessionId, requestId, reply, sandbox),
  v2ReplyQuestion: (project: string, sessionId: string, questionId: string, answer: unknown, sandbox: boolean) =>
    ipcRenderer.invoke("opencode:v2:reply-question", project, sessionId, questionId, answer, sandbox),
  onV2Event: (callback: (event: any) => void) => {
    const listener = (_event: Electron.IpcRendererEvent, data: any) => callback(data);
    ipcRenderer.on("opencode:v2:event", listener);
    return () => ipcRenderer.removeListener("opencode:v2:event", listener);
  },
  runTerminalCommand: (project: string, runId: string, command: string) =>
    ipcRenderer.invoke("terminal:run", project, runId, command),
  cancelTerminalCommand: (runId: string) =>
    ipcRenderer.invoke("terminal:cancel", runId),
  onOutput: (callback: (event: {
    sessionId: string;
    text?: string;
    activity?: { id: string; title: string; detail?: string; status: "running" | "completed" | "error" };
    progress?: "launching" | "waiting" | "working";
    status?: "running" | "completed" | "cancelled" | "error";
    rawOutputAvailable?: boolean;
    durationMs?: number;
  }) => void) => {
    const listener = (_event: Electron.IpcRendererEvent, data: {
      sessionId: string;
      text?: string;
      activity?: { id: string; title: string; detail?: string; status: "running" | "completed" | "error" };
      progress?: "launching" | "waiting" | "working";
      status?: "running" | "completed" | "cancelled" | "error";
      rawOutputAvailable?: boolean;
      durationMs?: number;
    }) =>
      callback(data);
    ipcRenderer.on("opencode:output", listener);
    return () => ipcRenderer.removeListener("opencode:output", listener);
  },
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
  onSyncStatus: (callback: (status: SyncStatus) => void) => {
    const listener = (_event: Electron.IpcRendererEvent, status: SyncStatus) => callback(status);
    ipcRenderer.on("sync:status", listener);
    return () => ipcRenderer.removeListener("sync:status", listener);
  },
  checkForUpdates: () => ipcRenderer.invoke("app:check-updates"),
  installUpdate: () => ipcRenderer.invoke("app:install-update"),
  onUpdateStatus: (callback: (status: string) => void) => {
    const listener = (_event: Electron.IpcRendererEvent, status: string) => callback(status);
    ipcRenderer.on("app:update-status", listener);
    return () => ipcRenderer.removeListener("app:update-status", listener);
  },
});
