import { describe, it, expect, vi } from "vitest";
import { useRef, useState } from "react";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import {
  Dialog,
  getFocusableElements,
  useModalDialog,
} from "../../../src/client/components/Dialog.js";
import { UpgradeModal } from "../../../src/client/components/UpgradeModal.js";

function renderDialog(onClose = vi.fn()) {
  render(
    <Dialog title="Add person" subtitle="Badger household" onClose={onClose}>
      <p>body content</p>
    </Dialog>,
  );
  return onClose;
}

describe("Dialog", () => {
  it("renders as a labelled modal dialog", () => {
    renderDialog();
    const dialog = screen.getByRole("dialog");
    expect(dialog).toHaveAttribute("aria-modal", "true");
    expect(dialog).toHaveAccessibleName("Add person");
  });

  it("renders its children", () => {
    renderDialog();
    expect(screen.getByText("body content")).toBeInTheDocument();
  });

  it("closes on Escape", async () => {
    const onClose = renderDialog();
    await userEvent.keyboard("{Escape}");
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("closes on a click of the backdrop", async () => {
    const onClose = renderDialog();
    await userEvent.click(screen.getByTestId("dialog-backdrop"));
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("does not close on a click inside the dialog", async () => {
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

  it("wraps Tab focus at the end of the dialog back to the start", async () => {
    const user = userEvent.setup();
    render(
      <Dialog title="Add person" onClose={vi.fn()}>
        <input aria-label="first" />
        <input aria-label="last" />
      </Dialog>,
    );
    const first = screen.getByLabelText("first");
    const last = screen.getByLabelText("last");
    const close = screen.getByRole("button", { name: /close/i });

    // Forward-tab off the last focusable wraps back inside the modal, never to body.
    last.focus();
    await user.tab();
    expect([first, last, close]).toContain(document.activeElement);

    // Shift+Tab off the first focusable wraps to the end, not out of the modal.
    first.focus();
    await user.tab({ shift: true });
    expect([first, last, close]).toContain(document.activeElement);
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

  it("restores focus to the trigger when it closes", async () => {
    const { rerender } = render(<TriggerHarness open />);
    const trigger = screen.getByRole("button", { name: "open" });
    // While open, focus is inside the dialog, not on the trigger behind it.
    expect(document.activeElement).not.toBe(trigger);
    rerender(<TriggerHarness open={false} />);
    await waitFor(() => expect(document.activeElement).toBe(trigger));
  });

  it("traps initial Shift+Tab from the dialog panel to the last focusable control", async () => {
    const user = userEvent.setup();
    render(
      <>
        <button type="button">Background control</button>
        <Dialog title="Trap test" onClose={vi.fn()}>
          <input aria-label="first" />
          <button type="button">Save</button>
        </Dialog>
      </>,
    );
    const dialog = screen.getByRole("dialog");
    const saveBtn = screen.getByRole("button", { name: "Save" });
    expect(document.activeElement).toBe(dialog);

    // Pressing Shift+Tab immediately after mount moves focus to the last focusable item.
    await user.tab({ shift: true });
    expect(document.activeElement).toBe(saveBtn);
  });

  it("traps initial Tab from the dialog panel or outside the panel to the first focusable control", async () => {
    const user = userEvent.setup();
    render(
      <>
        <button type="button">Background control</button>
        <Dialog title="Trap test" onClose={vi.fn()}>
          <input aria-label="first" />
          <button type="button">Save</button>
        </Dialog>
      </>,
    );
    const dialog = screen.getByRole("dialog");
    const closeBtn = screen.getByRole("button", { name: /close/i });
    expect(document.activeElement).toBe(dialog);

    await user.tab();
    expect(document.activeElement).toBe(closeBtn);

    // If focus somehow escapes outside the panel, forward Tab pulls it back to first.
    screen.getByRole("button", { name: "Background control" }).focus();
    await user.tab();
    expect(document.activeElement).toBe(closeBtn);
  });

  it("keeps focus on the panel when a modal has no focusable children", async () => {
    const user = userEvent.setup();
    render(
      <>
        <button type="button">Outside</button>
        <EmptyPanelModal />
      </>,
    );
    const dialog = screen.getByRole("dialog");
    expect(document.activeElement).toBe(dialog);

    await user.tab();
    expect(document.activeElement).toBe(dialog);
    await user.tab({ shift: true });
    expect(document.activeElement).toBe(dialog);
  });

  it("includes native <details><summary> and contenteditable while filtering hidden, inert, disabled, and closed-details controls", () => {
    render(
      <Dialog title="Disclosure test" onClose={vi.fn()}>
        <button type="button">Visible action</button>
        <button type="button" disabled>
          Disabled action
        </button>
        <button type="button" hidden>
          Hidden action
        </button>
        <div inert>
          <button type="button">Inert action</button>
        </div>
        <div contentEditable suppressContentEditableWarning>
          Editable note
        </div>
        <div contentEditable="false">Non-editable note</div>
        <details data-testid="closed-details">
          <summary>Calendar artifact</summary>
          <button type="button">Inside closed details</button>
        </details>
      </Dialog>,
    );

    const dialog = screen.getByRole("dialog");
    const closeBtn = screen.getByRole("button", { name: "Close" });
    const visibleBtn = screen.getByRole("button", { name: "Visible action" });
    const editable = screen.getByText("Editable note");
    const summary = screen.getByText("Calendar artifact");
    const closedDetails = screen.getByTestId("closed-details") as HTMLDetailsElement;
    const innerBtn = screen.getByRole("button", { name: "Inside closed details" });

    expect(getFocusableElements(dialog)).toEqual([closeBtn, visibleBtn, editable, summary]);

    // Opening <details> exposes controls inside its body to the focus trap.
    closedDetails.open = true;
    expect(getFocusableElements(dialog)).toEqual([
      closeBtn,
      visibleBtn,
      editable,
      summary,
      innerBtn,
    ]);
  });

  it("wraps Tab off the last <summary> disclosure back to the first control", () => {
    render(
      <Dialog title="Summary wrap test" onClose={vi.fn()}>
        <details>
          <summary tabIndex={0}>Message text</summary>
          <p>Body</p>
        </details>
      </Dialog>,
    );
    const closeBtn = screen.getByRole("button", { name: /close/i });
    const summary = screen.getByText("Message text");

    summary.focus();
    expect(document.activeElement).toBe(summary);
    fireEvent.keyDown(window, { key: "Tab" });
    expect(document.activeElement).toBe(closeBtn);
  });

  it("portals outside #root and ref-counts inert and aria-hidden on #root across nested dialogs", () => {
    const root = document.createElement("div");
    root.id = "root";
    document.body.appendChild(root);

    try {
      const { rerender, unmount } = render(<NestedHarness firstOpen secondOpen={false} />, {
        container: root,
      });

      const dialog = screen.getByRole("dialog", { name: "First" });
      expect(root.contains(dialog)).toBe(false);
      expect(document.body.contains(dialog)).toBe(true);
      expect(root).toHaveAttribute("inert");
      expect(root).toHaveAttribute("aria-hidden", "true");

      // Opening a second modal keeps #root inert.
      rerender(<NestedHarness firstOpen secondOpen />);
      expect(root).toHaveAttribute("inert");
      expect(root).toHaveAttribute("aria-hidden", "true");

      // Closing the second modal while the first remains open keeps #root inert.
      rerender(<NestedHarness firstOpen secondOpen={false} />);
      expect(root).toHaveAttribute("inert");
      expect(root).toHaveAttribute("aria-hidden", "true");

      // Closing the final modal removes both attributes from #root.
      rerender(<NestedHarness firstOpen={false} secondOpen={false} />);
      expect(root).not.toHaveAttribute("inert");
      expect(root).not.toHaveAttribute("aria-hidden");

      unmount();
    } finally {
      root.remove();
    }
  });

  it("restores focus to fallbackFocusTo when the trigger detaches before unmount", async () => {
    render(<FallbackHarness />);
    const deleteBtn = screen.getByRole("button", { name: "Delete row" });
    deleteBtn.focus();
    await userEvent.click(deleteBtn);
    await userEvent.click(screen.getByRole("button", { name: "Confirm" }));

    await waitFor(() =>
      expect(document.activeElement).toBe(screen.getByRole("button", { name: "Add item" })),
    );
  });

  it("falls back to <main> when the trigger detaches and no fallbackFocusTo is provided", async () => {
    render(<MainFallbackHarness />);
    const main = screen.getByRole("main");
    const leaveBtn = screen.getByRole("button", { name: "Leave trip" });
    leaveBtn.focus();
    await userEvent.click(leaveBtn);
    await userEvent.click(screen.getByRole("button", { name: "Yes, leave" }));

    await waitFor(() => expect(document.activeElement).toBe(main));
  });

  it("portals UpgradeModal, isolates #root, and traps initial Shift+Tab", async () => {
    const root = document.createElement("div");
    root.id = "root";
    document.body.appendChild(root);

    try {
      const user = userEvent.setup();
      const { unmount } = render(
        <UpgradeModal feature="unlimited_trips" summary={null} onClose={vi.fn()} />,
        { container: root },
      );

      const modal = screen.getByTestId("upgrade-modal");
      expect(root.contains(modal)).toBe(false);
      expect(root).toHaveAttribute("inert");
      expect(root).toHaveAttribute("aria-hidden", "true");
      expect(document.activeElement).toBe(modal);

      await user.tab({ shift: true });
      expect(document.activeElement).toBe(screen.getByRole("button", { name: "Close" }));

      unmount();
      expect(root).not.toHaveAttribute("inert");
      expect(root).not.toHaveAttribute("aria-hidden");
    } finally {
      root.remove();
    }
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

function EmptyPanelModal() {
  const panelRef = useRef<HTMLDivElement>(null);
  useModalDialog({ panelRef, onClose: vi.fn() });
  return (
    <div ref={panelRef} role="dialog" aria-modal="true" tabIndex={-1}>
      <p>Static content only</p>
    </div>
  );
}

function NestedHarness({ firstOpen, secondOpen }: { firstOpen: boolean; secondOpen: boolean }) {
  return (
    <div>
      <button type="button">Page button</button>
      {firstOpen && (
        <Dialog title="First" onClose={vi.fn()}>
          <p>First body</p>
        </Dialog>
      )}
      {secondOpen && (
        <Dialog title="Second" onClose={vi.fn()}>
          <p>Second body</p>
        </Dialog>
      )}
    </div>
  );
}

function FallbackHarness() {
  const [showTrigger, setShowTrigger] = useState(true);
  const [open, setOpen] = useState(false);
  const fallbackRef = useRef<HTMLButtonElement>(null);
  return (
    <main tabIndex={-1}>
      <button type="button" ref={fallbackRef}>
        Add item
      </button>
      {showTrigger && (
        <button type="button" onClick={() => setOpen(true)}>
          Delete row
        </button>
      )}
      {open && (
        <Dialog title="Confirm delete" onClose={() => setOpen(false)} fallbackFocusTo={fallbackRef}>
          <button
            type="button"
            onClick={() => {
              setShowTrigger(false);
              setOpen(false);
            }}
          >
            Confirm
          </button>
        </Dialog>
      )}
    </main>
  );
}

function MainFallbackHarness() {
  const [showTrigger, setShowTrigger] = useState(true);
  const [open, setOpen] = useState(false);
  return (
    <main id="main-content" tabIndex={-1}>
      {showTrigger && (
        <button type="button" onClick={() => setOpen(true)}>
          Leave trip
        </button>
      )}
      {open && (
        <Dialog title="Leave trip?" onClose={() => setOpen(false)}>
          <button
            type="button"
            onClick={() => {
              setShowTrigger(false);
              setOpen(false);
            }}
          >
            Yes, leave
          </button>
        </Dialog>
      )}
    </main>
  );
}
