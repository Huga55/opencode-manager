import { EventEmitter } from "node:events";
import { appendFile, mkdir, rename, stat, unlink, writeFile } from "node:fs/promises";
import path from "node:path";

/**
 * In-memory + on-disk application log.
 *
 * The desktop app used to log only to the Electron console, which is invisible in a packaged
 * build. This store keeps a bounded tail in memory for the live log panel (and for support
 * diagnostics after a problem happened) and mirrors everything to a file that survives restarts.
 * Logging must never break the app, so every write error is swallowed.
 */

export type AppLogLine = { at: number; text: string };

const DEFAULT_MAX_LINES = 4_000;
const DEFAULT_MAX_FILE_BYTES = 8 * 1024 * 1024;
const FLUSH_INTERVAL_MS = 400;
const ROTATE_CHECK_LINES = 200;

export class LogStore extends EventEmitter {
  private lines: AppLogLine[] = [];
  private pending: string[] = [];
  private flushTimer?: ReturnType<typeof setTimeout>;
  private writeChain: Promise<void> = Promise.resolve();
  private linesSinceSizeCheck = 0;
  private readonly maxLines: number;
  private readonly maxFileBytes: number;

  constructor(private readonly filePath: string, opts: { maxLines?: number; maxFileBytes?: number } = {}) {
    super();
    this.maxLines = opts.maxLines ?? DEFAULT_MAX_LINES;
    this.maxFileBytes = opts.maxFileBytes ?? DEFAULT_MAX_FILE_BYTES;
  }

  get path(): string {
    return this.filePath;
  }

  /** Append one line: emit it live and queue it for the file (batched, never blocking). */
  push(message: string): void {
    const text = String(message ?? "").replace(/\r/g, "").trimEnd();
    if (!text) return;
    const line: AppLogLine = { at: Date.now(), text };
    this.lines.push(line);
    if (this.lines.length > this.maxLines) this.lines.splice(0, this.lines.length - this.maxLines);
    this.emit("line", line);
    this.pending.push(`${new Date(line.at).toISOString()} ${text}`);
    if (!this.flushTimer) {
      this.flushTimer = setTimeout(() => {
        this.flushTimer = undefined;
        void this.flush();
      }, FLUSH_INTERVAL_MS);
      this.flushTimer.unref?.();
    }
  }

  /** Most recent lines, oldest first. */
  tail(limit = 1_500): AppLogLine[] {
    const count = Math.max(0, Math.trunc(limit));
    if (!Number.isFinite(count) || count >= this.lines.length) return [...this.lines];
    return this.lines.slice(-count);
  }

  /** Clear the live buffer and truncate the log file (the off-disk history stays in `<file>.1`). */
  async clear(): Promise<void> {
    this.lines = [];
    this.pending = [];
    this.writeChain = this.writeChain
      .then(() => writeFile(this.filePath, "", "utf8"))
      .catch(() => undefined);
    await this.writeChain;
  }

  private async flush(): Promise<void> {
    if (!this.pending.length) return;
    const chunk = `${this.pending.join("\n")}\n`;
    this.pending = [];
    this.linesSinceSizeCheck += chunk.split("\n").length - 1;
    this.writeChain = this.writeChain.then(async () => {
      try {
        await mkdir(path.dirname(this.filePath), { recursive: true });
        await this.rotateIfNeeded();
        await appendFile(this.filePath, chunk, "utf8");
      } catch {
        // Logging is best-effort: a read-only profile or a locked file must not crash the app.
      }
    });
    await this.writeChain;
  }

  private async rotateIfNeeded(): Promise<void> {
    if (this.linesSinceSizeCheck < ROTATE_CHECK_LINES) return;
    this.linesSinceSizeCheck = 0;
    try {
      const info = await stat(this.filePath);
      if (info.size < this.maxFileBytes) return;
    } catch {
      return;
    }
    const archive = `${this.filePath}.1`;
    await unlink(archive).catch(() => undefined);
    await rename(this.filePath, archive).catch(() => undefined);
  }
}
