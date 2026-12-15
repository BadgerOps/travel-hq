import {
  TenantRepo,
  ForbiddenError,
  NotFoundError,
  ValidationError,
  householdRoleOf,
  ACCESS_CHANGED,
} from "./base.js";
import type { HouseholdContext } from "./base.js";
import { Keyring, mask, assertNotMasked, isTripEnvelope } from "../crypto/envelope.js";
import { confirmationRef, sealConfirmation } from "./confirmation.js";
import { householdCipher } from "./household-key.js";
import type { HouseholdCipher } from "../crypto/envelope.js";
import { newId } from "../ids.js";
import { BOOKING_KINDS, parseDetails } from "../schemas/booking-kinds.js";
import { isValidLatitude, isValidLongitude, resolveBookingAddress } from "../../shared/location.js";
import {
  assertBookingTiming,
  assertCancelByPaired,
  assertCancellationTerms,
  assertNonNegativeAmount,
  assertRefundability,
  isRefundability,
  REFUNDABILITY_VALUES,
} from "./validation.js";
import type { Refundability } from "./validation.js";

export { REFUNDABILITY_VALUES };
export type { Refundability };

/**
 * Exported as a value, not only a type: the status route's Zod enum and the
 * booking dialog's segmented control both need the list at runtime, and
 * writing it out a second time is how one of them ends up accepting a status
 * the CHECK constraint on `booking.status` rejects.
 */
export const BOOKING_STATUSES = ["draft", "planned", "booked", "cancelled"] as const;

export type BookingStatus = (typeof BOOKING_STATUSES)[number];

/**
 * Kept in sync by hand with the CHECK on `booking.reminder_mode`
 * (migrations/0017_notifications.sql). THREE states, not two: `0` is a
 * legitimate lead time meaning "remind me at the start", so it cannot double
 * as "never remind me" — `off` has to be its own word. `inherit` means the
 * booking has no opinion and follows the account's default, so changing that
 * default keeps moving every booking that was never customised.
 *
 * Declared here, next to BOOKING_STATUSES, rather than in
 * repos/notification.ts (which re-exports it): it is a column of `booking`,
 * and putting it there would make booking.ts import notification.ts, which
 * imports itinerary.ts, which imports booking.ts.
 */
export const REMINDER_MODES = ["inherit", "custom", "off"] as const;

export type ReminderMode = (typeof REMINDER_MODES)[number];

/** The Private <-> Shared slider (#96). Kept in sync with the CHECK in 0026. */
export const VISIBILITIES = ["private", "shared"] as const;
export type Visibility = (typeof VISIBILITIES)[number];

/**
 * What the owner household chose to share. `private` never shares cost or
 * confirmation, whatever the two flags were set to -- normalizeSharing() is
 * the one place that rule lives, and migration 0026's triggers back it up.
 */
export type SharingInput = {
  visibility?: Visibility;
  shareCost?: boolean;
  shareConfirmation?: boolean;
};

export type Sharing = { visibility: Visibility; shareCost: boolean; shareConfirmation: boolean };

export function normalizeSharing(input: SharingInput | undefined, fallback?: Sharing): Sharing {
  const visibility = input?.visibility ?? fallback?.visibility ?? "private";
  if (!(VISIBILITIES as readonly string[]).includes(visibility)) {
    throw new ValidationError("visibility must be private or shared");
  }
  if (visibility === "private") return { visibility, shareCost: false, shareConfirmation: false };
  return {
    visibility,
    shareCost: input?.shareCost ?? fallback?.shareCost ?? false,
    shareConfirmation: input?.shareConfirmation ?? fallback?.shareConfirmation ?? false,
  };
}

/**
 * Ceiling on a custom lead time: a week. Not arbitrary — it is what bounds
 * the candidate window the reminder sweep has to scan
 * (NotificationRepo.findDueReminders), so an unbounded lead here would be an
 * unbounded query there.
 */
export const MAX_REMINDER_LEAD_MINUTES = 7 * 24 * 60;

function assertReminderMode(mode: string): ReminderMode {
  if (!(REMINDER_MODES as readonly string[]).includes(mode)) {
    throw new ValidationError(`reminderMode must be one of ${REMINDER_MODES.join(", ")}`);
  }
  return mode as ReminderMode;
}

/**
 * 0 is legal and means "at the start" — the whole reason `off` is a separate
 * mode rather than a sentinel number. Negative is not: a reminder AFTER
 * departure is a bug in the caller, not a feature.
 */
function assertReminderLeadMinutes(value: number | null): number | null {
  if (value === null) return null;
  if (!Number.isInteger(value) || value < 0 || value > MAX_REMINDER_LEAD_MINUTES) {
    throw new ValidationError(
      `reminderLeadMinutes must be a whole number of minutes from 0 to ${MAX_REMINDER_LEAD_MINUTES}`,
    );
  }
  return value;
}

export type Booking = {
  id: string;
  tripId: string;
  sourceInboundEmailId: string | null;
  kind: string;
  title: string;
  location: string | null;
  latitude?: number | null;
  longitude?: number | null;
  geocodedAt?: string | null;
  startsAt: string | null;
  startsAtTz: string | null;
  endsAt: string | null;
  endsAtTz: string | null;
  confirmationNumberMasked: string | null;
  costCents: number | null;
  pointsUsed: number | null;
  pointsProgram: string | null;
  status: BookingStatus;
  /**
   * Per-booking override of the account's reminder lead time (#61).
   *
   * Optional in the TYPE, always present in anything `toBooking` produced.
   * `Booking` is re-exported to the client (src/client/api/types.ts) and is
   * therefore also the shape an optimistic update or a test fixture builds by
   * hand, and such a caller has no opinion about reminders. Absent means
   * exactly what 'inherit' means — follow the account default — so the two
   * spellings agree rather than the type forcing a fabricated answer.
   */
  reminderMode?: ReminderMode;
  /** Minutes before `startsAt`; meaningful only when reminderMode is 'custom'. */
  reminderLeadMinutes?: number | null;
  /**
   * The free-cancellation deadline (#87): a UTC instant plus the IANA zone it
   * was stated in, always both or neither. Optional in the TYPE for the same
   * reason as `reminderMode` — a hand-built fixture has no opinion — and
   * always present (possibly null) in anything `toBooking` produced.
   */
  cancelBy?: string | null;
  cancelByTz?: string | null;
  /** Null = not recorded, which is different from "non_refundable". */
  refundability?: Refundability | null;
  /** The policy as written by the property or carrier, free text. */
  cancellationTerms?: string | null;
  /** The household card that paid (#89). Never another household's card. */
  paidWithCardId?: string | null;
  /**
   * Cross-household collaboration (#96). Who owns this row, and what that
   * household chose to share. On a row the caller does NOT own, cost and
   * points are null unless `shareCost`, the confirmation mask is null unless
   * `shareConfirmation`, and the card, people and source email are never
   * present. Optional in the type for hand-built fixtures; always present in
   * anything the server produced.
   */
  ownerHouseholdId?: string;
  ownerHouseholdName?: string | null;
  ownedByViewer?: boolean;
  visibility?: Visibility;
  shareCost?: boolean;
  shareConfirmation?: boolean;
  /** Whether a confirmation number exists THAT THE CALLER MAY SEE (and reveal). */
  hasConfirmation?: boolean;
  details: unknown;
  personIds: string[];
  /** Present only in itinerary responses when a booking spans several days. */
  itineraryPosition?: "start" | "ongoing" | "end";
};

