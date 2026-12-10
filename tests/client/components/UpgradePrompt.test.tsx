import { describe, expect, it, vi } from "vitest";
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { Router } from "wouter";
import { memoryLocation } from "wouter/memory-location";
import { UpgradePrompt } from "../../../src/client/components/UpgradePrompt.js";
import { IdentityProvider } from "../../../src/client/api/identity.js";
import { BillingProvider } from "../../../src/client/api/billing.js";
import { CalendarFeeds } from "../../../src/client/components/CalendarFeeds.js";
import { DecisionBoard } from "../../../src/client/components/DecisionBoard.js";
import { TripForm } from "../../../src/client/components/TripForm.js";
import { Trips } from "../../../src/client/pages/Trips.js";
import { Import } from "../../../src/client/pages/Import.js";
import { ApiError } from "../../../src/client/api/client.js";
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

function wrap(
  ui: React.ReactNode,
  role: "owner" | "admin" | "viewer" = "owner",
  billingApi?: {
    billing: {
      get: ReturnType<typeof vi.fn>;
      checkout?: ReturnType<typeof vi.fn>;
    };
  },
  navigate?: (url: string) => void,
) {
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
      <IdentityProvider api={idApi as never}>
        {billingApi ? (
          <BillingProvider api={billingApi as never} navigate={navigate}>
            {ui}
          </BillingProvider>
        ) : (
          ui
        )}
      </IdentityProvider>
    </Router>,
  );
}

describe("UpgradePrompt and inline Freemium gating", () => {
  it("opens UpgradeModal for owners and admins, and shows a calm note for viewers", async () => {
    window.history.replaceState(null, "", "/trips");
    const checkout = vi.fn(async () => ({ url: "https://checkout.stripe.com/pay/modal" }));
    const navigate = vi.fn();
    const billingApi = {
      billing: {
        get: vi.fn(async () => freeSummary()),
        checkout,
      },
    };
    const { unmount } = wrap(
      <UpgradePrompt
        feature="unlimited_trips"
        title="Unlimited trips"
        description="Unlock unlimited family trips."
      />,
      "owner",
      billingApi,
      navigate,
    );
    const btn = await screen.findByRole("button", { name: /Upgrade · \$39\/year/ });
    await userEvent.click(btn);
    expect(await screen.findByTestId("upgrade-modal")).toBeInTheDocument();
    expect(screen.getByText(/Unlock unlimited active family trips/)).toBeInTheDocument();

    await userEvent.click(
      screen.getByRole("button", { name: /Continue to checkout — \$39\/year/ }),
    );
    expect(checkout).toHaveBeenCalledWith({ returnTo: "/trips" });
    expect(navigate).toHaveBeenCalledWith("https://checkout.stripe.com/pay/modal");
    unmount();

    const { unmount: unmountAdmin } = wrap(
      <UpgradePrompt
        feature="unlimited_trips"
        title="Unlimited trips"
        description="Unlock unlimited family trips."
      />,
      "admin",
      billingApi,
    );
    const adminBtn = await screen.findByRole("button", { name: /View Family Pro/ });
    await userEvent.click(adminBtn);
    expect(await screen.findByTestId("upgrade-modal")).toHaveTextContent(
      /Ask a household owner to upgrade your household to Family Pro/,
    );
    expect(screen.queryByRole("button", { name: /Continue to checkout/ })).not.toBeInTheDocument();
    unmountAdmin();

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
    expect(await screen.findByTestId("upgrade-prompt")).toHaveTextContent(/Private calendar feeds/);
    expect(screen.queryByRole("button", { name: /Create feed/ })).not.toBeInTheDocument();
  });

  it("shows the active trip cap prompt and gates New trip on Trips when Free Starter is at 1/1 trips", async () => {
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
    wrap(<Trips api={api as never} />, "owner", api);
    expect(await screen.findByTestId("upgrade-prompt")).toHaveTextContent(
      /reached your 1 active trip limit/i,
    );

    const newTripButtons = screen.getAllByRole("button", { name: /New trip/ });
    await userEvent.click(newTripButtons[0]!);
    expect(await screen.findByTestId("upgrade-modal")).toBeInTheDocument();
    expect(screen.queryByLabelText("Title")).not.toBeInTheDocument();
  });

  it("opens UpgradeModal instead of a plain-text alert when TripForm receives HTTP 402", async () => {
    const onClose = vi.fn();
    const api = {
      trips: {
        create: vi.fn(async () => {
          throw new ApiError(
            "402",
            402,
            "Trip cap reached",
            undefined,
            undefined,
            "upgrade_required",
            "unlimited_trips",
          );
        }),
      },
      billing: { get: vi.fn(async () => freeSummary()) },
    };
    wrap(
      <TripForm people={[]} api={api as never} onSaved={vi.fn()} onClose={onClose} />,
      "owner",
      api,
    );
    await userEvent.type(screen.getByLabelText("Title"), "Second Trip");
    await userEvent.click(screen.getByRole("button", { name: /Save trip/ }));

    expect(await screen.findByTestId("upgrade-modal")).toBeInTheDocument();
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });

  it("gates the Import dropzone and Import file button when importLocked is true", async () => {
    const fileImport = vi.fn();
    const api = {
      imports: { pending: vi.fn(async () => []), file: fileImport },
      settings: { get: vi.fn(async () => ({ forwardAddress: null })) },
      inboundEmails: { list: vi.fn(async () => []) },
      billing: { get: vi.fn(async () => freeSummary()) },
    };
    wrap(<Import api={api as never} />, "owner", api);
    const lockedDropzone = await screen.findByTestId("import-dropzone-locked");
    await userEvent.click(lockedDropzone);
    expect(await screen.findByTestId("upgrade-modal")).toHaveTextContent(
      /Unlock automatic email & PDF imports/,
    );
    await userEvent.click(screen.getByRole("button", { name: /Not now/ }));

    await userEvent.click(screen.getByRole("button", { name: /Import file/ }));
    expect(await screen.findByTestId("upgrade-modal")).toBeInTheDocument();
    expect(fileImport).not.toHaveBeenCalled();
  });

  it("opens UpgradeModal instead of a plain-text alert when Import receives HTTP 402", async () => {
    const api = {
      trips: { list: vi.fn(async () => []) },
      imports: {
        pending: vi.fn(async () => []),
        file: vi.fn(async () => {
          throw new ApiError(
            "402",
            402,
            "Requires Family Pro",
            undefined,
            undefined,
            "upgrade_required",
            "email_import",
          );
        }),
      },
      settings: { get: vi.fn(async () => ({ forwardAddress: null })) },
      inboundEmails: { list: vi.fn(async () => []) },
      billing: {
        get: vi.fn(async () =>
          freeSummary({
            billingEnforced: false,
            plan: "pro",
            entitlements: entitlementsForPlan("pro"),
          }),
        ),
      },
    };
    wrap(<Import api={api as never} />, "owner", api);
    const input = await screen.findByLabelText("Drop a confirmation here, or browse");
    const pdf = new File(["%PDF-1.4"], "flight.pdf", { type: "application/pdf" });
    await userEvent.upload(input, pdf);
    await userEvent.click(screen.getByRole("button", { name: /Import file/ }));

    expect(await screen.findByTestId("upgrade-modal")).toHaveTextContent(
      /Unlock automatic email & PDF imports/,
    );
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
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
