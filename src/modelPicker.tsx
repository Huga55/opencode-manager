import { useEffect, useMemo, useRef, useState, type KeyboardEvent } from "react";
import { Check, ChevronDown, Search, X } from "lucide-react";

export type ModelPickerProps = {
  value: string;
  models: string[];
  label: string;
  defaultLabel: string;
  searchPlaceholder: string;
  emptyLabel: string;
  /** Increment to open the menu from outside (e.g. the `/models` chat command). */
  openRequest?: number;
  onChange: (value: string) => void;
};

type Option = { value: string; label: string };

function splitModel(label: string): { provider: string; model: string } {
  const separator = label.indexOf("/");
  if (separator <= 0) return { provider: "", model: label };
  return { provider: label.slice(0, separator), model: label.slice(separator + 1) };
}

/**
 * Searchable model selector. The catalog can hold hundreds of models, so the menu has a runtime
 * filter and keyboard navigation instead of a native `<select>` the user has to scroll through.
 */
export function ModelPicker({ value, models, label, defaultLabel, searchPlaceholder, emptyLabel, openRequest = 0, onChange }: ModelPickerProps) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [active, setActive] = useState(0);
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
    if (!tokens.length) return all;
    return all.filter((option) => tokens.every((token) => option.label.toLowerCase().includes(token)));
  }, [defaultLabel, models, query, value]);

  const display = value || defaultLabel;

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
    const current = [{ value: "" }, ...models.map((model) => ({ value: model }))]
      .findIndex((option) => option.value === value);
    setActive(current < 0 ? 0 : current);
    const frame = requestAnimationFrame(() => inputRef.current?.focus());
    return () => cancelAnimationFrame(frame);
    // Only reset the menu state when it opens; models/value are read as the initial snapshot.
  }, [open]);

  useEffect(() => {
    if (!open) return;
    listRef.current
      ?.querySelector<HTMLElement>(`[data-model-index="${active}"]`)
      ?.scrollIntoView({ block: "nearest" });
  }, [active, open]);

  const choose = (next: string) => {
    onChange(next);
    setOpen(false);
    buttonRef.current?.focus();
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
        title={display}
        onClick={() => setOpen((current) => !current)}
        onKeyDown={(event) => {
          if (event.key === "ArrowDown" && !open) {
            event.preventDefault();
            setOpen(true);
          }
        }}
      >
        <span className="model-picker-value">{display}</span>
        <ChevronDown className={`model-picker-chevron ${open ? "open" : ""}`} size={13} />
      </button>
      {open && (
        <div className="model-picker-menu">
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
              return (
                <button
                  key={option.value || "__default"}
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
              );
            }) : (
              <div className="model-picker-empty">{emptyLabel}</div>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