export type BookingSummaryDetails = {
  checkInDate?: string;
  checkOutDate?: string;
};

/**
 * Lightweight booking shape for the dashboard and Trips list (`GET /api/trip-summaries`).
 * Carries only the fields read by TripCard, IdleTripHero, radarEntries, and
 * CancellationRadar — never confirmation numbers, costs, points, cards, or
 * inbound email references.
 */
export type BookingSummary = {
  id: string;
  tripId: string;
  title: string;
  status: BookingStatus;
  startsAt: string | null;
  startsAtTz: string | null;
  endsAt: string | null;
  cancelBy?: string | null;
  cancelByTz?: string | null;
  refundability?: Refundability | null;
  ownedByViewer?: boolean;
  details: BookingSummaryDetails;
  personIds: string[];
};

export type CreateBookingInput = {
  tripId: string;
  sourceInboundEmailId?: string | null;
  kind: string;
  title: string;
  location?: string;
  latitude?: number | null;
  longitude?: number | null;
  startsAt?: string;
  startsAtTz?: string;
  endsAt?: string;
  endsAtTz?: string;
  confirmationNumber?: string;
  costCents?: number;
  pointsUsed?: number;
  pointsProgram?: string;
  status?: BookingStatus;
  reminderMode?: ReminderMode;
  reminderLeadMinutes?: number | null;
  cancelBy?: string | null;
  cancelByTz?: string | null;
  refundability?: Refundability | null;
  cancellationTerms?: string | null;
  paidWithCardId?: string | null;
  /** #96. Defaults to private; only the owner household's owners/admins may share. */
  visibility?: Visibility;
  shareCost?: boolean;
  shareConfirmation?: boolean;
  details: unknown;
};

/**
 * Every field is optional, and the nullable ones are TRI-STATE, exactly as
 * UpdateTripInput and UpdatePersonInput established:
 *
 *   absent / undefined -> leave the stored value exactly as it is
 *   null               -> clear the stored value
 *   value              -> store this new value
 *
 * `title`, `kind` and `status` are non-nullable: a booking must keep a title
 * and a kind, and "no status" is spelled `planned`, never NULL.
 *
 * `details` is NOT tri-state — it is the whole per-kind record, replaced
 * wholesale when supplied, because a deep merge would make it impossible to
 * remove a key that the extractor got wrong.
 *
 * `confirmationNumber` accepts plaintext only. A caller echoing back the
 * masked value it was shown is rejected (see assertNotMasked in create), and
 * `null` clears the stored ciphertext.
 */
export type UpdateBookingInput = {
  kind?: string;
  title?: string;
  location?: string | null;
  latitude?: number | null;
  longitude?: number | null;
  startsAt?: string | null;
  startsAtTz?: string | null;
  endsAt?: string | null;
  endsAtTz?: string | null;
  confirmationNumber?: string | null;
  costCents?: number | null;
  pointsUsed?: number | null;
  pointsProgram?: string | null;
  status?: BookingStatus;
  /** Non-nullable: "no reminder opinion" is spelled 'inherit', never NULL. */
  reminderMode?: ReminderMode;
  /** Tri-state as usual; null clears the custom lead back to unset. */
  reminderLeadMinutes?: number | null;
  /** Tri-state; the EFFECTIVE pair must be both-or-neither (assertCancelByPaired). */
  cancelBy?: string | null;
  cancelByTz?: string | null;
  refundability?: Refundability | null;
  cancellationTerms?: string | null;
  /** Tri-state; a value must name a card in THIS household (404 otherwise). */
  paidWithCardId?: string | null;
  details?: unknown;
};

/**
 * Input key -> column, for the SET clause. The column names come from this
 * fixed map and never from caller-supplied keys, so no request body can reach
 * run() with an identifier of its own choosing — the TripRepo.update pattern.
 *
 * `confirmationNumber` and `details` are deliberately absent: both need a
 * transformation (encryption, per-kind validation) before they can be bound,
 * so they are appended by hand in update().
 */
const UPDATE_COLUMNS = {
  kind: "kind",
  title: "title",
  location: "location",
  latitude: "latitude",
  longitude: "longitude",
  startsAt: "starts_at",
  startsAtTz: "starts_at_tz",
  endsAt: "ends_at",
  endsAtTz: "ends_at_tz",
  costCents: "cost_cents",
  pointsUsed: "points_used",
  pointsProgram: "points_program",
  status: "status",
  reminderMode: "reminder_mode",
  reminderLeadMinutes: "reminder_lead_minutes",
  cancelBy: "cancel_by",
  cancelByTz: "cancel_by_tz",
  refundability: "refundability",
  cancellationTerms: "cancellation_terms",
  paidWithCardId: "paid_with_card_id",
} as const;

/**
 * The raw shape of a `booking` row. Exported so ItineraryRepo can share it
 * rather than maintaining a byte-identical copy of its own — that
 * duplication is exactly what let a column silently vanish from the day
 * view (see `toBooking` below).
 */
export type BookingRow = {
  id: string;
  trip_id: string;
  source_inbound_email_id: string | null;
  kind: string;
  title: string;
  location: string | null;
  latitude?: number | null;
  longitude?: number | null;
  geocoded_at?: string | null;
  starts_at: string | null;
  starts_at_tz: string | null;
  ends_at: string | null;
  ends_at_tz: string | null;
  confirmation_number: string | null;
  cost_cents: number | null;
  points_used: number | null;
  points_program: string | null;
  status: BookingStatus;
  reminder_mode: ReminderMode;
  reminder_lead_minutes: number | null;
  /** Optional only so a pre-0024 row shape (a test fixture) still type-checks. */
  cancel_by?: string | null;
  cancel_by_tz?: string | null;
  refundability?: string | null;
  cancellation_terms?: string | null;
  paid_with_card_id?: string | null;
  /** Optional only so a pre-0026 row shape (a test fixture) still type-checks. */
  household_id?: string;
  owner_household_id?: string | null;
  owner_household_name?: string | null;
  visibility?: string;
  share_cost?: number;
  share_confirmation?: number;
  details: string;
};

