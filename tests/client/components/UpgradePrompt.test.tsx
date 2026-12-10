import { describe, expect, it, vi } from "vitest";
import { render, screen } from "@testing-library/react";
import { Router } from "wouter";
import { memoryLocation } from "wouter/memory-location";
import { UpgradePrompt } from "../../../src/client/components/UpgradePrompt.js";
import { IdentityProvider } from "../../../src/client/api/identity.js";
import { CalendarFeeds } from "../../../src/client/components/CalendarFeeds.js";
import { DecisionBoard } from "../../../src/client/components/DecisionBoard.js";
import { Trips } from "../../../src/client/pages/Trips.js";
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

function wrap(ui: React.ReactNode, role: "owner" | "admin" | "viewer" = "owner") {
  const { hook } = memoryLocation({ path: "/" });
  const idApi = {
    me: vi.fn(async () => ({
      userId: "u1",
      email: "user@example.com",
      householdId: "hh-1",
      role,
    })),
  };
  return render(
    <Router hook={hook}>
      <IdentityProvider api={idApi as never}>{ui}</IdentityProvider>
    </Router>,
  );
}

describe("UpgradePrompt and inline Freemium gating", () => {
  it("shows the $39/year Settings link for owners and a calm note for viewers", async () => {
    const { unmount } = wrap(
      <UpgradePrompt title="Unlimited trips" description="Unlock unlimited family trips." />,
      "owner",
    );
    const link = await screen.findByRole("link", { name: /Upgrade · \$39\/year/ });
    expect(link).toHaveAttribute("href", "/settings#billing");
    unmount();

    wrap(
      <UpgradePrompt title="Unlimited trips" description="Unlock unlimited family trips." />,
      "viewer",
    );
    expect(await screen.findByText(/Ask a household owner to upgrade/)).toBeInTheDocument();
  });

  it("replaces the calendar feed creation form with an inline prompt on Free Starter", async () => {
    const api = {
      calendarFeeds: { list: vi.fn(async () => []) },
      billing: { get: vi.fn(async () => freeSummary()) },
    };
    wrap(<CalendarFeeds api={api as never} canWrite />);
    expect(await screen.findByTestId("upgrade-prompt")).toHaveTextContent(
      /Private calendar feeds/,
    );
    expect(screen.queryByRole("button", { name: /Create feed/ })).not.toBeInTheDocument();
  });

  it("shows the active trip cap prompt on Trips when Free Starter is at 1/1 trips", async () => {
    const api = {
      trips: {
        list: vi.fn(async () => []),
        summaries: vi.fn(async () => ({ trips: [], bookingsByTrip: {} })),
        bookings: vi.fn(async () => []),
      },
      people: { list: vi.fn(async () => []) },
      imports: { pending: vi.fn(async () => []) },
      billing: { get: vi.fn(async () => freeSummary({ activeTripCount: 1, activeTripLimit: 1 })) },
    };
    wrap(<Trips api={api as never} />);
    expect(await screen.findByTestId("upgrade-prompt")).toHaveTextContent(
      /reached your 1 active trip limit/i,
    );
  });

  it("gates Decision Board creation on own trips but keeps collaborative trips unlocked", async () => {
    const api = {
      decisions: { list: vi.fn(async () => []) },
      cards: { list: vi.fn(async () => []) },
      billing: { get: vi.fn(async () => freeSummary()) },
    };
    const { unmount } = wrap(
      <DecisionBoard tripId="t1" api={api as never} canWrite onChanged={() => {}} />,
    );
    expect(await screen.findByTestId("upgrade-prompt")).toHaveTextContent(
      /Pre-Booking Decision Boards/,
    );
    expect(screen.queryByRole("button", { name: /Add decision/ })).not.toBeInTheDocument();
    unmount();

    wrap(
      <DecisionBoard tripId="t1" api={api as never} canWrite collaborative onChanged={() => {}} />,
    );
    expect(await screen.findByRole("button", { name: /Add decision/ })).toBeInTheDocument();
    expect(screen.queryByTestId("upgrade-prompt")).not.toBeInTheDocument();
  });
});
