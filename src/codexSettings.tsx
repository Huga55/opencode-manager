import { useEffect, useRef, useState } from "react";
import { Check, ChevronDown, SlidersHorizontal, Zap } from "lucide-react";
import type { ModelCatalogEntry } from "./types";

const SUMMARY_VALUES = ["auto", "concise", "detailed", "none"] as const;

export type CodexSettingsLabels = {
  button: string;
  title: string;
  model: string;
  defaultModel: string;
  catalogDefault: string;
  upgrade: string;
  input: string;
  effort: string;
  effortDefault: string;
  speed: string;
  speedDefault: string;
  speedActive: string;
  speedOff: string;
  summary: string;
  summaryDefault: string;
  summaryAuto: string;
  summaryConcise: string;
  summaryDetailed: string;
  summaryNone: string;
  sandbox: string;
  sandboxAuto: string;
  sandboxMxc: string;
  sandboxElevated: string;
  sandboxUnelevated: string;
  sandboxNone: string;
  sandboxNoneHint: string;
};

export type CodexSettingsProps = {
  entry?: ModelCatalogEntry;
  modelLabel: string;
  effort: string;
  effortVariants: string[];
  defaultEffort: string;
  serviceTier: string;
  summary: string;
  sandboxMode: string;
  onEffortChange: (value: string) => void;
  onServiceTierChange: (value: string) => void;
  onSummaryChange: (value: string) => void;
  onSandboxModeChange: (value: string) => void;
  labels: CodexSettingsLabels;
};

function summaryLabel(value: string, labels: CodexSettingsLabels): string {
  switch (value) {
    case "auto": return labels.summaryAuto;
    case "concise": return labels.summaryConcise;
    case "detailed": return labels.summaryDetailed;
    case "none": return labels.summaryNone;
    default: return labels.summaryDefault;
  }
}

