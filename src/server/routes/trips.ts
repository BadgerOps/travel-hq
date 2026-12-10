import { Hono } from "hono";
import { z } from "zod";
import { TripRepo, TRIP_STATUSES } from "../repos/trip.js";
import type { Trip, UpdateTripInput } from "../repos/trip.js";
import { BookingRepo, REFUNDABILITY_VALUES } from "../repos/booking.js";
import type { BookingSummary } from "../repos/booking.js";
import { MAX_CANCELLATION_TERMS_CHARS } from "../repos/validation.js";
import { DuplicateRepo } from "../repos/duplicates.js";
import { PersonRepo } from "../repos/person.js";
import { RollupRepo } from "../repos/rollup.js";
import { AuditRepo } from "../repos/audit.js";
import { BOOKING_KINDS } from "../schemas/booking-kinds.js";
import { isValidCalendarDate, isValidInstant, isValidTimezone } from "../time.js";
import { ForbiddenError, NotFoundError } from "../repos/base.js";
import type { AppEnv } from "../index.js";
import { isJsonAction } from "./request.js";
import { TripPhotoStore } from "../storage/trip-photos.js";
import {
  TripAccessRepo,
  TRIP_MEMBER_ROLES,
  type TripMemberRole,
} from "../repos/trip-access.js";
import { CollaborativeTripRepo } from "../repos/collaborative-trip.js";
import { AccountStore } from "../repos/account.js";
import { appOrigin } from "../oidc/config.js";
import { sendInviteEmail } from "../email/invites.js";
import { VISIBILITIES } from "../repos/booking.js";
import { tripScopeOf } from "../trip-authorization.js";
import { BillingRepo } from "../repos/billing.js";

