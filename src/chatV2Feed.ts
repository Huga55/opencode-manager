import type { ChatV2Message, ChatV2Part } from "./types";
import type { Language } from "./i18n";

/**
 * Presentation model for the Chat v2 transcript.
 *
 * Technical activity is merged into ONE group per continuous run, even when the run spans several
 * consecutive OpenCode assistant messages: OpenCode can split a single piece of work into many
 * messages (one per step), and grouping per message produced a wall of identical wrappers.
 *
 * A group ends at a meaningful boundary: assistant text, a user message, a system notification or
 * an error row. Questions/permissions are rendered outside the feed, so they always stay visible.
 * Data is never invented or rewritten: parts keep their original message/part ids.
 */

export type ActivityCounts = {
  commands: number;
  reads: number;
  edits: number;
  searches: number;
  thoughts: number;
  files: number;
  tools: number;
};

export type ChatV2Action = {
  key: string;
  parts: ChatV2Part[];
  counts: ActivityCounts;
  errors: number;
  running: boolean;
  startedAt?: number;
  endedAt?: number;
};

export type ChatV2Activity = {
  kind: "activity";
  key: string;
  parts: ChatV2Part[];
  actions: ChatV2Action[];
  counts: ActivityCounts;
  errors: number;
  running: boolean;
  startedAt?: number;
  endedAt?: number;
};

export type ChatV2FeedMessage = {
  kind: "message";
  key: string;
  message: ChatV2Message;
  parts: ChatV2Part[];
};

/** A Codex -> OpenCode delegation stays visible as its own subagent-like card. */
export type ChatV2Delegation = {
  kind: "delegation";
  key: string;
  part: ChatV2Part;
};

export type ChatV2FeedItem = ChatV2FeedMessage | ChatV2Activity | ChatV2Delegation;

export type ChatV2Section = {
  key: string;
  label?: string;
  items: ChatV2FeedItem[];
};

/** Parts that belong to technical activity rather than the readable answer. */
const TECHNICAL_KINDS = new Set<ChatV2Part["kind"]>(["tool", "reasoning", "patch", "status"]);

export function isOpenCodeDelegationPart(part: ChatV2Part): boolean {
  if (part.kind !== "tool") return false;
  if (part.toolName === "opencode" || part.toolName === "codex") return true;
  return part.metadata?.delegation === true;
}

const TOOL_CATEGORIES: Record<string, keyof ActivityCounts> = {
  bash: "commands",
  shell: "commands",
  execute: "commands",
  run: "commands",
  terminal: "commands",
  read: "reads",
  view: "reads",
  cat: "reads",
  edit: "edits",
  write: "edits",
  patch: "edits",
  apply_patch: "edits",
  multiedit: "edits",
  create: "edits",
  glob: "searches",
  grep: "searches",
  search: "searches",
  find: "searches",
  ls: "searches",
  list: "searches",
  webfetch: "searches",
  websearch: "searches",
};

function emptyCounts(): ActivityCounts {
  return { commands: 0, reads: 0, edits: 0, searches: 0, thoughts: 0, files: 0, tools: 0 };
}

function categoryFor(part: ChatV2Part): keyof ActivityCounts {
  if (part.kind === "reasoning") return "thoughts";
  if (part.kind === "patch") return "files";
  if (part.kind === "status") return "tools";
  const name = (part.toolName ?? "").toLowerCase();
  return TOOL_CATEGORIES[name] ?? "tools";
}

function isRunning(part: ChatV2Part): boolean {
  if (part.kind !== "tool") return part.status === "streaming" || part.status === "running";
  return part.toolState === "pending" || part.toolState === "running" || part.status === "pending" || part.status === "running";
}

function isError(part: ChatV2Part): boolean {
  return part.toolState === "error" || part.status === "error";
}

function activityStats(parts: ChatV2Part[], fallbackCreatedAt?: number): { counts: ActivityCounts; errors: number; running: boolean; startedAt?: number; endedAt?: number } {
  const counts = emptyCounts();
  let errors = 0;
  let running = false;
  let startedAt: number | undefined;
  let endedAt: number | undefined;
  for (const part of parts) {
    counts[categoryFor(part)] += 1;
    if (isError(part)) errors += 1;
    if (isRunning(part)) running = true;
    const start = part.createdAt ?? fallbackCreatedAt;
    const end = part.updatedAt ?? part.createdAt ?? fallbackCreatedAt;
    if (start !== undefined && (startedAt === undefined || start < startedAt)) startedAt = start;
    if (end !== undefined && (endedAt === undefined || end > endedAt)) endedAt = end;
  }
  return { counts, errors, running, startedAt, endedAt };
}

