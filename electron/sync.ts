import { createHash, randomBytes, randomUUID, X509Certificate } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { createServer, type Server as HttpsServer } from "node:https";
import { constants, createReadStream } from "node:fs";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { WebSocket, WebSocketServer } from "ws";
import { generate } from "selfsigned";
import { parseByteRange, resolveProjectMedia, type MediaPreviewFactory } from "./media";
import type { AgentBackend, ChatV2Usage, ChatV2SessionUsage, ChatV2TaskUsage } from "../src/types";

const PORT = 47621;
const PAIRING_TTL_MS = 60_000;
const PAIRING_ATTEMPT_WINDOW_MS = 60_000;
const MAX_PAIRING_ATTEMPTS = 5;
const CODE_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";

export type SyncDeviceSnapshot = {
  id: string;
  name: string;
  pairedAt: number;
  connected: boolean;
  lastSeenAt: number;
  canSendPrompts: boolean;
  /** Desktop address the phone used for its latest connection (LAN or Tailscale). */
  lastAddress?: string;
};

export type SyncStatus = {
  enabled: boolean;
  port: number;
  addresses: string[];
  /** Tailscale/private-overlay addresses that work outside the home LAN. */
  remoteAddresses: string[];
  certificateFingerprint: string;
  pairingCode: string | null;
  pairingExpiresAt: number | null;
  devices: SyncDeviceSnapshot[];
};

export type SyncActivity = {
  id: string;
  title: string;
  detail?: string;
  status: "running" | "completed" | "error";
  /** Original Chat v2 part kind/tool name, so the phone can group activity like the desktop. */
  kind?: "tool" | "reasoning" | "patch" | "status";
  toolName?: string;
  createdAt?: number;
  updatedAt?: number;
};

export type SyncBlock =
  | { type: "text"; id: string; text: string; createdAt?: number }
  | { type: "error"; id: string; text: string; createdAt?: number }
  | ({ type: "activity"; createdAt?: number; updatedAt?: number } & SyncActivity);

export type SyncLastTurn = {
  startedAt: number;
  endedAt: number;
  durationMs: number;
  outcome: "completed" | "failed" | "cancelled";
};

export type SyncQuestion = {
  id: string;
  title?: string;
  fields?: unknown;
  metadata?: Record<string, unknown>;
};

export type SyncPermission = {
  id: string;
  action: string;
  resources?: string[];
  message?: string;
};

export type SyncContextUsage = {
  used: number;
  limit: number;
  compactionTrigger?: number;
  compactionCount?: number;
  compacted?: boolean;
};

export type SyncSubagent = {
  sessionId: string;
  parentSessionId?: string;
  agent?: string;
  description?: string;
  title?: string;
  status: "running" | "waiting" | "completed" | "failed" | "cancelled";
  startedAt?: number;
  updatedAt?: number;
  completedAt?: number;
  /** Direct token/cost usage of this child session. */
  usage?: ChatV2Usage;
};