/** Model settings popover for Codex: effort, speed/service tier (fast mode) and reasoning summary. */
export function CodexSettings({
  entry,
  modelLabel,
  effort,
  effortVariants,
  defaultEffort,
  serviceTier,
  summary,
  sandboxMode,
  onEffortChange,
  onServiceTierChange,
  onSummaryChange,
  onSandboxModeChange,
  labels,
}: CodexSettingsProps) {
  const [open, setOpen] = useState(false);
  const rootRef = useRef<HTMLDivElement>(null);
  const tiers = entry?.serviceTiers ?? [];
  const activeTierId = serviceTier || entry?.defaultServiceTier || "";
  const activeTier = activeTierId
    ? tiers.find((tier) => tier.id === activeTierId) ?? { id: activeTierId, name: activeTierId }
    : undefined;
  const fastActive = Boolean(activeTier && activeTier.id !== "default" && activeTier.id !== "standard");
  const defaultTier = entry?.defaultServiceTier
    ? tiers.find((tier) => tier.id === entry.defaultServiceTier) ?? { id: entry.defaultServiceTier, name: entry.defaultServiceTier }
    : undefined;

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

  return (
    <div className={`codex-settings ${open ? "open" : ""}`} ref={rootRef}>
      <button
        type="button"
        className={`codex-settings-button ${fastActive ? "fast-active" : ""}`}
        title={labels.title}
        aria-label={labels.button}
        aria-haspopup="dialog"
        aria-expanded={open}
        onClick={() => setOpen((value) => !value)}
      >
        <SlidersHorizontal size={13} />
        <span className="codex-settings-button-label">{labels.button}</span>
        {fastActive && activeTier && (
          <span className="codex-settings-badge"><Zap size={10} /> {activeTier.name}</span>
        )}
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
            {entry?.inputModalities?.length ? (
              <div className="codex-settings-meta">
                <span>{labels.input}</span>
                <em>{entry.inputModalities.join(", ")}</em>
              </div>
            ) : null}
            {(entry?.upgradeModel || entry?.upgradeMessage) && (
              <div className="codex-settings-upgrade">
                <span>{labels.upgrade}</span>
                <em>
                  {[entry.upgradeModel, entry.upgradeMessage].filter(Boolean).join(" — ")}
                </em>
              </div>
            )}
          </div>

          {effortVariants.length > 0 && (
            <div className="codex-settings-section">
              <div className="codex-settings-section-title">{labels.effort}</div>
              <div className="codex-settings-chips">
                <button
                  type="button"
                  className={`codex-settings-chip ${!effort ? "selected" : ""}`}
                  onClick={() => onEffortChange("")}
                >
                  {labels.effortDefault}{defaultEffort ? ` (${defaultEffort})` : ""}
                </button>
                {effortVariants.map((variant) => (
                  <button
                    key={variant}
                    type="button"
                    className={`codex-settings-chip ${effort === variant ? "selected" : ""}`}
                    title={entry?.variantDescriptions?.[variant]}
                    onClick={() => onEffortChange(variant)}
                  >
                    {variant}
                    {variant === defaultEffort ? ` · ${labels.effortDefault}` : ""}
                    {effort === variant && <Check size={11} />}
                  </button>
                ))}
              </div>
              {entry?.variantDescriptions?.[effort || defaultEffort] && (
                <p className="codex-settings-hint">{entry.variantDescriptions[effort || defaultEffort]}</p>
              )}
            </div>
          )}

          <div className="codex-settings-section">
            <div className="codex-settings-section-title">{labels.speed}</div>
            <div className="codex-settings-chips">
              <button
                type="button"
                className={`codex-settings-chip ${!serviceTier ? "selected" : ""}`}
                onClick={() => onServiceTierChange("")}
              >
                {labels.speedDefault}{defaultTier && defaultTier.id !== "default" ? ` (${defaultTier.name})` : ""}
                {!serviceTier && <Check size={11} />}
              </button>
              {tiers.map((tier) => (
                <button
                  key={tier.id}
                  type="button"
                  className={`codex-settings-chip ${serviceTier === tier.id ? "selected" : ""}`}
                  title={tier.description}
                  onClick={() => onServiceTierChange(tier.id)}
                >
                  {tier.name}
                  {serviceTier === tier.id && <Check size={11} />}
                </button>
              ))}
            </div>
            <p className="codex-settings-hint">
              {activeTier
                ? `${labels.speedActive}: ${activeTier.name}${activeTier.description ? ` — ${activeTier.description}` : ""}`
                : labels.speedOff}
            </p>
          </div>

          <div className="codex-settings-section">
            <div className="codex-settings-section-title">{labels.summary}</div>
            <select
              className="codex-settings-select"
              value={SUMMARY_VALUES.includes(summary as typeof SUMMARY_VALUES[number]) ? summary : ""}
              aria-label={labels.summary}
              onChange={(event) => onSummaryChange(event.target.value)}
            >
              <option value="">{labels.summaryDefault}</option>
              {SUMMARY_VALUES.map((value) => (
                <option key={value} value={value}>{summaryLabel(value, labels)}</option>
              ))}
            </select>
          </div>

          <div className="codex-settings-section">
            <div className="codex-settings-section-title">{labels.sandbox}</div>
            <select
              className="codex-settings-select"
              value={["mxc", "elevated", "unelevated", "none"].includes(sandboxMode) ? sandboxMode : ""}
              aria-label={labels.sandbox}
              onChange={(event) => onSandboxModeChange(event.target.value)}
            >
              <option value="">{labels.sandboxAuto}</option>
              <option value="mxc">{labels.sandboxMxc}</option>
              <option value="elevated">{labels.sandboxElevated}</option>
              <option value="unelevated">{labels.sandboxUnelevated}</option>
              <option value="none">{labels.sandboxNone}</option>
            </select>
            {sandboxMode === "none" && (
              <p className="codex-settings-hint codex-settings-warning">{labels.sandboxNoneHint}</p>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
