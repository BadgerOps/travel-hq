import {
  type CSSProperties,
  memo,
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
  getCachedUtcOffset,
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

type ActiveIndexState = number | "selected" | null;

const EMPTY_OPTIONS: TimezoneOption[] = [];
const EMPTY_SECTIONS: OptionSection[] = [];
const WINDOW_THRESHOLD = 40;
/** Matches `.tz-picker-list--windowed .tz-picker-option` (`3.375rem` at 16px root). */
const DEFAULT_ROW_HEIGHT = 54;
/** Matches `.tz-picker-list` `gap: 2px`. */
const DEFAULT_ROW_GAP = 2;
const ESTIMATED_GROUP_HEADER_HEIGHT = 32;
const DEFAULT_VIEWPORT_HEIGHT = 280;
const OVERSCAN_ROWS = 6;

interface ListLayoutMetrics {
  viewportHeight: number;
  rowHeight: number;
  rowGap: number;
  sectionOffsets: Record<string, number>;
}

const DEFAULT_LAYOUT_METRICS: ListLayoutMetrics = {
  viewportHeight: DEFAULT_VIEWPORT_HEIGHT,
  rowHeight: DEFAULT_ROW_HEIGHT,
  rowGap: DEFAULT_ROW_GAP,
  sectionOffsets: {},
};

function areLayoutMetricsEqual(a: ListLayoutMetrics, b: ListLayoutMetrics): boolean {
  if (
    a.viewportHeight !== b.viewportHeight ||
    a.rowHeight !== b.rowHeight ||
    a.rowGap !== b.rowGap
  ) {
    return false;
  }
  const aKeys = Object.keys(a.sectionOffsets);
  const bKeys = Object.keys(b.sectionOffsets);
  if (aKeys.length !== bKeys.length) return false;
  for (const key of aKeys) {
    if (a.sectionOffsets[key] !== b.sectionOffsets[key]) return false;
  }
  return true;
}

function preventOptionMouseDown(e: React.MouseEvent) {
  e.preventDefault();
}

interface TimezoneOptionRowProps {
  option: TimezoneOption;
  elementId: string;
  itemIndex: number;
  posInSet: number;
  setSize: number;
  isActive: boolean;
  isSelected: boolean;
  compact: boolean;
  onRegisterRef: (id: string, node: HTMLDivElement | null) => void;
  onHover: (index: number) => void;
  onSelect: (option: TimezoneOption) => void;
}

const TimezoneOptionRow = memo(function TimezoneOptionRow({
  option,
  elementId,
  itemIndex,
  posInSet,
  setSize,
  isActive,
  isSelected,
  compact,
  onRegisterRef,
  onHover,
  onSelect,
}: TimezoneOptionRowProps) {
  const handleRef = useCallback(
    (node: HTMLDivElement | null) => {
      onRegisterRef(option.id, node);
    },
    [onRegisterRef, option.id],
  );

  const handleMouseEnter = useCallback(() => {
    onHover(itemIndex);
  }, [onHover, itemIndex]);

  const handleClick = useCallback(() => {
    onSelect(option);
  }, [onSelect, option]);

  const handleKeyDown = useCallback(
    (e: React.KeyboardEvent<HTMLDivElement>) => {
      if (e.key === "Enter" || e.key === " ") {
        e.preventDefault();
        onSelect(option);
      }
    },
    [onSelect, option],
  );

  return (
    <li role="presentation">
      <div
        id={elementId}
        ref={handleRef}
        role="option"
        tabIndex={-1}
        aria-selected={isSelected}
        aria-setsize={setSize}
        aria-posinset={posInSet}
        data-active={isActive ? "true" : undefined}
        className={compact ? "tz-picker-option tz-picker-option--compact" : "tz-picker-option"}
        onMouseEnter={handleMouseEnter}
        onMouseDown={preventOptionMouseDown}
        onClick={handleClick}
        onKeyDown={handleKeyDown}
      >
        <div className="tz-picker-option-main">
          <span className="tz-picker-option-id">
            {option.id}
            {option.isLocal ? " (Local)" : ""}
          </span>
          {!compact && option.city && <span className="tz-picker-option-city">{option.city}</span>}
        </div>
        {option.offset && <span className="tz-picker-option-offset">{option.offset}</span>}
      </div>
    </li>
  );
});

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
  const popoverRef = useRef<HTMLDivElement>(null);
  const optionRefs = useRef<Map<string, HTMLDivElement>>(new Map());
  const sectionListRefs = useRef<Map<string, HTMLUListElement>>(new Map());

  const [open, setOpen] = useState(false);
  const [isSearching, setIsSearching] = useState(false);
  const [query, setQuery] = useState("");
  const [activeIndex, setActiveIndex] = useState<ActiveIndexState>(0);
  const [scrollTop, setScrollTop] = useState(0);
  const [popoverStyle, setPopoverStyle] = useState<CSSProperties | undefined>(undefined);
  const [layoutMetrics, setLayoutMetrics] = useState<ListLayoutMetrics>(DEFAULT_LAYOUT_METRICS);

  const selectedOffset = useMemo(() => (value ? getCachedUtcOffset(value) : ""), [value]);

  const pinnedKey = [value, ...(pinnedZones ?? [])].filter(Boolean).join("|");
  const allOptions = useMemo(
    () =>
      open
        ? buildTimezoneOptions({ pinned: pinnedKey ? pinnedKey.split("|") : [] })
        : EMPTY_OPTIONS,
    [open, pinnedKey],
  );

  const trimmedQuery = isSearching ? query.trim() : "";

  const { sections, flatOptions, hasMatches } = useMemo(() => {
    if (!open) {
      return { sections: EMPTY_SECTIONS, flatOptions: EMPTY_OPTIONS, hasMatches: true };
    }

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
  }, [open, allOptions, trimmedQuery]);

  // Announce the empty-search state once each time a search turns up nothing,
  // through the app-wide polite region (a no-op outside LiveAnnouncerProvider).
  const announce = useAnnounce();
  const noMatches = open && trimmedQuery !== "" && !hasMatches;
  useEffect(() => {
    if (noMatches) announce("No matching timezones");
  }, [noMatches, announce]);

  // Clamp activeIndex whenever the filtered option list changes. When
  // activeIndex is "selected" (just opened), highlight the current value once
  // flatOptions populates. When null (after typing a new query), default to 0
  // if there are matches or -1 when a search has no matches so Enter does not
  // commit a pinned fallback timezone.
  const resolvedActiveIndex = useMemo(() => {
    if (activeIndex === "selected") {
      if (!value) return 0;
      const currentIdx = flatOptions.findIndex((opt) => opt.id === value);
      return Math.max(currentIdx, 0);
    }
    if (activeIndex === null) {
      return hasMatches ? 0 : -1;
    }
    return activeIndex;
  }, [activeIndex, flatOptions, hasMatches, value]);

  const clampedActiveIndex =
    flatOptions.length === 0 || resolvedActiveIndex < 0
      ? -1
      : Math.min(resolvedActiveIndex, flatOptions.length - 1);
  const activeOption = clampedActiveIndex >= 0 ? flatOptions[clampedActiveIndex] : undefined;

  const optionElementId = useCallback(
    (optId: string) => `${generatedId}-opt-${optId.replace(/[^a-zA-Z0-9_-]/g, "_")}`,
    [generatedId],
  );

  const registerOptionRef = useCallback((optId: string, node: HTMLDivElement | null) => {
    if (node) optionRefs.current.set(optId, node);
    else optionRefs.current.delete(optId);
  }, []);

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

  const measureLayout = useCallback(() => {
    const popover = popoverRef.current;
    if (!popover) return;

    const fallbackViewport =
      typeof popoverStyle?.maxHeight === "number"
        ? popoverStyle.maxHeight
        : DEFAULT_VIEWPORT_HEIGHT;
    const viewportHeight = popover.clientHeight > 0 ? popover.clientHeight : fallbackViewport;
    const popoverRect = popover.getBoundingClientRect();

    let rowHeight = DEFAULT_ROW_HEIGHT;
    let rowGap = DEFAULT_ROW_GAP;
    let measuredRow = false;
    const sectionOffsets: Record<string, number> = {};

    for (const section of sections) {
      const listNode = sectionListRefs.current.get(section.key);
      if (!listNode) continue;
      const offsetTop =
        popoverRect.height > 0
          ? listNode.getBoundingClientRect().top -
            popoverRect.top -
            popover.clientTop +
            popover.scrollTop
          : listNode.offsetTop;
      if (offsetTop > 0) {
        sectionOffsets[section.key] = offsetTop;
      }

      if (!measuredRow && listNode.classList.contains("tz-picker-list--windowed")) {
        const firstOption = listNode.querySelector<HTMLElement>(".tz-picker-option");
        const measuredHeight = firstOption?.getBoundingClientRect().height ?? 0;
        if (measuredHeight > 0) {
          rowHeight = measuredHeight;
          const computedGap = Number.parseFloat(window.getComputedStyle(listNode).rowGap);
          if (Number.isFinite(computedGap) && computedGap >= 0) {
            rowGap = computedGap;
          }
          measuredRow = true;
        }
      }
    }

    const next: ListLayoutMetrics = {
      viewportHeight,
      rowHeight,
      rowGap,
      sectionOffsets,
    };
    setLayoutMetrics((prev) => (areLayoutMetricsEqual(prev, next) ? prev : next));
  }, [popoverStyle?.maxHeight, sections]);

  useLayoutEffect(() => {
    if (!open) {
      setPopoverStyle(undefined);
      setLayoutMetrics(DEFAULT_LAYOUT_METRICS);
      return;
    }
    updatePopoverPosition();
    const handleWindowScroll = (event: Event) => {
      if (event.target === popoverRef.current) return;
      updatePopoverPosition();
    };
    window.addEventListener("resize", updatePopoverPosition);
    window.addEventListener("scroll", handleWindowScroll, true);
    return () => {
      window.removeEventListener("resize", updatePopoverPosition);
      window.removeEventListener("scroll", handleWindowScroll, true);
    };
  }, [open, updatePopoverPosition]);

  useLayoutEffect(() => {
    if (!open) return;
    measureLayout();
    const popover = popoverRef.current;
    if (!popover || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(() => {
      measureLayout();
    });
    observer.observe(popover);
    return () => {
      observer.disconnect();
    };
  }, [open, measureLayout]);

  useEffect(() => {
    if (!open || !activeOption) return;
    const el = optionRefs.current.get(activeOption.id);
    el?.scrollIntoView?.({ block: "nearest" });
  }, [open, activeOption]);

  const resetScroll = useCallback(() => {
    setScrollTop(0);
    if (popoverRef.current) {
      popoverRef.current.scrollTop = 0;
    }
  }, []);

  function openDropdown() {
    if (disabled) return;
    setOpen(true);
    setActiveIndex("selected");
  }

  function closeAndRevert() {
    setOpen(false);
    setIsSearching(false);
    setQuery("");
    setActiveIndex(0);
    setScrollTop(0);
  }

  const commitSelection = useCallback(
    (option: TimezoneOption) => {
      onChange(option.id);
      setOpen(false);
      setIsSearching(false);
      setQuery("");
      setActiveIndex(0);
      setScrollTop(0);
    },
    [onChange],
  );

  const handleOptionHover = useCallback((index: number) => {
    setActiveIndex(index);
  }, []);

  const handlePopoverScroll = useCallback((e: React.UIEvent<HTMLDivElement>) => {
    setScrollTop(e.currentTarget.scrollTop);
  }, []);

  function handleInputChange(nextText: string) {
    setIsSearching(true);
    setQuery(nextText);
    setOpen(true);
    setActiveIndex(null);
    resetScroll();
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
      case "PageDown": {
        if (open && flatOptions.length > 0) {
          e.preventDefault();
          const pageStep = Math.max(
            1,
            Math.floor(
              layoutMetrics.viewportHeight / (layoutMetrics.rowHeight + layoutMetrics.rowGap),
            ),
          );
          setActiveIndex(
            clampedActiveIndex < 0
              ? 0
              : Math.min(flatOptions.length - 1, clampedActiveIndex + pageStep),
          );
        }
        break;
      }
      case "PageUp": {
        if (open && flatOptions.length > 0) {
          e.preventDefault();
          const pageStep = Math.max(
            1,
            Math.floor(
              layoutMetrics.viewportHeight / (layoutMetrics.rowHeight + layoutMetrics.rowGap),
            ),
          );
          setActiveIndex(
            clampedActiveIndex < 0
              ? flatOptions.length - 1
              : Math.max(0, clampedActiveIndex - pageStep),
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
      resetScroll();
      inputRef.current?.focus();
      return;
    }
    if (allowClear && value !== "") {
      onChange("");
      setIsSearching(false);
      setQuery("");
      setActiveIndex(0);
      resetScroll();
      inputRef.current?.focus();
    }
  }

  const displayValue = isSearching ? query : value;
  const showOffsetBadge = !open && !isSearching && Boolean(selectedOffset);
  const showClearButton =
    !disabled && ((isSearching && query !== "") || (allowClear && !isSearching && value !== ""));

  const { viewportHeight, rowHeight, rowGap, sectionOffsets } = layoutMetrics;
  const rowStride = rowHeight + rowGap;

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
          {!open && !isSearching && selectedOffset && (
            <span className="tz-picker-offset-badge" aria-hidden="true">
              {selectedOffset}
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
          ref={popoverRef}
          id={listboxId}
          role="listbox"
          aria-label="Timezones"
          className="tz-picker-popover"
          style={popoverStyle}
          onScroll={handlePopoverScroll}
        >
          {sections.map((section, sectionIdx) => {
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
            const sectionStartIndex = flatCursor;
            flatCursor += section.items.length;

            const shouldWindow = section.items.length > WINDOW_THRESHOLD;
            const renderRow = (option: TimezoneOption, indexInSection: number) => {
              const itemIndex = sectionStartIndex + indexInSection;
              return (
                <TimezoneOptionRow
                  key={option.id}
                  option={option}
                  elementId={optionElementId(option.id)}
                  itemIndex={itemIndex}
                  posInSet={indexInSection + 1}
                  setSize={section.items.length}
                  isActive={itemIndex === clampedActiveIndex}
                  isSelected={option.id === value}
                  compact={Boolean(section.compact)}
                  onRegisterRef={registerOptionRef}
                  onHover={handleOptionHover}
                  onSelect={commitSelection}
                />
              );
            };

            let listChildren: React.ReactNode;
            if (!shouldWindow) {
              listChildren = section.items.map((option, idx) => renderRow(option, idx));
            } else {
              const measuredOffset = sectionOffsets[section.key];
              const estimatedOffset =
                sectionStartIndex * rowStride + (sectionIdx + 1) * ESTIMATED_GROUP_HEADER_HEIGHT;
              const sectionOffsetTop =
                measuredOffset !== undefined && measuredOffset > 0
                  ? measuredOffset
                  : estimatedOffset;
              const relativeScrollTop = Math.max(0, scrollTop - sectionOffsetTop);
              const start = Math.max(0, Math.floor(relativeScrollTop / rowStride) - OVERSCAN_ROWS);
              const end = Math.min(
                section.items.length - 1,
                Math.floor((relativeScrollTop + viewportHeight) / rowStride) + OVERSCAN_ROWS,
              );

              const activeInSection = clampedActiveIndex - sectionStartIndex;
              const hasActiveInSection =
                activeInSection >= 0 && activeInSection < section.items.length;

              const nodes: React.ReactNode[] = [];
              const pushSpacer = (key: string, rowCount: number) => {
                if (rowCount > 0) {
                  // Because `.tz-picker-list` is a grid with `gap: rowGap`, a
                  // single spacer `<li>` replacing `rowCount` items receives
                  // one grid gap instead of `rowCount` gaps, so its height is
                  // `rowCount * (rowHeight + rowGap) - rowGap`.
                  const spacerHeight = rowCount * rowStride - rowGap;
                  nodes.push(
                    <li
                      key={key}
                      role="presentation"
                      aria-hidden="true"
                      style={{ height: spacerHeight }}
                    />,
                  );
                }
              };

              if (hasActiveInSection && activeInSection < start) {
                pushSpacer("spacer-top", activeInSection);
                const activeItem = section.items[activeInSection];
                if (activeItem) nodes.push(renderRow(activeItem, activeInSection));
                pushSpacer("spacer-mid-top", start - activeInSection - 1);
                for (let idx = start; idx <= end; idx++) {
                  const item = section.items[idx];
                  if (item) nodes.push(renderRow(item, idx));
                }
                pushSpacer("spacer-bottom", section.items.length - 1 - end);
              } else if (hasActiveInSection && activeInSection > end) {
                pushSpacer("spacer-top", start);
                for (let idx = start; idx <= end; idx++) {
                  const item = section.items[idx];
                  if (item) nodes.push(renderRow(item, idx));
                }
                pushSpacer("spacer-mid-bottom", activeInSection - end - 1);
                const activeItem = section.items[activeInSection];
                if (activeItem) nodes.push(renderRow(activeItem, activeInSection));
                pushSpacer("spacer-bottom", section.items.length - 1 - activeInSection);
              } else {
                pushSpacer("spacer-top", start);
                for (let idx = start; idx <= end; idx++) {
                  const item = section.items[idx];
                  if (item) nodes.push(renderRow(item, idx));
                }
                pushSpacer("spacer-bottom", section.items.length - 1 - end);
              }

              listChildren = nodes;
            }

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
                <ul
                  ref={(node) => {
                    if (node) sectionListRefs.current.set(section.key, node);
                    else sectionListRefs.current.delete(section.key);
                  }}
                  role="presentation"
                  className={
                    shouldWindow ? "tz-picker-list tz-picker-list--windowed" : "tz-picker-list"
                  }
                >
                  {listChildren}
                </ul>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}