export type SyncBackgroundJob = {
  id: string;
  sessionId: string;
  kind: string;
  status: "running" | "completed" | "error" | "cancelled";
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

export type SyncSnapshot = {
  projects: Array<{
    name: string;
    model?: string;
    runtimeState?: "starting" | "running" | "stopping" | "stopped";
    runtimeMode?: "local" | "sandbox";
    /** Effective SBX limits when the desktop is in sandbox mode. */
    sandboxMemory?: string;
    sandboxCpus?: number;
    activeSessionId: string;
    sessions: Array<{
      id: string;
      title: string;
      updatedAt: number;
      createdAt?: number;
      /** Desktop sidebar group for this session, shared with the phone. */
      group?: string;
      /** Which agent backend owns this session. */
      backend?: AgentBackend;
      /** Shared read marker; the phone uses it to keep unread state in sync with desktop. */
      seenAt?: number;
      /** False while remote history is still warming; the phone must keep its current messages. */
      historyReady?: boolean;
      /** Set when the last history warm attempt failed, so the phone can stop the spinner. */
      historyError?: string;
      /** Current Chat v2 run status (running/completed/failed/cancelled/...). */
      status?: string;
      model?: { providerID: string; id: string; variant?: string };
      lastTurn?: SyncLastTurn;
      /** Context-window occupancy probe for the current session. */
      contextUsage?: SyncContextUsage;
      /** Token/cost totals for the session (including all descendant subagents). */
      usage?: ChatV2SessionUsage;
      /** Per-user-task usage with orchestrator and subagent breakdown. */
      tasks?: ChatV2TaskUsage[];
      /** Background child sessions owned by this session, including who is working. */
      subagents?: SyncSubagent[];
      /** Background jobs keeping this session in hidden waiting state. */
      backgroundJobs?: SyncBackgroundJob[];
      pendingQuestions?: SyncQuestion[];
      pendingPermissions?: SyncPermission[];
      messages: Array<{
        id?: string;
        role: "user" | "assistant";
        content: string;
        sourceDevice?: string;
        status?: "running" | "completed" | "cancelled" | "error";
        progress?: "launching" | "waiting" | "working";
        startedAt?: number;
        durationMs?: number;
        activities?: SyncActivity[];
        /** Ordered parts: text stays visible, technical parts collapse into activity groups. */
        blocks?: SyncBlock[];
      }>;
    }>;
  }>;
};

type StoredDevice = {
  id: string;
  name: string;
  token: string;
  pairedAt: number;
  lastSeenAt: number;
  canSendPrompts?: boolean;
  lastAddress?: string;
};

type PairRequest = { code?: unknown; deviceName?: unknown };
type PairResponse = { deviceId: string; token: string };
type RateLimit = { startedAt: number; attempts: number };
type PendingNotification = { event: Record<string, unknown>; at: number };

const MAX_PENDING_NOTIFICATIONS = 20;
const PENDING_NOTIFICATION_TTL_MS = 24 * 60 * 60 * 1000;
export type SyncPromptRequest = {
  requestId: string;
  projectName: string;
  sessionId: string;
  prompt: string;
  deviceName: string;
};

export type SyncCommand =
  | ({ type: "prompt" } & SyncPromptRequest)
  | { type: "create-session"; projectName: string }
  | { type: "delete-session"; projectName: string; sessionId: string }
  | { type: "rename-session"; projectName: string; sessionId: string; title: string }
  | { type: "set-model"; projectName: string; model: string }
  | { type: "list-models"; projectName: string }
  | { type: "mark-seen"; projectName: string; sessionId: string }
  | { type: "load-session"; projectName: string; sessionId: string }
  | { type: "interrupt"; projectName: string; sessionId: string }
  | { type: "reply-question"; projectName: string; sessionId: string; questionId: string; answer: unknown }
  | { type: "reply-permission"; projectName: string; sessionId: string; requestId: string; decision: "once" | "always" | "reject" };

const MAX_PROMPT_BYTES = 24 * 1024;
const REQUEST_ID_PATTERN = /^[0-9a-f-]{36}$/i;

function isTailscaleIPv4(address: string): boolean {
  const parts = address.split(".").map(Number);
  return parts.length === 4 && parts.every(Number.isFinite) && parts[0] === 100 && parts[1] >= 64 && parts[1] <= 127;
}

const VIRTUAL_INTERFACE = /(vEthernet|Hyper-V|VirtualBox|VMware|WSL|Loopback|docker|br-|veth|TAP|TUN|Tailscale)/i;

function getLanAddresses(): string[] {
  const collect = (skipVirtual: boolean): Set<string> => {
    const addresses = new Set<string>();
    for (const [name, entries] of Object.entries(os.networkInterfaces())) {
      if (skipVirtual && VIRTUAL_INTERFACE.test(name)) continue;
      for (const entry of entries ?? []) {
        if (entry.family === "IPv4" && !entry.internal && !entry.address.startsWith("169.254.") && !isTailscaleIPv4(entry.address)) {
          addresses.add(entry.address);
        }
      }
    }
    return addresses;
  };
  const preferred = collect(true);
  return [...(preferred.size ? preferred : collect(false))].sort();
}

function getRemoteAddresses(): string[] {
  const addresses = new Set<string>();
  for (const entries of Object.values(os.networkInterfaces())) {
    for (const entry of entries ?? []) {
      if (entry.internal) continue;
      if (entry.family === "IPv4" && isTailscaleIPv4(entry.address)) addresses.add(entry.address);
    }
  }
  return [...addresses].sort();
}

function createPairingCode(): string {
  const bytes = randomBytes(8);
  let code = "";
  for (const byte of bytes) code += CODE_ALPHABET[byte & 31];
  return code;
}

function response(response: ServerResponse, status: number, body: unknown): void {
  const content = JSON.stringify(body);
  response.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "content-length": Buffer.byteLength(content),
    "cache-control": "no-store",
  });
  response.end(content);
}

