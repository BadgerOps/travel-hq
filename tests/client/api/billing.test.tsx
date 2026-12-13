import { beforeEach, describe, expect, it, vi } from "vitest";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { BillingProvider } from "../../../src/client/api/billing.js";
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
});
