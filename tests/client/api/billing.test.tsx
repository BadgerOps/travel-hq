import { beforeEach, describe, expect, it, vi } from "vitest";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { BillingProvider, useOpenUpgradeModal } from "../../../src/client/api/billing.js";
import { IdentityProvider } from "../../../src/client/api/identity.js";
import { BillingCard } from "../../../src/client/settings/BillingCard.js";
import {
  UpgradePrompt,
  isFeatureLocked,
  useBilling,
} from "../../../src/client/components/UpgradePrompt.js";
import { entitlementsForPlan, type BillingSummary } from "../../../src/shared/billing.js";

function summaryFor(plan: "free" | "pro", over: Partial<BillingSummary> = {}): BillingSummary {
  return {
    billingEnforced: true,
    checkoutConfigured: true,
    plan,
    status: plan === "pro" ? "active" : "free",
    isOverride: false,
    cancelAtPeriodEnd: false,
    currentPeriodEnd: null,
    hasStripeCustomer: plan === "pro",
    activeTripCount: 1,
    activeTripLimit: plan === "pro" ? null : 1,
    entitlements: entitlementsForPlan(plan),
    ...over,
  };
}

function GatedProbe({ api }: { api: unknown }) {
  const billing = useBilling(api as never);
  const locked = isFeatureLocked(billing, "email_import");
  return <div data-testid="probe-state">{locked ? "locked" : "unlocked"}</div>;
}

function FakeUpgradeModal({ onClose }: { onClose: () => void }) {
  return (
    <div data-testid="fake-upgrade-modal">
      <button type="button" onClick={onClose}>
        Done
      </button>
    </div>
  );
}

function UpgradeModalTrigger() {
  const openUpgradeModal = useOpenUpgradeModal();
  return (
    <button type="button" onClick={() => openUpgradeModal("email_import")}>
      Open upgrade
    </button>
  );
}

beforeEach(() => {
  window.history.replaceState(null, "", "/trips");
});

