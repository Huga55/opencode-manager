import { useEffect, useRef, useState } from "react";
import { Check, ChevronDown, Save, SlidersHorizontal } from "lucide-react";
import type { ModelCatalogEntry } from "./types";

export const GEMINI_MODES = ["default", "accept-edits", "auto", "plan"] as const;

export type GeminiSettingsLabels = {
  button: string;
  title: string;
  model: string;
  defaultModel: string;
  catalogDefault: string;
  mode: string;
  modeDefault: string;
  modeAcceptEdits: string;
  modeAuto: string;
  modePlan: string;
  modeHint: string;
  sandbox: string;
  sandboxOff: string;
  sandboxOn: string;
  sandboxHint: string;
  autoCompact: string;
  autoCompactPlaceholder: string;
  autoCompactHint: string;
  autoCompactSave: string;
  autoCompactInvalid: string;
};

export type GeminiSettingsProps = {
  entry?: ModelCatalogEntry;
  modelLabel: string;
  mode: string;
  sandbox: boolean;
  autoCompact: string;
  onModeChange: (value: string) => void;
  onSandboxChange: (value: boolean) => void;
  onAutoCompactChange: (value: string) => void;
  labels: GeminiSettingsLabels;
};

function modeLabel(value: string, labels: GeminiSettingsLabels): string {
  switch (value) {
    case "accept-edits": return labels.modeAcceptEdits;
    case "auto": return labels.modeAuto;
    case "plan": return labels.modePlan;
    default: return labels.modeDefault;
  }
}

/** Model/agent settings popover for Gemini (Antigravity CLI): mode, sandbox and auto-compaction. */
export function GeminiSettings({
  entry,
  modelLabel,
  mode,
  sandbox,
  autoCompact,
  onModeChange,
  onSandboxChange,
  onAutoCompactChange,
  labels,
}: GeminiSettingsProps) {
  const [open, setOpen] = useState(false);
  const [compactDraft, setCompactDraft] = useState(autoCompact);
  const [compactError, setCompactError] = useState("");
  const rootRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    setCompactDraft(autoCompact);
    setCompactError("");
  }, [autoCompact]);

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (event: MouseEvent) => {
      if (!rootRef.current?.contains(event.target as Node)) setOpen(false);
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") setOpen(false);
    };
    document.addEventListener("mousedown", onPointerDown);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("mousedown", onPointerDown);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [open]);

  const saveAutoCompact = () => {
    const normalized = compactDraft.trim();
    if (normalized && !/^(?:\d+(?:\.\d+)?(?:[kKmM])?|\d+(?:\.\d+)?%)$/.test(normalized)) {
      setCompactError(labels.autoCompactInvalid);
      return;
    }
    setCompactError("");
    onAutoCompactChange(normalized);
  };

  return (
    <div className={`gemini-settings codex-settings ${open ? "open" : ""}`} ref={rootRef}>
      <button
        type="button"
        className="codex-settings-button"
        title={labels.title}
        aria-label={labels.button}
        aria-haspopup="dialog"
        aria-expanded={open}
        onClick={() => setOpen((value) => !value)}
      >
        <SlidersHorizontal size={13} />
        <span className="codex-settings-button-label">{labels.button}</span>
        <ChevronDown className={`model-picker-chevron ${open ? "open" : ""}`} size={12} />
      </button>
      {open && (
        <div className="codex-settings-menu" role="dialog" aria-label={labels.title}>
          <div className="codex-settings-model">
            <div className="codex-settings-model-head">
              <span className="codex-settings-kicker">{labels.model}</span>
              {entry?.isDefault && <span className="codex-settings-default-tag">{labels.catalogDefault}</span>}
            </div>
            <strong>{entry?.displayName || modelLabel || labels.defaultModel}</strong>
            {entry?.id && entry.id !== (entry.displayName || modelLabel) && (
              <code>{entry.id}</code>
            )}
            {entry?.description && <p>{entry.description}</p>}
          </div>

          <div className="codex-settings-section">
            <div className="codex-settings-section-title">{labels.mode}</div>
            <select
              className="codex-settings-select"
              value={GEMINI_MODES.includes((mode || "default") as typeof GEMINI_MODES[number]) ? (mode || "default") : "default"}
              aria-label={labels.mode}
              onChange={(event) => onModeChange(event.target.value)}
            >
              {GEMINI_MODES.map((value) => (
                <option key={value} value={value}>{modeLabel(value, labels)}</option>
              ))}
            </select>
            <p className="codex-settings-hint">{labels.modeHint}</p>
          </div>

          <div className="codex-settings-section">
            <div className="codex-settings-section-title">{labels.sandbox}</div>
            <div className="codex-settings-chips">
              <button
                type="button"
                className={`codex-settings-chip ${!sandbox ? "selected" : ""}`}
                onClick={() => onSandboxChange(false)}
              >
                {labels.sandboxOff}
                {!sandbox && <Check size={11} />}
              </button>
              <button
                type="button"
                className={`codex-settings-chip ${sandbox ? "selected" : ""}`}
                onClick={() => onSandboxChange(true)}
              >
                {labels.sandboxOn}
                {sandbox && <Check size={11} />}
              </button>
            </div>
            <p className="codex-settings-hint">{labels.sandboxHint}</p>
          </div>

          <div className="codex-settings-section">
            <div className="codex-settings-section-title">{labels.autoCompact}</div>
            <div className="gemini-settings-compact-row">
              <input
                className="gemini-settings-input"
                value={compactDraft}
                placeholder={labels.autoCompactPlaceholder}
                spellCheck={false}
                aria-label={labels.autoCompact}
                onChange={(event) => { setCompactDraft(event.target.value); setCompactError(""); }}
                onKeyDown={(event) => {
                  if (event.key === "Enter") {
                    event.preventDefault();
                    saveAutoCompact();
                  }
                }}
              />
              <button
                type="button"
                className="secondary-button gemini-settings-save"
                disabled={compactDraft.trim() === autoCompact.trim()}
                onClick={saveAutoCompact}
              >
                <Save size={12} /> {labels.autoCompactSave}
              </button>
            </div>
            {compactError && <p className="codex-settings-hint codex-settings-warning">{compactError}</p>}
            <p className="codex-settings-hint">{labels.autoCompactHint}</p>
          </div>
        </div>
      )}
    </div>
  );
}