/**
 * Actions inside a group: split on tool calls so reasoning that precedes a tool belongs to it.
 * Keys include the group's first part id, so two groups from the same message never collide.
 */
function buildActions(groupParts: ChatV2Part[], fallbackCreatedAt?: number): ChatV2Action[] {
  const prefix = groupParts[0]?.id ?? "group";
  const groups: ChatV2Part[][] = [];
  let current: ChatV2Part[] = [];
  for (const part of groupParts) {
    if (part.kind === "tool" && current.some((item) => item.kind === "tool")) {
      groups.push(current);
      current = [];
    }
    current.push(part);
  }
  if (current.length) groups.push(current);
  return groups.map((parts, index) => ({
    key: `${prefix}:action:${index}`,
    parts,
    ...activityStats(parts, fallbackCreatedAt),
  }));
}

function buildActivity(parts: ChatV2Part[], fallbackCreatedAt?: number): ChatV2Activity {
  const key = `activity:${parts[0]?.id ?? "unknown"}`;
  return {
    kind: "activity",
    key,
    parts,
    actions: buildActions(parts, fallbackCreatedAt),
    ...activityStats(parts, fallbackCreatedAt),
  };
}

/**
 * Build the feed: merge consecutive technical parts across assistant messages into one group.
 * Text/system/user/error rows are boundaries; every part stays in its original order.
 */
export function buildV2Feed(messages: ChatV2Message[]): ChatV2FeedItem[] {
  const items: ChatV2FeedItem[] = [];
  let group: ChatV2Part[] = [];
  let groupFallback: number | undefined;

  const flushGroup = () => {
    if (!group.length) return;
    items.push(buildActivity(group, groupFallback));
    group = [];
    groupFallback = undefined;
  };

  for (const message of messages) {
    const parts = Array.isArray(message.parts) ? message.parts : [];
    if (message.role !== "assistant") {
      // A user/system message is a hard boundary.
      flushGroup();
      items.push({ kind: "message", key: message.id, message, parts });
      continue;
    }

    let visible: ChatV2Part[] = [];
    let visibleIndex = 0;
    const flushVisible = () => {
      if (!visible.length) return;
      items.push({ kind: "message", key: `${message.id}:visible:${visibleIndex++}`, message, parts: visible });
      visible = [];
    };

    for (const part of parts) {
      if (isOpenCodeDelegationPart(part)) {
        flushVisible();
        flushGroup();
        items.push({ kind: "delegation", key: `delegation:${part.id}`, part });
      } else if (TECHNICAL_KINDS.has(part.kind)) {
        flushVisible();
        if (!group.length) groupFallback = message.createdAt;
        group.push(part);
      } else {
        // Text/error/attachment is a boundary: the group ends and the content stays visible.
        flushGroup();
        visible.push(part);
      }
    }
    flushVisible();
  }
  flushGroup();
  return items;
}

// ---------------------------------------------------------------------------------------------
// Labels
// ---------------------------------------------------------------------------------------------

type Category = keyof ActivityCounts;
type Forms = { one: string; few?: string; many: string };

const LABELS: Record<Language, Record<Category, Forms>> = {
  en: {
    commands: { one: "command", many: "commands" },
    reads: { one: "read", many: "reads" },
    edits: { one: "edit", many: "edits" },
    searches: { one: "search", many: "searches" },
    thoughts: { one: "thought", many: "thoughts" },
    files: { one: "file", many: "files" },
    tools: { one: "tool", many: "tools" },
  },
  ru: {
    commands: { one: "команда", few: "команды", many: "команд" },
    reads: { one: "чтение", few: "чтения", many: "чтений" },
    edits: { one: "изменение", few: "изменения", many: "изменений" },
    searches: { one: "поиск", few: "поиска", many: "поисков" },
    thoughts: { one: "рассуждение", few: "рассуждения", many: "рассуждений" },
    files: { one: "файл", few: "файла", many: "файлов" },
    tools: { one: "инструмент", few: "инструмента", many: "инструментов" },
  },
};

