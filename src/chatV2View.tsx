import { memo, useEffect, useMemo, useState } from "react";
import { Check, ChevronRight, Copy, LoaderCircle, Terminal } from "lucide-react";
import {
  buildV2Feed,
  formatActivitySummary,
  formatActivityTime,
  formatMessageTime,
  type ChatV2Action,
  type ChatV2Activity,
  type ChatV2Delegation,
  type ChatV2FeedMessage,
} from "./chatV2Feed";
import { translate, type Language } from "./i18n";
import { formatTokenCount, formatUsageBreakdown, formatUsageCost, formatUsageSummary, hasUsage, taskUsageSubagentLabel, usageTotalTokens } from "./usage";
import type { AgentBackend, ChatV2BackgroundJob, ChatV2Message, ChatV2Part, ChatV2SessionUsage, ChatV2Snapshot, ChatV2Subagent, ChatV2TaskUsage, ChatV2Usage } from "./types";
import { ChatMarkdown } from "./chatMarkdown";
import { rawMarkdownText, type MarkdownLocalMedia } from "./markdownParser";

/** One normalized OpenCode part. Shared by normal messages, activity groups and actions. */
function V2PartContentImpl({ part, markdown = false, onOpenMedia }: {
  part: ChatV2Part;
  markdown?: boolean;
  onOpenMedia?: (media: MarkdownLocalMedia) => void;
}) {
  return (
    <div className={`v2-part v2-part-${part.kind} ${part.toolState ?? part.status ?? ""}`}>
      {part.kind === "text" && (markdown
        ? <ChatMarkdown text={part.text ?? ""} onOpenMedia={onOpenMedia} />
        : <pre className="v2-text">{part.text}</pre>)}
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
  );
}

function summaryLabel(language: Language, counts: ChatV2Action["counts"]): string {
  return formatActivitySummary(language, counts) || (language === "ru" ? "активность" : "activity");
}

function ActionRow({ action, isOpen, onToggle, language }: {
  action: ChatV2Action;
  isOpen: (key: string) => boolean;
  onToggle: (key: string) => void;
  language: Language;
}) {
  const open = isOpen(action.key);
  const time = formatActivityTime(language, action);
  return (
    <div className={`v2-action ${action.running ? "running" : ""} ${action.errors ? "has-errors" : ""}`}>
      <button type="button" className="v2-action-summary" onClick={() => onToggle(action.key)} aria-expanded={open}>
        <ChevronRight className={`v2-activity-chevron ${open ? "open" : ""}`} size={12} />
        {action.running && <LoaderCircle className="spin" size={11} />}
        <span className="v2-activity-text">{summaryLabel(language, action.counts)}</span>
        {action.errors > 0 && (
          <span className="v2-activity-errors" title={language === "ru" ? "Ошибки видны в подробностях" : "Errors are visible in the details"}>⚠ {action.errors}</span>
        )}
        {time && <span className="v2-activity-time">{time}</span>}
      </button>
      {open && (
        <div className="v2-action-details">
          {action.parts.map((part) => <V2PartContent key={part.id} part={part} />)}
        </div>
      )}
    </div>
  );
}

function V2ActivityBlockImpl({ activity, isOpen, onToggle, language }: {
  activity: ChatV2Activity;
  isOpen: (key: string) => boolean;
  onToggle: (key: string) => void;
  language: Language;
}) {
  const expanded = isOpen(activity.key);
  const time = formatActivityTime(language, activity);
  return (
    <div className={`v2-activity ${activity.running ? "running" : ""} ${activity.errors ? "has-errors" : ""}`}>
      <button type="button" className="v2-activity-summary" onClick={() => onToggle(activity.key)} aria-expanded={expanded}>
        <ChevronRight className={`v2-activity-chevron ${expanded ? "open" : ""}`} size={13} />
        {activity.running && <LoaderCircle className="spin" size={12} />}
        <span className="v2-activity-text">{summaryLabel(language, activity.counts)}</span>
        {activity.errors > 0 && (
          <span className="v2-activity-errors" title={language === "ru" ? "Ошибки видны в подробностях" : "Errors are visible in the details"}>⚠ {activity.errors}</span>
        )}
        {time && <span className="v2-activity-time">{time}</span>}
      </button>
      {expanded && (
        <div className="v2-activity-details">
          {activity.actions.length > 1 ? (
            activity.actions.map((action) => (
              <ActionRow key={action.key} action={action} isOpen={isOpen} onToggle={onToggle} language={language} />
            ))
          ) : (
            // A single action would repeat the group summary verbatim; show its details directly.
            activity.parts.map((part) => <V2PartContent key={part.id} part={part} />)
          )}
        </div>
      )}
    </div>
  );
}

