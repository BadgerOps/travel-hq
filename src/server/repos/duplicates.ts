import { ConflictError, ForbiddenError, NotFoundError, ValidationError } from "./base.js";
import { newId } from "../ids.js";

/** A plain column name, safe to interpolate. */
const SNAPSHOT_COLUMN = /^[a-z_][a-z0-9_]*$/;

/** booking's columns, from pragma_table_info (loaded once per isolate). */
let bookingColumns: string[] | null = null;

/**
 * An exact, whole-row fingerprint: one flat json_array() over every column
 * in schema order. JSON keeps NULL, numbers and strings distinct (null vs
 * "null", 1 vs "1"), and a single function call stays far below SQLite's
 * expression-depth limit that a chain of `||` would hit.
 */
function fingerprintSql(alias: string): string {
  if (!bookingColumns) throw new Error("booking columns not loaded");
  return `json_array(${bookingColumns.map((column) => `${alias}.${column}`).join(", ")})`;
}
import { BookingAwareRepo } from "./booking.js";
import type { Booking, BookingRow, BookingStatus } from "./booking.js";
import { confirmationRef, matchableConfirmation } from "./confirmation.js";
import { isTripEnvelope, isV2Envelope } from "../crypto/envelope.js";
import { findDuplicates, pairKey } from "../dedupe.js";
import type { DuplicateCandidate, DuplicateGroup } from "../dedupe.js";
import { log } from "../logging.js";
import { parseDetails } from "../schemas/booking-kinds.js";
import { isRefundability } from "../schemas/cancellation.js";
import { isValidInstant, isValidTimezone } from "../time.js";

/**
 * A duplicate group as the trip page receives it: the matcher's verdict plus
 * the full (masked) bookings, so the review UI can show what actually differs
 * between them without a second round-trip.
 */
export type TripDuplicateGroup = {
  reason: DuplicateGroup["reason"];
  confidence: DuplicateGroup["confidence"];
  bookings: Booking[];
  /**
   * Which booking to keep, unless the human picks otherwise: the most complete
   * one. Merging fills the keeper's blanks from the others, so this only
   * decides which id survives and which title wins — but starting from the
   * fullest row means the common case needs no thought at all.
   */
  suggestedKeepId: string;
};

/** Status precedence when a merge collapses rows that disagree. */
const STATUS_RANK: Record<BookingStatus, number> = {
  cancelled: 0,
  draft: 1,
  planned: 2,
  booked: 3,
};

/**
 * Finds and resolves bookings in one trip that describe the same real event.
 *
 * The matching rules are in ../dedupe.ts and are pure; everything here is the
 * part that needs the database: household scoping, decrypting confirmation
 * numbers (the strongest signal in both directions, and unreadable in SQL),
 * and applying a merge atomically.
 */
export class DuplicateRepo extends BookingAwareRepo {
  /** Matches only the caller household's own rows and pins a collaborator to its trip (#96). */
  static override readonly collaborationAware = true;