/**
 * Maps a raw `booking` row (plus its already-fetched person ids) to the
 * public `Booking` shape. This is THE mapping — BookingRepo and
 * ItineraryRepo both build `Booking`s from `booking` rows, so both call
 * this instead of each carrying their own copy of the same 15-field
 * literal, which is how a newly added column used to end up silently
 * missing from the day view but present in the booking list (or vice
 * versa) with no test failure and no type error.
 *
 * Async: unmasking a stored confirmation number decrypts through the
 * WebCrypto envelope (see `openConfirmation`), which is itself async.
 */
export function toBooking(
  row: BookingRow,
  personIds: string[],
  confirmation: string | null,
): Booking {
  return {
    id: row.id,
    tripId: row.trip_id,
    sourceInboundEmailId: row.source_inbound_email_id,
    kind: row.kind,
    title: row.title,
    location: row.location,
    latitude: typeof row.latitude === "number" ? row.latitude : null,
    longitude: typeof row.longitude === "number" ? row.longitude : null,
    geocodedAt: row.geocoded_at ?? null,
    startsAt: row.starts_at,
    startsAtTz: row.starts_at_tz,
    endsAt: row.ends_at,
    endsAtTz: row.ends_at_tz,
    confirmationNumberMasked: mask(confirmation),
    costCents: row.cost_cents,
    pointsUsed: row.points_used,
    pointsProgram: row.points_program,
    status: row.status,
    // A stored mode the CHECK constraint could not have produced (a
    // hand-edited row, a future value read by an older deploy) falls back to
    // 'inherit' rather than throwing: an unreadable reminder preference must
    // degrade to the account default, never break the booking list.
    reminderMode: (REMINDER_MODES as readonly string[]).includes(row.reminder_mode)
      ? row.reminder_mode
      : "inherit",
    reminderLeadMinutes: row.reminder_lead_minutes,
    cancelBy: row.cancel_by ?? null,
    cancelByTz: row.cancel_by_tz ?? null,
    // Same degrade-don't-throw policy as reminderMode above.
    refundability: isRefundability(row.refundability) ? row.refundability : null,
    cancellationTerms: row.cancellation_terms ?? null,
    paidWithCardId: row.paid_with_card_id ?? null,
    visibility: row.visibility === "shared" ? "shared" : "private",
    shareCost: row.visibility === "shared" && row.share_cost === 1,
    shareConfirmation: row.visibility === "shared" && row.share_confirmation === 1,
    hasConfirmation: confirmation !== null,
    details: JSON.parse(row.details),
    personIds,
  };
}

export type BookingSummaryRow = {
  id: string;
  trip_id: string;
  title: string;
  status: BookingStatus;
  starts_at: string | null;
  starts_at_tz: string | null;
  ends_at: string | null;
  cancel_by?: string | null;
  cancel_by_tz?: string | null;
  refundability?: string | null;
  household_id?: string;
  owner_household_id?: string | null;
  check_in_date: string | null;
  check_out_date: string | null;
};

/**
 * Maps a lightweight summary query row to `BookingSummary` without touching
 * encrypted confirmation numbers or sensitive financial/source columns.
 */
export function toBookingSummary(
  row: BookingSummaryRow,
  ownedByViewer: boolean,
  personIds: string[],
): BookingSummary {
  const details: BookingSummaryDetails = {};
  if (typeof row.check_in_date === "string" && row.check_in_date.length > 0) {
    details.checkInDate = row.check_in_date;
  }
  if (typeof row.check_out_date === "string" && row.check_out_date.length > 0) {
    details.checkOutDate = row.check_out_date;
  }
  return {
    id: row.id,
    tripId: row.trip_id,
    title: row.title,
    status: row.status,
    startsAt: row.starts_at,
    startsAtTz: row.starts_at_tz,
    endsAt: row.ends_at,
    cancelBy: row.cancel_by ?? null,
    cancelByTz: row.cancel_by_tz ?? null,
    refundability: isRefundability(row.refundability) ? row.refundability : null,
    ownedByViewer,
    details,
    personIds: ownedByViewer ? personIds : [],
  };
}

/**
 * Shared base for repositories that read `booking` rows and need the
 * `booking_person` join table alongside them (BookingRepo itself, and
 * ItineraryRepo). Factored out so the join-table lookup — and the `ring`
 * every subclass needs to unmask a confirmation number — exist in exactly
 * one place instead of being copy-pasted per subclass.
 */
export abstract class BookingAwareRepo extends TenantRepo {
  constructor(
    db: D1Database,
    ctx: HouseholdContext,
    protected readonly ring: Keyring,
  ) {
    super(db, ctx);
  }

  /**
   * The CALLER household's cipher (#96): what its own confirmation numbers
   * are sealed with. On a collaborator context this is the collaborating
   * household's DEK, never the trip household's.
   */
  protected cipher(): HouseholdCipher {
    return this.householdCipher(this.ring);
  }

  /** Whose row this is. A pre-0026 fixture row without the column is the trip household's. */
  protected ownerOf(row: Pick<BookingRow, "owner_household_id" | "household_id">): string {
    return row.owner_household_id ?? row.household_id ?? this.ctx.householdId;
  }

  protected ownsRow(row: Pick<BookingRow, "owner_household_id" | "household_id">): boolean {
    return this.ownerOf(row) === this.callerHouseholdId;
  }

  protected rowSharing(
    row: Pick<BookingRow, "visibility" | "share_cost" | "share_confirmation">,
  ): Sharing {
    return normalizeSharing({
      visibility: row.visibility === "shared" ? "shared" : "private",
      shareCost: row.share_cost === 1,
      shareConfirmation: row.share_confirmation === 1,
    });
  }

  /**
   * THE visibility predicate (#96), appended after `{scope}` on every booking
   * read: the caller household's own rows, plus rows another household
   * explicitly slid to Shared -- and, for a collaborating household, only on
   * the one trip its context was minted for. `alias` is the booking table's
   * alias ("" for none); `first` is the first free positional parameter.
   * The OR is parenthesised, so the tenancy guard (which refuses a bare OR at
   * the scope's depth) still holds.
   */
  protected visibleSql(
    alias: string,
    first: number,
  ): { sql: string; params: unknown[]; next: number } {
    const p = alias ? `${alias}.` : "";
    const params: unknown[] = [this.callerHouseholdId];
    let sql = ` AND (${p}owner_household_id = ?${first} OR ${p}visibility = 'shared')`;
    let next = first + 1;
    if (this.ctx.collaboration) {
      sql += ` AND ${p}trip_id = ?${next}`;
      params.push(this.ctx.collaboration.tripId);
      next += 1;
    }
    return { sql, params, next };
  }

  /** A booking the caller may see, by id; undefined for anything else. */
  protected async visibleRow(id: string): Promise<BookingRow | undefined> {
    const v = this.visibleSql("b", 3);
    return await this.get<BookingRow>(
      `SELECT b.*, (SELECT name FROM household h WHERE h.id = b.owner_household_id) AS owner_household_name
         FROM booking b
        WHERE b.{scope} AND b.id = ?2${v.sql}`,
      id,
      ...v.params,
    );
  }

