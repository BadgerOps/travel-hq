import { describe, it, expect } from "vitest";
import {
  bookingElapsed,
  cancelReminderKey,
  countdownText,
  countdownTone,
  formatDeadline,
  radarEntries,
  reminderDueOn,
  reminderLabel,
} from "../../../src/client/lib/cancellation.js";
import type { Booking, Trip } from "../../../src/client/api/types.js";

const NOW = new Date("2026-10-01T12:00:00.000Z");
const TODAY = "2026-10-01";

const TRIP: Trip = {
  id: "t1",
  title: "Glacier",
  destination: null,
  startsOn: "2026-10-09",
  endsOn: "2026-10-12",
  status: "planning",
  notes: null,
  photoUrl: null,
} as Trip;

function booking(over: Partial<Booking>): Booking {
  return {
    id: "b",
    tripId: "t1",
    sourceInboundEmailId: null,
    kind: "lodging",
    title: "Lodge",
    location: null,
    startsAt: null,
    startsAtTz: null,
    endsAt: null,
    endsAtTz: null,
    confirmationNumberMasked: null,
    costCents: null,
    pointsUsed: null,
    pointsProgram: null,
    status: "booked",
    details: {},
    personIds: [],
    cancelBy: null,
    cancelByTz: null,
    ...over,
  };
}

describe("radarEntries", () => {
  it("keeps only non-cancelled deadlines inside the next 14 days, soonest first", () => {
    const entries = radarEntries(
      [TRIP],
      {
        t1: [
          booking({
            id: "later",
            cancelBy: "2026-10-10T00:00:00.000Z",
            cancelByTz: "America/Denver",
          }),
          booking({
            id: "soon",
            cancelBy: "2026-10-02T00:00:00.000Z",
            cancelByTz: "America/Denver",
          }),
          booking({
            id: "passed",
            cancelBy: "2026-09-30T00:00:00.000Z",
            cancelByTz: "America/Denver",
          }),
          booking({
            id: "too-far",
            cancelBy: "2026-10-20T00:00:00.000Z",
            cancelByTz: "America/Denver",
          }),
          booking({
            id: "cancelled",
            status: "cancelled",
            cancelBy: "2026-10-03T00:00:00.000Z",
            cancelByTz: "UTC",
          }),
          booking({ id: "none" }),
        ],
      },
      NOW,
      TODAY,
    );
    expect(entries.map((e) => e.booking.id)).toEqual(["soon", "later"]);
    expect(entries[0]!.msLeft).toBe(12 * 3_600_000);
  });

  it("skips a cancelled trip entirely", () => {
    const entries = radarEntries(
      [{ ...TRIP, status: "cancelled" }],
      { t1: [booking({ cancelBy: "2026-10-02T00:00:00.000Z", cancelByTz: "UTC" })] },
      NOW,
      TODAY,
    );
    expect(entries).toEqual([]);
  });

  // Review finding #5: a finished trip must not nag about a later deadline.
  const FUTURE_DEADLINE = { cancelBy: "2026-10-05T00:00:00.000Z", cancelByTz: "America/Denver" };

  it("skips a trip marked complete, even with a future deadline", () => {
    const completed = {
      ...TRIP,
      status: "complete" as const,
      startsOn: "2026-09-10",
      endsOn: "2026-09-14",
    };
    expect(radarEntries([completed], { t1: [booking(FUTURE_DEADLINE)] }, NOW, TODAY)).toEqual([]);
  });

  it("skips a trip whose dates are past, even if nobody marked it complete", () => {
    const september = { ...TRIP, startsOn: "2026-09-10", endsOn: "2026-09-14" };
    expect(radarEntries([september], { t1: [booking(FUTURE_DEADLINE)] }, NOW, TODAY)).toEqual([]);
  });

  it("skips a booking that already happened on a still-current trip", () => {
    const ongoing = {
      ...TRIP,
      status: "active" as const,
      startsOn: "2026-09-25",
      endsOn: "2026-10-10",
    };
    const entries = radarEntries(
      [ongoing],
      {
        t1: [
          booking({
            id: "timed-past",
            startsAt: "2026-09-28T15:00:00.000Z",
            startsAtTz: "UTC",
            ...FUTURE_DEADLINE,
          }),
          booking({
            id: "stay-past",
            details: { checkInDate: "2026-09-25", checkOutDate: "2026-09-30" },
            ...FUTURE_DEADLINE,
          }),
          booking({
            id: "stay-today",
            details: { checkInDate: "2026-09-29", checkOutDate: TODAY },
            ...FUTURE_DEADLINE,
          }),
          booking({
            id: "ahead",
            startsAt: "2026-10-08T15:00:00.000Z",
            startsAtTz: "UTC",
            ...FUTURE_DEADLINE,
          }),
        ],
      },
      NOW,
      TODAY,
    );
    expect(entries.map((e) => e.booking.id)).toEqual(["stay-today", "ahead"]);
  });

  it("reads elapsed by end instant first, then start, then the stay's dates", () => {
    expect(
      bookingElapsed(
        booking({ startsAt: "2026-09-30T00:00:00.000Z", endsAt: "2026-10-02T00:00:00.000Z" }),
        NOW,
        TODAY,
      ),
    ).toBe(false);
    expect(bookingElapsed(booking({ details: { checkInDate: "2026-09-30" } }), NOW, TODAY)).toBe(
      true,
    );
    expect(bookingElapsed(booking({}), NOW, TODAY)).toBe(false);
  });

  it("keys a reminder by booking and exact deadline", () => {
    expect(cancelReminderKey("b1", "2026-10-07T00:00:00.000Z")).toBe(
      "cancel-by:b1:2026-10-07T00:00:00.000Z",
    );
  });
});

