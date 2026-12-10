import {
  createContext,
  useContext,
  useId,
  useRef,
  type CSSProperties,
  type KeyboardEvent,
  type ReactNode,
} from "react";

interface TabsContextValue {
  value: string;
  onChange: (next: string) => void;
  tabId: (value: string) => string;
  panelId: (value: string) => string;
}

const TabsContext = createContext<TabsContextValue | null>(null);

function useTabsContext(componentName: string): TabsContextValue {
  const ctx = useContext(TabsContext);
  if (!ctx) {
    throw new Error(`${componentName} must be rendered inside <Tabs>`);
  }
  return ctx;
}

/**
 * Accessible ARIA Tabs primitive (`role="tablist"`, `role="tab"`,
 * `role="tabpanel"`).
 *
 * Implements roving `tabIndex` (only the selected tab is in the Tab order) and
 * ArrowLeft / ArrowRight / Home / End keyboard navigation with automatic
 * activation, so Tab moves straight from the active tab into its linked
 * `TabPanel`.
 */
export function Tabs<T extends string>({
  value,
  onChange,
  idPrefix,
  children,
}: {
  value: T;
  onChange: (next: T) => void;
  idPrefix?: string;
  children: ReactNode;
}) {
  const autoId = useId();
  const prefix = idPrefix ?? autoId;

  return (
    <TabsContext.Provider
      value={{
        value,
        onChange: (next) => onChange(next as T),
        tabId: (v) => `${prefix}-tab-${v}`,
        panelId: (v) => `${prefix}-panel-${v}`,
      }}
    >
      {children}
    </TabsContext.Provider>
  );
}

export function TabList({
  "aria-label": ariaLabel,
  "aria-labelledby": ariaLabelledBy,
  className = "seg",
  style,
  children,
}: {
  "aria-label"?: string;
  "aria-labelledby"?: string;
  className?: string;
  style?: CSSProperties;
  children: ReactNode;
}) {
  const { onChange } = useTabsContext("TabList");
  const listRef = useRef<HTMLDivElement>(null);

  function handleKeyDown(event: KeyboardEvent<HTMLDivElement>) {
    if (
      event.key !== "ArrowRight" &&
      event.key !== "ArrowLeft" &&
      event.key !== "Home" &&
      event.key !== "End"
    ) {
      return;
    }

    const container = listRef.current;
    if (!container) return;
    const tabs = Array.from(
      container.querySelectorAll<HTMLButtonElement>(
        '[role="tab"]:not([disabled]):not([aria-disabled="true"])',
      ),
    );
    if (tabs.length === 0) return;

    const currentIndex = tabs.indexOf(document.activeElement as HTMLButtonElement);
    if (currentIndex === -1) return;

    let nextIndex = currentIndex;
    if (event.key === "ArrowRight") {
      nextIndex = (currentIndex + 1) % tabs.length;
    } else if (event.key === "ArrowLeft") {
      nextIndex = (currentIndex - 1 + tabs.length) % tabs.length;
    } else if (event.key === "Home") {
      nextIndex = 0;
    } else if (event.key === "End") {
      nextIndex = tabs.length - 1;
    }

    const target = tabs[nextIndex];
    if (!target) return;
    event.preventDefault();
    target.focus();
    const nextValue = target.dataset.tabValue;
    if (nextValue !== undefined) {
      onChange(nextValue);
    }
  }

  return (
    <div
      ref={listRef}
      role="tablist"
      aria-label={ariaLabel}
      aria-labelledby={ariaLabelledBy}
      className={className}
      style={style}
      onKeyDown={handleKeyDown}
    >
      {children}
    </div>
  );
}

export function Tab({
  value,
  className = "seg-opt",
  children,
}: {
  value: string;
  className?: string;
  children: ReactNode;
}) {
  const ctx = useTabsContext("Tab");
  const selected = ctx.value === value;

  return (
    <button
      type="button"
      role="tab"
      id={ctx.tabId(value)}
      aria-selected={selected}
      aria-controls={ctx.panelId(value)}
      tabIndex={selected ? 0 : -1}
      data-tab-value={value}
      className={className}
      onClick={() => ctx.onChange(value)}
    >
      {children}
    </button>
  );
}

export function TabPanel({
  value,
  className,
  style,
  children,
}: {
  value: string;
  className?: string;
  style?: CSSProperties;
  children: ReactNode;
}) {
  const ctx = useTabsContext("TabPanel");
  if (ctx.value !== value) return null;

  return (
    <div
      role="tabpanel"
      id={ctx.panelId(value)}
      aria-labelledby={ctx.tabId(value)}
      // biome-ignore lint/a11y/noNoninteractiveTabindex: WAI-ARIA APG tabs pattern makes the active tabpanel focusable
      tabIndex={0}
      className={className}
      style={style}
    >
      {children}
    </div>
  );
}
