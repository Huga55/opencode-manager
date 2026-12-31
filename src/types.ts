export type FileEntry = { name: string; path: string; directory: boolean };
export type DroppedFile = { file: File; relativePath: string };
export type ImportedFile = { sourcePath: string; relativePath: string };
export type AgentBackend = "opencode" | "codex" | "gemini";
export type Session = {
  id: string;
  title: string;
  updatedAt: number;
  seenAt?: number;
  createdAt?: number;
  group?: string;
  backend?: AgentBackend;
  /** Codex session whose delegated tasks use a reserved OpenCode contractor session. */
  codexContractorSessionId?: string;
  /** OpenCode model/variant pinned when the contractor was bound. */
  codexContractorModel?: string;
  /** Antigravity conversation id for Gemini sessions. */
  geminiSessionId?: string;
  messages?: ChatMessage[];
};
export type Project = {
  name: string;
  model: string;
  /** Backend used for sessions created in this project (existing sessions keep their backend). */
  backend?: AgentBackend;
  /** Model selected for Codex sessions (Codex uses its own catalog). */
  codexModel?: string;
  /** Reasoning effort override for Codex sessions (empty = model default). */
  codexEffort?: string;
  /** Codex service tier / speed mode (e.g. `fast`; empty = default speed). */
  codexServiceTier?: string;
  /** Codex reasoning summary style (empty = model default). */
  codexSummary?: string;
  /** Windows sandbox mode override for Codex (`mxc`, `elevated`, `unelevated`, `none`; empty = auto). */
  codexSandbox?: string;
  /** Model selected for Gemini sessions (Antigravity CLI). */
  geminiModel?: string;
  /** Reasoning effort override for Gemini sessions (empty = model default). */
  geminiEffort?: string;
  /** Antigravity execution mode (`default`, `accept-edits`, `auto`, `plan`; empty = agent default). */
  geminiMode?: string;
  /** Run Antigravity sessions with the terminal sandbox enabled. */
  geminiSandbox?: boolean;
  /** Optional auto-compaction threshold override (`80%`, `800K`, token count). */
  geminiAutoCompact?: string;
  /** Favorite projects are shown at the top of the sidebar list. */
  favorite?: boolean;
  sessions: Session[];
  activeSessionId: string;
  keepSandboxAlive?: boolean;
  /** Per-project SBX limits (override the global defaults; applied on sandbox creation). */
  sandboxMemory?: string;
  sandboxCpus?: number;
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
export type EnvironmentCheck = {
  opencode: boolean;
  sandbox: boolean;
  codex?: boolean;
  gemini?: boolean;
  geminiSignedIn?: boolean;
  opencodeDiagnostic?: string;
  sandboxDiagnostic?: string;
  codexDiagnostic?: string;
  geminiDiagnostic?: string;
};
export type TerminalOutput = {
  projectName: string;
  runId: string;
  text: string;
  stream: "command" | "stdout" | "stderr" | "system";
};
/** One application log line (live panel + on-disk log file). */
export type AppLogLine = { at: number; text: string };
export type AppState = {
  workspacePath: string;
  projects: Project[];
  sandbox: boolean;
  sandboxPath: string;
  sandboxMemory?: string;
  sandboxCpus?: number;
  historyInitialPageSize?: number;
  historyOlderPageSize?: number;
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
  lastAddress?: string;
};
export type SyncStatus = {
  enabled: boolean;
  port: number;
  addresses: string[];
  remoteAddresses: string[];
  certificateFingerprint: string;
  pairingCode: string | null;
  pairingExpiresAt: number | null;
  devices: SyncDevice[];
};

export type ChatV2MessageKind = "user" | "assistant" | "system" | "tool";
export type ChatV2PartKind = "text" | "reasoning" | "tool" | "file" | "patch" | "step" | "status" | "error" | "permission" | "question";
export type ChatV2RunStatus = "idle" | "starting" | "running" | "waiting" | "needs-input" | "completed" | "failed" | "cancelled" | "stale";
/** OpenCode message lifecycle, plus `pending` for a user message that was accepted locally but not delivered yet. */
export type ChatV2MessageStatus = "pending" | "streaming" | "completed" | "error" | "cancelled";

/** OpenCode model reference. `providerID`/`id` are the real identifiers (`opencode/big-pickle`). */
export type ChatV2ModelRef = {
  providerID: string;
  id: string;
  variant?: string;
};

/** OpenCode model catalog entry surfaced to the model picker (`provider/model` + variant ids). */
export type ModelServiceTier = {
  id: string;
  name: string;
  description?: string;
};

export type ModelCatalogEntry = {
  id: string;
  variants: string[];
  /** Model default variant/effort, when the catalog reports one. */
  defaultVariant?: string;
  /** Human-readable explanation per reasoning effort (Codex catalog). */
  variantDescriptions?: Record<string, string>;
  /** Human-readable model name (Codex catalog). */
  displayName?: string;
  /** Model description from the provider catalog (Codex). */
  description?: string;
  /** Speed / service tiers offered by this model, e.g. `fast`. */
  serviceTiers?: ModelServiceTier[];
  /** Catalog default service tier id, when configured. */
  defaultServiceTier?: string;
  /** Input modalities supported by the model (Codex). */
  inputModalities?: string[];
  /** Model marked as the catalog default (Codex). */
  isDefault?: boolean;
  /** Upgrade notice for a soon-to-be-retired model (Codex). */
  upgradeModel?: string;
  upgradeMessage?: string;
};

export type ChatV2Part = {
  id: string;
  messageId: string;
  sessionId: string;
  kind: ChatV2PartKind;
  text?: string;
  toolName?: string;
  toolState?: "pending" | "running" | "completed" | "error";
  input?: string;
  output?: string;
  error?: string;
  status?: string;
  metadata?: Record<string, unknown>;
  createdAt?: number;
  updatedAt?: number;
};

/** OpenCode inbox delivery mode: steer joins the running turn, queue waits for the next turn. */
export type ChatV2Delivery = "steer" | "queue";

export type ChatV2Message = {
  id: string;
  sessionId: string;
  role: ChatV2MessageKind;
  status?: ChatV2MessageStatus;
  createdAt?: number;
  updatedAt?: number;
  parts: ChatV2Part[];
  source?: string;
  /** Model token usage attached to this assistant/compaction message, when reported by OpenCode. */
  usage?: ChatV2Usage;
};

export type ChatV2Usage = {
  input: number;
  output: number;
  reasoning: number;
  cacheRead: number;
  cacheWrite: number;
  cost?: number;
};

export type ChatV2SessionUsage = {
  total: ChatV2Usage;
  orchestrator: ChatV2Usage;
  subagents: ChatV2Usage;
};

export type ChatV2UsageSubagent = {
  sessionId: string;
  parentSessionId?: string;
  agent?: string;
  title?: string;
  description?: string;
  status?: string;
  usage: ChatV2Usage;
};

export type ChatV2TaskUsage = {
  id: string;
  prompt?: string;
  startedAt?: number;
  completedAt?: number;
  orchestrator: ChatV2Usage;
  subagents: ChatV2UsageSubagent[];
  total: ChatV2Usage;
};

export type ChatV2PermissionRequest = {
  id: string;
  sessionId: string;
  action: string;
  resources: string[];
  message?: string;
  metadata?: Record<string, unknown>;
};

export type ChatV2QuestionRequest = {
  id: string;
  sessionID: string;
  title?: string;
  fields?: unknown;
  metadata?: Record<string, unknown>;
};

export type ChatV2TurnOutcome = "completed" | "failed" | "cancelled";
export type ChatV2TurnSummary = {
  startedAt: number;
  endedAt: number;
  durationMs: number;
  outcome: ChatV2TurnOutcome;
};

export type ChatV2SubagentStatus = "running" | "waiting" | "completed" | "failed" | "cancelled";
/**
 * A background subagent (OpenCode `subagent` tool creates a child session and returns immediately).
 * Kept on the parent session state so the UI can show that work is still happening even when the
 * orchestrator itself is idle waiting for the child's `<background-result>`.
 */
export type ChatV2Subagent = {
  sessionId: string;
  parentSessionId?: string;
  agent?: string;
  description?: string;
  title?: string;
  status: ChatV2SubagentStatus;
  startedAt?: number;
  updatedAt?: number;
  completedAt?: number;
  /** Token usage accumulated by this child session, when known. */
  usage?: ChatV2Usage;
};

export type ChatV2BackgroundJobStatus = "running" | "completed" | "error" | "cancelled";

/**
 * OpenCode background job (`/api/experimental/job`) still owned by a session: a background
 * shell, image/video generation, codemode run or subagent. While a job is running the agent
 * turn may look completed and consume no tokens while it actually waits for the job result.
 */
export type ChatV2BackgroundJob = {
  id: string;
  sessionId: string;
  kind: string;
  status: ChatV2BackgroundJobStatus;
  title?: string;
  command?: string;
  shellId?: string;
  childSessionId?: string;
  agent?: string;
  description?: string;
  path?: string;
  model?: string;
  startedAt?: number;
  completedAt?: number;
  updatedAt?: number;
};

export type ChatV2ContextUsage = {
  /** Tokens currently occupying the model's context window (measured/estimated). */
  used: number;
  /** Model context window size in tokens. */
  limit: number;
  /** Auto-compaction threshold reported by OpenCode, when available. */
  compactionTrigger?: number;
  /** Number of compactions the session has already undergone. */
  compactionCount?: number;
  compacted?: boolean;
};

export type ChatV2SessionState = {
  sessionId: string;
  status: ChatV2RunStatus;
  title?: string;
  updatedAt?: number;
  error?: string;
  activeMessageId?: string;
  /** Model the OpenCode session is actually configured with (mirrors the TUI model indicator). */
  model?: ChatV2ModelRef;
  /** Context-window occupancy for deciding when to start a new session. */
  contextUsage?: ChatV2ContextUsage;
  /** Duration of the last completed user task (one prompt run, not one assistant message). */
  lastTurn?: ChatV2TurnSummary;
  /** Background subagent sessions owned by this session (running or already finished). */
  subagents?: ChatV2Subagent[];
  /** Active/unconsumed OpenCode background jobs (including jobs owned by child subagents). */
  backgroundJobs?: ChatV2BackgroundJob[];
  /** Token/cost totals for this session (orchestrator + all descendant subagents). */
  usage?: ChatV2SessionUsage;
  /** Per-user-task usage ledger with orchestrator and subagent breakdown. */
  tasks?: ChatV2TaskUsage[];
  pendingPermissions: ChatV2PermissionRequest[];
  pendingQuestions: ChatV2QuestionRequest[];
};

export type V2RuntimeStatus = {
  projectName: string;
  mode: "local" | "sandbox";
  state: "starting" | "running" | "stopping" | "stopped";
  startedAt?: number;
};

export type ChatV2Snapshot = {
  projectName: string;
  sessionId: string;
  session?: { id: string; title?: string; updatedAt?: number; model?: ChatV2ModelRef };
  messages: ChatV2Message[];
  state: ChatV2SessionState;
  /** True when older history pages exist on the server and can be loaded on demand. */
  hasOlderHistory?: boolean;
};

/** Diagnostic snapshot for the `/connect` command: what the ACTIVE server can see. */
export type OpenCodeAuthInfo = {
  mode: "local" | "sandbox";
  sandboxName?: string;
  serverUrl: string;
  models: { total: number; providers: Array<{ id: string; count: number }> };
  /** Integrations the server itself reports (env-based keys are not included by OpenCode). */
  serverCredentials: string[];
  /** Integrations stored on the host (`opencode auth export`). */
  hostCredentials: string[];
  /** Provider env vars visible in the user's Git Bash (names only). */
  hostEnv: string[];
  /** OpenCode CLI version on the host. */
  hostVersion?: string;
  /** Provider ids from the host's OpenCode 1.x `auth.json` (values are never returned). */
  hostV1Credentials?: string[];
  /** Type of the host's OpenCode 1.x `opencode` entry (api/oauth/wellknown). */
  hostV1OpencodeType?: string;
  /** Integrations stored inside the SBX sandbox. */
  sandboxCredentials?: string[];
  /** Provider env var names visible inside the sandbox (values are never returned). */
  sandboxEnv?: string[];
  /** OpenCode CLI version inside the sandbox. */
  sandboxVersion?: string;
  hostCredentialsError?: string;
  sandboxCredentialsError?: string;
};

type ChatV2EventUnion =
  | { type: "snapshot"; projectName: string; sessionId: string; source?: "cache" | "server"; snapshot: ChatV2Snapshot }
  | { type: "session"; projectName: string; sessionId: string; state: ChatV2SessionState; notify?: boolean; usageOnly?: boolean }
  | { type: "message-upsert"; projectName: string; sessionId: string; message: ChatV2Message }
  | { type: "message-remove"; projectName: string; sessionId: string; messageId: string }
  | { type: "part-upsert"; projectName: string; sessionId: string; messageId: string; part: ChatV2Part }
  | { type: "permission"; projectName: string; sessionId: string; request: ChatV2PermissionRequest }
  | { type: "permission-resolved"; projectName: string; sessionId: string; requestId: string }
  | { type: "question"; projectName: string; sessionId: string; request: ChatV2QuestionRequest }
  | { type: "question-resolved"; projectName: string; sessionId: string; requestId: string }
  | { type: "error"; projectName: string; sessionId: string; error: string };

/** `subagent: true` marks events of a child session forwarded separately for its own timeline. */
export type ChatV2Event = ChatV2EventUnion & { subagent?: boolean };

export type OpenCodeBridge = {
  getState: () => Promise<AppState>;
  chooseWorkspace: () => Promise<string | null>;
  chooseSandboxExecutable: () => Promise<string | null>;
  setWorkspace: (path: string) => Promise<string>;
  setSandbox: (sandbox: boolean) => Promise<void>;
  setSandboxLimits: (memory: string, cpus: number) => Promise<void>;
  setHistoryPageSizes: (initial: number, older: number) => Promise<void>;
  recreateProjectSandbox: (project: string, memory: string, cpus: number) => Promise<void>;
  createProject: (name: string) => Promise<Project>;
  openProject: (name: string) => Promise<Project>;
  setProjectBackend: (project: string, backend: AgentBackend) => Promise<void>;
  setSessionBackend: (project: string, sessionId: string, backend: AgentBackend) => Promise<Session>;
  setCodexContractor: (project: string, codexSessionId: string, contractorSessionId: string, model?: string) => Promise<void>;
  compactSession: (project: string, sessionId: string, sandbox: boolean) => Promise<void>;
  getProjectDiff: (project: string) => Promise<string>;
  createSession: (project: string, backend?: AgentBackend) => Promise<Session>;
  selectSession: (project: string, sessionId: string) => Promise<void>;
  deleteSession: (project: string, sessionId: string) => Promise<void>;
  markSessionSeen: (project: string, sessionId: string) => Promise<number | null>;
  renameSession: (project: string, sessionId: string, title: string) => Promise<void>;
  setProjectKeepSandboxAlive: (project: string, enabled: boolean) => Promise<void>;
  setProjectFavorite: (project: string, favorite: boolean) => Promise<void>;
  setProjectCodexEffort: (project: string, effort: string) => Promise<void>;
  setProjectCodexServiceTier: (project: string, tier: string) => Promise<void>;
  setProjectCodexSummary: (project: string, summary: string) => Promise<void>;
  setProjectCodexSandbox: (project: string, sandbox: string) => Promise<void>;
  setProjectGeminiMode: (project: string, mode: string) => Promise<void>;
  setProjectGeminiEffort: (project: string, effort: string) => Promise<void>;
  setProjectGeminiSandbox: (project: string, enabled: boolean) => Promise<void>;
  setProjectGeminiAutoCompact: (project: string, value: string) => Promise<void>;
  setSessionGroup: (project: string, sessionId: string, group: string) => Promise<void>;
  renameSessionGroup: (project: string, from: string, to: string) => Promise<void>;
  createFile: (project: string, name: string) => Promise<{ path: string; content: string }>;
  createDirectory: (project: string, name: string) => Promise<FileEntry>;
  listDirectory: (project: string, path: string) => Promise<FileEntry[]>;
  watchProjectFiles: (project: string | null) => Promise<void>;
  onFilesChanged: (callback: (payload: { projectName: string }) => void) => () => void;
  readFile: (project: string, path: string) => Promise<{ editable: boolean; content: string }>;
  openFileExternally: (project: string, path: string) => Promise<void>;
  writeFile: (project: string, path: string, content: string) => Promise<void>;
  deleteFile: (project: string, path: string) => Promise<void>;
  transferFile: (project: string, source: string, destinationDirectory: string, move: boolean) => Promise<FileEntry>;
  pasteClipboard: (project: string, destinationDirectory: string) => Promise<FileEntry[]>;
  pasteImage: (project: string, destinationDirectory: string, bytes: Uint8Array, mime?: string) => Promise<FileEntry[]>;
  renameFile: (project: string, source: string, newName: string) => Promise<FileEntry>;
  copyText: (text: string) => Promise<boolean>;
  addDroppedFiles: (project: string, files: ImportedFile[], directory: string) => Promise<FileEntry[]>;
  droppedFilePaths: (files: File[]) => string[];
  getModels: (project: string) => Promise<string[]>;
  getSbxInfo: (project: string) => Promise<{ ok: boolean; name: string; output: string; error?: string }>;
  checkEnvironment: () => Promise<EnvironmentCheck>;
  setModel: (project: string, model: string, backend?: AgentBackend) => Promise<void>;
  v2EnsureSession: (project: string, sessionId: string, sandbox: boolean) => Promise<{ opencodeSessionId: string; title: string }>;
  v2GetSnapshot: (project: string, sessionId: string, sandbox: boolean) => Promise<ChatV2Snapshot>;
  v2LoadOlderHistory: (project: string, sessionId: string, sandbox: boolean) => Promise<ChatV2Snapshot>;
  v2ListModels: (project: string, sandbox: boolean, backend?: AgentBackend) => Promise<string[]>;
  v2ListModelCatalog: (project: string, sandbox: boolean, backend?: AgentBackend) => Promise<ModelCatalogEntry[]>;
  v2SendPrompt: (project: string, sessionId: string, prompt: string, sandbox: boolean, delivery?: ChatV2Delivery) => Promise<{ opencodeSessionId: string; userMessageId: string }>;
  v2Interrupt: (project: string, sessionId: string, sandbox: boolean) => Promise<void>;
  v2ReplyPermission: (project: string, sessionId: string, requestId: string, reply: "once" | "always" | "reject", sandbox: boolean) => Promise<void>;
  v2ReplyQuestion: (project: string, sessionId: string, questionId: string, answer: unknown, sandbox: boolean) => Promise<void>;
  v2AuthInfo: (project: string, sandbox: boolean, backend?: AgentBackend) => Promise<OpenCodeAuthInfo>;
  v2Restart: (project: string, sandbox: boolean) => Promise<void>;
  onV2Event: (callback: (event: ChatV2Event) => void) => () => void;
  onV2Runtime: (callback: (status: V2RuntimeStatus) => void) => () => void;
  runTerminalCommand: (project: string, runId: string, command: string) => Promise<number | null>;
  cancelTerminalCommand: (runId: string) => Promise<void>;
  onTerminalOutput: (callback: (event: TerminalOutput) => void) => () => void;
  getSyncStatus: () => Promise<SyncStatus>;
  startSync: () => Promise<SyncStatus>;
  refreshSyncCode: () => Promise<SyncStatus>;
  stopSync: () => Promise<SyncStatus>;
  revokeSyncDevice: (deviceId: string) => Promise<SyncStatus>;
  setSyncDevicePromptPermission: (deviceId: string, allowed: boolean) => Promise<SyncStatus>;
  testSyncNotification: (deviceId: string) => Promise<boolean>;
  allowSyncFirewall: () => Promise<{ ok: boolean; error?: string }>;
  startVoiceTyping: () => Promise<{ ok: boolean; error?: string }>;
  onSyncStatus: (callback: (status: SyncStatus) => void) => () => void;
  onSessionRead: (callback: (payload: { projectName: string; sessionId: string; seenAt: number }) => void) => () => void;
  checkForUpdates: () => Promise<{ version: string }>;
  installUpdate: () => Promise<void>;
  onUpdateStatus: (callback: (status: string) => void) => () => void;
  getLogs: (limit?: number) => Promise<AppLogLine[]>;
  clearLogs: () => Promise<void>;
  openLogsFolder: () => Promise<void>;
  onLogLines: (callback: (lines: AppLogLine[]) => void) => () => void;
};