function subagentStatusLabel(language: Language, status: ChatV2Subagent["status"]): string {
  if (language === "ru") {
    switch (status) {
      case "running": return "работает";
      case "waiting": return "ждёт";
      case "completed": return "завершён";
      case "failed": return "ошибка";
      case "cancelled": return "остановлен";
    }
  }
  return status;
}

function finishedStatusLabel(language: Language, status: ChatV2Subagent["status"]): string {
  if (status === "completed") return language === "ru" ? "завершено" : "completed";
  if (status === "failed") return language === "ru" ? "с ошибкой" : "failed";
  if (status === "cancelled") return language === "ru" ? "отменено" : "cancelled";
  return subagentStatusLabel(language, status);
}

function V2SubagentListImpl({ subagents, projectName, snapshots, language, renderMarkdown = true, onOpenMedia, backend = "opencode" }: {
  subagents: ChatV2Subagent[];
  projectName: string;
  snapshots: Record<string, ChatV2Snapshot | undefined>;
  language: Language;
  renderMarkdown?: boolean;
  onOpenMedia?: (media: MarkdownLocalMedia) => void;
  backend?: AgentBackend;
}) {
  const active = subagents.filter((subagent) => subagent.status === "running" || subagent.status === "waiting");
  const finished = subagents.filter((subagent) => subagent.status !== "running" && subagent.status !== "waiting");
  const [finishedOpen, setFinishedOpen] = useState(false);
  const counts = (["completed", "failed", "cancelled"] as const)
    .map((status) => ({ status, count: finished.filter((subagent) => subagent.status === status).length }))
    .filter(({ count }) => count > 0)
    .map(({ status, count }) => `${count} ${finishedStatusLabel(language, status)}`)
    .join(" · ");
  const card = (subagent: ChatV2Subagent) => (
    <V2SubagentCard
      key={subagent.sessionId}
      subagent={subagent}
      snapshot={snapshots[`${projectName}::${subagent.sessionId}`]}
      language={language}
      renderMarkdown={renderMarkdown}
      onOpenMedia={onOpenMedia}
      backend={backend}
    />
  );
  return (
    <div className="v2-subagents">
      {active.map(card)}
      {finished.length > 0 && (
        <section className={`v2-finished-subagents ${finishedOpen ? "open" : ""}`}>
          <button
            type="button"
            className="v2-finished-subagents-toggle"
            aria-expanded={finishedOpen}
            onClick={() => setFinishedOpen((open) => !open)}
          >
            <ChevronRight size={12} className="v2-finished-subagents-chevron" />
            <span className="v2-finished-subagents-title">
              {translate(language, "finishedSubagents", { count: finished.length })}
            </span>
            {counts && <span className="v2-finished-subagents-counts">{counts}</span>}
          </button>
          {finishedOpen && <div className="v2-finished-subagents-body">{finished.map(card)}</div>}
        </section>
      )}
    </div>
  );
}

function backgroundJobKindLabel(language: Language, kind: string): string {
  if (language === "ru") {
    switch (kind) {
      case "shell": return "Фоновая команда";
      case "subagent": return "Фоновый субагент";
      case "image": return "Генерация изображения";
      case "video": return "Генерация видео";
      case "codemode": return "Фоновая программа";
      default: return "Фоновая задача";
    }
  }
  switch (kind) {
    case "shell": return "Background command";
    case "subagent": return "Background subagent";
    case "image": return "Image generation";
    case "video": return "Video generation";
    case "codemode": return "Background program";
    default: return "Background job";
  }
}

