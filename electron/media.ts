import type { Stats } from "node:fs";
import { realpath, stat } from "node:fs/promises";
import path from "node:path";

export type MediaKind = "image" | "video" | "audio";

export type MediaPreviewRequest = {
  filePath: string;
  projectName: string;
  path: string;
  maxEdge: number;
};

export type MediaPreviewResult = { data: Buffer; mime: string };

export type MediaPreviewFactory = (request: MediaPreviewRequest) => Promise<MediaPreviewResult | undefined>;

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
  ".avi": "video/x-msvideo",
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

/** Convert Windows drive, WSL (/mnt/e) and Git-Bash/MSYS (/e, /cygdrive/e) paths to one form. */
function toPosixAlias(value: string): string {
  let normalized = value.replace(/\\/g, "/");
  normalized = normalized.replace(/^\/mnt\/([A-Za-z])(?=\/|$)/, (_, drive: string) => `/${drive.toLowerCase()}`);
  normalized = normalized.replace(/^\/cygdrive\/([A-Za-z])(?=\/|$)/, (_, drive: string) => `/${drive.toLowerCase()}`);
  const drive = /^([A-Za-z]):(\/.*|$)/.exec(normalized);
  if (drive) {
    const rest = drive[2] || "/";
    normalized = `/${drive[1].toLowerCase()}${rest.startsWith("/") ? rest : `/${rest}`}`;
  }
  const absolute = normalized.startsWith("/");
  const collapsed = path.posix.normalize(normalized);
  return absolute && !collapsed.startsWith("/") ? `/${collapsed}` : collapsed;
}

function rootPathForAlias(root: string): string {
  if (/^[A-Za-z]:[\\/]/.test(root)) return root.replace(/\\/g, "/");
  return path.resolve(root).replace(/\\/g, "/");
}

/**
 * Candidate project-relative paths for a media request. Agents often emit absolute paths in
 * sandbox/WSL notation (/e/my/project/... or /mnt/e/...), while the desktop project folder uses
 * a Windows drive path (E:\my\project\...), or a path relative to the workspace root.
 */
export function mediaPathCandidates(root: string, requested: string): string[] {
  let cleaned = requested.trim();
  if (!cleaned || cleaned.includes("\0")) return [];
  if (/^file:\/\//i.test(cleaned)) {
    try {
      const url = new URL(cleaned);
      let pathname = decodeURIComponent(url.pathname);
      if (/^\/[A-Za-z]:\//.test(pathname)) pathname = pathname.slice(1);
      cleaned = pathname;
    } catch {
      return [];
    }
  }
  if (!cleaned) return [];
  cleaned = cleaned.replace(/\\/g, "/");
  const rootNormalized = rootPathForAlias(root).replace(/\/+$/, "");
  const rootBase = rootNormalized.split("/").filter(Boolean).pop() ?? "";
  const candidates: string[] = [];
  const add = (value: string) => {
    const relative = value.replace(/^\/+/, "").trim();
    if (relative && !candidates.includes(relative)) candidates.push(relative);
  };
  const looksAbsolute = cleaned.startsWith("/") || /^[A-Za-z]:\//.test(cleaned) || /^\/\/[^/]/.test(cleaned);
  const addWorkspaceRelative = (segments: string[], caseInsensitive: boolean) => {
    if (!rootBase) return;
    const wanted = caseInsensitive ? rootBase.toLowerCase() : rootBase;
    const index = segments
      .map((segment) => caseInsensitive ? segment.toLowerCase() : segment)
      .lastIndexOf(wanted);
    if (index >= 0 && index < segments.length - 1) add(segments.slice(index + 1).join("/"));
  };
  if (!looksAbsolute) {
    add(cleaned);
    addWorkspaceRelative(cleaned.split("/").filter(Boolean), false);
    return candidates;
  }
  const compareInsensitive = /^[A-Za-z]:[\\/]/.test(root) || process.platform === "win32";
  const rootAlias = toPosixAlias(rootNormalized);
  const requestedAlias = toPosixAlias(cleaned);
  const rootCompare = compareInsensitive ? rootAlias.toLowerCase() : rootAlias;
  const requestedCompare = compareInsensitive ? requestedAlias.toLowerCase() : requestedAlias;
  const rootPrefix = rootCompare.endsWith("/") ? rootCompare : `${rootCompare}/`;
  if (requestedCompare.startsWith(rootPrefix)) {
    add(requestedAlias.slice(rootAlias.endsWith("/") ? rootAlias.length : rootAlias.length + 1));
  }
  addWorkspaceRelative(requestedAlias.split("/").filter(Boolean), compareInsensitive);
  const driveAlias = /^[A-Za-z]:\//.test(cleaned) || /^\/[A-Za-z](?:\/|$)/.test(requestedAlias) ||
    requestedAlias.startsWith("/mnt/") || requestedAlias.startsWith("/cygdrive/");
  if (!driveAlias) add(requestedAlias.replace(/^\/+/, ""));
  return candidates;
}

type ProjectFile = { filePath: string; info: Stats };

async function resolveExistingProjectFile(root: string, requested: string): Promise<ProjectFile> {
  const candidates = mediaPathCandidates(root, requested);
  if (!candidates.length) throw new Error("Invalid media path.");
  const rootResolved = path.resolve(root);
  let outsideError: Error | undefined;
  let lastError: Error | undefined;
  for (const candidate of candidates) {
    let target: string;
    try {
      target = path.resolve(rootResolved, candidate);
      assertInsideProject(rootResolved, target);
    } catch (error) {
      outsideError = error instanceof Error ? error : new Error(String(error));
      continue;
    }
    try {
      const [rootReal, fileReal] = await Promise.all([realpath(rootResolved), realpath(target)]);
      assertInsideProject(rootReal, fileReal);
      const info = await stat(fileReal);
      if (!info.isFile()) {
        lastError = new Error("Media not found.");
        continue;
      }
      return { filePath: fileReal, info };
    } catch (error) {
      if (error instanceof Error && /outside the project/.test(error.message)) outsideError = error;
      else lastError = error instanceof Error ? error : new Error(String(error));
    }
  }
  throw outsideError ?? lastError ?? new Error("Media not found.");
}

/** Resolve any existing project file using the same sandbox/Windows path aliases as media. */
export async function resolveProjectFilePath(root: string, requested: string): Promise<string> {
  return (await resolveExistingProjectFile(root, requested)).filePath;
}

/**
 * Resolve a project-local media file without allowing traversal outside the project root.
 * The request may be project-relative or an absolute path in another path notation that points
 * inside the project.
 */
export async function resolveProjectMedia(root: string, requested: string): Promise<ResolvedMedia> {
  const { filePath, info } = await resolveExistingProjectFile(root, requested);
  const kind = mediaKind(filePath);
  if (!kind) throw new Error("Unsupported media type.");
  return {
    filePath,
    mime: mediaMime(filePath),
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
