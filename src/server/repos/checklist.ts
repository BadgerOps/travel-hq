import { TenantRepo, NotFoundError, ValidationError } from "./base.js";
import { newId } from "../ids.js";
import { assertCalendarDate } from "./validation.js";

export type ChecklistItem = {
  id: string;
  tripId: string;
  /** NULL means a family-wide task rather than an assigned one. */
  personId: string | null;
  label: string;
  dueOn: string | null;
  doneAt: string | null;
  /**
   * Stable identity for a system-suggested item (today: the cancellation
   * radar's reminder), unique per household. Null for an ordinary item.
   * Optional in the TYPE only so hand-built client fixtures need not spell it.
   */
  dedupeKey?: string | null;
};

export type CreateChecklistInput = {
  tripId: string;
  label: string;
  personId?: string;
  dueOn?: string;
  /**
   * Makes this the "decide before free cancellation ends" reminder for that
   * booking (#87). The server derives the dedupe key from the booking's
   * STORED deadline, so a client cannot mint keys of its own, and a repeat
   * request returns the existing item instead of creating a second.
   */
  cancelReminderBookingId?: string;
};

/** The radar reminder's key: one per booking per exact deadline instant. */
export function cancelReminderKey(bookingId: string, cancelBy: string): string {
  return `cancel-by:${bookingId}:${cancelBy}`;
}

type Row = {
  id: string;
  trip_id: string;
  person_id: string | null;
  label: string;
  due_on: string | null;
  done_at: string | null;
  dedupe_key?: string | null;
};

export class ChecklistRepo extends TenantRepo {
  async create(input: CreateChecklistInput): Promise<ChecklistItem> {
    return (await this.createIdempotent(input)).item;
  }

  /**
   * `create`, plus whether a row was actually written. An item with a dedupe
   * key is written at most once per household: the partial unique index on
   * (household_id, dedupe_key) decides atomically, so two racing requests
   * cannot both insert, and the loser gets the winner's row back with
   * `created: false` — the route answers 200 rather than 201 for it.
   */
  async createIdempotent(
    input: CreateChecklistInput,
  ): Promise<{ item: ChecklistItem; created: boolean }> {
    // Redundant with base.ts's own requireWrite() inside run()/insert() --
    // kept as explicit intent at the top of every mutating method, matching
    // TripRepo/BookingRepo/PersonRepo.
    this.requireWrite();

    // `due_on` is sorted on directly (`ORDER BY due_on IS NULL, due_on` in
    // both list methods below) and compared against today's date by the
    // client's urgency badge, both of which assume the lexicographic ordering
    // only exact YYYY-MM-DD gives. A free-text due date sorts into an
    // arbitrary position in the list and renders as "Invalid Date" on the home
    // screen, with no way to correct it — there is no update path for this
    // column, only setDone.
    assertCalendarDate("dueOn", input.dueOn);

    // NotFoundError, not TenantScopeError: an id the caller supplied that
    // isn't in this household is a 404, exactly as TripRepo.addTraveler
    // treats it. TenantScopeError means "this repository is written wrong"
    // and mapError() deliberately answers 500 "Internal error" for it, which
    // would hide a perfectly ordinary bad-id request behind a server fault.
    const trip = await this.get<{ id: string }>(
      "SELECT id FROM trip WHERE {scope} AND id = ?2",
      input.tripId,
    );
    if (!trip) throw new NotFoundError("Trip not found in this household");

    if (input.personId) {
      await this.requireVisiblePerson(input.personId);
      const person = await this.get<{ id: string }>(
        "SELECT id FROM person WHERE {scope} AND id = ?2",
        input.personId,
      );
      if (!person) throw new NotFoundError("Person not found in this household");
    }

    let dedupeKey: string | null = null;
    if (input.cancelReminderBookingId !== undefined) {
      const booking = await this.get<{ id: string; trip_id: string; cancel_by: string | null }>(
        "SELECT id, trip_id, cancel_by FROM booking WHERE {scope} AND id = ?2",
        input.cancelReminderBookingId,
      );
      // A booking on another trip is reported exactly like one that does not
      // exist: the caller was only authorized for `tripId`.
      if (!booking || booking.trip_id !== input.tripId) {
        throw new NotFoundError("Booking not found on this trip");
      }
      if (!booking.cancel_by) {
        throw new ValidationError("This booking has no cancellation deadline to be reminded about");
      }
      dedupeKey = cancelReminderKey(booking.id, booking.cancel_by);
      const existing = await this.findByDedupeKey(dedupeKey);
      if (existing) return { item: existing, created: false };
    }

    const id = newId();
    try {
      await this.insert("checklist_item", {
        id,
        trip_id: input.tripId,
        person_id: input.personId ?? null,
        label: input.label,
        due_on: input.dueOn ?? null,
        done_at: null,
        dedupe_key: dedupeKey,
        created_at: new Date().toISOString(),
      });
    } catch (err) {
      // Lost the race to a concurrent request with the same key: the unique
      // index refused this row, and the winner's row is the answer.
      if (dedupeKey !== null) {
        const existing = await this.findByDedupeKey(dedupeKey);
        if (existing) return { item: existing, created: false };
      }
      throw err;
    }

    const created = await this.findById(id);
    if (!created) throw new Error("Checklist item disappeared immediately after creation");
    return { item: created, created: true };
  }

