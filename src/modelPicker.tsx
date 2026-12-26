import { Fragment, useEffect, useMemo, useRef, useState, type KeyboardEvent } from "react";
import { Check, ChevronDown, LoaderCircle, Search, Star, X } from "lucide-react";

export type ModelVariantPickerProps = {
  value: string;
  variants: string[];
  label: string;
  onChange: (value: string) => void;
  /** Include the synthetic `default` choice (OpenCode variants). Codex efforts are concrete ids. */
  includeDefault?: boolean;
  defaultValue?: string;
  defaultMarker?: string;
};

/** Compact reasoning/effort variant selector (`default`, `low`, `medium`, `high`, ...). */
export function ModelVariantPicker({
  value,
  variants,
  label,
  onChange,
  includeDefault = true,
  defaultValue,
  defaultMarker = "default",
}: ModelVariantPickerProps) {
  const options = useMemo(() => {
    const ids = includeDefault
      ? ["default", ...variants.filter((variant) => variant !== "default")]
      : [...variants];
    if (value && !ids.includes(value)) ids.push(value);
    return ids;
  }, [includeDefault, value, variants]);
  const current = value && options.includes(value) ? value : (includeDefault ? "default" : options[0] ?? "");
  return (
    <label className="model-variant-picker" title={label}>
      <span className="model-picker-label">{label}</span>
      <select value={current} aria-label={label} onChange={(event) => onChange(event.target.value)}>
        {options.map((variant) => (
          <option key={variant} value={variant}>
            {variant === defaultValue ? `${variant} · ${defaultMarker}` : variant}
          </option>
        ))}
      </select>
    </label>
  );
}

export type ModelPickerEffort = {
  value: string;
  variants: string[];
  label: string;
  defaultValue?: string;
  defaultMarker?: string;
  loading?: boolean;
  onChange: (value: string) => void;
};

export type ModelPickerProps = {
  value: string;
  models: string[];
  label: string;
  defaultLabel: string;
  searchPlaceholder: string;
  emptyLabel: string;
  favoritesLabel?: string;
  recentLabel?: string;
  selectedLabel?: string;
  addFavoriteLabel?: string;
  removeFavoriteLabel?: string;
  /** Show a loader inside the dropdown while the model catalog is still loading. */
  loading?: boolean;
  loadingLabel?: string;
  /** Optional reasoning effort selector integrated into the same dropdown. */
  effort?: ModelPickerEffort;
  /** Increment to open the menu from outside (e.g. the `/models` chat command). */
  openRequest?: number;
  onChange: (value: string) => void;
};

type Option = { value: string; label: string; group?: "selected" | "favorites" | "recent" };
type ModelGroup = "selected" | "favorites" | "recent";

const FAVORITES_KEY = "opencode-manager.model-favorites";
const RECENTS_KEY = "opencode-manager.model-recents";
const MAX_RECENTS = 8;

function readStoredModels(key: string): string[] {
  try {
    const parsed: unknown = JSON.parse(window.localStorage.getItem(key) ?? "[]");
    return Array.isArray(parsed) ? parsed.filter((item): item is string => typeof item === "string") : [];
  } catch {
    return [];
  }
}

function writeStoredModels(key: string, models: string[]): void {
  try {
    window.localStorage.setItem(key, JSON.stringify(models));
  } catch {
    // Storage can be unavailable; the picker still works without persistence.
  }
}

function splitModel(label: string): { provider: string; model: string } {
  const separator = label.indexOf("/");
  if (separator <= 0) return { provider: "", model: label };
  return { provider: label.slice(0, separator), model: label.slice(separator + 1) };
}

/**
 * Searchable model selector. The catalog can hold hundreds of models, so the menu has a runtime
 * filter and keyboard navigation instead of a native `<select>` the user has to scroll through.
 */
