import type { BookingSummary, Refundability, Trip } from "../api/types.js";
import { resolveTripState, utcToZonedLocal } from "./dates.js";

/**
 * Client-side helpers for the free-cancellation radar (#87): which bookings
 * are about to lose their free-cancellation window, how to say how long is
 * left, and when the "decide by" reminder should land.
 *
 * Pure and clock-injected so tests pin every boundary.
 */

export const REFUNDABILITY_LABELS: Record<Refundability, string> = {
  refundable: "Refundable",
  credit_only: "Credit only",
  non_refundable: "Non-refundable",
};

/** The radar's horizon: two weeks is long enough to plan, short enough to act. */
export const RADAR_DAYS = 14;

/** How far ahead of the deadline the one-click reminder is due. */
export const REMINDER_LEAD_HOURS = 48;

const HOUR = 3_600_000;
const DAY = 24 * HOUR;

/** Minimal booking fields read by the free-cancellation radar (satisfied by both BookingSummary and Booking). */
export type RadarBooking = Omit<BookingSummary, "details"> & {
  details?: unknown;
};

export type RadarEntry = {
  booking: RadarBooking;
  trip: Trip;
  /** Milliseconds until the deadline, always >= 0 for a radar entry. */
  msLeft: number;
};

/**
 * The radar reminder's dedupe key. Kept in sync by hand with
 * `cancelReminderKey` in src/server/repos/checklist.ts — the client may
 * import server types but not values. The server derives the key from the
 * booking's STORED deadline; the client only uses this to recognize the
 * reminder in a checklist listing.
 */
export function cancelReminderKey(bookingId: string, cancelBy: string): string {
  return `cancel-by:${bookingId}:${cancelBy}`;
}

/**
 * Whether the booking itself is already over, by the same rules the rest of
 * the app reads it: its end instant if it has one, else its start instant,
 * else (a date-only stay) its check-out — or check-in — calendar date
 * compared with `today`. A deadline attached to something that already
 * happened is not a decision anyone still has to make.
 */
export function bookingElapsed(booking: RadarBooking, now: Date, today: string): boolean {
  const instant = booking.endsAt ?? booking.startsAt;
  if (instant) {
    const at = Date.parse(instant);
    return Number.isFinite(at) && at < now.getTime();
  }
  const details =
    booking.details !== null && typeof booking.details === "object"
      ? (booking.details as Record<string, unknown>)
      : {};
  const lastDay =
    (typeof details.checkOutDate === "string" && details.checkOutDate) ||
    (typeof details.checkInDate === "string" && details.checkInDate) ||
    null;
  return lastDay !== null && lastDay < today;
}

/**
 * Every booking still worth deciding on whose free-cancellation deadline
 * falls between `now` and `now + days`, soonest first.
 *
 * Excluded, because none of them is a decision anyone still has to make:
 *  - a deadline already passed;
 *  - a cancelled booking (the list already omits them; belt and braces);
 *  - any booking on a trip that is cancelled, complete, or past by the app's
 *    one trip-state resolver (`resolveTripState`) — a finished September
 *    trip must not nag in October because some deadline was mistyped;
 *  - a booking that has itself already happened (`bookingElapsed`).
 */
export function radarEntries(
  trips: Trip[],
  bookingsByTrip: Record<string, readonly RadarBooking[]>,
  now: Date,
  today: string,
  days: number = RADAR_DAYS,
): RadarEntry[] {
  const start = now.getTime();
  const horizon = start + days * DAY;
  const entries: RadarEntry[] = [];
  for (const trip of trips) {
    const state = resolveTripState(trip, today);
    if (state === "cancelled" || state === "complete" || state === "past") continue;
    for (const booking of bookingsByTrip[trip.id] ?? []) {
      if (booking.status === "cancelled" || !booking.cancelBy || !booking.cancelByTz) continue;
      // Another household's shared booking (#96) is theirs to cancel, not ours.
      if (booking.ownedByViewer === false) continue;
      if (bookingElapsed(booking, now, today)) continue;
      const deadline = Date.parse(booking.cancelBy);
      if (!Number.isFinite(deadline) || deadline < start || deadline > horizon) continue;
      entries.push({ booking, trip, msLeft: deadline - start });
    }
  }
  return entries.sort((a, b) => a.msLeft - b.msLeft);
}

/** "3h left", "1d 5h left", "9d left" — the countdown badge text. */
export function countdownText(msLeft: number): string {
  if (msLeft < HOUR) return `${Math.max(1, Math.ceil(msLeft / 60_000))}m left`;
  if (msLeft < DAY) return `${Math.floor(msLeft / HOUR)}h left`;
  const d = Math.floor(msLeft / DAY);
  const h = Math.floor((msLeft % DAY) / HOUR);
  return d < 3 && h > 0 ? `${d}d ${h}h left` : `${d}d left`;
}

/** Urgency tiers drive the badge colour: under 48h is urgent, under a week soon. */
export function countdownTone(msLeft: number): "urgent" | "soon" | "later" {
  if (msLeft < REMINDER_LEAD_HOURS * HOUR) return "urgent";
  if (msLeft < 7 * DAY) return "soon";
  return "later";
}

/**
 * The deadline as the property states it: in its own zone, with the zone's
 * abbreviation, because "6 PM" on its own is a guess for anyone not standing
 * in that zone. Falls back to the raw instant if the platform cannot format.
 */
export function formatDeadline(cancelBy: string, cancelByTz: string): string {
  try {
    return new Intl.DateTimeFormat("en-US", {
      timeZone: cancelByTz,
      weekday: "short",
      month: "short",
      day: "numeric",
      hour: "numeric",
      minute: "2-digit",
      timeZoneName: "short",
    }).format(new Date(cancelBy));
  } catch {
    return cancelBy;
  }
}

/**
 * The checklist due date for "decide 48h before the deadline", as the
 * calendar date in the DEADLINE's zone — a Tokyo hotel's deadline is a Tokyo
 * date. Never earlier than `today`: a reminder due in the past is just a red
 * badge, and the whole point is something actionable now.
 */
export function reminderDueOn(cancelBy: string, cancelByTz: string, today: string): string {
  const due = new Date(Date.parse(cancelBy) - REMINDER_LEAD_HOURS * HOUR).toISOString();
  const local = utcToZonedLocal(due, cancelByTz).slice(0, 10) || due.slice(0, 10);
  return local < today ? today : local;
}

/** The checklist label — names the booking and the deadline it is about. */
export function reminderLabel(
  booking: Pick<RadarBooking, "title" | "cancelBy" | "cancelByTz">,
): string {
  const when =
    booking.cancelBy && booking.cancelByTz
      ? formatDeadline(booking.cancelBy, booking.cancelByTz)
      : "the deadline";
  return `Decide on ${booking.title}: free cancellation ends ${when}`;
}