  /**
   * The plaintext confirmation number of `row` IF the caller may see it, for
   * masking or an audited reveal; null when there is none or it is not
   * shared with the caller.
   *
   *   own row, household-sealed      -> the caller's own DEK
   *   own row, trip-sealed (`t1.`)   -> the trip key (the owner shared it)
   *   another household's row        -> ONLY when it is shared with
   *                                     share_confirmation, and ONLY through
   *                                     the trip key. A household-sealed value
   *                                     of another household is never opened.
   */
  protected async visibleConfirmation(row: BookingRow): Promise<string | null> {
    const stored = row.confirmation_number;
    if (stored === null) return null;
    const owned = this.ownsRow(row);
    const sharing = this.rowSharing(row);
    if (!owned && !sharing.shareConfirmation) return null;
    if (isTripEnvelope(stored)) {
      return await (await this.tripCipher(this.ring, row.trip_id)).open(
        confirmationRef(row.id),
        stored,
      );
    }
    if (!owned) return null;
    return await this.cipher().open(confirmationRef(row.id), stored);
  }

  /**
   * Seal a confirmation number the caller household OWNS, under the key its
   * sharing state calls for: the trip key when it is shared with
   * share_confirmation, the caller's own household DEK otherwise.
   */
  protected async sealOwnConfirmation(
    tripId: string,
    bookingId: string,
    plaintext: string,
    sharing: Sharing,
  ): Promise<string> {
    if (sharing.visibility === "shared" && sharing.shareConfirmation) {
      return await (await this.tripCipher(this.ring, tripId)).seal(
        confirmationRef(bookingId),
        plaintext,
      );
    }
    return await sealConfirmation(this.cipher(), bookingId, plaintext);
  }

  /**
   * Whether this caller may see which household card paid for a booking.
   *
   * Card ids are household-private: `/api/cards` is closed to household
   * viewers, and a trip guest — a household viewer temporarily elevated to
   * "admin" for one shared trip — must not learn them either: a leaked id is
   * exactly what a guest would need to probe or re-link the household's
   * cards. So the test is the caller's real HOUSEHOLD role (preserved across
   * the elevation as `householdRole`), plus the effective role for a trip
   * viewer. A household admin acting on a trip keeps full access.
   */
  protected canSeeHouseholdCards(): boolean {
    return this.ctx.role !== "viewer" && householdRoleOf(this.ctx) !== "viewer";
  }

  /**
   * THE way a subclass turns a row into a `Booking` for a response: the
   * shared `toBooking` mapping, then every field the caller may not see
   * removed. Every list, itinerary and duplicate result goes through here, so
   * no read path can forget:
   *
   *   - card id and source email id: only on the caller's own rows, and only
   *     for household writers (canSeeHouseholdCards). Cards and inbound emails
   *     never cross households or leak to trip guests.
   *   - another household's row (#96): people, source email and card always
   *     stripped; cost/points unless that household shared its cost; the
   *     confirmation mask unless it shared its confirmation number.
   */
  protected async bookingFrom(row: BookingRow, personIds: string[]): Promise<Booking> {
    const owned = this.ownsRow(row);
    const booking = toBooking(row, owned ? personIds : [], await this.visibleConfirmation(row));
    booking.ownerHouseholdId = this.ownerOf(row);
    booking.ownerHouseholdName = row.owner_household_name ?? null;
    booking.ownedByViewer = owned;
    if (!owned || !this.canSeeHouseholdCards()) {
      delete booking.paidWithCardId;
      booking.sourceInboundEmailId = null;
    }
    if (!owned) {
      if (!booking.shareCost) {
        booking.costCents = null;
        booking.pointsUsed = null;
        booking.pointsProgram = null;
      }
    }
    return booking;
  }

  /**
   * Unscoped by design: only ever called with a bookingId already proven to
   * be in this household by a scoped query in the calling subclass
   * (BookingRepo's findById/listByTrip/assignPerson, or ItineraryRepo's
   * forPerson/forTrip).
   */
  protected async personIdsFor(bookingId: string): Promise<string[]> {
    return (await this.personIdsByBooking([bookingId])).get(bookingId) ?? [];
  }

  /**
   * Fetches every booking-person edge for a scoped booking result in one
   * round-trip for normal trip sizes. Chunking stays below D1's bind-variable
   * ceiling for unusually large trips without falling back to one query per
   * booking.
   */
  protected async personIdsByBooking(bookingIds: string[]): Promise<Map<string, string[]>> {
    const unique = [...new Set(bookingIds)];
    const byBooking = new Map(unique.map((id) => [id, [] as string[]]));
    const batchSize = 90;
    for (let offset = 0; offset < unique.length; offset += batchSize) {
      const batch = unique.slice(offset, offset + batchSize);
      const rows = await this.unscoped<{ booking_id: string; person_id: string }>(
        "read-only join lookup; every booking id comes from a household-scoped booking query",
        `SELECT booking_id, person_id
           FROM booking_person
          WHERE booking_id IN (${batch.map(() => "?").join(", ")})
          ORDER BY booking_id, person_id`,
        ...batch,
      );
      for (const row of rows) byBooking.get(row.booking_id)?.push(row.person_id);
    }
    return byBooking;
  }
}

export class BookingRepo extends BookingAwareRepo {
  /** Every read filters on ownership/visibility and pins a collaborator to its trip (#96). */
  static override readonly collaborationAware = true;

