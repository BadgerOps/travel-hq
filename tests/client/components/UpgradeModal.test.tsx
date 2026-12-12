import { describe, it, expect, vi } from "vitest";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { Dialog } from "../../../src/client/components/Dialog.js";
import { UpgradeModal } from "../../../src/client/components/UpgradeModal.js";
import { IdentityProvider } from "../../../src/client/api/identity.js";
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

function ownerIdentityApi() {
  return {
    me: vi.fn(async () => ({
      userId: "u1",
      email: "owner@example.com",
      householdId: "hh-1",
      role: "owner" as const,
    })),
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
  it("renders as a labelled modal dialog with expected classes and test IDs", () => {
    renderUpgradeModal();
    const backdrop = screen.getByTestId("upgrade-modal-backdrop");
    expect(backdrop).toHaveClass("dialog-backdrop", "upgrade-modal-backdrop");

    const dialog = screen.getByRole("dialog");
    expect(dialog).toBe(screen.getByTestId("upgrade-modal"));
    expect(dialog).toHaveClass("upgrade-modal");
    expect(dialog).toHaveAttribute("aria-modal", "true");
    expect(dialog).toHaveAccessibleName("Unlock unlimited active family trips");
  });

  it("closes on Escape", async () => {
    const { onClose } = renderUpgradeModal();
    await userEvent.keyboard("{Escape}");
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("closes on a click of the backdrop", async () => {
    const { onClose } = renderUpgradeModal();
    await userEvent.click(screen.getByTestId("upgrade-modal-backdrop"));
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

  it("wraps Tab and Shift+Tab focus within the modal", async () => {
    const user = userEvent.setup();
    render(
      <IdentityProvider api={ownerIdentityApi() as never}>
        <UpgradeModal feature="unlimited_trips" summary={freeSummary()} onClose={vi.fn()} />
      </IdentityProvider>,
    );

    const closeBtn = screen.getByRole("button", { name: /close modal/i });
    const checkoutBtn = await screen.findByRole("button", {
      name: /continue to checkout/i,
    });
    const notNowBtn = screen.getByRole("button", { name: /not now/i });

    // Forward-tab off the last focusable wraps back to the first focusable inside the modal.
    checkoutBtn.focus();
    await user.tab();
    expect(document.activeElement).toBe(closeBtn);

    // Shift+Tab off the first focusable wraps to the last focusable inside the modal.
    closeBtn.focus();
    await user.tab({ shift: true });
    expect([closeBtn, notNowBtn, checkoutBtn]).toContain(document.activeElement);
    expect(document.activeElement).toBe(checkoutBtn);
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