describe("countdown", () => {
  it("speaks in minutes, hours, then days", () => {
    expect(countdownText(5 * 60_000)).toBe("5m left");
    expect(countdownText(5 * 3_600_000)).toBe("5h left");
    expect(countdownText(30 * 3_600_000)).toBe("1d 6h left");
    expect(countdownText(9 * 86_400_000 + 3_600_000)).toBe("9d left");
  });

  it("is urgent inside 48 hours and soon inside a week", () => {
    expect(countdownTone(47 * 3_600_000)).toBe("urgent");
    expect(countdownTone(3 * 86_400_000)).toBe("soon");
    expect(countdownTone(10 * 86_400_000)).toBe("later");
  });
});

describe("reminderDueOn", () => {
  it("is 48 hours before the deadline, as a date in the deadline's zone", () => {
    // 2026-10-08T03:00Z is Oct 7 9 PM in Denver; minus 48h is Oct 5 in Denver.
    expect(reminderDueOn("2026-10-08T03:00:00.000Z", "America/Denver", "2026-10-01")).toBe(
      "2026-10-05",
    );
    // The same instant in Tokyo is already Oct 8 noon; minus 48h is Oct 6.
    expect(reminderDueOn("2026-10-08T03:00:00.000Z", "Asia/Tokyo", "2026-10-01")).toBe(
      "2026-10-06",
    );
  });

  it("never lands in the past", () => {
    expect(reminderDueOn("2026-10-02T00:00:00.000Z", "UTC", "2026-10-01")).toBe("2026-10-01");
  });
});

describe("labels", () => {
  it("formats the deadline in its own zone and names it in the reminder", () => {
    const b = booking({
      title: "Lodge",
      cancelBy: "2026-10-08T00:00:00.000Z",
      cancelByTz: "America/Denver",
    });
    expect(formatDeadline(b.cancelBy!, b.cancelByTz!)).toMatch(/Wed, Oct 7.*6:00\s?PM MDT/);
    expect(reminderLabel(b)).toMatch(/^Decide on Lodge: free cancellation ends Wed, Oct 7/);
  });
});
