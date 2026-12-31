import { EventEmitter } from "node:events";
import { spawn } from "node:child_process";
import { mkdir, readFile, rename, unlink, writeFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import path from "node:path";
import { ChatV2Manager, DEFAULT_HISTORY_INITIAL_PAGE_SIZE, DEFAULT_HISTORY_OLDER_PAGE_SIZE, MAX_HISTORY_PAGE_SIZE, MIN_HISTORY_PAGE_SIZE, isMissingSessionMessage, isV2SessionMissingError, type V2Event, type V2RuntimeStatus } from "./chatv2";
import { CodexManager, isMissingCodexThreadError, type CodexDelegationRequest } from "./codex";
import { GeminiManager, isMissingGeminiSessionError, type GeminiDelegationRequest } from "./gemini";
import type { AgentBackend, ChatV2Delivery, ChatV2SessionUsage, ChatV2TaskUsage } from "../src/types";
import { type ChatV2Message, type ChatV2Part, type ChatV2SessionState, type ChatV2Snapshot } from "../src/types";
import { DesktopSyncServer, type SyncBackgroundJob, type SyncCommand, type SyncContextUsage, type SyncLastTurn, type SyncPermission, type SyncQuestion, type SyncSnapshot, type SyncStatus, type SyncSubagent } from "./sync";
import type { MediaPreviewFactory } from "./media";
import { mapV2MessagesToSync, v2RunStatusToSync, V2PartRouter } from "./sync-v2";
import { buildRestoredContextPrompt } from "./chatv2-events";

/**
 * OpenCode Host — all server-side logic, independent of Electron.
 *
 * The host owns state, the mobile sync server, the Chat v2 manager (OpenCode server lifecycle,
 * cache, prompts, permissions, sessions) and publishes events for any UI shell. It must never
 * import Electron: a future Ubuntu headless entrypoint can start this class from plain Node.
 */

export type StoredMessage = {
  id?: string;
  role: "user" | "assistant";
  content: string;
  sourceDevice?: string;
  rawOutputAvailable?: boolean;
  status?: "running" | "completed" | "cancelled" | "error";
  progress?: "launching" | "waiting" | "working";
  startedAt?: number;
  durationMs?: number;
  activities?: Array<{ id: string; title: string; detail?: string; status: "running" | "completed" | "error" }>;
};

export type StoredSession = {
  id: string;
  /** Backend that owns this chat; legacy sessions are OpenCode. */
  backend?: AgentBackend;
  opencodeV2Id?: string;
  sandboxOpencodeV2Id?: string;
  codexThreadId?: string;
  geminiSessionId?: string;
  title: string;
  /** Set when the user renamed the session, so OpenCode auto-titles can never overwrite it. */
  titleLocked?: boolean;
  /** Visual sidebar grouping for one large task split across sessions. */
  group?: string;
  /** Codex session whose delegated tasks use a reserved OpenCode contractor session. */
  codexContractorSessionId?: string;
  /** OpenCode model/variant pinned when the contractor was bound. */
  codexContractorModel?: string;
  createdAt?: number;
  updatedAt: number;
  /** Shared read marker: both desktop and phone use the same value. */
  seenAt?: number;
  messages: StoredMessage[];
};

export type StoredProject = {
  name: string;
  model: string;
  /** Backend used when creating new sessions in this project. */
  backend?: AgentBackend;
  /** Model selected for Codex sessions. */
  codexModel?: string;
  /** Reasoning effort override for Codex sessions (empty = model default). */
  codexEffort?: string;
  /** Codex service tier / speed mode, e.g. `fast` (empty = default speed). */
  codexServiceTier?: string;
  /** Codex reasoning summary style (empty = model default). */
  codexSummary?: string;
  /** Windows sandbox override for Codex (`mxc`, `elevated`, `unelevated`, `none`; empty = auto). */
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
  sessions: StoredSession[];
  activeSessionId: string;
  /** Keep this project's SBX sandbox running instead of stopping it after the idle timeout. */
  keepSandboxAlive?: boolean;
  /** Per-project SBX limits override (applied when the sandbox is recreated). */
  sandboxMemory?: string;
  sandboxCpus?: number;
};

export type AppState = {
  workspacePath: string;
  projects: StoredProject[];
  workspaceProjects: Record<string, StoredProject[]>;
  sandbox: boolean;
  sandboxPath: string;
  sandboxMemory?: string;
  sandboxCpus?: number;
  historyInitialPageSize?: number;
  historyOlderPageSize?: number;
  syncEnabled: boolean;
};

export const DEFAULT_MODEL = "opencode/big-pickle";

/**
 * One SBX sandbox serves a whole project, so keep-alive is project-level. Older state stored the
 * flag on sessions; promote any legacy pin to the project and drop the per-session field.
 */
export function normalizeProject(project: StoredProject): StoredProject {
  const sourceSessions = Array.isArray(project.sessions) ? project.sessions : [];
  const legacyKeepAlive = sourceSessions.some((session) => (session as StoredSession & { keepSandboxAlive?: boolean }).keepSandboxAlive === true);
  const sessions = sourceSessions.map((session) => {
    if (!("keepSandboxAlive" in session)) return session;
    const { keepSandboxAlive: _legacy, ...rest } = session as StoredSession & { keepSandboxAlive?: boolean };
    return rest;
  });
  const keepSandboxAlive = project.keepSandboxAlive === true || legacyKeepAlive;
  const next: StoredProject = { ...project, sessions };
  if (keepSandboxAlive) next.keepSandboxAlive = true;
  else delete next.keepSandboxAlive;
  if (project.favorite === true) next.favorite = true;
  else delete next.favorite;
  return next;
}

export function withDefaultModel(projects: StoredProject[]): StoredProject[] {
  return projects.map((project) => normalizeProject({ ...project, model: project.model || DEFAULT_MODEL }));
}

export function sandboxExecutable(state: AppState): string {
  return state.sandboxPath.trim() || "sbx";
}

export function projectPath(workspacePath: string, name: string): string {
  return path.join(workspacePath, name);
}

export function requireProjectSession(state: AppState, projectName: string, sessionId: string) {
  const project = state.projects.find((item) => item.name === projectName);
  const session = project?.sessions.find((item) => item.id === sessionId);
  if (!project || !session) throw new Error("Select a valid project session.");
  if (!state.workspacePath) throw new Error("Choose a projects folder first.");
  const cwd = projectPath(state.workspacePath, projectName);
  return { project, session, cwd };
}

export function sessionBackend(session: StoredSession): AgentBackend {
  return session.backend === "codex" ? "codex" : session.backend === "gemini" ? "gemini" : "opencode";
}

export function projectBackend(project: StoredProject): AgentBackend {
  return project.backend === "codex" ? "codex" : project.backend === "gemini" ? "gemini" : "opencode";
}

/** Codex session that reserved this OpenCode session as its contractor, if any. */
export function contractorOwner(project: StoredProject, opencodeSessionId: string): StoredSession | undefined {
  return project.sessions.find((session) =>
    sessionBackend(session) === "codex" && session.codexContractorSessionId === opencodeSessionId);
}

export function sessionV2Id(session: StoredSession, sandbox: boolean): string | undefined {
  return sandbox ? session.sandboxOpencodeV2Id : session.opencodeV2Id;
}

export function setSessionV2Id(session: StoredSession, sandbox: boolean, id: string) {
  if (sandbox) session.sandboxOpencodeV2Id = id;
  else session.opencodeV2Id = id;
}

function isRunningStatus(status: string | undefined): boolean {
  return status === "starting" || status === "running" || status === "waiting" || status === "needs-input";
}

/** OpenCode finishes the parent turn while a background subagent is still running. */
function effectiveV2Status(state: ChatV2SessionState): ChatV2SessionState["status"] {
  if (state.status === "running" || state.status === "starting" || state.status === "needs-input") return state.status;
  if (state.backgroundJobs?.some((job) => job.status === "running")) return "waiting";
  if (state.status === "waiting") return state.status;
  return state.subagents?.some((subagent) => subagent.status === "running" || subagent.status === "waiting")
    ? "running"
    : state.status;
}

type DelegationQueueItem = {
  run: (signal: AbortSignal) => Promise<string>;
  signal: AbortSignal;
  resolve: (value: string) => void;
  reject: (error: Error) => void;
  started: boolean;
  cleanupAbort?: () => void;
};

type ActiveDelegation = {
  source: "codex" | "gemini";
  projectName: string;
  threadId: string;
  rootThreadId: string;
  cancel: (reason?: string) => void;
};

const DELEGATED_WORKER_RULES = [
  "[Runtime rules from OpenCode Manager]",
  "This is a synchronous one-shot delegation: the delegating agent will not receive any later callback or notification from you after you answer, so never end with 'I will report later'.",
  "Do not wait actively or poll for external events: never run repeated status checks, sleep/check loops, or extra model turns just to see whether something changed.",
  "If you start background work, wait for it and include the final result before answering; if an external event is not ready, either wait inside one blocking shell command in a single call, or stop now and reply with a concise WAITING status describing what is pending and how to resume.",
  "Stay inside the delegated task's scope: use the exact paths, identifiers and commands in the prompt; do not recursively scan the repository or read unrelated AGENTS/instruction files, scripts, registries or .opencode unless the task explicitly requires them.",
  "Otherwise finish the task and return the final result.",
].join(" ");

function clipForDelegation(value: string | undefined, max: number): string | undefined {
  if (!value) return undefined;
  return value.length > max ? `${value.slice(0, max)}…` : value;
}

/** Compact the hidden OpenCode worker's transcript so the Codex delegation card can show its work. */
function compactDelegationMessages(messages: Map<string, ChatV2Message>): ChatV2Message[] {
  const out: ChatV2Message[] = [];
  const ordered = [...messages.values()].sort((left, right) => (left.createdAt ?? 0) - (right.createdAt ?? 0));
  for (const message of ordered) {
    if (message.role === "user") continue;
    const parts: ChatV2Part[] = [];
    for (const part of message.parts ?? []) {
      if (part.kind !== "text" && part.kind !== "tool" && part.kind !== "status" && part.kind !== "error" && part.kind !== "patch") continue;
      const text = clipForDelegation(part.text, part.kind === "text" ? 6000 : 2000);
      const input = clipForDelegation(part.input, 3000);
      const output = clipForDelegation(part.output, 12_000);
      const error = clipForDelegation(part.error, 4000);
      if (!text && !input && !output && !error && !part.toolName && !part.toolState) continue;
      parts.push({
        id: part.id,
        messageId: part.messageId,
        sessionId: part.sessionId,
        kind: part.kind,
        ...(text ? { text } : {}),
        ...(part.toolName ? { toolName: part.toolName } : {}),
        ...(part.toolState ? { toolState: part.toolState } : {}),
        ...(part.status ? { status: part.status } : {}),
        ...(input ? { input } : {}),
        ...(output ? { output } : {}),
        ...(error ? { error } : {}),
        ...(part.createdAt !== undefined ? { createdAt: part.createdAt } : {}),
        ...(part.updatedAt !== undefined ? { updatedAt: part.updatedAt } : {}),
      });
    }
    if (!parts.length) continue;
    out.push({
      id: message.id,
      sessionId: message.sessionId,
      role: message.role,
      ...(message.status ? { status: message.status } : {}),
      ...(message.createdAt !== undefined ? { createdAt: message.createdAt } : {}),
      ...(message.updatedAt !== undefined ? { updatedAt: message.updatedAt } : {}),
      parts,
    });
  }
  return out.slice(-120);
}

type V2Target = { projectName: string; sessionId: string };

export type OpenCodeHostOptions = {
  userDataPath: string;
  gitBashPath?: string;
  log?: (message: string) => void;
  createMediaPreview?: MediaPreviewFactory;
  /** Codex executable for host-only MVP (default: CODEX_PATH or "codex" via Git Bash). */
  codexPath?: string;
  /** Antigravity CLI executable for Gemini sessions (default: AGY_PATH or "agy"). */
  geminiPath?: string;
};

export class OpenCodeHost extends EventEmitter {
  readonly userDataPath: string;
  readonly statePath: string;
  private readonly cacheDir: string;
  private readonly gitBashPath?: string;
  private readonly log?: (message: string) => void;
  private readonly createMediaPreview?: MediaPreviewFactory;
  private codexPath?: string;
  private geminiPath?: string;

  private chatV2?: ChatV2Manager;
  private codex?: CodexManager;
  private gemini?: GeminiManager;
  private syncServer?: DesktopSyncServer;
  private sandboxMemory = "";
  private sandboxCpus = 0;
  private historyInitialPageSize = DEFAULT_HISTORY_INITIAL_PAGE_SIZE;
  private historyOlderPageSize = DEFAULT_HISTORY_OLDER_PAGE_SIZE;
  private projectSandboxLimits = new Map<string, { memory: string; cpus: number }>();
  private readonly pendingPrompts = new Set<string>();
  /** Recovered conversation text to attach to the next prompt when it could not be injected. */
  private readonly restoredContext = new Map<string, string>();
  private readonly warmingSessions = new Map<string, number>();
  private readonly syncHistoryErrors = new Map<string, string>();
  private syncPublishTimer?: ReturnType<typeof setTimeout>;
  private syncPublishChain: Promise<void> = Promise.resolve();
  private saveStateChain: Promise<void> = Promise.resolve();
  private shuttingDown = false;
  private initialized = false;
  private v2LocalIds = new Map<string, V2Target>();
  private codexLocalIds = new Map<string, V2Target>();
  private geminiLocalIds = new Map<string, V2Target>();
  private v2ForwardQueue: Promise<void> = Promise.resolve();
  private codexForwardQueue: Promise<void> = Promise.resolve();
  private geminiForwardQueue: Promise<void> = Promise.resolve();
  /** Internal OpenCode sessions created only for Codex dynamic-tool delegation; hidden from UI/sync. */
  private delegatedOpenCodeSessions = new Set<string>();
  /** Kept hidden OpenCode conversations for `context: "continue"` delegations, keyed by project + caller thread. */
  private delegatedOpenCodePersistent = new Map<string, { projectName: string; sessionId: string; rootThreadId: string; callerThreadId: string; source: "codex" | "gemini" }>();
  /** Hidden Codex threads created for Gemini `codex_delegate` calls; excluded from UI/sync. */
  private delegatedCodexThreads = new Set<string>();
  /** Kept hidden Codex threads for `context: "continue"` delegations from Gemini sessions. */
  private delegatedCodexPersistent = new Map<string, { projectName: string; threadId: string; rootThreadId: string; callerThreadId: string }>();
  /** Serialized delegated runs per project; separate projects can run in parallel. */
  private delegatedOpenCodeQueues = new Map<string, { running: boolean; items: DelegationQueueItem[] }>();
  /** Delegation calls currently queued or running, so Codex interrupts can cancel them. */
  private activeDelegations = new Map<string, ActiveDelegation>();
  /** Latest desktop session selection per project; stale async saves must not revert it. */
  private sessionSelections = new Map<string, { sessionId: string; version: number }>();
  private stateVersion = 0;
  private stateLoadVersions = new WeakMap<AppState, number>();
  private v2PartRouter = new V2PartRouter();
  private codexPartRouter = new V2PartRouter();
  private geminiPartRouter = new V2PartRouter();
  private v2SyncAnnounced = new Set<string>();
  /** App-owned session titles. OpenCode titles are never mirrored into the UI. */
  private sessionTitles = new Map<string, string>();

  constructor(opts: OpenCodeHostOptions) {
    super();
    this.userDataPath = opts.userDataPath;
    this.statePath = path.join(opts.userDataPath, "state.json");
    this.cacheDir = path.join(opts.userDataPath, "chatv2-cache");
    this.gitBashPath = opts.gitBashPath;
    this.log = opts.log;
    this.createMediaPreview = opts.createMediaPreview;
    this.codexPath = opts.codexPath;
    this.geminiPath = opts.geminiPath;
  }

  private logLine(message: string) {
    this.log?.(message);
  }

  // ---------------------------------------------------------------------------------------
  // State
  // ---------------------------------------------------------------------------------------

  async loadState(): Promise<AppState> {
    // Wait for queued writes so a read cannot observe an older state.json than a selection
    // that was just saved. Version each loaded object so stale async mutations can be detected.
    const version = ++this.stateVersion;
    await this.saveStateChain.catch(() => undefined);
    try {
      const parsed = JSON.parse(await readFile(this.statePath, "utf8")) as Partial<AppState>;
      const workspaceProjects: Record<string, StoredProject[]> = {};
      if (parsed.workspaceProjects && typeof parsed.workspaceProjects === "object") {
        for (const [workspace, projects] of Object.entries(parsed.workspaceProjects)) {
          workspaceProjects[workspace] = Array.isArray(projects) ? withDefaultModel(projects) : [];
        }
      }
      const state: AppState = {
        workspacePath: typeof parsed.workspacePath === "string" ? parsed.workspacePath : "",
        projects: Array.isArray(parsed.projects) ? withDefaultModel(parsed.projects) : [],
        workspaceProjects,
        sandbox: parsed.sandbox === true,
        sandboxPath: typeof parsed.sandboxPath === "string" ? parsed.sandboxPath : "",
        sandboxMemory: typeof parsed.sandboxMemory === "string" ? parsed.sandboxMemory : "",
        sandboxCpus: typeof parsed.sandboxCpus === "number" && Number.isFinite(parsed.sandboxCpus) ? parsed.sandboxCpus : 0,
        historyInitialPageSize: this.clampHistoryPageSize(parsed.historyInitialPageSize, DEFAULT_HISTORY_INITIAL_PAGE_SIZE),
        historyOlderPageSize: this.clampHistoryPageSize(parsed.historyOlderPageSize, DEFAULT_HISTORY_OLDER_PAGE_SIZE),
        syncEnabled: parsed.syncEnabled === true,
      };
      this.applyProjectSandboxLimits(state);
      this.applyHistoryPageSizes(state);
      this.stateLoadVersions.set(state, version);
      return state;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      const state: AppState = {
        workspacePath: "",
        projects: [],
        workspaceProjects: {},
        sandbox: false,
        sandboxPath: "",
        sandboxMemory: "",
        sandboxCpus: 0,
        historyInitialPageSize: DEFAULT_HISTORY_INITIAL_PAGE_SIZE,
        historyOlderPageSize: DEFAULT_HISTORY_OLDER_PAGE_SIZE,
        syncEnabled: false,
      };
      this.stateLoadVersions.set(state, version);
      return state;
    }
  }

  private clampHistoryPageSize(value: unknown, fallback: number): number {
    if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
    return Math.min(MAX_HISTORY_PAGE_SIZE, Math.max(MIN_HISTORY_PAGE_SIZE, Math.trunc(value)));
  }

  private applyHistoryPageSizes(state: AppState): void {
    this.historyInitialPageSize = this.clampHistoryPageSize(state.historyInitialPageSize, DEFAULT_HISTORY_INITIAL_PAGE_SIZE);
    this.historyOlderPageSize = this.clampHistoryPageSize(state.historyOlderPageSize, DEFAULT_HISTORY_OLDER_PAGE_SIZE);
    this.chatV2?.setHistoryPageSizes(this.historyInitialPageSize, this.historyOlderPageSize);
  }

  /** Mirror persisted per-project SBX limits into the server manager. */
  private applyProjectSandboxLimits(state: AppState): void {
    const next = new Map<string, { memory: string; cpus: number }>();
    for (const project of state.projects) {
      if (project.sandboxMemory === undefined && project.sandboxCpus === undefined) continue;
      if (!state.workspacePath) continue;
      const cwd = projectPath(state.workspacePath, project.name);
      next.set(cwd.toLowerCase(), {
        memory: typeof project.sandboxMemory === "string" ? project.sandboxMemory : "",
        cpus: typeof project.sandboxCpus === "number" && Number.isFinite(project.sandboxCpus) ? project.sandboxCpus : 0,
      });
    }
    this.projectSandboxLimits = next;
    this.chatV2?.replaceProjectSandboxLimits(next);
  }

  private normalizeSandboxLimits(memory: string, cpus: number): { memory: string; cpus: number } {
    const normalizedMemory = memory.trim().toLowerCase();
    if (normalizedMemory && !/^\d+(?:\.\d+)?[mg]$/.test(normalizedMemory)) {
      throw new Error("Enter the SBX memory limit like 800m or 2g.");
    }
    const normalizedCpus = Number.isFinite(cpus) ? Math.max(0, Math.trunc(cpus)) : 0;
    if (normalizedCpus > 64) throw new Error("Enter at most 64 CPUs (0 = auto).");
    return { memory: normalizedMemory, cpus: normalizedCpus };
  }

  /** Record an intentional active-session change. */
  private rememberSelection(projectName: string, sessionId: string): void {
    if (sessionId) this.sessionSelections.set(projectName, { sessionId, version: ++this.stateVersion });
    else this.sessionSelections.delete(projectName);
  }

  async saveState(state: AppState): Promise<void> {
    // Never let a slow operation that loaded an older snapshot revert the session the user is
    // currently viewing; only a selection recorded after that snapshot wins.
    const loadedVersion = this.stateLoadVersions.get(state) ?? this.stateVersion;
    for (const project of state.projects) {
      const selection = this.sessionSelections.get(project.name);
      if (!selection || selection.version <= loadedVersion) continue;
      if (!project.sessions.some((session) => session.id === selection.sessionId)) {
        this.sessionSelections.delete(project.name);
        continue;
      }
      project.activeSessionId = selection.sessionId;
    }
    // Snapshot immediately so callers that mutate `state` after calling saveState cannot change
    // what is being written, and serialize writes so Windows never sees two temp files racing
    // to replace state.json at once (which surfaces as EPERM/EBUSY on rename).
    const contents = JSON.stringify(state, null, 2);
    const run = () => this.writeStateFile(contents);
    const next = this.saveStateChain.then(run, run);
    this.saveStateChain = next.catch(() => undefined);
    return next;
  }

  private async writeStateFile(contents: string): Promise<void> {
    await mkdir(path.dirname(this.statePath), { recursive: true });
    const temporaryPath = `${this.statePath}.${randomUUID()}.tmp`;
    await writeFile(temporaryPath, contents, "utf8");
    let lastError: unknown;
    for (let attempt = 0; attempt < 10; attempt++) {
      try {
        await rename(temporaryPath, this.statePath);
        return;
      } catch (error) {
        lastError = error;
        const code = (error as NodeJS.ErrnoException).code;
        if (code !== "EPERM" && code !== "EBUSY" && code !== "EACCES") break;
        if (attempt === 9) break;
        await new Promise((resolve) => setTimeout(resolve, Math.min(350, 20 * (attempt + 1) ** 2)));
      }
    }
    await unlink(temporaryPath).catch(() => undefined);
    throw lastError;
  }

  // ---------------------------------------------------------------------------------------
  // Sessions and project settings (shared by IPC and mobile sync)
  // ---------------------------------------------------------------------------------------

  async createSession(projectName: string, title = "New session", waitForSync = false, backend?: AgentBackend): Promise<StoredSession> {
    const state = await this.loadState();
    const project = state.projects.find((item) => item.name === projectName);
    if (!project) throw new Error("Project not found.");
    const now = Date.now();
    const resolvedBackend: AgentBackend = backend === "codex" || backend === "opencode" ? backend : projectBackend(project);
    const session: StoredSession = {
      id: `local_${randomUUID()}`,
      ...(resolvedBackend === "codex" ? { backend: "codex" as const } : {}),
      title,
      createdAt: now,
      updatedAt: now,
      seenAt: now,
      messages: [],
    };
    project.sessions.unshift(session);
    project.activeSessionId = session.id;
    this.rememberSelection(projectName, session.id);
    this.sessionTitles.set(`${projectName}::${session.id}`, session.title);
    await this.saveState(state);
    if (waitForSync) await this.publishSyncSnapshot();
    else void this.publishSyncSnapshot();
    return session;
  }

  async selectSession(projectName: string, sessionId: string, waitForSync = false): Promise<void> {
    const state = await this.loadState();
    const project = state.projects.find((item) => item.name === projectName);
    if (!project?.sessions.some((session) => session.id === sessionId)) throw new Error("Session not found.");
    project.activeSessionId = sessionId;
    this.rememberSelection(projectName, sessionId);
    await this.saveState(state);
    if (waitForSync) await this.publishSyncSnapshot();
    else void this.publishSyncSnapshot();
  }

  async renameSession(projectName: string, sessionId: string, title: string, waitForSync = false): Promise<void> {
    const state = await this.loadState();
    const project = state.projects.find((item) => item.name === projectName);
    const session = project?.sessions.find((item) => item.id === sessionId);
    if (!project || !session) throw new Error("Session not found.");
    const normalized = title.trim().replace(/\s+/g, " ").slice(0, 120);
    if (!normalized) throw new Error("Enter a session name.");
    session.title = normalized;
    session.titleLocked = true;
    this.sessionTitles.set(`${projectName}::${sessionId}`, normalized);
    await this.saveState(state);
    if (waitForSync) await this.publishSyncSnapshot();
    else void this.publishSyncSnapshot();
  }

  async deleteSession(projectName: string, sessionId: string, waitForSync = false): Promise<void> {
    const state = await this.loadState();
    const project = state.projects.find((item) => item.name === projectName);
    const sessionIndex = project?.sessions.findIndex((session) => session.id === sessionId) ?? -1;
    if (!project || sessionIndex < 0) throw new Error("Session not found.");
    const session = project.sessions[sessionIndex];
    const backend = sessionBackend(session);
    if (backend === "codex") {
      if (session.codexThreadId) this.cancelCodexDelegations(projectName, session.codexThreadId, "Codex session deleted.");
      if (session.codexThreadId) await this.getCodex().deleteSession(projectName, session.codexThreadId).catch((error) => this.logLine(`[codex] delete failed session=${sessionId}: ${error instanceof Error ? error.message : String(error)}`));
      if (session.codexThreadId) {
        await this.releaseDelegatedPersistent((entry) => entry.source === "codex" && entry.projectName === projectName && entry.rootThreadId === session.codexThreadId)
          .catch((error: unknown) => this.logLine(`[codex] persistent cleanup failed session=${sessionId}: ${error instanceof Error ? error.message : String(error)}`));
      }
      this.codexLocalIds.delete(session.codexThreadId ?? "");
    } else if (backend === "gemini") {
      if (session.geminiSessionId) this.cancelGeminiDelegations(projectName, session.geminiSessionId, "Gemini session deleted.");
      if (session.geminiSessionId) await this.getGemini().deleteSession(projectName, session.geminiSessionId).catch((error) => this.logLine(`[gemini] delete failed session=${sessionId}: ${error instanceof Error ? error.message : String(error)}`));
      if (session.geminiSessionId) {
        await this.releaseDelegatedPersistent((entry) => entry.source === "gemini" && entry.projectName === projectName && entry.rootThreadId === session.geminiSessionId)
          .catch((error: unknown) => this.logLine(`[gemini] persistent OpenCode cleanup failed session=${sessionId}: ${error instanceof Error ? error.message : String(error)}`));
        await this.releaseDelegatedCodexPersistent((entry) => entry.projectName === projectName && entry.rootThreadId === session.geminiSessionId)
          .catch((error: unknown) => this.logLine(`[gemini] persistent Codex cleanup failed session=${sessionId}: ${error instanceof Error ? error.message : String(error)}`));
      }
      this.geminiLocalIds.delete(session.geminiSessionId ?? "");
    } else {
      for (const codexSession of project.sessions) {
        if (codexSession.codexContractorSessionId !== sessionId) continue;
        delete codexSession.codexContractorSessionId;
        delete codexSession.codexContractorModel;
      }
      await this.deleteV2Session(projectName, sessionId, state.sandbox);
    }
    project.sessions.splice(sessionIndex, 1);
    this.sessionTitles.delete(`${projectName}::${sessionId}`);
    this.restoredContext.delete(this.restoredContextKey(projectName, sessionId, false));
    this.restoredContext.delete(this.restoredContextKey(projectName, sessionId, true));
    this.syncHistoryErrors.delete(this.syncHistoryKey(projectName, sessionId, false));
    this.syncHistoryErrors.delete(this.syncHistoryKey(projectName, sessionId, true));
    this.syncHistoryErrors.delete(`codex::${projectName}::${sessionId}`);
    this.syncHistoryErrors.delete(`gemini::${projectName}::${sessionId}`);
    if (project.activeSessionId === sessionId) {
      project.activeSessionId = project.sessions[0]?.id ?? "";
      this.rememberSelection(projectName, project.activeSessionId);
    }
    await this.saveState(state);
    if (waitForSync) await this.publishSyncSnapshot();
    else void this.publishSyncSnapshot();
  }

  async markSessionSeen(projectName: string, sessionId: string): Promise<number | null> {
    const state = await this.loadState();
    const project = state.projects.find((item) => item.name === projectName);
    const session = project?.sessions.find((item) => item.id === sessionId);
    if (!project || !session) return null;
    const seenAt = Date.now();
    session.seenAt = seenAt;
    await this.saveState(state);
    this.syncServer?.publish({ projectName, sessionId, seenAt });
    this.emit("session-read", { projectName, sessionId, seenAt });
    return seenAt;
  }

  async setProjectKeepSandboxAlive(projectName: string, enabled: boolean): Promise<void> {
    const state = await this.loadState();
    const project = state.projects.find((item) => item.name === projectName);
    if (!project) throw new Error("Project not found.");
    if (enabled) project.keepSandboxAlive = true;
    else delete project.keepSandboxAlive;
    await this.saveState(state);
    void this.publishSyncSnapshot();
  }

  async setProjectFavorite(projectName: string, favorite: boolean): Promise<void> {
    const state = await this.loadState();
    const project = state.projects.find((item) => item.name === projectName);
    if (!project) throw new Error("Project not found.");
    if (favorite) project.favorite = true;
    else delete project.favorite;
    await this.saveState(state);
  }

  async setProjectCodexEffort(projectName: string, effort: string): Promise<void> {
    const state = await this.loadState();
    const project = state.projects.find((item) => item.name === projectName);
    if (!project) throw new Error("Project not found.");
    const normalized = effort.trim().toLowerCase();
    if (normalized && !/^[a-z0-9_-]{1,32}$/.test(normalized)) throw new Error("Unknown Codex reasoning effort.");
    if (normalized) project.codexEffort = normalized;
    else delete project.codexEffort;
    await this.saveState(state);
  }

  async setProjectCodexServiceTier(projectName: string, tier: string): Promise<void> {
    const state = await this.loadState();
    const project = state.projects.find((item) => item.name === projectName);
    if (!project) throw new Error("Project not found.");
    const normalized = tier.trim().toLowerCase();
    if (normalized && !/^[a-z0-9_-]{1,32}$/.test(normalized)) throw new Error("Unknown Codex service tier.");
    if (normalized) project.codexServiceTier = normalized;
    else delete project.codexServiceTier;
    await this.saveState(state);
  }

  async setProjectCodexSummary(projectName: string, summary: string): Promise<void> {
    const state = await this.loadState();
    const project = state.projects.find((item) => item.name === projectName);
    if (!project) throw new Error("Project not found.");
    const normalized = summary.trim().toLowerCase();
    if (normalized && !["auto", "concise", "detailed", "none"].includes(normalized)) {
      throw new Error("Unknown Codex reasoning summary style.");
    }
    if (normalized) project.codexSummary = normalized;
    else delete project.codexSummary;
    await this.saveState(state);
  }

  async setProjectCodexSandbox(projectName: string, sandbox: string): Promise<void> {
    const state = await this.loadState();
    const project = state.projects.find((item) => item.name === projectName);
    if (!project) throw new Error("Project not found.");
    const normalized = sandbox.trim().toLowerCase();
    if (normalized && !["mxc", "elevated", "unelevated", "none"].includes(normalized)) {
      throw new Error("Unknown Codex Windows sandbox mode.");
    }
    if (normalized) project.codexSandbox = normalized;
    else delete project.codexSandbox;
    await this.saveState(state);
    this.codex?.setProjectSandboxMode(projectName, normalized);
  }

  async setProjectGeminiMode(projectName: string, mode: string): Promise<void> {
    const state = await this.loadState();
    const project = state.projects.find((item) => item.name === projectName);
    if (!project) throw new Error("Project not found.");
    const normalized = mode.trim().toLowerCase();
    if (normalized && !["default", "accept-edits", "auto", "plan"].includes(normalized)) {
      throw new Error("Unknown Gemini mode.");
    }
    if (normalized) project.geminiMode = normalized;
    else delete project.geminiMode;
    await this.saveState(state);
    this.syncGeminiProjectConfig(project);
    this.gemini?.configureProject(projectName, { mode: normalized });
  }

  async setProjectGeminiEffort(projectName: string, effort: string): Promise<void> {
    const state = await this.loadState();
    const project = state.projects.find((item) => item.name === projectName);
    if (!project) throw new Error("Project not found.");
    const normalized = effort.trim().toLowerCase();
    if (normalized && !["low", "medium", "high", "xhigh", "max"].includes(normalized)) {
      throw new Error("Unknown Gemini reasoning effort.");
    }
    if (normalized) project.geminiEffort = normalized;
    else delete project.geminiEffort;
    await this.saveState(state);
  }

  async setProjectGeminiSandbox(projectName: string, enabled: boolean): Promise<void> {
    const state = await this.loadState();
    const project = state.projects.find((item) => item.name === projectName);
    if (!project) throw new Error("Project not found.");
    if (enabled) project.geminiSandbox = true;
    else delete project.geminiSandbox;
    await this.saveState(state);
    this.gemini?.configureProject(projectName, { sandbox: enabled });
  }

  async setProjectGeminiAutoCompact(projectName: string, value: string): Promise<void> {
    const state = await this.loadState();
    const project = state.projects.find((item) => item.name === projectName);
    if (!project) throw new Error("Project not found.");
    const normalized = value.trim();
    if (normalized && !/^(?:\d+(?:\.\d+)?(?:[kKmM])?|\d+(?:\.\d+)?%)$/.test(normalized)) {
      throw new Error("Enter an auto-compaction threshold like 80%, 800K, or a token count.");
    }
    if (normalized) project.geminiAutoCompact = normalized;
    else delete project.geminiAutoCompact;
    await this.saveState(state);
    this.gemini?.configureProject(projectName, { autoCompact: normalized });
  }

  private normalizeSessionGroup(value: string): string {
    return value.trim().replace(/\s+/g, " ").slice(0, 80);
  }

  /** Put one session into a visual group (empty string removes it from the group). */
  async setSessionGroup(projectName: string, sessionId: string, group: string): Promise<void> {
    const state = await this.loadState();
    const { session } = requireProjectSession(state, projectName, sessionId);
    const normalized = this.normalizeSessionGroup(group);
    if (normalized) session.group = normalized;
    else delete session.group;
    await this.saveState(state);
    void this.publishSyncSnapshot();
  }

  /** Rename a group across all sessions of a project (empty target ungroups them). */
  async renameSessionGroup(projectName: string, from: string, to: string): Promise<void> {
    const state = await this.loadState();
    const project = state.projects.find((item) => item.name === projectName);
    if (!project) throw new Error("Project not found.");
    const oldName = this.normalizeSessionGroup(from);
    const newName = this.normalizeSessionGroup(to);
    if (!oldName) throw new Error("Group not found.");
    let changed = 0;
    for (const session of project.sessions) {
      if (session.group !== oldName) continue;
      changed += 1;
      if (newName) session.group = newName;
      else delete session.group;
    }
    if (!changed) throw new Error("Group not found.");
    await this.saveState(state);
    void this.publishSyncSnapshot();
  }

  private async recordSessionActivity(projectName: string, sessionId: string): Promise<void> {
    const state = await this.loadState();
    const project = state.projects.find((item) => item.name === projectName);
    const session = project?.sessions.find((item) => item.id === sessionId);
    if (!project || !session) return;
    session.updatedAt = Date.now();
    await this.saveState(state);
  }

  async setSandboxLimits(memory: string, cpus: number): Promise<void> {
    const limits = this.normalizeSandboxLimits(memory, cpus);
    const state = await this.loadState();
    state.sandboxMemory = limits.memory;
    state.sandboxCpus = limits.cpus;
    await this.saveState(state);
    this.sandboxMemory = limits.memory;
    this.sandboxCpus = limits.cpus;
    this.chatV2?.setSandboxLimits(limits.memory, limits.cpus);
  }

  /** Save app-wide lazy history page sizes (initial newest page and each "load older" page). */
  async setHistoryPageSizes(initial: number, older: number): Promise<void> {
    const validate = (value: number, label: string): number => {
      if (!Number.isInteger(value) || value < MIN_HISTORY_PAGE_SIZE || value > MAX_HISTORY_PAGE_SIZE) {
        throw new Error(`${label} must be a whole number between ${MIN_HISTORY_PAGE_SIZE} and ${MAX_HISTORY_PAGE_SIZE} messages.`);
      }
      return value;
    };
    const initialSize = validate(initial, "Messages on chat open");
    const olderSize = validate(older, "Messages per older page");
    const state = await this.loadState();
    state.historyInitialPageSize = initialSize;
    state.historyOlderPageSize = olderSize;
    await this.saveState(state);
    this.historyInitialPageSize = initialSize;
    this.historyOlderPageSize = olderSize;
    this.chatV2?.setHistoryPageSizes(initialSize, olderSize);
  }

  /** Recreate one project's SBX sandbox with its own saved memory/CPU limits. */
  async recreateProjectSandbox(projectName: string, memory: string, cpus: number): Promise<void> {
    const limits = this.normalizeSandboxLimits(memory, cpus);
    const state = await this.loadState();
    const project = state.projects.find((item) => item.name === projectName);
    if (!project) throw new Error("Project not found.");
    if (!state.workspacePath) throw new Error("Choose a projects folder first.");
    if (!state.sandbox) throw new Error("SBX mode is disabled. Switch the project to SBX mode first.");
    const cwd = projectPath(state.workspacePath, projectName);
    project.sandboxMemory = limits.memory;
    project.sandboxCpus = limits.cpus;
    await this.saveState(state);
    this.applyProjectSandboxLimits(state);
    this.logLine(`[chatv2] recreating project sandbox project=${projectName} memory=${limits.memory || "auto"} cpus=${limits.cpus || "auto"}`);
    await this.getChatV2().recreateSandbox(projectName, cwd, sandboxExecutable(state));
    this.publishSyncSnapshot();
  }

  async setProjectBackend(projectName: string, backend: AgentBackend): Promise<void> {
    const state = await this.loadState();
    const project = state.projects.find((item) => item.name === projectName);
    if (!project) throw new Error("Project not found.");
    if (backend !== "opencode" && backend !== "codex" && backend !== "gemini") throw new Error("Unknown agent backend.");
    project.backend = backend;
    await this.saveState(state);
    void this.publishSyncSnapshot();
  }

  /** Change the backend of an unused (empty) session; used by the composer switch before the first prompt. */
  async setSessionBackend(projectName: string, sessionId: string, backend: AgentBackend): Promise<StoredSession> {
    const state = await this.loadState();
    const { project, session } = requireProjectSession(state, projectName, sessionId);
    if (backend !== "opencode" && backend !== "codex" && backend !== "gemini") throw new Error("Unknown agent backend.");
    const current = sessionBackend(session);
    if (current === backend) return session;
    let hasMessages = Array.isArray(session.messages) && session.messages.length > 0;
    if (current === "opencode") {
      const id = sessionV2Id(session, state.sandbox);
      if (id) {
        const cached = this.getChatV2().cachedSession(projectName, id);
        if (cached?.messages.length) hasMessages = true;
      }
    } else if (session.codexThreadId) {
      const cached = this.getCodex().cachedSession(projectName, session.codexThreadId);
      if (cached?.messages.length) hasMessages = true;
    } else if (session.geminiSessionId) {
      const cached = this.getGemini().cachedSession(projectName, session.geminiSessionId);
      if (cached?.messages.length) hasMessages = true;
    }
    if (hasMessages) throw new Error("This session already has messages. Choose the agent in a new session.");
    if (current === "opencode") {
      if (session.opencodeV2Id) this.v2LocalIds.delete(session.opencodeV2Id);
      if (session.sandboxOpencodeV2Id) this.v2LocalIds.delete(session.sandboxOpencodeV2Id);
      delete session.opencodeV2Id;
      delete session.sandboxOpencodeV2Id;
    } else if (session.geminiSessionId) {
      this.geminiLocalIds.delete(session.geminiSessionId);
      delete session.geminiSessionId;
    }
    if (backend === "codex") session.backend = "codex";
    else if (backend === "gemini") session.backend = "gemini";
    else delete session.backend;
    project.backend = backend;
    await this.saveState(state);
    void this.publishSyncSnapshot();
    return session;
  }

  /**
   * Bind a Codex session to a reserved OpenCode contractor session (pass an empty id to unbind).
   * The contractor's current OpenCode model is pinned so Codex delegations do not change when the
   * project-wide OpenCode model changes elsewhere. The OpenCode session remains hidden from chat
   * prompts while reserved.
   */
  async setCodexContractor(projectName: string, codexSessionId: string, contractorSessionId: string, model?: string): Promise<void> {
    const state = await this.loadState();
    const { project, session: codexSession } = requireProjectSession(state, projectName, codexSessionId);
    if (sessionBackend(codexSession) !== "codex") throw new Error("Only a Codex session can have an OpenCode contractor.");
    const id = contractorSessionId.trim();
    if (!id) {
      delete codexSession.codexContractorSessionId;
      delete codexSession.codexContractorModel;
    } else {
      if (id === codexSessionId) throw new Error("Choose a separate OpenCode session as the contractor.");
      const contractor = project.sessions.find((session) => session.id === id);
      if (!contractor) throw new Error("OpenCode contractor session not found.");
      if (sessionBackend(contractor) !== "opencode") throw new Error("Choose an OpenCode session as the contractor.");
      const owner = project.sessions.find((session) => session.id !== codexSessionId && session.codexContractorSessionId === id);
      if (owner) throw new Error(`This OpenCode session is already reserved by Codex session “${owner.title}”.`);
      const unchanged = codexSession.codexContractorSessionId === id;
      const nextModel = model?.trim();
      codexSession.codexContractorSessionId = id;
      codexSession.codexContractorModel = nextModel
        || (unchanged && codexSession.codexContractorModel)
        || project.model
        || DEFAULT_MODEL;
      if (project.activeSessionId === id) {
        project.activeSessionId = codexSession.id;
        this.rememberSelection(projectName, codexSession.id);
      }
    }
    await this.saveState(state);
    void this.publishSyncSnapshot();
  }

  /** Queue compaction for the current backend session. */
  async compactSession(projectName: string, sessionId: string, sandbox: boolean): Promise<void> {
    const state = await this.loadState();
    const { project, session, cwd } = requireProjectSession(state, projectName, sessionId);
    if (sessionBackend(session) === "gemini") {
      const threadId = session.geminiSessionId;
      if (!threadId) throw new Error("Send a message first before compacting this Gemini session.");
      this.syncGeminiProjectConfig(project);
      await this.getGemini().compact(projectName, threadId);
      return;
    }
    if (sessionBackend(session) === "codex") {
      const threadId = session.codexThreadId;
      if (!threadId) throw new Error("Send a message first before compacting this Codex session.");
      await this.getCodex().compact(projectName, threadId);
      return;
    }
    if (contractorOwner(project, sessionId)) {
      throw new Error("This OpenCode session is reserved as a Codex contractor and cannot be used as a chat.");
    }
    const ocId = sessionV2Id(session, sandbox);
    if (!ocId) throw new Error("Send a message first before compacting this session.");
    await this.getChatV2().compact(projectName, cwd, sandbox ? sandboxExecutable(state) : null, ocId);
  }

  /** `git status` + diff (staged and unstaged) + untracked list for the `/diff` command. */
  async getProjectDiff(projectName: string): Promise<string> {
    const state = await this.loadState();
    if (!state.projects.some((project) => project.name === projectName)) throw new Error("Project not found.");
    if (!state.workspacePath) throw new Error("Choose a projects folder first.");
    const cwd = projectPath(state.workspacePath, projectName);
    const quote = (value: string) => `'${value.replace(/'/g, `'\\''`)}'`;
    const runGit = (args: string[]): Promise<{ output: string; error?: string }> => new Promise((resolve) => {
      const command = ["git", ...args.map(quote)].join(" ");
      const child = this.gitBashPath
        ? spawn(this.gitBashPath, ["-lc", command], { cwd, windowsHide: true, stdio: ["ignore", "pipe", "pipe"] })
        : spawn("git", args, { cwd, windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
      let output = "";
      let stderr = "";
      child.stdout?.on("data", (chunk: Buffer) => { output += chunk.toString(); });
      child.stderr?.on("data", (chunk: Buffer) => { stderr += chunk.toString(); });
      child.on("error", (error) => resolve({ output: "", error: error.message }));
      child.on("close", (code) => resolve({ output, ...(code === 0 ? {} : { error: stderr.trim() || `git exited with code ${code ?? "unknown"}` }) }));
    });
    const [status, diff, untracked] = await Promise.all([
      runGit(["status", "--short"]),
      runGit(["diff", "--no-color", "HEAD"]),
      runGit(["ls-files", "--others", "--exclude-standard"]),
    ]);
    if (status.error && !status.output) {
      throw new Error(`Could not read git diff: ${status.error}`);
    }
    const sections: string[] = [];
    if (status.output.trim()) sections.push(`Status:\n${status.output.trim()}`);
    if (diff.output.trim()) sections.push(diff.output.trim());
    const untrackedFiles = untracked.output.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
    if (untrackedFiles.length) sections.push(`Untracked:\n${untrackedFiles.join("\n")}`);
    const text = sections.join("\n\n") || "Working tree is clean.";
    return text.length > 120_000 ? `${text.slice(0, 120_000)}\n…(truncated)` : text;
  }

  async setProjectModel(projectName: string, model: string, waitForSync = false, backend?: AgentBackend): Promise<void> {
    const state = await this.loadState();
    const project = state.projects.find((item) => item.name === projectName);
    if (!project) throw new Error("Project not found.");
    const normalized = model.trim();
    const target = backend === "codex" || backend === "opencode" || backend === "gemini" ? backend : projectBackend(project);
    if (target === "codex") {
      if (normalized) project.codexModel = normalized;
      else delete project.codexModel;
    } else if (target === "gemini") {
      if (normalized) project.geminiModel = normalized;
      else delete project.geminiModel;
    } else {
      if (!normalized) throw new Error("Choose a model.");
      project.model = normalized;
    }
    await this.saveState(state);
    if (waitForSync) await this.publishSyncSnapshot();
    else void this.publishSyncSnapshot();
  }

  // ---------------------------------------------------------------------------------------
  // Chat v2 <-> app session ids
  // ---------------------------------------------------------------------------------------

  rememberV2SessionId(projectName: string, ocSessionId: string, localSessionId: string) {
    this.v2LocalIds.set(ocSessionId, { projectName, sessionId: localSessionId });
  }

  private async resolveLocalSession(projectName: string, ocSessionId: string): Promise<V2Target | null> {
    const cached = this.v2LocalIds.get(ocSessionId);
    if (cached) return cached;
    const state = await this.loadState();
    const hinted = state.projects.find((p) => p.name === projectName);
    const owners = hinted ? [hinted, ...state.projects.filter((p) => p !== hinted)] : state.projects;
    for (const project of owners) {
      const match = project.sessions.find((s) => s.opencodeV2Id === ocSessionId || s.sandboxOpencodeV2Id === ocSessionId);
      if (!match) continue;
      const target = { projectName: project.name, sessionId: match.id };
      this.v2LocalIds.set(ocSessionId, target);
      if (!this.sessionTitles.has(`${project.name}::${match.id}`)) {
        this.sessionTitles.set(`${project.name}::${match.id}`, match.title);
      }
      return target;
    }
    return null;
  }

  private mapV2EventToLocalIds(event: V2Event, target: V2Target): V2Event {
    const localId = target.sessionId;
    if (event.type === "snapshot") {
      const snapshot = event.snapshot;
      return {
        ...event,
        projectName: target.projectName,
        sessionId: localId,
        snapshot: {
          ...snapshot,
          projectName: target.projectName,
          sessionId: localId,
          state: { ...snapshot.state, sessionId: localId },
          messages: snapshot.messages.map((message) => ({
            ...message,
            sessionId: localId,
            parts: (message.parts || []).map((part) => ({ ...part, sessionId: localId })),
          })),
        },
      };
    }
    if (event.type === "message-upsert") {
      return {
        ...event,
        projectName: target.projectName,
        sessionId: localId,
        message: { ...event.message, sessionId: localId, parts: (event.message.parts || []).map((part) => ({ ...part, sessionId: localId })) },
      };
    }
    return { ...event, projectName: target.projectName, sessionId: localId } as V2Event;
  }

  private withSessionTitle(event: V2Event, title: string): V2Event {
    if (event.type === "snapshot" && event.snapshot.session) {
      return { ...event, snapshot: { ...event.snapshot, session: { ...event.snapshot.session, title } } };
    }
    if (event.type === "session" && event.state.title !== undefined) {
      return { ...event, state: { ...event.state, title } };
    }
    return event;
  }

  private rememberCodexThreadId(projectName: string, threadId: string, localSessionId: string) {
    this.codexLocalIds.set(threadId, { projectName, sessionId: localSessionId });
  }

  private async resolveLocalCodexSession(projectName: string, threadId: string): Promise<V2Target | null> {
    const cached = this.codexLocalIds.get(threadId);
    if (cached) return cached;
    const state = await this.loadState();
    const hinted = state.projects.find((p) => p.name === projectName);
    const owners = hinted ? [hinted, ...state.projects.filter((p) => p !== hinted)] : state.projects;
    for (const project of owners) {
      const match = project.sessions.find((item) => item.backend === "codex" && item.codexThreadId === threadId);
      if (!match) continue;
      const target = { projectName: project.name, sessionId: match.id };
      this.codexLocalIds.set(threadId, target);
      if (!this.sessionTitles.has(`${project.name}::${match.id}`)) {
        this.sessionTitles.set(`${project.name}::${match.id}`, match.title);
      }
      return target;
    }
    return null;
  }

  setCodexPath(path?: string): void {
    this.codexPath = path?.trim() || undefined;
    this.codex?.setExecutable(this.codexPath);
  }

  private syncGeminiProjectConfig(project: StoredProject): void {
    this.getGemini().configureProject(project.name, {
      mode: project.geminiMode ?? "",
      sandbox: project.geminiSandbox === true,
      autoCompact: project.geminiAutoCompact ?? "",
    });
  }

  private rememberGeminiThreadId(projectName: string, threadId: string, localSessionId: string): void {
    this.geminiLocalIds.set(threadId, { projectName, sessionId: localSessionId });
  }

  private async resolveLocalGeminiSession(projectName: string, threadId: string): Promise<V2Target | null> {
    const cached = this.geminiLocalIds.get(threadId);
    if (cached) return cached;
    const state = await this.loadState();
    const hinted = state.projects.find((item) => item.name === projectName);
    const owners = hinted ? [hinted, ...state.projects.filter((item) => item !== hinted)] : state.projects;
    for (const project of owners) {
      const match = project.sessions.find((item) => sessionBackend(item) === "gemini" && item.geminiSessionId === threadId);
      if (!match) continue;
      const target = { projectName: project.name, sessionId: match.id };
      this.geminiLocalIds.set(threadId, target);
      if (!this.sessionTitles.has(`${project.name}::${match.id}`)) {
        this.sessionTitles.set(`${project.name}::${match.id}`, match.title);
      }
      return target;
    }
    return null;
  }

  setGeminiPath(path?: string): void {
    this.geminiPath = path?.trim() || undefined;
    this.gemini?.setExecutable(this.geminiPath);
  }

  private getGemini(): GeminiManager {
    if (!this.gemini) {
      this.gemini = new GeminiManager({
        gitBashPath: this.gitBashPath,
        cacheDir: this.cacheDir,
        log: (message) => this.logLine(message),
        executable: this.geminiPath,
        delegateToOpenCode: (request) => this.delegateGeminiToOpenCode(request),
        delegateToCodex: (request) => this.delegateGeminiToCodex(request),
        onDelegateCancelled: (projectName, threadId, reason) => {
          this.cancelGeminiDelegations(projectName, threadId, reason);
        },
      });
      this.gemini.on("runtime", (status: { projectName: string; mode: "local"; state: string; startedAt?: number }) => {
        this.emit("runtime", status);
        this.syncServer?.publish({
          projectName: status.projectName,
          runtimeMode: status.mode,
          runtimeState: status.state,
        });
      });
      this.gemini.on("event", (event: V2Event) => {
        this.geminiForwardQueue = this.geminiForwardQueue
          .then(async () => {
            if (event.type === "session" && (event.state.status === "cancelled" || event.state.status === "failed")) {
              this.cancelGeminiDelegations(event.projectName, event.sessionId, `Gemini session ${event.state.status}.`);
            }
            const target = await this.resolveLocalGeminiSession(event.projectName, event.sessionId);
            let mapped: V2Event = target ? this.mapV2EventToLocalIds(event, target) : event;
            if (target) {
              const appTitle = this.sessionTitles.get(`${target.projectName}::${target.sessionId}`);
              if (appTitle) mapped = this.withSessionTitle(mapped, appTitle);
              const terminal = mapped.type === "session" &&
                (mapped.state.status === "completed" || mapped.state.status === "failed" || mapped.state.status === "cancelled");
              if (terminal || mapped.type === "question" || mapped.type === "permission") {
                await this.recordSessionActivity(target.projectName, target.sessionId);
              }
              this.publishV2EventToSync(mapped, "gemini");
            } else {
              this.publishUnmappedNotificationEvent(event);
            }
            this.emit("v2-event", mapped);
          })
          .catch((error: unknown) => this.logLine(`[gemini] failed to forward ${event.type}: ${error instanceof Error ? error.message : String(error)}`));
      });
    }
    return this.gemini;
  }

  private async ensureGeminiSessionForLocal(
    projectName: string,
    project: StoredProject,
    session: StoredSession,
    cwd: string,
  ): Promise<{ id: string; title?: string }> {
    const mgr = this.getGemini();
    this.syncGeminiProjectConfig(project);
    const previous = session.geminiSessionId;
    const title = session.title !== "New session" ? session.title : undefined;
    try {
      return await mgr.ensureThread(projectName, cwd, previous, title, project.geminiModel, project.geminiEffort);
    } catch (error) {
      if (!isMissingGeminiSessionError(error) || !previous) throw error;
      this.logLine(`[gemini] session vanished before turn, recreating project=${projectName} localSession=${session.id} lostSession=${previous}`);
      this.geminiLocalIds.delete(previous);
      const recreated = await mgr.recreateMissingSession(projectName, cwd, previous, title, project.geminiModel, project.geminiEffort);
      return { id: recreated.id, ...(recreated.title ? { title: recreated.title } : {}) };
    }
  }

  private getCodex(): CodexManager {
    if (!this.codex) {
      this.codex = new CodexManager({
        gitBashPath: this.gitBashPath,
        cacheDir: this.cacheDir,
        log: (message) => this.logLine(message),
        executable: this.codexPath,
        delegateToOpenCode: (request) => this.delegateToOpenCode(request),
        onDelegateCancelled: (projectName) => {
          this.cancelDelegations(
            (delegation) => (delegation.source ?? "codex") === "codex" && delegation.projectName === projectName,
            "Codex cancelled dynamic tool call.",
          );
        },
      });
      this.codex.on("runtime", (status: { projectName: string; mode: "local"; state: string; startedAt?: number }) => {
        this.emit("runtime", status);
        this.syncServer?.publish({
          projectName: status.projectName,
          runtimeMode: status.mode,
          runtimeState: status.state,
        });
      });
      this.codex.on("event", (event: V2Event) => {
        this.codexForwardQueue = this.codexForwardQueue
          .then(async () => {
            if (this.isDelegatedCodexEvent(event.projectName, event.sessionId)) return;
            if (event.type === "session" && (event.state.status === "cancelled" || event.state.status === "failed")) {
              this.cancelCodexDelegations(event.projectName, event.sessionId, `Codex session ${event.state.status}.`);
            }
            const target = await this.resolveLocalCodexSession(event.projectName, event.sessionId);
            const subagent = !target && Boolean(this.codex?.isSubagentThread(event.projectName, event.sessionId));
            let mapped: V2Event = target ? this.mapV2EventToLocalIds(event, target) : (subagent ? { ...event, subagent: true } : event);
            if (target) {
              const appTitle = this.sessionTitles.get(`${target.projectName}::${target.sessionId}`);
              if (appTitle) mapped = this.withSessionTitle(mapped, appTitle);
              const terminal = mapped.type === "session" &&
                (mapped.state.status === "completed" || mapped.state.status === "failed" || mapped.state.status === "cancelled");
              if (terminal || mapped.type === "question" || mapped.type === "permission") {
                await this.recordSessionActivity(target.projectName, target.sessionId);
              }
              this.publishV2EventToSync(mapped, "codex");
            } else if (!subagent) {
              this.publishUnmappedNotificationEvent(event);
            }
            this.emit("v2-event", mapped);
          })
          .catch((error: unknown) => this.logLine(`[codex] failed to forward ${event.type}: ${error instanceof Error ? error.message : String(error)}`));
      });
    }
    return this.codex;
  }

  private getChatV2(): ChatV2Manager {
    if (!this.chatV2) {
      this.chatV2 = new ChatV2Manager({
        gitBashPath: this.gitBashPath,
        cacheDir: this.cacheDir,
        log: (message) => this.logLine(message),
        keepSandboxAlive: async (projectName) => {
          const state = await this.loadState();
          const project = state.projects.find((item) => item.name === projectName);
          return project?.keepSandboxAlive === true;
        },
      });
      this.chatV2.setSandboxLimits(this.sandboxMemory, this.sandboxCpus);
      this.chatV2.setHistoryPageSizes(this.historyInitialPageSize, this.historyOlderPageSize);
      this.chatV2.replaceProjectSandboxLimits(this.projectSandboxLimits);
      this.chatV2.on("runtime", (status: V2RuntimeStatus) => {
        this.emit("runtime", status);
        this.syncServer?.publish({
          projectName: status.projectName,
          runtimeMode: status.mode,
          runtimeState: status.state,
        });
      });
      this.chatV2.on("event", (event: V2Event) => {
        this.v2ForwardQueue = this.v2ForwardQueue
          .then(async () => {
            if (this.isDelegatedOpenCodeEvent(event.projectName, event.sessionId)) return;
            const target = await this.resolveLocalSession(event.projectName, event.sessionId);
            const subagent = !target && Boolean(this.chatV2?.isSubagentSession(event.projectName, event.sessionId));
            let mapped: V2Event = target ? this.mapV2EventToLocalIds(event, target) : (subagent ? { ...event, subagent: true } : event);
            if (target) {
              const appTitle = this.sessionTitles.get(`${target.projectName}::${target.sessionId}`);
              if (appTitle) mapped = this.withSessionTitle(mapped, appTitle);
              const terminal = mapped.type === "session" &&
                (mapped.state.status === "completed" || mapped.state.status === "failed" || mapped.state.status === "cancelled");
              if (terminal || mapped.type === "question" || mapped.type === "permission") {
                await this.recordSessionActivity(target.projectName, target.sessionId);
              }
              this.publishV2EventToSync(mapped, "opencode");
            } else if (!subagent) {
              this.publishUnmappedNotificationEvent(event);
            }
            this.emit("v2-event", mapped);
          })
          .catch((error: unknown) => this.logLine(`[chatv2] failed to forward ${event.type}: ${error instanceof Error ? error.message : String(error)}`));
      });
    }
    return this.chatV2;
  }

  // ---------------------------------------------------------------------------------------
  // Mobile sync
  // ---------------------------------------------------------------------------------------

  private async codexSyncSession(projectName: string, session: StoredSession): Promise<{
    messages: ReturnType<typeof mapV2MessagesToSync>;
    status?: string;
    lastTurn?: SyncLastTurn;
    model?: { providerID: string; id: string };
    contextUsage?: SyncContextUsage;
    usage?: ChatV2SessionUsage;
    tasks?: ChatV2TaskUsage[];
    subagents?: SyncSubagent[];
    pendingQuestions?: SyncQuestion[];
    pendingPermissions?: SyncPermission[];
    historyReady?: boolean;
    historyError?: string;
  }> {
    const threadId = session.codexThreadId;
    if (!threadId) return { messages: [], historyReady: true };
    const mgr = this.getCodex();
    const historyReady = mgr.hasHistory(projectName, threadId);
    const cached = mgr.cachedSession(projectName, threadId);
    if (cached) {
      return {
        messages: mapV2MessagesToSync(cached.messages),
        historyReady,
        status: effectiveV2Status(cached.state),
        ...(cached.state.lastTurn ? { lastTurn: cached.state.lastTurn } : {}),
        ...(cached.state.model ? { model: cached.state.model } : {}),
        ...(cached.state.contextUsage ? { contextUsage: cached.state.contextUsage } : {}),
        ...(cached.state.usage ? { usage: cached.state.usage } : {}),
        ...(cached.state.tasks?.length ? { tasks: cached.state.tasks } : {}),
        ...(cached.state.subagents?.length ? { subagents: cached.state.subagents } : {}),
        ...(cached.state.pendingQuestions.length ? { pendingQuestions: cached.state.pendingQuestions as SyncQuestion[] } : {}),
        ...(cached.state.pendingPermissions.length ? { pendingPermissions: cached.state.pendingPermissions as SyncPermission[] } : {}),
      };
    }
    const summary = await mgr.cachedUsageSummary(projectName, threadId);
    if (summary) {
      return {
        messages: [],
        historyReady,
        ...(summary.usage ? { usage: summary.usage } : {}),
        ...(summary.tasks?.length ? { tasks: summary.tasks } : {}),
      };
    }
    if (historyReady) return { messages: [], historyReady: true };
    const historyError = this.syncHistoryErrors.get(`codex::${projectName}::${session.id}`);
    return { messages: [], historyReady: historyError !== undefined, ...(historyError ? { historyError } : {}) };
  }

  private async geminiSyncSession(projectName: string, session: StoredSession): Promise<{
    messages: ReturnType<typeof mapV2MessagesToSync>;
    status?: string;
    lastTurn?: SyncLastTurn;
    model?: { providerID: string; id: string; variant?: string };
    contextUsage?: SyncContextUsage;
    usage?: ChatV2SessionUsage;
    tasks?: ChatV2TaskUsage[];
    pendingQuestions?: SyncQuestion[];
    pendingPermissions?: SyncPermission[];
    historyReady?: boolean;
    historyError?: string;
  }> {
    const threadId = session.geminiSessionId;
    if (!threadId) return { messages: [], historyReady: true };
    const mgr = this.getGemini();
    const historyReady = mgr.hasHistory(projectName, threadId);
    const cached = mgr.cachedSession(projectName, threadId);
    if (cached) {
      return {
        messages: mapV2MessagesToSync(cached.messages),
        historyReady,
        status: effectiveV2Status(cached.state),
        ...(cached.state.lastTurn ? { lastTurn: cached.state.lastTurn } : {}),
        ...(cached.state.model ? { model: cached.state.model } : {}),
        ...(cached.state.contextUsage ? { contextUsage: cached.state.contextUsage } : {}),
        ...(cached.state.usage ? { usage: cached.state.usage } : {}),
        ...(cached.state.tasks?.length ? { tasks: cached.state.tasks } : {}),
        ...(cached.state.pendingQuestions.length ? { pendingQuestions: cached.state.pendingQuestions as SyncQuestion[] } : {}),
        ...(cached.state.pendingPermissions.length ? { pendingPermissions: cached.state.pendingPermissions as SyncPermission[] } : {}),
      };
    }
    const summary = await mgr.cachedUsageSummary(projectName, threadId);
    if (summary) {
      return {
        messages: [],
        historyReady,
        ...(summary.usage ? { usage: summary.usage } : {}),
        ...(summary.tasks?.length ? { tasks: summary.tasks } : {}),
      };
    }
    if (historyReady) return { messages: [], historyReady: true };
    const historyError = this.syncHistoryErrors.get(`gemini::${projectName}::${session.id}`);
    return { messages: [], historyReady: historyError !== undefined, ...(historyError ? { historyError } : {}) };
  }

  private async v2SyncSession(projectName: string, session: StoredSession, state: AppState): Promise<{
    messages: ReturnType<typeof mapV2MessagesToSync>;
    status?: string;
    lastTurn?: SyncLastTurn;
    model?: { providerID: string; id: string; variant?: string };
    contextUsage?: SyncContextUsage;
    usage?: ChatV2SessionUsage;
    tasks?: ChatV2TaskUsage[];
    subagents?: SyncSubagent[];
    backgroundJobs?: SyncBackgroundJob[];
    pendingQuestions?: SyncQuestion[];
    pendingPermissions?: SyncPermission[];
    historyReady?: boolean;
    historyError?: string;
  }> {
    if (sessionBackend(session) === "codex") return this.codexSyncSession(projectName, session);
    if (sessionBackend(session) === "gemini") return this.geminiSyncSession(projectName, session);
    const sandbox = state.sandbox;
    const ocId = sessionV2Id(session, sandbox);
    if (!ocId) return { messages: [], historyReady: true };
    const mgr = this.getChatV2();
    const historyReady = mgr.hasHistory(projectName, ocId);
    const cached = mgr.cachedSession(projectName, ocId);
    if (cached) {
      // Send whatever the adapter knows even before the full history is loaded. Gating messages on
      // `hasHistory` made a snapshot published at run completion carry `messages: []`, which wiped
      // the answer the phone had just streamed (leaving only the user row and the turn summary).
      return {
        messages: mapV2MessagesToSync(cached.messages),
        historyReady,
        status: effectiveV2Status(cached.state),
        ...(cached.state.lastTurn ? { lastTurn: cached.state.lastTurn } : {}),
        ...(cached.state.model ? { model: cached.state.model } : {}),
        ...(cached.state.contextUsage ? { contextUsage: cached.state.contextUsage } : {}),
        ...(cached.state.usage ? { usage: cached.state.usage } : {}),
        ...(cached.state.tasks?.length ? { tasks: cached.state.tasks } : {}),
        ...(cached.state.subagents?.length ? { subagents: cached.state.subagents } : {}),
        ...(cached.state.backgroundJobs?.length ? { backgroundJobs: cached.state.backgroundJobs } : {}),
        ...(cached.state.pendingQuestions.length ? { pendingQuestions: cached.state.pendingQuestions as SyncQuestion[] } : {}),
        ...(cached.state.pendingPermissions.length ? { pendingPermissions: cached.state.pendingPermissions as SyncPermission[] } : {}),
      };
    }
    if (!cached) {
      // No adapter history yet (e.g. desktop restarted while the phone opens the list): read the
      // persisted usage/tasks summary without starting OpenCode or sending cached messages.
      const summary = await mgr.cachedUsageSummary(projectName, sandbox ? "sandbox" : "local", ocId);
      if (summary) {
        return {
          messages: [],
          historyReady,
          ...(summary.usage ? { usage: summary.usage } : {}),
          ...(summary.tasks?.length ? { tasks: summary.tasks } : {}),
        };
      }
    }
    if (historyReady) return { messages: [], historyReady: true };
    // Do not start a server or sandbox just because the phone received the session list. The
    // phone requests history explicitly when the user opens a session (load-session).
    const historyKey = this.syncHistoryKey(projectName, session.id, state.sandbox);
    const historyError = this.syncHistoryErrors.get(historyKey);
    return { messages: [], historyReady: historyError !== undefined, ...(historyError ? { historyError } : {}) };
  }

  private syncHistoryKey(projectName: string, sessionId: string, sandbox: boolean): string {
    return `${sandbox ? "sandbox" : "local"}::${projectName}::${sessionId}`;
  }

  /** Phone explicitly asks for one session's history (when the user opens it). */
  async loadSyncSessionHistory(projectName: string, sessionId: string): Promise<void> {
    const state = await this.loadState();
    const { session } = requireProjectSession(state, projectName, sessionId);
    if (sessionBackend(session) === "gemini") {
      const key = `gemini::${projectName}::${session.id}`;
      if (this.warmingSessions.has(key)) return;
      this.warmingSessions.set(key, Date.now());
      try {
        await this.loadGeminiSnapshot(projectName, sessionId);
        this.syncHistoryErrors.delete(key);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        this.syncHistoryErrors.set(key, message);
        this.logLine(`[sync] gemini history load failed project=${projectName} session=${session.id}: ${message}`);
      } finally {
        this.warmingSessions.delete(key);
        await this.publishSyncSnapshot();
      }
      return;
    }
    if (sessionBackend(session) === "codex") {
      const key = `codex::${projectName}::${session.id}`;
      if (this.warmingSessions.has(key)) return;
      this.warmingSessions.set(key, Date.now());
      try {
        await this.loadCodexSnapshot(projectName, sessionId);
        this.syncHistoryErrors.delete(key);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        this.syncHistoryErrors.set(key, message);
        this.logLine(`[sync] codex history load failed project=${projectName} session=${session.id}: ${message}`);
      } finally {
        this.warmingSessions.delete(key);
        await this.publishSyncSnapshot();
      }
      return;
    }
    const sandbox = state.sandbox;
    const ocId = sessionV2Id(session, sandbox);
    const key = this.syncHistoryKey(projectName, session.id, sandbox);
    if (!ocId) {
      this.syncHistoryErrors.delete(key);
      await this.publishSyncSnapshot();
      return;
    }
    if (this.warmingSessions.has(key)) return;
    this.warmingSessions.set(key, Date.now());
    const startedAt = Date.now();
    try {
      // Same recovery path as the desktop: restore the transcript / recreate the session and keep
      // the locally cached timeline when OpenCode no longer has this id.
      const snapshot = await this.loadV2Snapshot(projectName, session.id, sandbox);
      this.syncHistoryErrors.delete(key);
      this.logLine(`[sync] v2 history loaded project=${projectName} session=${session.id} messages=${snapshot.messages.length} ms=${Date.now() - startedAt}`);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.syncHistoryErrors.set(key, message);
      this.logLine(`[sync] v2 history load failed project=${projectName} session=${session.id}: ${message}`);
    } finally {
      this.warmingSessions.delete(key);
      await this.publishSyncSnapshot();
    }
  }

  private scheduleSyncPublish(): void {
    if (this.syncPublishTimer) clearTimeout(this.syncPublishTimer);
    this.syncPublishTimer = setTimeout(() => {
      this.syncPublishTimer = undefined;
      void this.publishSyncSnapshot();
    }, 250);
  }

  private async buildSyncSnapshot(): Promise<SyncSnapshot> {
    const state = await this.loadState();
    const projects: SyncSnapshot["projects"] = [];
    for (const project of state.projects) {
      const contractorIds = new Set(project.sessions
        .map((session) => session.codexContractorSessionId)
        .filter((id): id is string => Boolean(id)));
      const sessions: SyncSnapshot["projects"][number]["sessions"] = [];
      for (const session of project.sessions) {
        // Reserved OpenCode contractors are internal Codex helpers, not phone chats.
        if (sessionBackend(session) !== "codex" && contractorIds.has(session.id)) continue;
        const sync = await this.v2SyncSession(project.name, session, state);
        sessions.push({
          id: session.id,
          title: session.title,
          updatedAt: session.updatedAt,
          ...(session.createdAt ? { createdAt: session.createdAt } : {}),
          ...(session.group ? { group: session.group } : {}),
          ...(sessionBackend(session) === "codex" ? { backend: "codex" as const } : sessionBackend(session) === "gemini" ? { backend: "gemini" as const } : {}),
          ...(session.seenAt ? { seenAt: session.seenAt } : {}),
          ...(sync.status ? { status: sync.status } : {}),
          ...(sync.model ? { model: sync.model } : {}),
          ...(sync.lastTurn ? { lastTurn: sync.lastTurn } : {}),
          ...(sync.contextUsage ? { contextUsage: sync.contextUsage } : {}),
          ...(sync.usage ? { usage: sync.usage } : {}),
          ...(sync.tasks?.length ? { tasks: sync.tasks } : {}),
          ...(sync.subagents?.length ? { subagents: sync.subagents } : {}),
          ...(sync.backgroundJobs?.length ? { backgroundJobs: sync.backgroundJobs } : {}),
          ...(sync.pendingQuestions?.length ? { pendingQuestions: sync.pendingQuestions } : {}),
          ...(sync.pendingPermissions?.length ? { pendingPermissions: sync.pendingPermissions } : {}),
          ...(sync.historyReady === false ? { historyReady: false } : {}),
          ...(sync.historyError ? { historyError: sync.historyError } : {}),
          messages: sync.messages,
        });
      }
      const activeSession = project.sessions.find((session) => session.id === project.activeSessionId);
      const cwd = projectPath(state.workspacePath, project.name);
      const runtime = activeSession && sessionBackend(activeSession) === "codex"
        ? this.getCodex().getRuntime(project.name)
        : activeSession && sessionBackend(activeSession) === "gemini"
          ? this.getGemini().getRuntime(project.name)
          : this.getChatV2().getRuntime(
            project.name,
            cwd,
            state.sandbox ? sandboxExecutable(state) : null,
          );
      const sandboxMemory = project.sandboxMemory ?? state.sandboxMemory;
      const sandboxCpus = project.sandboxCpus ?? state.sandboxCpus;
      projects.push({
        name: project.name,
        ...(project.model ? { model: project.model } : {}),
        runtimeState: runtime.state,
        runtimeMode: runtime.mode,
        ...(state.sandbox && sandboxMemory ? { sandboxMemory } : {}),
        ...(state.sandbox && sandboxCpus && sandboxCpus > 0 ? { sandboxCpus } : {}),
        activeSessionId: project.activeSessionId,
        sessions,
      });
    }
    return { projects };
  }

  private publishV2EventToSync(event: V2Event, backend: AgentBackend = "opencode"): void {
    const server = this.syncServer;
    if (!server) return;
    const sessionKey = `${event.projectName}::${event.sessionId}`;
    const title = this.sessionTitles.get(sessionKey) ?? (event.type === "session" ? event.state.title : event.type === "snapshot" ? event.snapshot.session?.title : undefined);
    const base = { projectName: event.projectName, sessionId: event.sessionId, ...(title ? { sessionTitle: title } : {}) };
    switch (event.type) {
      case "snapshot":
        return;
      case "session": {
        const derivedUpdate = event.notify === false;
        const usageOnly = event.usageOnly === true;
        const status = v2RunStatusToSync(effectiveV2Status(event.state));
        const notify = !derivedUpdate && !usageOnly && !event.subagent;
        const message = {
          ...base,
          status,
          sessionStatus: status,
          ...(derivedUpdate ? { notify: false } : {}),
          ...(event.state.contextUsage ? { contextUsage: event.state.contextUsage } : {}),
          ...(event.state.usage ? { usage: event.state.usage } : {}),
          ...(event.state.tasks?.length ? { tasks: event.state.tasks } : {}),
          ...(event.state.subagents ? { subagents: event.state.subagents } : {}),
          ...(event.state.backgroundJobs ? { backgroundJobs: event.state.backgroundJobs } : {}),
        };
        if (status === "running" || !notify) server.publish(message);
        else server.publishNotification(message);
        if (status !== "running") void server.publishSnapshot();
        return;
      }
      case "message-upsert": {
        const key = `${sessionKey}::${event.message.id}`;
        if (event.message.role === "user") {
          void server.publishSnapshot();
          return;
        }
        if (event.message.role === "assistant" && !this.v2SyncAnnounced.has(key)) {
          this.v2SyncAnnounced.add(key);
          void server.publishSnapshot();
        }
        return;
      }
      case "message-remove":
        void server.publishSnapshot();
        return;
      case "part-upsert": {
        const router = backend === "codex" ? this.codexPartRouter : backend === "gemini" ? this.geminiPartRouter : this.v2PartRouter;
        const routed = router.route(event.part);
        if (routed) server.publish({ ...base, status: "running", ...routed });
        return;
      }
      case "question":
        server.publishNotification({ ...base, question: event.request });
        return;
      case "question-resolved":
        server.publish({ ...base, questionId: event.requestId });
        return;
      case "permission":
        server.publishNotification({ ...base, permission: event.request });
        return;
      case "permission-resolved":
        server.publish({ ...base, permissionId: event.requestId });
        return;
      case "error":
        server.publishNotification({ ...base, status: "error", sessionStatus: "error" });
        void server.publishSnapshot();
        return;
      default:
        return;
    }
  }

  /**
   * If an event cannot be mapped to a local app session (stale id, restart race), still deliver
   * the user-facing phone notification and refresh the snapshot. Otherwise the desktop would
   * notify while the phone stays silent for the same run.
   */
  private publishUnmappedNotificationEvent(event: V2Event): void {
    const server = this.syncServer;
    if (!server || event.subagent) return;
    if (event.type === "session") {
      if (event.notify === false) return;
      const terminal = event.state.status === "completed" || event.state.status === "failed" || event.state.status === "cancelled";
      if (!terminal) return;
      const status = v2RunStatusToSync(event.state.status);
      this.logLine(`[sync] unmapped terminal event project=${event.projectName} ocSession=${event.sessionId} status=${status}`);
      server.publishNotification({
        projectName: event.projectName,
        sessionId: event.sessionId,
        sessionTitle: event.state.title ?? "Session",
        status,
        sessionStatus: status,
      });
      void server.publishSnapshot();
      return;
    }
    if (event.type === "question" || event.type === "permission") {
      this.logLine(`[sync] unmapped ${event.type} event project=${event.projectName} ocSession=${event.sessionId}`);
      server.publishNotification({
        projectName: event.projectName,
        sessionId: event.sessionId,
        ...(event.type === "question" ? { question: event.request } : { permission: event.request }),
      });
      void server.publishSnapshot();
    }
  }

  async initialize(): Promise<{ syncError?: string }> {
    if (this.initialized) return {};
    this.initialized = true;
    this.syncServer = new DesktopSyncServer(
      this.userDataPath,
      () => this.buildSyncSnapshot(),
      (status: SyncStatus) => this.emit("sync-status", status),
      (deviceId, command) => this.handleSyncCommand(deviceId, command),
      async (projectName) => {
        const state = await this.loadState();
        if (!state.projects.some((project) => project.name === projectName)) throw new Error("Project not found.");
        if (!state.workspacePath) throw new Error("Choose a projects folder first.");
        return projectPath(state.workspacePath, projectName);
      },
      this.createMediaPreview,
    );
    await this.syncServer.load();
    const state = await this.loadState();
    this.sandboxMemory = state.sandboxMemory ?? "";
    this.sandboxCpus = state.sandboxCpus ?? 0;
    this.applyHistoryPageSizes(state);
    for (const project of state.projects) {
      for (const session of project.sessions) {
        this.sessionTitles.set(`${project.name}::${session.id}`, session.title);
      }
    }
    if (!state.syncEnabled) return {};
    try {
      await this.syncServer.start(false);
      return {};
    } catch (error) {
      return { syncError: error instanceof Error ? error.message : String(error) };
    }
  }

  private async handleSyncCommand(_deviceId: string, command: SyncCommand): Promise<unknown> {
    const state = await this.loadState();
    const project = state.projects.find((item) => item.name === command.projectName);
    if (!project) throw new Error("Project not found.");
    if (command.type === "prompt") {
      if (!project.sessions.some((session) => session.id === command.sessionId)) throw new Error("Select a valid project session.");
      await this.promptV2(command.projectName, command.sessionId, command.prompt, state.sandbox, true);
      return undefined;
    }
    if (command.type === "create-session") return this.createSession(command.projectName, "New session", true);
    if (command.type === "delete-session") {
      await this.deleteSession(command.projectName, command.sessionId, true);
      return undefined;
    }
    if (command.type === "rename-session") {
      await this.renameSession(command.projectName, command.sessionId, command.title, true);
      return undefined;
    }
    if (command.type === "set-model") {
      await this.setProjectModel(command.projectName, command.model, true);
      return { model: command.model };
    }
    if (command.type === "list-models") return { models: await this.listV2Models(command.projectName, state.sandbox) };
    if (command.type === "mark-seen") {
      return { seenAt: await this.markSessionSeen(command.projectName, command.sessionId) };
    }
    if (command.type === "load-session") {
      await this.loadSyncSessionHistory(command.projectName, command.sessionId);
      return undefined;
    }
    if (command.type === "interrupt") {
      await this.interruptV2(command.projectName, command.sessionId, state.sandbox);
      return undefined;
    }
    if (command.type === "reply-question") {
      await this.replyQuestionV2(command.projectName, command.sessionId, command.questionId, command.answer, state.sandbox);
      return undefined;
    }
    if (command.type === "reply-permission") {
      await this.replyPermissionV2(command.projectName, command.sessionId, command.requestId, command.decision, state.sandbox);
      return undefined;
    }
    throw new Error("Unsupported request.");
  }

  getSyncStatus(): SyncStatus {
    if (!this.syncServer) throw new Error("Desktop sync is not ready.");
    return this.syncServer.getStatus();
  }

  async startSync(): Promise<SyncStatus> {
    const state = await this.loadState();
    const previous = state.syncEnabled;
    state.syncEnabled = true;
    await this.saveState(state);
    try {
      return await this.requireSyncServer().start();
    } catch (error) {
      state.syncEnabled = previous;
      await this.saveState(state);
      throw error;
    }
  }

  async stopSync(): Promise<SyncStatus> {
    const state = await this.loadState();
    const previous = state.syncEnabled;
    state.syncEnabled = false;
    await this.saveState(state);
    try {
      return await this.requireSyncServer().stop();
    } catch (error) {
      state.syncEnabled = previous;
      await this.saveState(state);
      throw error;
    }
  }

  refreshPairingCode(): SyncStatus {
    return this.requireSyncServer().refreshPairingCode();
  }

  revokeDevice(deviceId: string): Promise<SyncStatus> {
    return this.requireSyncServer().revokeDevice(deviceId);
  }

  setDevicePromptPermission(deviceId: string, allowed: boolean): Promise<SyncStatus> {
    return this.requireSyncServer().setDevicePromptPermission(deviceId, allowed);
  }

  sendTestNotification(deviceId: string): boolean {
    return this.requireSyncServer().sendTestNotification(deviceId);
  }

  /** Publish the current session snapshot to paired devices, serialized so snapshots cannot reorder. */
  async publishSyncSnapshot(): Promise<void> {
    const operation = this.syncPublishChain.then(async () => {
      try {
        await this.syncServer?.publishSnapshot();
      } catch (error) {
        this.logLine(`[sync] snapshot publish failed: ${error instanceof Error ? error.message : String(error)}`);
      }
    });
    this.syncPublishChain = operation.catch(() => undefined);
    await operation;
  }

  private requireSyncServer(): DesktopSyncServer {
    if (!this.syncServer) throw new Error("Desktop sync is not ready.");
    return this.syncServer;
  }

  // ---------------------------------------------------------------------------------------
  // Chat v2 operations (used by IPC and mobile prompts)
  // ---------------------------------------------------------------------------------------

  async ensureV2Session(projectName: string, sessionId: string, sandbox: boolean): Promise<{ opencodeSessionId: string; title: string }> {
    const state = await this.loadState();
    const { project, session, cwd } = requireProjectSession(state, projectName, sessionId);
    if (sessionBackend(session) === "gemini") {
      const previous = session.geminiSessionId;
      const ensured = await this.ensureGeminiSessionForLocal(projectName, project, session, cwd);
      if (previous && previous !== ensured.id) this.geminiLocalIds.delete(previous);
      session.geminiSessionId = ensured.id;
      this.rememberGeminiThreadId(projectName, ensured.id, session.id);
      if (ensured.title && !session.titleLocked && session.title === "New session") {
        session.title = ensured.title;
        this.sessionTitles.set(`${projectName}::${session.id}`, ensured.title);
      }
      await this.saveState(state);
      this.publishSyncSnapshot();
      return { opencodeSessionId: ensured.id, title: session.title };
    }
    if (sessionBackend(session) === "codex") {
      this.getCodex().setProjectSandboxMode(projectName, project.codexSandbox ?? "");
      const previousThreadId = session.codexThreadId;
      const ensured = await this.getCodex().ensureThread(projectName, cwd, previousThreadId, session.title !== "New session" ? session.title : undefined, project.codexModel);
      if (previousThreadId && previousThreadId !== ensured.id) this.codexLocalIds.delete(previousThreadId);
      session.codexThreadId = ensured.id;
      this.rememberCodexThreadId(projectName, ensured.id, session.id);
      if (ensured.title && !session.titleLocked && session.title === "New session") {
        session.title = ensured.title;
        this.sessionTitles.set(`${projectName}::${session.id}`, ensured.title);
      }
      await this.saveState(state);
      this.publishSyncSnapshot();
      return { opencodeSessionId: ensured.id, title: session.title };
    }
    const ensured = await this.getChatV2().ensureSession(projectName, cwd, sandbox ? sandboxExecutable(state) : null, sessionV2Id(session, sandbox), session.title !== "New session" ? session.title : undefined, state.projects.find((p) => p.name === projectName)?.model);
    setSessionV2Id(session, sandbox, ensured.id);
    this.rememberV2SessionId(projectName, ensured.id, session.id);
    if (ensured.title && !session.titleLocked && session.title === "New session") {
      session.title = ensured.title;
      this.sessionTitles.set(`${projectName}::${session.id}`, ensured.title);
    }
    await this.saveState(state);
    this.publishSyncSnapshot();
    return { opencodeSessionId: ensured.id, title: session.title };
  }

  async getV2Snapshot(projectName: string, sessionId: string, sandbox: boolean): Promise<ChatV2Snapshot> {
    return this.loadV2Snapshot(projectName, sessionId, sandbox);
  }

  /** Load the next older page of a chat's transcript on demand (lazy history). */
  async loadOlderV2History(projectName: string, sessionId: string, sandbox: boolean): Promise<ChatV2Snapshot> {
    const state = await this.loadState();
    const { session, cwd } = requireProjectSession(state, projectName, sessionId);
    if (sessionBackend(session) === "gemini") return this.loadGeminiSnapshot(projectName, sessionId);
    if (sessionBackend(session) === "codex") return this.loadCodexSnapshot(projectName, sessionId);
    const ocId = sessionV2Id(session, sandbox);
    if (!ocId) return this.loadV2Snapshot(projectName, sessionId, sandbox);
    this.rememberV2SessionId(projectName, ocId, session.id);
    const mgr = this.getChatV2();
    const sbx = sandbox ? sandboxExecutable(state) : null;
    const snap = await mgr.loadOlderHistory(projectName, cwd, sbx, ocId);
    return {
      ...snap,
      sessionId,
      session: {
        id: sessionId,
        title: snap.session?.title ?? session.title,
        updatedAt: snap.session?.updatedAt ?? session.updatedAt,
        ...(snap.session?.model ? { model: snap.session.model } : {}),
      },
      messages: snap.messages.map((message) => ({ ...message, sessionId, parts: (message.parts || []).map((part) => ({ ...part, sessionId })) })),
      state: { ...snap.state, sessionId },
    };
  }

  /**
   * Load an authoritative snapshot for a local chat, recovering an OpenCode session that no longer
   * exists (deleted SBX sandbox / wiped storage). Shared by the desktop IPC and the mobile history
   * loader, so opening a session on the phone behaves exactly like opening it on the desktop.
   */
  private async loadCodexSnapshot(projectName: string, sessionId: string): Promise<ChatV2Snapshot> {
    const state = await this.loadState();
    const { project, session, cwd } = requireProjectSession(state, projectName, sessionId);
    const mgr = this.getCodex();
    mgr.setProjectSandboxMode(projectName, project.codexSandbox ?? "");
    const previousThreadId = session.codexThreadId;
    let threadId = previousThreadId;
    let snap: ChatV2Snapshot;
    try {
      const ensured = await mgr.ensureThread(
        projectName,
        cwd,
        previousThreadId,
        session.title !== "New session" ? session.title : undefined,
        project.codexModel,
      );
      if (previousThreadId && previousThreadId !== ensured.id) this.codexLocalIds.delete(previousThreadId);
      threadId = ensured.id;
      if (session.codexThreadId !== threadId) {
        session.codexThreadId = threadId;
        await this.saveState(state);
      }
      this.rememberCodexThreadId(projectName, threadId, session.id);
      snap = await mgr.getSnapshot(projectName, cwd, threadId);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.logLine(`[codex] snapshot load failed project=${projectName} localSession=${sessionId} thread=${threadId ?? "(none)"}: ${message}`);
      const cached = threadId ? await mgr.cachedSnapshot(projectName, threadId).catch(() => undefined) : undefined;
      if (!cached) throw error;
      snap = cached;
    }
    const nextUpdatedAt = Math.max(session.updatedAt ?? 0, snap.session?.updatedAt ?? 0) || session.updatedAt;
    if (nextUpdatedAt > (session.updatedAt ?? 0)) {
      session.updatedAt = nextUpdatedAt;
      await this.saveState(state);
    }
    return {
      ...snap,
      sessionId,
      session: {
        id: sessionId,
        title: snap.session?.title ?? session.title,
        updatedAt: nextUpdatedAt,
        ...(snap.session?.model ? { model: snap.session.model } : {}),
      },
      messages: snap.messages.map((message) => ({ ...message, sessionId, parts: (message.parts || []).map((part) => ({ ...part, sessionId })) })),
      state: { ...snap.state, sessionId },
    };
  }

  private async loadGeminiSnapshot(projectName: string, sessionId: string): Promise<ChatV2Snapshot> {
    const state = await this.loadState();
    const { project, session, cwd } = requireProjectSession(state, projectName, sessionId);
    const mgr = this.getGemini();
    this.syncGeminiProjectConfig(project);
    const previousThreadId = session.geminiSessionId;
    let threadId = previousThreadId;
    let snap: ChatV2Snapshot;
    try {
      const ensured = await this.ensureGeminiSessionForLocal(projectName, project, session, cwd);
      if (previousThreadId && previousThreadId !== ensured.id) {
        this.geminiLocalIds.delete(previousThreadId);
        await mgr.cachedUsageSummary(projectName, previousThreadId).catch(() => undefined);
      }
      threadId = ensured.id;
      if (session.geminiSessionId !== threadId) {
        session.geminiSessionId = threadId;
        await this.saveState(state);
      }
      this.rememberGeminiThreadId(projectName, threadId, session.id);
      snap = await mgr.getSnapshot(projectName, cwd, threadId);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.logLine(`[gemini] snapshot load failed project=${projectName} localSession=${sessionId} thread=${threadId ?? "(none)"}: ${message}`);
      const cached = threadId ? await mgr.cachedSnapshot(projectName, threadId).catch(() => undefined) : undefined;
      if (!cached) throw error;
      snap = cached;
    }
    const nextUpdatedAt = Math.max(session.updatedAt ?? 0, snap.session?.updatedAt ?? 0) || session.updatedAt;
    if (nextUpdatedAt > (session.updatedAt ?? 0)) {
      session.updatedAt = nextUpdatedAt;
      await this.saveState(state);
    }
    return {
      ...snap,
      sessionId,
      session: {
        id: sessionId,
        title: snap.session?.title ?? session.title,
        updatedAt: nextUpdatedAt,
        ...(snap.session?.model ? { model: snap.session.model } : {}),
      },
      messages: snap.messages.map((message) => ({ ...message, sessionId, parts: (message.parts || []).map((part) => ({ ...part, sessionId })) })),
      state: { ...snap.state, sessionId },
    };
  }

  private async loadV2Snapshot(projectName: string, sessionId: string, sandbox: boolean): Promise<ChatV2Snapshot> {
    const state = await this.loadState();
    const { project, session, cwd } = requireProjectSession(state, projectName, sessionId);
    if (sessionBackend(session) === "gemini") return this.loadGeminiSnapshot(projectName, sessionId);
    if (sessionBackend(session) === "codex") return this.loadCodexSnapshot(projectName, sessionId);
    const mgr = this.getChatV2();
    const sbx = sandbox ? sandboxExecutable(state) : null;
    let ocId = sessionV2Id(session, sandbox);
    if (!ocId) {
      try {
        const ensured = await mgr.ensureSession(projectName, cwd, sbx, undefined, session.title !== "New session" ? session.title : undefined, project.model);
        ocId = ensured.id;
        setSessionV2Id(session, sandbox, ensured.id);
        await this.saveState(state);
      } catch (error) {
        this.logLine(`[chatv2] snapshot pre-create session failed project=${projectName} localSession=${sessionId}: ${error instanceof Error ? error.message : String(error)}`);
        return { projectName, sessionId, session: { id: sessionId, title: session.title, updatedAt: session.updatedAt }, messages: [], state: { sessionId, status: "idle", pendingPermissions: [], pendingQuestions: [] } };
      }
    }
    this.rememberV2SessionId(projectName, ocId, session.id);
    let snap: ChatV2Snapshot;
    try {
      snap = await mgr.getSnapshot(projectName, cwd, sbx, ocId);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      // The manager throws the typed error; the message check covers errors that were wrapped on
      // the way (older OpenCode servers report it as HTTP 404 / SessionNotFound).
      if (!isV2SessionMissingError(error) && !isMissingSessionMessage(message)) throw error;
      // OpenCode no longer has this session (deleted SBX sandbox / wiped storage) and the transcript
      // could not be re-imported. Create a fresh OpenCode session behind the SAME local chat, keep
      // the cached history on screen, and carry the prior conversation over on the next prompt.
      const lostId = ocId;
      this.logLine(`[chatv2] snapshot session missing, recreating project=${projectName} localSession=${sessionId} mode=${sandbox ? "sandbox" : "local"} ocSession=${lostId}`);
      const ensured = await mgr.ensureSession(projectName, cwd, sbx, undefined, session.title !== "New session" ? session.title : undefined, project.model);
      ocId = ensured.id;
      setSessionV2Id(session, sandbox, ensured.id);
      await this.saveState(state);
      this.rememberV2SessionId(projectName, ensured.id, session.id);
      // Read the replay text while the old cache entry still exists (migrateCache removes it).
      const replay = await this.injectRestoredContext(projectName, cwd, sessionId, sbx, lostId, ensured.id);
      // Injection is a convenience (the model reads it with the next run). Older servers have no
      // endpoint for it, so keep the text for the next prompt instead of losing the context.
      if (replay) this.restoredContext.set(this.restoredContextKey(projectName, sessionId, sandbox), replay);
      // Keep the local timeline bound to the new id so it survives an app restart.
      await mgr.migrateCache(projectName, sandbox ? "sandbox" : "local", lostId, ensured.id);
      try {
        snap = await mgr.getSnapshot(projectName, cwd, sbx, ocId);
      } catch (retryError) {
        // Never strand the user on an error screen while the local history is intact: report the
        // real reason in the log and let the chat open on the cached timeline.
        const retryMessage = retryError instanceof Error ? retryError.message : String(retryError);
        this.logLine(`[chatv2] snapshot after recreate failed project=${projectName} localSession=${sessionId} ocSession=${ocId}: ${retryMessage}`);
        snap = {
          projectName,
          sessionId,
          session: { id: sessionId, title: session.title, updatedAt: session.updatedAt },
          messages: [],
          state: { sessionId, status: "idle", title: session.title, updatedAt: session.updatedAt, pendingPermissions: [], pendingQuestions: [] },
        };
      }
    }
    // Never let an older server timestamp move a session down in the sidebar order; persist the
    // monotonic value so a later refresh from state.json cannot make the list jump either.
    const nextUpdatedAt = Math.max(session.updatedAt ?? 0, snap.session?.updatedAt ?? 0) || session.updatedAt;
    if (nextUpdatedAt > (session.updatedAt ?? 0)) {
      session.updatedAt = nextUpdatedAt;
      await this.saveState(state);
    }
    return {
      ...snap,
      sessionId,
      session: {
        id: sessionId,
        title: snap.session?.title ?? session.title,
        updatedAt: nextUpdatedAt,
        ...(snap.session?.model ? { model: snap.session.model } : {}),
      },
      messages: snap.messages.map((message) => ({ ...message, sessionId, parts: (message.parts || []).map((part) => ({ ...part, sessionId })) })),
      state: { ...snap.state, sessionId },
    };
  }

  async listV2Models(projectName: string, sandbox: boolean, backend?: AgentBackend): Promise<string[]> {
    const state = await this.loadState();
    const project = state.projects.find((item) => item.name === projectName);
    if (!project) throw new Error("Project not found.");
    if (!state.workspacePath) throw new Error("Choose a projects folder first.");
    const cwd = projectPath(state.workspacePath, projectName);
    const target = backend === "codex" || backend === "opencode" || backend === "gemini" ? backend : projectBackend(project);
    if (target === "gemini") return this.getGemini().listModels(projectName, cwd);
    if (target === "codex") return this.getCodex().listModels(projectName, cwd);
    return this.getChatV2().listModels(projectName, cwd, sandbox ? sandboxExecutable(state) : null);
  }

  async listV2ModelCatalog(projectName: string, sandbox: boolean, backend?: AgentBackend): Promise<import("../src/types").ModelCatalogEntry[]> {
    const state = await this.loadState();
    const project = state.projects.find((item) => item.name === projectName);
    if (!project) throw new Error("Project not found.");
    if (!state.workspacePath) throw new Error("Choose a projects folder first.");
    const cwd = projectPath(state.workspacePath, projectName);
    const target = backend === "codex" || backend === "opencode" || backend === "gemini" ? backend : projectBackend(project);
    if (target === "gemini") {
      return this.getGemini().listModelCatalog(projectName, cwd);
    }
    if (target === "codex") {
      return this.getCodex().listModelCatalog(projectName, cwd);
    }
    return this.getChatV2().listModelCatalog(projectName, cwd, sandbox ? sandboxExecutable(state) : null);
  }

  async getV2AuthInfo(projectName: string, sandbox: boolean, backend?: AgentBackend): Promise<import("../src/types").OpenCodeAuthInfo> {
    const state = await this.loadState();
    const project = state.projects.find((item) => item.name === projectName);
    if (!project) throw new Error("Project not found.");
    if (!state.workspacePath) throw new Error("Choose a projects folder first.");
    const cwd = projectPath(state.workspacePath, projectName);
    const target = backend === "gemini" || backend === "codex" || backend === "opencode" ? backend : projectBackend(project);
    if (target === "gemini") return this.getGemini().getAuthInfo(projectName, cwd);
    if (target === "codex") return this.getCodex().getAuthInfo(projectName, cwd);
    return this.getChatV2().getAuthInfo(projectName, cwd, sandbox ? sandboxExecutable(state) : null);
  }

  async restartV2Server(projectName: string, sandbox: boolean): Promise<void> {
    const state = await this.loadState();
    const project = state.projects.find((item) => item.name === projectName);
    if (!project) throw new Error("Project not found.");
    if (!state.workspacePath) throw new Error("Choose a projects folder first.");
    const cwd = projectPath(state.workspacePath, projectName);
    if (projectBackend(project) === "gemini") {
      this.syncGeminiProjectConfig(project);
      await this.getGemini().restartServer(projectName, cwd);
      return;
    }
    if (projectBackend(project) === "codex") {
      await this.getCodex().restartServer(projectName, cwd);
      return;
    }
    await this.getChatV2().restartServer(projectName, cwd, sandbox ? sandboxExecutable(state) : null);
  }

  private isDelegatedOpenCodeEvent(projectName: string, sessionId: string): boolean {
    if (!this.delegatedOpenCodeSessions.size) return false;
    if (this.delegatedOpenCodeSessions.has(sessionId)) return true;
    const rootId = this.chatV2?.sessionRootId(projectName, sessionId);
    return Boolean(rootId && this.delegatedOpenCodeSessions.has(rootId));
  }

  private isDelegatedCodexEvent(projectName: string, threadId: string): boolean {
    if (!this.delegatedCodexThreads.size) return false;
    if (this.delegatedCodexThreads.has(threadId)) return true;
    const root = this.codex?.rootThreadId(projectName, threadId);
    return Boolean(root && this.delegatedCodexThreads.has(root));
  }

  private updateDelegationProgressFor(source: "codex" | "gemini", projectName: string, threadId: string, callId: string, messages: ChatV2Message[]): void {
    if (source === "gemini") this.gemini?.updateDelegationProgress(projectName, threadId, callId, messages);
    else this.codex?.updateDelegationProgress(projectName, threadId, callId, messages);
  }

  /**
   * Execute a Codex dynamic-tool request through a hidden OpenCode child session. The delegated
   * session is not added to the sidebar/sync, works on the same project, and uses the project's
   * OpenCode model/credentials. Requests are serialized so parallel Codex tool calls cannot edit
   * the same project simultaneously.
   */
  private delegateToOpenCode(request: CodexDelegationRequest): Promise<string> {
    const rootThreadId = this.getCodex().rootThreadId(request.projectName, request.threadId);
    return this.runOpenCodeDelegation({ ...request, rootThreadId, source: "codex" });
  }

  private delegateGeminiToOpenCode(request: GeminiDelegationRequest): Promise<string> {
    return this.runOpenCodeDelegation({
      projectName: request.projectName,
      threadId: request.threadId,
      callId: request.callId,
      prompt: request.prompt,
      context: request.context,
      rootThreadId: request.threadId,
      source: "gemini",
    });
  }

  private runOpenCodeDelegation(request: CodexDelegationRequest & { rootThreadId: string; source: "codex" | "gemini" }): Promise<string> {
    const rootThreadId = request.rootThreadId;
    const activeKey = `${request.source}:${request.callId}`;
    const controller = new AbortController();
    this.activeDelegations.set(activeKey, {
      source: request.source,
      projectName: request.projectName,
      threadId: request.threadId,
      rootThreadId,
      cancel: (reason) => {
        if (!controller.signal.aborted) controller.abort(new Error(reason ?? "OpenCode delegation cancelled."));
      },
    });
    const cancelError = (signal: AbortSignal) => signal.reason instanceof Error
      ? signal.reason
      : new Error(String(signal.reason ?? "OpenCode delegation cancelled."));
    const throwIfCancelled = (signal: AbortSignal) => {
      if (signal.aborted) throw cancelError(signal);
    };
    const run = async (signal: AbortSignal): Promise<string> => {
      throwIfCancelled(signal);
      const state = await this.loadState();
      throwIfCancelled(signal);
      const project = state.projects.find((item) => item.name === request.projectName);
      if (!project) throw new Error("Project not found.");
      if (!state.workspacePath) throw new Error("Choose a projects folder first.");
      const cwd = projectPath(state.workspacePath, project.name);
      const sbx = state.sandbox ? sandboxExecutable(state) : null;
      const codexSession = request.source === "codex"
        ? project.sessions.find((session) =>
          sessionBackend(session) === "codex" && session.codexThreadId
          && (session.codexThreadId === rootThreadId || session.codexThreadId === request.threadId))
        : undefined;
      const contractor = codexSession?.codexContractorSessionId
        ? project.sessions.find((session) =>
          session.id === codexSession.codexContractorSessionId && sessionBackend(session) === "opencode")
        : undefined;
      const model = (contractor && codexSession?.codexContractorModel) || project.model || DEFAULT_MODEL;
      const mgr = this.getChatV2();
      const persistentKey = `${request.source}::${project.name}::${request.threadId}`;
      let sessionId: string | undefined;
      let reusedPersistent = false;
      if (request.context === "continue") {
        const existing = this.delegatedOpenCodePersistent.get(persistentKey);
        if (existing) {
          try {
            const ensured = await mgr.ensureSession(project.name, cwd, sbx, existing.sessionId, "Codex delegation", model);
            throwIfCancelled(signal);
            sessionId = ensured.id || existing.sessionId;
            reusedPersistent = true;
          } catch (error) {
            this.logLine(`[${request.source}] delegate resume failed project=${project.name} session=${existing.sessionId}: ${error instanceof Error ? error.message : String(error)}`);
            this.delegatedOpenCodePersistent.delete(persistentKey);
            await mgr.deleteSession(project.name, cwd, sbx, existing.sessionId).catch((cleanupError: unknown) => {
              this.logLine(`[${request.source}] delegate stale cleanup failed session=${existing.sessionId}: ${cleanupError instanceof Error ? cleanupError.message : String(cleanupError)}`);
            });
            this.delegatedOpenCodeSessions.delete(existing.sessionId);
          }
        }
      } else {
        // A fresh delegation starts with empty context and resets any kept conversation for this caller.
        const previous = this.delegatedOpenCodePersistent.get(persistentKey);
        if (previous) {
          this.delegatedOpenCodePersistent.delete(persistentKey);
          await mgr.deleteSession(project.name, cwd, sbx, previous.sessionId).catch((error: unknown) => {
            this.logLine(`[${request.source}] delegate reset cleanup failed session=${previous.sessionId}: ${error instanceof Error ? error.message : String(error)}`);
          });
          this.delegatedOpenCodeSessions.delete(previous.sessionId);
        }
      }
      throwIfCancelled(signal);
      if (!sessionId) {
        const ensured = await mgr.ensureSession(project.name, cwd, sbx, undefined, "Codex delegation", model);
        if (signal.aborted) {
          await mgr.deleteSession(project.name, cwd, sbx, ensured.id).catch(() => undefined);
          throw cancelError(signal);
        }
        sessionId = ensured.id;
      }
      const activeSessionId = sessionId;
      this.delegatedOpenCodeSessions.add(activeSessionId);
      // Keep the latest hidden conversation even after a fresh run so a follow-up
      // `context: "continue"` can ask the same worker what it did. The next fresh call resets it.
      this.delegatedOpenCodePersistent.set(persistentKey, {
        projectName: project.name,
        sessionId: activeSessionId,
        rootThreadId,
        callerThreadId: request.threadId,
        source: request.source,
      });
      let listener: ((event: V2Event) => void) | undefined;
      let abortListener: (() => void) | undefined;
      let timer: ReturnType<typeof setTimeout> | undefined;
      let settleTimer: ReturnType<typeof setTimeout> | undefined;
      const progressMessages = new Map<string, ChatV2Message>();
      let progressTimer: ReturnType<typeof setTimeout> | undefined;
      let keepPersistent = false;
      let interrupted = false;
      try {
        this.logLine(`[${request.source}] delegate opencode start project=${project.name} thread=${request.threadId} call=${request.callId} model=${model} context=${request.context}${reusedPersistent ? " reused=1" : ""}${contractor ? ` contractor=${contractor.id}` : ""} chars=${request.prompt.length}`);
        let resolveDone: (() => void) | undefined;
        let rejectDone: ((error: Error) => void) | undefined;
        const completion = new Promise<void>((resolve, reject) => {
          resolveDone = resolve;
          rejectDone = reject;
        });
        const clearSettleTimer = () => {
          if (!settleTimer) return;
          clearTimeout(settleTimer);
          settleTimer = undefined;
        };
        const resolveCompletion = () => {
          clearSettleTimer();
          resolveDone?.();
        };
        const rejectCompletion = (error: Error) => {
          clearSettleTimer();
          rejectDone?.(error);
        };
        const flushProgress = () => {
          if (progressTimer) {
            clearTimeout(progressTimer);
            progressTimer = undefined;
          }
          if (!progressMessages.size) return;
          try {
            this.updateDelegationProgressFor(request.source, project.name, request.threadId, request.callId, compactDelegationMessages(progressMessages));
          } catch (error) {
            this.logLine(`[${request.source}] delegate progress update failed: ${error instanceof Error ? error.message : String(error)}`);
          }
        };
        const scheduleProgress = () => {
          if (progressTimer) return;
          progressTimer = setTimeout(flushProgress, 150);
          progressTimer.unref?.();
        };
        // Attach a handler immediately so an early rejection (e.g. a question event) cannot
        // surface as an unhandled rejection while prompt() is still in flight.
        void completion.catch(() => undefined);
        let backgroundWorkSeen = false;
        listener = (event: V2Event) => {
          if (event.projectName !== project.name) return;
          if (event.sessionId === activeSessionId) {
            if (event.type === "message-upsert") {
              progressMessages.set(event.message.id, event.message);
              scheduleProgress();
            } else if (event.type === "part-upsert") {
              const existing = progressMessages.get(event.messageId) ?? {
                id: event.messageId,
                sessionId: event.sessionId,
                role: "assistant" as const,
                parts: [],
              };
              const parts = existing.parts.some((part) => part.id === event.part.id)
                ? existing.parts.map((part) => part.id === event.part.id ? event.part : part)
                : [...existing.parts, event.part];
              progressMessages.set(existing.id, { ...existing, parts });
              scheduleProgress();
            } else if (event.type === "message-remove") {
              progressMessages.delete(event.messageId);
              scheduleProgress();
            }
          }
          const delegatedEvent = event.sessionId === activeSessionId || this.isDelegatedOpenCodeEvent(event.projectName, event.sessionId);
          if (event.type === "permission" && delegatedEvent) {
            void mgr.replyPermission(project.name, cwd, sbx, event.sessionId, event.request.id, "always").catch((error: unknown) => {
              this.logLine(`[${request.source}] delegate permission auto-reply failed: ${error instanceof Error ? error.message : String(error)}`);
            });
            return;
          }
          if (event.type === "question" && delegatedEvent) {
            rejectCompletion(new Error("OpenCode asked for user input during a delegated task."));
            return;
          }
          if (event.sessionId === activeSessionId && (event.type === "message-upsert" || event.type === "part-upsert")) {
            if (settleTimer) {
              clearSettleTimer();
              backgroundWorkSeen = false;
            }
          }
          if (event.type !== "session" || event.sessionId !== activeSessionId) return;
          const sessionState = event.state;
          const runningSubagent = Boolean(sessionState.subagents?.some((item) => item.status === "running" || item.status === "waiting"));
          const runningJob = Boolean(sessionState.backgroundJobs?.some((item) => item.status === "running"));
          const activeRun = sessionState.status === "running" || sessionState.status === "starting" || sessionState.status === "waiting" || sessionState.status === "needs-input";
          if (activeRun) {
            clearSettleTimer();
            backgroundWorkSeen = false;
            return;
          }
          const terminal = sessionState.status === "completed" || sessionState.status === "failed" || sessionState.status === "cancelled";
          if (!terminal) return;
          if (runningSubagent || runningJob) {
            backgroundWorkSeen = true;
            clearSettleTimer();
            return;
          }
          if (backgroundWorkSeen) {
            // OpenCode wakes the model with a synthetic background result after a job finishes.
            // Give it a short grace window to start that follow-up turn before settling with the
            // pre-background answer (which usually just says "I started it in the background").
            if (!settleTimer) {
              settleTimer = setTimeout(() => {
                settleTimer = undefined;
                this.logLine(`[${request.source}] delegate background settled without follow-up project=${project.name} call=${request.callId}`);
                resolveDone?.();
              }, 3000);
              settleTimer.unref?.();
            }
            return;
          }
          if (sessionState.status === "completed") resolveCompletion();
          else rejectCompletion(new Error(sessionState.error || `OpenCode session ${sessionState.status}`));
        };
        mgr.on("event", listener);
        abortListener = () => {
          const error = cancelError(signal);
          rejectCompletion(error);
          if (!interrupted) {
            interrupted = true;
            void mgr.interrupt(project.name, cwd, sbx, activeSessionId).catch((interruptError: unknown) => {
              this.logLine(`[${request.source}] delegate interrupt failed project=${project.name} call=${request.callId}: ${interruptError instanceof Error ? interruptError.message : String(interruptError)}`);
            });
          }
        };
        if (signal.aborted) abortListener();
        else signal.addEventListener("abort", abortListener, { once: true });
        timer = setTimeout(() => rejectCompletion(new Error("OpenCode delegation timed out after 15 minutes.")), 15 * 60 * 1000);
        timer.unref?.();
        await mgr.prompt(
          project.name,
          cwd,
          sbx,
          activeSessionId,
          `${request.prompt}\n\n${DELEGATED_WORKER_RULES}`,
          undefined,
          model,
        );
        throwIfCancelled(signal);
        await completion;
        throwIfCancelled(signal);
        const snap = await mgr.getSnapshot(project.name, cwd, sbx, activeSessionId);
        throwIfCancelled(signal);
        const assistant = [...snap.messages].reverse().find((message) =>
          message.role === "assistant" && message.parts.some((part) => part.kind === "text" && part.text?.trim()));
        const text = assistant?.parts
          .filter((part) => part.kind === "text")
          .map((part) => part.text ?? "")
          .join("\n\n")
          .trim() ?? "";
        if (!text) throw new Error("OpenCode finished without a text response.");
        const result = text.length > 64_000 ? `${text.slice(0, 64_000)}\n…(truncated; ask for a narrower summary or write the rest to a file)` : text;
        keepPersistent = true;
        this.logLine(`[${request.source}] delegate opencode done project=${project.name} call=${request.callId} context=${request.context} kept=1 chars=${result.length}`);
        return result;
      } catch (error) {
        // Keep partial work on cancellation/error so a follow-up `context: "continue"` can ask
        // the same hidden worker what it did instead of spawning a blank session with no memory.
        keepPersistent = true;
        this.delegatedOpenCodePersistent.set(persistentKey, {
          projectName: project.name,
          sessionId: activeSessionId,
          rootThreadId,
          callerThreadId: request.threadId,
          source: request.source,
        });
        this.logLine(`[${request.source}] delegate opencode ${signal.aborted ? "cancelled" : "failed"} project=${project.name} call=${request.callId} kept=1 reason=${error instanceof Error ? error.message : String(error)}`);
        if (!interrupted) {
          interrupted = true;
          await mgr.interrupt(project.name, cwd, sbx, activeSessionId).catch((interruptError: unknown) => {
            this.logLine(`[${request.source}] delegate interrupt failed: ${interruptError instanceof Error ? interruptError.message : String(interruptError)}`);
          });
        }
        throw error;
      } finally {
        if (listener) mgr.off("event", listener);
        if (abortListener) signal.removeEventListener("abort", abortListener);
        if (timer) clearTimeout(timer);
        if (settleTimer) clearTimeout(settleTimer);
        if (progressTimer) clearTimeout(progressTimer);
        if (progressMessages.size) {
          try {
            this.updateDelegationProgressFor(request.source, project.name, request.threadId, request.callId, compactDelegationMessages(progressMessages));
          } catch (error) {
            this.logLine(`[${request.source}] delegate final progress update failed: ${error instanceof Error ? error.message : String(error)}`);
          }
        }
        if (!keepPersistent) {
          await mgr.deleteSession(project.name, cwd, sbx, activeSessionId).catch((error: unknown) => {
            this.logLine(`[${request.source}] delegate cleanup failed: ${error instanceof Error ? error.message : String(error)}`);
          });
          this.delegatedOpenCodeSessions.delete(activeSessionId);
          const kept = this.delegatedOpenCodePersistent.get(persistentKey);
          if (kept?.sessionId === activeSessionId) this.delegatedOpenCodePersistent.delete(persistentKey);
        }
      }
    };
    const result = this.enqueueDelegation(request.projectName, controller.signal, (signal) => run(signal));
    return result.finally(() => {
      this.activeDelegations.delete(activeKey);
    });
  }

  private delegateGeminiToCodex(request: GeminiDelegationRequest): Promise<string> {
    const activeKey = `gemini:${request.callId}`;
    const controller = new AbortController();
    this.activeDelegations.set(activeKey, {
      source: "gemini",
      projectName: request.projectName,
      threadId: request.threadId,
      rootThreadId: request.threadId,
      cancel: (reason) => {
        if (!controller.signal.aborted) controller.abort(new Error(reason ?? "Codex delegation cancelled."));
      },
    });
    const cancelError = (signal: AbortSignal) => signal.reason instanceof Error
      ? signal.reason
      : new Error(String(signal.reason ?? "Codex delegation cancelled."));
    const throwIfCancelled = (signal: AbortSignal) => {
      if (signal.aborted) throw cancelError(signal);
    };
    const run = async (signal: AbortSignal): Promise<string> => {
      throwIfCancelled(signal);
      const state = await this.loadState();
      throwIfCancelled(signal);
      const project = state.projects.find((item) => item.name === request.projectName);
      if (!project) throw new Error("Project not found.");
      if (!state.workspacePath) throw new Error("Choose a projects folder first.");
      const cwd = projectPath(state.workspacePath, project.name);
      const mgr = this.getCodex();
      mgr.setProjectSandboxMode(request.projectName, project.codexSandbox ?? "");
      const persistentKey = `gemini::${project.name}::${request.threadId}`;
      let threadId: string | undefined;
      let reused = false;
      if (request.context === "continue") {
        const existing = this.delegatedCodexPersistent.get(persistentKey);
        if (existing) {
          try {
            const ensured = await mgr.ensureThread(project.name, cwd, existing.threadId, "Gemini delegation", project.codexModel);
            throwIfCancelled(signal);
            threadId = ensured.id;
            reused = true;
          } catch (error) {
            this.logLine(`[gemini] delegate codex resume failed project=${project.name} session=${existing.threadId}: ${error instanceof Error ? error.message : String(error)}`);
            this.delegatedCodexPersistent.delete(persistentKey);
            this.delegatedCodexThreads.delete(existing.threadId);
            await mgr.deleteSession(project.name, existing.threadId).catch(() => undefined);
          }
        }
      } else {
        const previous = this.delegatedCodexPersistent.get(persistentKey);
        if (previous) {
          this.delegatedCodexPersistent.delete(persistentKey);
          this.delegatedCodexThreads.delete(previous.threadId);
          await mgr.deleteSession(project.name, previous.threadId).catch((error: unknown) => {
            this.logLine(`[gemini] delegate codex reset cleanup failed session=${previous.threadId}: ${error instanceof Error ? error.message : String(error)}`);
          });
        }
      }
      throwIfCancelled(signal);
      if (!threadId) {
        const ensured = await mgr.ensureThread(project.name, cwd, undefined, "Gemini delegation", project.codexModel);
        throwIfCancelled(signal);
        threadId = ensured.id;
      }
      const activeThreadId = threadId;
      this.delegatedCodexThreads.add(activeThreadId);
      this.delegatedCodexPersistent.set(persistentKey, {
        projectName: project.name,
        threadId: activeThreadId,
        rootThreadId: request.threadId,
        callerThreadId: request.threadId,
      });
      let listener: ((event: V2Event) => void) | undefined;
      let abortListener: (() => void) | undefined;
      let timer: ReturnType<typeof setTimeout> | undefined;
      let progressTimer: ReturnType<typeof setTimeout> | undefined;
      const progressMessages = new Map<string, ChatV2Message>();
      let interrupted = false;
      try {
        this.logLine(`[gemini] delegate codex start project=${project.name} thread=${request.threadId} call=${request.callId} model=${project.codexModel ?? "(default)"} context=${request.context}${reused ? " reused=1" : ""} chars=${request.prompt.length}`);
        let resolveDone: (() => void) | undefined;
        let rejectDone: ((error: Error) => void) | undefined;
        const completion = new Promise<void>((resolve, reject) => {
          resolveDone = resolve;
          rejectDone = reject;
        });
        void completion.catch(() => undefined);
        const flushProgress = () => {
          if (progressTimer) {
            clearTimeout(progressTimer);
            progressTimer = undefined;
          }
          if (!progressMessages.size) return;
          try {
            this.updateDelegationProgressFor("gemini", project.name, request.threadId, request.callId, compactDelegationMessages(progressMessages));
          } catch (error) {
            this.logLine(`[gemini] delegate codex progress update failed: ${error instanceof Error ? error.message : String(error)}`);
          }
        };
        const scheduleProgress = () => {
          if (progressTimer) return;
          progressTimer = setTimeout(flushProgress, 150);
          progressTimer.unref?.();
        };
        listener = (event: V2Event) => {
          if (event.projectName !== project.name) return;
          const delegatedEvent = event.sessionId === activeThreadId || this.isDelegatedCodexEvent(event.projectName, event.sessionId);
          if (!delegatedEvent) return;
          if (event.type === "permission") {
            void mgr.replyPermission(event.sessionId, event.request.id, "always", project.name).catch((error: unknown) => {
              this.logLine(`[gemini] delegate codex permission auto-reply failed: ${error instanceof Error ? error.message : String(error)}`);
            });
            return;
          }
          if (event.type === "question") {
            rejectDone?.(new Error("Codex asked for user input during a delegated task."));
            return;
          }
          if (event.sessionId === activeThreadId) {
            if (event.type === "message-upsert") {
              progressMessages.set(event.message.id, event.message);
              scheduleProgress();
            } else if (event.type === "part-upsert") {
              const existing = progressMessages.get(event.messageId) ?? {
                id: event.messageId,
                sessionId: event.sessionId,
                role: "assistant" as const,
                parts: [],
              };
              const parts = existing.parts.some((part) => part.id === event.part.id)
                ? existing.parts.map((part) => part.id === event.part.id ? event.part : part)
                : [...existing.parts, event.part];
              progressMessages.set(existing.id, { ...existing, parts });
              scheduleProgress();
            } else if (event.type === "message-remove") {
              progressMessages.delete(event.messageId);
              scheduleProgress();
            }
          }
          if (event.type !== "session" || event.sessionId !== activeThreadId) return;
          const status = event.state.status;
          if (status === "running" || status === "starting" || status === "waiting" || status === "needs-input") return;
          if (status === "completed") resolveDone?.();
          else if (status === "failed" || status === "cancelled") {
            rejectDone?.(new Error(event.state.error || `Codex session ${status}`));
          }
        };
        mgr.on("event", listener);
        abortListener = () => {
          rejectDone?.(cancelError(signal));
          if (!interrupted) {
            interrupted = true;
            void mgr.interrupt(project.name, cwd, activeThreadId).catch((interruptError: unknown) => {
              this.logLine(`[gemini] delegate codex interrupt failed project=${project.name} call=${request.callId}: ${interruptError instanceof Error ? interruptError.message : String(interruptError)}`);
            });
          }
        };
        if (signal.aborted) abortListener();
        else signal.addEventListener("abort", abortListener, { once: true });
        timer = setTimeout(() => rejectDone?.(new Error("Codex delegation timed out after 15 minutes.")), 15 * 60 * 1000);
        timer.unref?.();
        const effectiveEffort = mgr.resolveEffort(project.codexModel, project.codexEffort);
        await mgr.prompt(
          project.name,
          cwd,
          activeThreadId,
          `${request.prompt}\n\n${DELEGATED_WORKER_RULES}`,
          undefined,
          project.codexModel,
          effectiveEffort,
          project.codexServiceTier ?? "",
          project.codexSummary ?? "",
        );
        throwIfCancelled(signal);
        await completion;
        throwIfCancelled(signal);
        const snap = await mgr.getSnapshot(project.name, cwd, activeThreadId);
        throwIfCancelled(signal);
        const assistant = [...snap.messages].reverse().find((message) =>
          message.role === "assistant" && message.parts.some((part) => part.kind === "text" && part.text?.trim()));
        const text = assistant?.parts
          .filter((part) => part.kind === "text")
          .map((part) => part.text ?? "")
          .join("\n\n")
          .trim() ?? "";
        if (!text) throw new Error("Codex finished without a text response.");
        const result = text.length > 64_000 ? `${text.slice(0, 64_000)}\n…(truncated; ask for a narrower summary or write the rest to a file)` : text;
        this.logLine(`[gemini] delegate codex done project=${project.name} call=${request.callId} context=${request.context} kept=1 chars=${result.length}`);
        return result;
      } catch (error) {
        this.logLine(`[gemini] delegate codex ${signal.aborted ? "cancelled" : "failed"} project=${project.name} call=${request.callId} kept=1 reason=${error instanceof Error ? error.message : String(error)}`);
        if (!interrupted) {
          interrupted = true;
          await mgr.interrupt(project.name, cwd, activeThreadId).catch((interruptError: unknown) => {
            this.logLine(`[gemini] delegate codex interrupt failed: ${interruptError instanceof Error ? interruptError.message : String(interruptError)}`);
          });
        }
        throw error;
      } finally {
        if (listener) mgr.off("event", listener);
        if (abortListener) signal.removeEventListener("abort", abortListener);
        if (timer) clearTimeout(timer);
        if (progressTimer) clearTimeout(progressTimer);
        if (progressMessages.size) {
          try {
            this.updateDelegationProgressFor("gemini", project.name, request.threadId, request.callId, compactDelegationMessages(progressMessages));
          } catch (error) {
            this.logLine(`[gemini] delegate codex final progress update failed: ${error instanceof Error ? error.message : String(error)}`);
          }
        }
      }
    };
    const result = this.enqueueDelegation(request.projectName, controller.signal, (signal) => run(signal));
    return result.finally(() => {
      this.activeDelegations.delete(activeKey);
    });
  }

  private enqueueDelegation(
    projectName: string,
    signal: AbortSignal,
    run: (signal: AbortSignal) => Promise<string>,
  ): Promise<string> {
    return new Promise((resolve, reject) => {
      let queue = this.delegatedOpenCodeQueues.get(projectName);
      if (!queue) {
        queue = { running: false, items: [] };
        this.delegatedOpenCodeQueues.set(projectName, queue);
      }
      const item: DelegationQueueItem = { run, signal, resolve, reject, started: false };
      const onAbort = () => {
        if (item.started) return;
        const index = queue!.items.indexOf(item);
        if (index >= 0) queue!.items.splice(index, 1);
        item.cleanupAbort?.();
        reject(signal.reason instanceof Error ? signal.reason : new Error(String(signal.reason ?? "OpenCode delegation cancelled.")));
        if (!queue!.running && !queue!.items.length) this.delegatedOpenCodeQueues.delete(projectName);
      };
      item.cleanupAbort = () => signal.removeEventListener("abort", onAbort);
      if (signal.aborted) {
        onAbort();
        return;
      }
      signal.addEventListener("abort", onAbort, { once: true });
      queue.items.push(item);
      void this.pumpDelegationQueue(projectName);
    });
  }

  private async pumpDelegationQueue(projectName: string): Promise<void> {
    const queue = this.delegatedOpenCodeQueues.get(projectName);
    if (!queue || queue.running) return;
    const item = queue.items.shift();
    if (!item) {
      this.delegatedOpenCodeQueues.delete(projectName);
      return;
    }
    item.started = true;
    item.cleanupAbort?.();
    queue.running = true;
    try {
      if (item.signal.aborted) {
        throw item.signal.reason instanceof Error ? item.signal.reason : new Error("OpenCode delegation cancelled.");
      }
      const result = await item.run(item.signal);
      item.resolve(result);
    } catch (error) {
      item.reject(error instanceof Error ? error : new Error(String(error)));
    } finally {
      queue.running = false;
      if (queue.items.length) void this.pumpDelegationQueue(projectName);
      else this.delegatedOpenCodeQueues.delete(projectName);
    }
  }

  private cancelDelegations(filter: (delegation: ActiveDelegation) => boolean, reason: string): number {
    let count = 0;
    for (const [callId, delegation] of [...this.activeDelegations]) {
      if (!filter(delegation)) continue;
      count += 1;
      this.logLine(`[${delegation.source ?? "codex"}] delegate cancel call=${callId} project=${delegation.projectName} thread=${delegation.threadId} reason=${reason}`);
      delegation.cancel(reason);
    }
    return count;
  }

  private cancelCodexDelegations(projectName: string, threadId: string, reason: string): number {
    return this.cancelDelegations(
      (delegation) => (delegation.source ?? "codex") === "codex" && delegation.projectName === projectName
        && (delegation.threadId === threadId || delegation.rootThreadId === threadId),
      reason,
    );
  }

  private cancelGeminiDelegations(projectName: string, threadId: string, reason: string): number {
    return this.cancelDelegations(
      (delegation) => delegation.source === "gemini" && delegation.projectName === projectName
        && (delegation.threadId === threadId || delegation.rootThreadId === threadId),
      reason,
    );
  }

  /** Best-effort cleanup of kept hidden Codex threads for deleted Gemini sessions or shutdown. */
  private async releaseDelegatedCodexPersistent(filter: (entry: { projectName: string; threadId: string; rootThreadId: string; callerThreadId: string }) => boolean): Promise<void> {
    const entries = [...this.delegatedCodexPersistent.entries()].filter(([, entry]) => filter(entry));
    if (!entries.length) return;
    for (const [key] of entries) this.delegatedCodexPersistent.delete(key);
    const mgr = this.codex;
    for (const [, entry] of entries) {
      this.delegatedCodexThreads.delete(entry.threadId);
      if (mgr) {
        await mgr.deleteSession(entry.projectName, entry.threadId).catch((error: unknown) => {
          this.logLine(`[gemini] persistent Codex delegation cleanup failed thread=${entry.threadId}: ${error instanceof Error ? error.message : String(error)}`);
        });
      }
    }
  }

  /** Best-effort cleanup of kept hidden OpenCode conversations for deleted Codex/Gemini sessions or shutdown. */
  private async releaseDelegatedPersistent(filter: (entry: { projectName: string; sessionId: string; rootThreadId: string; callerThreadId: string; source: "codex" | "gemini" }) => boolean): Promise<void> {
    const entries = [...this.delegatedOpenCodePersistent.entries()].filter(([, entry]) => filter(entry));
    if (!entries.length) return;
    for (const [key] of entries) this.delegatedOpenCodePersistent.delete(key);
    const mgr = this.chatV2;
    if (!mgr) {
      for (const [, entry] of entries) this.delegatedOpenCodeSessions.delete(entry.sessionId);
      return;
    }
    const state = await this.loadState().catch(() => undefined);
    for (const [, entry] of entries) {
      if (state?.workspacePath) {
        const cwd = projectPath(state.workspacePath, entry.projectName);
        const sbx = state.sandbox ? sandboxExecutable(state) : null;
        await mgr.deleteSession(entry.projectName, cwd, sbx, entry.sessionId).catch((error: unknown) => {
          this.logLine(`[${entry.source}] persistent delegation cleanup failed session=${entry.sessionId}: ${error instanceof Error ? error.message : String(error)}`);
        });
      }
      this.delegatedOpenCodeSessions.delete(entry.sessionId);
    }
  }

  async promptV2(projectName: string, sessionId: string, prompt: string, sandbox: boolean, enforceIdle = false, delivery?: ChatV2Delivery): Promise<{ opencodeSessionId: string; userMessageId: string }> {
    {
      const initial = await this.loadState();
      const { project: initialProject, session: initialSession } = requireProjectSession(initial, projectName, sessionId);
      if (sessionBackend(initialSession) === "codex") return this.promptCodex(projectName, sessionId, prompt, enforceIdle);
      if (sessionBackend(initialSession) === "gemini") return this.promptGemini(projectName, sessionId, prompt, enforceIdle);
      if (contractorOwner(initialProject, sessionId)) {
        throw new Error("This OpenCode session is reserved as a Codex contractor and cannot be used as a chat.");
      }
    }
    const lockKey = `${sandbox ? "sandbox" : "local"}::${projectName}::${sessionId}`;
    if (this.pendingPrompts.has(lockKey)) {
      throw new Error("The agent is still working in this session. Wait for it to finish or stop it first.");
    }
    this.pendingPrompts.add(lockKey);
    const mgr = this.getChatV2();
    let earlyOcId: string | undefined;
    let earlyMessageId: string | undefined;
    try {
      const state = await this.loadState();
      const { session } = requireProjectSession(state, projectName, sessionId);
      const existingId = sessionV2Id(session, sandbox);
      if (enforceIdle && existingId) {
        const cached = mgr.cachedSession(projectName, existingId);
        if (cached && isRunningStatus(cached.state.status)) {
          throw new Error("The agent is still working in this session. Wait for it to finish or stop it first.");
        }
      }
      // Echo the user's message immediately — before the idle probe, session verification or model
      // check round-trips (each can take seconds, especially through `sbx exec`). The desktop and
      // the phone both learn about the row from this event/snapshot.
      if (existingId) {
        this.rememberV2SessionId(projectName, existingId, sessionId);
        earlyOcId = existingId;
        earlyMessageId = mgr.beginPrompt(projectName, existingId, prompt, delivery);
      }
      try {
        if (enforceIdle) await this.assertSessionIdle(projectName, sessionId, sandbox, true);
        return await this.promptV2Unlocked(projectName, sessionId, prompt, sandbox, earlyOcId, earlyMessageId, delivery);
      } catch (error) {
        if (earlyOcId && earlyMessageId) mgr.dropPrompt(projectName, earlyOcId, earlyMessageId, true);
        throw error;
      }
    } finally {
      this.pendingPrompts.delete(lockKey);
    }
  }

  private async promptCodex(projectName: string, sessionId: string, prompt: string, enforceIdle: boolean): Promise<{ opencodeSessionId: string; userMessageId: string }> {
    const lockKey = `codex::${projectName}::${sessionId}`;
    if (this.pendingPrompts.has(lockKey)) {
      throw new Error("The agent is still working in this session. Wait for it to finish or stop it first.");
    }
    this.pendingPrompts.add(lockKey);
    try {
      const state = await this.loadState();
      const { project, session, cwd } = requireProjectSession(state, projectName, sessionId);
      const mgr = this.getCodex();
      mgr.setProjectSandboxMode(projectName, project.codexSandbox ?? "");
      if (enforceIdle && session.codexThreadId) {
        const cached = mgr.cachedSession(projectName, session.codexThreadId);
        if (cached && isRunningStatus(cached.state.status)) {
          throw new Error("The agent is still working in this session. Wait for it to finish or stop it first.");
        }
      }
      try {
        if (!session.titleLocked && session.title === "New session") {
          session.title = prompt.slice(0, 48) || "New session";
          this.sessionTitles.set(`${projectName}::${session.id}`, session.title);
        }
        const title = session.title !== "New session" ? session.title : undefined;
        let ensured = await mgr.ensureThread(projectName, cwd, session.codexThreadId, title, project.codexModel);
        if (session.codexThreadId && session.codexThreadId !== ensured.id) this.codexLocalIds.delete(session.codexThreadId);
        session.codexThreadId = ensured.id;
        this.rememberCodexThreadId(projectName, ensured.id, session.id);
        session.updatedAt = Date.now();
        await this.saveState(state);
        this.publishSyncSnapshot();
        const effectiveEffort = mgr.resolveEffort(project.codexModel, project.codexEffort);
        const sendToThread = (threadId: string) => mgr.prompt(
          projectName,
          cwd,
          threadId,
          prompt,
          undefined,
          project.codexModel,
          effectiveEffort,
          project.codexServiceTier ?? "",
          project.codexSummary ?? "",
        );
        let result;
        try {
          result = await sendToThread(ensured.id);
        } catch (error) {
          if (!isMissingCodexThreadError(error)) throw error;
          const lostThreadId = ensured.id;
          this.logLine(`[codex] thread vanished before turn, recreating project=${projectName} localSession=${sessionId} lostThread=${lostThreadId}`);
          this.codexLocalIds.delete(lostThreadId);
          ensured = await mgr.recreateMissingThread(projectName, cwd, lostThreadId, title, project.codexModel);
          session.codexThreadId = ensured.id;
          this.rememberCodexThreadId(projectName, ensured.id, session.id);
          session.updatedAt = Date.now();
          await this.saveState(state);
          this.publishSyncSnapshot();
          result = await sendToThread(ensured.id);
        }
        return { opencodeSessionId: ensured.id, userMessageId: result.userMessageId };
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        this.logLine(`[codex] prompt failed project=${projectName} localSession=${sessionId}: ${message}`);
        throw new Error(`Codex prompt failed (project=${projectName}, session=${sessionId}): ${message}`);
      }
    } finally {
      this.pendingPrompts.delete(lockKey);
    }
  }

  private async promptGemini(projectName: string, sessionId: string, prompt: string, enforceIdle: boolean): Promise<{ opencodeSessionId: string; userMessageId: string }> {
    const lockKey = `gemini::${projectName}::${sessionId}`;
    if (this.pendingPrompts.has(lockKey)) {
      throw new Error("The agent is still working in this session. Wait for it to finish or stop it first.");
    }
    this.pendingPrompts.add(lockKey);
    try {
      const state = await this.loadState();
      const { project, session, cwd } = requireProjectSession(state, projectName, sessionId);
      const mgr = this.getGemini();
      this.syncGeminiProjectConfig(project);
      if (enforceIdle && session.geminiSessionId) {
        const cached = mgr.cachedSession(projectName, session.geminiSessionId);
        if (cached && isRunningStatus(cached.state.status)) {
          throw new Error("The agent is still working in this session. Wait for it to finish or stop it first.");
        }
      }
      try {
        if (!session.titleLocked && session.title === "New session") {
          session.title = prompt.slice(0, 48) || "New session";
          this.sessionTitles.set(`${projectName}::${session.id}`, session.title);
        }
        const title = session.title !== "New session" ? session.title : undefined;
        let ensured = await this.ensureGeminiSessionForLocal(projectName, project, session, cwd);
        if (session.geminiSessionId && session.geminiSessionId !== ensured.id) this.geminiLocalIds.delete(session.geminiSessionId);
        session.geminiSessionId = ensured.id;
        this.rememberGeminiThreadId(projectName, ensured.id, session.id);
        session.updatedAt = Date.now();
        await this.saveState(state);
        this.publishSyncSnapshot();
        const sendToThread = (threadId: string) => mgr.prompt(
          projectName,
          cwd,
          threadId,
          prompt,
          project.geminiModel,
          project.geminiEffort,
          project.geminiMode,
        );
        let result;
        try {
          result = await sendToThread(ensured.id);
        } catch (error) {
          if (!isMissingGeminiSessionError(error)) throw error;
          const lostThreadId = ensured.id;
          this.logLine(`[gemini] session vanished before turn, recreating project=${projectName} localSession=${sessionId} lostSession=${lostThreadId}`);
          this.geminiLocalIds.delete(lostThreadId);
          ensured = await mgr.recreateMissingSession(projectName, cwd, lostThreadId, title, project.geminiModel, project.geminiEffort);
          session.geminiSessionId = ensured.id;
          this.rememberGeminiThreadId(projectName, ensured.id, session.id);
          session.updatedAt = Date.now();
          await this.saveState(state);
          this.publishSyncSnapshot();
          result = await sendToThread(ensured.id);
        }
        return { opencodeSessionId: ensured.id, userMessageId: result.userMessageId };
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        this.logLine(`[gemini] prompt failed project=${projectName} localSession=${sessionId}: ${message}`);
        throw new Error(`Gemini prompt failed (project=${projectName}, session=${sessionId}): ${message}`);
      }
    } finally {
      this.pendingPrompts.delete(lockKey);
    }
  }

  private async assertSessionIdle(projectName: string, sessionId: string, sandbox: boolean, skipCachedCheck = false): Promise<void> {
    const state = await this.loadState();
    const { session, cwd } = requireProjectSession(state, projectName, sessionId);
    const ocId = sessionV2Id(session, sandbox);
    if (!ocId) return;
    const mgr = this.getChatV2();
    if (!skipCachedCheck) {
      const cached = mgr.cachedSession(projectName, ocId);
      if (cached && isRunningStatus(cached.state.status)) {
        throw new Error("The agent is still working in this session. Wait for it to finish or stop it first.");
      }
    }
    try {
      const running = await mgr.isSessionRunning(projectName, cwd, sandbox ? sandboxExecutable(state) : null, ocId);
      if (running) throw new Error("The agent is still working in this session. Wait for it to finish or stop it first.");
    } catch (error) {
      if (error instanceof Error && error.message.startsWith("The agent is still working")) throw error;
      this.logLine(`[chatv2] active-session check failed project=${projectName} session=${sessionId}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  private async promptV2Unlocked(
    projectName: string,
    sessionId: string,
    prompt: string,
    sandbox: boolean,
    earlyOcId?: string,
    earlyMessageId?: string,
    delivery?: ChatV2Delivery,
  ): Promise<{ opencodeSessionId: string; userMessageId: string }> {
    const state = await this.loadState();
    const { project, session, cwd } = requireProjectSession(state, projectName, sessionId);
    const mgr = this.getChatV2();
    const sbx = sandbox ? sandboxExecutable(state) : null;
    const mode = sandbox ? "sandbox" : "local";
    let ocId = sessionV2Id(session, sandbox);
    this.logLine(`[chatv2] prompt start project=${projectName} localSession=${sessionId} mode=${mode} cwd=${cwd} existingOcSession=${ocId ?? "(none)"} model=${project.model} promptChars=${prompt.length}${delivery ? ` delivery=${delivery}` : ""}`);

    const ensure = async (existing?: string) => {
      const ensured = await mgr.ensureSession(projectName, cwd, sbx, existing, session.title !== "New session" ? session.title : undefined, project.model);
      setSessionV2Id(session, sandbox, ensured.id);
      this.rememberV2SessionId(projectName, ensured.id, session.id);
      ocId = ensured.id;
      if (!session.titleLocked && session.title === "New session") {
        session.title = prompt.slice(0, 48) || "New session";
        this.sessionTitles.set(`${projectName}::${session.id}`, session.title);
      }
      session.updatedAt = Date.now();
      await this.saveState(state);
      this.publishSyncSnapshot();
      return ensured.id;
    };

    try {
      if (!ocId) await ensure();
      else this.rememberV2SessionId(projectName, ocId, session.id);
      // A session may already have an OpenCode id because its chat was opened before the first
      // prompt. It still needs its one automatic title at that first prompt.
      if (!session.titleLocked && session.title === "New session") {
        session.title = prompt.slice(0, 48) || "New session";
        this.sessionTitles.set(`${projectName}::${session.id}`, session.title);
        session.updatedAt = Date.now();
        await this.saveState(state);
        this.publishSyncSnapshot();
      }
      const replayKey = this.restoredContextKey(projectName, sessionId, sandbox);
      // A recovered conversation that could not be injected as a synthetic message travels inside
      // this prompt instead (works on every OpenCode version); the timeline still shows user text.
      const withContext = (context?: string): { sendText?: string } | undefined =>
        context?.trim() ? { sendText: buildRestoredContextPrompt(context, prompt) } : undefined;
      // Reuse the optimistic row emitted by promptV2 before the idle probe; only create one here
      // when there was no early echo (new chat / session not yet created on the server).
      let messageId: string;
      if (earlyMessageId && earlyOcId === ocId) {
        messageId = earlyMessageId;
      } else {
        if (earlyMessageId && earlyOcId) mgr.dropPrompt(projectName, earlyOcId, earlyMessageId);
        messageId = mgr.beginPrompt(projectName, ocId!, prompt, delivery);
      }
      let result;
      try {
        result = await mgr.prompt(projectName, cwd, sbx, ocId!, prompt, messageId, project.model, { ...withContext(this.restoredContext.get(replayKey)), ...(delivery ? { delivery } : {}) });
        this.restoredContext.delete(replayKey);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        // `status=404` covers the prompt/model endpoints; `HTTP 404`/`SessionNotFound` covers the
        // model switch, whose error text has no status field (the old check missed exactly that).
        if (!isMissingSessionMessage(message)) throw error;
        const lostId = ocId!;
        this.logLine(`[chatv2] prompt stale session, recreating project=${projectName} localSession=${sessionId} mode=${mode} ocSession=${lostId}`);
        mgr.dropPrompt(projectName, ocId!, messageId);
        setSessionV2Id(session, sandbox, "");
        await ensure(undefined);
        // Prefer the synthetic injection (delivered once with this run); if the server has no such
        // endpoint, attach the cached transcript to the prompt being sent right now. Do it before
        // the cache migration, which drops the lost session's cache key.
        const replay = await this.injectRestoredContext(projectName, cwd, sessionId, sbx, lostId, ocId!);
        await mgr.migrateCache(projectName, mode, lostId, ocId!);
        this.restoredContext.delete(replayKey);
        messageId = mgr.beginPrompt(projectName, ocId!, prompt, delivery);
        result = await mgr.prompt(projectName, cwd, sbx, ocId!, prompt, messageId, project.model, { ...withContext(replay), ...(delivery ? { delivery } : {}) });
      }
      return { opencodeSessionId: ocId!, userMessageId: result.userMessageId };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.logLine(`[chatv2] prompt failed project=${projectName} localSession=${sessionId} mode=${mode}: ${message}`);
      throw new Error(`Chat v2 prompt failed (${mode}, project=${projectName}, session=${sessionId}): ${message}`);
    }
  }

  private restoredContextKey(projectName: string, sessionId: string, sandbox: boolean): string {
    return `${sandbox ? "sandbox" : "local"}::${projectName}::${sessionId}`;
  }

  /**
   * Last-resort context carry-over: when a lost OpenCode session can only be recreated (no
   * transcript import), the cached conversation is injected as a model-visible synthetic message
   * (`resume:false`), so it is delivered together with the next prompt instead of being dropped.
   *
   * Returns the replay text when the server cannot take the injection, so the caller can attach it
   * to the next prompt itself (works on every OpenCode version).
   */
  private async injectRestoredContext(
    projectName: string,
    cwd: string,
    localSessionId: string,
    sandboxExe: string | null,
    lostOcSessionId: string,
    newOcSessionId: string,
  ): Promise<string | undefined> {
    let text: string;
    try {
      text = await this.getChatV2().cachedContextText(projectName, sandboxExe ? "sandbox" : "local", lostOcSessionId);
    } catch (error) {
      this.logLine(`[chatv2] restored context unavailable project=${projectName} localSession=${localSessionId}: ${error instanceof Error ? error.message : String(error)}`);
      return undefined;
    }
    if (!text.trim()) return undefined;
    try {
      await this.getChatV2().injectContext(projectName, cwd, sandboxExe, newOcSessionId, text);
      this.logLine(`[chatv2] restored context injected project=${projectName} localSession=${localSessionId} chars=${text.length}`);
      return undefined;
    } catch (error) {
      this.logLine(`[chatv2] restored context injection failed project=${projectName} localSession=${localSessionId}: ${error instanceof Error ? error.message : String(error)}; attaching it to the next prompt`);
      return text;
    }
  }

  async interruptV2(projectName: string, sessionId: string, sandbox: boolean): Promise<void> {
    const state = await this.loadState();
    const { session, cwd } = requireProjectSession(state, projectName, sessionId);
    if (sessionBackend(session) === "gemini") {
      const threadId = session.geminiSessionId;
      if (!threadId) return;
      this.rememberGeminiThreadId(projectName, threadId, session.id);
      this.cancelGeminiDelegations(projectName, threadId, "Gemini turn interrupted.");
      await this.getGemini().interrupt(projectName, cwd, threadId);
      return;
    }
    if (sessionBackend(session) === "codex") {
      const threadId = session.codexThreadId;
      if (!threadId) return;
      this.rememberCodexThreadId(projectName, threadId, session.id);
      this.cancelCodexDelegations(projectName, threadId, "Codex turn interrupted.");
      await this.getCodex().interrupt(projectName, cwd, threadId);
      return;
    }
    const ocId = sessionV2Id(session, sandbox);
    if (!ocId) return;
    this.rememberV2SessionId(projectName, ocId, session.id);
    await this.getChatV2().interrupt(projectName, cwd, sandbox ? sandboxExecutable(state) : null, ocId);
  }

  async replyPermissionV2(projectName: string, sessionId: string, requestId: string, reply: "once" | "always" | "reject", sandbox: boolean): Promise<void> {
    const state = await this.loadState();
    const { session, cwd } = requireProjectSession(state, projectName, sessionId);
    if (sessionBackend(session) === "gemini") {
      const threadId = session.geminiSessionId;
      if (!threadId) throw new Error("No Gemini session for this chat.");
      await this.getGemini().replyPermission(threadId, requestId, reply, projectName);
      return;
    }
    if (sessionBackend(session) === "codex") {
      const threadId = session.codexThreadId;
      if (!threadId) throw new Error("No Codex thread for this chat.");
      await this.getCodex().replyPermission(threadId, requestId, reply, projectName);
      return;
    }
    const ocId = sessionV2Id(session, sandbox);
    if (!ocId) throw new Error("No OpenCode session for this chat.");
    this.rememberV2SessionId(projectName, ocId, session.id);
    await this.getChatV2().replyPermission(projectName, cwd, sandbox ? sandboxExecutable(state) : null, ocId, requestId, reply);
  }

  async replyQuestionV2(projectName: string, sessionId: string, questionId: string, answer: unknown, sandbox: boolean): Promise<void> {
    const state = await this.loadState();
    const { session, cwd } = requireProjectSession(state, projectName, sessionId);
    if (sessionBackend(session) === "gemini") {
      const threadId = session.geminiSessionId;
      if (!threadId) throw new Error("No Gemini session for this chat.");
      await this.getGemini().replyQuestion(threadId, questionId, answer, projectName);
      return;
    }
    if (sessionBackend(session) === "codex") {
      const threadId = session.codexThreadId;
      if (!threadId) throw new Error("No Codex thread for this chat.");
      await this.getCodex().replyQuestion(threadId, questionId, answer, projectName);
      return;
    }
    const ocId = sessionV2Id(session, sandbox);
    if (!ocId) throw new Error("No OpenCode session for this chat.");
    this.rememberV2SessionId(projectName, ocId, session.id);
    await this.getChatV2().replyQuestion(projectName, cwd, sandbox ? sandboxExecutable(state) : null, ocId, questionId, answer);
  }

  /** Delete the OpenCode session(s) behind an app session (interrupt first) and their caches. */
  async deleteV2Session(projectName: string, sessionId: string, sandbox: boolean): Promise<void> {
    const state = await this.loadState();
    const { session, cwd } = requireProjectSession(state, projectName, sessionId);
    const mgr = this.getChatV2();
    const sbx = sandbox ? sandboxExecutable(state) : null;
    const v2Id = sessionV2Id(session, sandbox);
    if (v2Id) {
      await mgr.deleteSession(projectName, cwd, sbx, v2Id);
      setSessionV2Id(session, sandbox, "");
    }
    const otherMode: "local" | "sandbox" = sandbox ? "local" : "sandbox";
    const otherId = sandbox ? session.opencodeV2Id : session.sandboxOpencodeV2Id;
    if (otherId) await mgr.clearCache(projectName, otherMode, otherId).catch(() => undefined);
    // The shell removes the local session record and persists state afterwards.
  }

  // ---------------------------------------------------------------------------------------
  // Lifecycle
  // ---------------------------------------------------------------------------------------

  /** Idempotent: repeated calls (tray quit, before-quit, error paths) are safe. */
  async shutdown(): Promise<void> {
    if (this.shuttingDown) return;
    this.shuttingDown = true;
    this.cancelDelegations(() => true, "Host shutting down.");
    if (this.syncPublishTimer) {
      clearTimeout(this.syncPublishTimer);
      this.syncPublishTimer = undefined;
    }
    try {
      await this.syncServer?.stop();
    } catch (error) {
      this.logLine(`[host] sync shutdown failed: ${error instanceof Error ? error.message : String(error)}`);
    }
    if (this.delegatedOpenCodePersistent.size) {
      await Promise.race([
        this.releaseDelegatedPersistent(() => true).catch((error: unknown) => {
          this.logLine(`[host] persistent delegation shutdown cleanup failed: ${error instanceof Error ? error.message : String(error)}`);
        }),
        new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, 1500);
          timer.unref?.();
        }),
      ]);
    }
    try {
      this.chatV2?.shutdown();
    } catch (error) {
      this.logLine(`[host] chat shutdown failed: ${error instanceof Error ? error.message : String(error)}`);
    }
    if (this.delegatedCodexPersistent.size) {
      await Promise.race([
        this.releaseDelegatedCodexPersistent(() => true).catch(() => undefined),
        new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, 1500);
          timer.unref?.();
        }),
      ]);
    }
    try {
      await this.codex?.shutdown();
    } catch (error) {
      this.logLine(`[host] codex shutdown failed: ${error instanceof Error ? error.message : String(error)}`);
    }
    try {
      await this.gemini?.shutdown();
    } catch (error) {
      this.logLine(`[host] gemini shutdown failed: ${error instanceof Error ? error.message : String(error)}`);
    }
    // Let queued event forwarding and state writes finish before the caller deletes user-data.
    await this.v2ForwardQueue.catch(() => undefined);
    await this.codexForwardQueue.catch(() => undefined);
    await this.geminiForwardQueue.catch(() => undefined);
    await this.saveStateChain.catch(() => undefined);
  }

  get isShuttingDown(): boolean {
    return this.shuttingDown;
  }
}
