import { BookingAwareRepo } from "./booking.js";
import type { Booking, BookingRow } from "./booking.js";
import { NotFoundError } from "./base.js";

export type ItineraryDay = {
  /** Calendar date in the event's own local timezone, as YYYY-MM-DD. */
  date: string;
  bookings: Booking[];
};

export class ItineraryRepo extends BookingAwareRepo {
  /** Filters on ownership/visibility and pins a collaborator to its trip (#96). */
  static override readonly collaborationAware = true;

  /**
   * The day-by-day agenda for one family member on one trip.
   *
   * Existence-checks the trip and the person first, the same way
   * RollupRepo.forTrip and BookingRepo.listByTrip do: without it, an unknown
   * trip id or a person id outside this household both silently answer
   * `200 []`, indistinguishable from "trip/person exists, nothing
   * scheduled". DayView documents that this 404s — it must actually do so,
   * even though today's only caller (TripDetail's Promise.all) never
   * reaches this repo with a bad id.
   */
  async forPerson(tripId: string, personId: string): Promise<ItineraryDay[]> {
    this.assertCollaborationTrip(tripId);
    // People are household records; a collaborating household has no view
    // of the trip household's people (#96).
    if (this.isCollaborator) throw new NotFoundError("Person not found in this household");
    const trip = await this.get<{ id: string }>(
      "SELECT id FROM trip WHERE {scope} AND id = ?2",
      tripId,
    );
    if (!trip) throw new NotFoundError("Trip not found in this household");

    const person = await this.get<{ id: string }>(
      "SELECT id FROM person WHERE {scope} AND id = ?2",
      personId,
    );
    if (!person) throw new NotFoundError("Person not found in this household");

    const v = this.visibleSql("b", 4);
    const rows = await this.all<BookingRow>(
      `SELECT b.*, (SELECT name FROM household h WHERE h.id = b.owner_household_id) AS owner_household_name
         FROM booking b
         JOIN booking_person bp ON bp.booking_id = b.id
        WHERE b.{scope}
          AND b.trip_id = ?2
          AND bp.person_id = ?3
          AND b.status != 'cancelled'
          AND (
            b.starts_at IS NOT NULL
            OR (b.kind = 'lodging' AND json_extract(b.details, '$.checkInDate') IS NOT NULL)
          )${v.sql}
        ORDER BY b.starts_at`,
      tripId,
      personId,
      ...v.params,
    );
    return this.group(rows);
  }

  /**
   * The whole trip's agenda, regardless of who is on each booking.
   *
   * Existence-checks the trip first, the same way BookingRepo.listByTrip
   * does (I5) — see forPerson above for why.
   */
  async forTrip(tripId: string): Promise<ItineraryDay[]> {
    this.assertCollaborationTrip(tripId);
    const trip = await this.get<{ id: string }>(
      "SELECT id FROM trip WHERE {scope} AND id = ?2",
      tripId,
    );
    if (!trip) throw new NotFoundError("Trip not found in this household");

    const v = this.visibleSql("b", 3);
    const rows = await this.all<BookingRow>(
      `SELECT b.*, (SELECT name FROM household h WHERE h.id = b.owner_household_id) AS owner_household_name
         FROM booking b
        WHERE b.{scope}
          AND b.trip_id = ?2
          AND b.status != 'cancelled'
          AND (
            b.starts_at IS NOT NULL
            OR (b.kind = 'lodging' AND json_extract(b.details, '$.checkInDate') IS NOT NULL)
          )${v.sql}
        ORDER BY b.starts_at`,
      tripId,
      ...v.params,
    );
    return this.group(rows);
  }

