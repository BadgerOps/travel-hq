import { useEffect, useId, useRef } from "react";
import type { ReactNode, RefObject } from "react";
import { X } from "@phosphor-icons/react";

/**
 * Restore focus after a modal unmounts without stranding keyboard users on a
 * detached node or `document.body`. Prefers the original connected trigger,
 * then an explicit surviving fallback ref, then the `<main>` landmark.
 */
export function restoreDialogFocus(
  primary: HTMLElement | null,
  fallback?: RefObject<HTMLElement | null>,
): void {
  if (primary?.isConnected && primary !== document.body) {
    primary.focus();
    return;
  }
  const fallbackEl = fallback?.current ?? null;
  if (fallbackEl?.isConnected) {
    fallbackEl.focus();
    return;
  }
  const main = document.querySelector<HTMLElement>("main[tabindex='-1'], main");
  if (main?.isConnected) {
    main.focus();
  }
}

/**
 * Shared modal shell backed by the native HTML `<dialog>` element opened via
 * `showModal()`. The browser top layer provides native modal semantics,
 * background inertness, and Tab/Shift+Tab focus containment (including
 * `<details><summary>` disclosures), while React owns open/close state via the
 * `cancel` event, backdrop click, explicit close button, and connected-DOM
 * focus restoration on unmount.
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
      className="dialog"
      aria-labelledby={titleId}
      tabIndex={-1}
      // Fires only when the `<dialog>` element itself (the `::backdrop` area)
      // is the target; clicks inside `.dialog-panel` never close the dialog.
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div className="dialog-panel">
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
    </dialog>
  );
}
