/**
 * Small, dependency-free Markdown parser for assistant chat replies.
 *
 * It intentionally returns a typed AST (never raw HTML) so the renderer can build React nodes
 * safely. Anything that does not look like supported Markdown stays literal text, and malformed
 * or partial markup during streaming cannot throw or hide error output.
 */

export type MarkdownMediaKind = "image" | "video" | "audio";

export type MarkdownLocalMedia = {
  path: string;
  kind: MarkdownMediaKind;
  project?: string;
};

export type MarkdownInline =
  | { kind: "text"; text: string }
  | { kind: "strong"; children: MarkdownInline[] }
  | { kind: "em"; children: MarkdownInline[] }
  | { kind: "del"; children: MarkdownInline[] }
  | { kind: "code"; text: string }
  | { kind: "link"; href: string; localMedia?: MarkdownLocalMedia; children: MarkdownInline[] }
  | { kind: "break" };

const MEDIA_EXTENSIONS: Record<string, MarkdownMediaKind> = {
  png: "image", jpg: "image", jpeg: "image", gif: "image", webp: "image", bmp: "image", svg: "image",
  avif: "image", ico: "image", heic: "image", heif: "image",
  mp4: "video", webm: "video", ogv: "video", mov: "video", m4v: "video", mkv: "video", "3gp": "video", avi: "video",
  mp3: "audio", wav: "audio", ogg: "audio", m4a: "audio", aac: "audio", flac: "audio", opus: "audio",
};

