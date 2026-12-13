import { TenantRepo, ConflictError, NotFoundError, ValidationError } from "./base.js";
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
  /**
   * The exact deadline instant the caller was SHOWN, required with
   * `cancelReminderBookingId`. A tab loaded before someone moved the deadline
   * would otherwise reserve the NEW deadline's key with the OLD reminder's
   * due date and label, and the timely reminder could never be created.
   * Mismatch is a 409.
   */
  expectedCancelBy?: string;
};

export type UpdateChecklistInput = {
  label?: string;
  personId?: string | null;
  dueOn?: string | null;
};

export type ChecklistTripScopeOptions = {
  /**
   * True only after `authorizeTrip` verified that the caller's household is a
   * collaborator on `tripId`. Allows the collaborating household to manage its
   * own private `checklist_item` rows for that trip while keeping every SQL
   * statement scoped to `{scope}` (the caller's household).
   */
  sharedTripAuthorized?: boolean;
};

/** How long before the deadline the radar's reminder is due. */
export const CANCEL_REMINDER_LEAD_HOURS = 48;

/**
 * The reminder's due date, from the STORED deadline: the calendar date, in the
 * deadline's own zone, 48 hours before it — never earlier than today in that
 * zone. Derived here rather than trusted from the client, so whatever the
 * client computed against a stale view cannot become the stored due date.
 */
export function cancelReminderDueOn(
  cancelBy: string,
  cancelByTz: string | null,
  now = new Date(),
): string {
  const localDate = (at: Date) => {
    try {
      return new Intl.DateTimeFormat("en-CA", {
        timeZone: cancelByTz ?? "UTC",
        year: "numeric",
        month: "2-digit",
        day: "2-digit",
      }).format(at);
    } catch {
      return at.toISOString().slice(0, 10);
    }
  };
  const due = localDate(new Date(Date.parse(cancelBy) - CANCEL_REMINDER_LEAD_HOURS * 3_600_000));
  const today = localDate(now);
  return due < today ? today : due;
}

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
  async create(
    input: CreateChecklistInput,
    options?: ChecklistTripScopeOptions,
  ): Promise<ChecklistItem> {
    return (await this.createIdempotent(input, options)).item;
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
    options?: ChecklistTripScopeOptions,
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
    // screen.
    assertCalendarDate("dueOn", input.dueOn);

    // NotFoundError, not TenantScopeError: an id the caller supplied that
    // isn't in this household is a 404, exactly as TripRepo.addTraveler
    // treats it. TenantScopeError means "this repository is written wrong"
    // and mapError() deliberately answers 500 "Internal error" for it, which
    // would hide a perfectly ordinary bad-id request behind a server fault.
    if (!options?.sharedTripAuthorized) {
      const trip = await this.get<{ id: string }>(
        "SELECT id FROM trip WHERE {scope} AND id = ?2",
        input.tripId,
      );
      if (!trip) throw new NotFoundError("Trip not found in this household");
    }

    if (input.personId) {
      await this.requireVisiblePerson(input.personId);
      const person = await this.get<{ id: string }>(
        "SELECT id FROM person WHERE {scope} AND id = ?2",
        input.personId,
      );
      if (!person) throw new NotFoundError("Person not found in this household");
    }

    let dedupeKey: string | null = null;
    let dueOn = input.dueOn;
    if (input.cancelReminderBookingId !== undefined) {
      if (input.expectedCancelBy === undefined) {
        throw new ValidationError("A cancellation reminder needs the deadline it was created from");
      }
      const booking = await this.get<{
        id: string;
        trip_id: string;
        cancel_by: string | null;
        cancel_by_tz: string | null;
      }>(
        // #96: only this household's own bookings; another household's row
        // on a shared trip is not something to be reminded about here.
        "SELECT id, trip_id, cancel_by, cancel_by_tz FROM booking WHERE {scope} AND id = ?2 AND owner_household_id = household_id",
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
      if (booking.cancel_by !== input.expectedCancelBy) {
        throw new ConflictError(
          "This booking's cancellation deadline has changed since this page loaded. Reload to see the new deadline.",
        );
      }
      dedupeKey = cancelReminderKey(booking.id, booking.cancel_by);
      dueOn = cancelReminderDueOn(booking.cancel_by, booking.cancel_by_tz);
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
        due_on: dueOn ?? null,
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

  async listByTrip(tripId: string, options?: ChecklistTripScopeOptions): Promise<ChecklistItem[]> {
    if (!options?.sharedTripAuthorized) {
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
          : await this.get<{ id: string }>("SELECT id FROM trip WHERE {scope} AND id = ?2", tripId);
      if (!trip) throw new NotFoundError("Trip not found in this household");
    }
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

  async update(id: string, input: UpdateChecklistInput): Promise<ChecklistItem> {
    this.requireWrite();
    const existing = await this.findById(id);
    if (!existing) {
      throw new NotFoundError("Checklist item not found in this household");
    }

    let nextLabel = existing.label;
    if (input.label !== undefined) {
      const trimmed = input.label.trim();
      if (trimmed === "") {
        throw new ValidationError("label must be a non-empty string");
      }
      nextLabel = trimmed;
    }

    let nextDueOn = existing.dueOn;
    if (input.dueOn !== undefined) {
      if (input.dueOn !== null) {
        assertCalendarDate("dueOn", input.dueOn);
      }
      nextDueOn = input.dueOn;
    }

    let nextPersonId = existing.personId;
    if (input.personId !== undefined) {
      if (input.personId !== null) {
        await this.requireVisiblePerson(input.personId);
        const person = await this.get<{ id: string }>(
          "SELECT id FROM person WHERE {scope} AND id = ?2",
          input.personId,
        );
        if (!person) throw new NotFoundError("Person not found in this household");
      }
      nextPersonId = input.personId;
    }

    await this.run(
      "UPDATE checklist_item SET label = ?2, person_id = ?3, due_on = ?4 WHERE {scope} AND id = ?5",
      nextLabel,
      nextPersonId,
      nextDueOn,
      id,
    );

    const updated = await this.findById(id);
    if (!updated) throw new Error("Checklist item disappeared immediately after update");
    return updated;
  }

  async delete(id: string): Promise<void> {
    this.requireWrite();
    if (!(await this.findById(id))) {
      throw new NotFoundError("Checklist item not found in this household");
    }
    await this.run("DELETE FROM checklist_item WHERE {scope} AND id = ?2", id);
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
