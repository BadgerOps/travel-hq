import { describe, it, expect, vi } from "vitest";
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { Router } from "wouter";
import { memoryLocation } from "wouter/memory-location";
import { CancellationRadar } from "../../../src/client/home/CancellationRadar.js";
import { Home } from "../../../src/client/pages/Home.js";
import { radarEntries, reminderLabel } from "../../../src/client/lib/cancellation.js";

const NOW = new Date("2026-10-01T12:00:00.000Z");
const TODAY = "2026-10-01";

const TRIP = {
  id: "t1",
  title: "Glacier",
  destination: null,
  startsOn: "2026-10-09",
  endsOn: "2026-10-12",
  status: "planning" as const,
  notes: null,
  photoUrl: null,
};

function booking(over: Record<string, unknown> = {}) {
  return {
    id: "b1",
    tripId: "t1",
    sourceInboundEmailId: null,
    kind: "lodging",
    title: "Lake McDonald Lodge",
    location: null,
    startsAt: "2026-10-09T22:00:00.000Z",
    startsAtTz: "America/Denver",
    endsAt: null,
    endsAtTz: null,
    confirmationNumberMasked: null,
    costCents: null,
    pointsUsed: null,
    pointsProgram: null,
    status: "booked" as const,
    details: { propertyName: "Lake McDonald Lodge" },
    personIds: [],
    // Oct 3 00:00 UTC = Oct 2 6 PM in Denver: 36 hours from NOW.
    cancelBy: "2026-10-03T00:00:00.000Z",
    cancelByTz: "America/Denver",
    refundability: "refundable" as const,
    ...over,
  };
}

function renderRadar(bookings = [booking()], checklist: unknown[] = []) {
  const api = {
    checklist: {
      list: vi.fn(async () => checklist),
      create: vi.fn(async (input: unknown) => ({ id: "c1", ...(input as object) })),
    },
  };
  const { hook } = memoryLocation({ path: "/" });
  render(
    <Router hook={hook}>
      <CancellationRadar
        entries={radarEntries([TRIP as never], { t1: bookings as never }, NOW)}
        api={api as never}
        today={TODAY}
        canWrite
      />
    </Router>,
  );
  return api;
}

describe("CancellationRadar", () => {
  it("shows each deadline with a countdown badge and its refundability", async () => {
    renderRadar();
    const row = await screen.findByTestId("cancel-radar-row");
    expect(within(row).getByText("1d 12h left")).toHaveClass("cancel-countdown-urgent");
    expect(within(row).getByRole("link", { name: "Lake McDonald Lodge" })).toHaveAttribute(
      "href",
      "/trips/t1",
    );
    expect(row).toHaveTextContent(/free cancellation ends Fri, Oct 2, 6:00\s?PM MDT/);
    expect(row).toHaveTextContent("Refundable");
  });

  it("adds a checklist reminder due 48 hours before the deadline, in one click", async () => {
    const api = renderRadar();
    await userEvent.click(
      await screen.findByRole("button", { name: "Add 48h checklist reminder for Lake McDonald Lodge" }),
    );
    await waitFor(() => expect(api.checklist.create).toHaveBeenCalledTimes(1));
    expect(api.checklist.create).toHaveBeenCalledWith({
      tripId: "t1",
      // 48h before Oct 2 6 PM Denver is Sep 30 — clamped to today.
      dueOn: TODAY,
      label: reminderLabel(booking() as never),
    });
    expect(await screen.findByText("Reminder added")).toBeInTheDocument();
  });

  it("recognizes a reminder that is already on the checklist", async () => {
    renderRadar([booking()], [{ id: "c0", label: reminderLabel(booking() as never) }]);
    expect(await screen.findByText("Reminder added")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /Add 48h checklist reminder/ })).not.toBeInTheDocument();
  });

  it("renders nothing when no deadline is within two weeks", () => {
    renderRadar([booking({ cancelBy: "2026-11-30T00:00:00.000Z" })]);
    expect(screen.queryByText("Free-cancellation radar")).not.toBeInTheDocument();
  });
});

describe("Home — free-cancellation radar", () => {
  it("builds the radar from the trips' booking lists", async () => {
    const api = {
      trips: {
        list: vi.fn(async () => [TRIP]),
        bookings: vi.fn(async () => [booking()]),
        itinerary: vi.fn(async () => []),
        revealConfirmation: vi.fn(),
      },
      people: { list: vi.fn(async () => []), reveal: vi.fn() },
      imports: { pending: vi.fn(async () => []), createTrip: vi.fn() },
      checklist: { list: vi.fn(async () => []), create: vi.fn() },
    };
    const { hook } = memoryLocation({ path: "/" });
    render(
      <Router hook={hook}>
        <Home api={api as never} today={TODAY} now={NOW} />
      </Router>,
    );
    expect(await screen.findByText("Free-cancellation radar")).toBeInTheDocument();
    expect(screen.getByTestId("cancel-radar-row")).toHaveTextContent("Lake McDonald Lodge");
  });
});