export function ModelPicker({
  value,
  models,
  label,
  defaultLabel,
  searchPlaceholder,
  emptyLabel,
  favoritesLabel = "Favorites",
  recentLabel = "Recent",
  selectedLabel = "Selected",
  addFavoriteLabel = "Add to favorites",
  removeFavoriteLabel = "Remove from favorites",
  loading = false,
  loadingLabel = "Loading models…",
  effort,
  openRequest = 0,
  onChange,
}: ModelPickerProps) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [active, setActive] = useState(0);
  const [favorites, setFavorites] = useState<string[]>(() => readStoredModels(FAVORITES_KEY));
  const [recents, setRecents] = useState<string[]>(() => readStoredModels(RECENTS_KEY));
  const rootRef = useRef<HTMLDivElement>(null);
  const buttonRef = useRef<HTMLButtonElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLDivElement>(null);

  const options = useMemo<Option[]>(() => {
    const all: Option[] = [{ value: "", label: defaultLabel }];
    // Keep a stored-but-currently-unavailable model visible so the user can see what is selected.
    if (value && !models.includes(value)) all.push({ value, label: value });
    for (const model of models) all.push({ value: model, label: model });
    const tokens = query.trim().toLowerCase().split(/\s+/).filter(Boolean);
    const filtered = tokens.length
      ? all.filter((option) => tokens.every((token) => option.label.toLowerCase().includes(token)))
      : all;
    const byValue = new Map(filtered.filter((option) => option.value).map((option) => [option.value, option]));
    const selectedOption = value ? byValue.get(value) : undefined;
    const selectedOptions = selectedOption ? [{ ...selectedOption, group: "selected" as const }] : [];
    const favoriteOptions = favorites
      .filter((model) => model !== value)
      .flatMap((model) => {
        const option = byValue.get(model);
        return option ? [{ ...option, group: "favorites" as const }] : [];
      });
    const favoriteSet = new Set(favorites);
    const recentOptions = recents
      .filter((model) => model !== value && !favoriteSet.has(model))
      .flatMap((model) => {
        const option = byValue.get(model);
        return option ? [{ ...option, group: "recent" as const }] : [];
      });
    const grouped = new Set([...selectedOptions, ...favoriteOptions, ...recentOptions].map((option) => option.value));
    const rest = filtered.filter((option) => !option.value || !grouped.has(option.value));
    return [...selectedOptions, ...favoriteOptions, ...recentOptions, ...rest];
  }, [defaultLabel, favorites, models, query, recents, value]);

  const toggleFavorite = (model: string) => {
    if (!model) return;
    const next = favorites.includes(model) ? favorites.filter((item) => item !== model) : [...favorites, model];
    setFavorites(next);
    writeStoredModels(FAVORITES_KEY, next);
  };

  const rememberRecent = (model: string) => {
    if (!model) return;
    const next = [model, ...recents.filter((item) => item !== model)].slice(0, MAX_RECENTS);
    setRecents(next);
    writeStoredModels(RECENTS_KEY, next);
  };

  const display = value || defaultLabel;
  const busy = loading || Boolean(effort?.loading);
  const effortOptions = useMemo(() => {
    if (!effort) return [];
    const ids = [...effort.variants];
    if (effort.value && !ids.includes(effort.value)) ids.push(effort.value);
    return ids;
  }, [effort]);

  useEffect(() => {
    if (openRequest > 0) setOpen(true);
  }, [openRequest]);

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (event: MouseEvent) => {
      if (!rootRef.current?.contains(event.target as Node)) setOpen(false);
    };
    document.addEventListener("mousedown", onPointerDown);
    return () => document.removeEventListener("mousedown", onPointerDown);
  }, [open]);

  useEffect(() => {
    if (!open) return;
    setQuery("");
    setActive(0);
    if (listRef.current) listRef.current.scrollTop = 0;
    const frame = requestAnimationFrame(() => inputRef.current?.focus());
    return () => cancelAnimationFrame(frame);
    // Always open at the top; the selected model is rendered in its own first group.
  }, [open]);

  useEffect(() => {
    if (!open) return;
    listRef.current
      ?.querySelector<HTMLElement>(`[data-model-index="${active}"]`)
      ?.scrollIntoView({ block: "nearest" });
  }, [active, open]);

  const choose = (next: string) => {
    rememberRecent(next);
    onChange(next);
    // With an effort selector in the same menu, keep it open so the user can pick effort next.
    if (!effort) {
      setOpen(false);
      buttonRef.current?.focus();
    }
  };

  const onSearchKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.key === "ArrowDown") {
      event.preventDefault();
      setActive((index) => Math.min(options.length - 1, index + 1));
    } else if (event.key === "ArrowUp") {
      event.preventDefault();
      setActive((index) => Math.max(0, index - 1));
    } else if (event.key === "PageDown") {
      event.preventDefault();
      setActive((index) => Math.min(options.length - 1, index + 8));
    } else if (event.key === "PageUp") {
      event.preventDefault();
      setActive((index) => Math.max(0, index - 8));
    } else if (event.key === "Enter") {
      event.preventDefault();
      const option = options[active];
      if (option) choose(option.value);
    } else if (event.key === "Escape") {
      event.preventDefault();
      setOpen(false);
      buttonRef.current?.focus();
    }
  };

  return (
    <div className={`model-picker ${open ? "open" : ""}`} ref={rootRef}>
      <span className="model-picker-label">{label}</span>
      <button
        ref={buttonRef}
        type="button"
        className="model-picker-button"
        aria-haspopup="listbox"
        aria-expanded={open}
        title={effort?.value ? `${display} (${effort.value})` : display}
        onClick={() => setOpen((current) => !current)}
        onKeyDown={(event) => {
          if (event.key === "ArrowDown" && !open) {
            event.preventDefault();
            setOpen(true);
          }
        }}
      >
        <span className="model-picker-value">
          <span className="model-picker-value-model">{display}</span>
          {effort?.value && <span className="model-picker-value-effort">({effort.value})</span>}
        </span>
        <ChevronDown className={`model-picker-chevron ${open ? "open" : ""}`} size={13} />
      </button>
      {open && (
        <div className="model-picker-menu">
          {busy ? (
            <div className="model-picker-loading" role="status">
              <LoaderCircle className="spin" size={15} />
              <span>{loadingLabel}</span>
            </div>
          ) : (
            <>
              {effort && effortOptions.length > 0 && (
                <div className="model-picker-effort">
                  <span className="model-picker-effort-label">{effort.label}</span>
                  <div className="model-picker-effort-list" role="listbox" aria-label={effort.label}>
                    {effortOptions.map((variant) => (
                      <button
                        key={variant}
                        type="button"
                        role="option"
                        aria-selected={variant === effort.value}
                        className={`model-picker-effort-option ${variant === effort.value ? "selected" : ""}`}
                        onClick={() => effort.onChange(variant)}
                      >
                        {variant}
                        {variant === effort.defaultValue && (
                          <span className="model-picker-effort-default"> · {effort.defaultMarker ?? "default"}</span>
                        )}
                      </button>
                    ))}
                  </div>
                </div>
              )}
              <div className="model-picker-search">
                <Search size={13} />
                <input
                  ref={inputRef}
                  value={query}
                  placeholder={searchPlaceholder}
                  spellCheck={false}
                  onChange={(event) => {
                    setQuery(event.target.value);
                    setActive(0);
                  }}
                  onKeyDown={onSearchKeyDown}
                />
                {query ? (
                  <button type="button" className="model-picker-clear" title={searchPlaceholder} onClick={() => { setQuery(""); setActive(0); inputRef.current?.focus(); }}>
                    <X size={12} />
                  </button>
                ) : null}
              </div>
              <div className="model-picker-list" role="listbox" aria-label={label} ref={listRef}>
                {options.length ? options.map((option, index) => {
                  const { provider, model } = splitModel(option.label);
                  const selected = option.value === value;
                  const favorite = Boolean(option.value) && favorites.includes(option.value);
                  const showGroup = option.group && option.group !== options[index - 1]?.group;
                  return (
                    <Fragment key={option.value || "__default"}>
                      {showGroup && (
                        <div className="model-picker-group">
                          {option.group === "selected" ? selectedLabel : option.group === "favorites" ? favoritesLabel : recentLabel}
                        </div>
                      )}
                      <div className="model-picker-row">
                        <button
                          type="button"
                          role="option"
                          aria-selected={selected}
                          data-model-index={index}
                          className={`model-picker-option ${index === active ? "active" : ""} ${selected ? "selected" : ""}`}
                          onMouseEnter={() => setActive(index)}
                          onClick={() => choose(option.value)}
                        >
                          {option.value ? (
                            <>
                              {provider && <span className="model-picker-provider">{provider}</span>}
                              <span className="model-picker-model">{model}</span>
                            </>
                          ) : (
                            <span className="model-picker-model">{option.label}</span>
                          )}
                          {selected && <Check size={13} />}
                        </button>
                        {option.value && (
                          <button
                            type="button"
                            className={`model-picker-star ${favorite ? "active" : ""}`}
                            title={favorite ? removeFavoriteLabel : addFavoriteLabel}
                            aria-label={favorite ? removeFavoriteLabel : addFavoriteLabel}
                            aria-pressed={favorite}
                            onClick={() => toggleFavorite(option.value)}
                          >
                            <Star size={12} fill={favorite ? "currentColor" : "none"} />
                          </button>
                        )}
                      </div>
                    </Fragment>
                  );
                }) : (
                  <div className="model-picker-empty">{emptyLabel}</div>
                )}
              </div>
            </>
          )}
        </div>
      )}
    </div>
  );
}
