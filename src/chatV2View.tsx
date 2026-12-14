import { ChevronRight, LoaderCircle, Terminal } from "lucide-react";
import {
  formatActivitySummary,
  formatActivityTime,
  formatMessageTime,
  type ChatV2Action,
  type ChatV2Activity,
  type ChatV2FeedMessage,
} from "./chatV2Feed";
import { translate, type Language } from "./i18n";
import type { ChatV2Part } from "./types";

/** One normalized OpenCode part. Shared by normal messages, activity groups and actions. */
export function V2PartContent({ part }: { part: ChatV2Part }) {
  return (
    <div className={`v2-part v2-part-${part.kind} ${part.toolState ?? part.status ?? ""}`}>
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

export function V2ActivityBlock({ activity, isOpen, onToggle, language }: {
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

export function V2FeedMessage({ item, language, sending }: {
  item: ChatV2FeedMessage;
  language: Language;
  /** The optimistic user row is still being delivered to OpenCode. */
  sending?: boolean;
}) {
  const { message } = item;
  const label = message.role === "user" ? translate(language, "you") : message.role === "assistant" ? translate(language, "openCode") : message.role;
  const time = formatMessageTime(language, message.createdAt);
  if (!item.parts.length) return null;
  return (
    <article className={`message ${message.role === "user" ? "user" : "assistant"} v2-message ${sending ? "pending" : ""}`}>
      <div className="message-avatar">{message.role === "user" ? "Y" : <Terminal size={14} />}</div>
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
          </div>
        </div>
        <div className="v2-parts">
          {item.parts.map((part) => <V2PartContent key={part.id} part={part} />)}
        </div>
      </div>
    </article>
  );
}