  async forTrip(tripId: string): Promise<TripDuplicateGroup[]> {
    // Only the caller household's own bookings are candidates (#96): they are
    // the only ones it could merge or dismiss, and matching would otherwise
    // compare (and hint at) another household's rows.
    const rows = (await this.tripBookings(tripId)).filter((row) => this.ownsRow(row));
    if (rows.length < 2) return [];

    const candidates: DuplicateCandidate[] = await Promise.all(
      rows.map(async (row) => ({
        id: row.id,
        kind: row.kind,
        title: row.title,
        location: row.location,
        startsAt: row.starts_at,
        // Decrypted for the comparison only. It is never put on a response:
        // the Bookings below carry the same masked value every other endpoint
        // returns, and unmasking stays behind the audited reveal route.
        // Unreadable rows degrade to no-signal instead of failing the request
        // — see matchableConfirmation.
        confirmation: await this.matchable(row),
      })),
    );

    const groups = findDuplicates(candidates, await this.dismissedPairs());
    if (groups.length === 0) return [];

    const peopleByBooking = await this.personIdsByBooking(rows.map((row) => row.id));
    const byId = new Map(rows.map((row) => [row.id, row]));

    const resolved: TripDuplicateGroup[] = [];
    for (const group of groups) {
      // Matching tolerates an unreadable confirmation (above); *rendering* a
      // group cannot. A group is a claim that these specific bookings are the
      // same event, and the UI's merge action needs every member on screen to
      // be honest about it — so a member that will not convert drops its whole
      // group rather than showing a partial one the reviewer would act on.
      // allSettled, not all: when two members of a group are unreadable,
      // Promise.all adopts the first rejection and leaves the second one
      // unhandled, which workerd's rejection tracker reports as an error even
      // though this code handled it. allSettled has no such window.
      const settled = await Promise.allSettled(
        group.bookingIds.map((id) => {
          const row = byId.get(id)!;
          return this.bookingFrom(row, peopleByBooking.get(id) ?? []);
        }),
      );
      const failed = settled.find((result) => result.status === "rejected");
      if (failed) {
        log.warn("unrenderable_duplicate_group", {
          tripId,
          bookingIds: group.bookingIds,
          reason: (failed as PromiseRejectedResult).reason?.constructor?.name ?? "unknown",
        });
        continue;
      }
      const bookings = settled.map((result) => (result as PromiseFulfilledResult<Booking>).value);
      resolved.push({
        reason: group.reason,
        confidence: group.confidence,
        bookings,
        suggestedKeepId: mostComplete(bookings).id,
      });
    }
    return resolved;
  }