// A cover photo URL is rendered straight into an <img src> on the trip card,
// so only web-fetchable http(s) URLs or the app's own authenticated upload
// route may be stored — javascript:, data:, and every other scheme must fail
// here as a 400, not execute at render time.
// WHATWG URL parsing (not a substring check) is what defeats scheme-smuggling
// spellings like "jAvAsCrIpT:" or leading whitespace.
function isAllowedPhotoUrl(value: string): boolean {
  if (/^\/api\/trips\/[^/?#]+\/photo\?v=\d+$/.test(value)) return true;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return false;
  }
  return url.protocol === "http:" || url.protocol === "https:";
}

const photoUrlSchema = z
  .string()
  .max(2048)
  .refine(isAllowedPhotoUrl, {
    message: "photoUrl must be an http(s) URL or an uploaded trip photo",
  });

/**
 * A calendar date at the HTTP boundary: `<input type="date">`'s own format,
 * and a day the calendar contains.
 *
 * Mirrors `assertCalendarDate` in repos/validation.ts, which is the actual
 * enforcement point — this exists so a mistyped date fails as a field-level
 * 400 naming the field, rather than as the repository's message. The
 * repository check stays regardless: the email-import path writes trips
 * without passing through any route.
 */
const calendarDateSchema = z
  .string()
  .refine(isValidCalendarDate, { message: "must be a well-formed YYYY-MM-DD date" });

const createTripSchema = z
  .object({
    title: z.string().min(1),
    destination: z.string().optional(),
    startsOn: calendarDateSchema.optional(),
    endsOn: calendarDateSchema.optional(),
    notes: z.string().optional(),
    photoUrl: photoUrlSchema.optional(),
  })
  // Cheap here because create sees both halves in one body; the equivalent
  // check on update needs the stored row and so can only live in the repo.
  .refine((v) => !v.startsOn || !v.endsOn || v.startsOn <= v.endsOn, {
    message: "startsOn must be on or before endsOn",
    path: ["endsOn"],
  });

/**
 * `.nullable().optional()` is the tri-state at the HTTP boundary, exactly as
 * updatePersonSchema established: the key may be absent (leave unchanged),
 * null (clear), or a value (replace). `title` and `status` are optional but
 * never null — a trip must keep a title, and "no status" is spelled
 * `planning`, not NULL.
 *
 * `.strict()` for the same reason as updatePersonSchema: an edit form that
 * PUTs back the whole object it was shown would otherwise send `id` (or a
 * misspelled key), which a permissive schema would silently drop, leaving
 * the operator believing they had edited a field they had not.
 *
 * Date well-formedness is checked here as well as in TripRepo.update, so a
 * mistyped date names its own field. The startsOn <= endsOn ORDERING is not:
 * it must see the EFFECTIVE post-patch pair, which only the repo (holding the
 * stored row) can compute — patching only endsOn below a stored startsOn is
 * just as inverted a range as sending both.
 */
const updateTripSchema = z
  .object({
    title: z.string().min(1).optional(),
    destination: z.string().nullable().optional(),
    startsOn: calendarDateSchema.nullable().optional(),
    endsOn: calendarDateSchema.nullable().optional(),
    status: z.enum(TRIP_STATUSES).optional(),
    notes: z.string().nullable().optional(),
    photoUrl: photoUrlSchema.nullable().optional(),
  })
  .strict();

// C1: a timestamp must be something `Date.parse` can understand, and a
// timezone must be something `Intl.DateTimeFormat` recognizes as an IANA
// zone identifier -- otherwise it passes validation as a bare non-empty
// string, gets stored as-is, and bricks `ItineraryRepo`'s day view (via
// `localDateOf()`) on every future read of that trip. `PUT /api/bookings/:id`
// can now repair such a row, but it enforces the same two checks, so the only
// way in remains a write that bypasses both -- keep them here.
// `isValidTimestamp`/`isValidTimezone` live in `../time.js`, shared with
// `repos/booking.ts` and `ingest/extracted.ts` -- see that module's doc
// comment for why the three must never drift apart.

const createBookingSchema = z
  .object({
    // M8: kind must be a known kind or the deliberate "other" freeform
    // escape hatch -- not an arbitrary string that silently falls back to
    // freeform validation in parseDetails().
    kind: z.enum(BOOKING_KINDS),
    title: z.string().min(1),
    location: z.string().optional(),
    startsAt: z
      .string()
      .refine(isValidInstant, {
        message: "startsAt must be an ISO-8601 instant with an explicit offset or Z",
      })
      .optional(),
    startsAtTz: z
      .string()
      .refine(isValidTimezone, { message: "startsAtTz must be a valid IANA timezone" })
      .optional(),
    endsAt: z
      .string()
      .refine(isValidInstant, {
        message: "endsAt must be an ISO-8601 instant with an explicit offset or Z",
      })
      .optional(),
    endsAtTz: z
      .string()
      .refine(isValidTimezone, { message: "endsAtTz must be a valid IANA timezone" })
      .optional(),
    confirmationNumber: z.string().optional(),
    // `.nonnegative()`: a booking's cost and points are spend and usage, not a
    // signed ledger — see assertNonNegativeAmount in repos/validation.ts for
    // the decision and why there is no repair path for a negative rollup.
    costCents: z.number().int().nonnegative().optional(),
    pointsUsed: z.number().int().nonnegative().optional(),
    pointsProgram: z.string().optional(),
    status: z.enum(["draft", "planned", "booked", "cancelled"]).optional(),
    // Cancellation facts and the paying card (#87/#89). The create schema is
    // not strict, so leaving these out would SILENTLY DROP them from a new
    // booking. Same shapes as updateBookingSchema; the repo re-checks the
    // pairing and the card's household.
    cancelBy: z
      .string()
      .refine(isValidInstant, {
        message: "cancelBy must be an ISO-8601 instant with an explicit offset or Z",
      })
      .optional(),
    cancelByTz: z
      .string()
      .refine(isValidTimezone, { message: "cancelByTz must be a valid IANA timezone" })
      .optional(),
    refundability: z.enum(REFUNDABILITY_VALUES).optional(),
    cancellationTerms: z.string().max(MAX_CANCELLATION_TERMS_CHARS).optional(),
    paidWithCardId: z.string().min(1).optional(),
    // The Private <-> Shared slider (#96). Absent = private.
    visibility: z.enum(VISIBILITIES).optional(),
    shareCost: z.boolean().optional(),
    shareConfirmation: z.boolean().optional(),
    details: z.unknown(),
  })
  // Mirrors BookingRepo.create()'s assertTimezonePaired() at the API boundary,
  // so a malformed request fails as a genuine 400 (Zod, via mapError) before
  // it ever reaches the repo. The repo-level check stays too — belt and
  // braces for any non-HTTP caller — so this is deliberately redundant.
  .refine((v) => !v.startsAt || v.startsAtTz, {
    message: "startsAt requires startsAtTz (an IANA timezone)",
    path: ["startsAtTz"],
  })
  .refine((v) => !v.endsAt || v.endsAtTz, {
    message: "endsAt requires endsAtTz (an IANA timezone)",
    path: ["endsAtTz"],
  })
  .refine((v) => (v.cancelBy === undefined) === (v.cancelByTz === undefined), {
    message: "cancelBy and cancelByTz must be sent together",
    path: ["cancelByTz"],
  })
  // Compared as parsed instants, not as strings: the same moment can be
  // written with different offsets, and a red-eye landing at 06:00+09:00 after
  // departing at 23:00-08:00 is perfectly ordered despite sorting backwards as
  // text. The repo makes this same comparison against the effective post-patch
  // pair — this one only spares a whole-body create the round trip.
  .refine(
    (v) => !v.startsAt || !v.endsAt || Date.parse(v.startsAt) <= Date.parse(v.endsAt),
    { message: "startsAt must be at or before endsAt", path: ["endsAt"] },
  );

// `.strict()` on both: a client that posts `bookingIds` to /merge (or
// `mergeIds` to /dismiss) has confused the two resolutions, and the two do
// opposite things — one deletes rows, the other only records a decision. A
// permissive schema would drop the misplaced key and then fail on the missing
// one, which reads as a validation quibble rather than the mistake it is.
const mergeDuplicatesSchema = z
  .object({
    keepId: z.string().min(1),
    mergeIds: z.array(z.string().min(1)).min(1),
  })
  .strict();

const dismissDuplicatesSchema = z
  .object({
    // Two ids is a pair; more is a group the human is declaring distinct in
    // one go, which the repo expands to every pair among them.
    bookingIds: z.array(z.string().min(1)).min(2),
  })
  .strict();

const inviteTripMemberSchema = z
  .object({
    email: z.string().trim().min(3).max(320),
    role: z.enum(TRIP_MEMBER_ROLES),
  })
  .strict();

export const trips = new Hono<AppEnv>();
export const tripSummaries = new Hono<AppEnv>();

export type TripSummariesResponse = {
  trips: Trip[];
  bookingsByTrip: Record<string, BookingSummary[]>;
};

tripSummaries.get("/", async (c) => {
  const db = c.get("db");
  const identity = c.get("identity");
  const own = await new TripRepo(db, identity).list();
  const collab = identity.tripRole ? null : new CollaborativeTripRepo(db, identity);
  const shared = collab ? await collab.sharedTrips() : [];
  const allTrips = [...own, ...shared];

  const ownActiveIds = own
    .filter((t) => t.status !== "cancelled")
    .map((t) => t.id);
  const sharedActiveIds = shared
    .filter((t) => t.status !== "cancelled")
    .map((t) => t.id);

  const [ownBookings, sharedBookings] = await Promise.all([
    ownActiveIds.length > 0
      ? new BookingRepo(db, identity, c.get("ring")).listSummariesByTrips(ownActiveIds)
      : Promise.resolve({} as Record<string, BookingSummary[]>),
    collab && sharedActiveIds.length > 0
      ? collab.sharedTripBookingSummaries(sharedActiveIds)
      : Promise.resolve({} as Record<string, BookingSummary[]>),
  ]);

  return c.json<TripSummariesResponse>({
    trips: allTrips,
    bookingsByTrip: { ...ownBookings, ...sharedBookings },
  });
});

const MAX_TRIP_PHOTO_BYTES = 10 * 1024 * 1024;
const TRIP_PHOTO_TYPES = new Set([
  "image/jpeg",
  "image/png",
  "image/webp",
  "image/gif",
  "image/avif",
]);


trips.get("/", async (c) => {
  const identity = c.get("identity");
  const own = await new TripRepo(c.get("db"), identity).list();
  // #96: plus trips other households shared with this one, carrying who owns
  // them and this household's role. Own trips first, then shared, each in
  // date order -- a shared trip is never mistaken for one of your own.
  const shared = identity.tripRole ? [] : await new CollaborativeTripRepo(c.get("db"), identity).sharedTrips();
  return c.json([...own, ...shared]);
});

trips.get("/:tripId", async (c) => {
  const scope = tripScopeOf(c);
  if (scope.collaboration) {
    const shared = await new CollaborativeTripRepo(c.get("db"), c.get("identity")).sharedTrip(c.req.param("tripId"));
    if (!shared) throw new NotFoundError("Trip not found in this household");
    return c.json(shared);
  }
  const trip = await new TripRepo(c.get("db"), c.get("identity"))
    .findById(c.req.param("tripId"));
  if (!trip) {
    // Match every other trip-specific route: unknown and cross-household IDs
    // are indistinguishable and both return 404 through app.onError.
    throw new NotFoundError("Trip not found in this household");
  }
  return c.json(trip);
});

trips.get("/:tripId/photo", async (c) => {
  const identity = c.get("identity");
  const scope = tripScopeOf(c);
  let tripId: string;
  let photoHouseholdId: string;
  if (scope.collaboration) {
    // The shared trip's cover photo lives under the TRIP household's prefix;
    // the collaborator context is pinned to exactly this trip (#96).
    const shared = await new CollaborativeTripRepo(c.get("db"), identity).sharedTrip(c.req.param("tripId"));
    if (!shared) throw new NotFoundError("Trip not found in this household");
    tripId = shared.id;
    photoHouseholdId = scope.householdId;
  } else {
    const trip = await new TripRepo(c.get("db"), identity).findById(c.req.param("tripId"));
    if (!trip) throw new NotFoundError("Trip not found in this household");
    tripId = trip.id;
    photoHouseholdId = identity.householdId;
  }
  const object = await new TripPhotoStore(c.env.TRIP_PHOTOS, photoHouseholdId).get(tripId);
  if (!object) throw new NotFoundError("Trip photo not found");
  return new Response(object.body, {
    headers: {
      "Content-Type": object.httpMetadata?.contentType ?? "application/octet-stream",
      // no-store, like every other /api response: a household photo is
      // household data, and a cached copy outlives a revoked membership or a
      // trip share on a shared device.
      "Cache-Control": "no-store",
      ETag: object.httpEtag,
    },
  });
});

trips.post("/:tripId/photo", async (c) => {
  const identity = c.get("identity");
  const repo = new TripRepo(c.get("db"), identity);
  const trip = await repo.findById(c.req.param("tripId"));
  if (!trip) throw new NotFoundError("Trip not found in this household");
  // Enforce write permission before reading a potentially large request body.
  if (identity.role === "viewer") {
    throw new ForbiddenError("Viewers may not change trip photos");
  }

  let form: FormData;
  try {
    form = await c.req.raw.formData();
  } catch {
    return c.json({ error: "Expected a multipart photo upload" }, 400);
  }
  const photo = form.get("photo");
  if (!(photo instanceof File)) {
    return c.json({ error: "Choose an image to upload" }, 400);
  }
  if (!TRIP_PHOTO_TYPES.has(photo.type)) {
    return c.json({ error: "Trip photos must be JPEG, PNG, WebP, GIF, or AVIF" }, 400);
  }
  if (photo.size === 0 || photo.size > MAX_TRIP_PHOTO_BYTES) {
    return c.json({ error: "Trip photos must be between 1 byte and 10 MB" }, 400);
  }

  await new TripPhotoStore(c.env.TRIP_PHOTOS, identity.householdId).put(
    trip.id,
    photo.stream(),
    photo.type,
  );
  return c.json(await repo.update(trip.id, {
    photoUrl: `/api/trips/${encodeURIComponent(trip.id)}/photo?v=${Date.now()}`,
  }));
});

trips.get("/:tripId/members", async (c) =>
  c.json(
    await new TripAccessRepo(c.get("db"), c.get("identity")).list(
      c.req.param("tripId"),
    ),
  ),
);

trips.post("/:tripId/members", async (c) => {
  let body: unknown;
  try {
    body = await c.req.json();
  } catch {
    return c.json({ error: "Invalid JSON body" }, 400);
  }
  const parsed = inviteTripMemberSchema.safeParse(body);
  if (!parsed.success) {
    return c.json({ error: "Invalid trip invitation", details: parsed.error.issues }, 400);
  }
  const identity = c.get("identity");
  const tripId = c.req.param("tripId");
  const member = await new TripAccessRepo(c.get("db"), identity).invite(
    tripId,
    parsed.data.email,
    parsed.data.role satisfies TripMemberRole,
  );
  const [trip, inviter] = await Promise.all([
    new TripRepo(c.get("db"), identity).findById(tripId).catch(() => null),
    new AccountStore(c.get("db")).findById(identity.userId).catch(() => null),
  ]);
  const tripDates =
    trip?.startsOn && trip?.endsOn
      ? `${trip.startsOn} to ${trip.endsOn}`
      : trip?.startsOn ?? trip?.endsOn ?? null;
  const emailDelivery = await sendInviteEmail(c.env, {
    kind: "trip_member",
    to: member.email,
    tripTitle: trip?.title ?? "a shared trip",
    tripDestination: trip?.destination ?? null,
    tripDates,
    role: member.role,
    inviterName: inviter?.displayName ?? null,
    inviterEmail: identity.email,
    tripUrl: `${appOrigin(c.env, c.req.raw)}/trips/${encodeURIComponent(tripId)}`,
  });
  return c.json({ ...member, emailDelivery }, 201);
});

trips.delete("/:tripId/members/:userId", async (c) => {
  await new TripAccessRepo(c.get("db"), c.get("identity")).remove(
    c.req.param("tripId"),
    c.req.param("userId"),
  );
  return c.body(null, 204);
});

trips.post("/", async (c) => {
  let body: unknown;
  try {
    body = await c.req.json();
  } catch {
    return c.json({ error: "Invalid JSON body" }, 400);
  }
  const parsed = createTripSchema.safeParse(body);
  if (!parsed.success) {
    return c.json({ error: "Invalid trip", details: parsed.error.issues }, 400);
  }
  await new BillingRepo(c.get("db"), c.get("identity")).requireTripSlot(c.env);
  // A viewer role reaching requireWrite() throws ForbiddenError, which
  // createApp's app.onError maps via mapError() -- no local try/catch needed.
  return c.json(await new TripRepo(c.get("db"), c.get("identity")).create(parsed.data), 201);
});

trips.put("/:tripId", async (c) => {
  let body: unknown;
  try {
    body = await c.req.json();
  } catch {
    return c.json({ error: "Invalid JSON body" }, 400);
  }
  const parsed = updateTripSchema.safeParse(body);
  if (!parsed.success) {
    return c.json({ error: "Invalid trip", details: parsed.error.issues }, 400);
  }
  const tripRepo = new TripRepo(c.get("db"), c.get("identity"));
  if (parsed.data.status === "planning" || parsed.data.status === "active") {
    const existing = await tripRepo.findById(c.req.param("tripId"));
    if (existing && (existing.status === "complete" || existing.status === "cancelled")) {
      await new BillingRepo(c.get("db"), c.get("identity")).requireTripSlot(c.env);
    }
  }
  // NotFoundError (404), ForbiddenError (403), and the date-ordering
  // ValidationError (400) all reach app.onError, which is the single place
  // that decides status. No local try/catch.
  return c.json(
    await tripRepo.update(
      c.req.param("tripId"),
      parsed.data satisfies UpdateTripInput,
    ),
  );
});

trips.delete("/:tripId", async (c) => {
  // Hard delete; the schema's cascades remove bookings (and their
  // booking_person rows), checklist items, and trip_person rows. Unknown or
  // cross-household ids throw NotFoundError, a viewer ForbiddenError — both
  // mapped by app.onError.
  await new TripRepo(c.get("db"), c.get("identity")).delete(c.req.param("tripId"));
  return c.body(null, 204);
});

trips.get("/:tripId/bookings", async (c) =>
  // An unknown/cross-household tripId throws NotFoundError (I5), mapped by
  // app.onError.
  c.json(
    await new BookingRepo(c.get("db"), tripScopeOf(c), c.get("ring")).listByTrip(
      c.req.param("tripId"),
    ),
  ),
);

trips.get("/:tripId/rollup", async (c) =>
  // An unknown/cross-household tripId throws NotFoundError, mapped to 404 by
  // app.onError -- same as the sibling /:tripId/bookings route. No local
  // try/catch.
  c.json(await new RollupRepo(c.get("db"), tripScopeOf(c)).forTrip(c.req.param("tripId"))),
);

trips.post("/:tripId/bookings", async (c) => {
  let body: unknown;
  try {
    body = await c.req.json();
  } catch {
    return c.json({ error: "Invalid JSON body" }, 400);
  }
  const parsed = createBookingSchema.safeParse(body);
  if (!parsed.success) {
    return c.json({ error: "Invalid booking", details: parsed.error.issues }, 400);
  }
  const repo = new BookingRepo(c.get("db"), tripScopeOf(c), c.get("ring"));
  // Unknown trip (NotFoundError) and per-kind detail validation (ZodError,
  // from parseDetails) land in app.onError via mapError.
  return c.json(await repo.create({ ...parsed.data, tripId: c.req.param("tripId") }), 201);
});

// Revealing plaintext is an audited action, not a safe/idempotent resource
// read. POST prevents link scanners, prefetchers, and speculative navigation
// from triggering it; the API-wide no-store middleware prevents retention of
// the response.
trips.post("/:tripId/bookings/:bookingId/reveal", async (c) => {
  if (!isJsonAction(c.req.raw)) {
    return c.json({ error: "Reveal actions require application/json" }, 415);
  }
  const identity = c.get("identity");
  const db = c.get("db");
  const tripId = c.req.param("tripId");
  const bookingId = c.req.param("bookingId");
  const repo = new BookingRepo(db, tripScopeOf(c), c.get("ring"));
  // A viewer role (ForbiddenError, I3), an unknown/cross-household bookingId,
  // or -- since issue #19 -- a booking that exists but belongs to a DIFFERENT
  // trip than the :tripId in the path (NotFoundError, I5) all throw here and
  // are mapped by app.onError before anything below runs. A denied,
  // nonexistent, or wrong-parent reveal is not a reveal to record.
  const revealed = await repo.revealConfirmationDetailed(bookingId, tripId);
  const value = revealed.value;

  // The durable half of the audit trail (issue #8): a row an owner can read
  // back months later from Settings, carrying WHICH booking was revealed,
  // under WHICH trip, by WHOM, and WHEN -- never the confirmation number
  // itself. Not wrapped in a try/catch on purpose: a reveal this household
  // cannot account for is worse than a reveal that failed, so an audit write
  // that fails takes the request down with it (500) rather than handing back
  // plaintext off the record.
  // #96: another household's SHARED confirmation number -- both households'
  // logs get the record, atomically, from this validated snapshot.
  const crossHousehold = value !== null && revealed.ownerHouseholdId !== identity.householdId;
  const entry = crossHousehold
    ? await new AuditRepo(db, identity).recordCrossHouseholdReveal(revealed.ownerHouseholdId, {
        subjectId: bookingId,
        tripId,
      })
    : await new AuditRepo(db, identity).recordReveal({
        event: "confirmation_reveal",
        subjectType: "booking",
        subjectId: bookingId,
        field: "confirmation_number",
        tripId,
      });

  // The ephemeral half: the same event in the structured log stream, joined to
  // the row by auditId and to the request by the logger's own requestId. Ids
  // only -- the actor is a user id here, while the audit ROW carries the email
  // (a human-readable audit trail needs a name; a log stream does not).
  c.get("logger").info("confirmation_reveal", {
    auditId: entry.id,
    bookingId,
    tripId,
    householdId: identity.householdId,
    userId: identity.userId,
  });

  return c.json({ value });
});

// Read-only, and open to viewers for the same reason the booking list is: it
// returns exactly what GET /:tripId/bookings already returns, grouped. The
// confirmation numbers the matcher compares are decrypted inside the repo and
// never reach this response — see DuplicateRepo.forTrip.
trips.get("/:tripId/duplicates", async (c) =>
  c.json({
    groups: await new DuplicateRepo(c.get("db"), tripScopeOf(c), c.get("ring")).forTrip(
      c.req.param("tripId"),
    ),
  }),
);

trips.post("/:tripId/duplicates/merge", async (c) => {
  let body: unknown;
  try {
    body = await c.req.json();
  } catch {
    return c.json({ error: "Invalid JSON body" }, 400);
  }
  const parsed = mergeDuplicatesSchema.safeParse(body);
  if (!parsed.success) {
    return c.json({ error: "Invalid merge", details: parsed.error.issues }, 400);
  }
  // Deleting the merged-away rows is the point, so the failure modes matter:
  // an id outside this trip (NotFoundError, 404), a cross-kind pair or an
  // empty merge list (ValidationError, 400), and a viewer (ForbiddenError,
  // 403) all throw before any statement runs, and the batch itself is atomic.
  return c.json(
    await new DuplicateRepo(c.get("db"), tripScopeOf(c), c.get("ring")).merge(
      c.req.param("tripId"),
      parsed.data.keepId,
      parsed.data.mergeIds,
    ),
  );
});

trips.post("/:tripId/duplicates/dismiss", async (c) => {
  let body: unknown;
  try {
    body = await c.req.json();
  } catch {
    return c.json({ error: "Invalid JSON body" }, 400);
  }
  const parsed = dismissDuplicatesSchema.safeParse(body);
  if (!parsed.success) {
    return c.json({ error: "Invalid dismissal", details: parsed.error.issues }, 400);
  }
  await new DuplicateRepo(c.get("db"), tripScopeOf(c), c.get("ring")).dismiss(
    c.req.param("tripId"),
    parsed.data.bookingIds,
  );
  return c.body(null, 204);
});

trips.put("/:tripId/people/:personId", async (c) => {
  // Unknown trip/person in this household (NotFoundError, 404) or a viewer
  // role (ForbiddenError, 403) throw here and are mapped by app.onError.
  await new TripRepo(c.get("db"), c.get("identity")).addTraveler(
    c.req.param("tripId"),
    c.req.param("personId"),
  );
  return c.body(null, 204);
});

trips.delete("/:tripId/people/:personId", async (c) => {
  // The mirror of the PUT above. Unassigns only — the person comes off this
  // trip's bookings and its roster in one transaction; no booking is
  // cancelled or deleted. Idempotent for a person who is simply not on the
  // trip; 404 (NotFoundError) for a trip/person outside this household and
  // 403 (ForbiddenError) for a viewer, both mapped by app.onError.
  await new TripRepo(c.get("db"), c.get("identity")).removeTraveler(
    c.req.param("tripId"),
    c.req.param("personId"),
  );
  return c.body(null, 204);
});

trips.get("/:tripId/travelers", async (c) => {
  const identity = c.get("identity");
  const db = c.get("db");
  const tripRepo = new TripRepo(db, identity);
  // Issue #19: existence-check the parent FIRST. Both calls below are
  // household-scoped by TenantRepo, so an unknown or cross-household tripId
  // could never leak a foreign roster -- but it answered `200 []`, i.e. "this
  // trip exists and nobody is on it", while every sibling route
  // (/bookings, /itinerary, /rollup) answers 404 for the same input. A client
  // cannot distinguish an empty trip from an absent one, and a nested route
  // that reports success for a parent that does not exist is a bug waiting to
  // be built on.
  //
  // Belt and braces with the authorizeTrip middleware in index.ts, which
  // resolves the same trip and 404s when it cannot: this route must not depend
  // on a middleware REGISTRATION staying in place to keep its own contract.
  // #96: a collaborating household never sees the trip household's people
  // (names, passports, KTNs live on those rows). Its own people are not on
  // this trip's roster either, so the honest answer is an empty list.
  if (tripScopeOf(c).collaboration) return c.json([]);
  if (!(await tripRepo.findById(c.req.param("tripId")))) {
    throw new NotFoundError("Trip not found in this household");
  }
  const ids = new Set(await tripRepo.travelers(c.req.param("tripId")));
  const people = await new PersonRepo(db, identity, c.get("ring")).list();
  return c.json(people.filter((p) => ids.has(p.id)));
});