function backgroundJobPrimary(job: ChatV2BackgroundJob): string {
  return job.title?.trim() || job.description?.trim() || job.command?.trim() || job.path?.trim() || job.agent?.trim() || job.kind;
}

/**
 * Hidden-waiting indicator: OpenCode can finish the visible assistant turn while a background
 * shell/image/video/subagent job is still running and will wake the agent when it completes.
 * Showing this card makes that wait visible instead of looking like a crashed/idle session.
 */
function V2BackgroundJobsCardImpl({ jobs, language }: {
  jobs: ChatV2BackgroundJob[];
  language: Language;
}) {
  const active = jobs.filter((job) => job.status === "running");
  if (!active.length) return null;
  return (
    <div className="v2-background-jobs" role="status" aria-live="polite">
      <div className="v2-background-jobs-heading">
        <LoaderCircle className="spin" size={12} />
        <span>{language === "ru" ? "Фоновая задача — ждём результат" : "Background task — waiting for result"}</span>
      </div>
      {active.map((job) => {
        const primary = backgroundJobPrimary(job);
        const secondary = [job.command, job.agent, job.description, job.path]
          .find((value) => value && value.trim() && value.trim() !== primary);
        return (
          <div key={job.id} className="v2-background-job-row">
            <span className="v2-background-job-kind">{backgroundJobKindLabel(language, job.kind)}</span>
            <span className="v2-background-job-main" title={primary}>{primary}</span>
            {secondary && <span className="v2-background-job-detail" title={secondary}>{secondary}</span>}
            <span className="v2-background-job-status">{language === "ru" ? "Ждёт" : "Waiting"}</span>
          </div>
        );
      })}
    </div>
  );
}

/**
 * Background subagent card shown inside the parent chat. OpenCode runs subagents in child sessions
 * in the background; the parent turn ends immediately, so without this card the chat looks idle
 * while the child keeps working (and spending tokens).
 */
