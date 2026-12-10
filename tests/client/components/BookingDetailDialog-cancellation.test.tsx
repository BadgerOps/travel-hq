import { describe, expect, it, vi } from "vitest";
import { render, screen, within } from "@testing-library/react";
import { BookingDetailDialog } from "../../../src/client/components/BookingDetailDialog.js";
import { OverviewTab } from "../../../src/client/trip/OverviewTab.js";

const booking = {
  id: "booking-1",
  tripId: "trip-1",
  sourceInboundEmailId: null,
  kind: "lodging",
  title: "Lake McDonald Lodge",
  location: "West Glacier, MT",
  startsAt: "2026-10-09T22:00:00.000Z",
  startsAtTz: "America/Denver",
  endsAt: null,
  endsAtTz: null,
  confirmationNumberMasked: null,
  costCents: null,
  pointsUsed: null,
  pointsProgram: null,
  status: "booked" as const,
  details: {},
  personIds: [],
  cancelBy: "2026-10-08T00:00:00.000Z",
  cancelByTz: "America/Denver",
  refundability: "credit_only" as const,
  cancellationTerms: "Cancellations receive a future credit.",
  paidWithCardId: "c1",
};

const api = {
  bookings: { artifact: vi.fn(async () => ({ artifact: null })) },
  notifications: {
    forBooking: vi.fn(async () => {
      throw new Error("n/a");
    }),
    setBooking: vi.fn(),
  },
};

describe("refundability on the booking detail dialog", () => {
  it("shows the badge, the deadline in its own zone, and the terms (hiding card by default)", async () => {
    render(
      <BookingDetailDialog
        booking={booking}
        cards={[{ id: "c1", name: "Sapphire Reserve" }] as never}
        api={api as never}
        onClose={vi.fn()}
      />,
    );
    expect(await screen.findByText("Credit only")).toHaveAttribute(
      "data-refundability",
      "credit_only",
    );
    expect(
      screen.getByText(/Free cancellation until Wed, Oct 7, 6:00\s?PM MDT/),
    ).toBeInTheDocument();
    expect(screen.getByText("Cancellations receive a future credit.")).toBeInTheDocument();
    expect(screen.queryByText("Paid with Sapphire Reserve")).not.toBeInTheDocument();
  });

  it("shows the paying card when cardsEnabled is turned on", async () => {
    render(
      <BookingDetailDialog
        booking={booking}
        cards={[{ id: "c1", name: "Sapphire Reserve" }] as never}
        cardsEnabled
        api={api as never}
        onClose={vi.fn()}
      />,
    );
    expect(await screen.findByText("Paid with Sapphire Reserve")).toBeInTheDocument();
  });

  it("shows no badge for a booking whose refundability was never recorded", async () => {
    render(
      <BookingDetailDialog
        booking={{ ...booking, refundability: null, paidWithCardId: null }}
        api={api as never}
        onClose={vi.fn()}
      />,
    );
    await screen.findByText("Lake McDonald Lodge");
    expect(document.querySelector("[data-refundability]")).toBeNull();
  });
});

describe("refundability on Overview rows", () => {
  it("badges each booking row", async () => {
    const trip = {
      id: "trip-1",
      title: "Glacier",
      destination: null,
      startsOn: "2026-10-09",
      endsOn: "2026-10-12",
      status: "planning" as const,
      notes: null,
      photoUrl: null,
    };
    render(
      <OverviewTab
        trip={trip as never}
        bookings={
          [
            booking,
            { ...booking, id: "b2", title: "Red Bus", refundability: "non_refundable" },
          ] as never
        }
        people={[]}
        travelers={[]}
        api={
          {
            checklist: { list: vi.fn(async () => []) },
            trips: { itinerary: vi.fn(async () => []) },
          } as never
        }
        onStatusChanged={vi.fn()}
        rollup={null}
        onOpenTab={vi.fn()}
        today="2026-10-01"
      />,
    );
    const lodge = (await screen.findByText("Lake McDonald Lodge")).closest(
      ".booking-row",
    ) as HTMLElement;
    expect(within(lodge).getByText("Credit only")).toBeInTheDocument();
    const tour = screen.getByText("Red Bus").closest(".booking-row") as HTMLElement;
    expect(within(tour).getByText("Non-refundable")).toBeInTheDocument();
  });
});
