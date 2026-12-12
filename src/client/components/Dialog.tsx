import { useEffect, useId, useRef } from "react";
import type { ReactNode, RefObject } from "react";
import { createPortal } from "react-dom";
import { X } from "@phosphor-icons/react";

const FOCUSABLE =
  'a[href],area[href],button:not([disabled]),input:not([disabled]):not([type="hidden"]),select:not([disabled]),textarea:not([disabled]),details > summary:first-of-type,[contenteditable]:not([contenteditable="false"]),[tabindex]:not([tabindex="-1"])';

const openModals: symbol[] = [];
let savedBodyOverflow: string | null = null;
let isolatedRoot: HTMLElement | null = null;
let rootHadInert = false;
let rootPrevAriaHidden: string | null = null;

function isDisabled(el: HTMLElement): boolean {
  if (el.hasAttribute("disabled")) return true;
  try {
    return el.matches(":disabled");
  } catch {
    return false;
  }
}

function isInsideClosedDetails(el: HTMLElement): boolean {
  let node: HTMLElement | null = el;
  while (node) {
    const parentDetails: HTMLElement | null = node.parentElement?.closest("details") ?? null;
    if (!parentDetails) return false;
    if (!parentDetails.hasAttribute("open")) {
      const firstSummary = parentDetails.querySelector(":scope > summary");
      if (firstSummary !== node && !firstSummary?.contains(node)) {
        return true;
      }
    }
    node = parentDetails;
  }
  return false;
}

export function getFocusableElements(container: HTMLElement): HTMLElement[] {
  const candidates = Array.from(container.querySelectorAll<HTMLElement>(FOCUSABLE));
  return candidates.filter((el) => {
    if (el.getAttribute("tabindex") === "-1") return false;
    if (isDisabled(el)) return false;
    if (el.hidden || el.closest("[hidden]") !== null) return false;
    if (el.closest("[inert]") !== null) return false;
    if (isInsideClosedDetails(el)) return false;
    const style = window.getComputedStyle(el);
    if (style.display === "none" || style.visibility === "hidden") return false;
    return true;
  });
}

function canRestoreFocus(el: HTMLElement | null | undefined): el is HTMLElement {
  if (!el || !el.isConnected) return false;
  if (el === document.body || el === document.documentElement) return false;
  if (isDisabled(el)) return false;
  if (el.hidden || el.closest("[hidden]") !== null) return false;
  if (el.closest("[inert]") !== null) return false;
  return true;
}

function restoreFocus(
  restoreRefTarget: HTMLElement | null | undefined,
  previouslyFocused: HTMLElement | null,
  fallbackTarget: HTMLElement | null | undefined,
) {
  if (canRestoreFocus(restoreRefTarget)) {
    restoreRefTarget.focus();
    return;
  }
  if (canRestoreFocus(previouslyFocused)) {
    previouslyFocused.focus();
    return;
  }
  if (canRestoreFocus(fallbackTarget)) {
    fallbackTarget.focus();
    return;
  }
  const main = document.querySelector<HTMLElement>("main");
  if (main && main.isConnected && !main.closest("[inert]")) {
    main.focus();
  }
}

function acquireModalIsolation(panel: HTMLElement | null): symbol {
  const id = Symbol("modal");
  if (openModals.length === 0) {
    savedBodyOverflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    const root = document.getElementById("root");
    if (root && (!panel || !root.contains(panel))) {
      isolatedRoot = root;
      rootHadInert = root.hasAttribute("inert");
      rootPrevAriaHidden = root.getAttribute("aria-hidden");
      root.setAttribute("inert", "");
      root.setAttribute("aria-hidden", "true");
    }
  }
  openModals.push(id);
  return id;
}

function releaseModalIsolation(id: symbol) {
  const index = openModals.lastIndexOf(id);
  if (index !== -1) openModals.splice(index, 1);
  if (openModals.length === 0) {
    if (savedBodyOverflow !== null) {
      document.body.style.overflow = savedBodyOverflow;
      savedBodyOverflow = null;
    }
    if (isolatedRoot) {
      if (!rootHadInert) isolatedRoot.removeAttribute("inert");
      if (rootPrevAriaHidden === null) {
        isolatedRoot.removeAttribute("aria-hidden");
      } else {
        isolatedRoot.setAttribute("aria-hidden", rootPrevAriaHidden);
      }
      isolatedRoot = null;
      rootHadInert = false;
      rootPrevAriaHidden = null;
    }
  }
}

/**
 * Shared modal keyboard trap, background `#root` inert isolation, body scroll
 * lock, and connected-node focus restoration used by both `Dialog` and
 * `UpgradeModal`.
 */
