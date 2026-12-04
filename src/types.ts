export type FileEntry = { name: string; path: string; directory: boolean };
export type DroppedFile = { file: File; relativePath: string };
export type ImportedFile = { sourcePath: string; relativePath: string };
export type Session = { id: string; title: string; updatedAt: number; messages?: ChatMessage[] };
export type Project = {
  name: string;
  model: string;
  sessions: Session[];
  activeSessionId: string;
  files: FileEntry[];
};
export type ChatActivity = {
  id: string;
  title: string;
  detail?: string;
  status: "running" | "completed" | "error";
};
export type ChatProgress = "launching" | "waiting" | "working";
export type ChatMessage = {
  id?: string;
  role: "user" | "assistant";
  content: string;
  sourceDevice?: string;
  rawOutputAvailable?: boolean;
  status?: "running" | "completed" | "cancelled" | "error";
  progress?: ChatProgress;
  startedAt?: number;
  durationMs?: number;
  activities?: ChatActivity[];
};
export type RawPromptOutput = {
  stdout: string;
  stderr: string;
  stdoutTruncated: boolean;
  stderrTruncated: boolean;
};
export type EnvironmentCheck = {
  opencode: boolean;
  sandbox: boolean;
  opencodeDiagnostic?: string;
  sandboxDiagnostic?: string;
};
export type TerminalOutput = {
  projectName: string;
  runId: string;
  text: string;
  stream: "command" | "stdout" | "stderr" | "system";
};
export type AppState = {
  workspacePath: string;
  projects: Project[];
  sandbox: boolean;
  sandboxPath: string;
  gitBashInstalled: boolean;
  version: string;
};
export type SyncDevice = {
  id: string;
  name: string;
  pairedAt: number;
  connected: boolean;
  lastSeenAt: number;
  canSendPrompts: boolean;
};
export type SyncStatus = {
  enabled: boolean;
  port: number;
  addresses: string[];
  certificateFingerprint: string;
  pairingCode: string | null;
  pairingExpiresAt: number | null;
  devices: SyncDevice[];
};

export type OpenCodeBridge = {
  getState: () => Promise<AppState>;
  chooseWorkspace: () => Promise<string | null>;
  chooseSandboxExecutable: () => Promise<string | null>;
  setWorkspace: (path: string) => Promise<string>;
  setSandbox: (sandbox: boolean) => Promise<void>;
  createProject: (name: string) => Promise<Project>;
  openProject: (name: string) => Promise<Project>;
  createSession: (project: string) => Promise<Session>;
  selectSession: (project: string, sessionId: string) => Promise<void>;
  deleteSession: (project: string, sessionId: string) => Promise<void>;
  createFile: (project: string, name: string) => Promise<{ path: string; content: string }>;
  createDirectory: (project: string, name: string) => Promise<FileEntry>;
  listDirectory: (project: string, path: string) => Promise<FileEntry[]>;
  readFile: (project: string, path: string) => Promise<{ editable: boolean; content: string }>;
  writeFile: (project: string, path: string, content: string) => Promise<void>;
  deleteFile: (project: string, path: string) => Promise<void>;
  addDroppedFiles: (project: string, files: ImportedFile[], directory: string) => Promise<FileEntry[]>;
  droppedFilePaths: (files: File[]) => string[];
  getModels: (project: string) => Promise<string[]>;
  checkEnvironment: () => Promise<EnvironmentCheck>;
  setModel: (project: string, model: string) => Promise<void>;
  sendPrompt: (project: string, sessionId: string, prompt: string, sandbox: boolean) => Promise<void>;
  getRawOutput: (project: string, sessionId: string, messageId: string) => Promise<RawPromptOutput>;
  cancelPrompt: (sessionId: string) => Promise<void>;
  onOutput: (callback: (event: {
    projectName: string;
    sessionId: string;
    sessionTitle: string;
    messageId?: string;
    sourceDevice?: string;
    startedMessages?: ChatMessage[];
    text?: string;
    activity?: ChatActivity;
    progress?: ChatProgress;
    status?: ChatMessage["status"];
    rawOutputAvailable?: boolean;
    durationMs?: number;
  }) => void) => () => void;
  runTerminalCommand: (project: string, runId: string, command: string) => Promise<number | null>;
  cancelTerminalCommand: (runId: string) => Promise<void>;
  onTerminalOutput: (callback: (event: TerminalOutput) => void) => () => void;
  getSyncStatus: () => Promise<SyncStatus>;
  startSync: () => Promise<SyncStatus>;
  refreshSyncCode: () => Promise<SyncStatus>;
  stopSync: () => Promise<SyncStatus>;
  revokeSyncDevice: (deviceId: string) => Promise<SyncStatus>;
  setSyncDevicePromptPermission: (deviceId: string, allowed: boolean) => Promise<SyncStatus>;
  onSyncStatus: (callback: (status: SyncStatus) => void) => () => void;
  checkForUpdates: () => Promise<{ version: string }>;
  installUpdate: () => Promise<void>;
  onUpdateStatus: (callback: (status: string) => void) => () => void;
};