  /**
   * C1: a row that can't be formatted -- an unparseable `starts_at` or an
   * IANA zone `Intl.DateTimeFormat` doesn't recognize, most likely from a
   * hand-edited row, since `BookingRepo.create()` and its repo-level
   * `assertTimezonePaired()` now reject both at write time -- is skipped
   * and logged rather than allowed to throw and take down the *entire* day
   * view. One poisoned row must degrade to one missing entry, not a 500 on
   * every future read of the trip.
   *
   * This same try/catch also covers a row whose confirmation-number
   * envelope can't be decrypted (wrong/rotated-out key, corruption): same
   * failure mode, same policy -- degrade that row, keep the rest of the
   * view intact.
   *
   * WARNING -- asymmetric with the rest of the app, by omission rather than
   * design: a booking row with an unparseable IANA zone is skipped here but
   * is still returned by BookingRepo.listByTrip and still counted by
   * RollupRepo.forTrip's SQL (which never touches `localDateOf` at all).
   * Today `assertTimezonePaired` in booking.ts validates every row at write
   * time, so this asymmetry is unreachable through the API -- but the
   * moment any write path bypasses that validation (a bulk/email-import
   * insert, for instance), the day view, Overview, and the cost panel will
   * disagree about which bookings exist for the same trip. Whether the fix
   * is "skip everywhere" or "surface as broken everywhere" is a decision
   * for whoever builds that import path, not something to default silently
   * here. See the matching note on BookingRepo.listByTrip and
   * docs/BACKLOG.md.
   */
  private async group(rows: BookingRow[]): Promise<ItineraryDay[]> {
    const byDate = new Map<string, Booking[]>();
    const peopleByBooking = await this.personIdsByBooking(
      rows.filter((row) => this.ownsRow(row)).map((row) => row.id),
    );

    const converted = await Promise.all(
      rows.map(async (r) => {
        let dates: string[];
        let booking: Booking;
        try {
          // starts_at is non-null by the query; its tz is guaranteed paired
          // with it by BookingRepo.create() for any row written through the
          // API -- but not for a row inserted directly by hand.
          booking = await this.bookingFrom(r, peopleByBooking.get(r.id) ?? []);
          dates = itineraryDates(booking);
        } catch (err) {
          console.error(
            `[ItineraryRepo] skipping booking ${r.id} in day view: cannot format row`,
            err,
          );
          return null;
        }
        return { dates, booking };
      }),
    );

    for (const item of converted) {
      if (!item) continue;
      const { dates, booking } = item;
      for (const [index, date] of dates.entries()) {
        const list = byDate.get(date) ?? [];
        list.push(
          dates.length === 1
            ? booking
            : {
                ...booking,
                itineraryPosition:
                  index === 0 ? "start" : index === dates.length - 1 ? "end" : "ongoing",
              },
        );
        byDate.set(date, list);
      }
    }

    return [...byDate.entries()]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([date, bookings]) => ({ date, bookings }));
  }
}

function itineraryDates(booking: Booking): string[] {
  const details =
    booking.details !== null && typeof booking.details === "object"
      ? (booking.details as Record<string, unknown>)
      : {};
  const start =
    booking.kind === "lodging" && typeof details.checkInDate === "string"
      ? details.checkInDate
      : booking.startsAt
        ? localDateOf(booking.startsAt, booking.startsAtTz ?? "UTC")
        : null;
  const end =
    booking.kind === "lodging" && typeof details.checkOutDate === "string"
      ? details.checkOutDate
      : booking.kind === "lodging" && booking.endsAt
        ? localDateOf(booking.endsAt, booking.endsAtTz ?? booking.startsAtTz ?? "UTC")
        : null;
  if (!start) return [];
  if (!end || end <= start) return [start];

  const dates: string[] = [];
  const cursor = new Date(`${start}T12:00:00Z`);
  const last = new Date(`${end}T12:00:00Z`);
  // Stay ranges are bounded to protect the itinerary from malformed imported
  // years while still covering any realistic trip.
  while (cursor <= last && dates.length < 370) {
    dates.push(cursor.toISOString().slice(0, 10));
    cursor.setUTCDate(cursor.getUTCDate() + 1);
  }
  return dates;
}

/**
 * The calendar date an event belongs to is its date in ITS OWN timezone — not
 * UTC, and not the viewer's. A dinner at 22:00 in Boise is Thursday's dinner
 * even though it is Friday 04:00 UTC, and a red-eye departing Boise late
 * Thursday belongs to Thursday even though it lands Friday in another zone.
 *
 * `en-CA` is used because it formats natively as YYYY-MM-DD.
 *
 * Exported for the notification digest (#61), which has to answer the exact
 * same question — "which calendar day does this event belong to?" — when it
 * decides what goes in tomorrow morning's summary. A second copy over there
 * would be a second definition, and the two would eventually disagree about
 * a red-eye.
 */
export function localDateOf(utcInstant: string, ianaZone: string): string {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: ianaZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(new Date(utcInstant));
}