  /**
   * Collapses `mergeIds` into `keepId` and deletes them.
   *
   * Fill-the-blanks, never overwrite: a field the keeper already has wins,
   * and a field it lacks is taken from the first merged booking that has one.
   * That is the only rule under which merging cannot lose information the two
   * rows disagreed about — the alternative, letting the "newer" row win field
   * by field, silently discards a confirmation number or a cost the older
   * import got right. Timestamps and their zones move as pairs (a time without
   * its IANA zone renders every cross-timezone itinerary wrong), as do points
   * and their program.
   *
   * Travelers are unioned rather than replaced, the strongest status wins
   * (having booked one of two duplicate rows means the event is booked), and
   * any import draft that produced a merged booking is re-pointed at the
   * survivor so email provenance is not orphaned.
   *
   * The cancellation facts and the paying card (#87/#89) follow the same
   * fill-the-blanks rule. The deadline and its zone move as one pair, and a
   * source value is only carried if it is still valid — a malformed legacy
   * deadline, an unknown refundability word, or a card id that is no longer
   * one of this household's cards stays behind rather than aborting the whole
   * merge (the same-household trigger on paid_with_card_id would otherwise
   * roll the batch back).
   */
  async merge(tripId: string, keepId: string, mergeIds: string[]): Promise<Booking> {
    this.requireWrite();

    const targets = [...new Set(mergeIds)].filter((id) => id !== keepId);
    if (targets.length === 0) {
      throw new ValidationError("Choose at least one other booking to merge in");
    }

    await this.loadFingerprintColumns();
    const rows = await this.tripBookings(tripId, true);
    const byId = new Map(rows.map((row) => [row.id, row]));
    const keeper = byId.get(keepId);
    if (!keeper) throw new NotFoundError("Booking not found in this trip");
    // #96: a merge rewrites one row and DELETES the others, so every row in
    // it must be the caller household's own. Another household's shared row
    // is refused outright (403) -- and its private rows were never visible.
    if (!this.ownsRow(keeper)) {
      throw new ForbiddenError("Only bookings your household added can be merged");
    }
    const merged = targets.map((id) => {
      const row = byId.get(id);
      if (!row) throw new NotFoundError("Booking not found in this trip");
      if (this.ownerOf(row) !== this.ownerOf(keeper)) {
        throw new ForbiddenError("Bookings that belong to different households can't be merged");
      }
      if (row.kind !== keeper.kind) {
        // Details are validated per kind, so a cross-kind merge would have to
        // either drop the details or write a shape parseDetails() rejects.
        // Neither is a merge; it is two different events the human should
        // handle by hand.
        throw new ValidationError("Only bookings of the same kind can be merged");
      }
      return row;
    });

    // A merge rewrites the survivor's paid_with_card_id and deletes the other
    // rows — so it can copy a card link onto a booking, drop one, or pick one
    // of two conflicting cards. That is a change to household payment
    // records, which a trip guest may not make directly (BookingRepo answers
    // 403) and must not be able to make by merging either. Refused before any
    // write, whenever any booking involved carries a card link.
    if (
      !this.canSeeHouseholdCards() &&
      [keeper, ...merged].some(
        (row) => row.paid_with_card_id !== null && row.paid_with_card_id !== undefined,
      )
    ) {
      throw new ForbiddenError(
        "Only household members may merge bookings that record which card paid for them",
      );
    }

    // The caller (owner) household's cards, never the trip household's (#96).
    const householdCards = new Set(
      (
        await this.unscoped<{ id: string }>(
          "card ids pinned to the caller's own household, to validate a carried card link",
          "SELECT id FROM card WHERE household_id = ?",
          this.callerHouseholdId,
        )
      ).map((c) => c.id),
    );
    const patch = mergePatch(keeper, merged, householdCards);
    patch.confirmationNumber = await this.rebindConfirmation(
      keeper,
      merged,
      patch.confirmationNumber,
    );
    const householdId = this.ctx.householdId;
    const owner = this.callerHouseholdId;

    // #96 / atomic merge: statement 0 writes a one-off CLAIM only if every
    // row is still exactly as this merge read it (owner, sharing state,
    // confirmation number) and the caller's live authority still holds.
    // Every later statement requires that claim, so if anything moved in
    // between -- a concurrent un-share, an edit, a removal -- the batch moves
    // no association and deletes no source booking, and the caller gets 409.
    const claimId = newId();
    const claimed = " AND EXISTS (SELECT 1 FROM write_claim mc WHERE mc.id = ?)";
    const fence = this.writerFence(tripId, "anon");
    // The claim compares EVERY stored column of the keeper and of every
    // source -- not just the few the merge reasons about. The patch above is
    // built from the whole snapshot (cost, points, card, times, details,
    // cancellation terms, ...), so a concurrent edit to ANY of them must make
    // the merge refuse (409) rather than overwrite or delete the newer value.
    // Compared as a whole-row fingerprint read in the SAME query as the
    // snapshot. The expected (id, fingerprint) pairs travel as ONE JSON
    // parameter checked through json_each, so the statement binds the same
    // handful of parameters however many bookings are merged (D1 caps a
    // statement at 100 bound parameters).
    const fingerprintOf = (row: BookingRow) =>
      (row as unknown as { merge_fingerprint?: string }).merge_fingerprint;
    const expected = [keeper, ...merged].map((row) => {
      const fingerprint = fingerprintOf(row);
      if (typeof fingerprint !== "string")
        throw new Error("Merge snapshot is missing its fingerprint");
      return [row.id, fingerprint];
    });
    const expectedJson = JSON.stringify(expected);
    const targetsJson = JSON.stringify(targets);
    const targetSet = "(SELECT value FROM json_each(?))";
    // Every expected row must match exactly -- same household, trip and
    // owner, same fingerprint -- and the ids must be distinct, so the count
    // proves the whole set.
    const rowGuard = `(SELECT COUNT(*) FROM json_each(?) e JOIN booking g ON g.id = json_extract(e.value, '$[0]')
          WHERE g.household_id = ? AND g.trip_id = ? AND g.owner_household_id = ?
            AND ${fingerprintSql("g")} = json_extract(e.value, '$[1]')) = ?
      AND (SELECT COUNT(DISTINCT json_extract(value, '$[0]')) FROM json_each(?)) = ?`;
    const rowParams = [
      expectedJson,
      householdId,
      tripId,
      owner,
      expected.length,
      expectedJson,
      expected.length,
    ];

    const statements: { sql: string; params: unknown[] }[] = [
      {
        sql: `INSERT INTO write_claim (id, household_id, kind, subject_id, created_at)
              SELECT ?, ?, 'duplicate_merge', ?, ? WHERE ${rowGuard}${fence.sql}`,
        params: [
          claimId,
          householdId,
          keepId,
          new Date().toISOString(),
          ...rowParams,
          ...fence.params,
        ],
      },
      {
        sql: `UPDATE booking
                 SET location = ?, starts_at = ?, starts_at_tz = ?,
                     ends_at = ?, ends_at_tz = ?, confirmation_number = ?,
                     cost_cents = ?, points_used = ?, points_program = ?,
                     source_inbound_email_id = ?, status = ?, details = ?,
                     cancel_by = ?, cancel_by_tz = ?, refundability = ?,
                     cancellation_terms = ?, paid_with_card_id = ?
               WHERE id = ? AND household_id = ? AND trip_id = ? AND owner_household_id = ?
                 AND visibility = ? AND share_confirmation = ?${claimed}`,
        params: [
          patch.location,
          patch.startsAt,
          patch.startsAtTz,
          patch.endsAt,
          patch.endsAtTz,
          patch.confirmationNumber,
          patch.costCents,
          patch.pointsUsed,
          patch.pointsProgram,
          patch.sourceInboundEmailId,
          patch.status,
          patch.details,
          patch.cancelBy,
          patch.cancelByTz,
          patch.refundability,
          patch.cancellationTerms,
          patch.paidWithCardId,
          keepId,
          householdId,
          tripId,
          owner,
          keeper.visibility ?? "private",
          keeper.share_confirmation ?? 0,
          claimId,
        ],
      },
      // The travelers of every merged booking become travelers of the
      // survivor. Dropping them instead would quietly remove people from the
      // day view, which is the one thing this whole feature exists to keep
      // honest.
      {
        sql: `INSERT OR IGNORE INTO booking_person (booking_id, person_id)
              SELECT ?, person_id FROM booking_person
               WHERE booking_id IN ${targetSet}${claimed}`,
        params: [keepId, targetsJson, claimId],
      },
      // draft_booking.booking_id is ON DELETE SET NULL, so without this the
      // accepted draft that created a merged booking would keep its
      // `accepted` status pointing at nothing, and the source email behind the
      // surviving booking would be unrecoverable from that side.
      {
        sql: `UPDATE draft_booking
                 SET booking_id = ?
               WHERE household_id = ? AND booking_id IN ${targetSet}${claimed}`,
        params: [keepId, owner, targetsJson, claimId],
      },
      {
        sql: `DELETE FROM booking
               WHERE household_id = ? AND trip_id = ? AND owner_household_id = ? AND id IN ${targetSet}${claimed}`,
        params: [householdId, tripId, owner, targetsJson, claimId],
      },
      {
        sql: "DELETE FROM write_claim WHERE id = ?",
        params: [claimId],
      },
    ];

    const results = await this.unscopedBatchRun(
      "atomic duplicate merge: fold prevalidated in-household bookings of one prevalidated in-household trip into one survivor; every statement re-asserts household_id and requires this merge's claim",
      statements,
    );
    if ((results[0]?.meta?.changes ?? 0) !== 1) {
      await this.raiseLostWrite(tripId);
    }

    const result = await this.visibleRow(keepId);
    if (!result) throw new Error("Merged booking disappeared immediately after the merge");
    return this.bookingFrom(result, await this.personIdsFor(keepId));
  }

