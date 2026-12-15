import {
  type CSSProperties,
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { CaretDown, MagnifyingGlass, X } from "@phosphor-icons/react";
import { useAnnounce } from "./LiveAnnouncer.js";
import {
  buildTimezoneOptions,
  filterTimezoneOptions,
  type TimezoneOption,
} from "../lib/timezones.js";

export interface TimezonePickerProps {
  id?: string;
  name?: string;
  value: string;
  onChange: (timezone: string) => void;
  /** Extra zones to pin near the top (e.g. stored booking or trip zones). */
  pinnedZones?: readonly (string | null | undefined)[];
  placeholder?: string;
  disabled?: boolean;
  required?: boolean;
  /** When true, clicking clear on a non-searching filled value emits `""`. */
  allowClear?: boolean;
  className?: string;
  "aria-describedby"?: string;
  "aria-invalid"?: boolean | "true" | "false";
  "aria-required"?: boolean | "true" | "false";
}

interface OptionSection {
  key: string;
  label: string;
  compact?: boolean;
  items: TimezoneOption[];
}

/**
 * Accessible searchable IANA timezone combobox.
 *
 * Implements WAI-ARIA 1.2 combobox (`role="combobox"` + `role="listbox"` with
 * `aria-expanded`, `aria-controls`, and `aria-activedescendant`), forwards
 * `FormField` props onto the visible `<input>`, emits only canonical IANA
 * timezone identifiers via `onChange`, and reverts partial search text on blur.
 */
export function TimezonePicker({
  id,
  name,
  value,
  onChange,
  pinnedZones,
  placeholder = "Search timezone…",
  disabled = false,
  required,
  allowClear = false,
  className,
  "aria-describedby": ariaDescribedBy,
  "aria-invalid": ariaInvalid,
  "aria-required": ariaRequired,
}: TimezonePickerProps) {
  const generatedId = useId();
  const inputId = id ?? `${generatedId}-input`;
  const listboxId = `${generatedId}-listbox`;

  const controlRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const optionRefs = useRef<Map<string, HTMLDivElement>>(new Map());

  const [open, setOpen] = useState(false);
  const [isSearching, setIsSearching] = useState(false);
  const [query, setQuery] = useState("");
  const [activeIndex, setActiveIndex] = useState<number | null>(0);
  const [popoverStyle, setPopoverStyle] = useState<CSSProperties | undefined>(undefined);

  const pinnedKey = [value, ...(pinnedZones ?? [])].filter(Boolean).join("|");
  const allOptions = useMemo(
    () => buildTimezoneOptions({ pinned: pinnedKey ? pinnedKey.split("|") : [] }),
    [pinnedKey],
  );

  const selectedOption = useMemo(
    () => allOptions.find((opt) => opt.id === value) ?? null,
    [allOptions, value],
  );

  const trimmedQuery = isSearching ? query.trim() : "";

  const { sections, flatOptions, hasMatches } = useMemo(() => {
    const nextSections: OptionSection[] = [];
    let matchesFound = true;

    if (trimmedQuery !== "") {
      const matches = filterTimezoneOptions(allOptions, trimmedQuery);
      matchesFound = matches.length > 0;
      nextSections.push({
        key: "matching",
        label: "Matching timezones",
        items: matches,
      });

      const matchedIds = new Set(matches.map((m) => m.id));
      const quickPinned = allOptions.filter(
        (opt) => (opt.isLocal || opt.id === "UTC") && !matchedIds.has(opt.id),
      );
      if (quickPinned.length > 0) {
        nextSections.push({
          key: "pinned-quick",
          label: "Pinned & common",
          compact: true,
          items: quickPinned,
        });
      }
    } else {
      const pinned = allOptions.filter((opt) => opt.pinned);
      const rest = allOptions.filter((opt) => !opt.pinned);
      if (pinned.length > 0) {
        nextSections.push({
          key: "pinned",
          label: "Pinned & common",
          items: pinned,
        });
      }
      if (rest.length > 0) {
        nextSections.push({
          key: "all",
          label: "All timezones",
          items: rest,
        });
      }
    }

    const flat: TimezoneOption[] = [];
    for (const section of nextSections) {
      for (const item of section.items) {
        flat.push(item);
      }
    }
    return { sections: nextSections, flatOptions: flat, hasMatches: matchesFound };
  }, [allOptions, trimmedQuery]);

  // Announce the empty-search state once each time a search turns up nothing,
  // through the app-wide polite region (a no-op outside LiveAnnouncerProvider).
  const announce = useAnnounce();
  const noMatches = open && trimmedQuery !== "" && !hasMatches;
  useEffect(() => {
    if (noMatches) announce("No matching timezones");
  }, [noMatches, announce]);

  // Clamp activeIndex whenever the filtered option list changes. When
  // activeIndex is null (after typing a new query), default to 0 if there are
  // matches or -1 when a search has no matches so Enter does not commit a
  // pinned fallback timezone.
  const resolvedActiveIndex = activeIndex === null ? (hasMatches ? 0 : -1) : activeIndex;
  const clampedActiveIndex =
    flatOptions.length === 0 || resolvedActiveIndex < 0
      ? -1
      : Math.min(resolvedActiveIndex, flatOptions.length - 1);
  const activeOption = clampedActiveIndex >= 0 ? flatOptions[clampedActiveIndex] : undefined;

  const optionElementId = (optId: string) =>
    `${generatedId}-opt-${optId.replace(/[^a-zA-Z0-9_-]/g, "_")}`;

  const updatePopoverPosition = useCallback(() => {
    const control = controlRef.current;
    if (!control) return;
    const rect = control.getBoundingClientRect();
    if (rect.width === 0 && rect.height === 0) {
      setPopoverStyle(undefined);
      return;
    }
    const viewportHeight = window.innerHeight;
    const gap = 6;
    const edgeMargin = 12;
    const spaceBelow = viewportHeight - rect.bottom - gap - edgeMargin;
    const spaceAbove = rect.top - gap - edgeMargin;
    const flipUp = spaceBelow < 220 && spaceAbove > spaceBelow;
    const available = flipUp ? spaceAbove : spaceBelow;
    const maxHeight = Math.max(120, Math.min(280, Math.floor(available)));

    setPopoverStyle({
      position: "fixed",
      left: rect.left,
      width: rect.width,
      right: "auto",
      maxHeight,
      ...(flipUp
        ? { bottom: viewportHeight - rect.top + gap, top: "auto" }
        : { top: rect.bottom + gap, bottom: "auto" }),
    });
  }, []);

  useLayoutEffect(() => {
    if (!open) {
      setPopoverStyle(undefined);
      return;
    }
    updatePopoverPosition();
    window.addEventListener("resize", updatePopoverPosition);
    window.addEventListener("scroll", updatePopoverPosition, true);
    return () => {
      window.removeEventListener("resize", updatePopoverPosition);
      window.removeEventListener("scroll", updatePopoverPosition, true);
    };
  }, [open, updatePopoverPosition]);

  useEffect(() => {
    if (!open || !activeOption) return;
    const el = optionRefs.current.get(activeOption.id);
    el?.scrollIntoView?.({ block: "nearest" });
  }, [open, activeOption]);

  function openDropdown() {
    if (disabled) return;
    setOpen(true);
    const currentIdx = value ? flatOptions.findIndex((opt) => opt.id === value) : 0;
    setActiveIndex(Math.max(currentIdx, 0));
  }

  function closeAndRevert() {
    setOpen(false);
    setIsSearching(false);
    setQuery("");
    setActiveIndex(0);
  }

  function commitSelection(option: TimezoneOption) {
    onChange(option.id);
    setOpen(false);
    setIsSearching(false);
    setQuery("");
    setActiveIndex(0);
  }

  function handleInputChange(nextText: string) {
    setIsSearching(true);
    setQuery(nextText);
    setOpen(true);
    setActiveIndex(null);
  }

  function handleKeyDown(e: React.KeyboardEvent<HTMLInputElement>) {
    if (disabled) return;

    switch (e.key) {
      case "ArrowDown": {
        e.preventDefault();
        if (!open) {
          openDropdown();
        } else if (flatOptions.length > 0) {
          setActiveIndex(
            clampedActiveIndex < 0 ? 0 : (clampedActiveIndex + 1) % flatOptions.length,
          );
        }
        break;
      }
      case "ArrowUp": {
        e.preventDefault();
        if (!open) {
          openDropdown();
        } else if (flatOptions.length > 0) {
          setActiveIndex(
            clampedActiveIndex < 0
              ? flatOptions.length - 1
              : (clampedActiveIndex - 1 + flatOptions.length) % flatOptions.length,
          );
        }
        break;
      }
      case "Home": {
        if (open && flatOptions.length > 0) {
          e.preventDefault();
          setActiveIndex(0);
        }
        break;
      }
      case "End": {
        if (open && flatOptions.length > 0) {
          e.preventDefault();
          setActiveIndex(flatOptions.length - 1);
        }
        break;
      }
      case "Enter": {
        if (open) {
          e.preventDefault();
          if (activeOption) {
            commitSelection(activeOption);
          }
        }
        break;
      }
      case "Escape": {
        if (open || isSearching) {
          e.preventDefault();
          e.stopPropagation();
          closeAndRevert();
        }
        break;
      }
    }
  }

  function handleClearClick() {
    if (isSearching && query !== "") {
      setQuery("");
      setActiveIndex(0);
      setOpen(true);
      inputRef.current?.focus();
      return;
    }
    if (allowClear && value !== "") {
      onChange("");
      setIsSearching(false);
      setQuery("");
      setActiveIndex(0);
      inputRef.current?.focus();
    }
  }

  const displayValue = isSearching ? query : value;
  const showOffsetBadge = !open && !isSearching && Boolean(selectedOption?.offset);
  const showClearButton =
    !disabled && ((isSearching && query !== "") || (allowClear && !isSearching && value !== ""));

  let flatCursor = 0;

  return (
    <div className={className ? `tz-picker ${className}` : "tz-picker"}>
      <div ref={controlRef} className="tz-picker-control">
        <MagnifyingGlass
          size={16}
          weight="regular"
          className={open ? "tz-picker-icon is-active" : "tz-picker-icon"}
          aria-hidden="true"
        />
        <input
          ref={inputRef}
          id={inputId}
          name={name}
          type="text"
          role="combobox"
          className={
            showOffsetBadge ? "input tz-picker-input has-offset-badge" : "input tz-picker-input"
          }
          value={displayValue}
          placeholder={placeholder}
          disabled={disabled}
          required={required}
          aria-autocomplete="list"
          aria-expanded={open}
          aria-controls={open ? listboxId : undefined}
          aria-activedescendant={
            open && activeOption ? optionElementId(activeOption.id) : undefined
          }
          aria-describedby={ariaDescribedBy}
          aria-invalid={ariaInvalid}
          aria-required={ariaRequired}
          autoComplete="off"
          spellCheck={false}
          onFocus={openDropdown}
          onClick={() => {
            if (!open) openDropdown();
          }}
          onChange={(e) => handleInputChange(e.target.value)}
          onKeyDown={handleKeyDown}
          onBlur={closeAndRevert}
        />
        <div className="tz-picker-trailing">
          {!open && !isSearching && selectedOption?.offset && (
            <span className="tz-picker-offset-badge" aria-hidden="true">
              {selectedOption.offset}
            </span>
          )}
          {showClearButton ? (
            <button
              type="button"
              className="tz-picker-clear"
              aria-label={isSearching ? "Clear search" : "Clear timezone"}
              tabIndex={-1}
              onMouseDown={(e) => e.preventDefault()}
              onClick={handleClearClick}
            >
              <X size={14} weight="bold" aria-hidden="true" />
            </button>
          ) : (
            <CaretDown size={14} weight="bold" className="tz-picker-chevron" aria-hidden="true" />
          )}
        </div>
      </div>

      {open && (
        <div
          id={listboxId}
          role="listbox"
          aria-label="Timezones"
          className="tz-picker-popover"
          style={popoverStyle}
        >
          {sections.map((section) => {
            const isEmptyMatch = section.key === "matching" && section.items.length === 0;
            if (isEmptyMatch) {
              // Visual only. A listbox may own nothing but options and groups
              // (so no role="status" in here), and a live region mounted
              // together with its text is not reliably announced. Screen
              // readers hear it through the app's persistent LiveAnnouncer.
              return (
                <div key={section.key} className="tz-picker-section" aria-hidden="true">
                  <div className="tz-picker-group-label">{section.label}</div>
                  <div className="tz-picker-empty">No matching timezones</div>
                </div>
              );
            }
            const groupLabelId = `${generatedId}-group-${section.key}`;
            return (
              // biome-ignore lint/a11y/useSemanticElements: WAI-ARIA listbox group requires role="group" (not <fieldset>) inside role="listbox"
              <div
                key={section.key}
                role="group"
                aria-labelledby={groupLabelId}
                className="tz-picker-section"
              >
                <div id={groupLabelId} className="tz-picker-group-label">
                  {section.label}
                </div>
                <ul role="presentation" className="tz-picker-list">
                  {section.items.map((option) => {
                    const itemIndex = flatCursor++;
                    const isActive = itemIndex === clampedActiveIndex;
                    const isSelected = option.id === value;
                    return (
                      <li key={option.id} role="presentation">
                        <div
                          id={optionElementId(option.id)}
                          ref={(node) => {
                            if (node) optionRefs.current.set(option.id, node);
                            else optionRefs.current.delete(option.id);
                          }}
                          role="option"
                          tabIndex={-1}
                          aria-selected={isSelected}
                          data-active={isActive ? "true" : undefined}
                          className={
                            section.compact
                              ? "tz-picker-option tz-picker-option--compact"
                              : "tz-picker-option"
                          }
                          onMouseEnter={() => setActiveIndex(itemIndex)}
                          onMouseDown={(e) => e.preventDefault()}
                          onClick={() => commitSelection(option)}
                          onKeyDown={(e) => {
                            if (e.key === "Enter" || e.key === " ") {
                              e.preventDefault();
                              commitSelection(option);
                            }
                          }}
                        >
                          <div className="tz-picker-option-main">
                            <span className="tz-picker-option-id">
                              {option.id}
                              {option.isLocal ? " (Local)" : ""}
                            </span>
                            {!section.compact && option.city && (
                              <span className="tz-picker-option-city">{option.city}</span>
                            )}
                          </div>
                          {option.offset && (
                            <span className="tz-picker-option-offset">{option.offset}</span>
                          )}
                        </div>
                      </li>
                    );
                  })}
                </ul>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}