async function requestJson(request: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request) {
    const data = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += data.length;
    if (size > 4096) throw new Error("Request body is too large.");
    chunks.push(data);
  }
  return JSON.parse(Buffer.concat(chunks).toString("utf8")) as unknown;
}

export class DesktopSyncServer {
  private readonly devicesPath: string;
  private readonly certificatePath: string;
  private readonly getSnapshot: () => Promise<SyncSnapshot>;
  private readonly onStatus: (status: SyncStatus) => void;
  private readonly onCommand: (deviceId: string, command: SyncCommand) => Promise<unknown>;
  private readonly resolveProjectRoot: (projectName: string) => Promise<string>;
  private readonly createMediaPreview?: MediaPreviewFactory;
  private readonly devices = new Map<string, StoredDevice>();
  private readonly connected = new Map<string, WebSocket>();
  private readonly permissionUpdates = new Set<string>();
  private readonly attempts = new Map<string, RateLimit>();
  private readonly pendingNotifications = new Map<string, PendingNotification[]>();
  private server: HttpsServer | undefined;
  private webSockets: WebSocketServer | undefined;
  private pairingCode: string | null = null;
  private pairingExpiresAt: number | null = null;
  private pairingTimer: NodeJS.Timeout | undefined;
  private heartbeat: NodeJS.Timeout | undefined;
  private certificateFingerprint = "";
  private saveQueue: Promise<void> = Promise.resolve();

  constructor(
    userDataPath: string,
    getSnapshot: () => Promise<SyncSnapshot>,
    onStatus: (status: SyncStatus) => void,
    onCommand: (deviceId: string, command: SyncCommand) => Promise<unknown>,
    resolveProjectRoot: (projectName: string) => Promise<string>,
    createMediaPreview?: MediaPreviewFactory,
  ) {
    this.devicesPath = path.join(userDataPath, "sync-devices.json");
    this.certificatePath = path.join(userDataPath, "sync-tls.json");
    this.getSnapshot = getSnapshot;
    this.onStatus = onStatus;
    this.onCommand = onCommand;
    this.resolveProjectRoot = resolveProjectRoot;
    this.createMediaPreview = createMediaPreview;
  }

