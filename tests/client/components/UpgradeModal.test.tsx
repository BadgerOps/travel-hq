import { describe, it, expect, vi } from "vitest";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { Dialog } from "../../../src/client/components/Dialog.js";
import { UpgradeModal } from "../../../src/client/components/UpgradeModal.js";
import { entitlementsForPlan, type BillingSummary } from "../../../src/shared/billing.js";

function freeSummary(over: Partial<BillingSummary> = {}): BillingSummary {
  return {
    billingEnforced: true,
    checkoutConfigured: true,
    plan: "free",
    status: "free",
    isOverride: false,
    cancelAtPeriodEnd: false,
    currentPeriodEnd: null,
    hasStripeCustomer: false,
    activeTripCount: 1,
    activeTripLimit: 1,
    entitlements: entitlementsForPlan("free"),
    ...over,
  };
}

function renderUpgradeModal(onClose = vi.fn()) {
  const result = render(
    <UpgradeModal feature="unlimited_trips" summary={freeSummary()} onClose={onClose} />,
  );
  return { onClose, ...result };
}

function TriggerHarness({ open }: { open: boolean }) {
  return (
    <>
      <button type="button">open upgrade</button>
      {open && (
        <UpgradeModal feature="unlimited_trips" summary={freeSummary()} onClose={() => {}} />
      )}
    </>
  );
}

describe("UpgradeModal", () => {
  it("renders as a native labelled modal dialog with expected classes and test IDs", () => {
    renderUpgradeModal();
    const dialog = screen.getByRole("dialog");
    expect(dialog.tagName).toBe("DIALOG");
    expect(dialog).toHaveAttribute("open");
    expect(dialog).toBe(screen.getByTestId("upgrade-modal"));
    expect(dialog).toHaveClass("upgrade-modal");
    expect(dialog).toHaveAccessibleName("Unlock unlimited active family trips");
  });

  it("closes through React state when the native cancel event fires (Escape)", () => {
    const { onClose } = renderUpgradeModal();
    const cancelEvent = new Event("cancel", { cancelable: true });
    screen.getByRole("dialog").dispatchEvent(cancelEvent);
    expect(cancelEvent.defaultPrevented).toBe(true);
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("closes on a click of the backdrop", async () => {
    const { onClose } = renderUpgradeModal();
    await userEvent.click(screen.getByRole("dialog"));
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("does not close on a click inside the modal", async () => {
    const { onClose } = renderUpgradeModal();
    await userEvent.click(screen.getByText("Unlock unlimited active family trips"));
    expect(onClose).not.toHaveBeenCalled();
  });

  it("closes on the explicit close control", async () => {
    const { onClose } = renderUpgradeModal();
    await userEvent.click(screen.getByRole("button", { name: /close modal/i }));
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("opens via showModal and focuses the dialog so native focus containment applies", () => {
    const showModalSpy = vi.spyOn(HTMLDialogElement.prototype, "showModal");
    renderUpgradeModal();
    expect(showModalSpy).toHaveBeenCalledTimes(1);
    expect(document.activeElement).toBe(screen.getByRole("dialog"));
    showModalSpy.mockRestore();
  });

  it("locks page scroll while open and restores it on unmount", () => {
    document.body.style.overflow = "auto";
    const { unmount } = renderUpgradeModal();
    expect(document.body.style.overflow).toBe("hidden");
    unmount();
    expect(document.body.style.overflow).toBe("auto");
  });

  it("preserves body scroll lock when opened over another Dialog", () => {
    document.body.style.overflow = "auto";
    const { unmount: unmountDialog } = render(
      <Dialog title="New trip" onClose={vi.fn()}>
        <p>Trip form</p>
      </Dialog>,
    );
    expect(document.body.style.overflow).toBe("hidden");

    const { unmount: unmountUpgrade } = renderUpgradeModal();
    expect(document.body.style.overflow).toBe("hidden");

    unmountUpgrade();
    expect(document.body.style.overflow).toBe("hidden");

    unmountDialog();
    expect(document.body.style.overflow).toBe("auto");
  });

  it("restores focus to the previously focused element on unmount", async () => {
    const { rerender } = render(<TriggerHarness open={false} />);
    const trigger = screen.getByRole("button", { name: "open upgrade" });
    trigger.focus();
    expect(document.activeElement).toBe(trigger);

    rerender(<TriggerHarness open />);
    expect(document.activeElement).not.toBe(trigger);

    rerender(<TriggerHarness open={false} />);
    await waitFor(() => expect(document.activeElement).toBe(trigger));
  });
});
