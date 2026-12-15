import { beforeEach, describe, expect, it, vi } from "vitest";
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { BillingCard } from "../../../src/client/settings/BillingCard.js";
import { IdentityProvider } from "../../../src/client/api/identity.js";
import { entitlementsForPlan, type BillingSummary } from "../../../src/shared/billing.js";

function makeSummary(over: Partial<BillingSummary> = {}): BillingSummary {
  const plan = over.plan ?? "free";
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

function renderCard(
  summary: BillingSummary,
  role: "owner" | "admin" = "owner",
  overrides: {
    checkout?: () => Promise<{ url: string }>;
    portal?: () => Promise<{ url: string }>;
    navigate?: (url: string) => void;
  } = {},
) {
  const api = {
    me: vi.fn(async () => ({
      userId: "u1",
      email: "owner@example.com",
      householdId: "hh-1",
      role,
    })),
    billing: {
      get: vi.fn(async () => summary),
      checkout:
        overrides.checkout ?? vi.fn(async () => ({ url: "https://checkout.stripe.com/pay/1" })),
      portal:
        overrides.portal ?? vi.fn(async () => ({ url: "https://billing.stripe.com/portal/1" })),
    },
  };
  const navigate = overrides.navigate ?? vi.fn();
  const result = render(
    <IdentityProvider api={api as never}>
      <BillingCard api={api as never} navigate={navigate} />
    </IdentityProvider>,
  );
  return { ...result, api, navigate };
}

beforeEach(() => {
  window.history.replaceState(null, "", "/settings");
});

describe("BillingCard", () => {
  it("renders nothing when billingEnforced is false", async () => {
    const { container } = renderCard(makeSummary({ billingEnforced: false, plan: "pro" }));
    await vi.waitFor(() => expect(container.querySelector("#billing")).toBeNull());
  });

  it("shows Free Starter usage and launches Stripe Checkout for owners", async () => {
    const { api, navigate } = renderCard(makeSummary({ plan: "free", activeTripCount: 1 }));

    expect(await screen.findByText("Free Starter")).toBeInTheDocument();
    expect(screen.getByText("1 / 1 used")).toBeInTheDocument();

    const btn = await screen.findByRole("button", { name: /Upgrade to Family Pro — \$39\/year/ });
    await userEvent.click(btn);

    expect(api.billing.checkout).toHaveBeenCalledTimes(1);
    expect(navigate).toHaveBeenCalledWith("https://checkout.stripe.com/pay/1");
  });

  it("tells non-owner admins to ask an owner instead of showing the checkout button", async () => {
    renderCard(makeSummary({ plan: "free" }), "admin");
    expect(await screen.findByText(/Ask a household owner to upgrade/)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /Upgrade to Family Pro/ })).not.toBeInTheDocument();
  });

  it("shows renewal date and opens the Customer Portal for subscribed owners", async () => {
    const { api, navigate } = renderCard(
      makeSummary({
        plan: "pro",
        status: "active",
        currentPeriodEnd: "2027-12-07T12:00:00.000Z",
        hasStripeCustomer: true,
      }),
    );

    expect(await screen.findByText("Family Pro")).toBeInTheDocument();
    expect(screen.getByText(/renews automatically on Dec 7, 2027/i)).toBeInTheDocument();

    await userEvent.click(screen.getByRole("button", { name: /Manage billing & invoices/ }));
    expect(api.billing.portal).toHaveBeenCalledTimes(1);
    expect(navigate).toHaveBeenCalledWith("https://billing.stripe.com/portal/1");
  });

  it("displays checkout return banners from query params", async () => {
    window.history.replaceState(null, "", "/settings?billing=success#billing");
    renderCard(makeSummary({ plan: "pro" }));
    expect(
      await screen.findByText(/You're on Family Pro! Everything is unlocked/),
    ).toBeInTheDocument();
  });

  it("scrolls #billing into view once BillingCard mounts when location.hash is #billing", async () => {
    window.history.replaceState(null, "", "/settings#billing");
    const scrollSpy = vi.fn();
    Element.prototype.scrollIntoView = scrollSpy;

    renderCard(makeSummary({ plan: "free" }));
    expect(await screen.findByText("Plan & Billing")).toBeInTheDocument();
    await vi.waitFor(() => {
      expect(scrollSpy).toHaveBeenCalledWith({ behavior: "smooth", block: "start" });
    });
  });

  it("shows an early-access Family Pro status notice and scrolls into view on /settings?upgrade=1#billing when billingEnforced is false", async () => {
    window.history.replaceState(null, "", "/settings?upgrade=1#billing");
    const scrollSpy = vi.fn();
    Element.prototype.scrollIntoView = scrollSpy;

    renderCard(makeSummary({ billingEnforced: false, plan: "pro" }));
    const card = await screen.findByTestId("billing-early-access-card");
    expect(card).toHaveTextContent(/Family Pro · Early Access/);
    expect(card).toHaveTextContent(
      /All Family Pro features are already included for your household at no cost during early access/i,
    );
    await vi.waitFor(() => {
      expect(scrollSpy).toHaveBeenCalledWith({ behavior: "smooth", block: "start" });
    });
  });

  it("shows the early-access status notice on /settings#billing when billingEnforced is false", async () => {
    window.history.replaceState(null, "", "/settings#billing");

    renderCard(makeSummary({ billingEnforced: false, plan: "pro" }));
    expect(await screen.findByTestId("billing-early-access-card")).toBeInTheDocument();
  });
});