  /**
   * A confirmation number moved onto the survivor from a merged row has to be
   * re-sealed for the survivor (issue #95). v2 envelopes are AAD-bound to
   * `booking:<id>:confirmation_number`, so the stored bytes of booking B do
   * not open as booking A's — copying them verbatim, which was correct for v1,
   * would make the merged confirmation number permanently unreadable.
   *
   * A value already on the keeper, and a legacy v1 envelope (no AAD), are
   * carried as-is. Anything else that cannot be opened AND re-sealed aborts
   * the merge with a ConflictError. This runs before the batch is even built,
   * so an abort leaves both rows exactly as they were: carrying the source
   * ciphertext over and then deleting its row would leave a value whose AAD
   * names a booking that no longer exists — unrecoverable even once the key
   * problem (a D1 blip, a rotated KEK) is fixed. A retry after the transient
   * failure merges normally.
   */
  private async rebindConfirmation(
    keeper: BookingRow,
    merged: BookingRow[],
    stored: string | null,
  ): Promise<string | null> {
    if (stored === null || keeper.confirmation_number === stored) {
      return stored;
    }
    const keeperSharing = this.rowSharing(keeper);
    const keeperWantsTrip =
      keeperSharing.visibility === "shared" && keeperSharing.shareConfirmation;
    // A legacy v1 envelope carries no AAD and may move as-is -- unless the
    // keeper is shared, where only a trip-key envelope may live (#96).
    if (!isV2Envelope(stored) && !isTripEnvelope(stored) && !keeperWantsTrip) {
      return stored;
    }
    const source = merged.find((row) => row.confirmation_number === stored);
    try {
      if (!source) throw new Error("moved confirmation has no source row");
      const plaintext = isTripEnvelope(stored)
        ? await (await this.tripCipher(this.ring, source.trip_id)).open(
            confirmationRef(source.id),
            stored,
          )
        : await this.cipher().open(confirmationRef(source.id), stored);
      return await this.sealOwnConfirmation(keeper.trip_id, keeper.id, plaintext, keeperSharing);
    } catch (err) {
      log.warn("unreadable_confirmation", {
        bookingId: source?.id ?? keeper.id,
        reason: (err as Error)?.constructor?.name ?? "unknown",
        usage: "duplicate_merge",
      });
      throw new ConflictError(
        "A confirmation number on one of these bookings could not be moved securely, " +
          "so nothing was merged. Try again; if it keeps happening, clear that booking's " +
          "confirmation number first.",
      );
    }
  }

