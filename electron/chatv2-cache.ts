import { createHash } from "node:crypto";
import { mkdir, readFile, readdir, rename, stat, unlink, writeFile } from "node:fs/promises";
import path from "node:path";
import type { ChatV2Message, ChatV2ModelRef, ChatV2SessionUsage, ChatV2TaskUsage } from "../src/types";

/**
 * Disk cache for Chat v2 history.
 *
 * The cache is a *display accelerator*, never a source of truth: it is written only after a
 * successful history fetch from OpenCode and is replaced/merged by the authoritative response.
 * Run statuses, permissions and questions are deliberately not cached — those must always come
 * from OpenCode.
 */

export const CHATV2_CACHE_VERSION = 1;
const DEFAULT_TTL_MS = 14 * 24 * 60 * 60 * 1000;
const DEFAULT_MAX_BYTES = 50 * 1024 * 1024;

export type ChatV2CacheMode = "local" | "sandbox";

/**
 * OpenCode's own transcript projection (`Session.Info` + `Session.Message.Info[]`), kept verbatim
 * so a session that disappeared from OpenCode (deleted sandbox, wiped storage) can be re-imported
 * with `POST /api/experimental/session/import` and keep the same id, history and context.
 */
export type ChatV2Transcript = {
  info: Record<string, unknown>;
  messages: unknown[];
};

export type ChatV2CacheEntry = {
  version: number;
  projectName: string;
  mode: ChatV2CacheMode;
  sessionId: string;
  savedAt: number;
  sessionUpdatedAt?: number;
  title?: string;
  model?: ChatV2ModelRef;
  messageCount: number;
  lastMessageId?: string;
  messages: ChatV2Message[];
  transcript?: ChatV2Transcript;
  /** Token/cost totals and per-task breakdown persisted so attribution survives restarts. */
  usage?: ChatV2SessionUsage;
  tasks?: ChatV2TaskUsage[];
  /** False when only a recent window of a larger history has been loaded/cached. */
  historyComplete?: boolean;
  /**
   * Set when the OpenCode session behind this local chat had to be recreated (transcript import
   * was unavailable): these messages exist only locally, so later snapshots keep them as a prefix
   * of the display timeline instead of replacing them with the new server history.
   */
  preserveLocal?: boolean;
};

export function chatV2CacheKey(projectName: string, mode: ChatV2CacheMode, sessionId: string): string {
  return createHash("sha1").update(`${mode}\0${projectName.toLowerCase()}\0${sessionId}`).digest("hex");
}

function isMessage(value: unknown): value is ChatV2Message {
  if (!value || typeof value !== "object") return false;
  const message = value as Partial<ChatV2Message>;
  return typeof message.id === "string"
    && typeof message.sessionId === "string"
    && typeof message.role === "string"
    && Array.isArray(message.parts);
}

export class ChatV2Cache {
  private readonly ttlMs: number;
  private readonly maxBytes: number;
  private readonly now: () => number;
  private readonly log?: (message: string) => void;
  private pruning?: Promise<void>;

  constructor(private dir: string, opts?: { ttlMs?: number; maxBytes?: number; now?: () => number; log?: (message: string) => void }) {
    this.ttlMs = opts?.ttlMs ?? DEFAULT_TTL_MS;
    this.maxBytes = opts?.maxBytes ?? DEFAULT_MAX_BYTES;
    this.now = opts?.now ?? Date.now;
    this.log = opts?.log;
  }

  private file(key: string): string {
    return path.join(this.dir, `${key}.json`);
  }