  async create(input: CreateBookingInput): Promise<Booking> {
    // Redundant with base.ts's own requireWrite() check inside run()/insert() —
    // kept as explicit, belt-and-braces intent at the top of every mutating
    // method, not as the sole enforcement.
    this.requireWrite();
    this.assertCollaborationTrip(input.tripId);
    assertBookingTiming(input);
    // create() previously checked neither of these, while update() checked
    // that they were whole numbers — so the API accepted on POST exactly the
    // rows it refused on PUT. See assertNonNegativeAmount for why a negative
    // amount is a 400 rather than an adjustment.
    assertNonNegativeAmount("costCents", input.costCents);
    assertNonNegativeAmount("pointsUsed", input.pointsUsed);
    assertCancelByPaired(input);
    assertRefundability(input.refundability);
    assertCancellationTerms(input.cancellationTerms);
    assertCoordinatePair(input.latitude, input.longitude);
    const sharing = normalizeSharing(input);
    if (sharing.visibility === "shared") this.requireSharingAuthority();

    const trip = await this.get<{ id: string }>(
      "SELECT id FROM trip WHERE {scope} AND id = ?2",
      input.tripId,
    );
    if (!trip) throw new NotFoundError("Trip not found in this household");
    await this.requireOwnCard(input.paidWithCardId);

    if (input.sourceInboundEmailId !== undefined && input.sourceInboundEmailId !== null) {
      // Forwarded mail belongs to the caller household; on another
      // household's trip there is no inbound email this row could cite.
      if (this.isCollaborator)
        throw new NotFoundError("Source inbound email not found in this household");
      const source = await this.get<{ id: string }>(
        "SELECT id FROM inbound_email WHERE {scope} AND id = ?2",
        input.sourceInboundEmailId,
      );
      if (!source) throw new NotFoundError("Source inbound email not found in this household");
    }

    if (input.confirmationNumber !== undefined && input.confirmationNumber !== null) {
      // `toBooking()` masks this column with the same `mask()` helper that
      // masks a passport number, so the identical round-trip destruction is
      // available here. ValidationError (400), for the same reason as
      // PersonRepo.update.
      try {
        assertNotMasked("confirmationNumber", input.confirmationNumber);
      } catch (err) {
        throw new ValidationError(err instanceof Error ? err.message : String(err));
      }
    }

    const details = parseDetails(input.kind, input.details);
    const id = newId();
    const written = await this.fencedInsert(
      "booking",
      {
        id,
        trip_id: input.tripId,
        // #96: the row is OWNED by the caller's household. On another
        // household's trip, household_id (from insert()) is the trip household
        // so trip-scoped reads find it; ownership is what keeps it private.
        owner_household_id: this.callerHouseholdId,
        visibility: sharing.visibility,
        share_cost: sharing.shareCost ? 1 : 0,
        share_confirmation: sharing.shareConfirmation ? 1 : 0,
        source_inbound_email_id: input.sourceInboundEmailId ?? null,
        kind: input.kind,
        title: input.title,
        location: input.location ?? null,
        latitude: input.latitude ?? null,
        longitude: input.longitude ?? null,
        geocoded_at:
          input.latitude !== undefined && input.latitude !== null ? new Date().toISOString() : null,
        starts_at: input.startsAt ?? null,
        starts_at_tz: input.startsAtTz ?? null,
        ends_at: input.endsAt ?? null,
        ends_at_tz: input.endsAtTz ?? null,
        confirmation_number: input.confirmationNumber
          ? await this.sealOwnConfirmation(input.tripId, id, input.confirmationNumber, sharing)
          : null,
        cost_cents: input.costCents ?? null,
        points_used: input.pointsUsed ?? null,
        points_program: input.pointsProgram ?? null,
        status: input.status ?? "planned",
        reminder_mode: assertReminderMode(input.reminderMode ?? "inherit"),
        reminder_lead_minutes: assertReminderLeadMinutes(input.reminderLeadMinutes ?? null),
        cancel_by: input.cancelBy ?? null,
        cancel_by_tz: input.cancelByTz ?? null,
        refundability: input.refundability ?? null,
        cancellation_terms: blankToNull(input.cancellationTerms),
        paid_with_card_id: input.paidWithCardId ?? null,
        details: JSON.stringify(details),
        created_at: new Date().toISOString(),
      },
      input.tripId,
    );
    if (!written) throw new ForbiddenError(ACCESS_CHANGED);

    const created = await this.findById(id);
    if (!created) throw new Error("Booking disappeared immediately after creation");
    return created;
  }

  /**
   * Sharing a row with other HOUSEHOLDS is a household decision: only the
   * owner household's owners/admins make it -- not a trip guest elevated for
   * one trip, and not a household viewer.
   */
  private requireSharingAuthority(): void {
    this.requireWrite();
    const role = householdRoleOf(this.ctx);
    if ((role !== "owner" && role !== "admin") || (this.ctx.tripRole && !this.isCollaborator)) {
      throw new ForbiddenError(
        "Only household owners and admins may share bookings with other households",
      );
    }
  }

  /**
   * The row, if the caller may see it, and the caller's household OWNS it.
   * Another household's PRIVATE row is a 404 (its existence is not
   * disclosed); another household's SHARED row is a 403.
   */
  private async ownedRow(id: string): Promise<BookingRow> {
    const row = await this.visibleRow(id);
    if (!row) throw new NotFoundError("Booking not found in this household");
    if (!this.ownsRow(row)) {
      throw new ForbiddenError("Only the household that added this booking can change it");
    }
    return row;
  }