  /**
   * Records "these are not the same event" for every pair among `bookingIds`,
   * so the matcher stops reporting them. Idempotent: dismissing a pair twice
   * (or in the other order) is one row.
   */
  async dismiss(tripId: string, bookingIds: string[]): Promise<void> {
    this.requireWrite();
    const unique = [...new Set(bookingIds)];
    if (unique.length < 2) {
      throw new ValidationError("Dismissing a duplicate needs at least two bookings");
    }

    const rows = await this.tripBookings(tripId);
    const byId = new Map(rows.map((row) => [row.id, row]));
    for (const id of unique) {
      const row = byId.get(id);
      if (!row) throw new NotFoundError("Booking not found in this trip");
      if (!this.ownsRow(row)) {
        throw new ForbiddenError("Only bookings your household added can be marked as distinct");
      }
    }

    const now = new Date().toISOString();
    const statements: { sql: string; params: unknown[] }[] = [];
    for (let i = 0; i < unique.length; i++) {
      for (let j = i + 1; j < unique.length; j++) {
        const [lo, hi] = [unique[i]!, unique[j]!].sort();
        statements.push({
          sql: `INSERT OR IGNORE INTO booking_duplicate_dismissal
                  (household_id, booking_id_lo, booking_id_hi, dismissed_at)
                VALUES (?, ?, ?, ?)`,
          params: [this.ctx.householdId, lo, hi, now],
        });
      }
    }
    await this.unscopedBatchRun(
      "duplicate dismissal: one row per pair of prevalidated in-household bookings; household_id is bound from the context, never the caller",
      statements,
    );
  }

