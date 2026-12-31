import { Fragment, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { CSSProperties, FormEvent, MouseEvent as ReactMouseEvent, PointerEvent as ReactPointerEvent, ReactNode } from "react";
import {
  ArrowDown,
  ArrowLeft,
  ArrowUp,
  Bell,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  ChevronsDownUp,
  Copy,
  EllipsisVertical,
  ExternalLink,
  FilePlus2,
  FileText,
  Folder,
  FolderInput,
  FolderOpen,
  FolderPlus,
  GitBranch,
  Info,
  KeyRound,
  LoaderCircle,
  Lock,
  Maximize2,
  MessageSquarePlus,
  MessageSquareText,
  Mic,
  Minimize2,
  MoreHorizontal,
  Pencil,
  Pin,
  Plus,
  RefreshCw,
  Save,
  ScrollText,
  Search,
  Send,
  Settings2,
  Shrink,
  Smartphone,
  Square,
  Star,
  Terminal,
  Trash2,
  TriangleAlert,
  X,
} from "lucide-react";
import type { AgentBackend, AppLogLine, AppState, ChatV2Snapshot, ChatV2TaskUsage, ChatV2Usage, EnvironmentCheck, FileEntry, ModelCatalogEntry, OpenCodeAuthInfo, Project, Session, TerminalOutput, V2RuntimeStatus } from "./types";
import { formatTokenCount, formatUsageBreakdown, formatUsageCost, formatUsageSummary, hasUsage, usageTotalTokens } from "./usage";
import { CHAT_COMMANDS, commandDescription, commandTitle, parseSlashCommand, resolveSlashCommand, slashCommandSuggestions, type ChatCommandDef } from "./chatCommands";
import type { SyncStatus } from "./types";
import { localizeError, localizeProbeDiagnostic, localizeUpdateStatus, translate, type Language, type TranslationKey } from "./i18n";
import { applyV2Event, compactReminderLevel, contextUsageLevel, mergeV2Snapshot, sessionWeight, v2Key as chatV2Key } from "./chatV2Store";
import { buildV2Sections, formatDurationMs } from "./chatV2Feed";
import { mergeSessionUpdatedAt, sortSessionsByActivity } from "./sessionOrder";
import { directoryCacheEntriesForProject, directoryCacheEntry, directoryCacheKey } from "./directoryCache";
import { findFileSearchMatches, stepFileSearchMatch } from "./fileSearch";
import { sortFileEntries } from "./fileSort";
import { V2ActivityBlock, V2BackgroundJobsCard, V2DelegationCard, V2FeedMessage, V2SessionUsageBadge, V2SubagentList, V2TaskUsageSummary } from "./chatV2View";
import type { MarkdownLocalMedia } from "./markdownParser";
import { ModelPicker, ModelVariantPicker } from "./modelPicker";
import { CodexSettings } from "./codexSettings";
import { GeminiSettings } from "./geminiSettings";
import {
  buildFormAnswer,
  formCustomDraftKey,
  formFieldTitle,
  formOptionLabel,
  isFormFieldActive,
  parseFormFields,
  type FormDraft,
} from "./formAnswer";
import QRCode from "qrcode";

type OpenFile = { path: string; content: string; editable: boolean; dirty: boolean };
type MediaKind = "image" | "video" | "audio";
type OpenMedia = { path: string; url: string; kind: MediaKind };
type SessionTab = { projectName: string; sessionId: string };
type ModelVariants = Record<string, string[]>;

function splitModelVariant(value: string): { model: string; variant?: string } {
  const slash = value.indexOf("/");
  const hash = value.indexOf("#", slash >= 0 ? slash + 1 : 0);
  if (hash < 0) return { model: value };
  const variant = value.slice(hash + 1);
  return { model: value.slice(0, hash), ...(variant ? { variant } : {}) };
}
const MEDIA_EXTENSIONS: Record<string, MediaKind> = {
  png: "image", jpg: "image", jpeg: "image", gif: "image", webp: "image", bmp: "image", svg: "image", avif: "image", ico: "image",
  mp4: "video", webm: "video", ogv: "video", mov: "video", m4v: "video", avi: "video",
  mp3: "audio", wav: "audio", ogg: "audio", m4a: "audio", aac: "audio", flac: "audio", opus: "audio",
};
function mediaKind(fileName: string): MediaKind | null {
  return MEDIA_EXTENSIONS[fileName.split(".").pop()?.toLowerCase() ?? ""] ?? null;
}
/** Containers Chromium cannot decode even when recognized as video; hand them to the OS player. */
const SYSTEM_PLAYER_EXTENSIONS = new Set(["avi"]);
function prefersSystemPlayer(filePath: string): boolean {
  const clean = filePath.split(/[?#]/)[0] ?? filePath;
  const ext = clean.split(".").pop()?.toLowerCase() ?? "";
  return SYSTEM_PLAYER_EXTENSIONS.has(ext);
}

function formatSessionBytes(bytes: number, language: Language): string {
  const unit = language === "ru" ? "МБ" : "MB";
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} ${unit}`;
  if (bytes >= 1024) return `${Math.max(1, Math.round(bytes / 1024))} ${language === "ru" ? "КБ" : "KB"}`;
  return `${bytes} ${language === "ru" ? "Б" : "B"}`;
}
type DeleteDialog =
  | { kind: "session"; sessionId: string; name: string }
  | { kind: "file"; path: string; name: string; directory: boolean };
const UNREAD_SESSIONS_STORAGE_KEY = "opencode-manager-unread-sessions";
const COLLAPSED_SESSION_GROUPS_STORAGE_KEY = "opencode-manager-collapsed-session-groups";
const FILES_PANEL_WIDTH_STORAGE_KEY = "opencode-manager-files-panel-width";
const SIDEBAR_PROJECTS_HEIGHT_STORAGE_KEY = "opencode-manager-sidebar-projects-height";
const SIDEBAR_PROJECTS_MIN_HEIGHT = 68;
const SIDEBAR_PROJECTS_DEFAULT_HEIGHT = 148;
const SESSION_TABS_STORAGE_KEY = "opencode-manager-session-tabs";
const CHAT_FULLSCREEN_STORAGE_KEY = "opencode-manager-chat-fullscreen";
const MAX_VISIBLE_SESSION_TABS = 5;
const FILES_PANEL_MIN_WIDTH = 240;
const FILES_PANEL_MIN_WORK_WIDTH = 360;

function loadSessionTabs(): SessionTab[] {
  try {
    const parsed: unknown = JSON.parse(window.localStorage.getItem(SESSION_TABS_STORAGE_KEY) ?? "[]");
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((item): item is SessionTab =>
      Boolean(item && typeof item === "object"
        && typeof (item as SessionTab).projectName === "string"
        && typeof (item as SessionTab).sessionId === "string")).slice(0, 50);
  } catch {
    return [];
  }
}

function loadCollapsedSessionGroups(): Set<string> {
  try {
    const parsed: unknown = JSON.parse(window.localStorage.getItem(COLLAPSED_SESSION_GROUPS_STORAGE_KEY) ?? "[]");
    return new Set(Array.isArray(parsed) ? parsed.filter((item): item is string => typeof item === "string") : []);
  } catch {
    return new Set();
  }
}

function maxFilesPanelWidth(viewportWidth: number): number {
  const sidebarWidth = viewportWidth <= 1100 ? 200 : 220;
  return Math.max(FILES_PANEL_MIN_WIDTH, viewportWidth - sidebarWidth - FILES_PANEL_MIN_WORK_WIDTH);
}

function loadFilesPanelWidth(): number {
  try {
    const stored = Number(window.localStorage.getItem(FILES_PANEL_WIDTH_STORAGE_KEY));
    if (Number.isFinite(stored) && stored >= FILES_PANEL_MIN_WIDTH) return Math.round(stored);
  } catch {
    /* fall back to the default width */
  }
  return FILES_PANEL_MIN_WIDTH;
}

function loadProjectsListHeight(): number {
  try {
    const stored = Number(window.localStorage.getItem(SIDEBAR_PROJECTS_HEIGHT_STORAGE_KEY));
    if (Number.isFinite(stored) && stored >= SIDEBAR_PROJECTS_MIN_HEIGHT) return Math.round(stored);
  } catch {
    /* fall back to the default height */
  }
  return SIDEBAR_PROJECTS_DEFAULT_HEIGHT;
}

function activeSession(project: Project | null) {
  return project?.sessions.find((session) => session.id === project.activeSessionId) ?? null;
}

/**
 * Read an image from the OS clipboard through Chromium (`navigator.clipboard.read()`), which
 * decodes browser "Copy image" formats reliably. Must be called from a user gesture; returns
 * null when the clipboard has no image (files/text are handled by the main process).
 */
async function readClipboardImage(): Promise<{ bytes: Uint8Array; mime: string } | null> {
  if (typeof navigator === "undefined" || !navigator.clipboard?.read) return null;
  const items = await navigator.clipboard.read();
  for (const item of items) {
    const type = item.types.find((candidate) => candidate.startsWith("image/"));
    if (!type) continue;
    const blob = await item.getType(type);
    if (!blob || typeof blob.arrayBuffer !== "function") continue;
    const bytes = new Uint8Array(await blob.arrayBuffer());
    if (bytes.byteLength) return { bytes, mime: type };
  }
  return null;
}

function sessionReadKey(projectName: string, sessionId: string) {
  return JSON.stringify([projectName, sessionId]);
}

function loadUnreadSessions(): Set<string> {
  try {
    const stored: unknown = JSON.parse(window.localStorage.getItem(UNREAD_SESSIONS_STORAGE_KEY) ?? "[]");
    return new Set(Array.isArray(stored) ? stored.filter((key): key is string => typeof key === "string") : []);
  } catch {
    return new Set();
  }
}

function formatProjectCount(count: number, language: Language) {
  if (language === "en") return `${count} ${count === 1 ? "project" : "projects"}`;
  const tens = count % 100;
  const units = count % 10;
  const word = tens >= 11 && tens <= 14 ? "проектов"
    : units === 1 ? "проект"
      : units >= 2 && units <= 4 ? "проекта"
        : "проектов";
  return `${count} ${word}`;
}

export default function App() {
  const [state, setState] = useState<AppState | null>(null);
  const [language, setLanguage] = useState<Language>(() => {
    const saved = window.localStorage.getItem("opencode-manager-language");
    if (saved === "en" || saved === "ru") return saved;
    return window.navigator.language.toLowerCase().startsWith("ru") ? "ru" : "en";
  });
  const [selectedProject, setSelectedProject] = useState<string | null>(null);
  const [renderMarkdown, setRenderMarkdown] = useState(() => {
    const saved = window.localStorage.getItem("opencode-manager-render-markdown");
    return saved !== "0";
  });
  const [sandbox, setSandbox] = useState(false);
  const [filesPanelWidth, setFilesPanelWidth] = useState(loadFilesPanelWidth);
  const [projectListHeight, setProjectListHeight] = useState(loadProjectsListHeight);
  const [sidebarResizing, setSidebarResizing] = useState(false);
  const sidebarRef = useRef<HTMLElement>(null);
  const [viewportWidth, setViewportWidth] = useState(() => window.innerWidth);
  const [filesPanelResizing, setFilesPanelResizing] = useState(false);
  const [models, setModels] = useState<string[]>([]);
  const [modelsLoading, setModelsLoading] = useState(false);
  const [modelVariants, setModelVariants] = useState<ModelVariants>({});
  const [modelDefaultVariants, setModelDefaultVariants] = useState<Record<string, string>>({});
  const [modelEntries, setModelEntries] = useState<Record<string, ModelCatalogEntry>>({});
  const [floatingPanelPos, setFloatingPanelPos] = useState<{ x: number; y: number } | null>(null);
  const [floatingPanelDragging, setFloatingPanelDragging] = useState(false);
  const floatingPanelRef = useRef<HTMLElement | null>(null);
  const [modelsRefresh, setModelsRefresh] = useState(0);
  const [environment, setEnvironment] = useState<EnvironmentCheck | null>(null);
  const [status, setStatus] = useState("");
  const [error, setError] = useState("");
  const [draft, setDraft] = useState("");
  const [view, setView] = useState<"chat" | "terminal">("chat");
  const [v2Snapshots, setV2Snapshots] = useState<Record<string, import("./types").ChatV2Snapshot>>({});
  const v2SnapshotsRef = useRef(v2Snapshots);
  const v2SnapshotFetchedAt = useRef<Record<string, number>>({});
  const v2SnapshotModes = useRef<Record<string, string>>({});
  const [v2Runtime, setV2Runtime] = useState<Record<string, V2RuntimeStatus>>({});
  const [v2Busy, setV2Busy] = useState(false);
  const [v2Loading, setV2Loading] = useState(false);
  const [loadingOlderHistory, setLoadingOlderHistory] = useState(false);
  const [v2SlowLoading, setV2SlowLoading] = useState(false);
  const [v2Error, setV2Error] = useState("");
  const [v2QuestionDrafts, setV2QuestionDrafts] = useState<Record<string, FormDraft>>({});
  const [v2QuestionErrors, setV2QuestionErrors] = useState<Record<string, string>>({});
  const [expandedV2Activities, setExpandedV2Activities] = useState<Set<string>>(new Set());
  const [showScrollToBottom, setShowScrollToBottom] = useState(false);
  const [modelPickerOpen, setModelPickerOpen] = useState(0);
  const [authDialog, setAuthDialog] = useState(false);
  const [authInfo, setAuthInfo] = useState<OpenCodeAuthInfo | null>(null);
  const [authLoading, setAuthLoading] = useState(false);
  const [terminalCommand, setTerminalCommand] = useState("");
  const [terminalEntries, setTerminalEntries] = useState<Record<string, TerminalOutput[]>>({});
  const [terminalRuns, setTerminalRuns] = useState<Record<string, string>>({});
  const [nameDialog, setNameDialog] = useState<"project" | "file" | "folder" | null>(null);
  const [nameDraft, setNameDraft] = useState("");
  const [fileParentDirectory, setFileParentDirectory] = useState("");
  const [deleteDialog, setDeleteDialog] = useState<DeleteDialog | null>(null);
  const [openFile, setOpenFile] = useState<OpenFile | null>(null);
  const [openMedia, setOpenMedia] = useState<OpenMedia | null>(null);
  const [mediaPreviewFailed, setMediaPreviewFailed] = useState(false);
  const [fileSearchOpen, setFileSearchOpen] = useState(false);
  const [fileSearchQuery, setFileSearchQuery] = useState("");
  const [fileSearchIndex, setFileSearchIndex] = useState(0);
  const [expandedFiles, setExpandedFiles] = useState(true);
  const [expandedDirectories, setExpandedDirectories] = useState<Record<string, boolean>>({});
  const [directoryEntries, setDirectoryEntries] = useState<Record<string, FileEntry[]>>({});
  const [loadingDirectories, setLoadingDirectories] = useState<Record<string, boolean>>({});
  const [fileContext, setFileContext] = useState<{ x: number; y: number; entry: FileEntry | null; directory: string } | null>(null);
  const [fileClipboard, setFileClipboard] = useState<{ mode: "copy" | "cut"; project: string; path: string } | null>(null);
  const [fileRename, setFileRename] = useState<{ path: string; name: string; directory: boolean } | null>(null);
  const [fileRenameDraft, setFileRenameDraft] = useState("");
  const [pendingPromptPermission, setPendingPromptPermission] = useState<SyncStatus["devices"][number] | null>(null);
  const [unreadSessions, setUnreadSessions] = useState<Set<string>>(loadUnreadSessions);
  const [collapsedSessionGroups, setCollapsedSessionGroups] = useState<Set<string>>(loadCollapsedSessionGroups);
  const [sessionGroupDialog, setSessionGroupDialog] = useState<
    | { kind: "session"; sessionId: string; title: string; name: string }
    | { kind: "group"; oldName: string; name: string }
    | null
  >(null);
  const [sessionCreateDialog, setSessionCreateDialog] = useState<
    | { kind: "continue"; source: Session; name: string }
    | { kind: "group"; group: string; name: string }
    | null
  >(null);
  const [sessionMenu, setSessionMenu] = useState<
    | { kind: "session"; sessionId: string; x: number; y: number }
    | { kind: "group"; name: string; x: number; y: number }
    | null
  >(null);
  const [renameDialog, setRenameDialog] = useState<{ sessionId: string; name: string } | null>(null);
  const [contractorDialog, setContractorDialog] = useState<{
    codexSessionId: string;
    title: string;
    selectedId: string;
    model: string;
  } | null>(null);
  const [contractorCatalog, setContractorCatalog] = useState<ModelCatalogEntry[]>([]);
  const [contractorCatalogLoading, setContractorCatalogLoading] = useState(false);
  const contractorCatalogRequest = useRef(0);
  const readStateInitialized = useRef(false);
  const [updateBusy, setUpdateBusy] = useState(false);
  const [updateReady, setUpdateReady] = useState(false);
  const [syncDialog, setSyncDialog] = useState(false);
  const [syncInfo, setSyncInfo] = useState<SyncStatus | null>(null);
  const [syncAddress, setSyncAddress] = useState("");
  const [syncQr, setSyncQr] = useState("");
  const [syncClock, setSyncClock] = useState(Date.now());
  const [syncTestMessage, setSyncTestMessage] = useState<string | null>(null);
  const [sbxInfo, setSbxInfo] = useState<{ name: string; output: string; error?: string } | null>(null);
  const [sbxInfoLoading, setSbxInfoLoading] = useState(false);
  const [sbxDetailsOpen, setSbxDetailsOpen] = useState(false);
  const [logsOpen, setLogsOpen] = useState(false);
  const [keepAliveDialog, setKeepAliveDialog] = useState(false);
  const [compactDialog, setCompactDialog] = useState<{
    projectName: string;
    sessionId: string;
    sandbox: boolean;
    level: "normal" | "warning" | "urgent";
    used: number;
    percent: number;
  } | null>(null);
  const [compactingSession, setCompactingSession] = useState<string | null>(null);
  const [deletingSessions, setDeletingSessions] = useState<Set<string>>(new Set());
  const [sendingDraft, setSendingDraft] = useState<{ key: string; text: string } | null>(null);
  const [commandOutputs, setCommandOutputs] = useState<Record<string, Array<{ id: string; title: string; text: string; createdAt: number }>>>({});
  const [slashMenuIndex, setSlashMenuIndex] = useState(0);
  const [slashMenuDismissed, setSlashMenuDismissed] = useState(false);
  const [logLines, setLogLines] = useState<AppLogLine[]>([]);
  const [logFilter, setLogFilter] = useState("");
  const [logFollow, setLogFollow] = useState(true);
  const [logNotice, setLogNotice] = useState("");
  const logsScroll = useRef<HTMLDivElement>(null);
  const [sandboxLimitsOpen, setSandboxLimitsOpen] = useState(false);
  const [sandboxMemoryDraft, setSandboxMemoryDraft] = useState("");
  const [sandboxCpusDraft, setSandboxCpusDraft] = useState("0");
  const [historySettingsOpen, setHistorySettingsOpen] = useState(false);
  const [historyInitialDraft, setHistoryInitialDraft] = useState("20");
  const [historyOlderDraft, setHistoryOlderDraft] = useState("100");
  const [toolbarMenuOpen, setToolbarMenuOpen] = useState(false);
  const toolbarMenuRef = useRef<HTMLDivElement>(null);
  const [tabMenuOpen, setTabMenuOpen] = useState(false);
  const tabMenuRef = useRef<HTMLDivElement>(null);
  const [sessionTabs, setSessionTabs] = useState<SessionTab[]>(loadSessionTabs);
  const [chatFullscreen, setChatFullscreen] = useState(() => {
    try {
      return window.localStorage.getItem(CHAT_FULLSCREEN_STORAGE_KEY) === "1";
    } catch {
      return false;
    }
  });
  const [recreateSbxOpen, setRecreateSbxOpen] = useState(false);
  const [recreateMemoryDraft, setRecreateMemoryDraft] = useState("");
  const [recreateCpusDraft, setRecreateCpusDraft] = useState("0");
  const [recreatingSbx, setRecreatingSbx] = useState(false);
  const directoryEntriesRef = useRef(directoryEntries);
  useEffect(() => { directoryEntriesRef.current = directoryEntries; }, [directoryEntries]);
  useEffect(() => { v2SnapshotsRef.current = v2Snapshots; }, [v2Snapshots]);
  const chatScroll = useRef<HTMLDivElement>(null);
  const stickToChatBottom = useRef(true);
  const chatScrollAnimation = useRef<number | null>(null);
  const textarea = useRef<HTMLTextAreaElement>(null);
  const [composerHeight, setComposerHeight] = useState(56);
  const composerResize = useRef<{ startY: number; startHeight: number } | null>(null);
  const terminalInput = useRef<HTMLInputElement>(null);
  const terminalScroll = useRef<HTMLDivElement>(null);
  const fileEditor = useRef<HTMLTextAreaElement>(null);
  const fileEditorMirror = useRef<HTMLDivElement>(null);
  const fileEditorMirrorContent = useRef<HTMLPreElement>(null);
  const fileSearchInput = useRef<HTMLInputElement>(null);
  const activeFileSearchMark = useRef<HTMLElement | null>(null);
  const fileRenameInput = useRef<HTMLInputElement>(null);
  const project = state?.projects.find((item) => item.name === selectedProject) ?? null;
  const session = activeSession(project);
  const activeBackend: AgentBackend = session?.backend === "codex" ? "codex"
    : session?.backend === "gemini" ? "gemini"
      : session ? "opencode"
        : project?.backend === "codex" ? "codex"
          : project?.backend === "gemini" ? "gemini"
            : "opencode";
  const v2Key = project && session ? `${project.name}::${session.id}` : "";
  const validSessionTabs = useMemo(() => {
    if (!state) return [];
    return sessionTabs.filter((tab) =>
      state.projects.some((item) =>
        item.name === tab.projectName && item.sessions.some((entry) => entry.id === tab.sessionId)));
  }, [sessionTabs, state]);
  const visibleSessionTabs = useMemo(() => {
    if (validSessionTabs.length <= MAX_VISIBLE_SESSION_TABS) return validSessionTabs;
    const activeIndex = validSessionTabs.findIndex((tab) => tab.projectName === project?.name && tab.sessionId === session?.id);
    if (activeIndex < 0 || activeIndex < MAX_VISIBLE_SESSION_TABS) {
      return validSessionTabs.slice(0, MAX_VISIBLE_SESSION_TABS);
    }
    return [...validSessionTabs.slice(0, MAX_VISIBLE_SESSION_TABS - 1), validSessionTabs[activeIndex]!];
  }, [validSessionTabs, project?.name, session?.id]);
  const hiddenSessionTabs = useMemo(
    () => validSessionTabs.filter((tab) => !visibleSessionTabs.some((visible) =>
      visible.projectName === tab.projectName && visible.sessionId === tab.sessionId)),
    [validSessionTabs, visibleSessionTabs],
  );
  const activeSessionInTabs = Boolean(project && session &&
    validSessionTabs.some((tab) => tab.projectName === project.name && tab.sessionId === session.id));
  const addSessionTab = useCallback((projectName: string, sessionId: string) => {
    if (!projectName || !sessionId) return;
    setSessionTabs((current) => current.some((tab) => tab.projectName === projectName && tab.sessionId === sessionId)
      ? current
      : [...current, { projectName, sessionId }]);
  }, []);
  const closeSessionTab = useCallback((projectName: string, sessionId: string) => {
    setSessionTabs((current) => current.filter((tab) => !(tab.projectName === projectName && tab.sessionId === sessionId)));
  }, []);
  const v2Snapshot = v2Key ? v2Snapshots[v2Key] : undefined;
  const v2SessionState = v2Snapshot?.state;
  const sendingBubble = sendingDraft && sendingDraft.key === v2Key
    && !(v2Snapshot?.messages ?? []).some((message) => message.role === "user" && message.parts.some((part) => part.text === sendingDraft.text))
    ? sendingDraft.text
    : null;
  const v2Sections = useMemo(() => buildV2Sections(v2Snapshot?.messages ?? [], language), [v2Snapshot?.messages, language]);
  const v2TaskFooters = useMemo(() => {
    const footers = new Map<string, ChatV2TaskUsage>();
    const tasks = (v2SessionState?.tasks ?? []).filter((task) => hasUsage(task.total));
    if (!tasks.length) return footers;
    const taskByUserMessage = new Map(tasks.map((task) => [task.id, task]));
    let pendingTask: ChatV2TaskUsage | undefined;
    let lastItemKey: string | undefined;
    for (const section of v2Sections) {
      for (const item of section.items) {
        const itemKey = `${section.key}::${item.key}`;
        if (item.kind === "message" && item.message.role === "user") {
          const nextTask = taskByUserMessage.get(item.message.id);
          if (pendingTask && lastItemKey) footers.set(lastItemKey, pendingTask);
          pendingTask = nextTask;
          lastItemKey = undefined;
          continue;
        }
        if (pendingTask) lastItemKey = itemKey;
      }
    }
    if (pendingTask && lastItemKey) footers.set(lastItemKey, pendingTask);
    return footers;
  }, [v2Sections, v2SessionState?.tasks]);
  const slashMatches = useMemo(
    () => (project && session && !slashMenuDismissed ? slashCommandSuggestions(draft) : []),
    [draft, project, session, slashMenuDismissed],
  );
  useEffect(() => {
    setSlashMenuIndex(0);
  }, [draft]);
  const v2HasErrorPart = useMemo(() => (v2Snapshot?.messages ?? []).some((message) => message.parts.some((part) => part.kind === "error")), [v2Snapshot?.messages]);
  const sessionWeightInfo = useMemo(() => sessionWeight(v2Snapshot?.messages ?? []), [v2Snapshot?.messages]);
  const contextUsage = v2SessionState?.contextUsage;
  const contextPercent = contextUsage && contextUsage.limit > 0
    ? Math.max(0, Math.min(100, Math.round((contextUsage.used / contextUsage.limit) * 100)))
    : undefined;
  const contextLevel = contextPercent === undefined ? undefined : contextUsageLevel(contextPercent);
  const sortedProjects = useMemo(
    () => [...(state?.projects ?? [])].sort((left, right) => Number(Boolean(right.favorite)) - Number(Boolean(left.favorite))),
    [state?.projects],
  );
  const sessionGroups = useMemo(() => {
    const sorted = sortSessionsByActivity(project?.sessions ?? []);
    const grouped = new Map<string, Session[]>();
    const ungrouped: Session[] = [];
    for (const item of sorted) {
      const group = item.group?.trim();
      if (!group) {
        ungrouped.push(item);
        continue;
      }
      const list = grouped.get(group) ?? [];
      list.push(item);
      grouped.set(group, list);
    }
    return {
      groups: [...grouped.entries()].map(([name, sessions]) => ({ name, sessions })),
      ungrouped,
    };
  }, [project?.sessions]);
  const keepAliveProjects = useMemo(
    () => (state?.projects ?? []).filter((item) => item.keepSandboxAlive === true),
    [state?.projects],
  );
  const mediaPhotos = useMemo(() => {
    if (!openMedia || openMedia.kind !== "image" || !project) return [];
    const slash = openMedia.path.lastIndexOf("/");
    const directory = slash >= 0 ? openMedia.path.slice(0, slash) : "";
    const source = directory
      ? directoryEntries[directoryCacheKey(project.name, directory)]
      : project.files;
    const photos = (source ?? []).filter((entry) => !entry.directory && mediaKind(entry.name) === "image");
    if (photos.some((entry) => entry.path === openMedia.path)) return photos;
    const fallbackName = slash >= 0 ? openMedia.path.slice(slash + 1) : openMedia.path;
    return [{ name: fallbackName, path: openMedia.path, directory: false }, ...photos];
  }, [openMedia, directoryEntries, project]);
  const mediaPhotoIndex = openMedia?.kind === "image"
    ? mediaPhotos.findIndex((entry) => entry.path === openMedia.path)
    : -1;
  const toggleV2Activity = useCallback((key: string) => {
    setExpandedV2Activities((current) => {
      const next = new Set(current);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  }, []);
  const isV2ActivityOpen = useCallback((key: string) => expandedV2Activities.has(key), [expandedV2Activities]);
  // OpenCode runs subagents in background child sessions: the parent execution can already be
  // `completed` while the child keeps working and spending tokens.
  const activeBackgroundJobs = (v2SessionState?.backgroundJobs ?? []).filter((job) => job.status === "running");
  const hasRunningBackgroundJobs = activeBackgroundJobs.length > 0;
  const hasRunningSubagents = Boolean(v2SessionState?.subagents?.some((subagent) => subagent.status === "running" || subagent.status === "waiting"));
  // A run is "active" while the prompt request itself is in flight or OpenCode reports progress.
  const v2RunActive = v2Busy || hasRunningSubagents || hasRunningBackgroundJobs || v2SessionState?.status === "running" || v2SessionState?.status === "starting" || v2SessionState?.status === "waiting";
  const backendLocked = !session || v2Loading || !v2Snapshot || (v2Snapshot.messages?.length ?? 0) > 0 || v2RunActive;
  const t = useCallback((key: TranslationKey, values?: Record<string, string | number>) => translate(language, key, values), [language]);
  const compactSessionKey = project && session ? `${project.name}::${session.id}` : "";
  const compactStatusRunning = useMemo(() => (v2Snapshot?.messages ?? []).some((message) =>
    message.parts.some((part) => part.kind === "status" && part.status === "running" && /^Compacting/.test(part.text ?? ""))), [v2Snapshot?.messages]);
  const compactingCurrent = Boolean((compactingSession && compactingSession === compactSessionKey) || compactStatusRunning);
  const compactAwaitingInput = Boolean(v2SessionState?.pendingPermissions?.length || v2SessionState?.pendingQuestions?.length || v2SessionState?.status === "needs-input");
  const compactBlocked = v2RunActive || compactAwaitingInput;
  const compactReminder = compactReminderLevel(contextUsage);
  const compactTokensText = formatTokenCount(contextUsage?.used ?? 0);
  const compactPercentText = contextPercent ?? 0;
  const compactLevelHint = compactReminder
    ? t(compactReminder === "urgent" ? "compactContextUrgentHint" : "compactContextWarningHint", { tokens: compactTokensText, percent: compactPercentText })
    : t("compactContextHint", { tokens: compactTokensText, percent: compactPercentText });
  const compactButtonTitle = compactingCurrent
    ? t("compactContextInProgress")
    : compactBlocked
      ? `${t("compactContextBlockedHint")}${compactReminder ? ` ${compactLevelHint}` : ""}`
      : compactLevelHint;
  const contextTitle = contextPercent === undefined
    ? undefined
    : `${t("contextUsageHint", { percent: contextPercent })}${(contextUsage?.compactionCount ?? 0) > 0
      ? ` ${t("contextCompactedHint", { count: contextUsage?.compactionCount ?? 0 })}`
      : ""}`;
  const effectiveFilesPanelWidth = Math.min(filesPanelWidth, maxFilesPanelWidth(viewportWidth));
  const startFilesPanelResize = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (event.button !== 0) return;
    event.preventDefault();
    const startX = event.clientX;
    const startWidth = effectiveFilesPanelWidth;
    setFilesPanelResizing(true);
    const handleMove = (moveEvent: PointerEvent) => {
      const nextWidth = Math.min(
        maxFilesPanelWidth(window.innerWidth),
        Math.max(FILES_PANEL_MIN_WIDTH, Math.round(startWidth + moveEvent.clientX - startX)),
      );
      setFilesPanelWidth(nextWidth);
    };
    const handleEnd = () => {
      setFilesPanelResizing(false);
      window.removeEventListener("pointermove", handleMove);
      window.removeEventListener("pointerup", handleEnd);
      window.removeEventListener("pointercancel", handleEnd);
    };
    window.addEventListener("pointermove", handleMove);
    window.addEventListener("pointerup", handleEnd);
    window.addEventListener("pointercancel", handleEnd);
  };
  const startSidebarResize = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (event.button !== 0) return;
    event.preventDefault();
    const startY = event.clientY;
    const startHeight = projectListHeight;
    setSidebarResizing(true);
    const handleMove = (moveEvent: PointerEvent) => {
      const sidebarHeight = sidebarRef.current?.clientHeight ?? window.innerHeight;
      const maxHeight = Math.max(SIDEBAR_PROJECTS_MIN_HEIGHT, sidebarHeight - 230);
      setProjectListHeight(Math.min(maxHeight, Math.max(SIDEBAR_PROJECTS_MIN_HEIGHT, Math.round(startHeight + moveEvent.clientY - startY))));
    };
    const handleEnd = () => {
      setSidebarResizing(false);
      window.removeEventListener("pointermove", handleMove);
      window.removeEventListener("pointerup", handleEnd);
      window.removeEventListener("pointercancel", handleEnd);
    };
    window.addEventListener("pointermove", handleMove);
    window.addEventListener("pointerup", handleEnd);
    window.addEventListener("pointercancel", handleEnd);
  };
  const startFloatingPanelDrag = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (event.button !== 0) return;
    const target = event.target as HTMLElement | null;
    if (target?.closest("button, input, select, textarea, a")) return;
    const panel = floatingPanelRef.current;
    if (!panel) return;
    event.preventDefault();
    const rect = panel.getBoundingClientRect();
    const startX = event.clientX;
    const startY = event.clientY;
    setFloatingPanelDragging(true);
    const handleMove = (moveEvent: PointerEvent) => {
      const maxX = Math.max(0, window.innerWidth - rect.width);
      const maxY = Math.max(0, window.innerHeight - rect.height);
      setFloatingPanelPos({
        x: Math.min(maxX, Math.max(0, Math.round(rect.left + moveEvent.clientX - startX))),
        y: Math.min(maxY, Math.max(0, Math.round(rect.top + moveEvent.clientY - startY))),
      });
    };
    const handleEnd = () => {
      setFloatingPanelDragging(false);
      window.removeEventListener("pointermove", handleMove);
      window.removeEventListener("pointerup", handleEnd);
      window.removeEventListener("pointercancel", handleEnd);
    };
    window.addEventListener("pointermove", handleMove);
    window.addEventListener("pointerup", handleEnd);
    window.addEventListener("pointercancel", handleEnd);
  };
  const fileSearchMatches = useMemo(
    () => openFile?.editable ? findFileSearchMatches(openFile.content, fileSearchQuery) : [],
    [openFile?.editable, openFile?.content, fileSearchQuery],
  );
  const activeFileSearchIndex = fileSearchMatches.length ? Math.min(fileSearchIndex, fileSearchMatches.length - 1) : 0;

  const syncFileEditorMirror = useCallback(() => {
    const editor = fileEditor.current;
    const mirror = fileEditorMirror.current;
    const mirrorContent = fileEditorMirrorContent.current;
    if (!editor || !mirror || !mirrorContent) return;
    mirror.style.width = `${editor.clientWidth}px`;
    mirrorContent.style.transform = `translate(${-editor.scrollLeft}px, ${-editor.scrollTop}px)`;
  }, []);

  const focusFileSearch = useCallback(() => {
    setFileSearchOpen(true);
    window.requestAnimationFrame(() => {
      fileSearchInput.current?.focus();
      fileSearchInput.current?.select();
    });
  }, []);

  const closeFileSearch = useCallback(() => {
    setFileSearchOpen(false);
    setFileSearchQuery("");
    setFileSearchIndex(0);
    window.requestAnimationFrame(() => fileEditor.current?.focus());
  }, []);

  const stepFileSearch = useCallback((delta: number) => {
    setFileSearchIndex((current) => stepFileSearchMatch(
      Math.min(current, Math.max(fileSearchMatches.length - 1, 0)),
      delta,
      fileSearchMatches.length,
    ));
  }, [fileSearchMatches.length]);

  useEffect(() => {
    setFileSearchOpen(false);
    setFileSearchQuery("");
    setFileSearchIndex(0);
  }, [openFile?.path]);

  useEffect(() => {
    setFileSearchIndex(0);
  }, [fileSearchQuery]);

  useEffect(() => {
    if (!openFile?.editable) return;
    const editor = fileEditor.current;
    if (!editor) return;
    syncFileEditorMirror();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(() => syncFileEditorMirror());
    observer.observe(editor);
    return () => observer.disconnect();
  }, [openFile?.editable, openFile?.path, syncFileEditorMirror]);

  useEffect(() => {
    syncFileEditorMirror();
  }, [openFile?.content, openFile?.editable, syncFileEditorMirror]);

  useEffect(() => {
    if (!fileSearchOpen || !openFile?.editable || !fileSearchQuery) return;
    const editor = fileEditor.current;
    const mark = activeFileSearchMark.current;
    if (!editor || !mark) return;
    const top = mark.offsetTop;
    const bottom = top + mark.offsetHeight;
    const padding = 22;
    if (top < editor.scrollTop + padding) {
      editor.scrollTop = Math.max(0, top - padding - 10);
    } else if (bottom > editor.scrollTop + editor.clientHeight - padding) {
      editor.scrollTop = Math.max(0, bottom - editor.clientHeight + padding + 10);
    }
    syncFileEditorMirror();
  }, [fileSearchOpen, fileSearchQuery, activeFileSearchIndex, fileSearchMatches, openFile?.content, openFile?.editable, openFile?.path, syncFileEditorMirror]);

  useEffect(() => {
    if (!fileSearchOpen) return;
    const frame = window.requestAnimationFrame(() => {
      fileSearchInput.current?.focus();
      fileSearchInput.current?.select();
    });
    return () => window.cancelAnimationFrame(frame);
  }, [fileSearchOpen]);

  useEffect(() => {
    if (!project || !session) return;
    const key = chatV2Key(project.name, session.id);
    const mode = sandbox ? "sandbox" : "local";
    // Switching back to an already loaded session is instant; live SSE events keep the store
    // fresh, so there is no reason to re-fetch the whole history on every click.
    if (v2SnapshotsRef.current[key] && v2SnapshotModes.current[key] === mode) {
      setV2Loading(false);
      setV2SlowLoading(false);
      setV2Error("");
      return;
    }
    let cancelled = false;
    setV2Loading(true);
    setV2SlowLoading(false);
    setV2Error("");
    // Long histories are legitimate. Never abort the request by a UI timer; just tell the user
    // that it is taking longer than usual.
    const slowTimer = window.setTimeout(() => {
      if (!cancelled) setV2SlowLoading(true);
    }, 20_000);
    void window.opencode.v2GetSnapshot(project.name, session.id, sandbox)
      .then((snap) => {
        if (cancelled) return;
        v2SnapshotModes.current[key] = mode;
        v2SnapshotFetchedAt.current[key] = Date.now();
        setV2Snapshots((cur) => ({ ...cur, [key]: mergeV2Snapshot(cur[key], snap) }));
      })
      .catch((reason: unknown) => { if (!cancelled) setV2Error(localizeError(reason instanceof Error ? reason.message : String(reason), language)); })
      .finally(() => {
        window.clearTimeout(slowTimer);
        if (!cancelled) {
          setV2SlowLoading(false);
          setV2Loading(false);
        }
      });
    return () => { cancelled = true; window.clearTimeout(slowTimer); };
  }, [project?.name, session?.id, sandbox, language, activeBackend]);

  // Returning to the window re-reads the visible session's snapshot (throttled): a desktop that
  // missed live events while hidden/offline then catches up instead of staying frozen at the
  // history it loaded at startup.
  useEffect(() => {
    const key = project && session ? chatV2Key(project.name, session.id) : "";
    if (!key || !project || !session) return;
    const runtimeKey = `${project.name}::${sandbox ? "sandbox" : "local"}`;
    const refresh = () => {
      if (document.visibilityState !== "visible") return;
      // Background focus refresh must not cold-start a sandbox/server that already stopped
      // (e.g. after a crash or idle stop); opening the session or sending a prompt can wake it.
      const runtimeState = v2Runtime[runtimeKey]?.state;
      if (runtimeState && runtimeState !== "running") return;
      const now = Date.now();
      if (now - (v2SnapshotFetchedAt.current[key] ?? 0) < 10_000) return;
      v2SnapshotFetchedAt.current[key] = now;
      const mode = sandbox ? "sandbox" : "local";
      void window.opencode.v2GetSnapshot(project.name, session.id, sandbox)
        .then((snap) => {
          v2SnapshotModes.current[key] = mode;
          setV2Snapshots((cur) => ({ ...cur, [key]: mergeV2Snapshot(cur[key], snap) }));
        })
        .catch(() => undefined);
    };
    window.addEventListener("focus", refresh);
    document.addEventListener("visibilitychange", refresh);
    return () => {
      window.removeEventListener("focus", refresh);
      document.removeEventListener("visibilitychange", refresh);
    };
  }, [project?.name, session?.id, sandbox, v2Runtime]);
  const diagnosticSuffix = (value?: string) => value ? `\n${localizeProbeDiagnostic(value, language)}` : "";
  const markSessionRead = useCallback((projectName: string, sessionId: string) => {
    const key = sessionReadKey(projectName, sessionId);
    void window.opencode.markSessionSeen(projectName, sessionId).catch(() => undefined);
    setUnreadSessions((current) => {
      if (!current.has(key)) return current;
      const next = new Set(current);
      next.delete(key);
      return next;
    });
  }, []);
  const markSessionUnread = useCallback((projectName: string, sessionId: string) => {
    const key = sessionReadKey(projectName, sessionId);
    setUnreadSessions((current) => {
      if (current.has(key)) return current;
      const next = new Set(current);
      next.add(key);
      return next;
    });
  }, []);

  useEffect(() => {
    if (!state || readStateInitialized.current) return;
    readStateInitialized.current = true;
    setUnreadSessions((current) => {
      const next = new Set<string>();
      for (const project of state.projects) {
        for (const session of project.sessions) {
          const key = sessionReadKey(project.name, session.id);
          if (session.seenAt === undefined ? current.has(key) : session.seenAt < session.updatedAt) next.add(key);
        }
      }
      return next;
    });
  }, [state]);

  useEffect(() => {
    const off = window.opencode.onSessionRead((payload) => {
      setUnreadSessions((current) => {
        const key = sessionReadKey(payload.projectName, payload.sessionId);
        if (!current.has(key)) return current;
        const next = new Set(current);
        next.delete(key);
        return next;
      });
    });
    return off;
  }, []);

  useEffect(() => {
    const off = window.opencode.onV2Runtime((status) => {
      setV2Runtime((current) => ({ ...current, [`${status.projectName}::${status.mode}`]: status }));
    });
    return off;
  }, []);

  // Live log panel: load the current tail when opened, then append pushed lines. Lines keep
  // arriving in batches, so the panel stays responsive even while a snapshot is logging heavily.
  useEffect(() => {
    if (!logsOpen) return;
    let cancelled = false;
    void window.opencode.getLogs(2_000)
      .then((lines) => { if (!cancelled) setLogLines(lines); })
      .catch(() => undefined);
    const off = window.opencode.onLogLines((incoming) => {
      if (!incoming.length) return;
      setLogLines((current) => {
        const next = [...current, ...incoming];
        return next.length > 3_000 ? next.slice(-3_000) : next;
      });
    });
    return () => { cancelled = true; off(); };
  }, [logsOpen]);

  const visibleLogs = useMemo(() => {
    if (!logFilter.trim()) return logLines;
    const needle = logFilter.trim().toLowerCase();
    return logLines.filter((line) => line.text.toLowerCase().includes(needle));
  }, [logLines, logFilter]);

  useEffect(() => {
    if (!logsOpen || !logFollow) return;
    const element = logsScroll.current;
    if (element) element.scrollTop = element.scrollHeight;
  }, [logsOpen, logFollow, visibleLogs]);

  useEffect(() => {
    const off = window.opencode.onV2Event((event: any) => {
      if (!event || !event.sessionId || !event.projectName) return;
      const key = `${event.projectName}::${event.sessionId}`;
      setV2Snapshots((current) => {
        const prev = current[key];
        const next = applyV2Event(prev, event);
        if (next === prev) return current;
        return { ...current, [key]: next };
      });
      const visible = selectedProject === event.projectName
        && session?.id === event.sessionId
        && view === "chat"
        && document.hasFocus();
      // A user message or a finished assistant run that arrives while the chat is not visible
      // is unread. Read state is shared with the phone through the host.
      if (!event.subagent && event.type === "message-upsert" && event.message?.role === "user") {
        if (visible) markSessionRead(event.projectName, event.sessionId);
        else markSessionUnread(event.projectName, event.sessionId);
      } else if (!event.subagent && event.type === "session" && event.notify !== false
        && ["completed", "failed", "cancelled"].includes(event.state?.status ?? "")
        && !event.state?.subagents?.some((subagent: { status: string }) => subagent.status === "running" || subagent.status === "waiting")
        && !event.state?.backgroundJobs?.some((job: { status: string }) => job.status === "running")) {
        if (visible) markSessionRead(event.projectName, event.sessionId);
        else markSessionUnread(event.projectName, event.sessionId);
      } else if (!event.subagent && (event.type === "question" || event.type === "permission")) {
        if (visible) markSessionRead(event.projectName, event.sessionId);
        else markSessionUnread(event.projectName, event.sessionId);
      }
      // Mirror session metadata (title/updatedAt) into the sidebar list.
      const title: string | undefined = event.subagent ? undefined : event.type === "snapshot" ? event.snapshot?.session?.title
        : event.type === "session" ? event.state?.title
          : undefined;
      const updatedAt: number | undefined = event.subagent ? undefined : event.type === "snapshot" ? event.snapshot?.session?.updatedAt
        : event.type === "session" ? event.state?.updatedAt
          : undefined;
      if ((title || updatedAt) && !event.subagent) {
        setState((cur) => {
          if (!cur) return cur;
          return { ...cur, projects: cur.projects.map((p) => p.name !== event.projectName ? p : ({
            ...p, sessions: p.sessions.map((s) => s.id !== event.sessionId ? s : ({ ...s, title: title || s.title, updatedAt: mergeSessionUpdatedAt(s.updatedAt, updatedAt) ?? s.updatedAt }))
          })) };
        });
      }
    });
    return off;
  }, [markSessionRead, markSessionUnread, selectedProject, session?.id, view]);

  const languageControl = (
    <div className="language-switch" role="group" aria-label={t("language")}>
      <button type="button" className={language === "en" ? "selected" : ""} onClick={() => setLanguage("en")}>EN</button>
      <button type="button" className={language === "ru" ? "selected" : ""} onClick={() => setLanguage("ru")}>RU</button>
    </div>
  );
  const syncButton = (
    <button className="icon-button sync-button" title={t("mobileSync")} onClick={() => void openSyncDialog()}>
      <Smartphone size={15} />
      <span>{t("mobileSync")}</span>
      {syncInfo?.enabled && <span className="sync-status-dot" />}
    </button>
  );

  useEffect(() => {
    window.localStorage.setItem("opencode-manager-language", language);
  }, [language]);

  useEffect(() => {
    window.localStorage.setItem("opencode-manager-render-markdown", renderMarkdown ? "1" : "0");
  }, [renderMarkdown]);

  useEffect(() => {
    window.localStorage.setItem(FILES_PANEL_WIDTH_STORAGE_KEY, String(filesPanelWidth));
  }, [filesPanelWidth]);

  useEffect(() => {
    try {
      window.localStorage.setItem(SIDEBAR_PROJECTS_HEIGHT_STORAGE_KEY, String(projectListHeight));
    } catch { /* storage unavailable */ }
  }, [projectListHeight]);

  useEffect(() => {
    try {
      window.localStorage.setItem(SESSION_TABS_STORAGE_KEY, JSON.stringify(sessionTabs));
    } catch { /* storage unavailable */ }
  }, [sessionTabs]);

  useEffect(() => {
    if (!state) return;
    setSessionTabs((current) => {
      const next = current.filter((tab) => state.projects.some((item) =>
        item.name === tab.projectName && item.sessions.some((entry) => entry.id === tab.sessionId)));
      return next.length === current.length ? current : next;
    });
  }, [state]);

  useEffect(() => {
    try {
      window.localStorage.setItem(CHAT_FULLSCREEN_STORAGE_KEY, chatFullscreen ? "1" : "0");
    } catch { /* storage unavailable */ }
  }, [chatFullscreen]);

  useEffect(() => {
    if (view !== "chat" && chatFullscreen) setChatFullscreen(false);
  }, [view, chatFullscreen]);

  useEffect(() => {
    const handleResize = () => setViewportWidth(window.innerWidth);
    window.addEventListener("resize", handleResize);
    return () => window.removeEventListener("resize", handleResize);
  }, []);

  useLayoutEffect(() => {
    if (!fileRename) return;
    const input = fileRenameInput.current;
    if (!input) return;
    input.focus();
    const dot = fileRename.name.lastIndexOf(".");
    const selectionEnd = !fileRename.directory && dot > 0 ? dot : fileRename.name.length;
    input.setSelectionRange(0, selectionEnd);
  }, [fileRename]);

  useEffect(() => {
    setMediaPreviewFailed(false);
  }, [openMedia?.url]);

  useEffect(() => {
    if (!openMedia || openMedia.kind !== "image" || !project || mediaPhotos.length < 2 || mediaPhotoIndex < 0) return;
    const handleKey = (event: KeyboardEvent) => {
      if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
      if (event.altKey || event.ctrlKey || event.metaKey) return;
      event.preventDefault();
      const delta = event.key === "ArrowRight" ? 1 : -1;
      const next = mediaPhotos[(mediaPhotoIndex + delta + mediaPhotos.length) % mediaPhotos.length];
      setOpenMedia({
        path: next.path,
        kind: "image",
        url: `ocfile://media?project=${encodeURIComponent(project.name)}&path=${encodeURIComponent(next.path)}`,
      });
    };
    window.addEventListener("keydown", handleKey);
    return () => window.removeEventListener("keydown", handleKey);
  }, [openMedia, mediaPhotos, mediaPhotoIndex, project]);

  useEffect(() => {
    window.localStorage.setItem(UNREAD_SESSIONS_STORAGE_KEY, JSON.stringify([...unreadSessions]));
  }, [unreadSessions]);

  useEffect(() => {
    try {
      window.localStorage.setItem(COLLAPSED_SESSION_GROUPS_STORAGE_KEY, JSON.stringify([...collapsedSessionGroups]));
    } catch { /* storage unavailable */ }
  }, [collapsedSessionGroups]);

  useEffect(() => {
    if (!fileContext) return;
    const close = () => setFileContext(null);
    window.addEventListener("mousedown", close);
    return () => window.removeEventListener("mousedown", close);
  }, [fileContext]);

  useEffect(() => {
    if (!tabMenuOpen) return;
    const onPointerDown = (event: MouseEvent) => {
      if (!tabMenuRef.current?.contains(event.target as Node)) setTabMenuOpen(false);
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") setTabMenuOpen(false);
    };
    window.addEventListener("mousedown", onPointerDown);
    window.addEventListener("keydown", onKeyDown);
    return () => {
      window.removeEventListener("mousedown", onPointerDown);
      window.removeEventListener("keydown", onKeyDown);
    };
  }, [tabMenuOpen]);

  useEffect(() => {
    if (hiddenSessionTabs.length === 0) setTabMenuOpen(false);
  }, [hiddenSessionTabs.length]);

  useEffect(() => {
    if (!toolbarMenuOpen) return;
    const onPointerDown = (event: MouseEvent) => {
      if (!toolbarMenuRef.current?.contains(event.target as Node)) setToolbarMenuOpen(false);
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") setToolbarMenuOpen(false);
    };
    window.addEventListener("mousedown", onPointerDown);
    window.addEventListener("keydown", onKeyDown);
    return () => {
      window.removeEventListener("mousedown", onPointerDown);
      window.removeEventListener("keydown", onKeyDown);
    };
  }, [toolbarMenuOpen]);

  useEffect(() => {
    if (!sessionMenu) return;
    const onPointerDown = (event: MouseEvent) => {
      const target = event.target instanceof Element ? event.target : null;
      if (!target?.closest(".session-context-menu, .session-menu-button")) setSessionMenu(null);
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") setSessionMenu(null);
    };
    const close = () => setSessionMenu(null);
    window.addEventListener("mousedown", onPointerDown);
    window.addEventListener("keydown", onKeyDown);
    window.addEventListener("scroll", close, true);
    window.addEventListener("resize", close);
    return () => {
      window.removeEventListener("mousedown", onPointerDown);
      window.removeEventListener("keydown", onKeyDown);
      window.removeEventListener("scroll", close, true);
      window.removeEventListener("resize", close);
    };
  }, [sessionMenu]);

  useEffect(() => {
    const handleFocus = () => {
      if (view === "chat" && project?.name && session?.id) {
        markSessionRead(project.name, session.id);
      }
    };
    window.addEventListener("focus", handleFocus);
    return () => window.removeEventListener("focus", handleFocus);
  }, [markSessionRead, project?.name, session?.id, view]);

  useEffect(() => {
    let active = true;
    void window.opencode.getSyncStatus()
      .then((sync) => {
        if (active) {
          setSyncInfo(sync);
          setSyncAddress((current) => current && sync.addresses.includes(current) ? current : sync.addresses[0] ?? "");
        }
      })
      .catch((reason: unknown) => setError(localizeError(reason instanceof Error ? reason.message : String(reason), language)));
    const unsubscribe = window.opencode.onSyncStatus((sync) => {
      setSyncInfo(sync);
      setSyncAddress((current) => current && sync.addresses.includes(current) ? current : sync.addresses[0] ?? "");
    });
    return () => {
      active = false;
      unsubscribe();
    };
  }, []);

  useEffect(() => {
    if (!syncDialog || !syncInfo?.pairingExpiresAt) return;
    const timer = window.setInterval(() => setSyncClock(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [syncDialog, syncInfo?.pairingExpiresAt]);

  useEffect(() => {
    if (!syncInfo?.enabled || !syncInfo.pairingCode || !syncAddress) {
      setSyncQr("");
      return;
    }
    let active = true;
    const hosts = [syncAddress, ...(syncInfo.remoteAddresses ?? [])].filter(Boolean);
    const payload = JSON.stringify({
      version: 1,
      host: syncAddress,
      hosts,
      port: syncInfo.port,
      code: syncInfo.pairingCode,
      fingerprint: syncInfo.certificateFingerprint,
    });
    void QRCode.toDataURL(payload, { width: 220, margin: 2, color: { dark: "#101216", light: "#ffffff" } })
      .then((dataUrl) => { if (active) setSyncQr(dataUrl); })
      .catch((reason: unknown) => {
        if (active) setError(localizeError(reason instanceof Error ? reason.message : String(reason), language));
      });
    return () => { active = false; };
  }, [syncInfo, syncAddress, language]);

  const refresh = useCallback(async () => {
    const fresh = await window.opencode.getState();
    setState((current) => {
      if (!current) return fresh;
      // A background refresh racing with the user opening another chat must not yank the
      // already-open project back to whatever activeSessionId the server had in its snapshot.
      const preserved = selectedProject ? current.projects.find((item) => item.name === selectedProject) : undefined;
      if (!preserved?.activeSessionId) return fresh;
      return {
        ...fresh,
        projects: fresh.projects.map((item) => {
          if (item.name !== selectedProject) return item;
          if (item.activeSessionId === preserved.activeSessionId) return item;
          if (!item.sessions.some((session) => session.id === preserved.activeSessionId)) return item;
          return { ...item, activeSessionId: preserved.activeSessionId };
        }),
      };
    });
    setSandbox(fresh.sandbox);
    if (selectedProject && !fresh.projects.some((item) => item.name === selectedProject)) {
      setSelectedProject(null);
    }
  }, [selectedProject]);

  const refreshFileTree = useCallback(async () => {
    if (!selectedProject) return;
    await refresh();
    const loaded = directoryCacheEntriesForProject(Object.keys(directoryEntriesRef.current), selectedProject);
    await Promise.all(loaded.map(async ({ key, directory }) => {
      try {
        const entries = await window.opencode.listDirectory(selectedProject, directory);
        setDirectoryEntries((current) => ({ ...current, [key]: entries }));
      } catch {
        setDirectoryEntries((current) => {
          if (!(key in current)) return current;
          const next = { ...current };
          delete next[key];
          return next;
        });
        setExpandedDirectories((current) => {
          if (!(key in current)) return current;
          const next = { ...current };
          delete next[key];
          return next;
        });
      }
    }));
  }, [refresh, selectedProject]);

  useEffect(() => {
    if (!selectedProject) return;
    let cancelled = false;
    let refreshTimer: number | undefined;
    const scheduleRefresh = () => {
      if (document.visibilityState !== "visible") return;
      if (refreshTimer !== undefined) window.clearTimeout(refreshTimer);
      refreshTimer = window.setTimeout(() => {
        refreshTimer = undefined;
        if (!cancelled) void refreshFileTree();
      }, 180);
    };
    const offFilesChanged = window.opencode.onFilesChanged?.((payload) => {
      if (payload.projectName === selectedProject) scheduleRefresh();
    });
    void window.opencode.watchProjectFiles?.(selectedProject)?.catch(() => undefined);
    window.addEventListener("focus", scheduleRefresh);
    return () => {
      cancelled = true;
      if (refreshTimer !== undefined) window.clearTimeout(refreshTimer);
      offFilesChanged?.();
      window.removeEventListener("focus", scheduleRefresh);
      void window.opencode.watchProjectFiles?.(null)?.catch(() => undefined);
    };
  }, [refreshFileTree, selectedProject]);

  useEffect(() => {
    void window.opencode.getState().then((fresh) => {
      setState(fresh);
      setSandbox(fresh.sandbox);
      if (fresh.workspacePath && fresh.gitBashInstalled) {
        void window.opencode.checkEnvironment()
          .then(setEnvironment)
          .catch((reason: unknown) => setError(localizeError(reason instanceof Error ? reason.message : String(reason), language)));
      }
    }).catch((reason: unknown) => setError(localizeError(reason instanceof Error ? reason.message : String(reason), language)));
  }, []);

  const appendTerminalEntry = useCallback((projectName: string, entry: TerminalOutput) => {
    setTerminalEntries((current) => {
      const entries = [...(current[projectName] ?? []), entry];
      let total = entries.reduce((sum, item) => sum + item.text.length, 0);
      while (total > 300_000 && entries.length > 1) {
        total -= entries.shift()!.text.length;
      }
      return { ...current, [projectName]: entries };
    });
  }, []);

  useEffect(() => {
    const unsubscribe = window.opencode.onTerminalOutput((entry) => {
      appendTerminalEntry(entry.projectName, entry);
    });
    return unsubscribe;
  }, [appendTerminalEntry]);

  useEffect(() => {
    const unsubscribe = window.opencode.onUpdateStatus((message) => {
      setStatus(localizeUpdateStatus(message, language));
      setUpdateReady(message.includes("ready to install"));
    });
    return unsubscribe;
  }, [language]);

  const jumpChatToBottom = useCallback(() => {
    const element = chatScroll.current;
    if (!element) return;
    if (chatScrollAnimation.current !== null) {
      cancelAnimationFrame(chatScrollAnimation.current);
      chatScrollAnimation.current = null;
    }
    stickToChatBottom.current = true;
    setShowScrollToBottom(false);
    element.scrollTop = element.scrollHeight;
  }, []);

  // Opening a session or switching back from the terminal always shows the latest message.
  useEffect(() => {
    if (view !== "chat") return;
    // Wait for the chat container (re)mounted by this render, then jump to the bottom.
    const frame = requestAnimationFrame(jumpChatToBottom);
    return () => cancelAnimationFrame(frame);
  }, [jumpChatToBottom, view, selectedProject, session?.id]);

  const startComposerResize = (event: ReactPointerEvent<HTMLDivElement>) => {
    event.preventDefault();
    event.currentTarget.setPointerCapture(event.pointerId);
    composerResize.current = { startY: event.clientY, startHeight: composerHeight };
  };
  const moveComposerResize = (event: ReactPointerEvent<HTMLDivElement>) => {
    const start = composerResize.current;
    if (!start) return;
    const delta = event.clientY - start.startY;
    // The composer is bottom-anchored, so dragging up grows the field and keeps the grip under
    // the pointer; dragging down shrinks it.
    setComposerHeight(Math.min(360, Math.max(56, start.startHeight - delta)));
  };
  const endComposerResize = () => {
    composerResize.current = null;
  };

  const scrollChatToBottom = useCallback(() => {
    const element = chatScroll.current;
    if (!element) return;
    if (chatScrollAnimation.current !== null) cancelAnimationFrame(chatScrollAnimation.current);
    const startTop = element.scrollTop;
    const startedAt = performance.now();
    const duration = 650;
    stickToChatBottom.current = true;
    setShowScrollToBottom(false);
    const animate = (now: number) => {
      const progress = Math.min((now - startedAt) / duration, 1);
      const eased = 1 - Math.pow(1 - progress, 3);
      const bottom = Math.max(0, element.scrollHeight - element.clientHeight);
      element.scrollTop = startTop + (bottom - startTop) * eased;
      if (progress < 1) {
        chatScrollAnimation.current = requestAnimationFrame(animate);
      } else {
        element.scrollTop = element.scrollHeight;
        chatScrollAnimation.current = null;
        stickToChatBottom.current = true;
        setShowScrollToBottom(false);
      }
    };
    chatScrollAnimation.current = requestAnimationFrame(animate);
  }, []);

  // Follow live v2 output while the user stays at the bottom (and after a history load).
  useEffect(() => {
    const element = chatScroll.current;
    if (element && view === "chat" && stickToChatBottom.current && chatScrollAnimation.current === null) {
      element.scrollTop = element.scrollHeight;
    }
  }, [view, v2Snapshot]);

  useEffect(() => {
    if (view === "terminal") terminalScroll.current?.scrollTo({ top: terminalScroll.current.scrollHeight });
  }, [terminalEntries, selectedProject, view]);

  useEffect(() => {
    if (!selectedProject || !state?.workspacePath) {
      setModels([]);
      setModelsLoading(false);
      setModelVariants({});
      setModelDefaultVariants({});
      setModelEntries({});
      return;
    }
    let active = true;
    setError("");
    setModels([]);
    setModelsLoading(true);
    setModelVariants({});
    setModelDefaultVariants({});
    setModelEntries({});
    const loadModels = async (): Promise<{ models: string[]; variants: ModelVariants; defaults: Record<string, string>; entries: Record<string, ModelCatalogEntry> }> => {
      // Prefer the ACTIVE server: its auth/config decides which models (and variants) actually exist.
      try {
        const catalog = await window.opencode.v2ListModelCatalog(selectedProject, sandbox, activeBackend);
        if (catalog.length) {
          return {
            models: catalog.map((entry) => entry.id),
            variants: Object.fromEntries(catalog.map((entry) => [entry.id, entry.variants ?? []])),
            defaults: Object.fromEntries(catalog.filter((entry) => entry.defaultVariant).map((entry) => [entry.id, entry.defaultVariant!])),
            entries: Object.fromEntries(catalog.map((entry) => [entry.id, entry])),
          };
        }
      } catch { /* fall back to the plain list/CLI catalog below */ }
      try {
        const serverModels = await window.opencode.v2ListModels(selectedProject, sandbox, activeBackend);
        if (serverModels.length) return { models: serverModels, variants: {}, defaults: {}, entries: {} };
      } catch { /* fall back to the CLI catalog below */ }
      if (activeBackend !== "opencode") return { models: [], variants: {}, defaults: {}, entries: {} };
      // The host CLI catalog describes the HOST install. In SBX it would advertise models the
      // sandbox server does not have (e.g. subscription models before sign-in), which then fail
      // mid-turn with "Model unavailable".
      if (sandbox) return { models: [], variants: {}, defaults: {}, entries: {} };
      return { models: await window.opencode.getModels(selectedProject), variants: {}, defaults: {}, entries: {} };
    };
    void loadModels().then((result) => {
      if (!active) return;
      setModels(result.models);
      setModelVariants(result.variants);
      setModelDefaultVariants(result.defaults);
      setModelEntries(result.entries);
    }).catch((reason: unknown) => {
      if (active) {
        setModels([]);
        setModelVariants({});
        setModelDefaultVariants({});
        setModelEntries({});
        setError(localizeError(reason instanceof Error ? reason.message : String(reason), language));
      }
    }).finally(() => {
      if (active) setModelsLoading(false);
    });
    return () => { active = false; };
  }, [selectedProject, state?.workspacePath, language, sandbox, modelsRefresh, activeBackend]);

  const runAction = async (action: () => Promise<unknown>) => {
    setError("");
    try {
      await action();
    } catch (reason) {
      setError(localizeError(reason instanceof Error ? reason.message : String(reason), language));
    }
  };

  const runSyncAction = async (action: () => Promise<SyncStatus>) => {
    setError("");
    try {
      const next = await action();
      setSyncInfo(next);
      setSyncAddress((current) => current && next.addresses.includes(current) ? current : next.addresses[0] ?? "");
    } catch (reason) {
      setError(localizeError(reason instanceof Error ? reason.message : String(reason), language));
    }
  };

  const setProjectKeepAlive = async (projectName: string, enabled: boolean) => {
    await runAction(async () => {
      await window.opencode.setProjectKeepSandboxAlive(projectName, enabled);
      setState((current) => current ? {
        ...current,
        projects: current.projects.map((item) => {
          if (item.name !== projectName) return item;
          const next = { ...item };
          if (enabled) next.keepSandboxAlive = true;
          else delete next.keepSandboxAlive;
          return next;
        }),
      } : current);
    });
  };

  const toggleProjectFavorite = async (projectName: string, favorite: boolean) => {
    await runAction(async () => {
      await window.opencode.setProjectFavorite(projectName, favorite);
      setState((current) => current ? {
        ...current,
        projects: current.projects.map((item) => {
          if (item.name !== projectName) return item;
          const next = { ...item };
          if (favorite) next.favorite = true;
          else delete next.favorite;
          return next;
        }),
      } : current);
    });
  };

  const loadAuthInfo = useCallback(async () => {
    if (!project) return;
    setAuthLoading(true);
    try {
      setAuthInfo(await window.opencode.v2AuthInfo(project.name, sandbox, activeBackend));
    } catch (reason) {
      setAuthInfo(null);
      setError(localizeError(reason instanceof Error ? reason.message : String(reason), language));
    } finally {
      setAuthLoading(false);
    }
  }, [project?.name, sandbox, language, activeBackend]);

  const openAuthDialog = () => {
    setAuthDialog(true);
    void loadAuthInfo();
  };

  const restartOpenCodeServer = async () => {
    if (!project) return;
    setAuthLoading(true);
    try {
      await window.opencode.v2Restart(project.name, sandbox);
      setModelsRefresh((value) => value + 1);
      setAuthInfo(await window.opencode.v2AuthInfo(project.name, sandbox, activeBackend));
    } catch (reason) {
      setError(localizeError(reason instanceof Error ? reason.message : String(reason), language));
    } finally {
      setAuthLoading(false);
    }
  };

  const setDevicePromptPermission = (device: SyncStatus["devices"][number], allowed: boolean) => {
    if (allowed) {
      setPendingPromptPermission(device);
      return;
    }
    void runSyncAction(() => window.opencode.setSyncDevicePromptPermission(device.id, false));
  };

  const testSyncNotification = async (device: SyncStatus["devices"][number]) => {
    setError("");
    setSyncTestMessage(null);
    try {
      const sent = await window.opencode.testSyncNotification(device.id);
      if (!sent) throw new Error(t("testNotificationOffline"));
      setSyncTestMessage(t("testNotificationSent", { device: device.name }));
    } catch (reason) {
      setError(localizeError(reason instanceof Error ? reason.message : String(reason), language));
    }
  };

  const confirmDevicePromptPermission = () => {
    if (!pendingPromptPermission) return;
    const device = pendingPromptPermission;
    setPendingPromptPermission(null);
    void runSyncAction(() => window.opencode.setSyncDevicePromptPermission(device.id, true));
  };

  const openSyncDialog = async () => {
    setSyncDialog(true);
    setSyncTestMessage(null);
    try {
      const current = await window.opencode.getSyncStatus();
      setSyncInfo(current);
      setSyncAddress((address) => address && current.addresses.includes(address) ? address : current.addresses[0] ?? "");
    } catch (reason) {
      setError(localizeError(reason instanceof Error ? reason.message : String(reason), language));
    }
  };

  const closeSyncDialog = () => {
    setSyncDialog(false);
    setPendingPromptPermission(null);
  };

  const chooseWorkspace = async () => {
    await runAction(async () => {
      const directory = await window.opencode.chooseWorkspace();
      if (!directory) return;
      await refresh();
      const checked = await window.opencode.checkEnvironment();
      setEnvironment(checked);
      if (!checked.opencode) throw new Error(t("openCodeMissingGitBash"));
      if (sandbox && !checked.sandbox) {
        throw new Error(`${t("sbxUnavailable")}${diagnosticSuffix(checked.sandboxDiagnostic)}`);
      }
      setSelectedProject(null);
    });
  };

  const createProject = () => {
    setError("");
    setNameDraft("");
    setNameDialog("project");
  };

  const createProjectWithName = async (name: string) => {
    await runAction(async () => {
      const created = await window.opencode.createProject(name);
      const firstSession = await window.opencode.createSession(created.name);
      setSelectedProject(created.name);
      await refresh();
      await window.opencode.selectSession(created.name, firstSession.id);
    });
  };

  const openProject = async (name: string) => {
    await runAction(async () => {
      const opened = await window.opencode.openProject(name);
      setSelectedProject(name);
      setOpenFile(null);
      if (opened.sessions.length === 0) {
        const newSession = await window.opencode.createSession(name);
        opened.sessions = [newSession];
        opened.activeSessionId = newSession.id;
      }
      await refresh();
      if (opened.activeSessionId) markSessionRead(name, opened.activeSessionId);
    });
  };

  const newSession = async () => {
    if (!project) return;
    await runAction(async () => {
      const created = await window.opencode.createSession(project.name, project.backend ?? "opencode");
      await refresh();
      setState((current) => current ? {
        ...current,
        projects: current.projects.map((item) =>
          item.name === project.name ? { ...item, activeSessionId: created.id, sessions: [created, ...item.sessions.filter((entry) => entry.id !== created.id)] } : item),
      } : current);
    });
  };

  const selectSession = async (id: string) => {
    if (!project) return;
    if (project.sessions.some((item) => item.codexContractorSessionId === id)) return;
    await runAction(async () => {
      await window.opencode.selectSession(project.name, id);
      markSessionRead(project.name, id);
      setState((current) => current ? {
        ...current,
        projects: current.projects.map((item) =>
          item.name === project.name ? { ...item, activeSessionId: id } : item),
      } : current);
    });
  };

  const openSessionTab = async (tab: SessionTab) => {
    setTabMenuOpen(false);
    const targetProject = state?.projects.find((item) => item.name === tab.projectName);
    const targetSession = targetProject?.sessions.find((item) => item.id === tab.sessionId);
    if (!targetProject || !targetSession) {
      closeSessionTab(tab.projectName, tab.sessionId);
      return;
    }
    if (targetProject.sessions.some((item) => item.codexContractorSessionId === targetSession.id)) {
      closeSessionTab(tab.projectName, tab.sessionId);
      return;
    }
    await runAction(async () => {
      if (project?.name !== tab.projectName) {
        await window.opencode.openProject(tab.projectName);
        setSelectedProject(tab.projectName);
        setOpenFile(null);
      }
      await window.opencode.selectSession(tab.projectName, tab.sessionId);
      markSessionRead(tab.projectName, tab.sessionId);
      setView("chat");
      await refresh();
      setState((current) => current ? {
        ...current,
        projects: current.projects.map((item) =>
          item.name === tab.projectName ? { ...item, activeSessionId: tab.sessionId } : item),
      } : current);
    });
  };

  const submitRenameSession = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!project || !renameDialog) return;
    const title = renameDialog.name.trim();
    if (!title) return;
    await runAction(async () => {
      await window.opencode.renameSession(project.name, renameDialog.sessionId, title);
      setState((current) => current ? {
        ...current,
        projects: current.projects.map((item) => item.name !== project.name ? item : {
          ...item,
          sessions: item.sessions.map((session) => session.id === renameDialog.sessionId ? { ...session, title } : session),
        }),
      } : current);
      setRenameDialog(null);
    });
  };

  const openSessionGroupDialog = (item: Session) => {
    setSessionGroupDialog({ kind: "session", sessionId: item.id, title: item.title, name: item.group ?? "" });
  };

  const openRenameGroupDialog = (oldName: string) => {
    setSessionGroupDialog({ kind: "group", oldName, name: oldName });
  };

  const submitSessionGroupDialog = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!project || !sessionGroupDialog) return;
    const value = sessionGroupDialog.name.trim().replace(/\s+/g, " ").slice(0, 80);
    try {
      if (sessionGroupDialog.kind === "session") {
        const sessionId = sessionGroupDialog.sessionId;
        await window.opencode.setSessionGroup(project.name, sessionId, value);
        setState((current) => current ? {
          ...current,
          projects: current.projects.map((item) => item.name !== project.name ? item : {
            ...item,
            sessions: item.sessions.map((session) => {
              if (session.id !== sessionId) return session;
              const next = { ...session };
              if (value) next.group = value;
              else delete next.group;
              return next;
            }),
          }),
        } : current);
      } else {
        const oldName = sessionGroupDialog.oldName;
        await window.opencode.renameSessionGroup(project.name, oldName, value);
        setState((current) => current ? {
          ...current,
          projects: current.projects.map((item) => item.name !== project.name ? item : {
            ...item,
            sessions: item.sessions.map((session) => {
              if (session.group !== oldName) return session;
              const next = { ...session };
              if (value) next.group = value;
              else delete next.group;
              return next;
            }),
          }),
        } : current);
        if (value && value !== oldName) {
          setCollapsedSessionGroups((current) => {
            if (!current.has(`${project.name}::${oldName}`)) return current;
            const next = new Set(current);
            next.delete(`${project.name}::${oldName}`);
            if (current.has(`${project.name}::${value}`)) next.add(`${project.name}::${value}`);
            return next;
          });
        }
      }
      setError("");
      setSessionGroupDialog(null);
    } catch (reason) {
      setError(localizeError(reason instanceof Error ? reason.message : String(reason), language));
    }
  };

  const toggleSessionMenu = (
    event: ReactMouseEvent<HTMLButtonElement>,
    target: { kind: "session"; sessionId: string } | { kind: "group"; name: string },
  ) => {
    event.preventDefault();
    event.stopPropagation();
    const same = sessionMenu && sessionMenu.kind === target.kind && (
      target.kind === "session"
        ? sessionMenu.kind === "session" && sessionMenu.sessionId === target.sessionId
        : sessionMenu.kind === "group" && sessionMenu.name === target.name
    );
    if (same) {
      setSessionMenu(null);
      return;
    }
    const rect = event.currentTarget.getBoundingClientRect();
    const menuWidth = 210;
    const menuHeight = target.kind === "session" ? 260 : 115;
    const x = Math.max(8, Math.min(window.innerWidth - menuWidth - 8, rect.right - menuWidth));
    const y = Math.max(8, Math.min(rect.bottom + 4, window.innerHeight - menuHeight));
    if (target.kind === "session") setSessionMenu({ kind: "session", sessionId: target.sessionId, x, y });
    else setSessionMenu({ kind: "group", name: target.name, x, y });
  };

  const submitSessionCreateDialog = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!project || !sessionCreateDialog) return;
    const title = sessionCreateDialog.name.trim().replace(/\s+/g, " ").slice(0, 120);
    if (!title) return;
    const projectName = project.name;
    const backend: AgentBackend = sessionCreateDialog.kind === "continue"
      ? (sessionCreateDialog.source.backend ?? "opencode")
      : (project.backend ?? "opencode");
    const group = sessionCreateDialog.kind === "continue" ? sessionCreateDialog.source.group : sessionCreateDialog.group;
    await runAction(async () => {
      const created = await window.opencode.createSession(projectName, backend);
      await window.opencode.renameSession(projectName, created.id, title);
      if (group) await window.opencode.setSessionGroup(projectName, created.id, group);
      await refresh();
      markSessionRead(projectName, created.id);
      if (group) {
        const collapseKey = `${projectName}::${group}`;
        setCollapsedSessionGroups((current) => {
          if (!current.has(collapseKey)) return current;
          const next = new Set(current);
          next.delete(collapseKey);
          return next;
        });
      }
      setState((current) => current ? {
        ...current,
        projects: current.projects.map((item) => item.name !== projectName ? item : {
          ...item,
          activeSessionId: created.id,
          sessions: [{
            ...created,
            title,
            ...(group ? { group } : {}),
            ...(backend !== "opencode" ? { backend } : {}),
          }, ...item.sessions.filter((entry) => entry.id !== created.id)],
        }),
      } : current);
      setModelsRefresh((value) => value + 1);
      setSessionCreateDialog(null);
    });
  };

  const loadContractorCatalog = useCallback(async (projectName: string, sandboxFlag: boolean) => {
    const request = ++contractorCatalogRequest.current;
    setContractorCatalogLoading(true);
    try {
      let catalog = await window.opencode.v2ListModelCatalog(projectName, sandboxFlag, "opencode")
        .catch(() => [] as ModelCatalogEntry[]);
      if (!catalog.length) {
        const ids = await window.opencode.v2ListModels(projectName, sandboxFlag, "opencode").catch(() => [] as string[]);
        if (ids.length) catalog = ids.map((id) => ({ id, variants: [] }));
      }
      if (!catalog.length && !sandboxFlag) {
        const ids = await window.opencode.getModels(projectName).catch(() => [] as string[]);
        if (ids.length) catalog = ids.map((id) => ({ id, variants: [] }));
      }
      if (contractorCatalogRequest.current !== request) return;
      setContractorCatalog(catalog);
    } finally {
      if (contractorCatalogRequest.current === request) setContractorCatalogLoading(false);
    }
  }, []);

  const openContractorDialog = (target: Session) => {
    if (!project) return;
    setContractorDialog({
      codexSessionId: target.id,
      title: target.title,
      selectedId: target.codexContractorSessionId ?? "",
      model: target.codexContractorModel || project.model || "",
    });
    setContractorCatalog([]);
    void loadContractorCatalog(project.name, sandbox);
  };

  const submitContractorDialog = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!project || !contractorDialog) return;
    const projectName = project.name;
    const { codexSessionId, selectedId, model } = contractorDialog;
    let saved = false;
    await runAction(async () => {
      await window.opencode.setCodexContractor(projectName, codexSessionId, selectedId, model);
      if (selectedId) closeSessionTab(projectName, selectedId);
      await window.opencode.selectSession(projectName, codexSessionId);
      markSessionRead(projectName, codexSessionId);
      await refresh();
      saved = true;
    });
    if (saved) setContractorDialog(null);
  };

  const toggleSessionGroupCollapsed = (key: string) => {
    setCollapsedSessionGroups((current) => {
      const next = new Set(current);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  };

  const deleteSession = async (sessionId: string) => {
    if (!project) return;
    setDeleteDialog(null);
    const key = sessionReadKey(project.name, sessionId);
    setDeletingSessions((current) => new Set(current).add(key));
    try {
      await runAction(async () => {
        await window.opencode.deleteSession(project.name, sessionId);
        closeSessionTab(project.name, sessionId);
        markSessionRead(project.name, sessionId);
        await refresh();
      });
    } finally {
      setDeletingSessions((current) => {
        if (!current.has(key)) return current;
        const next = new Set(current);
        next.delete(key);
        return next;
      });
    }
  };

  const appendCommandOutput = (key: string, title: string, text: string) => {
    setCommandOutputs((current) => ({
      ...current,
      [key]: [...(current[key] ?? []), { id: crypto.randomUUID(), title, text, createdAt: Date.now() }],
    }));
  };
  const dismissCommandOutput = (key: string, id: string) => {
    setCommandOutputs((current) => {
      const entry = current[key];
      if (!entry) return current;
      const nextEntries = entry.filter((item) => item.id !== id);
      const next = { ...current };
      if (nextEntries.length) next[key] = nextEntries;
      else delete next[key];
      return next;
    });
  };
  const clearCommandOutputs = (key: string) => {
    setCommandOutputs((current) => {
      if (!(key in current)) return current;
      const next = { ...current };
      delete next[key];
      return next;
    });
  };

  const sendPromptText = async (rawPrompt: string, delivery?: "steer" | "queue") => {
    const prompt = rawPrompt;
    if (!project || !session || !prompt.trim() || v2Busy) return;
    if (activeBackend === "opencode") {
      if (!environment?.opencode) {
        setError(t("installOpenCodeRestart"));
        return;
      }
      if (sandbox && !environment.sandbox) {
        setError(`${t("sbxUnavailable")}${diagnosticSuffix(environment.sandboxDiagnostic)}`);
        return;
      }
    }
    setDraft("");
    setSlashMenuDismissed(false);
    clearCommandOutputs(v2Key);
    setError("");
    setV2Error("");
    jumpChatToBottom();
    setV2Busy(true);
    // Instant local echo: the main process emits the optimistic row right away, but for a chat
    // whose OpenCode session does not exist yet (or while that IPC is in flight) the user still
    // sees their message immediately as a "sending" bubble.
    setSendingDraft({ key: v2Key, text: prompt });
    try {
      // Live events stream in over SSE; don't snapshot mid-run and overwrite streamed content.
      await window.opencode.v2SendPrompt(project.name, session.id, prompt, sandbox, delivery);
    } catch (reason) {
      setV2Error(localizeError(reason instanceof Error ? reason.message : String(reason), language));
      // Keep the user's text: the optimistic row was removed, so nothing was sent.
      setDraft((current) => current || prompt);
    } finally {
      setSendingDraft(null);
      setV2Busy(false);
      textarea.current?.focus();
    }
  };

  const executeSlashCommand = async (command: ChatCommandDef, args: string) => {
    if (!project || !session) return;
    const key = chatV2Key(project.name, session.id);
    const L = (en: string, ru: string) => language === "ru" ? ru : en;
    const output = (title: string, text: string) => appendCommandOutput(key, title, text);
    const argRequired = command.argumentMode === "required" && !args;
    const usageNote = command.argumentHint ? `/${command.name} ${command.argumentHint}` : `/${command.name}`;

    switch (command.name) {
      case "help": {
        const text = CHAT_COMMANDS
          .map((item) => `/${item.name}${item.argumentHint ? ` ${item.argumentHint}` : ""} — ${commandDescription(item, language)}`)
          .join("\n");
        output(L("Slash commands", "Слеш-команды"), text);
        return;
      }
      case "new": {
        await runAction(async () => {
          const created = await window.opencode.createSession(project.name, activeBackend);
          if (args) await window.opencode.renameSession(project.name, created.id, args);
          markSessionRead(project.name, created.id);
          await refresh();
          setState((current) => current ? {
            ...current,
            projects: current.projects.map((item) => item.name === project.name
              ? { ...item, activeSessionId: created.id, sessions: [{ ...created, ...(args ? { title: args } : {}) }, ...item.sessions.filter((entry) => entry.id !== created.id)] }
              : item),
          } : current);
          setModelsRefresh((value) => value + 1);
        });
        return;
      }
      case "model": {
        setModelPickerOpen((value) => value + 1);
        return;
      }
      case "connect": {
        openAuthDialog();
        return;
      }
      case "status": {
        const stateValue = v2SessionState;
        const model = stateValue?.model
          ? `${stateValue.model.providerID}/${stateValue.model.id}${stateValue.model.variant && stateValue.model.variant !== "default" ? ` · ${stateValue.model.variant}` : ""}`
          : activeBackend === "codex"
            ? (project.codexModel || L("Codex default", "Codex по умолчанию"))
            : activeBackend === "gemini"
              ? (project.geminiModel || L("Gemini default", "Gemini по умолчанию"))
              : project.model;
        const ctx = stateValue?.contextUsage && stateValue.contextUsage.limit > 0
          ? `${Math.round((stateValue.contextUsage.used / stateValue.contextUsage.limit) * 100)}% (${formatTokenCount(stateValue.contextUsage.used)} / ${formatTokenCount(stateValue.contextUsage.limit)})`
          : L("n/a", "н/д");
        const totalUsage = stateValue?.usage?.total;
        const usageText = totalUsage && hasUsage(totalUsage)
          ? `${formatTokenCount(usageTotalTokens(totalUsage))} ${L("tokens", "токенов")}${formatUsageCost(totalUsage.cost) ? ` · ${formatUsageCost(totalUsage.cost)}` : ""}`
          : L("no usage yet", "расхода пока нет");
        const lastTurn = stateValue?.lastTurn ? formatDurationMs(stateValue.lastTurn.durationMs) : "—";
        const pending = (stateValue?.pendingPermissions.length ?? 0) + (stateValue?.pendingQuestions.length ?? 0);
        const lines = [
          `${L("Agent", "Агент")}: ${activeAgentName}`,
          `${L("Session", "Сессия")}: ${session.title}`,
          `${L("Model", "Модель")}: ${model}`,
          `${L("Status", "Статус")}: ${stateValue?.status ?? "idle"}`,
          `${L("Context", "Контекст")}: ${ctx}`,
          `${L("Usage", "Расход")}: ${usageText}`,
          `${L("Last turn", "Последний ход")}: ${lastTurn}`,
          `${L("Subagents", "Субагенты")}: ${stateValue?.subagents?.length ?? 0}`,
          `${L("Pending prompts", "Ожидают ответа")}: ${pending}`,
        ];
        if (stateValue?.error) lines.push(`${L("Error", "Ошибка")}: ${stateValue.error}`);
        output(L("Session status", "Статус сессии"), lines.join("\n"));
        return;
      }
      case "usage": {
        const sessionUsage = v2SessionState?.usage;
        if (!sessionUsage || !hasUsage(sessionUsage.total)) {
          output(L("Usage", "Расход"), L("No token usage recorded for this session yet.", "Для этой сессии ещё нет данных о расходе."));
          return;
        }
        const summaryLabel = (value: ChatV2Usage | undefined) => formatUsageSummary(value, (tokens) => L(`${tokens} tokens`, `${tokens} токенов`)) ?? "0";
        const line = (label: string, value: ChatV2Usage | undefined) => {
          const breakdown = formatUsageBreakdown(value, {
            input: L("input", "вход"), output: L("output", "выход"),
            reasoning: L("reasoning", "рассуждения"), cache: L("cache", "кэш"),
          });
          return `${label}: ${summaryLabel(value)}${breakdown ? ` (${breakdown})` : ""}`;
        };
        const lines = [
          line(L("Total", "Итого"), sessionUsage.total),
          line(`  ${L("Orchestrator", "Оркестратор")}`, sessionUsage.orchestrator),
          line(`  ${L("Subagents", "Субагенты")}`, sessionUsage.subagents),
        ];
        const tasks = (v2SessionState?.tasks ?? []).filter((task) => hasUsage(task.total));
        if (tasks.length) {
          lines.push("", L("Tasks:", "Задачи:"));
          tasks.forEach((task, index) => {
            lines.push(`${index + 1}. ${task.prompt ? task.prompt.slice(0, 80) : task.id} — ${summaryLabel(task.total)}`);
            task.subagents.forEach((subagent) => {
              const label = subagent.agent || subagent.title || subagent.description || subagent.sessionId;
              lines.push(`   • ${label} — ${summaryLabel(subagent.usage)}`);
            });
          });
        }
        output(L("Session usage", "Расход сессии"), lines.join("\n"));
        return;
      }
      case "compact": {
        try {
          await window.opencode.compactSession(project.name, session.id, activeBackend === "opencode" && sandbox);
          output(L("Compact", "Сжатие"), L("Compaction requested. The summary will appear in the chat when ready.", "Сжатие запущено. Summary появится в чате по готовности."));
        } catch (reason) {
          setV2Error(localizeError(reason instanceof Error ? reason.message : String(reason), language));
        }
        return;
      }
      case "diff": {
        try {
          const diff = await window.opencode.getProjectDiff(project.name);
          output(L("Working tree diff", "Diff рабочей папки"), diff);
        } catch (reason) {
          setV2Error(localizeError(reason instanceof Error ? reason.message : String(reason), language));
        }
        return;
      }
      case "rename": {
        if (argRequired) {
          output(L("Rename", "Переименовать"), `${L("Usage", "Использование")}: /rename <${L("title", "название")}>`);
          return;
        }
        try {
          await window.opencode.renameSession(project.name, session.id, args);
          setState((current) => current ? {
            ...current,
            projects: current.projects.map((item) => item.name === project.name
              ? { ...item, sessions: item.sessions.map((entry) => entry.id === session.id ? { ...entry, title: args } : entry) }
              : item),
          } : current);
          output(L("Rename", "Переименовать"), `${L("Session renamed to", "Сессия переименована в")} «${args}».`);
        } catch (reason) {
          setV2Error(localizeError(reason instanceof Error ? reason.message : String(reason), language));
        }
        return;
      }
      case "pwd": {
        const root = (state?.workspacePath ?? "").replace(/[\\/]+$/, "");
        const separator = root.includes("\\") ? "\\" : "/";
        output(L("Working directory", "Рабочая папка"), `${root}${separator}${project.name}`);
        return;
      }
      case "subagents": {
        const subagents = v2SessionState?.subagents ?? [];
        if (!subagents.length) {
          output(L("Subagents", "Субагенты"), L("No subagents in this session.", "В этой сессии нет субагентов."));
          return;
        }
        const lines = subagents.map((subagent) => {
          const label = subagent.agent || subagent.title || subagent.description || subagent.sessionId;
          const usage = formatUsageSummary(subagent.usage);
          return `• ${label} — ${subagent.status}${usage ? ` · ${usage}` : ""}`;
        });
        output(L("Subagents", "Субагенты"), lines.join("\n"));
        return;
      }
      case "copy": {
        const answer = [...(v2Snapshot?.messages ?? [])].reverse()
          .find((message) => message.role === "assistant" && message.parts.some((part) => part.kind === "text" && part.text?.trim()));
        const text = answer?.parts.filter((part) => part.kind === "text").map((part) => part.text ?? "").join("\n").trim();
        if (!text) {
          output(L("Copy", "Копировать"), L("No assistant answer to copy yet.", "Пока нет ответа агента для копирования."));
          return;
        }
        await window.opencode.copyText(text).catch(() => undefined);
        output(L("Copy", "Копировать"), L("Copied the last assistant answer to the clipboard.", "Последний ответ агента скопирован в буфер обмена."));
        return;
      }
      case "permissions": {
        const text = activeBackend === "codex"
          ? L(
            "Codex approvals appear as inline cards (Allow once / Always allow / Reject).\nApproval policy and sandbox mode are configured in ~/.codex/config.toml (approval_policy, sandbox_mode).",
            "Подтверждения Codex появляются карточками в чате (Разрешить / Разрешить всегда / Отклонить).\nПолитика подтверждений и песочница задаются в ~/.codex/config.toml (approval_policy, sandbox_mode).",
          )
          : activeBackend === "gemini"
            ? L(
              "Gemini (Antigravity CLI) permission requests appear as inline cards.\nExecution mode (Default / Accept edits / Auto / Plan) is selected in Gemini settings; approval rules and allowlists live in ~/.gemini/antigravity-cli/settings.json.",
              "Запросы разрешений Gemini (Antigravity CLI) появляются карточками в чате.\nРежим выполнения (По умолчанию / Принимать правки / Авто / План) выбирается в настройках Gemini; правила подтверждений — в ~/.gemini/antigravity-cli/settings.json.",
            )
            : L(
              "OpenCode permission requests appear as inline cards.\nPermission rules are configured in opencode.json / agent permissions.",
              "Запросы разрешений OpenCode появляются карточками в чате.\nПравила разрешений задаются в opencode.json / permissions агента.",
            );
        output(L("Permissions", "Разрешения"), text);
        return;
      }
      case "mcp": {
        const text = activeBackend === "codex"
          ? L(
            "Codex MCP servers are configured in ~/.codex/config.toml under [mcp_servers]; use `codex mcp list` in a terminal to inspect them.",
            "MCP-серверы Codex настраиваются в ~/.codex/config.toml в [mcp_servers]; список можно посмотреть командой `codex mcp list` в терминале.",
          )
          : activeBackend === "gemini"
            ? L(
              "Gemini MCP servers are managed with `agy mcp list` / `agy mcp add`. The app also exposes its own delegation tools (opencode_delegate, codex_delegate) to the agent.",
              "MCP-серверы Gemini управляются командами `agy mcp list` / `agy mcp add`. Приложение также предоставляет агенту инструменты делегирования (opencode_delegate, codex_delegate).",
            )
            : L(
              "OpenCode MCP servers are configured in opencode.json (mcp) or via the OpenCode CLI; active tools appear in tool cards while the agent works.",
              "MCP-серверы OpenCode настраиваются в opencode.json (mcp) или через CLI OpenCode; активные инструменты видны в карточках во время работы агента.",
            );
        output(L("MCP", "MCP"), text);
        return;
      }
      case "resume": {
        output(L("Sessions", "Сессии"), L(
          "Use the session list on the left to switch between chats. Each session keeps its own agent backend.",
          "Переключайтесь между чатами через список сессий слева. Каждая сессия сохраняет свой backend агента.",
        ));
        return;
      }
      case "review": {
        const prompt = `Review the current working tree changes for bugs, regressions, risks and missing tests. Report concrete findings with file paths and line references.${args ? ` Additional instructions: ${args}` : ""} Do not modify files unless the review instructions explicitly ask for fixes.`;
        setDraft("");
        await sendPromptText(prompt);
        return;
      }
      case "init": {
        const prompt = "Analyze this repository and create or update AGENTS.md with concise, actionable project instructions for coding agents (build/test commands, architecture, conventions). Do not make unrelated changes.";
        setDraft("");
        await sendPromptText(prompt);
        return;
      }
      case "plan": {
        if (argRequired) {
          output(L("Plan", "План"), `${L("Usage", "Использование")}: ${usageNote}`);
          return;
        }
        const prompt = `Create a concrete step-by-step implementation plan before making changes. Do not edit files yet. Task: ${args}`;
        setDraft("");
        await sendPromptText(prompt);
        return;
      }
      case "side": {
        if (argRequired) {
          output(L("Side question", "Побочный вопрос"), `${L("Usage", "Использование")}: ${usageNote}`);
          return;
        }
        const prompt = `Answer this quick side question without modifying files or running destructive commands: ${args}`;
        setDraft("");
        await sendPromptText(prompt);
        return;
      }
      default:
        output(L("Command", "Команда"), L(`Unknown command: /${command.name}`, `Неизвестная команда: /${command.name}`));
    }
  };

  const applySlashSuggestion = (command: ChatCommandDef, mode: "execute" | "complete") => {
    setSlashMenuDismissed(true);
    setSlashMenuIndex(0);
    if (mode === "complete" || command.argumentMode === "required") {
      setDraft(`/${command.name}${command.argumentMode ? " " : ""}`);
      window.requestAnimationFrame(() => textarea.current?.focus());
      return;
    }
    setDraft("");
    void executeSlashCommand(command, "");
  };

  const send = async (delivery?: "steer" | "queue") => {
    const prompt = draft;
    const parsed = parseSlashCommand(prompt);
    if (parsed && project && session) {
      setDraft("");
      setSlashMenuDismissed(false);
      await executeSlashCommand(parsed.command, parsed.args);
      return;
    }
    await sendPromptText(prompt, delivery);
  };

  const startVoiceTyping = () => {
    if (!project || !session) return;
    textarea.current?.focus();
    window.setTimeout(() => {
      void runAction(async () => {
        const result = await window.opencode.startVoiceTyping();
        if (!result.ok) throw new Error(result.error ?? t("voiceTypingFailed"));
        setStatus(t("voiceTypingStarted"));
      });
    }, 80);
  };

  const stop = async () => {
    if (!project || !session) return;
    try { await window.opencode.v2Interrupt(project.name, session.id, sandbox); }
    catch (reason) { setV2Error(localizeError(reason instanceof Error ? reason.message : String(reason), language)); }
  };

  const loadOlderHistory = async () => {
    if (!project || !session || loadingOlderHistory) return;
    const key = chatV2Key(project.name, session.id);
    const element = chatScroll.current;
    const previousHeight = element?.scrollHeight ?? 0;
    setLoadingOlderHistory(true);
    setV2Error("");
    try {
      const snap = await window.opencode.v2LoadOlderHistory(project.name, session.id, sandbox);
      v2SnapshotModes.current[key] = sandbox ? "sandbox" : "local";
      v2SnapshotFetchedAt.current[key] = Date.now();
      setV2Snapshots((current) => ({ ...current, [key]: mergeV2Snapshot(current[key], snap) }));
      window.requestAnimationFrame(() => {
        const scroll = chatScroll.current;
        if (scroll) scroll.scrollTop += scroll.scrollHeight - previousHeight;
      });
    } catch (reason) {
      setV2Error(localizeError(reason instanceof Error ? reason.message : String(reason), language));
    } finally {
      setLoadingOlderHistory(false);
    }
  };

  const runTerminalCommand = async () => {
    if (!project || !terminalCommand.trim() || terminalRuns[project.name]) return;
    const command = terminalCommand;
    const runId = crypto.randomUUID();
    setTerminalCommand("");
    setTerminalRuns((current) => ({ ...current, [project.name]: runId }));
    setError("");
    appendTerminalEntry(project.name, {
      projectName: project.name,
      runId,
      text: `$ ${command}\n`,
      stream: "command",
    });
    try {
      const exitCode = await window.opencode.runTerminalCommand(project.name, runId, command);
      appendTerminalEntry(project.name, {
        projectName: project.name,
        runId,
        text: exitCode === null ? `${t("processStopped")}\n` : `${t("processExited", { code: exitCode })}\n`,
        stream: "system",
      });
    } catch (reason) {
      const message = reason instanceof Error ? reason.message : String(reason);
      appendTerminalEntry(project.name, {
        projectName: project.name,
        runId,
        text: `${message}\n`,
        stream: "stderr",
      });
      setError(localizeError(message, language));
    } finally {
      setTerminalRuns((current) => {
        if (current[project.name] !== runId) return current;
        const next = { ...current };
        delete next[project.name];
        return next;
      });
      terminalInput.current?.focus();
    }
  };

  const stopTerminalCommand = async () => {
    const runId = project ? terminalRuns[project.name] : undefined;
    if (runId) await window.opencode.cancelTerminalCommand(runId);
  };

  const createFile = (directory = "") => {
    if (!project) return;
    setError("");
    setNameDraft("");
    setFileParentDirectory(directory);
    setNameDialog("file");
  };

  const createFolder = (directory = "") => {
    if (!project) return;
    setError("");
    setNameDraft("");
    setFileParentDirectory(directory);
    setNameDialog("folder");
  };

  const createFileWithName = async (name: string) => {
    if (!project) return;
    await runAction(async () => {
      const relativePath = fileParentDirectory ? `${fileParentDirectory}/${name}` : name;
      const file = await window.opencode.createFile(project.name, relativePath);
      const content = await window.opencode.readFile(project.name, file.path);
      setOpenFile({ ...file, ...content, dirty: false });
      const pathSegments = file.path.split("/");
      if (pathSegments.length > 1) {
        const parentKey = directoryCacheKey(project.name, pathSegments.slice(0, -1).join("/"));
        setDirectoryEntries((current) => {
          const entries = current[parentKey];
          if (!entries) return current;
          const nextEntry: FileEntry = {
            name: pathSegments[pathSegments.length - 1],
            path: file.path,
            directory: false,
          };
          return {
            ...current,
            [parentKey]: sortFileEntries([...entries, nextEntry]),
          };
        });
      }
      await refresh();
    });
  };

  const createFolderWithName = async (name: string) => {
    if (!project) return;
    await runAction(async () => {
      const relativePath = fileParentDirectory ? `${fileParentDirectory}/${name}` : name;
      const created = await window.opencode.createDirectory(project.name, relativePath);
      if (fileParentDirectory) {
        const parentKey = directoryCacheKey(project.name, fileParentDirectory);
        setDirectoryEntries((current) => {
          const entries = current[parentKey];
          if (!entries) return current;
          return {
            ...current,
            [parentKey]: sortFileEntries([...entries, created]),
          };
        });
      } else {
        await refresh();
      }
    });
  };

  /**
   * Paste into a folder. `systemOnly` ignores the app's own copy/cut buffer and always pastes the
   * OS clipboard (files from Explorer, a copied image, or text) — the app buffer used to win
   * forever, so a copied image appeared to "not paste".
   */
  const pasteIntoDirectory = async (directory: string, systemOnly = false) => {
    if (!project) return;
    await runAction(async () => {
      if (!systemOnly && fileClipboard && fileClipboard.project === project.name) {
        await window.opencode.transferFile(project.name, fileClipboard.path, directory, fileClipboard.mode === "cut");
        if (fileClipboard.mode === "cut") setFileClipboard(null);
      } else {
        // Images go through the renderer's Chromium clipboard first (the reliable path for
        // "Copy image" in a browser); files and text are handled by the main process.
        let handled = false;
        try {
          const image = await readClipboardImage();
          if (image) {
            await window.opencode.pasteImage(project.name, directory, image.bytes, image.mime);
            handled = true;
          }
        } catch {
          /* no clipboard permission or no image — fall back to the main-process paste */
        }
        if (!handled) await window.opencode.pasteClipboard(project.name, directory);
      }
      await refreshFileTree();
    });
  };

  const copyRelativePath = async (path: string) => {
    await runAction(async () => {
      await window.opencode.copyText(path);
      setStatus(t("pathCopied"));
    });
  };

  const submitFileRename = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!project || !fileRename) return;
    const newName = fileRenameDraft.trim();
    if (!newName) return;
    const previous = fileRename;
    await runAction(async () => {
      try {
        const renamed = await window.opencode.renameFile(project.name, previous.path, newName);
        const parent = previous.path.split("/").slice(0, -1).join("/");
        const nextPath = parent ? `${parent}/${renamed.name}` : renamed.name;
        setOpenFile((current) => current?.path === previous.path ? { ...current, path: nextPath } : current);
        setOpenMedia((current) => current?.path === previous.path ? { ...current, path: nextPath, url: `ocfile://media?project=${encodeURIComponent(project.name)}&path=${encodeURIComponent(nextPath)}` } : current);
        setFileRename(null);
        await refreshFileTree();
      } catch (error) {
        await refreshFileTree();
        throw error;
      }
    });
  };

  const submitNameDialog = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const name = nameDraft.trim();
    if (!name || !nameDialog) return;
    const kind = nameDialog;
    setNameDialog(null);
    if (kind === "project") await createProjectWithName(name);
    else if (kind === "folder") await createFolderWithName(name);
    else await createFileWithName(name);
  };

  const openLocalMediaLink = useCallback((media: MarkdownLocalMedia) => {
    if (!project) return;
    if (openFile?.dirty) {
      setError(t("saveFileBeforePreview"));
      return;
    }
    if (prefersSystemPlayer(media.path)) {
      void window.opencode.openFileExternally(project.name, media.path)
        .catch((reason: unknown) => setError(localizeError(reason instanceof Error ? reason.message : String(reason), language)));
      return;
    }
    setOpenFile(null);
    setOpenMedia({
      path: media.path,
      kind: media.kind,
      url: `ocfile://media?project=${encodeURIComponent(project.name)}&path=${encodeURIComponent(media.path)}`,
    });
  }, [project, openFile?.dirty, t, language]);

  const openEntry = async (entry: FileEntry) => {
    if (!project || entry.directory) return;
    const kind = mediaKind(entry.name);
    if (kind) {
      if (openFile?.dirty) {
        setError(t("saveFileBeforePreview"));
        return;
      }
      if (prefersSystemPlayer(entry.name)) {
        await runAction(async () => {
          await window.opencode.openFileExternally(project.name, entry.path);
        });
        return;
      }
      setOpenFile(null);
      setOpenMedia({
        path: entry.path,
        kind,
        url: `ocfile://media?project=${encodeURIComponent(project.name)}&path=${encodeURIComponent(entry.path)}`,
      });
      return;
    }
    await runAction(async () => {
      const content = await window.opencode.readFile(project.name, entry.path);
      setOpenFile({ path: entry.path, ...content, dirty: false });
    });
  };

  const stepOpenMediaPhoto = (delta: number) => {
    if (!project || !openMedia || openMedia.kind !== "image" || mediaPhotos.length < 2 || mediaPhotoIndex < 0) return;
    const next = mediaPhotos[(mediaPhotoIndex + delta + mediaPhotos.length) % mediaPhotos.length];
    setOpenMedia({
      path: next.path,
      kind: "image",
      url: `ocfile://media?project=${encodeURIComponent(project.name)}&path=${encodeURIComponent(next.path)}`,
    });
  };

  const toggleDirectory = async (entry: FileEntry) => {
    if (!project || !entry.directory) return;
    const key = directoryCacheKey(project.name, entry.path);
    if (expandedDirectories[key]) {
      setExpandedDirectories((current) => ({ ...current, [key]: false }));
      return;
    }
    setExpandedDirectories((current) => ({ ...current, [key]: true }));
    if (directoryEntries[key] || loadingDirectories[key]) return;

    setLoadingDirectories((current) => ({ ...current, [key]: true }));
    let loaded = false;
    await runAction(async () => {
      const entries = await window.opencode.listDirectory(project.name, entry.path);
      setDirectoryEntries((current) => ({ ...current, [key]: entries }));
      loaded = true;
    });
    setLoadingDirectories((current) => ({ ...current, [key]: false }));
    if (!loaded) setExpandedDirectories((current) => ({ ...current, [key]: false }));
  };

  const saveFile = async () => {
    if (!project || !openFile?.editable) return;
    await runAction(async () => {
      await window.opencode.writeFile(project.name, openFile.path, openFile.content);
      setOpenFile((current) => current ? { ...current, dirty: false } : current);
      setStatus(t("fileSaved"));
    });
  };

  const openFileWithSystem = async (relativePath: string) => {
    if (!project) return;
    await runAction(async () => {
      await window.opencode.openFileExternally(project.name, relativePath);
    });
  };

  const renderFileEditorMirror = () => {
    if (!openFile?.editable) return null;
    const content = openFile.content;
    // A trailing newline needs a character in the mirror so its last line matches the textarea height.
    const trailing = content.endsWith("\n") ? " " : "";
    if (!fileSearchQuery || !fileSearchMatches.length) return <>{content}{trailing}</>;
    const parts: ReactNode[] = [];
    let cursor = 0;
    fileSearchMatches.forEach((match, index) => {
      if (match.start > cursor) parts.push(content.slice(cursor, match.start));
      parts.push(
        <mark
          key={`${match.start}-${match.end}`}
          ref={index === activeFileSearchIndex
            ? (element) => { activeFileSearchMark.current = element; }
            : undefined}
          className={index === activeFileSearchIndex ? "current" : undefined}
        >{content.slice(match.start, match.end)}</mark>,
      );
      cursor = match.end;
    });
    if (cursor < content.length) parts.push(content.slice(cursor));
    return <>{parts}{trailing}</>;
  };

  const deleteFile = async (relativePath: string) => {
    if (!project) return;
    const projectName = project.name;
    setDeleteDialog(null);
    await runAction(async () => {
      await window.opencode.deleteFile(projectName, relativePath);
      const isInsideDeleted = (candidatePath: string) => candidatePath === relativePath || candidatePath.startsWith(`${relativePath}/`);
      setOpenFile((current) => current && isInsideDeleted(current.path) ? null : current);
      setOpenMedia((current) => current && isInsideDeleted(current.path) ? null : current);
      setFileClipboard((current) => current && current.project === projectName && isInsideDeleted(current.path) ? null : current);
      const isDeletedDirectoryKey = (key: string) => {
        const entry = directoryCacheEntry(key);
        return entry?.projectName === projectName && isInsideDeleted(entry.directory);
      };
      setDirectoryEntries((current) => Object.fromEntries(
        Object.entries(current)
          .filter(([key]) => !isDeletedDirectoryKey(key))
          .map(([key, entries]) => [key, entries.filter((entry) => !isInsideDeleted(entry.path))]),
      ));
      setExpandedDirectories((current) => Object.fromEntries(
        Object.entries(current).filter(([key]) => !isDeletedDirectoryKey(key)),
      ));
      setLoadingDirectories((current) => Object.fromEntries(
        Object.entries(current).filter(([key]) => !isDeletedDirectoryKey(key)),
      ));
      await refresh();
    });
  };

  const toggleSandbox = async () => {
    const next = !sandbox;
    await runAction(async () => {
      const checked = await window.opencode.checkEnvironment();
      setEnvironment(checked);
      if (!checked.opencode) throw new Error(t("openCodeMissingGitBash"));
      if (next && !checked.sandbox) {
        throw new Error(state?.sandboxPath
          ? `${t("sbxExecutableFailed")}${diagnosticSuffix(checked.sandboxDiagnostic)}`
          : `${t("sbxUnavailable")}${diagnosticSuffix(checked.sandboxDiagnostic)}`);
      }
      await window.opencode.setSandbox(next);
      setSandbox(next);
      setState((current) => current ? { ...current, sandbox: next } : current);
    });
  };

  const chooseSandboxExecutable = async () => {
    await runAction(async () => {
      const selected = await window.opencode.chooseSandboxExecutable();
      if (!selected) return;
      const fresh = await window.opencode.getState();
      setState(fresh);
      const checked = await window.opencode.checkEnvironment();
      setEnvironment(checked);
      if (!checked.sandbox) {
        throw new Error(`${t("sbxSelectedFileFailed")}${diagnosticSuffix(checked.sandboxDiagnostic)}`);
      }
      setStatus(t("sbxReady"));
    });
  };

  const setModel = async (model: string) => {
    if (!project) return;
    const backend = activeBackend;
    await runAction(async () => {
      await window.opencode.setModel(project.name, model, backend);
      setState((current) => current ? {
        ...current,
        projects: current.projects.map((item) => {
          if (item.name !== project.name) return item;
          if (backend === "opencode") return { ...item, model };
          const next = { ...item };
          if (backend === "codex") {
            if (model) next.codexModel = model;
            else delete next.codexModel;
          } else {
            if (model) next.geminiModel = model;
            else delete next.geminiModel;
          }
          return next;
        }),
      } : current);
    });
  };

  const setCodexEffort = async (effort: string) => {
    if (!project) return;
    await runAction(async () => {
      await window.opencode.setProjectCodexEffort(project.name, effort);
      setState((current) => current ? {
        ...current,
        projects: current.projects.map((item) => {
          if (item.name !== project.name) return item;
          const next = { ...item };
          if (effort) next.codexEffort = effort;
          else delete next.codexEffort;
          return next;
        }),
      } : current);
    });
  };

  const setCodexServiceTier = async (tier: string) => {
    if (!project) return;
    await runAction(async () => {
      await window.opencode.setProjectCodexServiceTier(project.name, tier);
      setState((current) => current ? {
        ...current,
        projects: current.projects.map((item) => {
          if (item.name !== project.name) return item;
          const next = { ...item };
          if (tier) next.codexServiceTier = tier;
          else delete next.codexServiceTier;
          return next;
        }),
      } : current);
    });
  };

  const setCodexSummary = async (summary: string) => {
    if (!project) return;
    await runAction(async () => {
      await window.opencode.setProjectCodexSummary(project.name, summary);
      setState((current) => current ? {
        ...current,
        projects: current.projects.map((item) => {
          if (item.name !== project.name) return item;
          const next = { ...item };
          if (summary) next.codexSummary = summary;
          else delete next.codexSummary;
          return next;
        }),
      } : current);
    });
  };

  const setCodexSandbox = async (sandboxMode: string) => {
    if (!project) return;
    await runAction(async () => {
      await window.opencode.setProjectCodexSandbox(project.name, sandboxMode);
      setState((current) => current ? {
        ...current,
        projects: current.projects.map((item) => {
          if (item.name !== project.name) return item;
          const next = { ...item };
          if (sandboxMode) next.codexSandbox = sandboxMode;
          else delete next.codexSandbox;
          return next;
        }),
      } : current);
    });
  };

  const setGeminiEffort = async (effort: string) => {
    if (!project) return;
    await runAction(async () => {
      await window.opencode.setProjectGeminiEffort(project.name, effort);
      setState((current) => current ? {
        ...current,
        projects: current.projects.map((item) => {
          if (item.name !== project.name) return item;
          const next = { ...item };
          if (effort) next.geminiEffort = effort;
          else delete next.geminiEffort;
          return next;
        }),
      } : current);
    });
  };

  const setGeminiMode = async (mode: string) => {
    if (!project) return;
    await runAction(async () => {
      await window.opencode.setProjectGeminiMode(project.name, mode);
      setState((current) => current ? {
        ...current,
        projects: current.projects.map((item) => {
          if (item.name !== project.name) return item;
          const next = { ...item };
          if (mode) next.geminiMode = mode;
          else delete next.geminiMode;
          return next;
        }),
      } : current);
    });
  };

  const setGeminiSandbox = async (enabled: boolean) => {
    if (!project) return;
    await runAction(async () => {
      await window.opencode.setProjectGeminiSandbox(project.name, enabled);
      setState((current) => current ? {
        ...current,
        projects: current.projects.map((item) => {
          if (item.name !== project.name) return item;
          const next = { ...item };
          if (enabled) next.geminiSandbox = true;
          else delete next.geminiSandbox;
          return next;
        }),
      } : current);
    });
  };

  const setGeminiAutoCompact = async (value: string) => {
    if (!project) return;
    await runAction(async () => {
      await window.opencode.setProjectGeminiAutoCompact(project.name, value);
      setState((current) => current ? {
        ...current,
        projects: current.projects.map((item) => {
          if (item.name !== project.name) return item;
          const next = { ...item };
          if (value) next.geminiAutoCompact = value;
          else delete next.geminiAutoCompact;
          return next;
        }),
      } : current);
    });
  };

  const switchBackend = async (backend: AgentBackend) => {
    if (!project || !session || backend === activeBackend || backendLocked) return;
    if (backend === "codex" && !environment?.codex) return;
    if (backend === "gemini" && !environment?.gemini) return;
    if (typeof window.opencode.setSessionBackend !== "function") {
      throw new Error("The app is still running an old preload script. Fully quit and restart the app to apply the update.");
    }
    const projectName = project.name;
    const sessionId = session.id;
    const key = chatV2Key(projectName, sessionId);
    await runAction(async () => {
      const updated = await window.opencode.setSessionBackend(projectName, sessionId, backend);
      setState((current) => current ? {
        ...current,
        projects: current.projects.map((item) => item.name === projectName ? {
          ...item,
          backend,
          sessions: item.sessions.map((entry) => entry.id === sessionId ? { ...entry, backend: updated.backend } : entry),
        } : item),
      } : current);
      delete v2SnapshotsRef.current[key];
      delete v2SnapshotModes.current[key];
      setV2Snapshots((current) => {
        if (!(key in current)) return current;
        const next = { ...current };
        delete next[key];
        return next;
      });
      setModelsRefresh((value) => value + 1);
    });
  };

  const checkEnvironment = async () => {
    await runAction(async () => {
      const checked = await window.opencode.checkEnvironment();
      setEnvironment(checked);
      if (!checked.opencode) throw new Error(t("openCodeMissingGitBash"));
      if (sandbox && !checked.sandbox) {
        throw new Error(state?.sandboxPath
          ? `${t("sbxExecutableFailed")}${diagnosticSuffix(checked.sandboxDiagnostic)}`
          : `${t("sbxUnavailable")}${diagnosticSuffix(checked.sandboxDiagnostic)}`);
      }
      setStatus(t("openCodeEnvironmentReady"));
    });
  };

  const openSandboxLimits = () => {
    setSandboxMemoryDraft(state?.sandboxMemory ?? "");
    setSandboxCpusDraft(String(state?.sandboxCpus ?? 0));
    setSandboxLimitsOpen(true);
  };

  const saveSandboxLimits = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    await runAction(async () => {
      await window.opencode.setSandboxLimits(sandboxMemoryDraft.trim(), Number(sandboxCpusDraft) || 0);
      await refresh();
      setSandboxLimitsOpen(false);
      setStatus(t("sandboxLimitsSaved"));
    });
  };

  const openHistorySettings = () => {
    setHistoryInitialDraft(String(state?.historyInitialPageSize ?? 20));
    setHistoryOlderDraft(String(state?.historyOlderPageSize ?? 100));
    setHistorySettingsOpen(true);
  };

  const saveHistorySettings = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    await runAction(async () => {
      await window.opencode.setHistoryPageSizes(Number(historyInitialDraft) || 20, Number(historyOlderDraft) || 100);
      await refresh();
      setHistorySettingsOpen(false);
      setStatus(t("historySettingsSaved"));
    });
  };

  const openRecreateSbx = () => {
    if (!project) return;
    if (v2RunActive) {
      setError(t("recreateSbxRunning"));
      return;
    }
    setRecreateMemoryDraft(project.sandboxMemory !== undefined ? project.sandboxMemory : state?.sandboxMemory ?? "");
    setRecreateCpusDraft(String(project.sandboxCpus !== undefined ? project.sandboxCpus : state?.sandboxCpus ?? 0));
    setRecreateSbxOpen(true);
  };

  const recreateSbx = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!project || recreatingSbx) return;
    if (v2RunActive) {
      setError(t("recreateSbxRunning"));
      return;
    }
    const projectName = project.name;
    const sessionId = session?.id;
    setRecreatingSbx(true);
    setError("");
    try {
      await window.opencode.recreateProjectSandbox(projectName, recreateMemoryDraft.trim(), Number(recreateCpusDraft) || 0);
      await refresh();
      setModelsRefresh((value) => value + 1);
      if (sessionId) {
        const key = chatV2Key(projectName, sessionId);
        setV2Snapshots((current) => {
          const next = { ...current };
          delete next[key];
          return next;
        });
        setV2Loading(true);
        setV2Error("");
        try {
          const snap = await window.opencode.v2GetSnapshot(projectName, sessionId, true);
          v2SnapshotModes.current[key] = "sandbox";
          v2SnapshotFetchedAt.current[key] = Date.now();
          setV2Snapshots((current) => ({ ...current, [key]: snap }));
        } catch (reason) {
          setV2Error(localizeError(reason instanceof Error ? reason.message : String(reason), language));
        } finally {
          setV2Loading(false);
        }
      }
      setRecreateSbxOpen(false);
      setStatus(t("sbxRecreated"));
    } catch (reason) {
      setError(localizeError(reason instanceof Error ? reason.message : String(reason), language));
    } finally {
      setRecreatingSbx(false);
    }
  };

  const openSbxInfo = async () => {
    if (!project) return;
    setSbxInfoLoading(true);
    setSbxInfo({ name: "", output: "" });
    try {
      const info = await window.opencode.getSbxInfo(project.name);
      setSbxInfo(info);
    } catch (reason) {
      setSbxInfo(null);
      setError(localizeError(reason instanceof Error ? reason.message : String(reason), language));
    } finally {
      setSbxInfoLoading(false);
    }
  };

  const checkUpdates = async () => {
    setUpdateBusy(true);
    setStatus(t("updating"));
    await runAction(async () => {
      const result = await window.opencode.checkForUpdates();
      setStatus(`${t("latestVersion")}: ${result.version}`);
    });
    setUpdateBusy(false);
  };

  const installUpdate = async () => {
    try {
      await window.opencode.installUpdate();
    } catch (reason) {
      setError(localizeError(reason instanceof Error ? reason.message : String(reason), language));
    }
  };

  const executionLabel = activeBackend === "codex"
    ? t("codexHostMode")
    : activeBackend === "gemini"
      ? t("geminiHostMode")
      : sandbox
        ? environment === null ? t("modeChecking") : environment.sandbox ? t("modeActive") : t("modeUnavailable")
        : t("modeLocal");
  const executionStatusClass = activeBackend === "codex" || activeBackend === "gemini"
    ? "local"
    : sandbox
      ? environment === null ? "checking" : environment.sandbox ? "sandbox" : "unavailable"
      : "local";
  const currentRuntime = project ? v2Runtime[`${project.name}::${sandbox ? "sandbox" : "local"}`] : undefined;
  const runtimeLabel = currentRuntime?.state === "starting"
    ? t(sandbox ? "startingSandbox" : "startingServer")
    : currentRuntime?.state === "stopping"
      ? t(sandbox ? "stoppingSandbox" : "stoppingServer")
      : "";
  const sessionLoadingLabel = runtimeLabel || t(v2SlowLoading ? "loadingSessionSlow" : "loadingSession");
  const confirmCompact = async () => {
    const target = compactDialog;
    if (!target) return;
    setCompactDialog(null);
    const key = `${target.projectName}::${target.sessionId}`;
    setCompactingSession(key);
    setV2Error("");
    try {
      await window.opencode.compactSession(target.projectName, target.sessionId, target.sandbox);
      setStatus(t("compactContextRequested"));
    } catch (reason) {
      setV2Error(localizeError(reason instanceof Error ? reason.message : String(reason), language));
    } finally {
      setCompactingSession((current) => current === key ? null : current);
    }
  };
  const compactDialogContent = compactDialog && (
    <div
      className="name-dialog-backdrop compact-dialog-backdrop"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) setCompactDialog(null);
      }}
    >
      <form
        className="name-dialog compact-dialog"
        role="dialog"
        aria-modal="true"
        aria-labelledby="compact-dialog-title"
        onSubmit={(event) => {
          event.preventDefault();
          void confirmCompact();
        }}
        onKeyDown={(event) => {
          if (event.key === "Escape") setCompactDialog(null);
        }}
      >
        <div className={`name-dialog-icon compact-dialog-icon ${compactDialog.level}`}><Shrink size={19} /></div>
        <h2 id="compact-dialog-title">{t("compactDialogTitle")}</h2>
        <p>{t("compactDialogBody")}</p>
        {compactDialog.level !== "normal" && (
          <p className={`compact-dialog-level ${compactDialog.level}`}>
            {t(compactDialog.level === "urgent" ? "compactDialogUrgent" : "compactDialogWarning", {
              tokens: formatTokenCount(compactDialog.used),
              percent: compactDialog.percent,
            })}
          </p>
        )}
        <p className="name-dialog-hint compact-dialog-note">{t("compactDialogNote")}</p>
        <div className="name-dialog-actions">
          <button type="button" className="secondary-button" onClick={() => setCompactDialog(null)}>{t("cancel")}</button>
          <button
            type="submit"
            className={`primary-button${compactDialog.level === "urgent" ? " compact-confirm-urgent" : ""}`}
            disabled={compactBlocked || compactingCurrent}
          >
            {t("compactDialogConfirm")}
          </button>
        </div>
      </form>
    </div>
  );
  const nameDialogContent = nameDialog && (
    <div
      className="name-dialog-backdrop"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) setNameDialog(null);
      }}
    >
      <form
        className="name-dialog"
        role="dialog"
        aria-modal="true"
        aria-labelledby="name-dialog-title"
        onSubmit={(event) => void submitNameDialog(event)}
        onKeyDown={(event) => {
          if (event.key === "Escape") setNameDialog(null);
        }}
      >
        <div className="name-dialog-icon">
          {nameDialog === "project" ? <FolderPlus size={19} /> : nameDialog === "folder" ? <Folder size={19} /> : <FilePlus2 size={19} />}
        </div>
        <h2 id="name-dialog-title">{nameDialog === "project" ? t("createProject")
          : nameDialog === "folder" ? t("createFolder")
            : t("createFile")}</h2>
        <p>{nameDialog === "project" ? t("createProjectDescription")
          : fileParentDirectory
            ? t(nameDialog === "folder" ? "createFolderInFolder" : "createFileInFolder", { folder: fileParentDirectory })
            : t(nameDialog === "folder" ? "createFolderDescription" : "createFileDescription")}</p>
        <label htmlFor="name-dialog-input">{nameDialog === "project" ? t("projectName") : t("fileName")}</label>
        <input
          id="name-dialog-input"
          autoFocus
          required
          value={nameDraft}
          onChange={(event) => setNameDraft(event.target.value)}
          placeholder={nameDialog === "project" ? "my-project" : nameDialog === "folder" ? "new-folder" : "notes.md"}
          spellCheck={false}
        />
        <div className="name-dialog-actions">
          <button type="button" className="secondary-button" onClick={() => setNameDialog(null)}>{t("cancel")}</button>
          <button type="submit" className="primary-button" disabled={!nameDraft.trim()}>
            {nameDialog === "project" ? t("createProject") : nameDialog === "folder" ? t("createFolder") : t("createFile")}
          </button>
        </div>
      </form>
    </div>
  );
  const deleteDialogContent = deleteDialog && project && (
    <div
      className="name-dialog-backdrop"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) setDeleteDialog(null);
      }}
    >
      <section
        className="name-dialog"
        role="alertdialog"
        aria-modal="true"
        aria-labelledby="delete-dialog-title"
        aria-describedby="delete-dialog-description"
        onKeyDown={(event) => {
          if (event.key === "Escape") setDeleteDialog(null);
        }}
      >
        <div className="name-dialog-icon danger-dialog-icon"><Trash2 size={19} /></div>
        <h2 id="delete-dialog-title">{t(deleteDialog.kind === "session"
          ? "confirmDeleteSessionTitle"
          : deleteDialog.directory ? "confirmDeleteFolderTitle" : "confirmDeleteFileTitle")}</h2>
        <p id="delete-dialog-description">
          {deleteDialog.kind === "session"
            ? t("confirmDeleteSessionDescription", { name: deleteDialog.name })
            : t(deleteDialog.directory ? "confirmDeleteFolderDescription" : "confirmDeleteFileDescription", { file: deleteDialog.path, project: project.name })}
        </p>
        <div className="name-dialog-actions">
          <button type="button" className="secondary-button" onClick={() => setDeleteDialog(null)}>{t("cancel")}</button>
          <button
            type="button"
            className="danger-button"
            onClick={() => void (deleteDialog.kind === "session"
              ? deleteSession(deleteDialog.sessionId)
              : deleteFile(deleteDialog.path))}
          >
            <Trash2 size={13} /> {t("delete")}
          </button>
        </div>
      </section>
    </div>
  );
  const renameDialogContent = renameDialog && project && (
    <div
      className="name-dialog-backdrop"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) setRenameDialog(null);
      }}
    >
      <form
        className="name-dialog"
        role="dialog"
        aria-modal="true"
        aria-labelledby="rename-dialog-title"
        onSubmit={(event) => void submitRenameSession(event)}
      >
        <div className="name-dialog-icon"><Pencil size={19} /></div>
        <h2 id="rename-dialog-title">{t("renameSession")}</h2>
        <p>{t("renameSessionDescription")}</p>
        <label htmlFor="rename-session-input">{t("sessionName")}</label>
        <input
          id="rename-session-input"
          value={renameDialog.name}
          maxLength={120}
          autoFocus
          onChange={(event) => setRenameDialog({ ...renameDialog, name: event.target.value })}
          onKeyDown={(event) => {
            if (event.key === "Escape") setRenameDialog(null);
          }}
        />
        <div className="name-dialog-actions">
          <button type="button" className="secondary-button" onClick={() => setRenameDialog(null)}>{t("cancel")}</button>
          <button type="submit" className="primary-button" disabled={!renameDialog.name.trim()}>
            <Save size={13} /> {t("save")}
          </button>
        </div>
      </form>
    </div>
  );
  const sessionCreateDialogContent = sessionCreateDialog && project && (
    <div
      className="name-dialog-backdrop"
      onMouseDown={(event) => { if (event.target === event.currentTarget) setSessionCreateDialog(null); }}
    >
      <form
        className="name-dialog"
        role="dialog"
        aria-modal="true"
        aria-labelledby="session-create-dialog-title"
        onSubmit={(event) => void submitSessionCreateDialog(event)}
      >
        <div className="name-dialog-icon"><MessageSquarePlus size={19} /></div>
        <h2 id="session-create-dialog-title">
          {sessionCreateDialog.kind === "continue" ? t("continueSession") : t("newSessionInGroup")}
        </h2>
        <p>
          {sessionCreateDialog.kind === "continue"
            ? t("continueSessionDescription", { title: sessionCreateDialog.source.title })
            : t("newSessionInGroupDescription", { group: sessionCreateDialog.group })}
        </p>
        <label htmlFor="session-create-input">{t("sessionName")}</label>
        <input
          id="session-create-input"
          value={sessionCreateDialog.name}
          maxLength={120}
          autoFocus
          onFocus={(event) => event.currentTarget.select()}
          onChange={(event) => setSessionCreateDialog({ ...sessionCreateDialog, name: event.target.value })}
          onKeyDown={(event) => { if (event.key === "Escape") setSessionCreateDialog(null); }}
        />
        <div className="name-dialog-actions">
          <button type="button" className="secondary-button" onClick={() => setSessionCreateDialog(null)}>{t("cancel")}</button>
          <button type="submit" className="primary-button" disabled={!sessionCreateDialog.name.trim()}>
            <MessageSquarePlus size={13} /> {t("createSessionAction")}
          </button>
        </div>
      </form>
    </div>
  );
  const sessionGroupDialogContent = sessionGroupDialog && project && (
    <div
      className="name-dialog-backdrop"
      onMouseDown={(event) => { if (event.target === event.currentTarget) setSessionGroupDialog(null); }}
    >
      <form
        className="name-dialog"
        role="dialog"
        aria-modal="true"
        aria-labelledby="session-group-dialog-title"
        onSubmit={(event) => void submitSessionGroupDialog(event)}
      >
        <div className="name-dialog-icon"><FolderInput size={19} /></div>
        <h2 id="session-group-dialog-title">
          {sessionGroupDialog.kind === "session" ? t("moveSessionToGroup") : t("renameSessionGroup")}
        </h2>
        <p>
          {sessionGroupDialog.kind === "session"
            ? t("moveSessionToGroupDescription", { title: sessionGroupDialog.title })
            : t("renameSessionGroupDescription")}
        </p>
        <label htmlFor="session-group-input">{t("sessionGroup")}</label>
        <input
          id="session-group-input"
          value={sessionGroupDialog.name}
          list="session-group-options"
          maxLength={80}
          placeholder={t("sessionGroupPlaceholder")}
          autoFocus
          onChange={(event) => setSessionGroupDialog({ ...sessionGroupDialog, name: event.target.value })}
          onKeyDown={(event) => { if (event.key === "Escape") setSessionGroupDialog(null); }}
        />
        <datalist id="session-group-options">
          {sessionGroups.groups.map(({ name }) => <option key={name} value={name} />)}
        </datalist>
        <p className="name-dialog-hint">
          {sessionGroupDialog.kind === "session" ? t("sessionGroupHint") : t("renameSessionGroupHint")}
        </p>
        <div className="name-dialog-actions">
          <button type="button" className="secondary-button" onClick={() => setSessionGroupDialog(null)}>{t("cancel")}</button>
          <button type="submit" className="primary-button"><Save size={13} /> {t("save")}</button>
        </div>
      </form>
    </div>
  );
  const contractorDialogCandidates = contractorDialog && project
    ? project.sessions.filter((item) => (item.backend ?? "opencode") === "opencode"
      && !project.sessions.some((codex) => codex.id !== contractorDialog.codexSessionId && codex.codexContractorSessionId === item.id))
    : [];
  const contractorModelParts = contractorDialog ? splitModelVariant(contractorDialog.model) : { model: "" };
  const contractorModelEntry = contractorCatalog.find((entry) => entry.id === contractorModelParts.model);
  const contractorModelIds = Array.from(new Set([
    ...(contractorModelParts.model ? [contractorModelParts.model] : []),
    ...contractorCatalog.map((entry) => entry.id),
  ]));
  const contractorVariantIds = Array.from(new Set([
    "default",
    ...(contractorModelEntry?.variants ?? []).filter((variant) => variant !== "default"),
    ...(contractorModelParts.variant ? [contractorModelParts.variant] : []),
  ]));
  const contractorVariantValue = contractorModelParts.variant && contractorModelParts.variant !== "default"
    ? contractorModelParts.variant
    : "default";
  const contractorDialogContent = contractorDialog && project && (
    <div
      className="name-dialog-backdrop"
      onMouseDown={(event) => { if (event.target === event.currentTarget) setContractorDialog(null); }}
    >
      <form
        className="name-dialog contractor-dialog"
        role="dialog"
        aria-modal="true"
        aria-labelledby="contractor-dialog-title"
        onSubmit={(event) => void submitContractorDialog(event)}
      >
        <div className="name-dialog-icon"><Lock size={19} /></div>
        <h2 id="contractor-dialog-title">{t("codexContractorTitle")}</h2>
        <p>{t("codexContractorDescription", { title: contractorDialog.title })}</p>
        <label htmlFor="contractor-select">{t("codexContractorTitle")}</label>
        <select
          id="contractor-select"
          value={contractorDialog.selectedId}
          autoFocus
          onChange={(event) => {
            const selectedId = event.target.value;
            setContractorDialog({
              ...contractorDialog,
              selectedId,
              model: selectedId && !contractorDialog.selectedId ? (project.model || contractorDialog.model) : contractorDialog.model,
            });
          }}
        >
          <option value="">{t("codexContractorNone", { model: project.model })}</option>
          {contractorDialogCandidates.map((item) => (
            <option key={item.id} value={item.id}>{item.title}</option>
          ))}
        </select>
        {contractorDialogCandidates.length === 0 && <p className="name-dialog-hint">{t("codexContractorNoSessions")}</p>}
        {contractorDialog.selectedId && (
          <div className="contractor-model-fields">
            <label htmlFor="contractor-model-select">{t("contractorModelLabel")}</label>
            <select
              id="contractor-model-select"
              value={contractorModelParts.model}
              onChange={(event) => {
                const nextModel = event.target.value;
                const entry = contractorCatalog.find((item) => item.id === nextModel);
                const currentVariant = contractorModelParts.variant;
                const keepVariant = currentVariant && currentVariant !== "default" && entry?.variants.includes(currentVariant)
                  ? currentVariant
                  : undefined;
                setContractorDialog({
                  ...contractorDialog,
                  model: keepVariant ? `${nextModel}#${keepVariant}` : nextModel,
                });
              }}
            >
              {contractorModelIds.length === 0 && <option value={contractorModelParts.model}>{contractorModelParts.model}</option>}
              {contractorModelIds.map((id) => <option key={id} value={id}>{id}</option>)}
            </select>
            {contractorVariantIds.length > 1 && (
              <>
                <label htmlFor="contractor-variant-select">{t("modelVariant")}</label>
                <select
                  id="contractor-variant-select"
                  value={contractorVariantValue}
                  onChange={(event) => {
                    const variant = event.target.value;
                    setContractorDialog({
                      ...contractorDialog,
                      model: variant === "default"
                        ? contractorModelParts.model
                        : `${contractorModelParts.model}#${variant}`,
                    });
                  }}
                >
                  {contractorVariantIds.map((variant) => (
                    <option key={variant} value={variant}>
                      {variant === contractorModelEntry?.defaultVariant ? `${variant} · ${t("codexEffortDefault")}` : variant}
                    </option>
                  ))}
                </select>
              </>
            )}
            {contractorCatalogLoading && <p className="name-dialog-hint">{t("contractorModelLoading")}</p>}
            {!contractorCatalogLoading && contractorCatalog.length === 0 && (
              <p className="name-dialog-hint">{t("contractorModelNoCatalog")}</p>
            )}
          </div>
        )}
        <p className="name-dialog-hint">{t("codexContractorHint")}</p>
        <div className="name-dialog-actions">
          <button type="button" className="secondary-button" onClick={() => setContractorDialog(null)}>{t("cancel")}</button>
          <button type="submit" className="primary-button"><Save size={13} /> {t("save")}</button>
        </div>
      </form>
    </div>
  );
  const pairingSeconds = syncInfo?.pairingExpiresAt
    ? Math.max(0, Math.ceil((syncInfo.pairingExpiresAt - syncClock) / 1000))
    : 0;
  const keepAliveDialogContent = keepAliveDialog && (
    <div
      className="name-dialog-backdrop sync-backdrop"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) setKeepAliveDialog(false);
      }}
    >
      <section
        className="sync-dialog keep-alive-dialog"
        role="dialog"
        aria-modal="true"
        aria-labelledby="keep-alive-dialog-title"
        onKeyDown={(event) => {
          if (event.key === "Escape") setKeepAliveDialog(false);
        }}
      >
        <div className="sync-dialog-header">
          <div className="sync-dialog-heading">
            <div className="sync-dialog-icon"><Pin size={18} /></div>
            <div>
              <h2 id="keep-alive-dialog-title">{t("keepSbxAliveDialogTitle")}</h2>
              <p>{t("keepSbxAliveDialogDescription")}</p>
            </div>
          </div>
          <button className="plain-button" onClick={() => setKeepAliveDialog(false)} title={t("closeFile")}><X size={16} /></button>
        </div>
        <div className="keep-alive-list">
          {state?.projects.length ? state.projects.map((item) => {
            const enabled = item.keepSandboxAlive === true;
            return (
              <div key={item.name} className="keep-alive-row">
                <div className="keep-alive-row-text">
                  <strong>{item.name}</strong>
                </div>
                <button
                  type="button"
                  className={`sync-permission-toggle${enabled ? " enabled" : ""}`}
                  aria-pressed={enabled}
                  title={enabled ? t("keepSbxAliveHintOn") : t("keepSbxAliveHintOff")}
                  aria-label={`${t("keepSbxAlive")}: ${item.name}`}
                  onClick={() => void setProjectKeepAlive(item.name, !enabled)}
                >
                  <span className="switch"><span /></span>
                  <span>{t("keepSbxAlive")}</span>
                </button>
              </div>
            );
          }) : <p className="keep-alive-empty">{t("keepSbxAliveEmpty")}</p>}
        </div>
      </section>
    </div>
  );
  const authDialogContent = authDialog && (
    <>
      <div
        className="name-dialog-backdrop sync-backdrop"
        onMouseDown={(event) => {
          if (event.target === event.currentTarget) setAuthDialog(false);
        }}
      >
        <section className="sync-dialog auth-dialog" role="dialog" aria-modal="true" aria-labelledby="auth-dialog-title">
          <div className="sync-dialog-header">
            <div className="sync-dialog-heading">
              <div className="sync-dialog-icon"><KeyRound size={18} /></div>
              <div>
                <h2 id="auth-dialog-title">{t(activeBackend === "gemini" ? "geminiAuthTitle" : "connectTitle")}</h2>
                <p>{t(activeBackend === "gemini" ? "geminiAuthDescription" : "connectDescription")}</p>
              </div>
            </div>
            <button className="plain-button" onClick={() => setAuthDialog(false)} title={t("closeFile")}><X size={16} /></button>
          </div>
          {authLoading ? (
            <div className="auth-loading"><LoaderCircle className="spin" size={15} /> {t("authChecking")}</div>
          ) : authInfo ? (
            <div className="auth-content">
              <div className="auth-grid">
                <div><span>{t("authMode")}</span><strong>{authInfo.mode === "sandbox" ? "SBX" : t("modeLocal")}</strong></div>
                <div><span>{t("authModels")}</span><strong>{authInfo.models.total}</strong></div>
                {authInfo.hostVersion && <div><span>{t("authHostVersion")}</span><strong>{authInfo.hostVersion}</strong></div>}
                {authInfo.mode === "sandbox" && authInfo.sandboxVersion && <div><span>{t("authSandboxVersion")}</span><strong>{authInfo.sandboxVersion}</strong></div>}
                <div><span>{t("authServerCredentials")}</span><strong>{authInfo.serverCredentials.join(", ") || t("authNone")}</strong></div>
                <div><span>{t("authHostCredentials")}</span><strong>{authInfo.hostCredentials.join(", ") || t("authNone")}</strong></div>
                {authInfo.hostV1Credentials?.length ? (
                  <div>
                    <span>{t("authHostV1Credentials")}</span>
                    <strong>{authInfo.hostV1Credentials.join(", ")}{authInfo.hostV1OpencodeType ? ` (${authInfo.hostV1OpencodeType})` : ""}</strong>
                  </div>
                ) : null}
                <div><span>{t("authHostEnv")}</span><strong>{authInfo.hostEnv.join(", ") || t("authNone")}</strong></div>
                {authInfo.mode === "sandbox" && (
                  <div><span>{t("authSandboxCredentials")}</span><strong>{(authInfo.sandboxCredentials ?? []).join(", ") || t("authNone")}</strong></div>
                )}
                {authInfo.mode === "sandbox" && (
                  <div><span>{t("authSandboxEnv")}</span><strong>{(authInfo.sandboxEnv ?? []).join(", ") || t("authNone")}</strong></div>
                )}
              </div>
              {(authInfo.hostCredentialsError || authInfo.sandboxCredentialsError) && (
                <div className="auth-errors">
                  {authInfo.hostCredentialsError && <p><b>host:</b> {authInfo.hostCredentialsError}</p>}
                  {authInfo.sandboxCredentialsError && <p><b>sandbox:</b> {authInfo.sandboxCredentialsError}</p>}
                </div>
              )}
              <div className="auth-providers">
                {authInfo.models.providers.map((provider) => (
                  <span key={provider.id} className="auth-provider-chip">{provider.id} <b>{provider.count}</b></span>
                ))}
              </div>
              <div className="auth-commands">
                <div className="sync-field-label">{t("authHowTo")}</div>
                {activeBackend === "gemini" ? (
                  <>
                    <code>agy login</code>
                    <code>agy login --status</code>
                    <p>{t("geminiAuthNote")}</p>
                  </>
                ) : (
                  <>
                    <code>opencode auth login</code>
                    {authInfo.mode === "sandbox" && authInfo.sandboxName && <code>sbx exec -it {authInfo.sandboxName} opencode auth login</code>}
                    <code>printf '%s' "$OPENCODE_API_KEY" | sbx secret set-custom --host opencode.ai --env OPENCODE_API_KEY --value-stdin</code>
                    {authInfo.mode === "sandbox" && authInfo.sandboxName && (
                      <code>printf '%s' "$OPENCODE_API_KEY" | sbx secret set-custom --sandbox {authInfo.sandboxName} --host opencode.ai --env OPENCODE_API_KEY --value-stdin</code>
                    )}
                    <p>{t("authSecretNote")}</p>
                  </>
                )}
              </div>
              <div className="auth-actions">
                <button className="secondary-button" onClick={() => void loadAuthInfo()}>
                  <RefreshCw size={13} /> {t("authRefresh")}
                </button>
                <button className="secondary-button" onClick={() => void restartOpenCodeServer()}>
                  <RefreshCw size={13} /> {t("authRestartServer")}
                </button>
              </div>
            </div>
          ) : (
            <div className="auth-loading">{t("authUnavailable")}</div>
          )}
        </section>
      </div>
    </>
  );

  const syncDialogContent = syncDialog && (
    <>
      <div
        className="name-dialog-backdrop sync-backdrop"
        onMouseDown={(event) => {
          if (event.target === event.currentTarget) closeSyncDialog();
        }}
      >
        <section className="sync-dialog" role="dialog" aria-modal="true" aria-labelledby="sync-dialog-title">
        <div className="sync-dialog-header">
          <div className="sync-dialog-heading">
            <div className="sync-dialog-icon"><Smartphone size={18} /></div>
            <div>
              <h2 id="sync-dialog-title">{t("mobileSync")}</h2>
              <p>{t("mobileSyncDescription")}</p>
            </div>
          </div>
          <button className="plain-button" onClick={closeSyncDialog} title={t("closeFile")}><X size={16} /></button>
        </div>
        <div className="sync-controls">
          <span className={`sync-state ${syncInfo?.enabled ? "active" : ""}`}>
            <span />{t(syncInfo?.enabled ? "syncRunning" : "syncStopped")}
          </span>
          {syncInfo?.enabled
            ? <button className="secondary-button" onClick={() => void runSyncAction(() => window.opencode.stopSync())}>{t("stopSharing")}</button>
            : <button className="primary-button" onClick={() => void runSyncAction(() => window.opencode.startSync())}>{t("startSharing")}</button>}
          <button
            className="secondary-button"
            onClick={() => void runAction(async () => {
              const result = await window.opencode.allowSyncFirewall();
              if (!result.ok) throw new Error(result.error ?? "Firewall setup failed.");
              setStatus(t("firewallRuleAdded"));
            })}
          >
            {t("allowFirewall")}
          </button>
        </div>
        {syncInfo?.enabled && (
          <div className="sync-content">
            <div className="sync-pairing-card">
              <div className="sync-qr-frame">
                {syncQr
                  ? <img src={syncQr} alt={t("mobileSync")} />
                  : syncInfo.pairingCode
                    ? <div className="sync-qr-placeholder"><LoaderCircle className="spin" size={22} /></div>
                    : <span className="sync-qr-placeholder-text">{t("pairingCodeUnavailable")}</span>}
              </div>
              <div className="sync-code-label">{t("pairingCode")}</div>
              <div className="sync-code">{syncInfo.pairingCode
                ? `${syncInfo.pairingCode.slice(0, 4)}-${syncInfo.pairingCode.slice(4)}`
                : "--------"}</div>
              {syncInfo.pairingCode
                ? <div className="sync-expiry">{t("pairingCodeCountdown", { seconds: pairingSeconds })}</div>
                : <div className="sync-expiry expired">{t("pairingCodeExpired")}</div>}
              <button
                className="secondary-button sync-refresh-button"
                onClick={() => void runSyncAction(async () => window.opencode.refreshSyncCode())}
              >
                <RefreshCw size={13} /> {t("refreshPairingCode")}
              </button>
            </div>
            <div className="sync-manual">
              <div className="sync-field-label">{t("syncAddresses")}</div>
              {syncInfo.addresses.length > 1
                ? <select value={syncAddress} onChange={(event) => setSyncAddress(event.target.value)}>
                  {syncInfo.addresses.map((address) => <option key={address} value={address}>{address}:{syncInfo.port}</option>)}
                </select>
                : <code>{syncAddress ? `${syncAddress}:${syncInfo.port}` : t("syncNoNetwork")}</code>}
              {syncInfo.remoteAddresses.length > 0 && <>
                <div className="sync-field-label">{t("syncRemoteAddresses")}</div>
                <code>{syncInfo.remoteAddresses.map((address) => `${address}:${syncInfo.port}`).join("  ·  ")}</code>
                <p>{t("syncRemoteHint")}</p>
              </>}
              <div className="sync-field-label">{t("syncCertificateFingerprint")}</div>
              <code className="sync-fingerprint">{syncInfo.certificateFingerprint.match(/.{1,4}/g)?.join(" ")}</code>
              <p>{t("syncScanQr")}</p>
              <p>{t("syncSameNetwork")}</p>
            </div>
          </div>
        )}
        <div className="sync-devices">
          <div className="sync-devices-title">{t("pairedDevices")} <span>{syncInfo?.devices.length ?? 0}</span></div>
          {syncInfo?.devices.length
            ? syncInfo.devices.map((device) => (
              <div key={device.id} className="sync-device-row">
                <Smartphone size={15} />
                <div className="sync-device-details">
                  <span className="sync-device-name">{device.name}</span>
                  <span className={`sync-device-status ${device.connected ? "connected" : ""}`}>
                    <span />{t(device.connected ? "deviceOnline" : "deviceOffline")}
                  </span>
                  {device.lastAddress && <span className="sync-device-address">{t("connectedVia", { address: device.lastAddress })}</span>}
                </div>
                <div className="sync-device-actions">
                  <button
                    type="button"
                    role="switch"
                    aria-checked={device.canSendPrompts}
                    className={`sync-permission-toggle ${device.canSendPrompts ? "enabled" : ""}`}
                    onClick={() => setDevicePromptPermission(device, !device.canSendPrompts)}
                    title={t("mobilePromptPermission")}
                  >
                    <span className="switch"><span /></span>
                    {t(device.canSendPrompts ? "mobilePromptsAllowed" : "mobilePromptsBlocked")}
                  </button>
                  <button
                    type="button"
                    className="sync-test-notification-button"
                    onClick={() => void testSyncNotification(device)}
                    disabled={!device.connected}
                    title={t("testNotificationHint")}
                  >
                    <Bell size={11} /> {t("testNotification")}
                  </button>
                  <button className="sync-revoke-button" onClick={() => void runSyncAction(() => window.opencode.revokeSyncDevice(device.id))}>
                    {t("revokeDevice")}
                  </button>
                </div>
              </div>
            ))
            : <p className="sync-empty-devices">{t("noPairedDevices")}</p>}
        </div>
        {syncTestMessage && <p className="sync-test-message">{syncTestMessage}</p>}
        </section>
      </div>
      {pendingPromptPermission && (
        <div className="name-dialog-backdrop permission-backdrop">
          <section className="name-dialog" role="alertdialog" aria-modal="true" aria-labelledby="permission-dialog-title">
            <div className="name-dialog-icon danger-dialog-icon"><Smartphone size={19} /></div>
            <h2 id="permission-dialog-title">{t("allowMobilePromptsTitle")}</h2>
            <p>{t("allowMobilePromptsDescription", { device: pendingPromptPermission.name })}</p>
            <div className="name-dialog-actions">
              <button type="button" className="secondary-button" onClick={() => setPendingPromptPermission(null)}>{t("cancel")}</button>
              <button type="button" className="danger-button" onClick={confirmDevicePromptPermission}>{t("allowMobilePrompts")}</button>
            </div>
          </section>
        </div>
      )}
    </>
  );

  const sessionTabStatus = (tab: SessionTab): { working: boolean; unread: boolean; needsInput: boolean } => {
    const active = project?.name === tab.projectName && session?.id === tab.sessionId;
    const tabState = v2Snapshots[chatV2Key(tab.projectName, tab.sessionId)]?.state ?? (active ? v2SessionState : undefined);
    const needsInput = Boolean(tabState && (
      tabState.status === "needs-input" ||
      tabState.pendingPermissions.length > 0 ||
      tabState.pendingQuestions.length > 0
    ));
    const working = Boolean(tabState && (
      tabState.status === "running" || tabState.status === "starting" || tabState.status === "waiting" ||
      tabState.subagents?.some((subagent) => subagent.status === "running" || subagent.status === "waiting") ||
      tabState.backgroundJobs?.some((job) => job.status === "running")
    ));
    const unread = unreadSessions.has(sessionReadKey(tab.projectName, tab.sessionId));
    return { working, unread, needsInput };
  };

  const renderSessionTab = (tab: SessionTab, inMenu = false) => {
    const active = project?.name === tab.projectName && session?.id === tab.sessionId;
    const tabProject = state?.projects.find((item) => item.name === tab.projectName);
    const title = tabProject?.sessions.find((entry) => entry.id === tab.sessionId)?.title ?? t("sessionNotFound");
    const key = `${tab.projectName}::${tab.sessionId}`;
    const close = () => closeSessionTab(tab.projectName, tab.sessionId);
    const { working, unread, needsInput } = sessionTabStatus(tab);
    const status = needsInput
      ? <span className="session-tab-status needs-input" title={t("sessionTabNeedsInput")} aria-label={t("sessionTabNeedsInput")}><TriangleAlert size={12} /></span>
      : working
        ? <span className="session-tab-status" title={t("sessionTabWorking")} aria-label={t("sessionTabWorking")}><LoaderCircle className="spin" size={11} /></span>
        : unread
          ? <span className="session-tab-status" title={t("unreadMessages")} aria-label={t("unreadMessages")}><span className="session-tab-unread-dot" /></span>
          : null;
    if (inMenu) {
      return (
        <div key={key} className={`session-tab-menu-item ${active ? "active" : ""}${needsInput ? " needs-input" : ""}`}>
          <button type="button" role="menuitem" className="session-tab-menu-main" title={`${tab.projectName} · ${title}`} onClick={() => void openSessionTab(tab)}>
            <span className="session-tab-project">{tab.projectName}</span>
            <span className="session-tab-title">{title}</span>
          </button>
          {status}
          <button type="button" className="session-tab-close" title={t("closeSessionTab")} aria-label={`${t("closeSessionTab")}: ${title}`} onClick={(event) => { event.stopPropagation(); close(); }}>
            <X size={12} />
          </button>
        </div>
      );
    }
    return (
      <div
        key={key}
        className={`session-tab ${active ? "active" : ""}${needsInput ? " needs-input" : ""}`}
        onMouseDown={(event) => { if (event.button === 1) event.preventDefault(); }}
        onAuxClick={(event) => {
          if (event.button === 1) {
            event.preventDefault();
            event.stopPropagation();
            close();
          }
        }}
      >
        <button type="button" role="tab" aria-selected={active} className="session-tab-main" title={`${tab.projectName} · ${title}`} onClick={() => void openSessionTab(tab)}>
          <span className="session-tab-project">{tab.projectName}</span>
          <span className="session-tab-title">{title}</span>
        </button>
        {status}
        <button type="button" className="session-tab-close" title={t("closeSessionTab")} aria-label={`${t("closeSessionTab")}: ${title}`} onClick={(event) => { event.stopPropagation(); close(); }}>
          <X size={12} />
        </button>
      </div>
    );
  };
  const hiddenTabNeedsInput = hiddenSessionTabs.some((tab) => sessionTabStatus(tab).needsInput);
  const hiddenTabWorking = hiddenSessionTabs.some((tab) => sessionTabStatus(tab).working);
  const hiddenTabUnread = hiddenSessionTabs.some((tab) => {
    const status = sessionTabStatus(tab);
    return !status.working && !status.needsInput && status.unread;
  });
  const sessionTabsBar = validSessionTabs.length > 0 && (
    <div className="session-tab-bar" role="tablist" aria-label={t("sessionTabs")}>
      <div className="session-tabs-scroll">
        {visibleSessionTabs.map((tab) => renderSessionTab(tab))}
      </div>
      {hiddenSessionTabs.length > 0 && (
        <div className="session-tab-more" ref={tabMenuRef}>
          <button
            type="button"
            className={`session-tab-more-button ${tabMenuOpen ? "active" : ""}${hiddenTabNeedsInput ? " needs-input" : ""}`}
            title={hiddenTabNeedsInput ? t("sessionTabNeedsInput") : t("moreSessionTabs")}
            aria-label={hiddenTabNeedsInput ? t("sessionTabNeedsInput") : t("moreSessionTabs")}
            aria-haspopup="menu"
            aria-expanded={tabMenuOpen}
            onClick={() => setTabMenuOpen((open) => !open)}
          >
            {hiddenTabNeedsInput
              ? <TriangleAlert size={14} />
              : hiddenTabWorking
                ? <LoaderCircle className="spin" size={13} />
                : <MoreHorizontal size={16} />}
            {!hiddenTabNeedsInput && !hiddenTabWorking && hiddenTabUnread && <span className="session-tab-unread-dot" />}
            <span>{hiddenSessionTabs.length}</span>
          </button>
          {tabMenuOpen && (
            <div className="session-tab-menu" role="menu">
              {hiddenSessionTabs.map((tab) => renderSessionTab(tab, true))}
            </div>
          )}
        </div>
      )}
    </div>
  );
  const renderProjectRow = (item: Project) => {
    const hasUnread = item.sessions.some((entry) => unreadSessions.has(sessionReadKey(item.name, entry.id)));
    const selected = item.name === project?.name;
    const favorite = item.favorite === true;
    const favoriteLabel = t(favorite ? "unfavoriteProject" : "favoriteProject");
    return (
      <div key={item.name} className={`project-row-item${selected ? " selected" : ""}${hasUnread ? " unread" : ""}`}>
        <button
          type="button"
          className={`project-row ${selected ? "selected" : ""} ${hasUnread ? "unread" : ""}`}
          onClick={() => void openProject(item.name)}
        >
          <Folder size={16} /><span className="project-row-name">{item.name}</span>
          {item.keepSandboxAlive && <Pin className="project-keepalive-pin" size={12} aria-label={t("keepSbxAlive")} />}
          {hasUnread && <span className="unread-indicator" title={t("unreadMessages")} />}
        </button>
        <button
          type="button"
          className={`project-favorite-button ${favorite ? "active" : ""}`}
          title={favoriteLabel}
          aria-label={`${favoriteLabel}: ${item.name}`}
          aria-pressed={favorite}
          onClick={() => void toggleProjectFavorite(item.name, !favorite)}
        >
          <Star size={14} fill={favorite ? "currentColor" : "none"} />
        </button>
      </div>
    );
  };
  const sbxMiniRow = (
    <div className="sbx-mini-row">
      <span className={`sbx-mini-status ${executionStatusClass}`}>{executionLabel}</span>
      <button
        type="button"
        className={`sandbox-toggle sbx-mini-switch ${sandbox ? "checked" : ""}`}
        onClick={toggleSandbox}
        disabled={v2RunActive}
        title={sandbox ? t("switchToLocal") : t("switchToSbx")}
        aria-label={sandbox ? t("switchToLocal") : t("switchToSbx")}
        aria-pressed={sandbox}
      >
        <span className="switch"><span /></span>
      </button>
      <button
        type="button"
        className={`sbx-mini-toggle ${sbxDetailsOpen ? "open" : ""}`}
        onClick={() => setSbxDetailsOpen((open) => !open)}
        aria-expanded={sbxDetailsOpen}
        title={sbxDetailsOpen ? t("hideSbxDetails") : t("showSbxDetails")}
        aria-label={sbxDetailsOpen ? t("hideSbxDetails") : t("showSbxDetails")}
      >
        <ChevronRight size={14} />
      </button>
    </div>
  );

  if (!state) return <div className="loading"><LoaderCircle className="spin" /> {t("loadingWorkspace")}</div>;

  if (!state.workspacePath) {
    return (
      <main className="setup-shell">
        <header className="setup-topbar">
          <div className="brand"><div className="brand-mark small"><Terminal size={17} /></div><span>opencode<span className="brand-light"> manager</span></span></div>
          <div className="setup-topbar-right">
            {languageControl}
            {syncButton}
            <button className="icon-button update-button" title={t("checkForUpdates")} onClick={checkUpdates} disabled={updateBusy}>
              {updateBusy ? <LoaderCircle className="spin" size={16} /> : <RefreshCw size={16} />}
              <span>v{state.version}</span>
            </button>
          </div>
        </header>
        <div className="setup-card">
          <div className="brand-mark"><Terminal size={24} /></div>
          <div className="eyebrow">{t("workspaceEyebrow")}</div>
          <h1>{t("setupHeadingLineOne")}<br />{t("setupHeadingLineTwo")}</h1>
          <p>{t("selectOpenCodeFolder")}</p>
          <button className="primary-button setup-button" onClick={chooseWorkspace}>
            {t("chooseFolder")} <ArrowUp size={16} />
          </button>
          <div className={`setup-note ${state.gitBashInstalled ? "ok" : "warning"}`}>
            <span className="status-dot" />
            {state.gitBashInstalled ? t("gitBashDetected") : t("gitBashMissing")}
          </div>
          {error && <div className="error-box">{error}</div>}
        </div>
        {syncDialogContent}
        <div className="setup-decoration decoration-one" />
        <div className="setup-decoration decoration-two" />
      </main>
    );
  }

  if (!selectedProject || !project) {
    return (
      <div className="app-shell">
        <header className="topbar">
          <div className="brand"><div className="brand-mark small"><Terminal size={17} /></div><span>opencode<span className="brand-light"> manager</span></span></div>
          <div className="topbar-right">
            {languageControl}
            {syncButton}
            <span className={`environment-pill ${state.gitBashInstalled && environment?.opencode ? "good" : "bad"}`}>
                <span className="status-dot" /> {!state.gitBashInstalled ? t("gitBashMissing") : !environment?.opencode ? t("openCodeNotFound") : t("openCodeReady")}
            </span>
            {state.workspacePath && (
              <>
                <span
                  className={`environment-pill codex ${environment === null ? "checking" : environment.codex ? "good" : "bad"}`}
                  title={environment?.codexDiagnostic}
                >
                  <span className="status-dot" /> {environment === null ? t("codexChecking") : environment.codex ? t("codexReady") : t("codexNotFound")}
                </span>
                <span
                  className={`environment-pill gemini ${environment === null ? "checking" : environment.gemini ? (environment.geminiSignedIn === false ? "bad" : "good") : "bad"}`}
                  title={environment?.geminiDiagnostic}
                >
                  <span className="status-dot" /> {environment === null ? t("geminiChecking") : environment.gemini ? (environment.geminiSignedIn === false ? t("geminiSignIn") : t("geminiReady")) : t("geminiNotFound")}
                </span>
              </>
            )}
            <button className="icon-button update-button" title={t("checkForUpdates")} onClick={checkUpdates} disabled={updateBusy}>
              {updateBusy ? <LoaderCircle className="spin" size={16} /> : <RefreshCw size={16} />}
              <span>v{state.version}</span>
            </button>
          </div>
        </header>
        <aside className="project-sidebar">
          <div className="sidebar-heading"><span>{t("workspace")}</span><button className="plain-button" onClick={chooseWorkspace} title={t("changeProjectsFolder")}><Settings2 size={15} /></button></div>
          <button className="workspace-location" onClick={chooseWorkspace}><Folder size={15} />{state.workspacePath}</button>
          <div className="sidebar-section-title"><span>{t("projects")}</span><button className="plain-button" onClick={createProject} title={t("createProject")}><Plus size={16} /></button></div>
          <div className="project-list">
            {sortedProjects.map(renderProjectRow)}
            {state.projects.length === 0 && <div className="empty-sidebar">{t("emptyProjects")}</div>}
          </div>
          <button className="new-project-button" onClick={createProject}><FolderPlus size={16} /> {t("newProject")}</button>
          <div className={`sidebar-bottom sbx-drawer ${sbxDetailsOpen ? "open" : ""}`}>
            {sbxMiniRow}
            {sbxDetailsOpen && (
              <div className="sbx-drawer-body">
                <div className={`execution-mode ${executionStatusClass}`}>
                  <span>{t("openCodeExecution")}</span>
                  <strong>{executionLabel}</strong>
                </div>
                <button className={`sandbox-toggle ${sandbox ? "checked" : ""}`} onClick={toggleSandbox} disabled={v2RunActive}>
                  <span className="switch"><span /></span>
                  <span>{sandbox ? t("switchToLocal") : t("switchToSbx")}</span>
                </button>
                {!environment?.sandbox && <button className="sandbox-config" onClick={chooseSandboxExecutable} disabled={v2RunActive}>{t("selectSbxExecutable")}</button>}
                {!environment?.sandbox && environment?.sandboxDiagnostic && <details className="environment-details">
                  <summary>{t("sbxCheckDetails")}</summary><pre>{localizeProbeDiagnostic(environment.sandboxDiagnostic, language)}</pre>
                </details>}
                {!environment?.opencode && environment?.opencodeDiagnostic && <details className="environment-details">
                  <summary>{t("openCodeCheckDetails")}</summary><pre>{localizeProbeDiagnostic(environment.opencodeDiagnostic, language)}</pre>
                </details>}
                {!state.gitBashInstalled && <p className="mini-warning">{t("gitBashRequired")}</p>}
              </div>
            )}
          </div>
        </aside>
        <div className="welcome-shell">
          {sessionTabsBar}
          <main className="welcome-main">
            <div className="welcome-orbit"><div /><div /><div /><Terminal size={36} /></div>
            <span className="eyebrow">{t("readyWhenYouAre")}</span>
            <h1>{t("welcomeTitleLineOne")}<br /><em>{t("welcomeTitleLineTwo")}</em></h1>
            <p>{t("welcomeDescription")}</p>
            <button className="primary-button" onClick={createProject}><Plus size={17} /> {t("createProject")}</button>
            <div className="local-note"><GitBranch size={14} /> {t("localWorkspace")} <span>·</span> {formatProjectCount(state.projects.length, language)}</div>
          </main>
        </div>
        {nameDialogContent}
        {renameDialogContent}
        {sessionGroupDialogContent}
        {sessionCreateDialogContent}
        {contractorDialogContent}
        {syncDialogContent}
        {authDialogContent}
        {error && <div className="toast error-toast">{error}<button onClick={() => setError("")}><X size={14} /></button></div>}
        {status && <div className="toast status-toast">{status}{updateReady && <button className="restart-update" onClick={() => void installUpdate()}>{t("restartUpdate")}</button>}<button onClick={() => setStatus("")}><X size={14} /></button></div>}
      </div>
    );
  }

  const renderSessionRow = (item: Session) => {
    const readKey = sessionReadKey(project.name, item.id);
    const deleting = deletingSessions.has(readKey);
    const unread = !deleting && unreadSessions.has(readKey);
    const selected = item.id === session?.id;
    const menuOpen = sessionMenu?.kind === "session" && sessionMenu.sessionId === item.id;
    const backend = item.backend === "codex" ? "codex" : item.backend === "gemini" ? "gemini" : "opencode";
    const contractorOwner = project.sessions.find((entry) => entry.codexContractorSessionId === item.id);
    const codexContractor = item.codexContractorSessionId
      ? project.sessions.find((entry) => entry.id === item.codexContractorSessionId)
      : undefined;
    return (
      <div key={item.id} className={`session-row-item${deleting ? " deleting" : ""}${selected ? " selected" : ""}${menuOpen ? " menu-open" : ""}${contractorOwner ? " contractor" : ""}`} aria-busy={deleting || undefined}>
        <button
          className={`session-row ${selected ? "selected" : ""} ${unread ? "unread" : ""}${contractorOwner ? " contractor" : ""}`}
          disabled={deleting || Boolean(contractorOwner)}
          title={contractorOwner ? t("codexContractorLockedHint", { title: contractorOwner.title }) : undefined}
          onClick={() => void selectSession(item.id)}
        >
          {deleting
            ? <LoaderCircle className="spin" size={15} />
            : backend === "codex"
              ? <span className="session-backend-icon codex" title="Codex" aria-label="Codex">C</span>
              : backend === "gemini"
                ? <span className="session-backend-icon gemini" title="Gemini" aria-label="Gemini">G</span>
                : contractorOwner
                  ? <span className="session-backend-icon opencode contractor" title={t("codexContractorLockedHint", { title: contractorOwner.title })} aria-label="OpenCode contractor"><Lock size={11} /></span>
                  : <span className="session-backend-icon opencode" title="OpenCode" aria-label="OpenCode"><Terminal size={11} /></span>}
          <span className="session-row-title">{item.title}</span>
          {codexContractor && (
            <span className="session-contractor-mark" title={`${t("codexContractorFooter", { title: codexContractor.title, model: item.codexContractorModel ?? project.model })}`}>
              <Lock size={10} />
            </span>
          )}
          {unread && <span className="unread-indicator" title={t("unreadMessages")} />}
        </button>
        {!deleting && <button
          type="button"
          className={`session-menu-button ${menuOpen ? "active" : ""}`}
          title={t("sessionActions")}
          aria-label={`${t("sessionActions")}: ${item.title}`}
          aria-haspopup="menu"
          aria-expanded={menuOpen}
          onClick={(event) => toggleSessionMenu(event, { kind: "session", sessionId: item.id })}
        >
          <EllipsisVertical size={14} />
        </button>}
      </div>
    );
  };

  const renderFileEntry = (entry: FileEntry) => {
    const cacheKey = directoryCacheKey(project.name, entry.path);
    const isExpanded = expandedDirectories[cacheKey] ?? false;
    const children = directoryEntries[cacheKey];
    const isLoading = loadingDirectories[cacheKey] ?? false;
    return (
      <div className="file-tree-branch" key={entry.path}>
        <button
          type="button"
          title={entry.path}
          aria-expanded={entry.directory ? isExpanded : undefined}
          onClick={() => entry.directory ? void toggleDirectory(entry) : void openEntry(entry)}
          onContextMenu={(event) => {
            event.preventDefault();
            event.stopPropagation();
            setFileContext({
              x: event.clientX,
              y: event.clientY,
              entry,
              directory: entry.directory ? entry.path : entry.path.split("/").slice(0, -1).join("/"),
            });
          }}
          className={`file-row ${entry.directory ? "file-directory" : ""} ${openFile?.path === entry.path || openMedia?.path === entry.path ? "selected" : ""} ${fileClipboard?.mode === "cut" && fileClipboard.project === project.name && fileClipboard.path === entry.path ? "file-cut" : ""}`}
        >
          {entry.directory
            ? isLoading
              ? <LoaderCircle className="spin" size={13} />
              : isExpanded ? <ChevronDown size={13} /> : <ChevronRight size={13} />
            : <span className="file-tree-caret-spacer" aria-hidden="true" />}
          {entry.directory
            ? isExpanded ? <FolderOpen size={14} /> : <Folder size={14} />
            : <span className={`file-icon ${entry.name.endsWith(".md") ? "markdown" : ""}`}>{entry.name.split(".").pop()?.slice(0, 3).toUpperCase()}</span>}
          <span className="file-tree-name">{entry.name}</span>
        </button>

        {entry.directory && isExpanded && (
          <div className="file-tree-children" role="group">
            {isLoading
              ? <p className="empty-files">{t("loadingFiles")}</p>
              : children?.length
                ? children.map((child) => renderFileEntry(child))
                : children ? <p className="empty-files">{t("emptyFolder")}</p> : null}
          </div>
        )}
      </div>
    );
  };

  const menuSession = sessionMenu?.kind === "session" && project
    ? project.sessions.find((entry) => entry.id === sessionMenu.sessionId)
    : undefined;
  const menuContractorOwner = menuSession && project
    ? project.sessions.find((entry) => entry.codexContractorSessionId === menuSession.id)
    : undefined;
  const activeModelValue = activeBackend === "codex"
    ? (project.codexModel ?? "")
    : activeBackend === "gemini"
      ? (project.geminiModel ?? "")
      : project.model;
  const activeModelParts = splitModelVariant(activeModelValue);
  const codexEffectiveModel = project.codexModel || v2SessionState?.model?.id || "";
  const defaultCodexEntry = Object.values(modelEntries).find((entry) => entry.isDefault);
  const codexCatalogModelId = codexEffectiveModel || defaultCodexEntry?.id || "";
  const codexModelEntry = modelEntries[codexCatalogModelId];
  const geminiEffectiveModel = project.geminiModel || v2SessionState?.model?.id || "";
  const defaultGeminiEntry = Object.values(modelEntries).find((entry) => entry.isDefault);
  const geminiCatalogModelId = geminiEffectiveModel || defaultGeminiEntry?.id || "";
  const geminiModelEntry = modelEntries[geminiCatalogModelId];
  const activeModelVariants = activeBackend === "codex"
    ? (modelVariants[codexCatalogModelId] ?? [])
    : activeBackend === "gemini"
      ? (modelVariants[geminiCatalogModelId] ?? [])
      : (modelVariants[activeModelParts.model] ?? []);
  const codexDefaultEffort = modelDefaultVariants[codexCatalogModelId] ?? "";
  const codexSessionEffort = v2SessionState?.model?.variant ?? "";
  const codexCurrentEffort = project.codexEffort
    || (codexSessionEffort && activeBackend === "codex" && activeModelVariants.includes(codexSessionEffort) ? codexSessionEffort : "")
    || (codexDefaultEffort && activeModelVariants.includes(codexDefaultEffort) ? codexDefaultEffort : "")
    || activeModelVariants[0]
    || "";
  const geminiDefaultEffort = modelDefaultVariants[geminiCatalogModelId] ?? "";
  const geminiSessionEffort = v2SessionState?.model?.variant ?? "";
  const geminiCurrentEffort = project.geminiEffort
    || (geminiSessionEffort && activeBackend === "gemini" && activeModelVariants.includes(geminiSessionEffort) ? geminiSessionEffort : "")
    || (geminiDefaultEffort && activeModelVariants.includes(geminiDefaultEffort) ? geminiDefaultEffort : "")
    || activeModelVariants[0]
    || "";
  const activeContractor = activeBackend === "codex" && session?.codexContractorSessionId
    ? project.sessions.find((entry) => entry.id === session.codexContractorSessionId)
    : undefined;
  const codexDelegateModel = activeContractor && session?.codexContractorModel
    ? session.codexContractorModel
    : project.model;
  const activeAgentName = activeBackend === "codex" ? "Codex" : activeBackend === "gemini" ? "Gemini" : "OpenCode";
  const footerModelLabel = activeBackend === "codex"
    ? `${codexEffectiveModel || t("defaultCodexModel")}${codexCurrentEffort ? ` · ${codexCurrentEffort}` : ""}`
    : activeBackend === "gemini"
      ? `${geminiEffectiveModel || t("defaultGeminiModel")}${geminiCurrentEffort ? ` · ${geminiCurrentEffort}` : ""}`
      : (activeModelParts.model
        ? `${activeModelParts.model}${activeModelParts.variant && activeModelParts.variant !== "default" ? ` · ${activeModelParts.variant}` : ""}`
        : t("defaultModel"));

  return (
    <div
      className={`app-shell project-mode ${chatFullscreen ? "chat-fullscreen" : ""}${filesPanelResizing ? " files-resizing" : ""}${sidebarResizing ? " sidebar-resizing" : ""}`}
      style={{ "--files-panel-width": `${effectiveFilesPanelWidth}px` } as CSSProperties}
    >
      <header className="topbar">
        <div className="brand"><div className="brand-mark small"><Terminal size={17} /></div><span>opencode<span className="brand-light"> manager</span></span></div>
        <div className="breadcrumb"><button onClick={() => { setSelectedProject(null); setOpenFile(null); }}><ArrowLeft size={15} /> {t("projects")}</button><ChevronRight size={14} /><strong>{project.name}</strong></div>
        <div className="topbar-right">
          {languageControl}
          {syncButton}
          <span className={`environment-pill ${state.gitBashInstalled && environment?.opencode ? "good" : "bad"}`}><span className="status-dot" /> {!state.gitBashInstalled ? t("gitBashMissing") : !environment?.opencode ? t("openCodeNotFound") : t("openCodeReady")}</span>
          <span
            className={`environment-pill codex ${environment === null ? "checking" : environment.codex ? "good" : "bad"}`}
            title={environment?.codexDiagnostic}
          >
            <span className="status-dot" /> {environment === null ? t("codexChecking") : environment.codex ? t("codexReady") : t("codexNotFound")}
          </span>
          <span
            className={`environment-pill gemini ${environment === null ? "checking" : environment.gemini ? (environment.geminiSignedIn === false ? "bad" : "good") : "bad"}`}
            title={environment?.geminiDiagnostic}
          >
            <span className="status-dot" /> {environment === null ? t("geminiChecking") : environment.gemini ? (environment.geminiSignedIn === false ? t("geminiSignIn") : t("geminiReady")) : t("geminiNotFound")}
          </span>
          <button className="icon-button update-button" title={t("checkForUpdates")} onClick={checkUpdates} disabled={updateBusy}>
            {updateBusy ? <LoaderCircle className="spin" size={16} /> : <RefreshCw size={16} />}<span>v{state.version}</span>
          </button>
        </div>
      </header>
      <aside ref={sidebarRef} className="project-sidebar">
        <div className="sidebar-heading"><span>{t("projects")}</span><button className="plain-button" onClick={createProject} title={t("createProject")}><Plus size={16} /></button></div>
        <div className="project-list" style={{ height: projectListHeight }}>
          {sortedProjects.map(renderProjectRow)}
        </div>
        <div
          className="sidebar-split-handle"
          role="separator"
          aria-orientation="horizontal"
          aria-label={t("resizeSidebar")}
          aria-valuemin={SIDEBAR_PROJECTS_MIN_HEIGHT}
          aria-valuenow={projectListHeight}
          title={t("resizeSidebar")}
          onPointerDown={startSidebarResize}
          onDoubleClick={() => setProjectListHeight(SIDEBAR_PROJECTS_DEFAULT_HEIGHT)}
        />
        <div className="sidebar-section-title session-heading"><span>{t("sessions")}</span><button className="plain-button" onClick={newSession} title={t("newSession")}><Plus size={16} /></button></div>        <div className="session-list">
          {sessionGroups.groups.map(({ name, sessions }) => {
            const collapseKey = `${project.name}::${name}`;
            const collapsed = collapsedSessionGroups.has(collapseKey);
            const menuOpen = sessionMenu?.kind === "group" && sessionMenu.name === name;
            return (
              <div key={`group:${name}`} className="session-group">
                <div className="session-group-header">
                  <button
                    type="button"
                    className="session-group-toggle"
                    aria-expanded={!collapsed}
                    onClick={() => toggleSessionGroupCollapsed(collapseKey)}
                  >
                    {collapsed ? <ChevronRight size={12} /> : <ChevronDown size={12} />}
                    <Folder size={13} />
                    <span className="session-group-name">{name}</span>
                  </button>
                  <button
                    type="button"
                    className={`session-group-menu-button ${menuOpen ? "active" : ""}`}
                    title={t("groupActions")}
                    aria-label={`${t("groupActions")}: ${name}`}
                    aria-haspopup="menu"
                    aria-expanded={menuOpen}
                    onClick={(event) => toggleSessionMenu(event, { kind: "group", name })}
                  >
                    <EllipsisVertical size={13} />
                  </button>
                </div>
                {!collapsed && <div className="session-group-sessions">{sessions.map(renderSessionRow)}</div>}
              </div>
            );
          })}
          {sessionGroups.groups.length > 0 && sessionGroups.ungrouped.length > 0 && (
            <div className="session-group-label">{t("ungroupedSessions")}</div>
          )}
          {sessionGroups.ungrouped.map(renderSessionRow)}
        </div>
        <div className={`sidebar-bottom sbx-drawer ${sbxDetailsOpen ? "open" : ""}`}>
          {sbxMiniRow}
          {sbxDetailsOpen && (
            <div className="sbx-drawer-body">
              <div className={`execution-mode ${executionStatusClass}`}>
                <span>{t("openCodeExecution")}</span>
                <strong>{executionLabel}</strong>
              </div>
              <button className={`sandbox-toggle ${sandbox ? "checked" : ""}`} onClick={toggleSandbox} disabled={v2RunActive}>
                <span className="switch"><span /></span><span>{sandbox ? t("switchToLocal") : t("switchToSbx")}</span>
              </button>
              <div className="sandbox-config-row">
                <button className="sandbox-config" onClick={() => void openSbxInfo()}>{t("sbxInfo")}</button>
                <button className="sandbox-config" onClick={openSandboxLimits}>{t("sbxLimits")}</button>
              </div>
              <button
                className="sandbox-config sandbox-recreate"
                onClick={openRecreateSbx}
                disabled={!sandbox || v2RunActive || !environment?.sandbox || recreatingSbx}
                title={v2RunActive ? t("recreateSbxRunning") : t("recreateSbxHint")}
              >
                {recreatingSbx ? <LoaderCircle className="spin" size={12} /> : <RefreshCw size={12} />} {t("recreateSbx")}
              </button>
              <button className="keep-alive-link" onClick={() => setKeepAliveDialog(true)} title={t("keepSbxAliveListHint")}>
                <Pin size={13} />
                <span>{t("keepSbxAliveList")}</span>
                <span className={`keep-alive-count${keepAliveProjects.length ? " active" : ""}`}>{keepAliveProjects.length}</span>
              </button>
              <button className="keep-alive-link" onClick={openHistorySettings} title={t("historySettingsHint")}>
                <ScrollText size={13} />
                <span>{t("historySettings")}</span>
                <span className="keep-alive-count">{state?.historyInitialPageSize ?? 20}/{state?.historyOlderPageSize ?? 100}</span>
              </button>
              {!environment?.sandbox && <button className="sandbox-config" onClick={chooseSandboxExecutable} disabled={v2RunActive}>{t("selectSbxExecutable")}</button>}
              {!environment?.sandbox && environment?.sandboxDiagnostic && <details className="environment-details">
                <summary>{t("sbxCheckDetails")}</summary><pre>{localizeProbeDiagnostic(environment.sandboxDiagnostic, language)}</pre>
              </details>}
              {!environment?.opencode && environment?.opencodeDiagnostic && <details className="environment-details">
                <summary>{t("openCodeCheckDetails")}</summary><pre>{localizeProbeDiagnostic(environment.opencodeDiagnostic, language)}</pre>
              </details>}
              <button className="workspace-link" onClick={chooseWorkspace}><Settings2 size={14} /> {t("projectsFolder")}</button>
            </div>
          )}
        </div>
      </aside>
      <section className="files-panel">
        <div className="panel-title">
          <span>{t("projectFiles")}</span>
          <div className="file-panel-actions">
            <button
              className="plain-button"
              onClick={() => { setExpandedFiles(true); setExpandedDirectories({}); }}
              title={t("collapseAllFiles")}
              aria-label={t("collapseAllFiles")}
            ><ChevronsDownUp size={14} /></button>
          </div>
        </div>
        <button
          className="file-root"
          onClick={() => setExpandedFiles(!expandedFiles)}
          onContextMenu={(event) => {
            event.preventDefault();
            setFileContext({ x: event.clientX, y: event.clientY, entry: null, directory: "" });
          }}
        >
          {expandedFiles ? <ChevronDown size={14} /> : <ChevronRight size={14} />}<Folder size={15} />{project.name}
        </button>
        {expandedFiles && <div className="file-list">
          {project.files.map((entry) => renderFileEntry(entry))}
          {project.files.length === 0 && <p className="empty-files">{t("noFilesYet")}</p>}
        </div>}
        <div
          className="files-resize-handle"
          role="separator"
          aria-orientation="vertical"
          aria-label={t("resizeFilesPanel")}
          aria-valuemin={FILES_PANEL_MIN_WIDTH}
          aria-valuenow={Math.round(effectiveFilesPanelWidth)}
          title={t("resizeFilesPanel")}
          onPointerDown={startFilesPanelResize}
          onDoubleClick={() => setFilesPanelWidth(FILES_PANEL_MIN_WIDTH)}
        />
      </section>
      <main className="work-area">
        {sessionTabsBar}
        <div className="work-toolbar">
          <div className="toolbar-context" title={session?.title ?? t("newSession")}>
            <span className="context-dot" />
            <span className="toolbar-title">{session?.title ?? t("newSession")}</span>
            {sandbox && sessionWeightInfo.messages > 0 && (
              <span
                className={`session-weight ${sessionWeightInfo.level}`}
                title={t("sessionWeightHint", {
                  count: sessionWeightInfo.messages,
                  size: formatSessionBytes(sessionWeightInfo.bytes, language),
                })}
              >
                {sessionWeightInfo.messages} · ~{formatSessionBytes(sessionWeightInfo.bytes, language)}
              </span>
            )}
            {contextPercent !== undefined && contextLevel && (
              <span className={`session-context ${contextLevel}`} title={contextTitle}>
                {t("contextBadge", { percent: contextPercent })}
              </span>
            )}
            <V2SessionUsageBadge usage={v2SessionState?.usage} language={language} />
          </div>
          <div className="view-switch">
            <button className={view === "chat" ? "selected" : ""} onClick={() => setView("chat")}><MessageSquareText size={14} /> {t("chat")}</button>
            <button className={view === "terminal" ? "selected" : ""} onClick={() => setView("terminal")}><Terminal size={14} /> {t("terminal")}</button>
          </div>
          <span className={`execution-indicator ${executionStatusClass}`} title={sandbox && !environment?.sandbox ? t("executionModeWarning") : undefined}>
            <span />{executionLabel}
          </span>
          <div className="toolbar-controls">
            {project.keepSandboxAlive && (
              <span className="project-alive-indicator" title={t("keepSbxAliveHintOn")}>
                <Pin size={12} />
                <span>{t("keepSbxAliveBadge")}</span>
              </span>
            )}
            {view === "chat" && <>
              <button
                type="button"
                className={`markdown-toggle ${renderMarkdown ? "active" : ""}`}
                title={t("renderMarkdownHint")}
                aria-pressed={renderMarkdown}
                onClick={() => setRenderMarkdown((value) => !value)}
              ><FileText size={13} /> MD</button>
              {!backendLocked && (environment?.codex || environment?.gemini) && (
                <select
                  className="backend-select"
                  value={activeBackend}
                  title={t("backendChooseForNew")}
                  aria-label={t("agentBackend")}
                  onChange={(event) => {
                    const value = event.target.value;
                    void switchBackend(value === "codex" ? "codex" : value === "gemini" ? "gemini" : "opencode");
                  }}
                >
                  <option value="opencode">{t("backendOpenCode")}</option>
                  {environment?.codex && <option value="codex">{t("backendCodex")}</option>}
                  {environment?.gemini && <option value="gemini">{t("backendGemini")}</option>}
                </select>
              )}
              <ModelPicker
                value={activeBackend === "codex" ? codexEffectiveModel : activeBackend === "gemini" ? geminiEffectiveModel : activeModelParts.model}
                models={models}
                label={t("model")}
                defaultLabel={t(activeBackend === "codex" ? "defaultCodexModel" : activeBackend === "gemini" ? "defaultGeminiModel" : "defaultModel")}
                searchPlaceholder={t("searchModels")}
                emptyLabel={t("noModelsFound")}
                favoritesLabel={t("favoriteModels")}
                recentLabel={t("recentModels")}
                selectedLabel={t("selectedModel")}
                addFavoriteLabel={t("addFavoriteModel")}
                removeFavoriteLabel={t("removeFavoriteModel")}
                loading={modelsLoading}
                loadingLabel={t("modelsLoading")}
                effort={activeBackend === "codex" ? {
                  value: codexCurrentEffort,
                  variants: activeModelVariants,
                  label: t("modelEffort"),
                  defaultValue: codexDefaultEffort || undefined,
                  defaultMarker: t("codexEffortDefault"),
                  loading: modelsLoading,
                  onChange: (effort) => void setCodexEffort(effort),
                } : activeBackend === "gemini" ? {
                  value: geminiCurrentEffort,
                  variants: activeModelVariants,
                  label: t("modelEffort"),
                  defaultValue: geminiDefaultEffort || undefined,
                  defaultMarker: t("geminiEffortDefault"),
                  loading: modelsLoading,
                  onChange: (effort) => void setGeminiEffort(effort),
                } : undefined}
                openRequest={modelPickerOpen}
                onChange={(next) => {
                  if (activeBackend === "codex") {
                    void (async () => {
                      await setModel(next);
                      const nextEntry = next ? modelEntries[next] : defaultCodexEntry;
                      const nextEfforts = nextEntry?.variants ?? [];
                      if (project.codexEffort && (!nextEntry || !nextEfforts.includes(project.codexEffort))) {
                        await setCodexEffort("");
                      }
                      if (project.codexServiceTier && !(nextEntry?.serviceTiers ?? []).some((tier) => tier.id === project.codexServiceTier)) {
                        await setCodexServiceTier("");
                      }
                    })();
                    return;
                  }
                  if (activeBackend === "gemini") {
                    void (async () => {
                      await setModel(next);
                      const nextEntry = next ? modelEntries[next] : defaultGeminiEntry;
                      const nextEfforts = nextEntry?.variants ?? [];
                      if (project.geminiEffort && (!nextEntry || !nextEfforts.includes(project.geminiEffort))) {
                        await setGeminiEffort("");
                      }
                    })();
                    return;
                  }
                  if (!next) {
                    void setModel(next);
                    return;
                  }
                  const currentVariant = activeModelParts.variant;
                  const nextVariants = modelVariants[next] ?? [];
                  const keptVariant = currentVariant && currentVariant !== "default" && nextVariants.includes(currentVariant)
                    ? currentVariant
                    : undefined;
                  void setModel(keptVariant ? `${next}#${keptVariant}` : next);
                }}
              />
              {activeBackend === "codex" && (
                <CodexSettings
                  entry={codexModelEntry}
                  modelLabel={codexEffectiveModel || codexModelEntry?.id || t("defaultCodexModel")}
                  effort={project.codexEffort ?? ""}
                  effortVariants={activeModelVariants}
                  defaultEffort={codexDefaultEffort}
                  serviceTier={project.codexServiceTier ?? ""}
                  summary={project.codexSummary ?? ""}
                  sandboxMode={project.codexSandbox ?? ""}
                  onEffortChange={(effort) => void setCodexEffort(effort)}
                  onServiceTierChange={(tier) => void setCodexServiceTier(tier)}
                  onSummaryChange={(summary) => void setCodexSummary(summary)}
                  onSandboxModeChange={(mode) => void setCodexSandbox(mode)}
                  labels={{
                    button: t("codexSettings"),
                    title: t("codexSettingsTitle"),
                    model: t("model"),
                    defaultModel: t("defaultCodexModel"),
                    catalogDefault: t("codexCatalogDefault"),
                    upgrade: t("codexUpgrade"),
                    input: t("codexInput"),
                    effort: t("modelEffort"),
                    effortDefault: t("codexEffortDefault"),
                    speed: t("codexSpeed"),
                    speedDefault: t("codexSpeedDefault"),
                    speedActive: t("codexSpeedActive"),
                    speedOff: t("codexSpeedOff"),
                    summary: t("codexSummary"),
                    summaryDefault: t("codexSummaryDefault"),
                    summaryAuto: t("codexSummaryAuto"),
                    summaryConcise: t("codexSummaryConcise"),
                    summaryDetailed: t("codexSummaryDetailed"),
                    summaryNone: t("codexSummaryNone"),
                    sandbox: t("codexSandbox"),
                    sandboxAuto: t("codexSandboxAuto"),
                    sandboxMxc: t("codexSandboxMxc"),
                    sandboxElevated: t("codexSandboxElevated"),
                    sandboxUnelevated: t("codexSandboxUnelevated"),
                    sandboxNone: t("codexSandboxNone"),
                    sandboxNoneHint: t("codexSandboxNoneHint"),
                  }}
                />
              )}
              {activeBackend === "gemini" && (
                <GeminiSettings
                  entry={geminiModelEntry}
                  modelLabel={geminiEffectiveModel || geminiModelEntry?.id || t("defaultGeminiModel")}
                  mode={project.geminiMode ?? ""}
                  sandbox={project.geminiSandbox === true}
                  autoCompact={project.geminiAutoCompact ?? ""}
                  onModeChange={(mode) => void setGeminiMode(mode)}
                  onSandboxChange={(enabled) => void setGeminiSandbox(enabled)}
                  onAutoCompactChange={(value) => void setGeminiAutoCompact(value)}
                  labels={{
                    button: t("geminiSettings"),
                    title: t("geminiSettingsTitle"),
                    model: t("model"),
                    defaultModel: t("defaultGeminiModel"),
                    catalogDefault: t("codexCatalogDefault"),
                    mode: t("geminiMode"),
                    modeDefault: t("geminiModeDefault"),
                    modeAcceptEdits: t("geminiModeAcceptEdits"),
                    modeAuto: t("geminiModeAuto"),
                    modePlan: t("geminiModePlan"),
                    modeHint: t("geminiModeHint"),
                    sandbox: t("geminiSandbox"),
                    sandboxOff: t("geminiSandboxOff"),
                    sandboxOn: t("geminiSandboxOn"),
                    sandboxHint: t("geminiSandboxHint"),
                    autoCompact: t("geminiAutoCompact"),
                    autoCompactPlaceholder: t("geminiAutoCompactPlaceholder"),
                    autoCompactHint: t("geminiAutoCompactHint"),
                    autoCompactSave: t("geminiAutoCompactSave"),
                    autoCompactInvalid: t("geminiAutoCompactInvalid"),
                  }}
                />
              )}
              {activeBackend === "opencode" && activeModelVariants.length > 0 && (
                <ModelVariantPicker
                  value={activeModelParts.variant ?? "default"}
                  variants={activeModelVariants}
                  label={t("modelVariant")}
                  onChange={(variant) => {
                    if (!activeModelParts.model) return;
                    void setModel(variant === "default" ? activeModelParts.model : `${activeModelParts.model}#${variant}`);
                  }}
                />
              )}
              {activeBackend === "codex" && session && (
                <button
                  type="button"
                  className={`contractor-button${activeContractor ? " bound" : ""}`}
                  title={activeContractor
                    ? t("codexContractorFooter", { title: activeContractor.title, model: codexDelegateModel })
                    : t("codexContractor")}
                  onClick={() => openContractorDialog(session)}
                >
                  <Lock size={13} />
                  <span>{activeContractor ? activeContractor.title : t("codexContractorShort")}</span>
                </button>
              )}
              <button className="icon-button" title={t("newSession")} onClick={newSession}><MessageSquarePlus size={16} /></button>
              <button
                type="button"
                className={`icon-button ${chatFullscreen ? "active" : ""}`}
                title={t(chatFullscreen ? "exitChatFullscreen" : "enterChatFullscreen")}
                aria-label={t(chatFullscreen ? "exitChatFullscreen" : "enterChatFullscreen")}
                aria-pressed={chatFullscreen}
                onClick={() => setChatFullscreen((value) => !value)}
              >
                {chatFullscreen ? <Minimize2 size={16} /> : <Maximize2 size={16} />}
              </button>
            </>}
            <div className="toolbar-more" ref={toolbarMenuRef}>
              <button
                type="button"
                className={`icon-button ${toolbarMenuOpen ? "active" : ""}`}
                title={t("moreActions")}
                aria-label={t("moreActions")}
                aria-haspopup="menu"
                aria-expanded={toolbarMenuOpen}
                onClick={() => setToolbarMenuOpen((open) => !open)}
              ><MoreHorizontal size={17} /></button>
              {toolbarMenuOpen && (
                <div className="toolbar-more-menu" role="menu">
                  <button
                    type="button"
                    role="menuitem"
                    disabled={!project || !session}
                    onClick={() => {
                      if (!project || !session) return;
                      setToolbarMenuOpen(false);
                      if (activeSessionInTabs) closeSessionTab(project.name, session.id);
                      else addSessionTab(project.name, session.id);
                    }}
                  >{activeSessionInTabs ? <X size={15} /> : <Plus size={15} />}<span>{t(activeSessionInTabs ? "removeCurrentSessionFromTabs" : "addCurrentSessionToTabs")}</span></button>
                  <button
                    type="button"
                    role="menuitem"
                    onClick={() => { setToolbarMenuOpen(false); void openSbxInfo(); }}
                  ><Info size={15} /><span>{t("runtimeInfo")}</span></button>
                  <button
                    type="button"
                    role="menuitem"
                    onClick={() => { setToolbarMenuOpen(false); setLogsOpen(true); }}
                  ><ScrollText size={15} /><span>{t("logs")}</span></button>
                  <button
                    type="button"
                    role="menuitem"
                    onClick={() => { setToolbarMenuOpen(false); void checkEnvironment(); }}
                  ><RefreshCw size={15} /><span>{t("checkOpenCodeAndSbx")}</span></button>
                </div>
              )}
            </div>
          </div>
        </div>
        {(activeBackend === "codex" || activeBackend === "gemini") && sandbox && (
          <div className="codex-host-banner">{t(activeBackend === "gemini" ? "geminiHostWarning" : "codexHostWarning")}</div>
        )}
        {view === "chat" ? <div
          className="chat-scroll"
          ref={chatScroll}
          onScroll={() => {
            const element = chatScroll.current;
            if (element) {
              if (chatScrollAnimation.current !== null) {
                stickToChatBottom.current = true;
                setShowScrollToBottom(false);
              } else {
                const atBottom = element.scrollHeight - element.scrollTop - element.clientHeight < 80;
                stickToChatBottom.current = atBottom;
                setShowScrollToBottom(!atBottom);
              }
            }
          }}
        >
          {!v2Snapshot?.messages?.length && !sendingBubble && !v2Snapshot?.hasOlderHistory ? (
              <div className="chat-empty">
                <div className="chat-empty-icon"><Terminal size={23} /></div>
                <span className="eyebrow">{t("readyWhenYouAre")}</span>
                <h2>{t("startWithPrompt")}</h2>
                <p>{t("runningInProject")} <strong>{project.name}</strong>.</p>
                <div className="prompt-suggestion" onClick={() => setDraft(t("promptSuggestion"))}>
                  <span>↳</span> {t("promptSuggestion")}
                </div>
                {v2Loading && <p className="v2-status-line"><LoaderCircle className="spin" size={13} /> {sessionLoadingLabel}</p>}
                {v2Busy && <p className="v2-status-line"><LoaderCircle className="spin" size={13} /> {t("sessionTabWorking")}…</p>}
                {v2Error && <p className="v2-error-line">{v2Error}</p>}
              </div>
            ) : (
              <div className="messages v2-messages">
                {v2Snapshot?.hasOlderHistory && (
                  <button
                    type="button"
                    className="load-older-history"
                    disabled={loadingOlderHistory}
                    onClick={() => void loadOlderHistory()}
                  >
                    {loadingOlderHistory ? <LoaderCircle className="spin" size={13} /> : <ArrowUp size={13} />}
                    <span>{loadingOlderHistory ? t("loadingOlderMessages") : t("loadOlderMessages")}</span>
                  </button>
                )}
                {!v2Snapshot?.messages?.length && v2Snapshot?.hasOlderHistory && (
                  <p className="load-older-empty">{t("olderHistoryOnly")}</p>
                )}
                {v2Sections.map((section) => (
                  <section key={section.key} className="v2-day">
                    {section.label && <div className="v2-day-label">{section.label}</div>}
                    {section.items.map((item) => {
                      const footer = v2TaskFooters.get(`${section.key}::${item.key}`);
                      const rendered = item.kind === "activity" ? (
                        <div key={item.key} className="v2-activity-standalone">
                          <V2ActivityBlock
                            activity={item}
                            isOpen={isV2ActivityOpen}
                            onToggle={toggleV2Activity}
                            language={language}
                          />
                        </div>
                      ) : item.kind === "delegation" ? (
                        <V2DelegationCard
                          key={item.key}
                          item={item}
                          language={language}
                          renderMarkdown={renderMarkdown}
                          onOpenMedia={openLocalMediaLink}
                        />
                      ) : (
                        <V2FeedMessage
                          key={item.key}
                          item={item}
                          language={language}
                          renderMarkdown={renderMarkdown}
                          onOpenMedia={openLocalMediaLink}
                          backend={activeBackend}
                          sending={v2SessionState?.status === "starting" && item.message.role === "user" && item.message.status === "pending"}
                        />
                      );
                      if (!footer) return rendered;
                      return (
                        <Fragment key={`${section.key}::${item.key}::task`}>
                          {rendered}
                          <V2TaskUsageSummary task={footer} language={language} />
                        </Fragment>
                      );
                    })}
                  </section>
                ))}
                {hasRunningBackgroundJobs && <V2BackgroundJobsCard jobs={activeBackgroundJobs} language={language} />}
                {v2SessionState?.subagents?.length ? (
                  <V2SubagentList
                    key={`${project.name}::${session?.id ?? ""}`}
                    subagents={v2SessionState.subagents}
                    projectName={project.name}
                    snapshots={v2Snapshots}
                    language={language}
                    renderMarkdown={renderMarkdown}
                    onOpenMedia={openLocalMediaLink}
                    backend={activeBackend}
                  />
                ) : null}
                {(commandOutputs[v2Key] ?? []).length > 0 && (
                  <div className="v2-command-outputs">
                    {commandOutputs[v2Key]!.length > 1 && (
                      <button type="button" className="v2-command-outputs-clear" onClick={() => clearCommandOutputs(v2Key)}>
                        {t("clearAllCommandOutputs")}
                      </button>
                    )}
                    {commandOutputs[v2Key]!.map((entry) => (
                      <div key={entry.id} className="v2-command-output">
                        <div className="v2-command-output-head">
                          <Terminal size={12} />
                          <span>{entry.title}</span>
                          <time>{new Date(entry.createdAt).toLocaleTimeString(language === "ru" ? "ru-RU" : "en-US", { hour: "2-digit", minute: "2-digit" })}</time>
                          <button
                            type="button"
                            className="v2-command-output-close"
                            title={t("clearCommandOutput")}
                            aria-label={t("clearCommandOutput")}
                            onClick={() => dismissCommandOutput(v2Key, entry.id)}
                          ><X size={12} /></button>
                        </div>
                        <pre>{entry.text}</pre>
                      </div>
                    ))}
                  </div>
                )}
                {sendingBubble && (
                  <article className="message user v2-message pending">
                    <div className="message-avatar">Y</div>
                    <div className="message-body">
                      <div className="message-heading">
                        <div className="message-label">{t("you")}</div>
                        <div className="v2-message-meta">
                          <span className="v2-sending" title={t("sendingMessage")} aria-label={t("sendingMessage")}>
                            <i /><i /><i />
                          </span>
                        </div>
                      </div>
                      <div className="v2-parts">
                        <div className="v2-part v2-part-text"><pre className="v2-text">{sendingBubble}</pre></div>
                      </div>
                    </div>
                  </article>
                )}
                {(v2SessionState?.pendingPermissions?.length || v2SessionState?.pendingQuestions?.length) ? (
                  <div className="v2-interactions">
                    {v2SessionState?.pendingPermissions?.map((perm) => (
                      <div key={perm.id} className="v2-interaction-card permission">
                        <div className="v2-interaction-title">Permission required</div>
                        <div className="v2-interaction-body">
                          <strong>{perm.action}</strong>
                          {perm.message && <p>{perm.message}</p>}
                          {perm.resources?.length > 0 && <pre>{perm.resources.join("\n")}</pre>}
                        </div>
                        <div className="v2-interaction-actions">
                          <button className="secondary-button" onClick={() => project && session && void window.opencode.v2ReplyPermission(project.name, session.id, perm.id, "reject", sandbox).then(() => window.opencode.v2GetSnapshot(project.name, session.id, sandbox)).then((snap) => setV2Snapshots((c)=>{const k=`${project.name}::${session.id}`;return {...c,[k]:mergeV2Snapshot(c[k],snap)};})).catch((e)=>setV2Error(String(e)))}>Reject</button>
                          <button className="secondary-button" onClick={() => project && session && void window.opencode.v2ReplyPermission(project.name, session.id, perm.id, "once", sandbox).then(() => window.opencode.v2GetSnapshot(project.name, session.id, sandbox)).then((snap) => setV2Snapshots((c)=>{const k=`${project.name}::${session.id}`;return {...c,[k]:mergeV2Snapshot(c[k],snap)};})).catch((e)=>setV2Error(String(e)))}>Allow once</button>
                          <button className="primary-button" onClick={() => project && session && void window.opencode.v2ReplyPermission(project.name, session.id, perm.id, "always", sandbox).then(() => window.opencode.v2GetSnapshot(project.name, session.id, sandbox)).then((snap) => setV2Snapshots((c)=>{const k=`${project.name}::${session.id}`;return {...c,[k]:mergeV2Snapshot(c[k],snap)};})).catch((e)=>setV2Error(String(e)))}>Always allow</button>
                        </div>
                      </div>
                    ))}
                    {v2SessionState?.pendingQuestions?.map((q) => {
                      const fields = parseFormFields(q.fields);
                      const drafts = v2QuestionDrafts[q.id] ?? {};
                      const fallbackRaw = typeof drafts.__raw__ === "string" ? drafts.__raw__ : "";
                      const activeFields = fields.filter((field) => !field.hidden && isFormFieldActive(field, fields, drafts));
                      const updateDraft = (key: string, value: unknown) => {
                        setV2QuestionErrors((current) => {
                          if (!(q.id in current)) return current;
                          const next = { ...current };
                          delete next[q.id];
                          return next;
                        });
                        setV2QuestionDrafts((current) => ({ ...current, [q.id]: { ...(current[q.id] ?? {}), [key]: value } }));
                      };
                      const submitQuestion = () => {
                        if (!project || !session) return;
                        let answer: Record<string, unknown>;
                        if (fields.length) {
                          const built = buildFormAnswer(fields, drafts);
                          if (built.errors.length) {
                            setV2QuestionErrors((current) => ({ ...current, [q.id]: built.errors[0]!.message }));
                            return;
                          }
                          answer = built.answer;
                        } else {
                          let parsed: unknown;
                          let hasParsed = false;
                          try { parsed = JSON.parse(fallbackRaw); hasParsed = true; } catch { /* plain text */ }
                          if (hasParsed && parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
                            answer = parsed as Record<string, unknown>;
                          } else {
                            answer = { answer: hasParsed ? parsed : fallbackRaw };
                          }
                        }
                        setV2QuestionErrors((current) => {
                          if (!(q.id in current)) return current;
                          const next = { ...current };
                          delete next[q.id];
                          return next;
                        });
                        void window.opencode.v2ReplyQuestion(project.name, session.id, q.id, answer, sandbox)
                          .then(() => {
                            setV2QuestionDrafts((current) => {
                              if (!(q.id in current)) return current;
                              const next = { ...current };
                              delete next[q.id];
                              return next;
                            });
                            return window.opencode.v2GetSnapshot(project.name, session.id, sandbox);
                          })
                          .then((snap) => setV2Snapshots((c) => {
                            const k = `${project.name}::${session.id}`;
                            return { ...c, [k]: mergeV2Snapshot(c[k], snap) };
                          }))
                          .catch((e) => setV2Error(String(e)));
                      };
                      return (
                        <div key={q.id} className="v2-interaction-card question">
                          <div className="v2-interaction-title">Question / form</div>
                          <div className="v2-interaction-body">
                            <strong>{q.title ?? "Question"}</strong>
                            {fields.length > 0 ? (
                              <div className="v2-question-form">
                                {activeFields.map((field) => {
                                  const title = formFieldTitle(field);
                                  const value = drafts[field.key] ?? field.default;
                                  const customValue = typeof drafts[formCustomDraftKey(field.key)] === "string"
                                    ? drafts[formCustomDraftKey(field.key)] as string
                                    : "";
                                  const stringValue = typeof value === "string" || typeof value === "number" ? String(value) : "";
                                  const selected = field.type === "multiselect"
                                    ? (Array.isArray(drafts[field.key])
                                      ? (drafts[field.key] as unknown[]).map(String)
                                      : Array.isArray(field.default) ? field.default.map(String) : [])
                                    : [];
                                  return (
                                    <div key={field.key} className="v2-question-form-field">
                                      <label className="v2-question-label">
                                        <span>{title}{field.required ? <span className="v2-question-required"> *</span> : null}</span>
                                        {field.type && <em>{field.type}</em>}
                                      </label>
                                      {field.description && <p className="v2-question-description">{field.description}</p>}
                                      {field.type === "external" ? (
                                        <div className="v2-question-external">
                                          <label className="v2-question-option">
                                            <input
                                              type="checkbox"
                                              checked={drafts[field.key] === true}
                                              onChange={(event) => updateDraft(field.key, event.target.checked)}
                                            />
                                            <span>I completed this step</span>
                                          </label>
                                          {field.url && <code className="v2-question-url">{field.url}</code>}
                                        </div>
                                      ) : field.type === "boolean" ? (
                                        <select
                                          className="v2-question-select"
                                          value={typeof value === "boolean" ? String(value) : value === "true" || value === "false" ? value : ""}
                                          onChange={(event) => updateDraft(field.key, event.target.value === "" ? "" : event.target.value === "true")}
                                        >
                                          <option value="">{field.required ? "Select…" : "Not set"}</option>
                                          <option value="true">Yes</option>
                                          <option value="false">No</option>
                                        </select>
                                      ) : field.type === "multiselect" ? (
                                        <>
                                          <div className="v2-question-options-list">
                                            {(field.options ?? []).map((option) => {
                                              const checked = selected.includes(option.value);
                                              return (
                                                <label key={option.value} className="v2-question-option">
                                                  <input
                                                    type="checkbox"
                                                    checked={checked}
                                                    onChange={(event) => updateDraft(
                                                      field.key,
                                                      event.target.checked
                                                        ? [...selected, option.value]
                                                        : selected.filter((item) => item !== option.value),
                                                    )}
                                                  />
                                                  <span>{formOptionLabel(option)}</span>
                                                  {option.description && <small>{option.description}</small>}
                                                </label>
                                              );
                                            })}
                                          </div>
                                          {field.custom && (
                                            <input
                                              className="v2-question-text"
                                              value={customValue}
                                              placeholder="Other options, comma-separated"
                                              onChange={(event) => updateDraft(formCustomDraftKey(field.key), event.target.value)}
                                            />
                                          )}
                                        </>
                                      ) : field.type === "string" && field.options?.length ? (
                                        <>
                                          <select
                                            className="v2-question-select"
                                            value={stringValue}
                                            onChange={(event) => updateDraft(field.key, event.target.value)}
                                          >
                                            <option value="">{field.required ? "Select…" : "Not set"}</option>
                                            {field.options.map((option) => (
                                              <option key={option.value} value={option.value}>{formOptionLabel(option)}</option>
                                            ))}
                                          </select>
                                          {field.custom && (
                                            <input
                                              className="v2-question-text"
                                              value={customValue}
                                              placeholder="Or type your own answer"
                                              onChange={(event) => updateDraft(formCustomDraftKey(field.key), event.target.value)}
                                            />
                                          )}
                                        </>
                                      ) : field.type === "number" || field.type === "integer" ? (
                                        <input
                                          className="v2-question-text"
                                          type="number"
                                          step={field.type === "integer" ? 1 : "any"}
                                          min={field.minimum}
                                          max={field.maximum}
                                          value={stringValue}
                                          placeholder={field.placeholder}
                                          onChange={(event) => updateDraft(field.key, event.target.value)}
                                        />
                                      ) : (
                                        <input
                                          className="v2-question-text"
                                          type={field.format === "date" ? "date"
                                            : field.format === "date-time" ? "datetime-local"
                                              : field.format === "email" ? "email"
                                                : field.format === "uri" ? "url" : "text"}
                                          value={stringValue}
                                          placeholder={field.placeholder}
                                          onChange={(event) => updateDraft(field.key, event.target.value)}
                                        />
                                      )}
                                    </div>
                                  );
                                })}
                              </div>
                            ) : (
                              <textarea
                                className="v2-question-input"
                                placeholder='Answer as JSON (e.g. {"field":"value"}) or plain text'
                                value={fallbackRaw}
                                onChange={(event) => updateDraft("__raw__", event.target.value)}
                              />
                            )}
                            {v2QuestionErrors[q.id] && <p className="v2-question-error">{v2QuestionErrors[q.id]}</p>}
                          </div>
                          <div className="v2-interaction-actions">
                            <button className="primary-button" onClick={submitQuestion}>Submit answer</button>
                          </div>
                        </div>
                      );
                    })}
                  </div>
                ) : null}
                {v2SessionState?.lastTurn && v2SessionState.lastTurn.outcome !== "failed" && !hasRunningSubagents && !hasRunningBackgroundJobs && (
                  <div className={`v2-turn-summary ${v2SessionState.lastTurn.outcome}`}>
                    {t(
                      v2SessionState.lastTurn.outcome === "completed"
                        ? "turnCompletedIn"
                        : "turnCancelledAfter",
                      { duration: formatDurationMs(v2SessionState.lastTurn.durationMs) },
                    )}
                  </div>
                )}
                {hasRunningSubagents && !["running", "starting", "waiting", "needs-input", "stale"].includes(v2SessionState?.status ?? "") && (
                  <div className="v2-session-status running">
                    <LoaderCircle className="spin" size={12} /> {language === "ru" ? "Фоновые субагенты работают" : "Background subagents are working"}
                  </div>
                )}
                {v2Busy && !["running", "starting", "waiting", "needs-input", "stale"].includes(v2SessionState?.status ?? "") && (
                  <div className="v2-session-status running">
                    <LoaderCircle className="spin" size={12} /> {t("sessionTabWorking")}…
                  </div>
                )}
                {v2SessionState?.status && ["running", "starting", "waiting", "needs-input", "stale"].includes(v2SessionState.status) && (
                  <div className={`v2-session-status ${v2SessionState.status}`}>
                    {(v2SessionState.status === "running" || v2SessionState.status === "starting" || v2SessionState.status === "waiting" || v2SessionState.status === "stale") && <LoaderCircle className="spin" size={12} />}
                    {" "}{v2SessionState.status === "waiting" && hasRunningBackgroundJobs
                      ? (language === "ru" ? "Ожидает завершения фоновой задачи" : "Waiting for background task")
                      : <>Session: {v2SessionState.status === "stale" ? t("sessionRefreshing") : v2SessionState.status}{v2SessionState.error && v2SessionState.status !== "failed" ? ` — ${v2SessionState.error}` : ""}</>}
                  </div>
                )}
                {runtimeLabel && (
                  <div className={`v2-session-status ${currentRuntime?.state ?? "starting"}`}>
                    <LoaderCircle className="spin" size={12} /> {runtimeLabel}
                  </div>
                )}
                {v2SessionState?.status === "failed" && v2SessionState.error && !v2HasErrorPart && (
                  <div className="v2-error-line">{t("previousTurnFailed", { error: v2SessionState.error })}</div>
                )}
                {v2SessionState?.model && (
                  <div className="v2-session-model" title={v2SessionState.model.variant ? `variant: ${v2SessionState.model.variant}` : undefined}>
                    Model: {v2SessionState.model.providerID}/{v2SessionState.model.id}
                    {v2SessionState.model.variant && v2SessionState.model.variant !== "default" ? ` · ${v2SessionState.model.variant}` : ""}
                  </div>
                )}
                {v2Error && <p className="v2-error-line">{v2Error}</p>}
              </div>
          )}
        </div> : (
          <section className="terminal-view">
            <div className="terminal-meta">
              <span className="terminal-bash"><span className="status-dot" /> {t("gitBashLabel")}</span>
              <code>{state.workspacePath.replace(/[\\/]+$/, "")}\\{project.name}</code>
              <span>{t("projectDirectory")}</span>
            </div>
            <div className="terminal-output" ref={terminalScroll}>
              {(terminalEntries[project.name] ?? []).length === 0 ? (
                <div className="terminal-welcome">
                  {!state.gitBashInstalled
                      ? <>{t("gitBashNotInstalledTerminal")}</>
                      : <>{t("gitBashTerminalEmpty")}<br />{t("exampleCommand")} <button onClick={() => { setTerminalCommand("git status"); terminalInput.current?.focus(); }}>git status</button></>}
                </div>
              ) : (terminalEntries[project.name] ?? []).map((entry, index) => (
                <pre key={`${entry.runId}-${index}`} className={`terminal-line ${entry.stream}`}>{entry.text}</pre>
              ))}
            </div>
            <form className="terminal-command" onSubmit={(event) => { event.preventDefault(); void runTerminalCommand(); }}>
              <span className="terminal-prompt">$</span>
              <input
                ref={terminalInput}
                value={terminalCommand}
                onChange={(event) => setTerminalCommand(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key === "Escape" && terminalRuns[project.name]) void stopTerminalCommand();
                }}
                placeholder={t("terminalPlaceholder")}
                disabled={!state.gitBashInstalled}
                readOnly={Boolean(terminalRuns[project.name])}
              />
              {terminalRuns[project.name] ? (
                <button type="button" className="terminal-stop" onClick={() => void stopTerminalCommand()} title={t("stopCommand")}><Square size={13} fill="currentColor" /> {t("stop")}</button>
              ) : (
                <button type="submit" className="terminal-run" disabled={!terminalCommand.trim() || !state.gitBashInstalled} title={t("runCommand")}><Send size={14} /> {t("run")}</button>
              )}
            </form>
            <div className="terminal-caption">{t("terminalLimit")}</div>
          </section>
        )}
        {view === "chat" && error && <div className="inline-error"><span>{error}</span><button onClick={() => setError("")}><X size={14} /></button></div>}
        {view === "chat" && <div className="composer-wrap">
          {showScrollToBottom && <button
            type="button"
            className="scroll-to-bottom"
            title={t("scrollToBottom")}
            aria-label={t("scrollToBottom")}
            onClick={scrollChatToBottom}
          ><ArrowDown size={14} />{t("scrollToBottom")}</button>}
          <div className={`composer backend-${activeBackend}`}>
            {slashMatches.length > 0 && (
              <div className="slash-menu" role="listbox" aria-label={t("slashCommands")}>
                {slashMatches.map((command, index) => (
                  <button
                    key={command.name}
                    type="button"
                    role="option"
                    aria-selected={index === slashMenuIndex}
                    className={`slash-menu-row ${index === slashMenuIndex ? "active" : ""}`}
                    onMouseEnter={() => setSlashMenuIndex(index)}
                    onMouseDown={(event) => {
                      event.preventDefault();
                      applySlashSuggestion(command, "execute");
                    }}
                  >
                    <span className="slash-menu-name">/{command.name}{command.argumentHint ? <em> {command.argumentHint}</em> : null}</span>
                    <span className="slash-menu-title">{commandTitle(command, language)}</span>
                    <span className="slash-menu-desc">{commandDescription(command, language)}</span>
                  </button>
                ))}
              </div>
            )}
            <textarea
              ref={textarea}
              value={draft}
              onChange={(event) => {
                setDraft(event.target.value);
                setSlashMenuDismissed(false);
              }}
              onKeyDown={(event) => {
                if (slashMatches.length > 0) {
                  if (event.key === "ArrowDown") {
                    event.preventDefault();
                    setSlashMenuIndex((index) => Math.min(slashMatches.length - 1, index + 1));
                    return;
                  }
                  if (event.key === "ArrowUp") {
                    event.preventDefault();
                    setSlashMenuIndex((index) => Math.max(0, index - 1));
                    return;
                  }
                  if (event.key === "Tab") {
                    event.preventDefault();
                    applySlashSuggestion(slashMatches[slashMenuIndex] ?? slashMatches[0]!, "complete");
                    return;
                  }
                  if (event.key === "Escape") {
                    event.preventDefault();
                    setSlashMenuDismissed(true);
                    return;
                  }
                  if (event.key === "Enter" && !event.shiftKey) {
                    event.preventDefault();
                    const typed = draft.trim();
                    const exact = typed.startsWith("/") && !/\s/.test(typed) ? resolveSlashCommand(typed.slice(1)) : undefined;
                    const chosen = exact ?? slashMatches[slashMenuIndex] ?? slashMatches[0]!;
                    applySlashSuggestion(chosen, "execute");
                    return;
                  }
                }
                if (event.key === "Escape" && v2RunActive) void stop();
                if (event.key === "Enter" && !event.shiftKey) {
                  event.preventDefault();
                  void send(v2RunActive ? "steer" : undefined);
                }
              }}
              placeholder={t("messageBackend", { agent: activeAgentName })}
              rows={3}
              style={{ height: composerHeight }}
              disabled={activeBackend === "opencode" && (!state.gitBashInstalled || !environment?.opencode || (sandbox && !environment.sandbox))}
            />
            <div
              className="composer-resize"
              role="separator"
              aria-label={t("resizeComposer")}
              title={t("resizeComposer")}
              onPointerDown={startComposerResize}
              onPointerMove={moveComposerResize}
              onPointerUp={endComposerResize}
              onPointerCancel={endComposerResize}
            />
            <div className="composer-footer">
              <div className="composer-hints">
                <span
                  className={`composer-backend-locked in-footer ${activeBackend}`}
                  title={backendLocked ? t("backendLockedHint") : t("backendChooseForNew")}
                >
                  {backendLocked && <Lock size={11} />}
                  <span>{activeAgentName}</span>
                </span>
                <button
                  type="button"
                  className={`icon-button compact-context-button${compactReminder ? ` compact-${compactReminder}` : ""}${compactBlocked ? " compact-working" : ""}${compactingCurrent ? " compacting" : ""}`}
                  title={compactButtonTitle}
                  aria-label={compactButtonTitle}
                  disabled={!project || !session || compactBlocked || compactingCurrent}
                  onClick={() => {
                    if (!project || !session || compactBlocked || compactingCurrent) return;
                    setCompactDialog({
                      projectName: project.name,
                      sessionId: session.id,
                      sandbox: activeBackend === "opencode" && sandbox,
                      level: compactReminder ?? "normal",
                      used: contextUsage?.used ?? 0,
                      percent: contextPercent ?? 0,
                    });
                  }}
                >
                  {compactingCurrent ? <LoaderCircle className="spin" size={14} /> : <Shrink size={14} />}
                </button>
                <span className="composer-model-hint" title={footerModelLabel}>{footerModelLabel}</span>
                <span className="composer-command-hint">{t("chatCommandsHint")}</span>
              </div>
              <div className="composer-actions">
                {v2Loading && !v2RunActive && <span className="composer-status">{sessionLoadingLabel}</span>}
                <button type="button" className="icon-button" title={t("voiceInput")} onClick={startVoiceTyping}>
                  <Mic size={15} />
                </button>
                {v2RunActive && (
                  <button
                    type="button"
                    className="icon-button steer-button"
                    title={t("steerPrompt")}
                    aria-label={t("steerPrompt")}
                    disabled={v2Busy || !draft.trim()}
                    onClick={() => void send("steer")}
                  >
                    <Send size={15} />
                  </button>
                )}
                <button
                  className={`send-button ${v2RunActive ? "stop" : ""}`}
                  onClick={v2RunActive ? stop : () => void send()}
                  disabled={v2RunActive ? false : (v2Busy || !draft.trim() || !state.gitBashInstalled)}
                  title={v2RunActive ? t("stopEscape") : t("sendPrompt")}
                >
                  {v2RunActive ? <Square size={15} fill="currentColor" /> : <Send size={16} />}
                </button>
              </div>
            </div>
          </div>
          <div className="composer-caption">{t("reviewGeneratedChanges")}</div>
        </div>}
      </main>
      {openFile && (
        <div className={`editor-layer${floatingPanelDragging ? " dragging" : ""}`}>
          <section
            ref={floatingPanelRef}
            className={`editor-panel draggable${floatingPanelPos ? " moved" : ""}${floatingPanelDragging ? " dragging" : ""}`}
            style={floatingPanelPos ? { left: floatingPanelPos.x, top: floatingPanelPos.y } : undefined}
            role="dialog"
            aria-modal="false"
            aria-label={openFile.path}
            onKeyDown={(event) => {
              if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "s") {
                event.preventDefault();
                if (openFile.editable && openFile.dirty) void saveFile();
                return;
              }
              if (openFile.editable && (event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "f") {
                event.preventDefault();
                focusFileSearch();
              }
            }}
          >
            <div className="editor-toolbar editor-drag-handle" title={t("dragFileWindow")} onPointerDown={startFloatingPanelDrag}>
              <div className="editor-name"><span className="file-icon markdown">{openFile.path.split(".").pop()?.slice(0, 3).toUpperCase()}</span>{openFile.path}{openFile.dirty && <span className="dirty-dot" />}</div>
              <div className="editor-actions">
                {openFile.editable && (
                  <button
                    className={`plain-button${fileSearchOpen ? " active" : ""}`}
                    onClick={() => fileSearchOpen ? closeFileSearch() : focusFileSearch()}
                    title={t("searchInFile")}
                    aria-label={t("searchInFile")}
                  ><Search size={14} /></button>
                )}
                <button
                  className="open-external-button"
                  onClick={() => void openFileWithSystem(openFile.path)}
                  title={t("openWithSystemHint")}
                ><ExternalLink size={14} /> {t("openWithSystem")}</button>
                <button
                  className="delete-file-button"
                  title={t("deleteFile")}
                  aria-label={t("deleteFile")}
                  onClick={() => setDeleteDialog({
                    kind: "file",
                    path: openFile.path,
                    name: openFile.path.split("/").pop() ?? openFile.path,
                    directory: false,
                  })}
                >
                  <Trash2 size={14} /> {t("delete")}
                </button>
                {openFile.editable && <button className="save-button" onClick={saveFile} disabled={!openFile.dirty}><Save size={14} /> {t("save")}</button>}
                <button className="plain-button" onClick={() => setOpenFile(null)} title={t("closeFile")}><X size={16} /></button>
              </div>
            </div>
            {openFile.editable && fileSearchOpen && (
              <div className="file-search-bar" role="search">
                <Search size={14} />
                <input
                  ref={fileSearchInput}
                  className="file-search-input"
                  value={fileSearchQuery}
                  placeholder={t("searchInFilePlaceholder")}
                  aria-label={t("searchInFile")}
                  spellCheck={false}
                  onChange={(event) => setFileSearchQuery(event.target.value)}
                  onKeyDown={(event) => {
                    if (event.key === "Enter") {
                      event.preventDefault();
                      stepFileSearch(event.shiftKey ? -1 : 1);
                    } else if (event.key === "Escape") {
                      event.preventDefault();
                      closeFileSearch();
                    }
                  }}
                />
                <span className="file-search-count">
                  {fileSearchQuery
                    ? fileSearchMatches.length
                      ? `${activeFileSearchIndex + 1} / ${fileSearchMatches.length}`
                      : t("noMatches")
                    : ""}
                </span>
                <button
                  type="button"
                  className="plain-button"
                  onClick={() => stepFileSearch(-1)}
                  disabled={!fileSearchMatches.length}
                  title={t("previousMatch")}
                  aria-label={t("previousMatch")}
                ><ArrowUp size={14} /></button>
                <button
                  type="button"
                  className="plain-button"
                  onClick={() => stepFileSearch(1)}
                  disabled={!fileSearchMatches.length}
                  title={t("nextMatch")}
                  aria-label={t("nextMatch")}
                ><ArrowDown size={14} /></button>
                <button
                  type="button"
                  className="plain-button"
                  onClick={closeFileSearch}
                  title={t("closeSearch")}
                  aria-label={t("closeSearch")}
                ><X size={14} /></button>
              </div>
            )}
            {openFile.editable ? (
              <div className="file-editor-wrap">
                <div className="file-editor-mirror" ref={fileEditorMirror} aria-hidden="true">
                  <pre ref={fileEditorMirrorContent}>{renderFileEditorMirror()}</pre>
                </div>
                <textarea
                  ref={fileEditor}
                  className="file-editor"
                  spellCheck={false}
                  value={openFile.content}
                  onScroll={syncFileEditorMirror}
                  onChange={(event) => setOpenFile({ ...openFile, content: event.target.value, dirty: true })}
                />
              </div>
            ) : (
              <div className="unsupported-file"><FilePlus2 size={22} /><strong>{t("unsupportedPreview")}</strong><span>{t("unsupportedFileDescription")}</span></div>
            )}
          </section>
        </div>
      )}
      {openMedia && (
        <div className={`editor-layer${floatingPanelDragging ? " dragging" : ""}`}>
          <section
            ref={floatingPanelRef}
            className={`editor-panel media-panel draggable${floatingPanelPos ? " moved" : ""}${floatingPanelDragging ? " dragging" : ""}`}
            style={floatingPanelPos ? { left: floatingPanelPos.x, top: floatingPanelPos.y } : undefined}
            role="dialog"
            aria-modal="false"
            aria-label={openMedia.path}
          >
            <div className="editor-toolbar editor-drag-handle" title={t("dragFileWindow")} onPointerDown={startFloatingPanelDrag}>
              <div className="editor-name"><span className="file-icon">{openMedia.kind.slice(0, 3).toUpperCase()}</span>{openMedia.path}</div>
              <div className="editor-actions">
                <button
                  className="open-external-button"
                  onClick={() => void openFileWithSystem(openMedia.path)}
                  title={t("openWithSystemHint")}
                ><ExternalLink size={14} /> {t("openWithSystem")}</button>
                <button className="plain-button" onClick={() => setOpenMedia(null)} title={t("closeFile")}><X size={16} /></button>
              </div>
            </div>
            <div className="media-view">
              {openMedia.kind === "image" && <img src={openMedia.url} alt={openMedia.path} />}
              {openMedia.kind === "video" && !mediaPreviewFailed && <video src={openMedia.url} controls playsInline onError={() => setMediaPreviewFailed(true)} />}
              {openMedia.kind === "audio" && !mediaPreviewFailed && <audio src={openMedia.url} controls onError={() => setMediaPreviewFailed(true)} />}
              {openMedia.kind !== "image" && mediaPreviewFailed && (
                <div className="media-preview-fallback">
                  <p>{t("mediaPlaybackUnsupported")}</p>
                  <button type="button" className="primary-button" onClick={() => void openFileWithSystem(openMedia.path)}>
                    <ExternalLink size={14} /> {t("openWithSystem")}
                  </button>
                </div>
              )}
            </div>
            {openMedia.kind === "image" && mediaPhotos.length > 1 && mediaPhotoIndex >= 0 && (
              <>
                <button
                  type="button"
                  className="media-nav media-nav-prev"
                  onClick={() => stepOpenMediaPhoto(-1)}
                  title={t("previousPhoto")}
                  aria-label={t("previousPhoto")}
                ><ChevronLeft size={24} /></button>
                <button
                  type="button"
                  className="media-nav media-nav-next"
                  onClick={() => stepOpenMediaPhoto(1)}
                  title={t("nextPhoto")}
                  aria-label={t("nextPhoto")}
                ><ChevronRight size={24} /></button>
                <span className="media-counter">{mediaPhotoIndex + 1} / {mediaPhotos.length}</span>
              </>
            )}
          </section>
        </div>
      )}
      {sandboxLimitsOpen && (
        <div className="name-dialog-backdrop" onMouseDown={(event) => { if (event.target === event.currentTarget) setSandboxLimitsOpen(false); }}>
          <form className="name-dialog" role="dialog" aria-modal="true" onSubmit={(event) => void saveSandboxLimits(event)}>
            <h2>{t("sbxLimits")}</h2>
            <p>{t("sbxLimitsHint")}</p>
            <label htmlFor="sbx-memory-input">{t("sbxMemory")}</label>
            <input
              id="sbx-memory-input"
              value={sandboxMemoryDraft}
              placeholder="800m"
              autoFocus
              onChange={(event) => setSandboxMemoryDraft(event.target.value)}
            />
            <label htmlFor="sbx-cpus-input">{t("sbxCpus")}</label>
            <input
              id="sbx-cpus-input"
              value={sandboxCpusDraft}
              inputMode="numeric"
              onChange={(event) => setSandboxCpusDraft(event.target.value.replace(/[^\d]/g, "").slice(0, 2))}
            />
            <div className="name-dialog-actions">
              <button type="button" className="secondary-button" onClick={() => setSandboxLimitsOpen(false)}>{t("cancel")}</button>
              <button type="submit" className="primary-button"><Save size={13} /> {t("save")}</button>
            </div>
          </form>
        </div>
      )}
      {historySettingsOpen && (
        <div className="name-dialog-backdrop" onMouseDown={(event) => { if (event.target === event.currentTarget) setHistorySettingsOpen(false); }}>
          <form className="name-dialog" role="dialog" aria-modal="true" aria-labelledby="history-settings-title" onSubmit={(event) => void saveHistorySettings(event)}>
            <h2 id="history-settings-title">{t("historySettingsTitle")}</h2>
            <p>{t("historySettingsDialogHint")}</p>
            <label htmlFor="history-initial-input">{t("historyInitialPageSize")}</label>
            <input
              id="history-initial-input"
              type="number"
              min={5}
              max={200}
              value={historyInitialDraft}
              autoFocus
              onChange={(event) => setHistoryInitialDraft(event.target.value)}
            />
            <label htmlFor="history-older-input">{t("historyOlderPageSize")}</label>
            <input
              id="history-older-input"
              type="number"
              min={5}
              max={200}
              value={historyOlderDraft}
              onChange={(event) => setHistoryOlderDraft(event.target.value)}
            />
            <p className="name-dialog-hint">{t("historySettingsHint")}</p>
            <div className="name-dialog-actions">
              <button type="button" className="secondary-button" onClick={() => setHistorySettingsOpen(false)}>{t("cancel")}</button>
              <button type="submit" className="primary-button"><Save size={13} /> {t("save")}</button>
            </div>
          </form>
        </div>
      )}
      {recreateSbxOpen && (
        <div className="name-dialog-backdrop" onMouseDown={(event) => { if (event.target === event.currentTarget && !recreatingSbx) setRecreateSbxOpen(false); }}>
          <form className="name-dialog" role="dialog" aria-modal="true" aria-labelledby="recreate-sbx-title" onSubmit={(event) => void recreateSbx(event)}>
            <h2 id="recreate-sbx-title">{t("recreateSbxTitle")}</h2>
            <p>{t("recreateSbxDescription")}</p>
            <p className="name-dialog-warning">{t("recreateSbxWarning")}</p>
            <label htmlFor="recreate-sbx-memory-input">{t("sbxMemory")}</label>
            <input
              id="recreate-sbx-memory-input"
              value={recreateMemoryDraft}
              placeholder="4g"
              autoFocus
              disabled={recreatingSbx}
              onChange={(event) => setRecreateMemoryDraft(event.target.value)}
            />
            <label htmlFor="recreate-sbx-cpus-input">{t("sbxCpus")}</label>
            <input
              id="recreate-sbx-cpus-input"
              value={recreateCpusDraft}
              inputMode="numeric"
              disabled={recreatingSbx}
              onChange={(event) => setRecreateCpusDraft(event.target.value.replace(/[^\d]/g, "").slice(0, 2))}
            />
            <p className="name-dialog-hint">{t("recreateSbxLimitsHint")}</p>
            <div className="name-dialog-actions">
              <button type="button" className="secondary-button" disabled={recreatingSbx} onClick={() => setRecreateSbxOpen(false)}>{t("cancel")}</button>
              <button type="submit" className="danger-button" disabled={recreatingSbx}>
                {recreatingSbx ? <LoaderCircle className="spin" size={13} /> : <RefreshCw size={13} />} {recreatingSbx ? t("recreatingSbx") : t("recreateSbxConfirm")}
              </button>
            </div>
          </form>
        </div>
      )}
      {sbxInfo && (
        <div className="editor-backdrop" onMouseDown={(event) => { if (event.target === event.currentTarget) setSbxInfo(null); }}>
          <section className="editor-panel runtime-info-panel" role="dialog" aria-modal="true" aria-label={t("runtimeInfo")}>
            <div className="editor-toolbar">
              <div className="editor-name"><span className="file-icon">SBX</span>{sbxInfo.name || project.name}</div>
              <div className="editor-actions">
                <button className="plain-button" onClick={() => void openSbxInfo()} disabled={sbxInfoLoading} title={t("refreshFiles")}>
                  {sbxInfoLoading ? <LoaderCircle className="spin" size={14} /> : <RefreshCw size={14} />}
                </button>
                <button className="plain-button" onClick={() => setSbxInfo(null)} title={t("closeFile")}><X size={16} /></button>
              </div>
            </div>
            <div className="runtime-info-body">
              <p>{t("runtimeInfoHint")}</p>
              {sbxInfo.error ? <pre className="runtime-info-error">{sbxInfo.error}</pre> : <pre className="runtime-info-output">{sbxInfo.output || (sbxInfoLoading ? t("loadingFiles") : "")}</pre>}
            </div>
          </section>
        </div>
      )}
      {logsOpen && (
        <div className="editor-backdrop" onMouseDown={(event) => { if (event.target === event.currentTarget) setLogsOpen(false); }}>
          <section className="editor-panel runtime-info-panel logs-panel" role="dialog" aria-modal="true" aria-label={t("logsTitle")}>
            <div className="editor-toolbar">
              <div className="editor-name"><ScrollText size={14} /> {t("logsTitle")}<span className="logs-live"><span /> {t("logsLive")}</span></div>
              <div className="editor-actions">
                <button
                  className={`plain-button${logFollow ? " active" : ""}`}
                  onClick={() => setLogFollow((value) => !value)}
                  title={t("logsLive")}
                ><ArrowDown size={14} /></button>
                <button className="plain-button" onClick={() => void window.opencode.openLogsFolder()} title={t("logsOpenFolder")}><FolderOpen size={14} /></button>
                <button
                  className="plain-button"
                  onClick={() => {
                    void window.opencode.copyText(visibleLogs.map((line) => `${new Date(line.at).toISOString()} ${line.text}`).join("\n"))
                      .then(() => { setLogNotice(t("logsCopied")); window.setTimeout(() => setLogNotice(""), 2_000); })
                      .catch(() => undefined);
                  }}
                  title={t("logsCopy")}
                ><Copy size={14} /></button>
                <button
                  className="plain-button"
                  onClick={() => { void window.opencode.clearLogs().then(() => setLogLines([])).catch(() => undefined); }}
                  title={t("logsClear")}
                ><Trash2 size={14} /></button>
                <button className="plain-button" onClick={() => setLogsOpen(false)} title={t("closeFile")}><X size={16} /></button>
              </div>
            </div>
            <div className="logs-tools">
              <input
                className="logs-filter"
                value={logFilter}
                onChange={(event) => setLogFilter(event.target.value)}
                placeholder={t("logsFilter")}
                spellCheck={false}
              />
              {logNotice && <span className="logs-notice">{logNotice}</span>}
            </div>
            <div className="runtime-info-body logs-body">
              <p>{t("logsHint")}</p>
              <div ref={logsScroll} className="logs-output">
                {visibleLogs.length === 0
                  ? <div className="logs-empty">{t("logsEmpty")}</div>
                  : visibleLogs.map((line, index) => (
                    <div
                      key={`${line.at}:${index}`}
                      className={`logs-line${/error|failed|stale|reconnect|missing|timeout/i.test(line.text) ? " warn" : ""}`}
                    >
                      <span className="logs-time">{new Date(line.at).toLocaleTimeString(undefined, { hour12: false })}</span>
                      <span className="logs-text">{line.text}</span>
                    </div>
                  ))}
              </div>
            </div>
          </section>
        </div>
      )}
      {nameDialogContent}
      {compactDialogContent}
      {renameDialogContent}
      {sessionGroupDialogContent}
      {sessionCreateDialogContent}
      {contractorDialogContent}
      {syncDialogContent}
      {authDialogContent}
      {deleteDialogContent}
      {keepAliveDialogContent}
      {sessionMenu && project && (
        <div
          className="session-context-menu"
          style={{ left: sessionMenu.x, top: sessionMenu.y }}
          role="menu"
          onMouseDown={(event) => event.stopPropagation()}
        >
          {sessionMenu.kind === "session" ? (menuSession && <>
            {!menuContractorOwner && <>
              <button
                type="button"
                role="menuitem"
                onClick={() => { setSessionMenu(null); openSessionGroupDialog(menuSession); }}
              ><FolderInput size={14} /><span>{t("moveSessionToGroup")}</span></button>
              <button
                type="button"
                role="menuitem"
                onClick={() => {
                  setSessionMenu(null);
                  setSessionCreateDialog({ kind: "continue", source: menuSession, name: menuSession.title });
                }}
              ><MessageSquarePlus size={14} /><span>{t("continueSession")}</span></button>
            </>}
            {!menuContractorOwner && menuSession.backend === "codex" && (
              <button
                type="button"
                role="menuitem"
                onClick={() => {
                  setSessionMenu(null);
                  openContractorDialog(menuSession);
                }}
              ><Lock size={14} /><span>{t("codexContractor")}</span></button>
            )}
            <button
              type="button"
              role="menuitem"
              onClick={() => {
                setSessionMenu(null);
                setRenameDialog({ sessionId: menuSession.id, name: menuSession.title });
              }}
            ><Pencil size={14} /><span>{t("renameSession")}</span></button>
            <button
              type="button"
              role="menuitem"
              className="danger"
              disabled={v2RunActive && menuSession.id === session?.id}
              title={t(v2RunActive && menuSession.id === session?.id ? "runningSessionDeleteError" : "deleteSession")}
              onClick={() => {
                setSessionMenu(null);
                setDeleteDialog({ kind: "session", sessionId: menuSession.id, name: menuSession.title });
              }}
            ><Trash2 size={14} /><span>{t("deleteSession")}</span></button>
          </>) : (<>
            <button
              type="button"
              role="menuitem"
              onClick={() => { setSessionMenu(null); openRenameGroupDialog(sessionMenu.name); }}
            ><Pencil size={14} /><span>{t("renameSessionGroup")}</span></button>
            <button
              type="button"
              role="menuitem"
              onClick={() => {
                setSessionMenu(null);
                setSessionCreateDialog({ kind: "group", group: sessionMenu.name, name: t("newSession") });
              }}
            ><MessageSquarePlus size={14} /><span>{t("newSessionInGroup")}</span></button>
          </>)}
        </div>
      )}
      {fileContext && (
        <div
          className="file-context-menu"
          style={{ left: fileContext.x, top: fileContext.y }}
          onMouseDown={(event) => event.stopPropagation()}
        >
          {(!fileContext.entry || fileContext.entry.directory) && <>
            <button type="button" onClick={() => { setFileContext(null); createFile(fileContext.directory); }}>{t("newFile")}</button>
            <button type="button" onClick={() => { setFileContext(null); createFolder(fileContext.directory); }}>{t("createFolder")}</button>
            {fileClipboard && fileClipboard.project === project.name && (
              <button type="button" onClick={() => { setFileContext(null); void pasteIntoDirectory(fileContext.directory); }}>
                {t("pasteFile")}
              </button>
            )}
            <button type="button" onClick={() => { setFileContext(null); void pasteIntoDirectory(fileContext.directory, true); }}>
              {t("pasteClipboard")}
            </button>
          </>}
          {fileContext.entry && <>
            <button type="button" onClick={() => {
              const path = fileContext.entry!.path;
              setFileContext(null);
              void copyRelativePath(path);
            }}>{t("copyPath")}</button>
            <button type="button" onClick={() => {
              const entry = fileContext.entry!;
              setFileRename({ path: entry.path, name: entry.name, directory: entry.directory });
              setFileRenameDraft(entry.name);
              setFileContext(null);
            }}>{t("renameFile")}</button>
            <button type="button" onClick={() => {
              setFileClipboard({ mode: "copy", project: project.name, path: fileContext.entry!.path });
              setFileContext(null);
            }}>{t("copyFile")}</button>
            <button type="button" onClick={() => {
              setFileClipboard({ mode: "cut", project: project.name, path: fileContext.entry!.path });
              setFileContext(null);
            }}>{t("cutFile")}</button>
            <button type="button" className="danger" onClick={() => {
              const entry = fileContext.entry!;
              setFileContext(null);
              setDeleteDialog({ kind: "file", path: entry.path, name: entry.name, directory: entry.directory });
            }}>{t("delete")}</button>
          </>}
        </div>
      )}
      {fileRename && (
        <div
          className="name-dialog-backdrop"
          onMouseDown={(event) => { if (event.target === event.currentTarget) setFileRename(null); }}
        >
          <form className="name-dialog" role="dialog" aria-modal="true" onSubmit={(event) => void submitFileRename(event)}>
            <h2>{t("renameFile")}</h2>
            <p>{fileRename.path}</p>
            <label htmlFor="rename-file-input">{t("fileName")}</label>
            <input
              ref={fileRenameInput}
              id="rename-file-input"
              value={fileRenameDraft}
              maxLength={255}
              autoFocus
              onChange={(event) => setFileRenameDraft(event.target.value)}
              onKeyDown={(event) => { if (event.key === "Escape") setFileRename(null); }}
            />
            <div className="name-dialog-actions">
              <button type="button" className="secondary-button" onClick={() => setFileRename(null)}>{t("cancel")}</button>
              <button type="submit" className="primary-button" disabled={!fileRenameDraft.trim()}>{t("renameFile")}</button>
            </div>
          </form>
        </div>
      )}
      {status && <div className="toast status-toast">{status}{updateReady && <button className="restart-update" onClick={() => void installUpdate()}>{t("restartUpdate")}</button>}<button onClick={() => setStatus("")}><X size={14} /></button></div>}
      {error && <div className="toast error-toast">{error}<button onClick={() => setError("")}><X size={14} /></button></div>}
    </div>
  );
}
