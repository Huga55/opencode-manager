import { EventEmitter } from "node:events";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import path from "node:path";
import { ChatV2Manager, type V2Event } from "./chatv2";
import { type ChatV2Snapshot } from "../src/types";
import { DesktopSyncServer, type SyncPromptRequest, type SyncSnapshot, type SyncStatus } from "./sync";
import { mapV2MessagesToSync, v2RunStatusToSync, V2PartRouter } from "./sync-v2";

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
  opencodeId?: string;
  sandboxOpencodeId?: string;
  opencodeV2Id?: string;
  sandboxOpencodeV2Id?: string;
  title: string;
  updatedAt: number;
  messages: StoredMessage[];
};

export type StoredProject = { name: string; model: string; sessions: StoredSession[]; activeSessionId: string };

export type AppState = {
  workspacePath: string;
  projects: StoredProject[];
  workspaceProjects: Record<string, StoredProject[]>;
  sandbox: boolean;
  sandboxPath: string;
  syncEnabled: boolean;
};

export const DEFAULT_MODEL = "opencode/big-pickle";

export function withDefaultModel(projects: StoredProject[]): StoredProject[] {
  return projects.map((project) => ({ ...project, model: project.model || DEFAULT_MODEL }));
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

export function sessionV2Id(session: StoredSession, sandbox: boolean): string | undefined {
  return sandbox ? session.sandboxOpencodeV2Id : session.opencodeV2Id;
}

export function setSessionV2Id(session: StoredSession, sandbox: boolean, id: string) {
  if (sandbox) session.sandboxOpencodeV2Id = id;
  else session.opencodeV2Id = id;
}

type V2Target = { projectName: string; sessionId: string };

export type OpenCodeHostOptions = {
  userDataPath: string;
  gitBashPath?: string;
  log?: (message: string) => void;
  /** Legacy prompt executor (kept in the Electron shell until Legacy Chat is removed). */
  onLegacyPrompt?: (request: SyncPromptRequest) => Promise<void>;
};

export class OpenCodeHost extends EventEmitter {
  readonly userDataPath: string;
  readonly statePath: string;
  private readonly cacheDir: string;
  private readonly gitBashPath?: string;
  private readonly log?: (message: string) => void;
  private readonly onLegacyPrompt?: (request: SyncPromptRequest) => Promise<void>;

  private chatV2?: ChatV2Manager;
  private syncServer?: DesktopSyncServer;
  private activeChatVersion: "legacy" | "v2" = "legacy";
  private shuttingDown = false;
  private initialized = false;
  private v2LocalIds = new Map<string, V2Target>();
  private v2ForwardQueue: Promise<void> = Promise.resolve();
  private v2PartRouter = new V2PartRouter();
  private v2SyncAnnounced = new Set<string>();
  private v2SyncTitles = new Map<string, string>();

  constructor(opts: OpenCodeHostOptions) {
    super();
    this.userDataPath = opts.userDataPath;
    this.statePath = path.join(opts.userDataPath, "state.json");
    this.cacheDir = path.join(opts.userDataPath, "chatv2-cache");
    this.gitBashPath = opts.gitBashPath;
    this.log = opts.log;
    this.onLegacyPrompt = opts.onLegacyPrompt;
  }

  private logLine(message: string) {
    this.log?.(message);
  }

  // ---------------------------------------------------------------------------------------
  // State
  // ---------------------------------------------------------------------------------------

  async loadState(): Promise<AppState> {
    try {
      const state = JSON.parse(await readFile(this.statePath, "utf8")) as Partial<AppState>;
      return {
        workspacePath: typeof state.workspacePath === "string" ? state.workspacePath : "",
        projects: Array.isArray(state.projects) ? withDefaultModel(state.projects) : [],
        workspaceProjects: state.workspaceProjects && typeof state.workspaceProjects === "object" ? state.workspaceProjects : {},
        sandbox: state.sandbox === true,
        sandboxPath: typeof state.sandboxPath === "string" ? state.sandboxPath : "",
        syncEnabled: state.syncEnabled === true,
      };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      return { workspacePath: "", projects: [], workspaceProjects: {}, sandbox: false, sandboxPath: "", syncEnabled: false };
    }
  }

  async saveState(state: AppState): Promise<void> {
    await mkdir(path.dirname(this.statePath), { recursive: true });
    const temporaryPath = `${this.statePath}.${randomUUID()}.tmp`;
    await writeFile(temporaryPath, JSON.stringify(state, null, 2), "utf8");
    await rename(temporaryPath, this.statePath);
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

  private getChatV2(): ChatV2Manager {
    if (!this.chatV2) {
      this.chatV2 = new ChatV2Manager({
        gitBashPath: this.gitBashPath,
        cacheDir: this.cacheDir,
        log: (message) => this.logLine(message),
      });
      this.chatV2.on("event", (event: V2Event) => {
        this.v2ForwardQueue = this.v2ForwardQueue
          .then(async () => {
            const target = await this.resolveLocalSession(event.projectName, event.sessionId);
            const mapped = target ? this.mapV2EventToLocalIds(event, target) : event;
            if (target) this.publishV2EventToSync(mapped);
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

  private async v2SyncMessages(projectName: string, session: StoredSession, state: AppState): Promise<ReturnType<typeof mapV2MessagesToSync>> {
    const sandbox = state.sandbox;
    const ocId = sessionV2Id(session, sandbox);
    if (!ocId) return [];
    const mgr = this.getChatV2();
    if (mgr.hasHistory(projectName, ocId)) {
      const cached = mgr.cachedSession(projectName, ocId);
      return cached ? mapV2MessagesToSync(cached.messages) : [];
    }
    const cwd = projectPath(state.workspacePath, projectName);
    const startedAt = Date.now();
    try {
      const snapshot = await mgr.getSnapshot(projectName, cwd, sandbox ? sandboxExecutable(state) : null, ocId);
      this.logLine(`[sync] v2 history loaded project=${projectName} session=${session.id} messages=${snapshot.messages.length} ms=${Date.now() - startedAt}`);
      return mapV2MessagesToSync(snapshot.messages);
    } catch (error) {
      this.logLine(`[sync] v2 history failed project=${projectName} session=${session.id}: ${error instanceof Error ? error.message : String(error)}`);
      return [];
    }
  }

  private async buildSyncSnapshot(): Promise<SyncSnapshot> {
    const state = await this.loadState();
    const useV2 = this.activeChatVersion === "v2";
    const projects: SyncSnapshot["projects"] = [];
    for (const project of state.projects) {
      const sessions: SyncSnapshot["projects"][number]["sessions"] = [];
      for (const session of project.sessions) {
        const base = { id: session.id, title: session.title, updatedAt: session.updatedAt };
        if (!useV2) {
          sessions.push({
            ...base,
            messages: session.messages.slice(-100).map((message) => ({
              ...message,
              content: message.content.length > 40_000 ? message.content.slice(-40_000) : message.content,
              activities: message.activities?.slice(-100),
            })),
          });
          continue;
        }
        sessions.push({ ...base, messages: await this.v2SyncMessages(project.name, session, state) });
      }
      projects.push({ name: project.name, activeSessionId: project.activeSessionId, sessions });
    }
    return { projects };
  }

  private publishV2EventToSync(event: V2Event): void {
    const server = this.syncServer;
    if (!server || this.activeChatVersion !== "v2") return;
    const sessionKey = `${event.projectName}::${event.sessionId}`;
    const title = this.v2SyncTitles.get(sessionKey);
    const base = { projectName: event.projectName, sessionId: event.sessionId, ...(title ? { sessionTitle: title } : {}) };
    switch (event.type) {
      case "snapshot":
        if (event.snapshot.session?.title) this.v2SyncTitles.set(sessionKey, event.snapshot.session.title);
        return;
      case "session": {
        if (event.state.title) this.v2SyncTitles.set(sessionKey, event.state.title);
        const status = v2RunStatusToSync(event.state.status);
        server.publish({ ...base, status, ...(event.state.title ? { sessionTitle: event.state.title } : {}) });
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
        const routed = this.v2PartRouter.route(event.part);
        if (routed) server.publish({ ...base, status: "running", ...routed });
        return;
      }
      case "error":
        server.publish({ ...base, status: "error" });
        void server.publishSnapshot();
        return;
      default:
        return;
    }
  }

  async initialize(): Promise<{ syncError?: string }> {
    if (this.initialized) return {};
    this.initialized = true;
    this.syncServer = new DesktopSyncServer(
      this.userDataPath,
      () => this.buildSyncSnapshot(),
      (status: SyncStatus) => this.emit("sync-status", status),
      (deviceId, request) => this.handleSyncPrompt(deviceId, request),
    );
    await this.syncServer.load();
    const state = await this.loadState();
    if (!state.syncEnabled) return {};
    try {
      await this.syncServer.start(false);
      return {};
    } catch (error) {
      return { syncError: error instanceof Error ? error.message : String(error) };
    }
  }

  private async handleSyncPrompt(_deviceId: string, request: SyncPromptRequest): Promise<void> {
    const state = await this.loadState();
    const project = state.projects.find((item) => item.name === request.projectName);
    if (!project?.sessions.some((session) => session.id === request.sessionId)) throw new Error("Select a valid project session.");
    if (this.activeChatVersion === "v2") {
      await this.promptV2(request.projectName, request.sessionId, request.prompt, state.sandbox);
      return;
    }
    if (!this.onLegacyPrompt) throw new Error("Legacy Chat is not available.");
    await this.onLegacyPrompt(request);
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

  publishSyncSnapshot(): void {
    void this.syncServer?.publishSnapshot();
  }

  /** Publish one legacy-shaped event to paired devices (used until Legacy Chat is removed). */
  publishSyncEvent(event: Record<string, unknown>): void {
    this.syncServer?.publish(event);
  }

  setChatVersion(version: "legacy" | "v2"): void {
    if (this.activeChatVersion === version) return;
    this.activeChatVersion = version;
    if (this.syncServer) void this.syncServer.publishSnapshot();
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
    const { session, cwd } = requireProjectSession(state, projectName, sessionId);
    const ensured = await this.getChatV2().ensureSession(projectName, cwd, sandbox ? sandboxExecutable(state) : null, sessionV2Id(session, sandbox), session.title !== "New session" ? session.title : undefined, state.projects.find((p) => p.name === projectName)?.model);
    setSessionV2Id(session, sandbox, ensured.id);
    this.rememberV2SessionId(projectName, ensured.id, session.id);
    if (ensured.title && session.title === "New session") session.title = ensured.title;
    await this.saveState(state);
    this.publishSyncSnapshot();
    return { opencodeSessionId: ensured.id, title: session.title };
  }

  async getV2Snapshot(projectName: string, sessionId: string, sandbox: boolean): Promise<ChatV2Snapshot> {
    const state = await this.loadState();
    const { project, session, cwd } = requireProjectSession(state, projectName, sessionId);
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
    const snap = await mgr.getSnapshot(projectName, cwd, sbx, ocId);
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

  async listV2Models(projectName: string, sandbox: boolean): Promise<string[]> {
    const state = await this.loadState();
    const project = state.projects.find((item) => item.name === projectName);
    if (!project) throw new Error("Project not found.");
    if (!state.workspacePath) throw new Error("Choose a projects folder first.");
    const cwd = projectPath(state.workspacePath, projectName);
    return this.getChatV2().listModels(projectName, cwd, sandbox ? sandboxExecutable(state) : null);
  }

  async promptV2(projectName: string, sessionId: string, prompt: string, sandbox: boolean): Promise<{ opencodeSessionId: string; userMessageId: string }> {
    const state = await this.loadState();
    const { project, session, cwd } = requireProjectSession(state, projectName, sessionId);
    const mgr = this.getChatV2();
    const sbx = sandbox ? sandboxExecutable(state) : null;
    const mode = sandbox ? "sandbox" : "local";
    let ocId = sessionV2Id(session, sandbox);
    this.logLine(`[chatv2] prompt start project=${projectName} localSession=${sessionId} mode=${mode} cwd=${cwd} existingOcSession=${ocId ?? "(none)"} model=${project.model} promptChars=${prompt.length}`);

    const ensure = async (existing?: string) => {
      const ensured = await mgr.ensureSession(projectName, cwd, sbx, existing, session.title !== "New session" ? session.title : undefined, project.model);
      setSessionV2Id(session, sandbox, ensured.id);
      this.rememberV2SessionId(projectName, ensured.id, session.id);
      ocId = ensured.id;
      if (session.title === "New session") session.title = prompt.slice(0, 48) || "New session";
      session.updatedAt = Date.now();
      await this.saveState(state);
      this.publishSyncSnapshot();
      return ensured.id;
    };

    try {
      if (!ocId) await ensure();
      else this.rememberV2SessionId(projectName, ocId, session.id);
      let messageId = mgr.beginPrompt(projectName, ocId!, prompt);
      let result;
      try {
        result = await mgr.prompt(projectName, cwd, sbx, ocId!, prompt, messageId, project.model);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        if (!/status=404/.test(message)) throw error;
        this.logLine(`[chatv2] prompt stale session, recreating project=${projectName} localSession=${sessionId} mode=${mode} ocSession=${ocId}`);
        mgr.dropPrompt(projectName, ocId!, messageId);
        setSessionV2Id(session, sandbox, "");
        await ensure(undefined);
        messageId = mgr.beginPrompt(projectName, ocId!, prompt);
        result = await mgr.prompt(projectName, cwd, sbx, ocId!, prompt, messageId, project.model);
      }
      return { opencodeSessionId: ocId!, userMessageId: result.userMessageId };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.logLine(`[chatv2] prompt failed project=${projectName} localSession=${sessionId} mode=${mode}: ${message}`);
      throw new Error(`Chat v2 prompt failed (${mode}, project=${projectName}, session=${sessionId}): ${message}`);
    }
  }

  async interruptV2(projectName: string, sessionId: string, sandbox: boolean): Promise<void> {
    const state = await this.loadState();
    const { session, cwd } = requireProjectSession(state, projectName, sessionId);
    const ocId = sessionV2Id(session, sandbox);
    if (!ocId) return;
    this.rememberV2SessionId(projectName, ocId, session.id);
    await this.getChatV2().interrupt(projectName, cwd, sandbox ? sandboxExecutable(state) : null, ocId);
  }

  async replyPermissionV2(projectName: string, sessionId: string, requestId: string, reply: "once" | "always" | "reject", sandbox: boolean): Promise<void> {
    const state = await this.loadState();
    const { session, cwd } = requireProjectSession(state, projectName, sessionId);
    const ocId = sessionV2Id(session, sandbox);
    if (!ocId) throw new Error("No OpenCode session for this chat.");
    this.rememberV2SessionId(projectName, ocId, session.id);
    await this.getChatV2().replyPermission(projectName, cwd, sandbox ? sandboxExecutable(state) : null, ocId, requestId, reply);
  }

  async replyQuestionV2(projectName: string, sessionId: string, questionId: string, answer: unknown, sandbox: boolean): Promise<void> {
    const state = await this.loadState();
    const { session, cwd } = requireProjectSession(state, projectName, sessionId);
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
    const legacyOcId = sandbox ? session.sandboxOpencodeId : session.opencodeId;
    if (v2Id) {
      await mgr.deleteSession(projectName, cwd, sbx, v2Id);
      setSessionV2Id(session, sandbox, "");
    }
    if (legacyOcId && legacyOcId !== v2Id) {
      try {
        await mgr.deleteSession(projectName, cwd, sbx, legacyOcId);
      } catch (error) {
        this.logLine(`[chatv2] legacy OpenCode session delete failed session=${legacyOcId}: ${error instanceof Error ? error.message : String(error)}`);
      }
      if (sandbox) session.sandboxOpencodeId = undefined;
      else session.opencodeId = undefined;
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
    try {
      await this.syncServer?.stop();
    } catch (error) {
      this.logLine(`[host] sync shutdown failed: ${error instanceof Error ? error.message : String(error)}`);
    }
    try {
      this.chatV2?.shutdown();
    } catch (error) {
      this.logLine(`[host] chat shutdown failed: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  get isShuttingDown(): boolean {
    return this.shuttingDown;
  }
}