  /**
   * Partial update — the counterpart of TripRepo.update.
   *
   * The SET clause is built from the provided keys only, so an absent key
   * never touches its column and the tri-state stays honest. Timing pairing,
   * details-vs-kind and the deadline pair are validated against the STORED
   * row before the single UPDATE. Only the owner household may update (#96).
   */
  async update(id: string, patch: UpdateBookingInput): Promise<Booking> {
    this.requireWrite();

    const row = await this.ownedRow(id);
    const existing = await this.bookingFrom(row, []);

    const kind = patch.kind ?? existing.kind;
    if (patch.kind !== undefined && !(BOOKING_KINDS as readonly string[]).includes(patch.kind)) {
      throw new ValidationError(`kind must be one of ${BOOKING_KINDS.join(", ")}`);
    }

    assertBookingTiming({
      startsAt: patch.startsAt === undefined ? existing.startsAt : patch.startsAt,
      startsAtTz: patch.startsAtTz === undefined ? existing.startsAtTz : patch.startsAtTz,
      endsAt: patch.endsAt === undefined ? existing.endsAt : patch.endsAt,
      endsAtTz: patch.endsAtTz === undefined ? existing.endsAtTz : patch.endsAtTz,
    });
    assertCancelByPaired({
      cancelBy: patch.cancelBy === undefined ? existing.cancelBy : patch.cancelBy,
      cancelByTz: patch.cancelByTz === undefined ? existing.cancelByTz : patch.cancelByTz,
    });
    assertRefundability(patch.refundability);
    assertCancellationTerms(patch.cancellationTerms);
    assertCoordinatePair(
      patch.latitude === undefined ? existing.latitude : patch.latitude,
      patch.longitude === undefined ? existing.longitude : patch.longitude,
    );
    await this.requireOwnCard(patch.paidWithCardId);

    let details: unknown;
    if (patch.details !== undefined) {
      details = parseDetails(kind, patch.details);
    } else if (patch.kind !== undefined && patch.kind !== existing.kind) {
      try {
        details = parseDetails(kind, existing.details);
      } catch {
        throw new ValidationError(
          `Changing this booking to ${kind} needs details that match that kind`,
        );
      }
    }

    let confirmation: string | null | undefined;
    if (patch.confirmationNumber !== undefined) {
      if (patch.confirmationNumber === null) {
        confirmation = null;
      } else {
        try {
          assertNotMasked("confirmationNumber", patch.confirmationNumber);
        } catch (err) {
          throw new ValidationError(err instanceof Error ? err.message : String(err));
        }
        confirmation = await this.sealOwnConfirmation(
          row.trip_id,
          id,
          patch.confirmationNumber,
          this.rowSharing(row),
        );
      }
    }

    const sets: string[] = [];
    const params: unknown[] = [];
    // Caller param k (1-based) binds to ?(k+1); the household id owns ?1.
    let next = 2;

    for (const [key, column] of Object.entries(UPDATE_COLUMNS)) {
      const value = patch[key as keyof typeof UPDATE_COLUMNS];
      if (value === undefined) continue;
      if (key === "title" && (typeof value !== "string" || value.trim() === "")) {
        throw new ValidationError("title must be a non-empty string");
      }
      if (key === "status" && !(BOOKING_STATUSES as readonly string[]).includes(value as string)) {
        throw new ValidationError(`status must be one of ${BOOKING_STATUSES.join(", ")}`);
      }
      if (key === "costCents" || key === "pointsUsed") {
        assertNonNegativeAmount(key, value as number | null);
      }
      if (key === "reminderMode") assertReminderMode(value as string);
      if (key === "reminderLeadMinutes") {
        assertReminderLeadMinutes(value as number | null);
      }
      sets.push(`${column} = ?${next++}`);
      params.push(
        key === "cancellationTerms" ? blankToNull(value as string | null) : (value ?? null),
      );
    }

    if (details !== undefined) {
      sets.push(`details = ?${next++}`);
      params.push(JSON.stringify(details));
    }
    if (confirmation !== undefined) {
      sets.push(`confirmation_number = ?${next++}`);
      params.push(confirmation);
    }

    const explicitCoords = patch.latitude !== undefined || patch.longitude !== undefined;
    if (explicitCoords) {
      const hasCoords =
        (patch.latitude === undefined ? existing.latitude : patch.latitude) !== null;
      sets.push(`geocoded_at = ?${next++}`);
      params.push(hasCoords ? new Date().toISOString() : null);
    } else if (patch.location !== undefined || details !== undefined) {
      const prevAddr = resolveBookingAddress(existing);
      const nextAddr = resolveBookingAddress({
        kind,
        title: patch.title ?? existing.title,
        location: patch.location === undefined ? existing.location : patch.location,
        details: details === undefined ? existing.details : details,
      });
      if (prevAddr !== nextAddr) {
        sets.push(`latitude = ?${next++}`);
        params.push(null);
        sets.push(`longitude = ?${next++}`);
        params.push(null);
        sets.push(`geocoded_at = ?${next++}`);
        params.push(null);
      }
    }

    if (sets.length > 0) {
      // Conditioned on the owner AND on the sharing state the confirmation
      // was sealed for, so a concurrent un-share cannot be overwritten with a
      // value sealed under the trip key.
      const fence = this.writerFence(row.trip_id, next + 4);
      const changed = await this.runChanges(
        `UPDATE booking SET ${sets.join(", ")}
          WHERE {scope} AND id = ?${next} AND owner_household_id = ?${next + 1}
            AND visibility = ?${next + 2} AND share_confirmation = ?${next + 3}${fence.sql}`,
        ...params,
        id,
        this.callerHouseholdId,
        row.visibility ?? "private",
        row.share_confirmation ?? 0,
        ...fence.params,
      );
      if (changed === 0) await this.raiseLostWrite(row.trip_id);
    }

    const updated = await this.findById(id);
    if (!updated) throw new Error("Booking disappeared immediately after update");
    return updated;
  }

  /**
   * The Private <-> Shared slider (#96).
   *
   * The OWNER household's owners/admins may set any combination. The TRIP
   * household's owners/admins may additionally MODERATE another household's
   * shared row -- but only by un-sharing it (back to that household's
   * Private), never by sharing more, and they can never see or touch another
   * household's private row (a 404, as if it did not exist).
   *
   * The confirmation number moves keys with the slider, in the same
   * conditional UPDATE: shared + share_confirmation seals it under the trip
   * key so collaborators can reveal it; anything else re-seals it under the
   * OWNER household's DEK at once, so the trip key no longer opens it.
   */
  async setSharing(id: string, input: SharingInput): Promise<Booking> {
    this.requireWrite();
    const row = await this.visibleRow(id);
    if (!row) throw new NotFoundError("Booking not found in this household");
    const owned = this.ownsRow(row);
    const current = this.rowSharing(row);
    let next: Sharing;
    if (owned) {
      this.requireSharingAuthority();
      next = normalizeSharing(input, current);
    } else {
      this.requireTripModerator();
      next = normalizeSharing({ visibility: "private" });
      if (
        input.visibility !== "private" ||
        input.shareCost === true ||
        input.shareConfirmation === true
      ) {
        throw new ForbiddenError("You can only stop sharing another household's booking");
      }
    }

    const owner = this.ownerOf(row);
    let confirmation = row.confirmation_number;
    if (confirmation !== null) {
      const wantsTrip = next.visibility === "shared" && next.shareConfirmation;
      const isTrip = isTripEnvelope(confirmation);
      if (wantsTrip !== isTrip) {
        const ref = confirmationRef(row.id);
        const tripKeys = await this.tripCipher(this.ring, row.trip_id);
        if (wantsTrip) {
          // Only the owner can be sharing MORE, so this is always its own DEK.
          const plain = await this.cipher().open(ref, confirmation);
          confirmation = await tripKeys.seal(ref, plain);
        } else {
          const plain = await tripKeys.open(ref, confirmation);
          // Back under the OWNER household's DEK -- the caller's own, or (for
          // a moderating trip household) the owner's, which the server seals
          // with and never hands to the caller.
          const ownerCipher = owned
            ? this.cipher()
            : householdCipher(this.d1Handle, owner, this.ring);
          confirmation = await sealConfirmation(ownerCipher, row.id, plain);
        }
      }
    }

    const fence = this.writerFence(row.trip_id, 12);
    const changed = await this.runChanges(
      `UPDATE booking
          SET visibility = ?2, share_cost = ?3, share_confirmation = ?4, confirmation_number = ?5
        WHERE {scope} AND id = ?6 AND owner_household_id = ?7
          AND visibility = ?8 AND share_cost = ?9 AND share_confirmation = ?10
          AND confirmation_number IS ?11${fence.sql}`,
      next.visibility,
      next.shareCost ? 1 : 0,
      next.shareConfirmation ? 1 : 0,
      confirmation,
      id,
      owner,
      row.visibility ?? "private",
      row.share_cost ?? 0,
      row.share_confirmation ?? 0,
      row.confirmation_number,
      ...fence.params,
    );
    if (changed === 0) await this.raiseLostWrite(row.trip_id);
    if (!owned) {
      // Moderated away: the caller can no longer see it.
      return await this.bookingFrom(
        { ...row, visibility: "private", share_cost: 0, share_confirmation: 0 },
        [],
      );
    }
    const updated = await this.findById(id);
    if (!updated) throw new Error("Booking disappeared immediately after a sharing change");
    return updated;
  }

  /**
   * The TRIP household's owners/admins moderate what other households share
   * on their trip. Never a collaborator, never a trip guest.
   */
  private requireTripModerator(): void {
    const role = householdRoleOf(this.ctx);
    if (this.isCollaborator || this.ctx.tripRole || (role !== "owner" && role !== "admin")) {
      throw new ForbiddenError("Only the household that added this booking can change it");
    }
  }

