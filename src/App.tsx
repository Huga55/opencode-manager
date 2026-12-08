import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { FormEvent } from "react";
import {
  ArrowDown,
  ArrowLeft,
  ArrowUp,
  Check,
  ChevronDown,
  ChevronRight,
  Copy,
  FilePlus2,
  Folder,
  FolderOpen,
  FolderPlus,
  GitBranch,
  LoaderCircle,
  MessageSquarePlus,
  MessageSquareText,
  Paperclip,
  Plus,
  RefreshCw,
  Save,
  Send,
  Settings2,
  Smartphone,
  Square,
  Terminal,
  Trash2,
  X,
} from "lucide-react";
import type { AppState, ChatMessage, ChatV2Snapshot, DroppedFile, EnvironmentCheck, FileEntry, ImportedFile, Project, RawPromptOutput, TerminalOutput } from "./types";
import type { SyncStatus } from "./types";
import { localizeError, localizeProbeDiagnostic, localizeUpdateStatus, translate, type Language, type TranslationKey } from "./i18n";
import { applyV2Event, mergeV2Snapshot, v2Key as chatV2Key } from "./chatV2Store";
import QRCode from "qrcode";

type OpenFile = { path: string; content: string; editable: boolean; dirty: boolean };
type DeleteDialog = { kind: "session"; sessionId: string; name: string } | { kind: "file"; path: string };
const UNREAD_SESSIONS_STORAGE_KEY = "opencode-manager-unread-sessions";

