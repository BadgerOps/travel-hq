import { useEffect, useId, useRef } from "react";
import type { ReactNode, RefObject } from "react";
import { X } from "@phosphor-icons/react";

/**
 * Whether focus can meaningfully return to `el`: it must still be in the
 * document and able to take focus. A disabled button, a `hidden` subtree, or
 * an `inert` region would silently drop focus onto `document.body`.
 */
function canRestoreFocus(el: HTMLElement | null | undefined): el is HTMLElement {
  if (!el?.isConnected) return false;
  if (el === document.body || el === document.documentElement) return false;
  if (el.hasAttribute("disabled") || el.matches(":disabled")) return false;
  if (el.closest("[hidden]") !== null || el.closest("[inert]") !== null) return false;
  return true;
}

/**
 * Restore focus after a modal unmounts without stranding keyboard users on a
 * detached, disabled, hidden or inert node or on `document.body`. Prefers the
 * original trigger, then an explicit surviving fallback ref, then the `<main>`
 * landmark.
 */
export function restoreDialogFocus(
  primary: HTMLElement | null,
  fallback?: RefObject<HTMLElement | null>,
): void {
  if (canRestoreFocus(primary)) {
    primary.focus();
    return;
  }
  const fallbackEl = fallback?.current ?? null;
  if (canRestoreFocus(fallbackEl)) {
    fallbackEl.focus();
    return;
  }
  const main = document.querySelector<HTMLElement>("main[tabindex='-1'], main");
  if (main?.isConnected && main.closest("[inert]") === null) {
    main.focus();
  }
}

/**
 * Reusable modal shell backed by the native HTML `<dialog>` element opened via
 * `showModal()`. The browser top layer provides native modal semantics,
 * background inertness, and Tab/Shift+Tab focus containment (including
 * `<details><summary>` disclosures), while React owns open/close state via the
 * `cancel` event, backdrop click, and connected-DOM focus restoration on
 * unmount. It also locks body scroll while open.
 */
export function DialogShell({
  labelledBy,
  onClose,
  children,
  restoreFocusTo,
  fallbackFocusTo,
  className = "dialog",
  panelClassName = "dialog-panel",
  testId,
}: {
  labelledBy: string;
  onClose: () => void;
  children: ReactNode;
  /**
   * The control that opened the dialog. Focus returns here on unmount if it is
   * still connected to the DOM. Defaults to whatever was focused at open time.
   */
  restoreFocusTo?: RefObject<HTMLElement | null>;
  /**
   * Surviving control to focus on unmount when the primary trigger has been
   * removed (for example after a destructive delete). Falls back to `<main>`.
   */
  fallbackFocusTo?: RefObject<HTMLElement | null>;
  /** Class on the `<dialog>` element (its `::backdrop` is styled from it). */
  className?: string;
  /** Class on the inner panel that holds the content. */
  panelClassName?: string;
  testId?: string;
}) {
  const dialogRef = useRef<HTMLDialogElement>(null);

  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;
    // Intercept native Escape dismissal so React state stays the single source
    // of truth for whether the modal is mounted.
    const handleCancel = (event: Event) => {
      event.preventDefault();
      onClose();
    };
    dialog.addEventListener("cancel", handleCancel);
    return () => {
      dialog.removeEventListener("cancel", handleCancel);
    };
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

  // biome-ignore lint/correctness/useExhaustiveDependencies: intentionally opens the native dialog and captures focus at mount, then closes and restores focus at unmount
  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;
    // Capture the trigger before showModal() moves focus into the top layer.
    const previouslyFocused = (restoreFocusTo?.current ??
      document.activeElement) as HTMLElement | null;
    if (!dialog.open) {
      dialog.showModal();
    }
    // Focus the dialog container itself (`tabIndex={-1}`) so opening a long
    // dialog does not auto-scroll down to the first focusable control.
    dialog.focus();
    return () => {
      if (dialog.open) {
        dialog.close();
      }
      restoreDialogFocus(previouslyFocused, fallbackFocusTo);
    };
  }, []);

  return (
    // biome-ignore lint/a11y/useKeyWithClickEvents: Escape key closes the dialog via the native cancel event listener
    <dialog
      ref={dialogRef}
      className={className}
      aria-labelledby={labelledBy}
      tabIndex={-1}
      data-testid={testId}
      // Fires only when the `<dialog>` element itself (the `::backdrop` area)
      // is the target; clicks inside the panel never close the dialog.
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div className={panelClassName}>{children}</div>
    </dialog>
  );
}

/**
 * One modal shell for all the forms in the app. The token sheet provides
 * `dialog.dialog`, `.dialog-panel`, `.dialog-title`, and `.dialog-actions`;
 * `DialogShell` supplies the behaviour those classes imply — Escape to close,
 * backdrop-click to close, an accessible name, initial focus inside the
 * dialog, native focus containment, and focus restored to the trigger on
 * close so a keyboard user is not dumped at the top of the document.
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
   * The control that opened the dialog. Focus returns here on unmount if it is
   * still connected to the DOM. Defaults to whatever was focused at open time.
   */
  restoreFocusTo?: RefObject<HTMLElement | null>;
  /**
   * Surviving control to focus on unmount when the primary trigger has been
   * removed (for example after a destructive delete). Falls back to `<main>`.
   */
  fallbackFocusTo?: RefObject<HTMLElement | null>;
}) {
  const titleId = useId();

  return (
    <DialogShell
      labelledBy={titleId}
      onClose={onClose}
      restoreFocusTo={restoreFocusTo}
      fallbackFocusTo={fallbackFocusTo}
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
    </DialogShell>
  );
}
