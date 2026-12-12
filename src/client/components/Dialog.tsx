import { useEffect, useId, useRef } from "react";
import type { ReactNode, RefObject } from "react";
import { X } from "@phosphor-icons/react";

const FOCUSABLE =
  'a[href],button:not([disabled]),input:not([disabled]),select:not([disabled]),textarea:not([disabled]),[tabindex]:not([tabindex="-1"])';

/**
 * Reusable modal shell supplying Escape-to-close, backdrop-click-to-close,
 * ARIA dialog semantics, initial focus inside the panel, a Tab focus-trap,
 * body scroll lock, and focus restoration on unmount.
 */
export function DialogShell({
  labelledBy,
  onClose,
  children,
  restoreFocusTo,
  backdropClassName = "dialog-backdrop",
  backdropTestId = "dialog-backdrop",
  panelClassName = "dialog",
  panelTestId,
}: {
  labelledBy: string;
  onClose: () => void;
  children: ReactNode;
  /**
   * The control that opened the dialog. Focus returns here on unmount. Defaults
   * to whatever was focused at open time, which is almost always the trigger.
   */
  restoreFocusTo?: RefObject<HTMLElement | null>;
  backdropClassName?: string;
  backdropTestId?: string;
  panelClassName?: string;
  panelTestId?: string;
}) {
  const panel = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        onClose();
        return;
      }
      if (e.key !== "Tab" || !panel.current) return;
      // Keep Tab and Shift+Tab cycling within the panel. Without this, tabbing
      // past the last control lands on the page behind the modal, which is
      // exactly what aria-modal promises does not happen.
      const items = panel.current.querySelectorAll<HTMLElement>(FOCUSABLE);
      if (items.length === 0) return;
      const first = items[0]!;
      const last = items[items.length - 1]!;
      const active = document.activeElement;
      if (e.shiftKey && active === first) {
        e.preventDefault();
        last.focus();
      } else if (!e.shiftKey && active === last) {
        e.preventDefault();
        first.focus();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

  useEffect(() => {
    // Freeze the page behind the modal. Without this a touch drag that starts
    // on the backdrop scrolls the list underneath, which on a phone reads as
    // "the popup moved" — and leaves the page somewhere else on close. Saving
    // the previous value rather than clearing keeps nested dialogs honest.
    const previousOverflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    return () => {
      document.body.style.overflow = previousOverflow;
    };
  }, []);

  // biome-ignore lint/correctness/useExhaustiveDependencies: intentionally captures focus at mount and restores at unmount
  useEffect(() => {
    // Remember whatever had focus when the dialog opened, so it can be
    // restored on close. Prefer an explicit trigger ref if given.
    const previouslyFocused = (restoreFocusTo?.current ??
      document.activeElement) as HTMLElement | null;
    // Focus the panel itself rather than hunting for the first input: the
    // three forms have different first fields, and `tabIndex={-1}` makes the
    // panel focusable without putting it in the tab order.
    panel.current?.focus();
    return () => {
      previouslyFocused?.focus?.();
    };
  }, []);

  return (
    // biome-ignore lint/a11y/noStaticElementInteractions: Escape key closes the dialog via document listener
    // biome-ignore lint/a11y/useKeyWithClickEvents: Escape key closes the dialog via document listener
    <div
      className={backdropClassName}
      data-testid={backdropTestId}
      // Fires only when the backdrop itself is the target, so a click that
      // began inside the panel never closes the dialog.
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div
        ref={panel}
        className={panelClassName}
        role="dialog"
        aria-modal="true"
        aria-labelledby={labelledBy}
        tabIndex={-1}
        data-testid={panelTestId}
      >
        {children}
      </div>
    </div>
  );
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
}) {
  const titleId = useId();

  return (
    <DialogShell labelledBy={titleId} onClose={onClose} restoreFocusTo={restoreFocusTo}>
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
    </DialogShell>
  );
}