function activeSession(project: Project | null) {
  return project?.sessions.find((session) => session.id === project.activeSessionId) ?? null;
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

function directoryCacheKey(projectName: string, directoryPath: string) {
  return JSON.stringify([projectName, directoryPath]);
}

function formatDuration(durationMs: number, language: Language) {
  const totalSeconds = Math.floor(durationMs / 1000);
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  if (language === "ru") return minutes ? `${minutes} мин ${seconds} сек` : `${seconds} сек`;
  return minutes ? `${minutes}m ${seconds}s` : `${seconds}s`;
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

async function collectDroppedFiles(dataTransfer: DataTransfer): Promise<DroppedFile[]> {
  const fallbackFiles = Array.from(dataTransfer.files);
  const items = Array.from(dataTransfer.items).map((item) => ({
    entry: item.webkitGetAsEntry(),
    file: item.getAsFile(),
  }));
  const readFileEntry = (entry: FileSystemFileEntry): Promise<File> =>
    new Promise((resolve, reject) => entry.file(resolve, reject));
  const readDirectoryEntries = async (entry: FileSystemDirectoryEntry): Promise<FileSystemEntry[]> => {
    const reader = entry.createReader();
    const entries: FileSystemEntry[] = [];
    while (true) {
      const batch = await new Promise<FileSystemEntry[]>((resolve, reject) => reader.readEntries(resolve, reject));
      if (!batch.length) return entries;
      entries.push(...batch);
    }
  };
  const visit = async (entry: FileSystemEntry, relativePath: string): Promise<DroppedFile[]> => {
    if (entry.name === ".git") return [];
    if (entry.isFile) {
      const file = await readFileEntry(entry as FileSystemFileEntry);
      return [{ file, relativePath }];
    }
    if (!entry.isDirectory) return [];
    const children = await readDirectoryEntries(entry as FileSystemDirectoryEntry);
    const descendants = await Promise.all(children
      .filter((child) => child.name !== ".git")
      .map((child) => visit(child, `${relativePath}/${child.name}`)));
    return descendants.flat();
  };

  const collected = await Promise.all(items.map((item) => item.entry
    ? visit(item.entry, item.entry.name)
    : item.file ? Promise.resolve([{ file: item.file, relativePath: item.file.name }]) : Promise.resolve([])));
  if (collected.some((files) => files.length)) return collected.flat();
  return fallbackFiles.map((file) => ({ file, relativePath: file.name }));
}

export default function App() {
  const [state, setState] = useState<AppState | null>(null);
  const [language, setLanguage] = useState<Language>(() => {
    const saved = window.localStorage.getItem("opencode-manager-language");
    if (saved === "en" || saved === "ru") return saved;
    return window.navigator.language.toLowerCase().startsWith("ru") ? "ru" : "en";
  });
  const [selectedProject, setSelectedProject] = useState<string | null>(null);
  const [sandbox, setSandbox] = useState(false);
  const [models, setModels] = useState<string[]>([]);
  const [environment, setEnvironment] = useState<EnvironmentCheck | null>(null);
  const [status, setStatus] = useState("");
  const [error, setError] = useState("");
  const [draft, setDraft] = useState("");
  const [running, setRunning] = useState(false);
  const [runningSessionId, setRunningSessionId] = useState<string | null>(null);
  const [clock, setClock] = useState(Date.now());
  const [expandedActivities, setExpandedActivities] = useState<Record<string, boolean>>({});
  const [expandedRawOutput, setExpandedRawOutput] = useState<Record<string, boolean>>({});
  const [rawOutputCache, setRawOutputCache] = useState<Record<string, RawPromptOutput>>({});
  const [loadingRawOutput, setLoadingRawOutput] = useState<Record<string, boolean>>({});
  const [view, setView] = useState<"chat" | "terminal">("chat");
  const [chatVersion, setChatVersion] = useState<"legacy" | "v2">(() => (window.localStorage.getItem("opencode-manager-chat-version") === "v2" ? "v2" : "legacy"));
  const [v2Snapshots, setV2Snapshots] = useState<Record<string, import("./types").ChatV2Snapshot>>({});
  const [v2Busy, setV2Busy] = useState(false);
  const [v2Error, setV2Error] = useState("");
  const [v2QuestionDrafts, setV2QuestionDrafts] = useState<Record<string, string>>({});
  const [showScrollToBottom, setShowScrollToBottom] = useState(false);
  const [terminalCommand, setTerminalCommand] = useState("");
  const [terminalEntries, setTerminalEntries] = useState<Record<string, TerminalOutput[]>>({});
  const [terminalRuns, setTerminalRuns] = useState<Record<string, string>>({});
  const [nameDialog, setNameDialog] = useState<"project" | "file" | "folder" | null>(null);
  const [nameDraft, setNameDraft] = useState("");
  const [fileParentDirectory, setFileParentDirectory] = useState("");
  const [deleteDialog, setDeleteDialog] = useState<DeleteDialog | null>(null);
  const [openFile, setOpenFile] = useState<OpenFile | null>(null);
  const [expandedFiles, setExpandedFiles] = useState(true);
  const [expandedDirectories, setExpandedDirectories] = useState<Record<string, boolean>>({});
  const [directoryEntries, setDirectoryEntries] = useState<Record<string, FileEntry[]>>({});
  const [loadingDirectories, setLoadingDirectories] = useState<Record<string, boolean>>({});
  const [dropActive, setDropActive] = useState(false);
  const [dropTargetDirectory, setDropTargetDirectory] = useState<string | null>(null);
  const [pendingPromptPermission, setPendingPromptPermission] = useState<SyncStatus["devices"][number] | null>(null);
  const [copiedMessageId, setCopiedMessageId] = useState<string | null>(null);
  const [unreadSessions, setUnreadSessions] = useState<Set<string>>(loadUnreadSessions);
  const [updateBusy, setUpdateBusy] = useState(false);
  const [updateReady, setUpdateReady] = useState(false);
  const [syncDialog, setSyncDialog] = useState(false);
  const [syncInfo, setSyncInfo] = useState<SyncStatus | null>(null);
  const [syncAddress, setSyncAddress] = useState("");
  const [syncQr, setSyncQr] = useState("");
  const [syncClock, setSyncClock] = useState(Date.now());
  const chatScroll = useRef<HTMLDivElement>(null);
  const stickToChatBottom = useRef(true);
  const chatScrollAnimation = useRef<number | null>(null);
  const textarea = useRef<HTMLTextAreaElement>(null);
  const terminalInput = useRef<HTMLInputElement>(null);
  const terminalScroll = useRef<HTMLDivElement>(null);
  const fileInput = useRef<HTMLInputElement>(null);
  const project = state?.projects.find((item) => item.name === selectedProject) ?? null;
  const session = activeSession(project);
  const v2Key = project && session ? `${project.name}::${session.id}` : "";
  const v2Snapshot = v2Key ? v2Snapshots[v2Key] : undefined;
  const v2SessionState = v2Snapshot?.state;
  // A run is "active" while the prompt request itself is in flight or OpenCode reports progress.
  const v2RunActive = chatVersion === "v2"
    && (v2Busy || v2SessionState?.status === "running" || v2SessionState?.status === "starting" || v2SessionState?.status === "waiting");
  const t = (key: TranslationKey, values?: Record<string, string | number>) => translate(language, key, values);

  useEffect(() => {
    window.localStorage.setItem("opencode-manager-chat-version", chatVersion);
  }, [chatVersion]);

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
      // Mirror session metadata (title/updatedAt) into the sidebar list.
      const title: string | undefined = event.type === "snapshot" ? event.snapshot?.session?.title
        : event.type === "session" ? event.state?.title
          : undefined;
      const updatedAt: number | undefined = event.type === "snapshot" ? event.snapshot?.session?.updatedAt
        : event.type === "session" ? event.state?.updatedAt
          : undefined;
      if (title || updatedAt) {
        setState((cur) => {
          if (!cur) return cur;
          return { ...cur, projects: cur.projects.map((p) => p.name !== event.projectName ? p : ({
            ...p, sessions: p.sessions.map((s) => s.id !== event.sessionId ? s : ({ ...s, title: title || s.title, updatedAt: updatedAt || s.updatedAt }))
          })) };
        });
      }
    });
    return off;
  }, []);

  useEffect(() => {
    if (chatVersion !== "v2" || !project || !session) return;
    let cancelled = false;
    setV2Busy(true);
    setV2Error("");
    void window.opencode.v2GetSnapshot(project.name, session.id, sandbox)
      .then((snap) => { if (!cancelled) setV2Snapshots((cur) => ({ ...cur, [chatV2Key(project.name, session.id)]: mergeV2Snapshot(cur[chatV2Key(project.name, session.id)], snap) })); })
      .catch((reason: unknown) => { if (!cancelled) setV2Error(localizeError(reason instanceof Error ? reason.message : String(reason), language)); })
      .finally(() => { if (!cancelled) setV2Busy(false); });
    return () => { cancelled = true; };
  }, [chatVersion, project?.name, session?.id, sandbox, language]);
  const diagnosticSuffix = (value?: string) => value ? `\n${localizeProbeDiagnostic(value, language)}` : "";
  const markSessionRead = useCallback((projectName: string, sessionId: string) => {
    const key = sessionReadKey(projectName, sessionId);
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
    window.localStorage.setItem(UNREAD_SESSIONS_STORAGE_KEY, JSON.stringify([...unreadSessions]));
  }, [unreadSessions]);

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
    const payload = JSON.stringify({
      version: 1,
      host: syncAddress,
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
    setState(fresh);
    setSandbox(fresh.sandbox);
    if (selectedProject && !fresh.projects.some((item) => item.name === selectedProject)) {
      setSelectedProject(null);
    }
  }, [selectedProject]);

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

  useEffect(() => {
    const unsubscribe = window.opencode.onOutput((event) => {
      const { sessionId, text } = event;
      if (event.status === "completed") setStatus(`${event.sessionTitle}: ${t("responseComplete")}`);
      else if (event.status === "error") setStatus(`${event.sessionTitle}: ${t("runFailed")}`);
      else if (event.status === "cancelled") setStatus(`${event.sessionTitle}: ${t("stopped")}`);
      const currentChatVisible = selectedProject === event.projectName &&
        session?.id === sessionId &&
        view === "chat" &&
        document.hasFocus();
      if (event.sourceDevice && (event.startedMessages || event.status)) {
        if (currentChatVisible) markSessionRead(event.projectName, sessionId);
        else markSessionUnread(event.projectName, sessionId);
      }
      setState((current) => {
        if (!current) return current;
        return {
          ...current,
          projects: current.projects.map((item) => {
            return {
              ...item,
              sessions: item.sessions.map((entry) => {
                if (entry.id !== sessionId) return entry;
                const messages = [...(entry.messages ?? [])];
                const incomingAssistant = event.startedMessages?.find((message) => message.role === "assistant");
                if (
                  event.startedMessages?.length &&
                  (!incomingAssistant?.id || !messages.some((message) => message.id === incomingAssistant.id))
                ) {
                  messages.push(...event.startedMessages);
                }
                const messageIndex = event.messageId
                  ? messages.findIndex((message) => message.id === event.messageId)
                  : messages.length - 1;
                const last = messages[messageIndex];
                if (!last || last.role !== "assistant") return { ...entry, messages };
                let activities = last.activities;
                if (event.activity) {
                  activities = [...(activities ?? [])];
                  const activityIndex = activities.findIndex((activity) => activity.id === event.activity?.id);
                  if (activityIndex < 0) activities.push(event.activity);
                  else activities[activityIndex] = event.activity;
                }
                messages[messageIndex] = {
                  ...last,
                  content: text === undefined ? last.content : last.content + text,
                  progress: event.progress ?? last.progress,
                  status: event.status ?? last.status,
                  rawOutputAvailable: event.rawOutputAvailable ?? last.rawOutputAvailable,
                  durationMs: event.durationMs ?? last.durationMs,
                  activities,
                };
                const lastUpdatedAt = event.startedMessages?.find((message) => message.role === "assistant")?.startedAt;
                return {
                  ...entry,
                  title: event.sessionTitle || entry.title,
                  updatedAt: event.status ? Date.now() : lastUpdatedAt ?? entry.updatedAt,
                  messages,
                };
              }),
            };
          }),
        };
      });
    });
    return unsubscribe;
  }, [language, markSessionRead, markSessionUnread, selectedProject, session?.id, view]);

  useEffect(() => {
    if (!running) return;
    const timer = window.setInterval(() => setClock(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [running]);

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

  useEffect(() => {
    stickToChatBottom.current = true;
    setShowScrollToBottom(false);
    if (chatScrollAnimation.current !== null) {
      cancelAnimationFrame(chatScrollAnimation.current);
      chatScrollAnimation.current = null;
    }
  }, [selectedProject, session?.id]);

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

  useEffect(() => {
    const element = chatScroll.current;
    if (element && stickToChatBottom.current && chatScrollAnimation.current === null) {
      element.scrollTo({ top: element.scrollHeight, behavior: "auto" });
    }
  }, [session?.messages]);

  useEffect(() => {
    if (view === "terminal") terminalScroll.current?.scrollTo({ top: terminalScroll.current.scrollHeight });
  }, [terminalEntries, selectedProject, view]);

  useEffect(() => {
    if (!selectedProject || !state?.workspacePath) {
      setModels([]);
      return;
    }
    let active = true;
    setError("");
    void window.opencode.getModels(selectedProject).then((items) => {
      if (active) setModels(items);
    }).catch((reason: unknown) => {
      if (active) {
        setModels([]);
        setError(localizeError(reason instanceof Error ? reason.message : String(reason), language));
      }
    });
    return () => { active = false; };
  }, [selectedProject, state?.workspacePath, language]);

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

  const setDevicePromptPermission = (device: SyncStatus["devices"][number], allowed: boolean) => {
    if (allowed) {
      setPendingPromptPermission(device);
      return;
    }
    void runSyncAction(() => window.opencode.setSyncDevicePromptPermission(device.id, false));
  };

  const confirmDevicePromptPermission = () => {
    if (!pendingPromptPermission) return;
    const device = pendingPromptPermission;
    setPendingPromptPermission(null);
    void runSyncAction(() => window.opencode.setSyncDevicePromptPermission(device.id, true));
  };

  const copyResponse = async (messageId: string, content: string) => {
    try {
      await window.navigator.clipboard.writeText(content);
      setCopiedMessageId(messageId);
      setStatus(t("answerCopied"));
      window.setTimeout(() => {
        setCopiedMessageId((current) => current === messageId ? null : current);
      }, 1500);
    } catch (reason) {
      setError(localizeError(reason instanceof Error ? reason.message : String(reason), language));
    }
  };

  const toggleRawOutput = async (messageId: string) => {
    const shouldExpand = !(expandedRawOutput[messageId] ?? false);
    setExpandedRawOutput((current) => ({ ...current, [messageId]: shouldExpand }));
    if (!shouldExpand || rawOutputCache[messageId] || loadingRawOutput[messageId] || !project || !session) return;

    setLoadingRawOutput((current) => ({ ...current, [messageId]: true }));
    try {
      const output = await window.opencode.getRawOutput(project.name, session.id, messageId);
      setRawOutputCache((current) => ({ ...current, [messageId]: output }));
    } catch (reason) {
      setExpandedRawOutput((current) => ({ ...current, [messageId]: false }));
      setError(localizeError(reason instanceof Error ? reason.message : String(reason), language));
    } finally {
      setLoadingRawOutput((current) => ({ ...current, [messageId]: false }));
    }
  };

  const openSyncDialog = async () => {
    setSyncDialog(true);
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
      const created = await window.opencode.createSession(project.name);
      await refresh();
      setState((current) => current ? {
        ...current,
        projects: current.projects.map((item) =>
          item.name === project.name ? { ...item, activeSessionId: created.id } : item),
      } : current);
    });
  };

  const selectSession = async (id: string) => {
    if (!project) return;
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

  const deleteSession = async (sessionId: string) => {
    if (!project) return;
    setDeleteDialog(null);
    await runAction(async () => {
      await window.opencode.deleteSession(project.name, sessionId);
      markSessionRead(project.name, sessionId);
      await refresh();
    });
  };

  const send = async () => {
    const prompt = draft;
    if (!project || !session || !prompt.trim() || (chatVersion === "legacy" ? running : v2Busy)) return;
    if (!environment?.opencode) {
      setError(t("installOpenCodeRestart"));
      return;
    }
    if (sandbox && !environment.sandbox) {
      setError(`${t("sbxUnavailable")}${diagnosticSuffix(environment.sandboxDiagnostic)}`);
      return;
    }
    setDraft("");
    setClock(Date.now());
    setError("");
    setV2Error("");
    if (chatVersion === "v2") {
      setV2Busy(true);
      try {
        // Live events stream in over SSE; don't snapshot mid-run and overwrite streamed content.
        await window.opencode.v2SendPrompt(project.name, session.id, prompt, sandbox);
      } catch (reason) {
        setV2Error(localizeError(reason instanceof Error ? reason.message : String(reason), language));
        // Keep the user's text: the optimistic row was removed, so nothing was sent.
        setDraft((current) => current || prompt);
      } finally {
        setV2Busy(false);
        textarea.current?.focus();
      }
      return;
    }
    setRunning(true);
    setRunningSessionId(session.id);
    try {
      await window.opencode.sendPrompt(project.name, session.id, prompt, sandbox);
      const fresh = await window.opencode.getState();
      setState(fresh);
    } catch (reason) {
      setError(localizeError(reason instanceof Error ? reason.message : String(reason), language));
    } finally {
      setRunning(false);
      setRunningSessionId(null);
      textarea.current?.focus();
    }
  };

  const stop = async () => {
    if (chatVersion === "v2") {
      if (project && session) {
        try { await window.opencode.v2Interrupt(project.name, session.id, sandbox); }
        catch (reason) { setV2Error(localizeError(reason instanceof Error ? reason.message : String(reason), language)); }
      }
      return;
    }
    if (runningSessionId) await window.opencode.cancelPrompt(runningSessionId);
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
            [parentKey]: [...entries, nextEntry].sort(
              (a, b) => Number(b.directory) - Number(a.directory) || a.name.localeCompare(b.name),
            ),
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
            [parentKey]: [...entries, created].sort(
              (a, b) => Number(b.directory) - Number(a.directory) || a.name.localeCompare(b.name),
            ),
          };
        });
      } else {
        await refresh();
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

  const openEntry = async (entry: FileEntry) => {
    if (!project || entry.directory) return;
    await runAction(async () => {
      const content = await window.opencode.readFile(project.name, entry.path);
      setOpenFile({ path: entry.path, ...content, dirty: false });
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

  const deleteFile = async (relativePath: string) => {
    if (!project) return;
    setDeleteDialog(null);
    await runAction(async () => {
      await window.opencode.deleteFile(project.name, relativePath);
      setOpenFile(null);
      setDirectoryEntries((current) => Object.fromEntries(
        Object.entries(current).map(([key, entries]) => [key, entries.filter((entry) => entry.path !== relativePath)]),
      ));
      await refresh();
    });
  };

  const importFiles = async (files: File[], directory = "", relativePaths?: string[]) => {
    if (!project || !files.length) return;
    await runAction(async () => {
      const paths = window.opencode.droppedFilePaths(files);
      if (paths.length !== files.length || paths.some((sourcePath) => !sourcePath)) {
        throw new Error(t("cannotAccessDroppedPath"));
      }
      const imports: ImportedFile[] = paths.map((sourcePath, index) => ({
        sourcePath,
        relativePath: relativePaths?.[index] ?? (files[index].webkitRelativePath || files[index].name),
      }));
      const added = await window.opencode.addDroppedFiles(project.name, imports, directory);
      if (directory) {
        const key = directoryCacheKey(project.name, directory);
        setDirectoryEntries((current) => {
          const entries = current[key];
          if (!entries) return current;
          return {
            ...current,
            [key]: [...entries, ...added].sort(
              (a, b) => Number(b.directory) - Number(a.directory) || a.name.localeCompare(b.name),
            ),
          };
        });
      } else {
        await refresh();
      }
      setStatus(t("filesAdded", { count: paths.length }));
    });
  };

  const importDrop = async (dataTransfer: DataTransfer, directory = "") => {
    setDropActive(false);
    setDropTargetDirectory(null);
    try {
      const dropped = await collectDroppedFiles(dataTransfer);
      await importFiles(dropped.map((item) => item.file), directory, dropped.map((item) => item.relativePath));
    } catch (reason) {
      setError(localizeError(reason instanceof Error ? reason.message : String(reason), language));
    }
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
    await runAction(async () => {
      await window.opencode.setModel(project.name, model);
      setState((current) => current ? {
        ...current,
        projects: current.projects.map((item) => item.name === project.name ? { ...item, model } : item),
      } : current);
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

  const messages = useMemo(() => session?.messages ?? [], [session]);
  const executionLabel = sandbox
    ? environment === null ? t("modeChecking") : environment.sandbox ? t("modeActive") : t("modeUnavailable")
    : t("modeLocal");
  const executionStatusClass = sandbox
    ? environment === null ? "checking" : environment.sandbox ? "sandbox" : "unavailable"
    : "local";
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
        <h2 id="delete-dialog-title">{t(deleteDialog.kind === "session" ? "confirmDeleteSessionTitle" : "confirmDeleteFileTitle")}</h2>
        <p id="delete-dialog-description">
          {deleteDialog.kind === "session"
            ? t("confirmDeleteSessionDescription", { name: deleteDialog.name })
            : t("confirmDeleteFileDescription", { file: deleteDialog.path, project: project.name })}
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
  const pairingSeconds = syncInfo?.pairingExpiresAt
    ? Math.max(0, Math.ceil((syncInfo.pairingExpiresAt - syncClock) / 1000))
    : 0;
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
                  <button className="sync-revoke-button" onClick={() => void runSyncAction(() => window.opencode.revokeSyncDevice(device.id))}>
                    {t("revokeDevice")}
                  </button>
                </div>
              </div>
            ))
            : <p className="sync-empty-devices">{t("noPairedDevices")}</p>}
        </div>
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
            {state.projects.map((item) => (
              <button key={item.name} className="project-row" onClick={() => openProject(item.name)}>
                <Folder size={16} /><span>{item.name}</span><ChevronRight size={14} className="row-chevron" />
              </button>
            ))}
            {state.projects.length === 0 && <div className="empty-sidebar">{t("emptyProjects")}</div>}
          </div>
          <button className="new-project-button" onClick={createProject}><FolderPlus size={16} /> {t("newProject")}</button>
          <div className="sidebar-bottom">
            <div className={`execution-mode ${executionStatusClass}`}>
              <span>{t("openCodeExecution")}</span>
              <strong>{executionLabel}</strong>
            </div>
            <button className={`sandbox-toggle ${sandbox ? "checked" : ""}`} onClick={toggleSandbox} disabled={running}>
              <span className="switch"><span /></span>
              <span>{sandbox ? t("switchToLocal") : t("switchToSbx")}</span>
            </button>
            {!environment?.sandbox && <button className="sandbox-config" onClick={chooseSandboxExecutable} disabled={running}>{t("selectSbxExecutable")}</button>}
            {!environment?.sandbox && environment?.sandboxDiagnostic && <details className="environment-details">
              <summary>{t("sbxCheckDetails")}</summary><pre>{localizeProbeDiagnostic(environment.sandboxDiagnostic, language)}</pre>
            </details>}
            {!environment?.opencode && environment?.opencodeDiagnostic && <details className="environment-details">
              <summary>{t("openCodeCheckDetails")}</summary><pre>{localizeProbeDiagnostic(environment.opencodeDiagnostic, language)}</pre>
            </details>}
            {!state.gitBashInstalled && <p className="mini-warning">{t("gitBashRequired")}</p>}
          </div>
        </aside>
        <main className="welcome-main">
          <div className="welcome-orbit"><div /><div /><div /><Terminal size={36} /></div>
          <span className="eyebrow">{t("readyWhenYouAre")}</span>
          <h1>{t("welcomeTitleLineOne")}<br /><em>{t("welcomeTitleLineTwo")}</em></h1>
          <p>{t("welcomeDescription")}</p>
          <button className="primary-button" onClick={createProject}><Plus size={17} /> {t("createProject")}</button>
          <div className="local-note"><GitBranch size={14} /> {t("localWorkspace")} <span>·</span> {formatProjectCount(state.projects.length, language)}</div>
        </main>
        {nameDialogContent}
        {syncDialogContent}
        {error && <div className="toast error-toast">{error}<button onClick={() => setError("")}><X size={14} /></button></div>}
        {status && <div className="toast status-toast">{status}{updateReady && <button className="restart-update" onClick={() => void installUpdate()}>{t("restartUpdate")}</button>}<button onClick={() => setStatus("")}><X size={14} /></button></div>}
      </div>
    );
  }

  const renderFileEntry = (entry: FileEntry, depth: number) => {
    const cacheKey = directoryCacheKey(project.name, entry.path);
    const isExpanded = expandedDirectories[cacheKey] ?? false;
    const children = directoryEntries[cacheKey];
    const isLoading = loadingDirectories[cacheKey] ?? false;
    return (
      <div className="file-tree-branch" key={entry.path}>
        <button
          type="button"
          style={{ paddingLeft: `${6 + Math.min(depth, 5) * 11}px` }}
          title={entry.path}
          aria-expanded={entry.directory ? isExpanded : undefined}
          onDragOver={entry.directory ? (event) => {
            event.preventDefault();
            event.stopPropagation();
            event.dataTransfer.dropEffect = "copy";
            setDropTargetDirectory(entry.path);
          } : undefined}
          onDragLeave={entry.directory ? (event) => {
            event.stopPropagation();
            if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setDropTargetDirectory(null);
          } : undefined}
          onDrop={entry.directory ? (event) => {
            event.preventDefault();
            event.stopPropagation();
            void importDrop(event.dataTransfer, entry.path);
          } : undefined}
          onClick={() => entry.directory ? void toggleDirectory(entry) : void openEntry(entry)}
          className={`file-row ${entry.directory ? "file-directory" : ""} ${openFile?.path === entry.path ? "selected" : ""} ${dropTargetDirectory === entry.path ? "drop-target" : ""}`}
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
        {entry.directory && (
          <div className="file-tree-actions">
            <button type="button" className="plain-button" title={t("createFile")} aria-label={`${t("createFile")}: ${entry.path}`} onClick={() => createFile(entry.path)}>
              <FilePlus2 size={12} />
            </button>
            <button type="button" className="plain-button" title={t("createFolder")} aria-label={`${t("createFolder")}: ${entry.path}`} onClick={() => createFolder(entry.path)}>
              <FolderPlus size={12} />
            </button>
          </div>
        )}
        {entry.directory && isExpanded && (
          <div className="file-tree-children" role="group">
            {isLoading
              ? <p className="empty-files">{t("loadingFiles")}</p>
              : children?.length
                ? children.map((child) => renderFileEntry(child, depth + 1))
                : children ? <p className="empty-files">{t("emptyFolder")}</p> : null}
          </div>
        )}
      </div>
    );
  };

  const activeMessages: ChatMessage[] = messages;

  return (
    <div className={`app-shell project-mode ${dropActive ? "drop-active" : ""}`}
      onDragOver={(event) => { event.preventDefault(); setDropActive(true); }}
      onDragLeave={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setDropActive(false);
      }}
      onDrop={(event) => {
        event.preventDefault();
        void importDrop(event.dataTransfer);
      }}>
      <header className="topbar">
        <div className="brand"><div className="brand-mark small"><Terminal size={17} /></div><span>opencode<span className="brand-light"> manager</span></span></div>
        <div className="breadcrumb"><button onClick={() => { setSelectedProject(null); setOpenFile(null); }}><ArrowLeft size={15} /> {t("projects")}</button><ChevronRight size={14} /><strong>{project.name}</strong></div>
        <div className="topbar-right">
          {languageControl}
          {syncButton}
          <span className={`environment-pill ${state.gitBashInstalled && environment?.opencode ? "good" : "bad"}`}><span className="status-dot" /> {!state.gitBashInstalled ? t("gitBashMissing") : !environment?.opencode ? t("openCodeNotFound") : t("openCodeReady")}</span>
          <button className="icon-button update-button" title={t("checkForUpdates")} onClick={checkUpdates} disabled={updateBusy}>
            {updateBusy ? <LoaderCircle className="spin" size={16} /> : <RefreshCw size={16} />}<span>v{state.version}</span>
          </button>
        </div>
      </header>
      <aside className="project-sidebar">
        <div className="sidebar-heading"><span>{t("projects")}</span><button className="plain-button" onClick={createProject} title={t("createProject")}><Plus size={16} /></button></div>
        <div className="project-list">
          {state.projects.map((item) => {
            const hasUnread = item.sessions.some((entry) => unreadSessions.has(sessionReadKey(item.name, entry.id)));
            return (
              <button key={item.name} className={`project-row ${item.name === project.name ? "selected" : ""} ${hasUnread ? "unread" : ""}`} onClick={() => openProject(item.name)}>
                <Folder size={16} /><span>{item.name}</span>
                {hasUnread && <span className="unread-indicator" title={t("unreadMessages")} />}
                <ChevronRight size={14} className="row-chevron" />
              </button>
            );
          })}
        </div>
        <div className="sidebar-section-title session-heading"><span>{t("sessions")}</span><button className="plain-button" onClick={newSession} title={t("newSession")}><Plus size={16} /></button></div>
        <div className="session-list">
          {[...project.sessions].sort((left, right) => right.updatedAt - left.updatedAt).map((item) => (
            <div key={item.id} className="session-row-item">
              <button className={`session-row ${item.id === session?.id ? "selected" : ""} ${unreadSessions.has(sessionReadKey(project.name, item.id)) ? "unread" : ""}`} onClick={() => selectSession(item.id)}>
                <MessageSquarePlus size={15} /><span>{item.title}</span>
                {unreadSessions.has(sessionReadKey(project.name, item.id)) &&
                  <span className="unread-indicator" title={t("unreadMessages")} />}
              </button>
              <button
                className="session-delete-button"
                title={t(runningSessionId === item.id ? "runningSessionDeleteError" : "deleteSession")}
                aria-label={`${t("deleteSession")}: ${item.title}`}
                disabled={runningSessionId === item.id}
                onClick={() => setDeleteDialog({ kind: "session", sessionId: item.id, name: item.title })}
              >
                <Trash2 size={13} />
              </button>
            </div>
          ))}
        </div>
        <div className="sidebar-bottom">
          <div className={`execution-mode ${executionStatusClass}`}>
            <span>{t("openCodeExecution")}</span>
            <strong>{executionLabel}</strong>
          </div>
          <button className={`sandbox-toggle ${sandbox ? "checked" : ""}`} onClick={toggleSandbox} disabled={running}>
            <span className="switch"><span /></span><span>{sandbox ? t("switchToLocal") : t("switchToSbx")}</span>
          </button>
          {!environment?.sandbox && <button className="sandbox-config" onClick={chooseSandboxExecutable} disabled={running}>{t("selectSbxExecutable")}</button>}
          {!environment?.sandbox && environment?.sandboxDiagnostic && <details className="environment-details">
            <summary>{t("sbxCheckDetails")}</summary><pre>{localizeProbeDiagnostic(environment.sandboxDiagnostic, language)}</pre>
          </details>}
          {!environment?.opencode && environment?.opencodeDiagnostic && <details className="environment-details">
            <summary>{t("openCodeCheckDetails")}</summary><pre>{localizeProbeDiagnostic(environment.opencodeDiagnostic, language)}</pre>
          </details>}
          <button className="workspace-link" onClick={chooseWorkspace}><Settings2 size={14} /> {t("projectsFolder")}</button>
        </div>
      </aside>
      <section className="files-panel">
        <div className="panel-title">
          <span>{t("projectFiles")}</span>
          <div className="file-panel-actions">
            <button className="plain-button" onClick={() => createFile()} title={t("createFile")}><FilePlus2 size={15} /></button>
            <button className="plain-button" onClick={() => createFolder()} title={t("createFolder")}><FolderPlus size={15} /></button>
          </div>
        </div>
        <button className="file-root" onClick={() => setExpandedFiles(!expandedFiles)}>
          {expandedFiles ? <ChevronDown size={14} /> : <ChevronRight size={14} />}<Folder size={15} />{project.name}
        </button>
        {expandedFiles && <div className="file-list">
          {project.files.map((entry) => renderFileEntry(entry, 0))}
          {project.files.length === 0 && <p className="empty-files">{t("noFilesYet")}</p>}
        </div>}
        <div className="file-add-actions">
          <button className="file-add-button" onClick={() => createFile()}><Plus size={15} /> {t("newFile")}</button>
          <button className="file-add-button" onClick={() => createFolder()}><FolderPlus size={14} /> {t("createFolder")}</button>
        </div>
      </section>
      <main className="work-area">
        <div className="work-toolbar">
          <div className="toolbar-context"><span className="context-dot" />{session?.title ?? t("newSession")}</div>
          <div className="view-switch">
            <button className={view === "chat" ? "selected" : ""} onClick={() => setView("chat")}><MessageSquareText size={14} /> {t("chat")}</button>
            <button className={view === "terminal" ? "selected" : ""} onClick={() => setView("terminal")}><Terminal size={14} /> {t("terminal")}</button>
          </div>
          {view === "chat" && (
            <div className="view-switch chat-version-switch" title="Chat implementation">
              <button className={chatVersion === "legacy" ? "selected" : ""} onClick={() => setChatVersion("legacy")}>Legacy</button>
              <button className={chatVersion === "v2" ? "selected" : ""} onClick={() => setChatVersion("v2")}>Chat v2</button>
            </div>
          )}
          <span className={`execution-indicator ${executionStatusClass}`} title={sandbox && !environment?.sandbox ? t("executionModeWarning") : undefined}>
            <span />{executionLabel}
          </span>
          <div className="toolbar-controls">
            {view === "chat" && <>
              <label className="model-select">
                <span>{t("model")}</span>
                <select value={project.model} onChange={(event) => void setModel(event.target.value)} aria-label={t("selectModel")}>
                  <option value="">{t("defaultModel")}</option>
                  {project.model && !models.includes(project.model) && <option value={project.model}>{project.model}</option>}
                  {models.map((model) => <option key={model} value={model}>{model}</option>)}
                </select>
                <ChevronDown size={13} />
              </label>
              <button className="icon-button" title={t("newSession")} onClick={newSession}><MessageSquarePlus size={16} /></button>
            </>}
            <button className="icon-button" title={t("checkOpenCodeAndSbx")} onClick={checkEnvironment}><RefreshCw size={15} /></button>
          </div>
        </div>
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
          {chatVersion === "v2" ? (
            !v2Snapshot?.messages?.length ? (
              <div className="chat-empty">
                <div className="chat-empty-icon"><Terminal size={23} /></div>
                <span className="eyebrow">{t("readyWhenYouAre")}</span>
                <h2>{t("startWithPrompt")}</h2>
                <p>Chat v2 mirrors the real OpenCode session (live events + history).</p>
                {v2Busy && <p className="v2-status-line"><LoaderCircle className="spin" size={13} /> Loading session…</p>}
                {v2Error && <p className="v2-error-line">{v2Error}</p>}
              </div>
            ) : (
              <div className="messages v2-messages">
                {v2Snapshot.messages.map((message) => (
                  <article key={message.id} className={`message ${message.role === "user" ? "user" : "assistant"} v2-message`}>
                    <div className="message-avatar">{message.role === "user" ? "Y" : <Terminal size={14} />}</div>
                    <div className="message-body">
                      <div className="message-heading">
                        <div className="message-label">{message.role === "user" ? t("you") : message.role === "assistant" ? t("openCode") : message.role}</div>
                        {message.role === "assistant" && (
                          <span className={`v2-msg-status ${message.status ?? "completed"}`}>{message.status ?? "completed"}</span>
                        )}
                      </div>
                      <div className="v2-parts">
                        {message.parts.map((part) => (
                          <div key={part.id} className={`v2-part v2-part-${part.kind} ${part.toolState ?? part.status ?? ""}`}>
                            {part.kind === "text" && <pre className="v2-text">{part.text}</pre>}
                            {part.kind === "reasoning" && <details className="v2-reasoning"><summary>Reasoning</summary><pre>{part.text}</pre></details>}
                            {part.kind === "tool" && (
                              <div className={`v2-tool-card ${part.toolState ?? "pending"}`}>
                                <div className="v2-tool-header">
                                  <span className="v2-tool-dot" />
                                  <strong>{part.toolName ?? "tool"}</strong>
                                  <span className="v2-tool-state">{part.toolState ?? part.status ?? "pending"}</span>
                                </div>
                                {part.input && <details className="v2-tool-detail"><summary>Input</summary><pre>{part.input}</pre></details>}
                                {part.output && <details className="v2-tool-detail" open={part.toolState !== "completed"}><summary>Output</summary><pre>{part.output}</pre></details>}
                                {part.error && <div className="v2-tool-error"><pre>{part.error}</pre></div>}
                              </div>
                            )}
                            {(part.kind === "status" || part.kind === "step") && <div className="v2-status-part">{part.text ?? part.status}</div>}
                            {part.kind === "error" && <div className="v2-error-part"><pre>{part.error ?? part.text}</pre></div>}
                            {(part.kind === "file" || part.kind === "patch") && <div className="v2-file-part"><strong>{part.kind}</strong>{part.text && <pre>{part.text}</pre>}</div>}
                          </div>
                        ))}
                      </div>
                    </div>
                  </article>
                ))}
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
                    {v2SessionState?.pendingQuestions?.map((q) => (
                      <div key={q.id} className="v2-interaction-card question">
                        <div className="v2-interaction-title">Question / form</div>
                        <div className="v2-interaction-body">
                          <strong>{q.title ?? "Question"}</strong>
                          <div className="v2-question-fields">
                            {(Array.isArray(q.fields) ? q.fields : []).map((field: any, index: number) => (
                              <div key={field?.key ?? index} className="v2-question-field">
                                <span>{field?.title ?? field?.key ?? "field"}</span>
                                {field?.type && <em>{field.type}</em>}
                                {Array.isArray(field?.options) && field.options.length > 0 && (
                                  <span className="v2-question-options">
                                    {field.options.map((option: any) => option?.value ?? option?.label ?? String(option)).join(" · ")}
                                  </span>
                                )}
                              </div>
                            ))}
                          </div>
                        </div>
                        <textarea
                          className="v2-question-input"
                          placeholder='Answer as JSON (e.g. {"field":"value"}) or plain text'
                          value={v2QuestionDrafts[q.id] ?? ""}
                          onChange={(e) => setV2QuestionDrafts((c) => ({ ...c, [q.id]: e.target.value }))}
                        />
                        <div className="v2-interaction-actions">
                          <button className="primary-button" onClick={() => {
                            if (!project || !session) return;
                            const raw = v2QuestionDrafts[q.id] ?? "";
                            const fields = Array.isArray(q.fields) ? q.fields : [];
                            const first = fields[0] && typeof fields[0] === "object" ? (fields[0] as Record<string, unknown>) : null;
                            const key = first && typeof first.key === "string" ? first.key : undefined;
                            const fieldType = first && typeof first.type === "string" ? first.type : undefined;
                            let parsedAnswer: unknown;
                            let hasParsedAnswer = false;
                            try { parsedAnswer = JSON.parse(raw); hasParsedAnswer = true; } catch { /* plain text */ }
                            // The API expects a map of field keys to typed values (`Form.Answer`).
                            let value: unknown = hasParsedAnswer ? parsedAnswer : raw;
                            if (!hasParsedAnswer && (fieldType === "number" || fieldType === "integer")) {
                              const numeric = Number(raw);
                              if (Number.isFinite(numeric)) value = numeric;
                            } else if (!hasParsedAnswer && fieldType === "boolean") {
                              value = /^(true|1|yes|y)$/i.test(raw.trim());
                            }
                            const answer = parsedAnswer && typeof parsedAnswer === "object" && !Array.isArray(parsedAnswer)
                              ? parsedAnswer
                              : { [key ?? "answer"]: value };
                            void window.opencode.v2ReplyQuestion(project.name, session.id, q.id, answer, sandbox)
                              .then(() => window.opencode.v2GetSnapshot(project.name, session.id, sandbox))
                              .then((snap) => setV2Snapshots((c)=>{const k=`${project.name}::${session.id}`;return {...c,[k]:mergeV2Snapshot(c[k],snap)};}))
                              .catch((e)=>setV2Error(String(e)));
                          }}>Submit answer</button>
                        </div>
                      </div>
                    ))}
                  </div>
                ) : null}
                {v2SessionState?.status && v2SessionState.status !== "idle" && v2SessionState.status !== "completed" && (
                  <div className={`v2-session-status ${v2SessionState.status}`}>
                    {(v2SessionState.status === "running" || v2SessionState.status === "starting" || v2SessionState.status === "waiting") && <LoaderCircle className="spin" size={12} />}
                    {" "}Session: {v2SessionState.status}{v2SessionState.error ? ` — ${v2SessionState.error}` : ""}
                  </div>
                )}
                {v2SessionState?.model && (
                  <div className="v2-session-model" title={v2SessionState.model.variant ? `variant: ${v2SessionState.model.variant}` : undefined}>
                    Model: {v2SessionState.model.providerID}/{v2SessionState.model.id}
                    {v2SessionState.model.variant && v2SessionState.model.variant !== "default" ? ` · ${v2SessionState.model.variant}` : ""}
                  </div>
                )}
                {v2Error && <p className="v2-error-line">{v2Error}</p>}
              </div>
            )
          ) : !activeMessages.length ? (
            <div className="chat-empty">
              <div className="chat-empty-icon"><Terminal size={23} /></div>
              <span className="eyebrow">{t("readyWhenYouAre")}</span>
              <h2>{t("startWithPrompt")}</h2>
              <p>{t("runningInProject")} <strong>{project.name}</strong>.<br />{t("addContextByDrop")}</p>
              <div className="prompt-suggestion" onClick={() => setDraft(t("promptSuggestion"))}>
                <span>↳</span> {t("promptSuggestion")}
              </div>
            </div>
          ) : (
            <div className="messages">
              {activeMessages.map((message, index) => {
                const rawOutputId = message.id;
                const rawOutput = rawOutputId ? rawOutputCache[rawOutputId] : undefined;
                const rawOutputOpen = rawOutputId ? expandedRawOutput[rawOutputId] ?? false : false;
                const rawOutputIsLoading = rawOutputId ? loadingRawOutput[rawOutputId] ?? false : false;
                return (
                <article key={`${index}-${message.role}`} className={`message ${message.role}`}>
                  <div className="message-avatar">{message.role === "user" ? "Y" : <Terminal size={14} />}</div>
                  <div className="message-body">
                    <div className="message-heading">
                      <div className="message-label">
                        {message.role === "user"
                          ? message.sourceDevice ? `${t("you")} (${message.sourceDevice})` : t("you")
                          : t("openCode")}
                      </div>
                      {message.role === "assistant" && message.content && message.status !== "running" && (
                        <button
                          type="button"
                          className="copy-answer-button"
                          title={t("copyAnswer")}
                          aria-label={t("copyAnswer")}
                          onClick={() => void copyResponse(`${session?.id ?? ""}-${index}`, message.content)}
                        >
                          {copiedMessageId === `${session?.id ?? ""}-${index}` ? <Check size={12} /> : <Copy size={12} />}
                        </button>
                      )}
                    </div>
                    <pre>{message.content}</pre>
                    {message.role === "assistant" && message.status && (() => {
                      const elapsed = message.durationMs ?? (message.startedAt ? Math.max(0, clock - message.startedAt) : undefined);
                      const hasOpenCodeActivity = message.activities?.some((activity) =>
                        activity.id !== "launcher" && !activity.id.startsWith("stderr-"));
                      const noOutput = !hasOpenCodeActivity && !message.content;
                      const latestActivity = message.activities?.[message.activities.length - 1];
                      const progress = message.status === "running" && noOutput && elapsed !== undefined && elapsed > 30_000
                        ? t("noResponseYet")
                        : message.progress === "launching" && (elapsed ?? 0) < 10_000
                          ? t("startingOpenCode")
                          : message.progress === "working"
                            ? latestActivity?.title === "Thinking" ? t("thinking")
                              : latestActivity?.title === "Step complete" ? t("stepComplete")
                                : latestActivity?.title === "OpenCode error" ? t("openCodeError")
                                  : latestActivity?.title === "OpenCode CLI" ? t("openCodeCli")
                                    : latestActivity?.title === "Git Bash" ? t("gitBashLabel")
                                    : latestActivity?.title.startsWith("OpenCode event: ")
                                      ? t("openCodeEvent", { type: latestActivity.title.slice("OpenCode event: ".length) })
                                      : latestActivity?.title ?? t("working")
                            : t("waitingForOutput");
                      const statusLabel = message.status === "running"
                        ? progress
                        : message.status === "completed" ? t("responseComplete")
                          : message.status === "cancelled" ? t("stopped")
                            : t("runFailed");
                      const activityKey = `${session?.id ?? ""}-${index}`;
                      const expanded = expandedActivities[activityKey] ?? false;
                      return (
                        <>
                          <div className={`message-progress ${message.status}`}>
                            {message.status === "running" && <LoaderCircle className="spin" size={13} />}
                            <span>{statusLabel}</span>
                            {elapsed !== undefined && <time>{formatDuration(elapsed, language)}</time>}
                          </div>
                          {!!message.activities?.length && (
                            <div className="activity-panel">
                              <button
                                className="activity-toggle"
                                aria-expanded={expanded}
                                onClick={() => setExpandedActivities((current) => ({ ...current, [activityKey]: !expanded }))}
                              >
                                {expanded ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
                                <span>{t("activity")}</span>
                                <span className="activity-count">{t("stepCount", { count: message.activities.length })}</span>
                              </button>
                              {expanded && <div className="activity-list">
                                {message.activities.map((activity) => (
                                  <div key={activity.id} className={`activity-row ${activity.status}`}>
                                    <span className="activity-state-dot" />
                                    <div>
                                      <strong>{activity.title === "Thinking" ? t("thinking")
                                        : activity.title === "Step complete" ? t("stepComplete")
                                          : activity.title === "OpenCode error" ? t("openCodeError")
                                            : activity.title === "OpenCode CLI" ? t("openCodeCli")
                                              : activity.title === "Git Bash" ? t("gitBashLabel")
                                              : activity.title.startsWith("OpenCode event: ")
                                                ? t("openCodeEvent", { type: activity.title.slice("OpenCode event: ".length) })
                                                : activity.title}</strong>
                                      {activity.detail && <p>{activity.detail}</p>}
                                    </div>
                                  </div>
                                ))}
                              </div>}
                            </div>
                          )}
                        </>
                      );
                    })()}
                    {message.role === "assistant" && message.rawOutputAvailable && rawOutputId && (
                      <section className="raw-output-section">
                        <button
                          type="button"
                          className="raw-output-toggle"
                          aria-expanded={rawOutputOpen}
                          onClick={() => void toggleRawOutput(rawOutputId)}
                        >
                          {rawOutputOpen ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
                          <span>{t("rawOutput")}</span>
                          {rawOutputIsLoading && <LoaderCircle className="spin" size={13} />}
                        </button>
                        {rawOutputOpen && (
                          <div className="raw-output-viewer">
                            {rawOutputIsLoading && <p className="raw-output-loading">{t("rawOutputLoading")}</p>}
                            {rawOutput && (
                              <>
                                {(rawOutput.stdoutTruncated || rawOutput.stderrTruncated) && (
                                  <p className="raw-output-truncated">{t("rawOutputTruncated")}</p>
                                )}
                                <div className="raw-output-stream">
                                  <h4>{t("stdout")}</h4>
                                  <pre>{rawOutput.stdout || t("rawOutputEmpty")}</pre>
                                </div>
                                <div className="raw-output-stream">
                                  <h4>{t("stderr")}</h4>
                                  <pre>{rawOutput.stderr || t("rawOutputEmpty")}</pre>
                                </div>
                              </>
                            )}
                          </div>
                        )}
                      </section>
                    )}
                  </div>
                </article>
                );
              })}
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
          {dropActive && <div className="drop-overlay"><Paperclip size={19} /> {t("dropFiles")} {project.name}</div>}
          <div className="composer">
            <textarea
              ref={textarea}
              value={draft}
              onChange={(event) => setDraft(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === "Escape" && (chatVersion === "v2" ? v2RunActive : running)) void stop();
                if (event.key === "Enter" && !event.shiftKey) {
                  event.preventDefault();
                  void send();
                }
              }}
              onPaste={(event) => {
                const files = Array.from(event.clipboardData.files);
                if (files.length) void importFiles(files);
              }}
              placeholder={t("messageOpenCode")}
              rows={3}
              disabled={!state.gitBashInstalled || !environment?.opencode || (sandbox && !environment.sandbox)}
            />
            <div className="composer-footer">
              <div className="composer-hints">
                  <button className="attach-button" onClick={() => fileInput.current?.click()} title={t("addFiles")}><Paperclip size={15} /></button>
                <input ref={fileInput} type="file" multiple hidden onChange={(event) => {
                  void importFiles(Array.from(event.target.files ?? []));
                  event.target.value = "";
                }} />
                <span>Shift</span><span>+</span><kbd>Enter</kbd><span>{t("forNewLine")}</span><kbd>Enter</kbd><span>{t("toSend")}</span>
              </div>
              <button
                className={`send-button ${(chatVersion === "v2" ? v2RunActive : running) ? "stop" : ""}`}
                onClick={(chatVersion === "v2" ? v2RunActive : running) ? stop : send}
                disabled={(chatVersion === "v2" ? v2RunActive : running) ? false : (!draft.trim() || !state.gitBashInstalled)}
                title={(chatVersion === "v2" ? v2RunActive : running) ? t("stopEscape") : t("sendPrompt")}
              >
                {(chatVersion === "v2" ? v2RunActive : running) ? <Square size={15} fill="currentColor" /> : <Send size={16} />}
              </button>
            </div>
          </div>
          <div className="composer-caption">{t("reviewGeneratedChanges")}</div>
        </div>}
      </main>
      {openFile && (
        <div className="editor-backdrop">
          <section className="editor-panel" role="dialog" aria-modal="true" aria-label={openFile.path}>
            <div className="editor-toolbar">
              <div className="editor-name"><span className="file-icon markdown">{openFile.path.split(".").pop()?.slice(0, 3).toUpperCase()}</span>{openFile.path}{openFile.dirty && <span className="dirty-dot" />}</div>
              <div className="editor-actions">
                <button
                  className="delete-file-button"
                  title={t("deleteFile")}
                  aria-label={t("deleteFile")}
                  onClick={() => setDeleteDialog({ kind: "file", path: openFile.path })}
                >
                  <Trash2 size={14} /> {t("delete")}
                </button>
                {openFile.editable && <button className="save-button" onClick={saveFile} disabled={!openFile.dirty}><Save size={14} /> {t("save")}</button>}
                <button className="plain-button" onClick={() => setOpenFile(null)} title={t("closeFile")}><X size={16} /></button>
              </div>
            </div>
            {openFile.editable ? (
              <textarea className="file-editor" spellCheck={false} value={openFile.content} onChange={(event) => setOpenFile({ ...openFile, content: event.target.value, dirty: true })} />
            ) : (
              <div className="unsupported-file"><FilePlus2 size={22} /><strong>{t("unsupportedPreview")}</strong><span>{t("unsupportedFileDescription")}</span></div>
            )}
          </section>
        </div>
      )}
      {dropActive && <div className="drop-catcher"><ArrowDown size={20} /> {t("dropFilesProject")}</div>}
      {nameDialogContent}
      {syncDialogContent}
      {deleteDialogContent}
      {status && <div className="toast status-toast">{status}{updateReady && <button className="restart-update" onClick={() => void installUpdate()}>{t("restartUpdate")}</button>}<button onClick={() => setStatus("")}><X size={14} /></button></div>}
      {error && <div className="toast error-toast">{error}<button onClick={() => setError("")}><X size={14} /></button></div>}
    </div>
  );
}