  /**
   * The trip's live bookings. Cancelled rows are excluded for the same reason
   * BookingRepo.listByTrip excludes them — they are not part of the trip, and
   * pairing a cancelled row with its replacement would report a duplicate on
   * every trip where a booking was rebooked.
   */
  /**
   * Every column of `booking`, read from the schema itself so a column added
   * later is covered by the merge fingerprint without anyone remembering to.
   */
  private async loadFingerprintColumns(): Promise<void> {
    if (bookingColumns) return;
    const rows = await this.unscoped<{ name: string; cid: number }>(
      "schema metadata: the booking table's column names, no row data",
      "PRAGMA table_info(booking)",
    );
    const names = [...rows].sort((a, b) => a.cid - b.cid).map((r) => r.name);
    if (names.length === 0 || names.some((n) => !SNAPSHOT_COLUMN.test(n))) {
      throw new Error("Unexpected booking schema");
    }
    bookingColumns = names;
  }

  private async tripBookings(tripId: string, withFingerprint = false): Promise<BookingRow[]> {
    this.assertCollaborationTrip(tripId);
    const trip = await this.get<{ id: string }>(
      "SELECT id FROM trip WHERE {scope} AND id = ?2",
      tripId,
    );
    if (!trip) throw new NotFoundError("Trip not found in this household");

    const v = this.visibleSql("", 3);
    return this.all<BookingRow>(
      `SELECT *${withFingerprint ? `, ${fingerprintSql("booking")} AS merge_fingerprint` : ""} FROM booking
        WHERE {scope} AND trip_id = ?2
          AND status != 'cancelled'${v.sql}
        ORDER BY starts_at IS NULL, starts_at, id`,
      tripId,
      ...v.params,
    );
  }

  /** A confirmation number for matching only: own rows, never another household's. */
  private async matchable(row: BookingRow): Promise<string | null> {
    if (row.confirmation_number !== null && isTripEnvelope(row.confirmation_number)) {
      try {
        return await this.visibleConfirmation(row);
      } catch {
        return null;
      }
    }
    return await matchableConfirmation(this.cipher(), row.confirmation_number, row.id);
  }

  private async dismissedPairs(): Promise<Set<string>> {
    const rows = await this.all<{ booking_id_lo: string; booking_id_hi: string }>(
      "SELECT booking_id_lo, booking_id_hi FROM booking_duplicate_dismissal WHERE {scope}",
    );
    return new Set(rows.map((row) => pairKey(row.booking_id_lo, row.booking_id_hi)));
  }
}

type MergePatch = {
  location: string | null;
  startsAt: string | null;
  startsAtTz: string | null;
  endsAt: string | null;
  endsAtTz: string | null;
  confirmationNumber: string | null;
  costCents: number | null;
  pointsUsed: number | null;
  pointsProgram: string | null;
  sourceInboundEmailId: string | null;
  status: BookingStatus;
  details: string;
  cancelBy: string | null;
  cancelByTz: string | null;
  refundability: string | null;
  cancellationTerms: string | null;
  paidWithCardId: string | null;
};

/**
 * The survivor's post-merge column values. Every scalar is "the keeper's, or
 * the first merged row that has one" — see merge()'s doc comment for why
 * fill-the-blanks is the only lossless rule here.
 */