export function useModalDialog({
  panelRef,
  onClose,
  restoreFocusTo,
  fallbackFocusTo,
}: {
  panelRef: RefObject<HTMLElement | null>;
  onClose: () => void;
  restoreFocusTo?: RefObject<HTMLElement | null>;
  fallbackFocusTo?: RefObject<HTMLElement | null>;
}) {
  const modalIdRef = useRef<symbol | null>(null);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (modalIdRef.current !== null && openModals[openModals.length - 1] !== modalIdRef.current) {
        return;
      }
      if (e.key === "Escape") {
        onClose();
        return;
      }
      if (e.key !== "Tab" || !panelRef.current) return;
      const panel = panelRef.current;
      // Keep Tab and Shift+Tab cycling within the panel. Without this, tabbing
      // off the panel or past its bounds lands on the page behind the modal,
      // which is exactly what aria-modal promises does not happen.
      const items = getFocusableElements(panel);
      if (items.length === 0) {
        e.preventDefault();
        panel.focus();
        return;
      }
      const first = items[0]!;
      const last = items[items.length - 1]!;
      const active = document.activeElement;
      const isPanelOrOutside =
        active === panel || !(active instanceof Node) || !panel.contains(active);
      if (e.shiftKey && (isPanelOrOutside || active === first)) {
        e.preventDefault();
        last.focus();
      } else if (!e.shiftKey && (isPanelOrOutside || active === last)) {
        e.preventDefault();
        first.focus();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose, panelRef]);

  // biome-ignore lint/correctness/useExhaustiveDependencies: intentionally captures focus at mount and restores at unmount
  useEffect(() => {
    // Remember whatever had focus when the dialog opened, so it can be
    // restored on close. Prefer an explicit trigger ref if given.
    const previouslyFocused = (restoreFocusTo?.current ??
      document.activeElement) as HTMLElement | null;
    // Isolate `#root` and freeze page scroll behind the modal. Saving the
    // previous state behind a reference counter keeps nested and sequential
    // dialogs honest until the final modal closes.
    const id = acquireModalIsolation(panelRef.current);
    modalIdRef.current = id;
    // Focus the panel itself rather than hunting for the first input: the
    // forms have different first fields, and `tabIndex={-1}` makes the
    // panel focusable without putting it in the tab order.
    panelRef.current?.focus();
    return () => {
      // Release `#root` inert BEFORE restoring focus so browsers allow focusing
      // triggers inside `#root`.
      releaseModalIsolation(id);
      if (modalIdRef.current === id) modalIdRef.current = null;
      restoreFocus(restoreFocusTo?.current, previouslyFocused, fallbackFocusTo?.current);
    };
  }, []);
}

/**
 * One modal shell for all three forms in this plan. The token sheet already
 * provides `.dialog-backdrop`, `.dialog`, `.dialog-title`, and
 * `.dialog-actions`; this supplies the behaviour those classes imply —
 * Escape to close, backdrop-click to close, an accessible name, initial
 * focus inside the panel, a Tab focus-trap so keyboard focus cannot escape to
 * the inert page behind the modal, and focus restored to the trigger on close
 * so a keyboard user is not dumped at the top of the document. The last two
 * are WCAG requirements for a modal and every dialog in the app inherits them
 * from here.
 */
export function Dialog({
  title,
  subtitle,
  onClose,
  children,
  restoreFocusTo,
  fallbackFocusTo,
}: {
  title: string;
  subtitle?: string;
  onClose: () => void;
  children: ReactNode;
  /**
   * The control that opened the dialog. Focus returns here on unmount. Defaults
   * to whatever was focused at open time, which is almost always the trigger.
   */
  restoreFocusTo?: RefObject<HTMLElement | null>;
  /**
   * Surviving target to focus on unmount if the original trigger was detached
   * or disabled (for example, after deleting a row). Falls back to `<main>`.
   */
  fallbackFocusTo?: RefObject<HTMLElement | null>;
}) {
  const titleId = useId();
  const panel = useRef<HTMLDivElement>(null);

  useModalDialog({
    panelRef: panel,
    onClose,
    restoreFocusTo,
    fallbackFocusTo,
  });

  return createPortal(
    // biome-ignore lint/a11y/noStaticElementInteractions: Escape key closes the dialog via document listener
    // biome-ignore lint/a11y/useKeyWithClickEvents: Escape key closes the dialog via document listener
    <div
      className="dialog-backdrop"
      data-testid="dialog-backdrop"
      // Fires only when the backdrop itself is the target, so a click that
      // began inside the panel never closes the dialog.
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div
        ref={panel}
        className="dialog"
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        tabIndex={-1}
      >
        <div className="dialog-header">
          <h2 id={titleId} className="dialog-title heading-section" style={{ margin: 0 }}>
            {title}
          </h2>
          {subtitle && (
            <span className="text-muted" style={{ fontSize: 12 }}>
              {subtitle}
            </span>
          )}
          <button
            type="button"
            className="btn btn-ghost"
            style={{ marginLeft: "auto" }}
            aria-label="Close"
            onClick={onClose}
          >
            <X size={16} />
          </button>
        </div>
        {/* The body scrolls, not the panel: a booking with a long source email
            has to stay reachable on a phone, where the panel is already as tall
            as the viewport allows. */}
        <div className="dialog-content">{children}</div>
      </div>
    </div>,
    document.body,
  );
}