  /**
   * A `paidWithCardId` must name a card in the caller's OWN household -- the
   * booking's owner (#96). NotFoundError (404) for anything else, so another
   * household's card id is indistinguishable from one that does not exist.
   * `null`/`undefined` pass: clearing the card, or not mentioning it.
   */
  private async requireOwnCard(cardId: string | null | undefined): Promise<void> {
    if (cardId === undefined) return;
    // Including `null`: clearing the card is a change to household payment
    // records too, and a trip guest cannot see which card is there to clear.
    if (!this.canSeeHouseholdCards()) {
      throw new ForbiddenError("Only household members may change which card paid for a booking");
    }
    if (cardId === null) return;
    if (typeof cardId !== "string" || cardId.trim() === "") {
      throw new ValidationError("paidWithCardId must be a card id");
    }
    const card = await this.unscoped<{ id: string }>(
      "card ownership check pinned to the caller's own household (never the trip household's)",
      "SELECT id FROM card WHERE household_id = ? AND id = ?",
      this.callerHouseholdId,
      cardId,
    );
    if (card.length === 0) throw new NotFoundError("Card not found in this household");
  }

  async findById(id: string): Promise<Booking | undefined> {
    const row = await this.visibleRow(id);
    return row
      ? this.bookingFrom(row, this.ownsRow(row) ? await this.personIdsFor(row.id) : [])
      : undefined;
  }