function pluralForm(language: Language, count: number, forms: Forms): string {
  if (language !== "ru") return count === 1 ? forms.one : forms.many;
  const mod10 = count % 10;
  const mod100 = count % 100;
  if (mod10 === 1 && mod100 !== 11) return forms.one;
  if (mod10 >= 2 && mod10 <= 4 && (mod100 < 12 || mod100 > 14)) return forms.few ?? forms.many;
  return forms.many;
}

const SUMMARY_ORDER: Category[] = ["commands", "reads", "edits", "searches", "thoughts", "files", "tools"];

/** "15 commands, 16 edits, 18 thoughts" — only non-zero categories. */
export function formatActivitySummary(language: Language, counts: ActivityCounts): string {
  const parts: string[] = [];
  for (const category of SUMMARY_ORDER) {
    const count = counts[category];
    if (!count) continue;
    parts.push(`${count} ${pluralForm(language, count, LABELS[language][category])}`);
  }
  return parts.join(", ");
}

// ---------------------------------------------------------------------------------------------
// Dates and times
// ---------------------------------------------------------------------------------------------

function locale(language: Language): string {
  return language === "ru" ? "ru-RU" : "en-US";
}

function startOfLocalDay(timestamp: number): number {
  const date = new Date(timestamp);
  return new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime();
}

export function formatMessageTime(language: Language, timestamp?: number): string {
  if (timestamp === undefined || !Number.isFinite(timestamp)) return "";
  return new Intl.DateTimeFormat(locale(language), { hour: "2-digit", minute: "2-digit" }).format(timestamp);
}

export function formatActivityTime(language: Language, activity: { startedAt?: number; endedAt?: number }): string {
  const start = formatMessageTime(language, activity.startedAt);
  const end = formatMessageTime(language, activity.endedAt);
  if (!start) return "";
  if (!end || end === start) return start;
  return `${start}–${end}`;
}

/** Human-readable duration for the whole user task ("850 ms", "2.8 s", "1 m 12 s"). */
export function formatDurationMs(ms: number): string {
  if (!Number.isFinite(ms) || ms < 0) return "";
  if (ms < 1000) return `${Math.max(1, Math.round(ms))} ms`;
  const seconds = ms / 1000;
  if (seconds < 60) return `${seconds.toFixed(1)} s`;
  const minutes = Math.floor(seconds / 60);
  const rest = Math.round(seconds % 60);
  return `${minutes} m ${rest} s`;
}

export function formatDayLabel(language: Language, timestamp: number, now = Date.now()): string {
  const day = startOfLocalDay(timestamp);
  const today = startOfLocalDay(now);
  const dayMs = 24 * 60 * 60 * 1000;
  if (day === today) return language === "ru" ? "Сегодня" : "Today";
  if (day === today - dayMs) return language === "ru" ? "Вчера" : "Yesterday";
  return new Intl.DateTimeFormat(locale(language), { day: "numeric", month: "long", year: "numeric" }).format(timestamp);
}

function itemTimestamp(item: ChatV2FeedItem): number | undefined {
  if (item.kind === "activity") return item.startedAt;
  if (item.kind === "delegation") return item.part.createdAt;
  return item.message.createdAt;
}

/**
 * Split the feed into local-date sections (Today / Yesterday / date). Order is preserved; messages
 * without an OpenCode timestamp go into an unlabeled section instead of a fabricated date.
 */
export function buildV2Sections(messages: ChatV2Message[], language: Language, now = Date.now()): ChatV2Section[] {
  const sections: ChatV2Section[] = [];
  const byKey = new Map<string, ChatV2Section>();
  for (const item of buildV2Feed(messages)) {
    const timestamp = itemTimestamp(item);
    const key = timestamp === undefined ? "unknown" : String(startOfLocalDay(timestamp));
    let section = byKey.get(key);
    if (!section) {
      section = { key, label: timestamp === undefined ? undefined : formatDayLabel(language, timestamp, now), items: [] };
      byKey.set(key, section);
      sections.push(section);
    }
    section.items.push(item);
  }
  return sections;
}
