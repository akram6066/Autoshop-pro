"use client";

import { useId, useMemo, useRef, useState } from "react";
import {
  filterPickerOptions,
  type PickerOption,
} from "@/lib/purchasing/productPicker";

interface Props {
  options: readonly PickerOption[];
  /** Key of the option chosen on this line ("" = none). */
  selectedKey: string;
  onSelect: (option: PickerOption) => void;
  /** Right-hand hint per option, e.g. "12 in stock". */
  hintOf?: (option: PickerOption) => string | undefined;
  ariaLabel: string;
  disabled?: boolean;
}

/**
 * Type-to-search product chooser for a purchase line. Searches name, category, size and SKU
 * (every word must match, so "michelin 205/55" narrows), shows at most 20 results, and
 * supports arrow keys, Enter and Esc. Replaces a native dropdown that listed every product.
 */
export function ProductPicker({
  options,
  selectedKey,
  onSelect,
  hintOf,
  ariaLabel,
  disabled,
}: Props) {
  const uid = useId();
  const listId = `${uid}-list`;
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [active, setActive] = useState(0);
  const inputRef = useRef<HTMLInputElement>(null);

  const selected = useMemo(
    () => options.find((o) => o.key === selectedKey) ?? null,
    [options, selectedKey],
  );
  const results = useMemo(
    () =>
      open ? filterPickerOptions(options, query, { keepKey: selectedKey }) : [],
    [open, options, query, selectedKey],
  );
  const activeIndex = Math.min(active, Math.max(0, results.length - 1));

  const label = (o: PickerOption) =>
    o.detail ? `${o.name} — ${o.detail}` : o.name;

  function choose(o: PickerOption) {
    onSelect(o);
    setOpen(false);
    setQuery("");
  }

  function onKeyDown(e: React.KeyboardEvent<HTMLInputElement>) {
    if (e.key === "ArrowDown") {
      e.preventDefault();
      if (!open) setOpen(true);
      else setActive(Math.min(activeIndex + 1, results.length - 1));
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      setActive(Math.max(activeIndex - 1, 0));
    } else if (e.key === "Enter") {
      if (open && results[activeIndex]) {
        e.preventDefault();
        choose(results[activeIndex]);
      }
    } else if (e.key === "Escape") {
      if (open) {
        e.preventDefault();
        setOpen(false);
        setQuery("");
      }
    }
  }

  return (
    <div className="relative flex-1">
      <input
        ref={inputRef}
        className="input w-full"
        role="combobox"
        aria-label={ariaLabel}
        aria-autocomplete="list"
        aria-expanded={open}
        aria-controls={listId}
        aria-activedescendant={
          open && results[activeIndex] ? `${uid}-opt-${activeIndex}` : undefined
        }
        autoComplete="off"
        disabled={disabled}
        placeholder="Search product, size or SKU…"
        value={open ? query : selected ? label(selected) : ""}
        onFocus={() => {
          setOpen(true);
          setActive(0);
        }}
        onBlur={() => {
          setOpen(false);
          setQuery("");
        }}
        onChange={(e) => {
          setQuery(e.target.value);
          setActive(0);
          setOpen(true);
        }}
        onKeyDown={onKeyDown}
      />
      <ul
        id={listId}
        role="listbox"
        aria-label={`${ariaLabel} results`}
        hidden={!open}
        className="absolute z-30 mt-1 w-full max-h-72 overflow-auto rounded-xl shadow-lg"
        style={{
          background: "var(--color-surface-0)",
          border: "1px solid var(--color-border-input)",
        }}
      >
        {results.length === 0 ? (
          <li
            className="px-3 py-3 text-sm"
            style={{ color: "var(--color-ink-tertiary)" }}
            role="presentation"
          >
            {query.trim()
              ? "No product matches. Add it in Inventory first, then come back."
              : "No products yet. Add products in Inventory first."}
          </li>
        ) : (
          results.map((o, i) => (
            <li
              key={o.key}
              id={`${uid}-opt-${i}`}
              role="option"
              aria-selected={o.key === selectedKey}
              // mousedown, not click: the input's blur would close the list before a click lands.
              onMouseDown={(e) => {
                e.preventDefault();
                choose(o);
              }}
              onMouseEnter={() => setActive(i)}
              className="px-3 py-2 text-sm cursor-pointer flex items-center justify-between gap-3"
              style={{
                background:
                  i === activeIndex ? "var(--color-surface-2)" : undefined,
              }}
            >
              <span className="min-w-0">
                <span className="font-medium">{o.name}</span>
                {o.detail && (
                  <span
                    className="ml-1.5 text-xs"
                    style={{ color: "var(--color-ink-tertiary)" }}
                  >
                    {o.detail}
                  </span>
                )}
                {o.archived && (
                  <span className="ml-1.5 text-xs">(archived)</span>
                )}
              </span>
              {hintOf?.(o) && (
                <span
                  className="text-xs shrink-0"
                  style={{ color: "var(--color-ink-tertiary)" }}
                >
                  {hintOf(o)}
                </span>
              )}
            </li>
          ))
        )}
      </ul>
    </div>
  );
}