  /**
   * I5: existence-checks the trip itself, distinct from "trip exists but has
   * no bookings". #96: only the caller household's own rows and rows another
   * household explicitly shared.
   */
  async listByTrip(tripId: string): Promise<Booking[]> {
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
        WHERE b.{scope} AND b.trip_id = ?2
          AND b.status != 'cancelled'${v.sql}
        ORDER BY b.starts_at IS NULL, b.starts_at`,
      tripId,
      ...v.params,
    );

    const peopleByBooking = await this.personIdsByBooking(
      rows.filter((row) => this.ownsRow(row)).map((row) => row.id),
    );
    const converted = await Promise.all(
      rows.map(async (row): Promise<Booking | null> => {
        try {
          return await this.bookingFrom(row, peopleByBooking.get(row.id) ?? []);
        } catch (err) {
          // A single row that can't be unmasked/formatted must not take down
          // the whole list — degrade that one row and keep going.
          console.error(
            `[BookingRepo] skipping booking ${row.id} in listByTrip: unreadable row`,
            err,
          );
          return null;
        }
      }),
    );
    return converted.filter((booking): booking is Booking => booking !== null);
  }

  /**
   * Batch lightweight booking summaries for a set of household trip ids.
   * Queries in chunks of 90 trip ids to stay below D1's bind-variable ceiling,
   * skips confirmation_number and WebCrypto decryption, and batches
   * booking_person lookups across all owned rows.
   */
  async listSummariesByTrips(tripIds: string[]): Promise<Record<string, BookingSummary[]>> {
    const uniqueTripIds = [...new Set(tripIds)];
    const byTrip: Record<string, BookingSummary[]> = {};
    for (const id of uniqueTripIds) byTrip[id] = [];
    if (uniqueTripIds.length === 0) return byTrip;

    const v = this.visibleSql("b", 2);
    const rows: BookingSummaryRow[] = [];
    const batchSize = 90;
    for (let offset = 0; offset < uniqueTripIds.length; offset += batchSize) {
      const batch = uniqueTripIds.slice(offset, offset + batchSize);
      const placeholders = batch.map((_, idx) => `?${v.next + idx}`).join(", ");
      const chunkRows = await this.all<BookingSummaryRow>(
        `SELECT b.id,
                b.trip_id,
                b.title,
                b.status,
                b.starts_at,
                b.starts_at_tz,
                b.ends_at,
                b.cancel_by,
                b.cancel_by_tz,
                b.refundability,
                b.household_id,
                b.owner_household_id,
                json_extract(b.details, '$.checkInDate') AS check_in_date,
                json_extract(b.details, '$.checkOutDate') AS check_out_date
           FROM booking b
          WHERE b.{scope}
            AND b.status != 'cancelled'${v.sql}
            AND b.trip_id IN (${placeholders})
          ORDER BY b.starts_at IS NULL, b.starts_at`,
        ...v.params,
        ...batch,
      );
      rows.push(...chunkRows);
    }

    const ownedBookingIds = rows.filter((row) => this.ownsRow(row)).map((row) => row.id);
    const peopleByBooking = await this.personIdsByBooking(ownedBookingIds);

    for (const row of rows) {
      const owned = this.ownsRow(row);
      const summary = toBookingSummary(
        row,
        owned,
        owned ? (peopleByBooking.get(row.id) ?? []) : [],
      );
      const list = byTrip[row.trip_id];
      if (list) list.push(summary);
      else byTrip[row.trip_id] = [summary];
    }

    return byTrip;
  }

  /**
   * People are household records. Travelers are assigned only by the trip
   * household, and only on its own bookings: a collaborating household
   * cannot reach the trip household's people, and the trip household never
   * attaches its people to another household's row.
   */
  private async requirePeopleEditable(bookingId: string): Promise<BookingRow> {
    if (this.isCollaborator) {
      throw new ForbiddenError(
        "Travelers can't be assigned to bookings on a trip shared with your household",
      );
    }
    return await this.ownedRow(bookingId);
  }

  async assignPerson(bookingId: string, personId: string): Promise<void> {
    this.requireWrite();
    const booking = await this.requirePeopleEditable(bookingId);
    await this.requireVisiblePerson(personId);

    const person = await this.get<{ id: string }>(
      "SELECT id FROM person WHERE {scope} AND id = ?2",
      personId,
    );
    if (!person) throw new NotFoundError("Person not found in this household");

    // Both rows in ONE batch: being on a booking for a trip means being on
    // that trip. Unscoped by design: neither join table carries a
    // household_id, but the booking (and its trip_id) and the person were
    // both confirmed in-household by the scoped reads above.
    await this.unscopedBatchRun(
      "join-table writes that must not diverge; bookingId, its trip_id, and personId all confirmed in-household by the get() calls above",
      [
        {
          sql: "INSERT OR IGNORE INTO booking_person (booking_id, person_id) VALUES (?, ?)",
          params: [bookingId, personId],
        },
        {
          sql: "INSERT OR IGNORE INTO trip_person (trip_id, person_id) VALUES (?, ?)",
          params: [booking.trip_id, personId],
        },
      ],
    );
  }

  async unassignPerson(bookingId: string, personId: string): Promise<void> {
    this.requireWrite();
    await this.requirePeopleEditable(bookingId);
    await this.requireVisiblePerson(personId);

    const person = await this.get<{ id: string }>(
      "SELECT id FROM person WHERE {scope} AND id = ?2",
      personId,
    );
    if (!person) throw new NotFoundError("Person not found in this household");

    await this.unscopedRun(
      "join-table delete; both bookingId and personId already confirmed in-household by get() above",
      "DELETE FROM booking_person WHERE booking_id = ? AND person_id = ?",
      bookingId,
      personId,
    );
  }

  /**
   * Hard delete. The owner household deletes its own rows; the TRIP
   * household's owners/admins may also remove another household's SHARED row
   * from their trip (moderation, #96). Another household's private row is a
   * 404 to everyone else.
   */
  async delete(bookingId: string): Promise<void> {
    this.requireWrite();
    const row = await this.visibleRow(bookingId);
    if (!row) throw new NotFoundError("Booking not found in this household");
    if (!this.ownsRow(row)) {
      this.requireTripModerator();
      if (row.visibility !== "shared")
        throw new NotFoundError("Booking not found in this household");
    }
    const fence = this.writerFence(row.trip_id, 5);
    const changed = await this.runChanges(
      `DELETE FROM booking
        WHERE {scope} AND id = ?2 AND owner_household_id = ?3
          AND (owner_household_id = ?4 OR visibility = 'shared')${fence.sql}`,
      bookingId,
      this.ownerOf(row),
      this.callerHouseholdId,
      ...fence.params,
    );
    if (changed === 0)
      await this.raiseLostWrite(row.trip_id, "Booking not found in this household");
  }

  async setStatus(bookingId: string, status: BookingStatus): Promise<void> {
    this.requireWrite();
    const row = await this.ownedRow(bookingId);
    const fence = this.writerFence(row.trip_id, 5);
    const changed = await this.runChanges(
      `UPDATE booking SET status = ?2 WHERE {scope} AND id = ?3 AND owner_household_id = ?4${fence.sql}`,
      status,
      bookingId,
      this.callerHouseholdId,
      ...fence.params,
    );
    if (changed === 0)
      await this.raiseLostWrite(row.trip_id, "Booking not found in this household");
  }

  /**
   * Stores resolved geocoded coordinates for a booking owned by the caller's
   * household. Used by background geocoding after create/update and by the
   * on-demand retry endpoint (`POST /api/bookings/:bookingId/geocode`).
   *
   * Callers may pass `onlyIfUnmapped` (so a background geocode never overwrites
   * a manually placed pin or a newer geocode) and `expectedSnapshot` (so a
   * stale geocode whose address was edited mid-flight cannot write wrong
   * coordinates).
   */
  async setCoordinates(
    bookingId: string,
    latitude: number | null,
    longitude: number | null,
    options?: {
      onlyIfUnmapped?: boolean;
      expectedSnapshot?: {
        kind: string;
        title: string;
        location: string | null;
        detailsJson: string;
      };
    },
  ): Promise<Booking | undefined> {
    this.requireWrite();
    assertCoordinatePair(latitude, longitude);
    const row = await this.ownedRow(bookingId);
    const geocodedAt = latitude !== null && longitude !== null ? new Date().toISOString() : null;

    const conditions: string[] = ["{scope}", "id = ?5", "owner_household_id = ?6"];
    const params: unknown[] = [latitude, longitude, geocodedAt, bookingId, this.callerHouseholdId];
    let next = 7;

    if (options?.onlyIfUnmapped) {
      conditions.push("latitude IS NULL", "longitude IS NULL");
    }
    if (options?.expectedSnapshot) {
      conditions.push(
        `kind = ?${next++}`,
        `title = ?${next++}`,
        `location IS ?${next++}`,
        `details = ?${next++}`,
      );
      params.push(
        options.expectedSnapshot.kind,
        options.expectedSnapshot.title,
        options.expectedSnapshot.location,
        options.expectedSnapshot.detailsJson,
      );
    }

    const fence = this.writerFence(row.trip_id, next);
    const changed = await this.runChanges(
      `UPDATE booking
          SET latitude = ?2, longitude = ?3, geocoded_at = ?4
        WHERE ${conditions.join(" AND ")}${fence.sql}`,
      ...params,
      ...fence.params,
    );
    if (changed === 0) return undefined;
    return await this.findById(bookingId);
  }

  /**
   * I3: viewers may see a masked confirmation number but must not be able to
   * unmask it. I5/#19: an unknown booking, or one under a different trip than
   * `tripId`, is a 404.
   *
   * #96: another household's PRIVATE booking is a 404; another household's
   * shared booking whose confirmation number was NOT shared is a 403. A
   * shared confirmation is opened only through the trip key. The caller
   * records the reveal in the audit log (both households' when they differ,
   * see the reveal route) -- `ownerHouseholdId` is returned for exactly that.
   */
  async revealConfirmationDetailed(
    bookingId: string,
    tripId?: string,
  ): Promise<{ value: string | null; ownerHouseholdId: string; tripId: string }> {
    this.requireReveal();
    const row = await this.visibleRow(bookingId);
    if (!row || (tripId !== undefined && row.trip_id !== tripId)) {
      throw new NotFoundError("Booking not found on this trip in this household");
    }
    const owned = this.ownsRow(row);
    if (!owned && !this.rowSharing(row).shareConfirmation) {
      throw new ForbiddenError("This household has not shared this confirmation number");
    }
    return {
      value: await this.visibleConfirmation(row),
      ownerHouseholdId: this.ownerOf(row),
      tripId: row.trip_id,
    };
  }

  async revealConfirmation(bookingId: string, tripId?: string): Promise<string | null> {
    return (await this.revealConfirmationDetailed(bookingId, tripId)).value;
  }
}

// `assertBookingTiming` (the timestamp/zone pairing and the start-before-end
// ordering) used to live here as two private functions. It moved to
// ./validation.js the day `DraftBookingRepo.update` needed the identical rule:
// a reviewer correcting an extracted time before accepting it must be held to
// exactly what BookingRepo.create would accept, or the accept silently drops
// the value they just typed. Same rules, same messages, one implementation —
// see that module's doc comment, and ../time.js beneath it.

/** Whitespace-only free text is "no terms recorded", not a policy. */
function blankToNull(value: string | null | undefined): string | null {
  if (value === null || value === undefined) return null;
  const trimmed = value.trim();
  return trimmed === "" ? null : trimmed;
}

function assertCoordinatePair(
  latitude: number | null | undefined,
  longitude: number | null | undefined,
): void {
  const hasLat = latitude !== undefined && latitude !== null;
  const hasLng = longitude !== undefined && longitude !== null;
  if (hasLat !== hasLng) {
    throw new ValidationError("latitude and longitude must be provided together");
  }
  if (hasLat && !isValidLatitude(latitude)) {
    throw new ValidationError("latitude must be a finite number between -90 and 90");
  }
  if (hasLng && !isValidLongitude(longitude)) {
    throw new ValidationError("longitude must be a finite number between -180 and 180");
  }
}
