import { describe, it, expect, vi } from "vitest";
import { useRef } from "react";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { Dialog, restoreDialogFocus } from "../../../src/client/components/Dialog.js";

function renderDialog(onClose = vi.fn()) {
  render(
    <Dialog title="Add person" subtitle="Badger household" onClose={onClose}>
      <p>body content</p>
    </Dialog>,
  );
  return onClose;
}

describe("Dialog", () => {
  it("renders as a native labelled modal dialog opened via showModal", () => {
    const showModalSpy = vi.spyOn(HTMLDialogElement.prototype, "showModal");
    renderDialog();
    const dialog = screen.getByRole("dialog");
    expect(dialog.tagName).toBe("DIALOG");
    expect(dialog).toHaveAttribute("open");
    expect(dialog).toHaveAccessibleName("Add person");
    expect(showModalSpy).toHaveBeenCalledTimes(1);
    showModalSpy.mockRestore();
  });

  it("renders its children", () => {
    renderDialog();
    expect(screen.getByText("body content")).toBeInTheDocument();
  });

  it("closes through React state when the native cancel event fires (Escape)", () => {
    const onClose = renderDialog();
    const dialog = screen.getByRole("dialog");
    const cancelEvent = new Event("cancel", { cancelable: true });
    dialog.dispatchEvent(cancelEvent);
    expect(cancelEvent.defaultPrevented).toBe(true);
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("closes on a click of the native dialog backdrop area", async () => {
    const onClose = renderDialog();
    await userEvent.click(screen.getByRole("dialog"));
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("does not close on a click inside the dialog panel", async () => {
    // A click that starts on a form control and lands on the panel must not
    // discard a half-filled passport form.
    const onClose = renderDialog();
    await userEvent.click(screen.getByText("body content"));
    expect(onClose).not.toHaveBeenCalled();
  });

  it("closes on the explicit close control", async () => {
    const onClose = renderDialog();
    await userEvent.click(screen.getByRole("button", { name: /close/i }));
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("focuses the dialog container on mount so opening a long dialog does not scroll past top content", () => {
    render(
      <Dialog title="Add person" onClose={vi.fn()}>
        <input aria-label="first" />
        <input aria-label="last" />
      </Dialog>,
    );
    expect(document.activeElement).toBe(screen.getByRole("dialog"));
  });

  it("puts the body in its own scroll container so a tall dialog stays reachable", () => {
    // The panel is capped at the viewport height; if the body were not its own
    // scroll container, everything past the fold would be unreachable on a phone.
    renderDialog();
    const body = screen.getByText("body content").parentElement;
    expect(body).toHaveClass("dialog-content");
    expect(screen.getByRole("dialog")).toContainElement(body);
  });

  it("locks page scroll while open and restores it on close", () => {
    document.body.style.overflow = "auto";
    const { unmount } = render(
      <Dialog title="t" onClose={vi.fn()}>
        <p>body content</p>
      </Dialog>,
    );
    expect(document.body.style.overflow).toBe("hidden");
    unmount();
    expect(document.body.style.overflow).toBe("auto");
  });

  it("restores focus to the connected trigger when it closes", async () => {
    const { rerender } = render(<TriggerHarness open />);
    const trigger = screen.getByRole("button", { name: "open" });
    // While open, focus is inside the dialog, not on the trigger behind it.
    expect(document.activeElement).not.toBe(trigger);
    rerender(<TriggerHarness open={false} />);
    await waitFor(() => expect(document.activeElement).toBe(trigger));
  });

  it("falls back to fallbackFocusTo when the original trigger is detached on close", async () => {
    const { rerender } = render(<DetachedTriggerHarness open showTrigger showFallback />);
    const fallback = screen.getByRole("button", { name: "fallback" });
    rerender(<DetachedTriggerHarness open={false} showTrigger={false} showFallback />);
    await waitFor(() => expect(document.activeElement).toBe(fallback));
  });

  it("falls back to the main landmark when both trigger and fallback are detached on close", async () => {
    const { rerender } = render(<DetachedTriggerHarness open showTrigger showFallback={false} />);
    const main = screen.getByRole("main");
    rerender(<DetachedTriggerHarness open={false} showTrigger={false} showFallback={false} />);
    await waitFor(() => expect(document.activeElement).toBe(main));
  });
});

describe("restoreDialogFocus", () => {
  function setup() {
    document.body.innerHTML = `
      <main tabindex="-1">
        <button id="trigger">trigger</button>
        <button id="fallback">fallback</button>
      </main>`;
    const get = (id: string) => document.getElementById(id) as HTMLElement;
    return {
      trigger: get("trigger"),
      fallback: get("fallback"),
      main: document.querySelector("main") as HTMLElement,
    };
  }

  it("skips a disabled trigger and focuses the fallback", () => {
    const { trigger, fallback } = setup();
    trigger.setAttribute("disabled", "");
    restoreDialogFocus(trigger, { current: fallback });
    expect(document.activeElement).toBe(fallback);
  });

  it("skips hidden and inert targets and lands on <main>", () => {
    const { trigger, fallback, main } = setup();
    trigger.hidden = true;
    fallback.setAttribute("inert", "");
    restoreDialogFocus(trigger, { current: fallback });
    expect(document.activeElement).toBe(main);
  });

  it("never restores focus to document.body", () => {
    const { main } = setup();
    restoreDialogFocus(document.body);
    expect(document.activeElement).toBe(main);
  });
});

function TriggerHarness({ open }: { open: boolean }) {
  const triggerRef = useRef<HTMLButtonElement>(null);
  return (
    <>
      <button type="button" ref={triggerRef}>
        open
      </button>
      {open && (
        <Dialog title="t" onClose={() => {}} restoreFocusTo={triggerRef}>
          <input aria-label="field" />
        </Dialog>
      )}
    </>
  );
}

function DetachedTriggerHarness({
  open,
  showTrigger,
  showFallback,
}: {
  open: boolean;
  showTrigger: boolean;
  showFallback: boolean;
}) {
  const triggerRef = useRef<HTMLButtonElement>(null);
  const fallbackRef = useRef<HTMLButtonElement>(null);
  return (
    <main tabIndex={-1}>
      {showTrigger && (
        <button type="button" ref={triggerRef}>
          delete row
        </button>
      )}
      {showFallback && (
        <button type="button" ref={fallbackRef}>
          fallback
        </button>
      )}
      {open && (
        <Dialog
          title="Confirm delete"
          onClose={() => {}}
          restoreFocusTo={triggerRef}
          fallbackFocusTo={showFallback ? fallbackRef : undefined}
        >
          <p>Are you sure?</p>
        </Dialog>
      )}
    </main>
  );
}