  async load(key: string): Promise<ChatV2CacheEntry | undefined> {
    const file = this.file(key);
    try {
      const raw = await readFile(file, "utf8");
      const parsed = JSON.parse(raw) as Partial<ChatV2CacheEntry>;
      if (parsed?.version !== CHATV2_CACHE_VERSION
        || typeof parsed.projectName !== "string"
        || (parsed.mode !== "local" && parsed.mode !== "sandbox")
        || typeof parsed.sessionId !== "string"
        || typeof parsed.savedAt !== "number"
        || !Array.isArray(parsed.messages)) {
        this.log?.(`cache version/shape mismatch, dropping ${path.basename(file)}`);
        await this.remove(file);
        return undefined;
      }
      if (this.now() - parsed.savedAt > this.ttlMs) {
        this.log?.(`cache expired, dropping ${path.basename(file)}`);
        await this.remove(file);
        return undefined;
      }
      const sessionId = parsed.sessionId;
      const loaded = parsed.messages.filter(isMessage);
      if (loaded.length !== parsed.messages.length) {
        this.log?.(`cache contained ${parsed.messages.length - loaded.length} invalid message(s), dropped`);
      }
      // Rows always belong to the session this entry is keyed by. A migrated entry (or one written
      // from a repaired session) could still carry the old OpenCode id, which made the mobile sync
      // filter them out (`sessionMessages` matches on `message.sessionId`).
      const messages = loaded.map((message) => ({
        ...message,
        sessionId,
        parts: (message.parts ?? []).map((part) => ({ ...part, sessionId, messageId: message.id })),
      }));
      const transcript = parsed.transcript && typeof parsed.transcript === "object"
        && parsed.transcript.info && typeof parsed.transcript.info === "object"
        && Array.isArray(parsed.transcript.messages)
        ? { info: parsed.transcript.info as Record<string, unknown>, messages: parsed.transcript.messages } as ChatV2Transcript
        : undefined;
      return {
        version: CHATV2_CACHE_VERSION,
        projectName: parsed.projectName,
        mode: parsed.mode,
        sessionId,
        savedAt: parsed.savedAt,
        sessionUpdatedAt: typeof parsed.sessionUpdatedAt === "number" ? parsed.sessionUpdatedAt : undefined,
        title: typeof parsed.title === "string" ? parsed.title : undefined,
        model: parsed.model && typeof parsed.model === "object" ? parsed.model : undefined,
        messageCount: messages.length,
        lastMessageId: messages.at(-1)?.id,
        messages,
        ...(transcript ? { transcript } : {}),
        ...(parsed.usage && typeof parsed.usage === "object" ? { usage: parsed.usage as ChatV2SessionUsage } : {}),
        ...(Array.isArray(parsed.tasks) ? { tasks: parsed.tasks as ChatV2TaskUsage[] } : {}),
        ...(parsed.historyComplete === false ? { historyComplete: false } : {}),
        ...(parsed.preserveLocal === true ? { preserveLocal: true } : {}),
      };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
      this.log?.(`cache read failed (${(error as Error).message}), dropping ${path.basename(file)}`);
      await this.remove(file);
      return undefined;
    }
  }

  /** Atomic write (temp file + rename) so an interrupted process cannot corrupt the cache. */
  async save(entry: Omit<ChatV2CacheEntry, "version" | "savedAt">): Promise<void> {
    const key = chatV2CacheKey(entry.projectName, entry.mode, entry.sessionId);
    const file = this.file(key);
    const payload: ChatV2CacheEntry = {
      ...entry,
      version: CHATV2_CACHE_VERSION,
      savedAt: this.now(),
      messageCount: entry.messages.length,
      lastMessageId: entry.messages.at(-1)?.id,
    };
    const temporary = `${file}.${process.pid}.${this.now()}.tmp`;
    try {
      await mkdir(this.dir, { recursive: true });
      await writeFile(temporary, JSON.stringify(payload), { encoding: "utf8", mode: 0o600 });
      await rename(temporary, file);
    } catch (error) {
      await unlink(temporary).catch(() => undefined);
      throw error;
    }
    await this.prune();
  }

  /** Drop a cache entry (session deleted / mode changed). */
  async removeKey(key: string): Promise<void> {
    await this.remove(this.file(key));
  }

  /** Drop expired entries and enforce the total size limit (oldest files first). */
  async prune(): Promise<void> {
    if (this.pruning) return this.pruning;
    this.pruning = this.pruneNow().finally(() => { this.pruning = undefined; });
    return this.pruning;
  }

  private async pruneNow(): Promise<void> {
    let names: string[];
    try {
      names = await readdir(this.dir);
    } catch {
      return;
    }
    const files: Array<{ name: string; path: string; size: number; mtime: number }> = [];
    for (const name of names) {
      if (!name.endsWith(".json") && !name.endsWith(".tmp")) continue;
      const file = path.join(this.dir, name);
      try {
        const info = await stat(file);
        files.push({ name, path: file, size: info.size, mtime: info.mtimeMs });
      } catch { /* raced with another cleanup */ }
    }
    let total = 0;
    for (const file of files) {
      if (file.name.endsWith(".tmp") || this.now() - file.mtime > this.ttlMs) {
        await unlink(file.path).catch(() => undefined);
        continue;
      }
      total += file.size;
    }
    if (total <= this.maxBytes) return;
    for (const file of files.filter((item) => !item.name.endsWith(".tmp")).sort((a, b) => a.mtime - b.mtime)) {
      if (total <= this.maxBytes) break;
      await unlink(file.path).catch(() => undefined);
      total -= file.size;
    }
  }

  private async remove(file: string): Promise<void> {
    await unlink(file).catch(() => undefined);
  }
}