  async load(): Promise<void> {
    try {
      const parsed = JSON.parse(await readFile(this.devicesPath, "utf8")) as StoredDevice[];
      if (!Array.isArray(parsed)) throw new Error("Invalid paired-device data.");
      for (const device of parsed) {
        if (typeof device.id === "string" && typeof device.name === "string" && typeof device.token === "string") {
          this.devices.set(device.id, device);
        }
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
  }

  getStatus(): SyncStatus {
    return {
      enabled: Boolean(this.server?.listening),
      port: PORT,
      addresses: getLanAddresses(),
      remoteAddresses: getRemoteAddresses(),
      certificateFingerprint: this.certificateFingerprint,
      pairingCode: this.pairingExpiresAt && this.pairingExpiresAt > Date.now() ? this.pairingCode : null,
      pairingExpiresAt: this.pairingExpiresAt && this.pairingExpiresAt > Date.now() ? this.pairingExpiresAt : null,
      devices: [...this.devices.values()].map(({ id, name, pairedAt, lastSeenAt, canSendPrompts, lastAddress }) => ({
        id,
        name,
        pairedAt,
        lastSeenAt,
        connected: this.connected.get(id)?.readyState === WebSocket.OPEN,
        canSendPrompts: canSendPrompts === true,
        ...(lastAddress ? { lastAddress } : {}),
      })),
    };
  }

  async start(createPairingCode = true): Promise<SyncStatus> {
    if (!this.server?.listening) await this.startServer();
    return createPairingCode ? this.refreshPairingCode() : this.getStatus();
  }

  refreshPairingCode(): SyncStatus {
    if (!this.server?.listening) throw new Error("Start sharing before creating a pairing code.");
    if (this.pairingTimer) clearTimeout(this.pairingTimer);
    this.pairingCode = createPairingCode();
    this.pairingExpiresAt = Date.now() + PAIRING_TTL_MS;
    this.pairingTimer = setTimeout(() => {
      this.pairingCode = null;
      this.pairingExpiresAt = null;
      this.pairingTimer = undefined;
      this.publishStatus();
    }, PAIRING_TTL_MS);
    this.publishStatus();
    return this.getStatus();
  }

  async stop(): Promise<SyncStatus> {
    if (this.pairingTimer) clearTimeout(this.pairingTimer);
    if (this.heartbeat) clearInterval(this.heartbeat);
    this.pairingTimer = undefined;
    this.heartbeat = undefined;
    this.pairingCode = null;
    this.pairingExpiresAt = null;
    for (const socket of this.connected.values()) socket.close(1001, "Desktop sync stopped");
    this.connected.clear();
    const server = this.server;
    const webSockets = this.webSockets;
    this.server = undefined;
    this.webSockets = undefined;
    if (server) {
      server.closeAllConnections();
      await new Promise<void>((resolve, reject) => {
        server.close((error) => error ? reject(error) : resolve());
      });
    }
    if (webSockets) await new Promise<void>((resolve) => webSockets.close(() => resolve()));
    this.publishStatus();
    return this.getStatus();
  }

  async revokeDevice(deviceId: string): Promise<SyncStatus> {
    const device = this.devices.get(deviceId);
    if (!device) throw new Error("Paired device not found.");
    this.devices.delete(deviceId);
    try {
      await this.persistDevices();
    } catch (error) {
      this.devices.set(deviceId, device);
      throw error;
    }
    this.connected.get(deviceId)?.close(4001, "Device access revoked");
    this.connected.delete(deviceId);
    this.pendingNotifications.delete(deviceId);
    this.publishStatus();
    return this.getStatus();
  }

  async setDevicePromptPermission(deviceId: string, canSendPrompts: boolean): Promise<SyncStatus> {
    const device = this.devices.get(deviceId);
    if (!device) throw new Error("Paired device not found.");
    if (typeof canSendPrompts !== "boolean") throw new Error("Invalid device permission.");
    const previous = device.canSendPrompts;
    this.permissionUpdates.add(deviceId);
    device.canSendPrompts = canSendPrompts;
    try {
      await this.persistDevices();
    } catch (error) {
      device.canSendPrompts = previous;
      throw error;
    } finally {
      this.permissionUpdates.delete(deviceId);
    }
    this.publishStatus();
    await this.publishSnapshot();
    return this.getStatus();
  }

  publish(event: Record<string, unknown>): void {
    const message = JSON.stringify({ type: "event", ...event });
    for (const socket of this.connected.values()) {
      if (socket.readyState === WebSocket.OPEN) socket.send(message);
    }
  }

  async publishSnapshot(): Promise<void> {
    await Promise.all([...this.connected.entries()].map(([deviceId, socket]) =>
      this.sendSnapshot(socket, this.devices.get(deviceId))));
  }

  /**
   * Terminal runs and questions are notifications: deliver them live and keep a short queue for
   * paired phones that are offline, so reconnecting still surfaces the missed event.
   */
  publishNotification(event: Record<string, unknown>): void {
    const now = Date.now();
    const message = JSON.stringify({ type: "event", ...event });
    for (const device of this.devices.values()) {
      const socket = this.connected.get(device.id);
      if (socket && socket.readyState === WebSocket.OPEN) {
        socket.send(message);
        continue;
      }
      const queue = (this.pendingNotifications.get(device.id) ?? [])
        .filter((item) => now - item.at < PENDING_NOTIFICATION_TTL_MS)
        // Keep only the latest terminal event per session while the phone is offline.
        .filter((item) => !(event.status !== undefined &&
          item.event.projectName === event.projectName &&
          item.event.sessionId === event.sessionId &&
          item.event.status !== undefined));
      queue.push({ event, at: now });
      while (queue.length > MAX_PENDING_NOTIFICATIONS) queue.shift();
      this.pendingNotifications.set(device.id, queue);
    }
  }

  private flushPendingNotifications(deviceId: string): void {
    const queue = this.pendingNotifications.get(deviceId);
    if (!queue?.length) return;
    this.pendingNotifications.delete(deviceId);
    const now = Date.now();
    const socket = this.connected.get(deviceId);
    if (!socket || socket.readyState !== WebSocket.OPEN) return;
    for (const item of queue) {
      if (now - item.at >= PENDING_NOTIFICATION_TTL_MS) continue;
      socket.send(JSON.stringify({ type: "event", ...item.event }));
    }
  }

  /** Queues a real sync event so the phone exercises its normal notification path. */
  sendTestNotification(deviceId: string): boolean {
    const socket = this.connected.get(deviceId);
    if (!socket || socket.readyState !== WebSocket.OPEN) return false;
    socket.send(JSON.stringify({
      type: "event",
      projectName: "OpenCode Manager",
      sessionId: `notification-test-${deviceId}`,
      sessionTitle: "OpenCode Pulse",
      status: "completed",
      testNotification: true,
      sentAt: Date.now(),
    }));
    return true;
  }

  private async startServer(): Promise<void> {
    const { cert, privateKey } = await this.loadCertificate();
    this.certificateFingerprint = createHash("sha256")
      .update(new X509Certificate(cert).raw)
      .digest("hex")
      .toUpperCase();
    const webSockets = new WebSocketServer({ noServer: true, maxPayload: 32 * 1024 });
    const server = createServer({ cert, key: privateKey }, (request, res) => {
      void this.handleHttpRequest(request, res);
    });
    server.on("upgrade", (request, socket, head) => {
      const requestUrl = new URL(request.url ?? "/", "https://localhost");
      if (requestUrl.pathname !== "/sync" || request.headers.upgrade?.toLowerCase() !== "websocket") {
        socket.destroy();
        return;
      }
      const authorization = request.headers.authorization;
      const token = authorization?.startsWith("Bearer ") ? authorization.slice(7) : "";
      const device = [...this.devices.values()].find((item) => item.token === token);
      if (!device) {
        socket.end("HTTP/1.1 401 Unauthorized\r\nConnection: close\r\nContent-Length: 0\r\n\r\n");
        return;
      }
      if (!this.server?.listening) {
        socket.end("HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\nContent-Length: 0\r\n\r\n");
        return;
      }
      const usedAddress = (request.headers.host ?? "").replace(/:\d+$/, "");
      if (usedAddress && device.lastAddress !== usedAddress) {
        device.lastAddress = usedAddress;
        void this.persistDevices().catch(() => undefined);
      }
      webSockets.handleUpgrade(request, socket, head, (client) => {
        this.connected.get(device.id)?.close(4000, "Connection replaced");
        this.connected.set(device.id, client);
        device.lastSeenAt = Date.now();
        client.on("message", (data) => {
          void this.handleClientMessage(device.id, client, data.toString());
        });
        client.on("close", () => {
          if (this.connected.get(device.id) === client) this.connected.delete(device.id);
          this.publishStatus();
        });
        client.on("error", () => {
          if (this.connected.get(device.id) === client) this.connected.delete(device.id);
          this.publishStatus();
        });
        webSockets.emit("connection", client, request);
        void this.sendSnapshot(client, device).then(() => this.flushPendingNotifications(device.id));
        this.publishStatus();
      });
    });
    await new Promise<void>((resolve, reject) => {
      const onError = (error: NodeJS.ErrnoException) => {
        if (error.code === "EADDRINUSE") {
          reject(new Error(`Port ${PORT} is already in use. Another OpenCode Manager instance is probably still running — close it and try again.`));
          return;
        }
        reject(error);
      };
      server.once("error", onError);
      server.listen(PORT, "0.0.0.0", () => {
        server.removeListener("error", onError);
        resolve();
      });
    });
    this.server = server;
    this.webSockets = webSockets;
    this.heartbeat = setInterval(() => {
      for (const socket of this.connected.values()) {
        if (socket.readyState === WebSocket.OPEN) socket.ping();
      }
    }, 30_000);
    this.publishStatus();
  }

  private async loadCertificate(): Promise<{ cert: string; privateKey: string }> {
    try {
      const saved = JSON.parse(await readFile(this.certificatePath, "utf8")) as { cert?: unknown; privateKey?: unknown };
      if (typeof saved.cert === "string" && typeof saved.privateKey === "string") {
        new X509Certificate(saved.cert);
        return { cert: saved.cert, privateKey: saved.privateKey };
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
    const generated = await generate([{ name: "commonName", value: "OpenCode Manager LAN Sync" }], {
      keySize: 2048,
      algorithm: "sha256",
      notAfterDate: new Date(Date.now() + 10 * 365 * 24 * 60 * 60 * 1000),
      extensions: [
        { name: "basicConstraints", cA: false },
        { name: "keyUsage", digitalSignature: true, keyEncipherment: true },
        { name: "extKeyUsage", serverAuth: true },
        { name: "subjectAltName", altNames: [{ type: 2, value: "localhost" }, { type: 7, ip: "127.0.0.1" }] },
      ],
    });
    await mkdir(path.dirname(this.certificatePath), { recursive: true });
    await writeFile(this.certificatePath, JSON.stringify({ cert: generated.cert, privateKey: generated.private }), {
      encoding: "utf8",
      mode: constants.S_IRUSR | constants.S_IWUSR,
    });
    return { cert: generated.cert, privateKey: generated.private };
  }

  private async handleHttpRequest(request: IncomingMessage, res: ServerResponse): Promise<void> {
    const requestUrl = new URL(request.url ?? "/", "https://localhost");
    if (requestUrl.pathname === "/media") {
      if (request.method !== "GET" && request.method !== "HEAD") {
        response(res, 405, { error: "Method not allowed." });
        return;
      }
      await this.handleMediaRequest(request, requestUrl, res);
      return;
    }
    if (request.method !== "POST" || requestUrl.pathname !== "/pair") {
      response(res, 404, { error: "Not found." });
      return;
    }
    const address = request.socket.remoteAddress ?? "unknown";
    const now = Date.now();
    const current = this.attempts.get(address);
    if (current && now - current.startedAt < PAIRING_ATTEMPT_WINDOW_MS && current.attempts >= MAX_PAIRING_ATTEMPTS) {
      response(res, 429, { error: "Too many pairing attempts." });
      return;
    }
    const rateLimit = current && now - current.startedAt < PAIRING_ATTEMPT_WINDOW_MS
      ? current
      : { startedAt: now, attempts: 0 };
    rateLimit.attempts += 1;
    this.attempts.set(address, rateLimit);
    let payload: PairRequest;
    try {
      const parsed = await requestJson(request);
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("Invalid request.");
      payload = parsed as PairRequest;
    } catch {
      response(res, 400, { error: "Invalid pairing request." });
      return;
    }
    const code = typeof payload.code === "string" ? payload.code.toUpperCase().replace(/[\s-]/g, "") : "";
    if (!this.pairingCode || !this.pairingExpiresAt || this.pairingExpiresAt <= now) {
      response(res, 410, { error: "Pairing code expired." });
      return;
    }
    if (code !== this.pairingCode || typeof payload.deviceName !== "string" || !payload.deviceName.trim()) {
      response(res, 401, { error: "Pairing code rejected." });
      return;
    }
    const device: StoredDevice = {
      id: randomUUID(),
      name: payload.deviceName.trim().slice(0, 40),
      token: randomBytes(32).toString("base64url"),
      pairedAt: now,
      lastSeenAt: now,
      canSendPrompts: false,
    };
    this.devices.set(device.id, device);
    this.pairingCode = null;
    this.pairingExpiresAt = null;
    if (this.pairingTimer) clearTimeout(this.pairingTimer);
    this.pairingTimer = undefined;
    try {
      await this.persistDevices();
    } catch (error) {
      this.devices.delete(device.id);
      response(res, 500, { error: "Could not save paired device." });
      return;
    }
    response(res, 200, { deviceId: device.id, token: device.token } satisfies PairResponse);
    this.publishStatus();
  }

  /**
   * Authenticated local media fetch for the paired phone's in-app viewer. Only images and videos
   * inside a known project folder are served; paths are confined to that project root.
   */
  private async handleMediaRequest(request: IncomingMessage, requestUrl: URL, res: ServerResponse): Promise<void> {
    const authorization = request.headers.authorization;
    const token = authorization?.startsWith("Bearer ") ? authorization.slice(7) : "";
    const device = [...this.devices.values()].find((item) => item.token === token);
    if (!device) {
      response(res, 401, { error: "Unauthorized." });
      return;
    }
    device.lastSeenAt = Date.now();
    const projectName = requestUrl.searchParams.get("project")?.trim() ?? "";
    const requestedPath = requestUrl.searchParams.get("path") ?? "";
    if (!projectName || projectName.length > 200 || !requestedPath || requestedPath.length > 4096) {
      response(res, 400, { error: "Invalid media request." });
      return;
    }
    let media;
    try {
      const root = await this.resolveProjectRoot(projectName);
      media = await resolveProjectMedia(root, requestedPath);
    } catch {
      response(res, 404, { error: "Media not found." });
      return;
    }
    if (media.kind !== "image" && media.kind !== "video") {
      response(res, 415, { error: "Unsupported media type." });
      return;
    }
    if (requestUrl.searchParams.get("preview") === "1") {
      if (media.kind !== "image" || !this.createMediaPreview) {
        response(res, 404, { error: "Preview unavailable." });
        return;
      }
      const rawMaxEdge = Number(requestUrl.searchParams.get("maxEdge"));
      const maxEdge = Number.isFinite(rawMaxEdge)
        ? Math.min(2560, Math.max(320, Math.round(rawMaxEdge)))
        : 1280;
      try {
        const preview = await this.createMediaPreview({
          filePath: media.filePath,
          projectName,
          path: requestedPath,
          maxEdge,
        });
        if (!preview || !preview.data.length) {
          response(res, 404, { error: "Preview unavailable." });
          return;
        }
        res.writeHead(200, {
          "content-type": preview.mime,
          "content-length": String(preview.data.length),
          "cache-control": "private, no-cache",
          "last-modified": new Date(media.mtimeMs).toUTCString(),
        });
        res.end(preview.data);
      } catch {
        response(res, 404, { error: "Preview unavailable." });
      }
      return;
    }
    const headers: Record<string, string> = {
      "content-type": media.mime,
      "accept-ranges": "bytes",
      "cache-control": "private, no-cache",
      etag: media.etag,
      "last-modified": new Date(media.mtimeMs).toUTCString(),
    };
    const ifNoneMatch = request.headers["if-none-match"];
    if (ifNoneMatch && ifNoneMatch.split(",").some((value) => value.trim() === media.etag || value.trim() === "*")) {
      res.writeHead(304, headers);
      res.end();
      return;
    }
    let rangeHeader = typeof request.headers.range === "string" ? request.headers.range : undefined;
    const ifRange = request.headers["if-range"];
    if (rangeHeader && typeof ifRange === "string" && ifRange.trim() !== media.etag) {
      rangeHeader = undefined;
    }
    const range = parseByteRange(rangeHeader, media.size);
    if (range === "invalid") {
      res.writeHead(416, { ...headers, "content-range": `bytes */${media.size}` });
      res.end();
      return;
    }
    const start = range?.start ?? 0;
    const end = range?.end ?? media.size - 1;
    const responseHeaders = {
      ...headers,
      "content-length": String(end - start + 1),
      ...(range ? { "content-range": `bytes ${start}-${end}/${media.size}` } : {}),
    };
    if (request.method === "HEAD" || media.size === 0) {
      res.writeHead(range ? 206 : 200, responseHeaders);
      res.end();
      return;
    }
    const stream = createReadStream(media.filePath, { start, end });
    res.writeHead(range ? 206 : 200, responseHeaders);
    stream.on("error", () => {
      if (!res.headersSent) response(res, 500, { error: "Could not read media." });
      else res.destroy();
    });
    res.on("close", () => stream.destroy());
    stream.pipe(res);
  }

  private async sendSnapshot(socket: WebSocket, device?: StoredDevice): Promise<void> {
    try {
      const snapshot = await this.getSnapshot();
      if (socket.readyState === WebSocket.OPEN) {
        socket.send(JSON.stringify({
          type: "snapshot",
          ...snapshot,
          deviceName: device?.name ?? "",
          permissions: { canSendPrompts: device?.canSendPrompts === true },
        }));
      }
    } catch {
      socket.close(1011, "Could not load session snapshot");
    }
  }

  private async handleClientMessage(deviceId: string, socket: WebSocket, text: string): Promise<void> {
    if (this.connected.get(deviceId) !== socket) return;
    let payload: unknown;
    try {
      payload = JSON.parse(text) as unknown;
    } catch {
      this.sendCommandResult(socket, "", false, "Invalid request.");
      return;
    }
    if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
      this.sendCommandResult(socket, "", false, "Invalid request.");
      return;
    }
    const command = payload as Record<string, unknown>;
    const requestId = typeof command.requestId === "string" && REQUEST_ID_PATTERN.test(command.requestId)
      ? command.requestId
      : "";
    if (!requestId) {
      this.sendCommandResult(socket, "", false, "Invalid request.");
      return;
    }

    const device = this.devices.get(deviceId);
    if (!device) {
      socket.close(4001, "Device access revoked");
      return;
    }
    device.lastSeenAt = Date.now();

    if (command.type === "rename-device") {
      const name = typeof command.name === "string" ? command.name.trim().slice(0, 40) : "";
      if (!name) {
        this.sendCommandResult(socket, requestId, false, "Enter a device name.");
        return;
      }
      const previous = device.name;
      device.name = name;
      try {
        await this.persistDevices();
      } catch {
        device.name = previous;
        this.sendCommandResult(socket, requestId, false, "Could not save the device name.");
        return;
      }
      this.publishStatus();
      this.sendCommandResult(socket, requestId, true);
      await this.sendSnapshot(socket, device);
      return;
    }

    const projectName = typeof command.projectName === "string" ? command.projectName.trim() : "";
    if (!projectName || projectName.length > 200) {
      this.sendCommandResult(socket, requestId, false, "Invalid project.");
      return;
    }
    const readOnlyTypes = new Set(["list-models", "mark-seen", "load-session"]);
    if (!readOnlyTypes.has(String(command.type)) && (device.canSendPrompts !== true || this.permissionUpdates.has(deviceId))) {
      this.sendCommandResult(socket, requestId, false, "This device is not allowed to change sessions on the desktop.");
      return;
    }

    let request: SyncCommand;
    if (command.type === "prompt") {
      const sessionId = typeof command.sessionId === "string" ? command.sessionId.trim() : "";
      const prompt = typeof command.prompt === "string" ? command.prompt : "";
      if (
        !sessionId || sessionId.length > 200 ||
        !prompt.trim() || Buffer.byteLength(prompt, "utf8") > MAX_PROMPT_BYTES
      ) {
        this.sendCommandResult(socket, requestId, false, "Invalid prompt request.");
        return;
      }
      request = { type: "prompt", requestId, projectName, sessionId, prompt, deviceName: device.name };
    } else if (command.type === "create-session") {
      request = { type: "create-session", projectName };
    } else if (command.type === "delete-session" || command.type === "interrupt" || command.type === "mark-seen" || command.type === "load-session") {
      const sessionId = typeof command.sessionId === "string" ? command.sessionId.trim() : "";
      if (!sessionId || sessionId.length > 200) {
        this.sendCommandResult(socket, requestId, false, "Invalid session.");
        return;
      }
      request = { type: command.type, projectName, sessionId };
    } else if (command.type === "rename-session") {
      const sessionId = typeof command.sessionId === "string" ? command.sessionId.trim() : "";
      const title = typeof command.title === "string" ? command.title.trim() : "";
      if (!sessionId || sessionId.length > 200 || !title || title.length > 120) {
        this.sendCommandResult(socket, requestId, false, "Invalid session name.");
        return;
      }
      request = { type: "rename-session", projectName, sessionId, title };
    } else if (command.type === "reply-question") {
      const sessionId = typeof command.sessionId === "string" ? command.sessionId.trim() : "";
      const questionId = typeof command.questionId === "string" ? command.questionId.trim() : "";
      if (!sessionId || sessionId.length > 200 || !questionId || questionId.length > 200) {
        this.sendCommandResult(socket, requestId, false, "Invalid question response.");
        return;
      }
      request = { type: "reply-question", projectName, sessionId, questionId, answer: command.answer };
    } else if (command.type === "reply-permission") {
      const sessionId = typeof command.sessionId === "string" ? command.sessionId.trim() : "";
      const requestIdValue = typeof command.requestId === "string" ? command.requestId.trim() : "";
      const decision = command.decision;
      if (
        !sessionId || sessionId.length > 200 ||
        !requestIdValue || requestIdValue.length > 200 ||
        (decision !== "once" && decision !== "always" && decision !== "reject")
      ) {
        this.sendCommandResult(socket, requestId, false, "Invalid permission response.");
        return;
      }
      request = { type: "reply-permission", projectName, sessionId, requestId: requestIdValue, decision };
    } else if (command.type === "set-model") {
      const model = typeof command.model === "string" ? command.model.trim() : "";
      if (!model || model.length > 300) {
        this.sendCommandResult(socket, requestId, false, "Invalid model.");
        return;
      }
      request = { type: "set-model", projectName, model };
    } else if (command.type === "list-models") {
      request = { type: "list-models", projectName };
    } else {
      this.sendCommandResult(socket, requestId, false, "Unsupported request.");
      return;
    }

    try {
      const data = await this.onCommand(deviceId, request);
      this.sendCommandResult(socket, requestId, true, undefined, data);
    } catch (error) {
      this.sendCommandResult(socket, requestId, false, error instanceof Error ? error.message : String(error));
    }
  }

  private sendCommandResult(socket: WebSocket, requestId: string, ok: boolean, error?: string, data?: unknown): void {
    if (socket.readyState !== WebSocket.OPEN) return;
    socket.send(JSON.stringify({
      type: "command-result",
      requestId,
      ok,
      ...(error ? { error } : {}),
      ...(data !== undefined ? { data } : {}),
    }));
  }

  private async persistDevices(): Promise<void> {
    const operation = this.saveQueue.then(async () => {
      await mkdir(path.dirname(this.devicesPath), { recursive: true });
      const temporaryPath = `${this.devicesPath}.${randomUUID()}.tmp`;
      await writeFile(temporaryPath, JSON.stringify([...this.devices.values()], null, 2), "utf8");
      await rename(temporaryPath, this.devicesPath);
    });
    this.saveQueue = operation.catch(() => {});
    await operation;
  }

  private publishStatus(): void {
    this.onStatus(this.getStatus());
  }
}
