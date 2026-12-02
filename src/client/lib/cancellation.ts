import type { Booking, Refundability, Trip } from "../api/types.js";
import { utcToZonedLocal } from "./dates.js";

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

export type RadarEntry = {
  booking: Booking;
  trip: Trip;
  /** Milliseconds until the deadline, always >= 0 for a radar entry. */
  msLeft: number;
};

/**
 * Every non-cancelled booking whose free-cancellation deadline falls between
 * `now` and `now + days`, soonest first. A deadline already passed is not on
 * the radar: there is nothing left to decide, and keeping it would bury the
 * ones that still matter.
 *
 * A booking on a cancelled trip is excluded by the caller (Home never loads
 * a cancelled trip's bookings); a cancelled BOOKING is excluded here as well,
 * even though the bookings list already omits it, because a radar that nags
 * about something already cancelled is the one failure this strip must not
 * have.
 */
export function radarEntries(
  trips: Trip[],
  bookingsByTrip: Record<string, Booking[]>,
  now: Date,
  days: number = RADAR_DAYS,
): RadarEntry[] {
  const start = now.getTime();
  const horizon = start + days * DAY;
  const entries: RadarEntry[] = [];
  for (const trip of trips) {
    if (trip.status === "cancelled") continue;
    for (const booking of bookingsByTrip[trip.id] ?? []) {
      if (booking.status === "cancelled" || !booking.cancelBy || !booking.cancelByTz) continue;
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
export function reminderLabel(booking: Booking): string {
  const when =
    booking.cancelBy && booking.cancelByTz
      ? formatDeadline(booking.cancelBy, booking.cancelByTz)
      : "the deadline";
  return `Decide on ${booking.title}: free cancellation ends ${when}`;
}