function V2SubagentCardImpl({ subagent, snapshot, language, renderMarkdown = true, onOpenMedia, backend = "opencode" }: {
  subagent: ChatV2Subagent;
  snapshot?: ChatV2Snapshot;
  language: Language;
  renderMarkdown?: boolean;
  onOpenMedia?: (media: MarkdownLocalMedia) => void;
  backend?: AgentBackend;
}) {
  const running = subagent.status === "running" || subagent.status === "waiting";
  const [expanded, setExpanded] = useState(running);
  const [openActivities, setOpenActivities] = useState<Set<string>>(new Set());
  useEffect(() => { if (running) setExpanded(true); }, [running]);
  const items = useMemo(() => buildV2Feed(snapshot?.messages ?? []), [snapshot?.messages]);
  const lastActivity = [...items].reverse().find((item): item is ChatV2Activity => item.kind === "activity");
  const lastSummary = lastActivity ? formatActivitySummary(language, lastActivity.counts) : "";
  const title = subagent.description ?? subagent.title ?? subagent.agent ?? (language === "ru" ? "Субагент" : "Subagent");
  const time = formatMessageTime(language, subagent.startedAt);
  const toggleActivity = (key: string) => {
    setOpenActivities((current) => {
      const next = new Set(current);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  };
  return (
    <details
      className={`v2-subagent ${subagent.status}`}
      open={running || expanded}
      onToggle={(event) => { if (!running) setExpanded(event.currentTarget.open); }}
    >
      <summary className="v2-subagent-summary">
        {running && <LoaderCircle className="spin" size={12} />}
        <span className="v2-subagent-title">{title}</span>
        {subagent.agent && subagent.agent !== title && <span className="v2-subagent-agent">{subagent.agent}</span>}
        <span className={`v2-subagent-status ${subagent.status}`}>{subagentStatusLabel(language, subagent.status)}</span>
        {lastSummary && <span className="v2-subagent-last">{lastSummary}</span>}
        {time && <span className="v2-subagent-time">{time}</span>}
      </summary>
      <div className="v2-subagent-body">
        {items.length === 0 ? (
          <div className="v2-subagent-empty">
            {language === "ru" ? "Агент запущен, ждём первые события…" : "Agent started, waiting for its first events…"}
          </div>
        ) : items.map((item) => (
          item.kind === "activity" ? (
            <V2ActivityBlock
              key={item.key}
              activity={item}
              isOpen={(key) => openActivities.has(key)}
              onToggle={toggleActivity}
              language={language}
            />
          ) : item.kind === "delegation" ? (
            <V2DelegationCard key={item.key} item={item} language={language} renderMarkdown={renderMarkdown} onOpenMedia={onOpenMedia} />
          ) : (
            <V2FeedMessage key={item.key} item={item} language={language} renderMarkdown={renderMarkdown} onOpenMedia={onOpenMedia} backend={backend} />
          )
        ))}
      </div>
    </details>
  );
}

function formatDelegationLog(
  part: ChatV2Part,
  prompt: string,
  progressParts: ChatV2Part[],
  language: Language,
): string {
  const workerCodex = part.metadata?.delegateBackend === "codex" || part.toolName === "codex";
  const callerGemini = part.metadata?.callerBackend === "gemini";
  const sections: string[] = [];
  if (prompt) sections.push(`## ${translate(language, callerGemini ? "delegationPromptGemini" : "delegationPrompt")}\n${prompt}`);
  if (progressParts.length) {
    const work: string[] = [];
    for (const progressPart of progressParts) {
      if (progressPart.kind === "text" && progressPart.text) {
        work.push(progressPart.text);
      } else if (progressPart.kind === "tool") {
        const header = `[${progressPart.toolName ?? "tool"} · ${progressPart.toolState ?? progressPart.status ?? "completed"}]`;
        const lines = [header];
        if (progressPart.input) lines.push(`Input:\n${progressPart.input}`);
        if (progressPart.output) lines.push(`Output:\n${progressPart.output}`);
        if (progressPart.error) lines.push(`Error:\n${progressPart.error}`);
        work.push(lines.join("\n"));
      } else if (progressPart.kind === "status" && progressPart.text) {
        work.push(progressPart.text);
      } else if (progressPart.kind === "error") {
        work.push(progressPart.error ?? progressPart.text ?? "");
      }
    }
    if (work.length) sections.push(`## ${translate(language, workerCodex ? "delegationWorkCodex" : "delegationWork")}\n${work.join("\n\n")}`);
  }
  if (part.output) sections.push(`## ${translate(language, workerCodex ? "delegationResultCodex" : "delegationResult")}\n${part.output}`);
  if (part.error) sections.push(`## Error\n${part.error}`);
  return sections.join("\n\n");
}

/** Visible subagent-like card for a task Codex delegated to OpenCode. */
function V2DelegationCardImpl({ item, language, renderMarkdown = true, onOpenMedia }: {
  item: ChatV2Delegation;
  language: Language;
  renderMarkdown?: boolean;
  onOpenMedia?: (media: MarkdownLocalMedia) => void;
}) {
  const { part } = item;
  const workerCodex = part.metadata?.delegateBackend === "codex" || part.toolName === "codex";
  const callerGemini = part.metadata?.callerBackend === "gemini";
  const workerTitle = workerCodex ? "Codex" : "OpenCode";
  const status: ChatV2Subagent["status"] = part.toolState === "error"
    ? "failed"
    : part.toolState === "running"
      ? "running"
      : part.toolState === "pending"
        ? "waiting"
        : "completed";
  const running = status === "running" || status === "waiting";
  const [expanded, setExpanded] = useState(running);
  const [copied, setCopied] = useState(false);
  useEffect(() => { if (running) setExpanded(true); }, [running]);
  const prompt = typeof part.metadata?.prompt === "string" ? part.metadata.prompt : (part.input ?? "");
  const summary = part.input ?? prompt.split(/\r?\n/).find((line) => line.trim()) ?? "";
  const contextMode = part.metadata?.context === "continue" ? "continue" : "fresh";
  const time = formatMessageTime(language, part.createdAt);
  const progressParts = useMemo(() => {
    const raw = part.metadata?.delegationMessages;
    if (!Array.isArray(raw)) return [] as ChatV2Part[];
    const resultText = part.output?.trim();
    return raw
      .flatMap((message) => {
        const item = message as ChatV2Message;
        if (!item || typeof item !== "object" || item.role === "user" || !Array.isArray(item.parts)) return [];
        return item.parts;
      })
      .filter((progressPart) => {
        if (progressPart.kind === "reasoning" || progressPart.kind === "file" || progressPart.kind === "patch") return false;
        if (progressPart.kind === "text" && resultText && (progressPart.text ?? "").trim() === resultText) return false;
        return true;
      });
  }, [part.metadata, part.output]);
  const copyLog = async () => {
    const text = formatDelegationLog(part, prompt, progressParts, language);
    if (!text) return;
    try {
      await window.opencode.copyText(text);
    } catch {
      try { await navigator.clipboard.writeText(text); } catch { /* clipboard unavailable */ }
    }
    setCopied(true);
    setTimeout(() => setCopied(false), 1600);
  };
  return (
    <details
      className={`v2-subagent v2-delegation ${status}`}
      open={running || expanded}
      onToggle={(event) => { if (!running) setExpanded(event.currentTarget.open); }}
    >
      <summary className="v2-subagent-summary">
        {running && <LoaderCircle className="spin" size={12} />}
        <span className="v2-subagent-title">{workerTitle}</span>
        <span className="v2-subagent-agent">{translate(language, callerGemini ? "delegationBadgeGemini" : "delegationBadge")}</span>
        <span
          className={`v2-delegation-context ${contextMode}`}
          title={translate(language, contextMode === "continue" ? "delegationContinueHint" : "delegationFreshHint")}
        >
          {translate(language, contextMode === "continue" ? "delegationContinue" : "delegationFresh")}
        </span>
        <span className={`v2-subagent-status ${status}`}>{subagentStatusLabel(language, status)}</span>
        {summary && <span className="v2-subagent-last" title={summary}>{summary}</span>}
        {time && <span className="v2-subagent-time">{time}</span>}
        <button
          type="button"
          className={`copy-answer-button v2-delegation-copy ${copied ? "copied" : ""}`}
          title={translate(language, workerCodex ? "copyDelegationLogCodex" : "copyDelegationLog")}
          aria-label={translate(language, workerCodex ? "copyDelegationLogCodex" : "copyDelegationLog")}
          onClick={(event) => {
            event.preventDefault();
            event.stopPropagation();
            void copyLog();
          }}
        >
          {copied ? <Check size={13} /> : <Copy size={13} />}
        </button>
      </summary>
      <div className="v2-subagent-body v2-delegation-body">
        {prompt && (
          <section className="v2-delegation-section">
            <div className="v2-delegation-label">{translate(language, callerGemini ? "delegationPromptGemini" : "delegationPrompt")}</div>
            <pre>{prompt}</pre>
          </section>
        )}
        {progressParts.length > 0 && (
          <section className="v2-delegation-section">
            <div className="v2-delegation-label">{translate(language, workerCodex ? "delegationWorkCodex" : "delegationWork")}</div>
            <div className="v2-delegation-log">
              {progressParts.map((progressPart, index) => (
                <V2PartContent
                  key={`${progressPart.messageId}:${progressPart.id}:${index}`}
                  part={progressPart}
                  markdown={renderMarkdown}
                  onOpenMedia={onOpenMedia}
                />
              ))}
            </div>
          </section>
        )}
        {part.output && (
          <section className="v2-delegation-section">
            <div className="v2-delegation-label">{translate(language, workerCodex ? "delegationResultCodex" : "delegationResult")}</div>
            <pre>{part.output}</pre>
          </section>
        )}
        {!part.output && running && (
          <div className="v2-subagent-empty">{translate(language, workerCodex ? "delegationWaitingCodex" : "delegationWaiting")}</div>
        )}
        {part.error && <div className="v2-tool-error"><pre>{part.error}</pre></div>}
      </div>
    </details>
  );
}

function V2FeedMessageImpl({ item, language, sending, renderMarkdown = true, onOpenMedia, backend = "opencode" }: {
  item: ChatV2FeedMessage;
  language: Language;
  /** The optimistic user row is still being delivered to OpenCode. */
  sending?: boolean;
  /** Render assistant text as Markdown; false shows raw Markdown source for exact copying. */
  renderMarkdown?: boolean;
  onOpenMedia?: (media: MarkdownLocalMedia) => void;
  /** Agent that owns this chat session; delegated OpenCode relays keep the OpenCode label. */
  backend?: AgentBackend;
}) {
  const { message } = item;
  const delegationRelay = message.role === "assistant"
    && item.parts.some((part) => part.metadata?.delegationRelay === true);
  const isCodex = message.role === "assistant" && !delegationRelay && backend === "codex";
  const isGemini = message.role === "assistant" && !delegationRelay && backend === "gemini";
  const label = message.role === "user"
    ? translate(language, "you")
    : message.role === "assistant"
      ? translate(language, isCodex ? "codex" : isGemini ? "gemini" : "openCode")
      : message.role;
  const time = formatMessageTime(language, message.createdAt);
  const [copied, setCopied] = useState(false);
  const copySource = rawMarkdownText(item.parts);
  const copyResponse = async () => {
    if (!copySource) return;
    try {
      await window.opencode.copyText(copySource);
    } catch {
      try { await navigator.clipboard.writeText(copySource); } catch { /* clipboard unavailable */ }
    }
    setCopied(true);
    setTimeout(() => setCopied(false), 1600);
  };
  if (!item.parts.length) return null;
  return (
    <article className={`message ${message.role === "user" ? "user" : "assistant"}${isCodex ? " codex" : isGemini ? " gemini" : ""} v2-message ${sending ? "pending" : ""}`}>
      <div className="message-avatar">{message.role === "user" ? "Y" : isCodex ? "C" : isGemini ? "G" : <Terminal size={14} />}</div>
      <div className="message-body">
        <div className="message-heading">
          <div className="message-label">{label}</div>
          <div className="v2-message-meta">
            {time && <time className="v2-message-time" dateTime={new Date(message.createdAt ?? Date.now()).toISOString()}>{time}</time>}
            {sending && (
              <span className="v2-sending" title={translate(language, "sendingMessage")} aria-label={translate(language, "sendingMessage")}>
                <i /><i /><i />
              </span>
            )}
            {message.role === "assistant" && (
              <span className={`v2-msg-status ${message.status ?? "completed"}`}>{message.status ?? "completed"}</span>
            )}
            {copySource && (
              <button
                type="button"
                className={`copy-answer-button ${copied ? "copied" : ""}`}
                title={translate(language, "copyAnswer")}
                aria-label={translate(language, "copyAnswer")}
                onClick={() => void copyResponse()}
              >
                {copied ? <Check size={13} /> : <Copy size={13} />}
              </button>
            )}
          </div>
        </div>
        <div className="v2-parts">
          {item.parts.map((part) => (
            <V2PartContent key={part.id} part={part} markdown={renderMarkdown} onOpenMedia={onOpenMedia} />
          ))}
        </div>
      </div>
    </article>
  );
}

function usageSummaryText(language: Language, usage: ChatV2Usage | undefined): string {
  return formatUsageSummary(usage, (tokens) => translate(language, "usageTokens", { tokens })) ?? "";
}

function UsageRow({ label, usage, language, nested = false, emphasis = false }: {
  label: string;
  usage: ChatV2Usage | undefined;
  language: Language;
  nested?: boolean;
  emphasis?: boolean;
}) {
  if (!hasUsage(usage)) return null;
  const breakdown = formatUsageBreakdown(usage, {
    input: translate(language, "usageInputLabel"),
    output: translate(language, "usageOutputLabel"),
    reasoning: translate(language, "usageReasoningLabel"),
    cache: translate(language, "usageCacheLabel"),
  });
  return (
    <div className={`v2-usage-row ${nested ? "nested" : ""} ${emphasis ? "emphasis" : ""}`}>
      <div className="v2-usage-row-main">
        <span className="v2-usage-label" title={label}>{label}</span>
        <span className="v2-usage-value">{usageSummaryText(language, usage)}</span>
      </div>
      {breakdown && <div className="v2-usage-breakdown">{breakdown}</div>}
    </div>
  );
}

/** Per-task token/cost summary shown under the answer, expandable to orchestrator/subagents. */
function V2TaskUsageSummaryImpl({ task, language }: { task: ChatV2TaskUsage; language: Language }) {
  if (!hasUsage(task.total)) return null;
  const subagentIds = new Set(task.subagents.map((subagent) => subagent.sessionId));
  return (
    <details className="v2-task-usage">
      <summary className="v2-task-usage-summary" title={task.prompt}>
        <ChevronRight size={12} className="v2-task-usage-chevron" />
        <span className="v2-task-usage-label">{translate(language, "usageTaskLabel")}:</span>
        <span className="v2-task-usage-total">{usageSummaryText(language, task.total)}</span>
      </summary>
      <div className="v2-task-usage-body">
        <UsageRow label={translate(language, "usageOrchestratorLabel")} usage={task.orchestrator} language={language} />
        {task.subagents.map((subagent) => (
          <UsageRow
            key={subagent.sessionId}
            label={taskUsageSubagentLabel(subagent)}
            usage={subagent.usage}
            language={language}
            nested={Boolean(subagent.parentSessionId && subagentIds.has(subagent.parentSessionId))}
          />
        ))}
        {task.subagents.length > 0 && (
          <UsageRow label={translate(language, "usageTotalLabel")} usage={task.total} language={language} emphasis />
        )}
      </div>
    </details>
  );
}

/** Session-wide total badge in the chat toolbar with orchestrator/subagent breakdown. */
function V2SessionUsageBadgeImpl({ usage, language }: { usage: ChatV2SessionUsage | undefined; language: Language }) {
  if (!usage || !hasUsage(usage.total)) return null;
  const tokens = formatTokenCount(usageTotalTokens(usage.total));
  const cost = formatUsageCost(usage.total.cost);
  const hint = translate(language, "usageSessionHint", {
    total: tokens,
    cost: cost ?? "",
    orchestrator: formatTokenCount(usageTotalTokens(usage.orchestrator)),
    subagents: formatTokenCount(usageTotalTokens(usage.subagents)),
  }).trim();
  return (
    <details className="session-usage">
      <summary className="session-usage-badge" title={hint}>
        <span>∑ {tokens}</span>
        {cost && <span className="session-usage-cost">{cost}</span>}
      </summary>
      <div className="session-usage-popover">
        <div className="session-usage-heading">{translate(language, "usageSessionTotals")}</div>
        <UsageRow label={translate(language, "usageOrchestratorLabel")} usage={usage.orchestrator} language={language} />
        <UsageRow label={translate(language, "usageSubagentsLabel")} usage={usage.subagents} language={language} />
        <UsageRow label={translate(language, "usageTotalLabel")} usage={usage.total} language={language} emphasis />
      </div>
    </details>
  );
}

// Keep stable transcript rows from re-rendering while the user types in the composer or edits
// unrelated UI state. Props are objects owned by the memoized Chat v2 store/feed.
export const V2PartContent = memo(V2PartContentImpl);
export const V2ActivityBlock = memo(V2ActivityBlockImpl);
export const V2SubagentList = memo(V2SubagentListImpl);
export const V2BackgroundJobsCard = memo(V2BackgroundJobsCardImpl);
export const V2SubagentCard = memo(V2SubagentCardImpl);
export const V2DelegationCard = memo(V2DelegationCardImpl);
export const V2FeedMessage = memo(V2FeedMessageImpl);
export const V2TaskUsageSummary = memo(V2TaskUsageSummaryImpl);
export const V2SessionUsageBadge = memo(V2SessionUsageBadgeImpl);