  private async findByDedupeKey(key: string): Promise<ChecklistItem | undefined> {
    const row = await this.get<Row>(
      "SELECT * FROM checklist_item WHERE {scope} AND dedupe_key = ?2",
      key,
    );
    return row ? toItem(row) : undefined;
  }

  async findById(id: string): Promise<ChecklistItem | undefined> {
    const row = await this.get<Row>("SELECT * FROM checklist_item WHERE {scope} AND id = ?2", id);
    return row ? toItem(row) : undefined;
  }

  async listByTrip(tripId: string): Promise<ChecklistItem[]> {
    const trip =
      this.ctx.role === "viewer"
        ? await this.get<{ id: string }>(
            `SELECT id FROM trip
              WHERE {scope} AND id = ?2
                AND id IN (
                  SELECT trip_id FROM trip_member WHERE user_id = ?3
                )`,
            tripId,
            this.ctx.userId,
          )
        : await this.get<{ id: string }>(
            "SELECT id FROM trip WHERE {scope} AND id = ?2",
            tripId,
          );
    if (!trip) throw new NotFoundError("Trip not found in this household");
    const rows = await this.all<Row>(
      `SELECT * FROM checklist_item
        WHERE {scope} AND trip_id = ?2
        ORDER BY done_at IS NOT NULL, due_on IS NULL, due_on, created_at`,
      tripId,
    );
    return rows.map(toItem);
  }

  /** Every open item across all trips — the cross-trip checklist route. */
  async listAll(): Promise<ChecklistItem[]> {
    const rows =
      this.ctx.role === "viewer"
        ? await this.all<Row>(
            `SELECT * FROM checklist_item
              WHERE {scope}
                AND trip_id IN (
                  SELECT trip_id FROM trip_member WHERE user_id = ?2
                )
              ORDER BY done_at IS NOT NULL, due_on IS NULL, due_on, created_at`,
            this.ctx.userId,
          )
        : await this.all<Row>(
            `SELECT * FROM checklist_item
              WHERE {scope}
              ORDER BY done_at IS NOT NULL, due_on IS NULL, due_on, created_at`,
          );
    return rows.map(toItem);
  }

  async setDone(id: string, done: boolean): Promise<void> {
    this.requireWrite();
    // Without this, an unknown id (or one belonging to another household)
    // matches zero rows, the UPDATE succeeds vacuously, and the route answers
    // 204 -- telling a client its write landed when nothing happened. Same
    // existence-check-then-act shape as BookingRepo.assignPerson.
    if (!(await this.findById(id))) {
      throw new NotFoundError("Checklist item not found in this household");
    }
    await this.run(
      "UPDATE checklist_item SET done_at = ?2 WHERE {scope} AND id = ?3",
      done ? new Date().toISOString() : null,
      id,
    );
  }
}

function toItem(r: Row): ChecklistItem {
  return {
    id: r.id,
    tripId: r.trip_id,
    personId: r.person_id,
    label: r.label,
    dueOn: r.due_on,
    doneAt: r.done_at,
    dedupeKey: r.dedupe_key ?? null,
  };
}