describe("BillingProvider return polling and ?upgrade=1 deep-linking", () => {
  it("polls api.billing.get() on ?billing=success until plan becomes pro and unlocks gated controls", async () => {
    window.history.replaceState(null, "", "/trips?billing=success");
    const getBilling = vi
      .fn<() => Promise<BillingSummary>>()
      .mockResolvedValueOnce(summaryFor("free"))
      .mockResolvedValueOnce(summaryFor("free"))
      .mockResolvedValueOnce(summaryFor("pro"));
    const api = {
      me: vi.fn(async () => ({
        userId: "u1",
        email: "o@example.com",
        householdId: "hh-1",
        role: "owner",
      })),
      billing: { get: getBilling },
    };

    render(
      <IdentityProvider api={api as never}>
        <BillingProvider api={api as never} pollIntervalMs={15} pollTimeoutMs={500}>
          <GatedProbe api={api} />
        </BillingProvider>
      </IdentityProvider>,
    );

    expect(await screen.findByTestId("billing-return-banner")).toHaveTextContent(
      /Activating Family Pro/,
    );
    await waitFor(() => {
      expect(screen.getByTestId("probe-state")).toHaveTextContent("unlocked");
      expect(screen.getByTestId("billing-return-banner")).toHaveTextContent(
        /You're on Family Pro! Everything is unlocked/,
      );
    });
    expect(getBilling).toHaveBeenCalledTimes(3);
    expect(window.location.search).toBe("");
  });

  it("stops polling after the timeout and offers a manual Refresh status fallback", async () => {
    window.history.replaceState(null, "", "/import?billing=success");
    const getBilling = vi.fn<() => Promise<BillingSummary>>().mockResolvedValue(summaryFor("free"));
    const api = {
      me: vi.fn(async () => ({
        userId: "u1",
        email: "o@example.com",
        householdId: "hh-1",
        role: "owner",
      })),
      billing: { get: getBilling },
    };

    render(
      <IdentityProvider api={api as never}>
        <BillingProvider api={api as never} pollIntervalMs={10} pollTimeoutMs={30}>
          <GatedProbe api={api} />
        </BillingProvider>
      </IdentityProvider>,
    );

    const refreshBtn = await screen.findByRole("button", { name: /Refresh status/ });
    expect(screen.getByTestId("probe-state")).toHaveTextContent("locked");

    getBilling.mockResolvedValueOnce(summaryFor("pro"));
    await userEvent.click(refreshBtn);
    await waitFor(() => {
      expect(screen.getByTestId("probe-state")).toHaveTextContent("unlocked");
      expect(screen.getByTestId("billing-return-banner")).toHaveTextContent(
        /You're on Family Pro! Everything is unlocked/,
      );
    });
  });

  it("auto-opens UpgradeModal once for signed-in owners arriving with ?upgrade=1", async () => {
    window.history.replaceState(null, "", "/settings?upgrade=1#billing");
    const api = {
      me: vi.fn(async () => ({
        userId: "u1",
        email: "o@example.com",
        householdId: "hh-1",
        role: "owner",
      })),
      billing: { get: vi.fn(async () => summaryFor("free")) },
    };

    render(
      <IdentityProvider api={api as never}>
        <BillingProvider api={api as never}>
          <div>Settings body</div>
        </BillingProvider>
      </IdentityProvider>,
    );

    expect(await screen.findByTestId("upgrade-modal")).toBeInTheDocument();
    expect(window.location.search).toBe("");
    expect(window.location.hash).toBe("#billing");
  });

  it("keeps UpgradePrompt silent when billingEnforced is false", async () => {
    const api = {
      me: vi.fn(async () => ({
        userId: "u1",
        email: "o@example.com",
        householdId: "hh-1",
        role: "owner",
      })),
      billing: { get: vi.fn(async () => summaryFor("pro", { billingEnforced: false })) },
    };

    render(
      <IdentityProvider api={api as never}>
        <BillingProvider api={api as never}>
          <UpgradePrompt title="Should stay hidden" description="Self-hosted deployment." />
        </BillingProvider>
      </IdentityProvider>,
    );

    await waitFor(() => {
      expect(screen.queryByTestId("upgrade-prompt")).not.toBeInTheDocument();
    });
  });

  it("preserves ?upgrade=1 intent for BillingCard early-access notice when billingEnforced is false", async () => {
    window.history.replaceState(null, "", "/settings?upgrade=1#billing");
    const api = {
      me: vi.fn(async () => ({
        userId: "u1",
        email: "o@example.com",
        householdId: "hh-1",
        role: "owner",
      })),
      billing: { get: vi.fn(async () => summaryFor("pro", { billingEnforced: false })) },
    };

    render(
      <IdentityProvider api={api as never}>
        <BillingProvider api={api as never}>
          <BillingCard api={api as never} />
        </BillingProvider>
      </IdentityProvider>,
    );

    expect(await screen.findByTestId("billing-early-access-card")).toBeInTheDocument();
    expect(screen.queryByTestId("upgrade-modal")).not.toBeInTheDocument();
    expect(window.location.search).toBe("");
    expect(window.location.hash).toBe("#billing");
  });

  it("lets the user dismiss or retry UpgradeModal in place when its chunk fails to load", async () => {
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
    const api = {
      me: vi.fn(async () => ({
        userId: "u1",
        email: "o@example.com",
        householdId: "hh-1",
        role: "owner",
      })),
      billing: { get: vi.fn(async () => summaryFor("free")) },
    };

    const loadUpgradeModal = vi
      .fn()
      .mockRejectedValueOnce(new Error("Offline chunk failure"))
      .mockRejectedValueOnce(new Error("Still offline"))
      .mockResolvedValue({ default: FakeUpgradeModal });

    try {
      render(
        <IdentityProvider api={api as never}>
          <BillingProvider api={api as never} loadUpgradeModal={loadUpgradeModal as never}>
            <UpgradeModalTrigger />
          </BillingProvider>
        </IdentityProvider>,
      );

      // First open fails -> alert overlay with Close + Try again.
      await userEvent.click(screen.getByRole("button", { name: "Open upgrade" }));
      expect(await screen.findByRole("alert")).toHaveTextContent(/couldn't load/i);

      // Dismissing closes the modal instead of leaving it stuck open.
      await userEvent.click(screen.getByRole("button", { name: "Close" }));
      expect(screen.queryByRole("alert")).not.toBeInTheDocument();

      // Reopening retries the failed chunk (fails a second time), then Try again succeeds in place.
      await userEvent.click(screen.getByRole("button", { name: "Open upgrade" }));
      expect(await screen.findByRole("alert")).toHaveTextContent(/couldn't load/i);

      await userEvent.click(screen.getByRole("button", { name: "Try again" }));
      expect(await screen.findByTestId("fake-upgrade-modal")).toBeInTheDocument();
      expect(loadUpgradeModal).toHaveBeenCalledTimes(3);
    } finally {
      consoleError.mockRestore();
    }
  });

  it("prefetches UpgradeModal while idle for free-plan households with billing enforced", async () => {
    const idleCallbacks: Array<() => void> = [];
    const origRequestIdle = window.requestIdleCallback;
    const origCancelIdle = window.cancelIdleCallback;
    window.requestIdleCallback = vi.fn((cb: IdleRequestCallback) => {
      idleCallbacks.push(() => cb({ didTimeout: false, timeRemaining: () => 50 }));
      return idleCallbacks.length;
    }) as typeof window.requestIdleCallback;
    window.cancelIdleCallback = vi.fn();

    const api = {
      me: vi.fn(async () => ({
        userId: "u1",
        email: "o@example.com",
        householdId: "hh-1",
        role: "owner",
      })),
      billing: { get: vi.fn(async () => summaryFor("free")) },
    };
    const loadUpgradeModal = vi.fn(async () => ({
      default: () => null,
    }));

    try {
      const { unmount } = render(
        <IdentityProvider api={api as never}>
          <BillingProvider api={api as never} loadUpgradeModal={loadUpgradeModal as never}>
            <div>Body</div>
          </BillingProvider>
        </IdentityProvider>,
      );

      await waitFor(() => {
        expect(idleCallbacks).toHaveLength(1);
      });
      expect(loadUpgradeModal).not.toHaveBeenCalled();

      idleCallbacks[0]!();
      expect(loadUpgradeModal).toHaveBeenCalledTimes(1);
      unmount();
      expect(window.cancelIdleCallback).toHaveBeenCalledWith(1);
    } finally {
      window.requestIdleCallback = origRequestIdle;
      window.cancelIdleCallback = origCancelIdle;
    }
  });
});
