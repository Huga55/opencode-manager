import { realpath, stat } from "node:fs/promises";
import path from "node:path";

export type MediaKind = "image" | "video" | "audio";

/**
 * Media formats the desktop can preview locally and that a paired phone may fetch for its
 * in-app viewer. Keep the list aligned with both renderers (HTML media / Android MediaPlayer).
 */
export const MEDIA_MIME: Record<string, string> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".bmp": "image/bmp",
  ".svg": "image/svg+xml",
  ".avif": "image/avif",
  ".heic": "image/heic",
  ".heif": "image/heif",
  ".ico": "image/x-icon",
  ".mp4": "video/mp4",
  ".webm": "video/webm",
  ".ogv": "video/ogg",
  ".mov": "video/quicktime",
  ".m4v": "video/mp4",
  ".mkv": "video/x-matroska",
  ".3gp": "video/3gpp",
  ".mp3": "audio/mpeg",
  ".wav": "audio/wav",
  ".ogg": "audio/ogg",
  ".m4a": "audio/mp4",
  ".aac": "audio/aac",
  ".flac": "audio/flac",
  ".opus": "audio/ogg",
};

export function mediaMime(filePath: string): string {
  return MEDIA_MIME[path.extname(filePath).toLowerCase()] ?? "application/octet-stream";
}

export function mediaKind(filePath: string): MediaKind | null {
  const mime = MEDIA_MIME[path.extname(filePath).toLowerCase()];
  if (!mime) return null;
  if (mime.startsWith("image/")) return "image";
  if (mime.startsWith("video/")) return "video";
  if (mime.startsWith("audio/")) return "audio";
  return null;
}

export function safeFilePath(root: string, relativePath: string): string {
  const target = path.resolve(root, relativePath);
  if (target !== root && !target.startsWith(`${root}${path.sep}`)) {
    throw new Error("File path is outside the project.");
  }
  return target;
}

export function assertInsideProject(root: string, target: string): void {
  const relative = path.relative(root, target);
  if (relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
    throw new Error("File path is outside the project.");
  }
}

function isInside(root: string, target: string): boolean {
  const relative = path.relative(root, target);
  return relative === "" || (relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative));
}

export type ResolvedMedia = {
  filePath: string;
  mime: string;
  kind: MediaKind;
  size: number;
  mtimeMs: number;
  etag: string;
};

/**
 * Resolve a project-local media file without allowing traversal outside the project root.
 * The request may be project-relative or an absolute path that points inside the project.
 */
export async function resolveProjectMedia(root: string, requested: string): Promise<ResolvedMedia> {
  let cleaned = requested.trim();
  if (!cleaned || cleaned.includes("\0")) throw new Error("Invalid media path.");
  if (/^file:\/\//i.test(cleaned)) {
    const url = new URL(cleaned);
    let pathname = decodeURIComponent(url.pathname);
    if (/^\/[A-Za-z]:\//.test(pathname)) pathname = pathname.slice(1);
    cleaned = pathname;
  }
  if (!cleaned) throw new Error("Invalid media path.");
  cleaned = cleaned.replace(/\\/g, path.sep);
  const rootResolved = path.resolve(root);
  const absoluteRequest = path.isAbsolute(cleaned) || path.win32.isAbsolute(cleaned);
  let target: string;
  if (absoluteRequest) {
    const absolute = path.resolve(cleaned);
    // A leading slash is commonly used for root-relative Markdown links (`/preview.png`).
    target = isInside(rootResolved, absolute)
      ? absolute
      : path.resolve(rootResolved, cleaned.replace(/^[\\/]+/, ""));
  } else {
    target = path.resolve(rootResolved, cleaned);
  }
  assertInsideProject(rootResolved, target);
  const [rootReal, fileReal] = await Promise.all([realpath(rootResolved), realpath(target)]);
  assertInsideProject(rootReal, fileReal);
  const info = await stat(fileReal);
  if (!info.isFile()) throw new Error("Media not found.");
  const kind = mediaKind(fileReal);
  if (!kind) throw new Error("Unsupported media type.");
  return {
    filePath: fileReal,
    mime: mediaMime(fileReal),
    kind,
    size: info.size,
    mtimeMs: info.mtimeMs,
    etag: `"${info.size.toString(16)}-${Math.trunc(info.mtimeMs).toString(16)}"`,
  };
}

export type ByteRange = { start: number; end: number };

/** Parse a single HTTP byte range; undefined means serve the whole file, "invalid" means 416. */
export function parseByteRange(header: string | undefined, size: number): ByteRange | "invalid" | undefined {
  if (header === undefined || header.trim() === "") return undefined;
  const match = /^bytes=(\d*)-(\d*)$/.exec(header.trim());
  if (!match) return "invalid";
  const [, rawStart, rawEnd] = match;
  if ((!rawStart && !rawEnd) || size <= 0) return "invalid";
  let start: number;
  let end: number;
  if (!rawStart) {
    const suffix = Number(rawEnd);
    if (!Number.isFinite(suffix) || suffix <= 0) return "invalid";
    start = Math.max(0, size - suffix);
    end = size - 1;
  } else {
    start = Number(rawStart);
    end = rawEnd ? Number(rawEnd) : size - 1;
    if (!Number.isFinite(start) || !Number.isFinite(end) || start < 0 || start > end || start >= size) return "invalid";
    end = Math.min(end, size - 1);
  }
  return { start, end };
}