function mergePatch(
  keeper: BookingRow,
  merged: BookingRow[],
  householdCards: ReadonlySet<string>,
): MergePatch {
  const ordered = [keeper, ...merged];
  const firstOf = <K extends keyof BookingRow>(column: K): BookingRow[K] | null =>
    ordered.find((row) => row[column] !== null && row[column] !== "")?.[column] ?? null;

  // A timestamp and its IANA zone are one value in two columns: taking the
  // start from one row and its zone from another would produce a time that
  // renders in the wrong place. Take the pair from the first row that has both.
  const start = ordered.find((row) => row.starts_at !== null && row.starts_at_tz !== null);
  const end = ordered.find((row) => row.ends_at !== null && row.ends_at_tz !== null);

  const points = ordered.find((row) => row.points_used !== null);

  // The deadline pair, from the first row whose pair is complete AND valid.
  const deadline = ordered.find(
    (row) =>
      typeof row.cancel_by === "string" &&
      typeof row.cancel_by_tz === "string" &&
      isValidInstant(row.cancel_by) &&
      isValidTimezone(row.cancel_by_tz),
  );
  const terms = ordered.find(
    (row) => typeof row.cancellation_terms === "string" && row.cancellation_terms.trim() !== "",
  );

  return {
    location: firstOf("location"),
    startsAt: start?.starts_at ?? null,
    startsAtTz: start?.starts_at_tz ?? null,
    endsAt: end?.ends_at ?? null,
    endsAtTz: end?.ends_at_tz ?? null,
    // Copied as the stored envelope, not re-encrypted: the plaintext is never
    // needed to move a confirmation number from one row to another.
    confirmationNumber: firstOf("confirmation_number"),
    costCents: ordered.find((row) => row.cost_cents !== null)?.cost_cents ?? null,
    pointsUsed: points?.points_used ?? null,
    pointsProgram: points?.points_program ?? null,
    sourceInboundEmailId: firstOf("source_inbound_email_id"),
    status: ordered.reduce(
      (best, row) => (STATUS_RANK[row.status] > STATUS_RANK[best] ? row.status : best),
      keeper.status,
    ),
    details: JSON.stringify(mergeDetails(keeper, merged)),
    cancelBy: deadline?.cancel_by ?? null,
    cancelByTz: deadline?.cancel_by_tz ?? null,
    refundability: ordered.find((row) => isRefundability(row.refundability))?.refundability ?? null,
    cancellationTerms: terms?.cancellation_terms ?? null,
    paidWithCardId:
      ordered.find(
        (row) =>
          typeof row.paid_with_card_id === "string" && householdCards.has(row.paid_with_card_id),
      )?.paid_with_card_id ?? null,
  };
}

/**
 * Per-kind details, filled in the same direction as the columns: a key the
 * keeper is missing (or has empty) is taken from a merged row. Re-validated
 * through parseDetails so a merge can never write a shape the kind's schema
 * rejects — if the fill produces something invalid, the keeper's own details
 * stand.
 */
function mergeDetails(keeper: BookingRow, merged: BookingRow[]): unknown {
  const own = safeParseJson(keeper.details);
  if (!isRecord(own)) return own;

  const filled: Record<string, unknown> = { ...own };
  for (const row of merged) {
    const other = safeParseJson(row.details);
    if (!isRecord(other)) continue;
    for (const [key, value] of Object.entries(other)) {
      const current = filled[key];
      if (current === undefined || current === null || current === "") {
        filled[key] = value;
      }
    }
  }

  try {
    return parseDetails(keeper.kind, filled);
  } catch {
    return own;
  }
}

/**
 * The group's default keeper: the row carrying the most information, so the
 * merge has the least left to fill in. Ties break on status (a booked row is
 * the one someone has actually acted on) and then on id, so the suggestion is
 * stable across reloads rather than depending on row order.
 */
function mostComplete(bookings: Booking[]): Booking {
  const score = (b: Booking): number =>
    [
      b.location,
      b.startsAt,
      b.endsAt,
      b.confirmationNumberMasked,
      b.costCents,
      b.pointsUsed,
    ].filter((value) => value !== null && value !== "").length + b.personIds.length;

  return [...bookings].sort((a, b) => {
    const byScore = score(b) - score(a);
    if (byScore !== 0) return byScore;
    const byStatus = STATUS_RANK[b.status] - STATUS_RANK[a.status];
    if (byStatus !== 0) return byStatus;
    return a.id < b.id ? -1 : 1;
  })[0]!;
}

function safeParseJson(value: string): unknown {
  try {
    return JSON.parse(value);
  } catch {
    return {};
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}
