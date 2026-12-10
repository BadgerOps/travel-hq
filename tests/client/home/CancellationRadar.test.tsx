import { describe, it, expect, vi } from "vitest";
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { Router } from "wouter";
import { memoryLocation } from "wouter/memory-location";
import { ApiError } from "../../../src/client/api/client.js";
import { CancellationRadar } from "../../../src/client/home/CancellationRadar.js";
import { Home } from "../../../src/client/pages/Home.js";
import {
  cancelReminderKey,
  radarEntries,
  reminderLabel,
} from "../../../src/client/lib/cancellation.js";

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

function renderRadar(
  bookings: Array<ReturnType<typeof booking>> = [booking()],
  checklist: unknown[] = [],
  trips: unknown[] = [TRIP],
) {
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
        entries={radarEntries(
          trips as never,
          Object.fromEntries(
            (trips as Array<{ id: string }>).map((t) => [
              t.id,
              bookings.filter((b) => b.tripId === t.id),
            ]),
          ) as never,
          NOW,
          TODAY,
        )}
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
    // Nocturne strip: amber container, nested dark item, red inside 3 days.
    expect(within(row).getByText("1d 12h left")).toHaveClass("tag-danger");
    expect(row).toHaveClass("radar-item");
    expect(row.closest("section")).toHaveClass("radar-strip");
    expect(screen.getByText("1 active cutoff")).toHaveClass("tag-warn");
    expect(
      within(row).getByRole("button", {
        name: "Add 48h checklist reminder for Lake McDonald Lodge",
      }),
    ).toHaveClass("btn-primary");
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
      await screen.findByRole("button", {
        name: "Add 48h checklist reminder for Lake McDonald Lodge",
      }),
    );
    await waitFor(() => expect(api.checklist.create).toHaveBeenCalledTimes(1));
    expect(api.checklist.create).toHaveBeenCalledWith({
      tripId: "t1",
      // 48h before Oct 2 6 PM Denver is Sep 30 — clamped to today.
      dueOn: TODAY,
      label: reminderLabel(booking() as never),
      // The server derives the dedupe key from this booking's stored deadline.
      cancelReminderBookingId: "b1",
      expectedCancelBy: "2026-10-03T00:00:00.000Z",
    });
    expect(await screen.findByText("Reminder added")).toHaveClass("tag-ok");
  });

  it("recognizes a reminder already on the checklist by its key, not its label", async () => {
    renderRadar(
      [booking()],
      [
        {
          id: "c0",
          label: "renamed by hand",
          dedupeKey: cancelReminderKey("b1", booking().cancelBy),
        },
      ],
    );
    expect(await screen.findByText("Reminder added")).toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: /Add 48h checklist reminder/ }),
    ).not.toBeInTheDocument();
  });

  it("does not let identical labels on different trips suppress each other", async () => {
    const other = { ...TRIP, id: "t2", title: "Glacier again" };
    const twin = booking({ id: "b2", tripId: "t2" });
    // Same title, same deadline → same label; only b1 actually has a reminder.
    renderRadar(
      [booking(), twin],
      [
        {
          id: "c0",
          label: reminderLabel(twin as never),
          dedupeKey: cancelReminderKey("b1", booking().cancelBy),
        },
      ],
      [TRIP, other],
    );
    await screen.findByText("Reminder added");
    expect(screen.getAllByText("Reminder added")).toHaveLength(1);
    expect(
      screen.getAllByRole("button", { name: "Add 48h checklist reminder for Lake McDonald Lodge" }),
    ).toHaveLength(1);
  });

  it("does not treat a label-only match as an existing reminder", async () => {
    const api = renderRadar(
      [booking()],
      [{ id: "c0", label: reminderLabel(booking() as never), dedupeKey: null }],
    );
    await waitFor(() => expect(api.checklist.list).toHaveBeenCalled());
    // Let the listing's promise settle before asserting nothing changed.
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(
      screen.getByRole("button", { name: "Add 48h checklist reminder for Lake McDonald Lodge" }),
    ).toBeInTheDocument();
    expect(screen.queryByText("Reminder added")).not.toBeInTheDocument();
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
        summaries: vi.fn(async () => ({ trips: [TRIP], bookingsByTrip: { t1: [booking()] } })),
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

describe("CancellationRadar — a deadline that moved after the dashboard loaded", () => {
  it("shows the server's 409 and does not claim the reminder was added", async () => {
    const api = {
      checklist: {
        list: vi.fn(async () => []),
        create: vi.fn(async () => {
          throw new ApiError(
            "POST /api/checklist failed: 409",
            409,
            "This booking's cancellation deadline has changed since this page loaded. Reload to see the new deadline.",
          );
        }),
      },
    };
    const { hook } = memoryLocation({ path: "/" });
    render(
      <Router hook={hook}>
        <CancellationRadar
          entries={radarEntries([TRIP as never], { t1: [booking()] as never }, NOW, TODAY)}
          api={api as never}
          today={TODAY}
          canWrite
        />
      </Router>,
    );
    await userEvent.click(
      await screen.findByRole("button", {
        name: "Add 48h checklist reminder for Lake McDonald Lodge",
      }),
    );
    expect(await screen.findByRole("alert")).toHaveTextContent(/deadline has changed.*Reload/);
    expect(api.checklist.create).toHaveBeenCalledWith(
      expect.objectContaining({ expectedCancelBy: "2026-10-03T00:00:00.000Z" }),
    );
    expect(screen.queryByText("Reminder added")).not.toBeInTheDocument();
    // The button stays, so a reload-and-retry is one click away.
    expect(
      screen.getByRole("button", { name: "Add 48h checklist reminder for Lake McDonald Lodge" }),
    ).toBeEnabled();
  });
});