export function localMediaKind(fileName: string): MarkdownMediaKind | undefined {
  const clean = fileName.split(/[?#]/)[0]?.replace(/\/+$/, "") ?? "";
  const dot = clean.lastIndexOf(".");
  if (dot < 0) return undefined;
  return MEDIA_EXTENSIONS[clean.slice(dot + 1).toLowerCase()];
}

/**
 * Parse a project-local media destination from Markdown links, file:// URIs, desktop ocfile://
 * links or sandbox/Windows absolute paths. Website links and non-media files return undefined.
 */
export function parseLocalMediaTarget(raw: string): MarkdownLocalMedia | undefined {
  const destination = raw.trim();
  if (!destination) return undefined;
  let project: string | undefined;
  let path = destination;
  if (/^ocfile:\/\//i.test(destination)) {
    try {
      const url = new URL(destination);
      project = url.searchParams.get("project") ?? undefined;
      path = url.searchParams.get("path") ?? "";
    } catch {
      return undefined;
    }
  } else if (/^file:\/\//i.test(destination)) {
    try {
      const url = new URL(destination);
      path = decodeURIComponent(url.pathname);
      if (/^\/[A-Za-z]:\//.test(path)) path = path.slice(1);
    } catch {
      return undefined;
    }
  } else {
    if (destination.includes("://")) return undefined;
    if (/^[A-Za-z][A-Za-z0-9+.-]*:/.test(destination) && !/^[A-Za-z]:[\\/]/.test(destination)) return undefined;
    try {
      path = decodeURIComponent(destination);
    } catch {
      /* keep the raw path if it contains a literal percent sign */
    }
    path = path.split("#")[0]!.split("?")[0]!;
  }
  path = path.replace(/\\/g, "/").trim();
  while (path.startsWith("./")) path = path.slice(2);
  if (!path || path.includes("\0")) return undefined;
  const kind = localMediaKind(path);
  if (!kind) return undefined;
  return { path, kind, ...(project ? { project } : {}) };
}

export type MarkdownAlign = "left" | "center" | "right" | undefined;

export type MarkdownBlock =
  | { kind: "paragraph"; children: MarkdownInline[] }
  | { kind: "heading"; level: number; children: MarkdownInline[] }
  | { kind: "code"; language?: string; text: string }
  | { kind: "list"; ordered: boolean; start: number; items: MarkdownBlock[][] }
  | { kind: "blockquote"; blocks: MarkdownBlock[] }
  | { kind: "rule" }
  | { kind: "table"; headers: MarkdownInline[][]; aligns: MarkdownAlign[]; rows: MarkdownInline[][][] };

const PUNCTUATION = /[\\`*_{}\[\]()#+\-.!>~|]/;

function isWordChar(char: string | undefined): boolean {
  return Boolean(char && /[\p{L}\p{N}_]/u.test(char));
}

function safeHref(raw: string): string | undefined {
  const trimmed = raw.trim().replace(/^<|>$/g, "");
  if (!/^(?:https?:\/\/|mailto:)/i.test(trimmed)) return undefined;
  try {
    const url = new URL(trimmed);
    return url.protocol === "http:" || url.protocol === "https:" || url.protocol === "mailto:" ? trimmed : undefined;
  } catch {
    return undefined;
  }
}

function findUnescaped(text: string, needle: string, from: number): number {
  let index = from;
  while (index <= text.length - needle.length) {
    if (text[index] === "\\") {
      index += 2;
      continue;
    }
    if (text.startsWith(needle, index)) return index;
    index += 1;
  }
  return -1;
}

function tryEmphasis(text: string, start: number, marker: string, depth: number): { children: MarkdownInline[]; end: number } | undefined {
  const after = text[start + marker.length];
  if (!after || /\s/.test(after)) return undefined;
  if (marker[0] === "_" && isWordChar(text[start - 1])) return undefined;
  let index = start + marker.length;
  while (index < text.length) {
    if (text[index] === "\\") {
      index += 2;
      continue;
    }
    if (text.startsWith(marker, index)) {
      if (marker.length === 1 && text[index + 1] === marker[0]) {
        index += 2;
        continue;
      }
      const before = text[index - 1];
      const next = text[index + marker.length];
      if (!before || /\s/.test(before)) {
        index += marker.length;
        continue;
      }
      if (marker[0] === "_" && isWordChar(next)) {
        index += marker.length;
        continue;
      }
      const inner = text.slice(start + marker.length, index);
      if (!inner) {
        index += marker.length;
        continue;
      }
      return { children: parseInline(inner, depth + 1), end: index + marker.length };
    }
    index += 1;
  }
  return undefined;
}

function parseDestination(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.startsWith("<")) {
    const end = trimmed.indexOf(">");
    if (end > 1) return trimmed.slice(1, end).trim();
  }
  return /^(.+?)\s+["'][^"']*["']$/.exec(trimmed)?.[1]?.trim() ?? trimmed;
}

function parseLink(text: string, start: number, depth: number): { node: MarkdownInline; end: number } | undefined {
  // `start` points at `[`.
  const close = findUnescaped(text, "]", start + 1);
  if (close < 0 || text[close + 1] !== "(") return undefined;
  let depthParen = 1;
  let index = close + 2;
  while (index < text.length && depthParen > 0) {
    if (text[index] === "\\") {
      index += 2;
      continue;
    }
    if (text[index] === "(") depthParen += 1;
    else if (text[index] === ")") depthParen -= 1;
    index += 1;
  }
  if (depthParen !== 0) return undefined;
  const destination = parseDestination(text.slice(close + 2, index - 1));
  const localMedia = parseLocalMediaTarget(destination);
  const href = localMedia ? undefined : safeHref(destination);
  if (!href && !localMedia) return undefined;
  const label = text.slice(start + 1, close);
  return {
    node: localMedia
      ? { kind: "link", href: localMedia.path, localMedia, children: parseInline(label, depth + 1) }
      : { kind: "link", href: href!, children: parseInline(label, depth + 1) },
    end: index,
  };
}

function parseInline(text: string, depth = 0): MarkdownInline[] {
  if (depth > 8) return [{ kind: "text", text }];
  const out: MarkdownInline[] = [];
  let buffer = "";
  const flush = () => {
    if (buffer) {
      out.push({ kind: "text", text: buffer });
      buffer = "";
    }
  };
  const markers: Array<{ marker: string; kind: "strong" | "em" | "del" }> = [
    { marker: "**", kind: "strong" },
    { marker: "__", kind: "strong" },
    { marker: "~~", kind: "del" },
    { marker: "*", kind: "em" },
    { marker: "_", kind: "em" },
  ];

  let index = 0;
  while (index < text.length) {
    const char = text[index]!;

    if (char === "\\" && index + 1 < text.length && PUNCTUATION.test(text[index + 1]!)) {
      buffer += text[index + 1]!;
      index += 2;
      continue;
    }

    if (char === "\n") {
      flush();
      out.push({ kind: "break" });
      index += 1;
      continue;
    }

    if (char === "`") {
      let runLength = 1;
      while (text[index + runLength] === "`") runLength += 1;
      const marker = "`".repeat(runLength);
      const close = findUnescaped(text, marker, index + runLength);
      if (close >= 0) {
        flush();
        let code = text.slice(index + runLength, close);
        if (code.startsWith(" ") && code.endsWith(" ") && code.trim()) code = code.slice(1, -1);
        out.push({ kind: "code", text: code });
        index = close + runLength;
        continue;
      }
      buffer += marker;
      index += runLength;
      continue;
    }

    if (char === "[" || (char === "!" && text[index + 1] === "[")) {
      const isImage = char === "!";
      const parsed = parseLink(text, isImage ? index + 1 : index, depth);
      if (parsed) {
        flush();
        if (isImage) out.push({ kind: "text", text: "🖼 " }, parsed.node);
        else out.push(parsed.node);
        index = parsed.end;
        continue;
      }
    }

    if (char === "<") {
      const match = /^<((?:https?:\/\/|mailto:)[^\s<>]+)>/i.exec(text.slice(index));
      if (match) {
        const href = safeHref(match[1]!);
        if (href) {
          flush();
          out.push({ kind: "link", href, children: [{ kind: "text", text: match[1]! }] });
          index += match[0].length;
          continue;
        }
      }
    }

    let handled = false;
    for (const { marker, kind } of markers) {
      if (!text.startsWith(marker, index)) continue;
      const parsed = tryEmphasis(text, index, marker, depth);
      if (!parsed) continue;
      flush();
      out.push({ kind, children: parsed.children });
      index = parsed.end;
      handled = true;
      break;
    }
    if (handled) continue;

    if (
      (index === 0 || /[\s([{"'«„>]/.test(text[index - 1]!)) &&
      !/[\s([{"'«„>]/.test(char)
    ) {
      let end = index;
      while (end < text.length && !/\s/.test(text[end]!) && !/[<>"']/.test(text[end]!)) end += 1;
      const token = text.slice(index, end);
      const trimmed = token.replace(/[.,;:!?)\]}]+$/, "");
      if (trimmed.length >= 3) {
        const localMedia = parseLocalMediaTarget(trimmed);
        if (localMedia) {
          flush();
          out.push({ kind: "link", href: localMedia.path, localMedia, children: [{ kind: "text", text: trimmed }] });
          if (trimmed.length < token.length) buffer += token.slice(trimmed.length);
          index = end;
          continue;
        }
      }
    }

    buffer += char;
    index += 1;
  }
  flush();
  return out;
}

function isRule(line: string): boolean {
  return /^ {0,3}(?:[-*_]\s*){3,}$/.test(line);
}

function fenceMatch(line: string): { marker: string; length: number; language?: string } | undefined {
  const match = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
  if (!match) return undefined;
  const info = match[2]!.trim();
  const language = info.split(/\s+/)[0];
  return { marker: match[1]![0]!, length: match[1]!.length, ...(language ? { language } : {}) };
}

function headingMatch(line: string): { level: number; text: string } | undefined {
  const match = /^ {0,3}(#{1,6})(?:[ \t]+(.*?))?[ \t]*#*[ \t]*$/.exec(line);
  if (!match) return undefined;
  return { level: match[1]!.length, text: match[2] ?? "" };
}

function listMarker(line: string): { indent: number; marker: string; ordered: boolean; content: string; markerWidth: number } | undefined {
  const match = /^([ \t]*)([-+*]|\d{1,9}[.)])[ \t]+(.*)$/.exec(line);
  if (!match) return undefined;
  const indent = match[1]!.replace(/\t/g, "  ").length;
  const ordered = /\d/.test(match[2]!);
  return {
    indent,
    marker: match[2]!,
    ordered,
    content: match[3]!,
    markerWidth: match[2]!.length + 1,
  };
}

function splitTableRow(line: string): string[] {
  let value = line.trim();
  if (value.startsWith("|")) value = value.slice(1);
  if (value.endsWith("|") && !value.endsWith("\\|")) value = value.slice(0, -1);
  const cells: string[] = [];
  let current = "";
  for (let index = 0; index < value.length; index += 1) {
    const char = value[index]!;
    if (char === "\\" && value[index + 1] === "|") {
      current += "|";
      index += 1;
      continue;
    }
    if (char === "|") {
      cells.push(current.trim());
      current = "";
      continue;
    }
    current += char;
  }
  cells.push(current.trim());
  return cells;
}

function tableSeparator(line: string): MarkdownAlign[] | undefined {
  if (!line.includes("|")) return undefined;
  const cells = splitTableRow(line);
  if (!cells.length) return undefined;
  const aligns: MarkdownAlign[] = [];
  for (const cell of cells) {
    if (!/^:?-{3,}:?$/.test(cell)) return undefined;
    const left = cell.startsWith(":");
    const right = cell.endsWith(":");
    aligns.push(left && right ? "center" : right ? "right" : left ? "left" : undefined);
  }
  return aligns;
}

function isTableStart(lines: string[], index: number): boolean {
  if (index + 1 >= lines.length || !lines[index]!.includes("|")) return false;
  return Boolean(tableSeparator(lines[index + 1]!));
}

function isBlockStart(lines: string[], index: number): boolean {
  const line = lines[index]!;
  return Boolean(
    fenceMatch(line)
    || headingMatch(line)
    || isRule(line)
    || /^ {0,3}>/.test(line)
    || listMarker(line)
    || isTableStart(lines, index),
  );
}

function parseBlocks(lines: string[], depth: number): MarkdownBlock[] {
  const blocks: MarkdownBlock[] = [];
  let index = 0;

  while (index < lines.length) {
    const line = lines[index]!;
    if (!line.trim()) {
      index += 1;
      continue;
    }

    const fence = fenceMatch(line);
    if (fence) {
      index += 1;
      const code: string[] = [];
      const closing = new RegExp(`^ {0,3}${fence.marker === "`" ? "`" : "~"}{${fence.length},}\\s*$`);
      while (index < lines.length) {
        if (closing.test(lines[index]!)) {
          index += 1;
          break;
        }
        code.push(lines[index]!);
        index += 1;
      }
      blocks.push({ kind: "code", ...(fence.language ? { language: fence.language } : {}), text: code.join("\n") });
      continue;
    }

    const heading = headingMatch(line);
    if (heading) {
      blocks.push({ kind: "heading", level: heading.level, children: parseInline(heading.text) });
      index += 1;
      continue;
    }

    if (isRule(line)) {
      blocks.push({ kind: "rule" });
      index += 1;
      continue;
    }

    if (/^ {0,3}>/.test(line)) {
      const quote: string[] = [];
      while (index < lines.length && /^ {0,3}>/.test(lines[index]!)) {
        quote.push(lines[index]!.replace(/^ {0,3}> ?/, ""));
        index += 1;
      }
      blocks.push({ kind: "blockquote", blocks: depth < 8 ? parseBlocks(quote, depth + 1) : [{ kind: "paragraph", children: parseInline(quote.join("\n")) }] });
      continue;
    }

    if (isTableStart(lines, index)) {
      const headers = splitTableRow(line).map((cell) => parseInline(cell));
      const aligns = tableSeparator(lines[index + 1]!) ?? [];
      index += 2;
      const rows: MarkdownInline[][][] = [];
      while (index < lines.length) {
        const rowLine = lines[index]!;
        if (!rowLine.trim() || !rowLine.includes("|") || isBlockStart(lines, index) && !isTableStart(lines, index)) break;
        const cells = splitTableRow(rowLine);
        rows.push(cells.map((cell) => parseInline(cell)));
        index += 1;
      }
      blocks.push({ kind: "table", headers, aligns, rows });
      continue;
    }

    const firstList = listMarker(line);
    if (firstList) {
      const ordered = firstList.ordered;
      const start = ordered ? Number.parseInt(firstList.marker, 10) || 1 : 1;
      const baseIndent = firstList.indent;
      const itemLines: string[][] = [];
      let current: string[] = [];
      let currentContentIndent = baseIndent + firstList.markerWidth;

      while (index < lines.length) {
        const currentLine = lines[index]!;
        const marker = listMarker(currentLine);
        if (marker && marker.indent === baseIndent && marker.ordered === ordered) {
          if (current.length) itemLines.push(current);
          current = [marker.content];
          currentContentIndent = baseIndent + marker.markerWidth;
          index += 1;
          continue;
        }
        if (!currentLine.trim()) {
          let lookahead = index + 1;
          while (lookahead < lines.length && !lines[lookahead]!.trim()) lookahead += 1;
          const nextMarker = lookahead < lines.length ? listMarker(lines[lookahead]!) : undefined;
          const nextIndent = lookahead < lines.length ? /^([ \t]*)/.exec(lines[lookahead]!)![1]!.replace(/\t/g, "  ").length : 0;
          if (lookahead < lines.length && ((nextMarker && nextMarker.indent >= baseIndent) || nextIndent > baseIndent)) {
            current.push("");
            index += 1;
            continue;
          }
          break;
        }
        const indent = /^([ \t]*)/.exec(currentLine)![1]!.replace(/\t/g, "  ").length;
        if (indent > baseIndent) {
          const strip = Math.min(indent, currentContentIndent);
          current.push(currentLine.slice(strip));
          index += 1;
          continue;
        }
        break;
      }
      if (current.length) itemLines.push(current);
      blocks.push({
        kind: "list",
        ordered,
        start,
        items: itemLines.map((item) => depth < 8 ? parseBlocks(item, depth + 1) : [{ kind: "paragraph", children: parseInline(item.join("\n")) }]),
      });
      continue;
    }

    // Paragraph: gather until a blank line or the start of another block.
    const paragraph: string[] = [line];
    index += 1;
    while (index < lines.length && lines[index]!.trim() && !isBlockStart(lines, index)) {
      paragraph.push(lines[index]!);
      index += 1;
    }
    blocks.push({ kind: "paragraph", children: parseInline(paragraph.join("\n")) });
  }

  return blocks;
}

export function parseMarkdown(source: string): MarkdownBlock[] {
  if (!source) return [];
  const normalized = source.replace(/\r\n?/g, "\n");
  return parseBlocks(normalized.split("\n"), 0);
}

/** Plain text of a message's readable parts, used by the copy-response button. */
export function rawMarkdownText(parts: Array<{ kind: string; text?: string }>): string {
  return parts
    .filter((part) => part.kind === "text")
    .map((part) => part.text ?? "")
    .filter(Boolean)
    .join("\n\n");
}
