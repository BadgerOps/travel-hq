import { Hono } from "hono";
import { z } from "zod";
import {
  BookingRepo,
  VISIBILITIES,
  BOOKING_STATUSES,
  MAX_REMINDER_LEAD_MINUTES,
  REFUNDABILITY_VALUES,
  REMINDER_MODES,
} from "../repos/booking.js";
import { MAX_CANCELLATION_TERMS_CHARS } from "../repos/validation.js";
import type { UpdateBookingInput } from "../repos/booking.js";
import { InboundEmailRepo } from "../repos/inbound-email.js";
import { ForbiddenError, NotFoundError, householdRoleOf } from "../repos/base.js";
import { BOOKING_KINDS } from "../schemas/booking-kinds.js";
import { isValidInstant, isValidTimezone } from "../time.js";
import { parseMime } from "../ingest/mime.js";
import type { AppEnv } from "../index.js";
import { tripScopeOf } from "../trip-authorization.js";
import { isJsonAction, readJsonBody } from "./request.js";
import {
  claimGeocodeRetrySlot,
  geocodeAndPersistBooking,
  isGeocodingEnabled,
  scheduleBookingGeocode,
} from "../geocoding.js";
import { hasValidCoordinates, resolveGeocodableQuery } from "../../shared/location.js";

/** The Private <-> Shared slider (#96). Strict: nothing else rides along. */
const sharingSchema = z
  .object({
    visibility: z.enum(VISIBILITIES),
    shareCost: z.boolean().optional(),
    shareConfirmation: z.boolean().optional(),
  })
  .strict();

const setStatusSchema = z.object({ status: z.enum(BOOKING_STATUSES) });

/**
 * `.nullable().optional()` is the tri-state at the HTTP boundary, exactly as
 * updateTripSchema established: the key may be absent (leave unchanged), null
 * (clear), or a value (replace). `kind`, `title` and `status` are optional but
 * never null — a booking must keep all three.
 *
 * `.strict()` for the same reason as updateTripSchema: an edit form that PUTs
 * back the whole object it was shown would otherwise send `id`,
 * `personIds`, or `confirmationNumberMasked`, which a permissive schema would
 * silently drop — leaving the operator believing they had edited a field they
 * had not, and (for the masked confirmation number) silently discarding an
 * edit that must instead be a loud 400.
 *
 * The timestamp/zone PAIRING and the startsAt <= endsAt ORDERING are
 * deliberately not checked here, unlike createBookingSchema: a partial patch is
 * only valid against the stored row (clearing `startsAtTz` alone breaks a
 * booking whose `startsAt` this request never mentions, and moving `endsAt`
 * alone can invert a range against a `startsAt` this request never mentions
 * either), and only BookingRepo.update can see that row.
 */
const updateBookingSchema = z
  .object({
    kind: z.enum(BOOKING_KINDS).optional(),
    title: z.string().min(1).optional(),
    location: z.string().nullable().optional(),
    latitude: z.number().finite().min(-90).max(90).nullable().optional(),
    longitude: z.number().finite().min(-180).max(180).nullable().optional(),
    startsAt: z
      .string()
      .refine(isValidInstant, {
        message: "startsAt must be an ISO-8601 instant with an explicit offset or Z",
      })
      .nullable()
      .optional(),
    startsAtTz: z
      .string()
      .refine(isValidTimezone, { message: "startsAtTz must be a valid IANA timezone" })
      .nullable()
      .optional(),
    endsAt: z
      .string()
      .refine(isValidInstant, {
        message: "endsAt must be an ISO-8601 instant with an explicit offset or Z",
      })
      .nullable()
      .optional(),
    endsAtTz: z
      .string()
      .refine(isValidTimezone, { message: "endsAtTz must be a valid IANA timezone" })
      .nullable()
      .optional(),
    // `.min(1)`: an empty string is not a confirmation number. Clearing one is
    // spelled `null`, so "" can only be an accident.
    confirmationNumber: z.string().min(1).nullable().optional(),
    // `.nonnegative()`: spend and points usage are not a signed ledger — see
    // assertNonNegativeAmount in repos/validation.ts. `null` still clears.
    costCents: z.number().int().nonnegative().nullable().optional(),
    pointsUsed: z.number().int().nonnegative().nullable().optional(),
    pointsProgram: z.string().nullable().optional(),
    status: z.enum(BOOKING_STATUSES).optional(),
    // Replaced wholesale when present, and validated against the effective
    // kind by parseDetails inside the repo.
    details: z.unknown().optional(),
    /**
     * The per-booking reminder override (#61). Two columns rather than one
     * nullable number, because the third state is real: `inherit` follows the
     * account default, `custom` uses `reminderLeadMinutes`, `off` means no
     * reminder at all. Not nullable — "no opinion" is spelled `inherit`.
     */
    reminderMode: z.enum(REMINDER_MODES).optional(),
    /**
     * `.min(0)`, not `.min(1)`: zero minutes is "tell me when it starts", a
     * lead time a person can legitimately choose, and conflating it with
     * `off` is precisely the bug the three-state mode exists to prevent.
     * `null` clears the stored number and lets `custom` fall back to the
     * account default.
     */
    reminderLeadMinutes: z
      .number()
      .int()
      .min(0)
      .max(MAX_REMINDER_LEAD_MINUTES)
      .nullable()
      .optional(),
    /**
     * The cancellation deadline (#87). Shape-checked here; the both-or-neither
     * PAIRING is the repo's, for the same reason as startsAt/startsAtTz: only
     * BookingRepo.update can see the stored half.
     */
    cancelBy: z
      .string()
      .refine(isValidInstant, {
        message: "cancelBy must be an ISO-8601 instant with an explicit offset or Z",
      })
      .nullable()
      .optional(),
    cancelByTz: z
      .string()
      .refine(isValidTimezone, { message: "cancelByTz must be a valid IANA timezone" })
      .nullable()
      .optional(),
    refundability: z.enum(REFUNDABILITY_VALUES).nullable().optional(),
    cancellationTerms: z.string().max(MAX_CANCELLATION_TERMS_CHARS).nullable().optional(),
    /** Must name a card in this household; the repo answers 404 otherwise. */
    paidWithCardId: z.string().min(1).nullable().optional(),
  })
  .strict();

export const bookings = new Hono<AppEnv>();

export type BookingSourceArtifact = {
  inboundEmailId: string;
  from: string;
  to: string;
  subject: string | null;
  receivedAt: string;
  textBody: string | null;
  calendars: string[];
};

bookings.get("/:bookingId/artifact", async (c) => {
  const identity = c.get("identity");
  if (householdRoleOf(identity) === "viewer" || Boolean(identity.tripRole)) {
    throw new ForbiddenError("Viewers and trip guests may not access source email artifacts");
  }
  const booking = await new BookingRepo(c.get("db"), tripScopeOf(c), c.get("ring")).findById(
    c.req.param("bookingId"),
  );
  if (!booking) throw new NotFoundError("Booking not found in this household");
  if (!booking.sourceInboundEmailId) {
    return c.json({ artifact: null });
  }
  // With the ring: since migration 0015 a stored message is sealed with the
  // envelope crypto, and without the key this artifact would render blank.
  const email = await new InboundEmailRepo(
    c.get("db"),
    identity,
    c.get("ring"),
    c.env.BLOBS,
  ).findById(booking.sourceInboundEmailId);
  if (!email) throw new NotFoundError("Source email not found in this household");
  const parsed = parseMime(email.raw);
  const artifact: BookingSourceArtifact = {
    inboundEmailId: email.id,
    from: email.from,
    to: email.to,
    subject: parsed.subject ?? email.subject,
    receivedAt: email.receivedAt,
    textBody: parsed.textBody,
    calendars: parsed.calendars,
  };
  return c.json({ artifact });
});

bookings.put("/:bookingId", async (c) => {
  const parsed = updateBookingSchema.safeParse(await readJsonBody(c.req.raw));
  if (!parsed.success) {
    return c.json({ error: "Invalid booking", details: parsed.error.issues }, 400);
  }
  const repo = new BookingRepo(c.get("db"), tripScopeOf(c), c.get("ring"));
  const bookingId = c.req.param("bookingId");
  const before = await repo.findById(bookingId);
  // NotFoundError (404), ForbiddenError (403), the repo's ValidationErrors
  // (400 — unpaired timezone, masked confirmation number, details that do not
  // match the kind) and a ZodError from parseDetails all reach app.onError,
  // which is the single place that decides status. No local try/catch.
  const updated = await repo.update(bookingId, parsed.data satisfies UpdateBookingInput);
  if (
    parsed.data.latitude === undefined &&
    parsed.data.longitude === undefined &&
    before &&
    resolveGeocodableQuery(before) !== resolveGeocodableQuery(updated)
  ) {
    scheduleBookingGeocode(c, updated);
  }
  return c.json(updated);
});

bookings.delete("/:bookingId", async (c) => {
  // Permanent, and deliberately not the same control as "cancel": the trip
  // page offers this for a booking a human has identified as a duplicate
  // import, and from the booking detail dialog behind an explicit confirm.
  // Unknown/cross-household ids (NotFoundError, 404) and a viewer role
  // (ForbiddenError, 403) reach app.onError.
  await new BookingRepo(c.get("db"), tripScopeOf(c), c.get("ring")).delete(
    c.req.param("bookingId"),
  );
  return c.body(null, 204);
});

bookings.put("/:bookingId/status", async (c) => {
  const parsed = setStatusSchema.safeParse(await readJsonBody(c.req.raw));
  if (!parsed.success) {
    return c.json({ error: "Invalid status", details: parsed.error.issues }, 400);
  }
  // Unknown/cross-household booking (NotFoundError, 404) and a viewer role
  // (ForbiddenError, 403) both reach app.onError.
  await new BookingRepo(c.get("db"), tripScopeOf(c), c.get("ring")).setStatus(
    c.req.param("bookingId"),
    parsed.data.status,
  );
  return c.body(null, 204);
});

/**
 * The Private <-> Shared slider (#96). JSON-only (a form cannot produce it),
 * and origin-checked by the app-wide CSRF middleware. The owner household's
 * owners/admins set any combination; the trip household's owners/admins may
 * only un-share another household's shared booking. Re-sealing the
 * confirmation number between the trip key and the owner household's DEK
 * happens inside the same conditional write.
 */
bookings.put("/:bookingId/sharing", async (c) => {
  if (!isJsonAction(c.req.raw)) {
    return c.json({ error: "This endpoint requires application/json" }, 415);
  }
  const parsed = sharingSchema.safeParse(await readJsonBody(c.req.raw));
  if (!parsed.success) {
    return c.json({ error: "Invalid sharing", details: parsed.error.issues }, 400);
  }
  return c.json(
    await new BookingRepo(c.get("db"), tripScopeOf(c), c.get("ring")).setSharing(
      c.req.param("bookingId"),
      parsed.data,
    ),
  );
});

/**
 * On-demand geocoding retry for a booking whose automatic geocoding failed
 * or predated migration 0033. Runs with a strict timeout and returns the
 * updated booking (with `latitude`/`longitude` populated if resolved).
 */
bookings.post("/:bookingId/geocode", async (c) => {
  const repo = new BookingRepo(c.get("db"), tripScopeOf(c), c.get("ring"));
  const booking = await repo.findById(c.req.param("bookingId"));
  if (!booking) throw new NotFoundError("Booking not found in this household");
  if (booking.ownedByViewer === false) {
    throw new ForbiddenError("Only the household that added this booking can change it");
  }
  const identity = tripScopeOf(c);
  if (identity.role === "viewer") {
    throw new ForbiddenError("Viewers may not geocode bookings");
  }
  if (!isGeocodingEnabled(c)) {
    return c.json({ error: "Geocoding is not configured for this deployment" }, 503);
  }
  if (hasValidCoordinates(booking)) {
    return c.json({ error: "Booking already has coordinates." }, 409);
  }
  const retryAfterSec = claimGeocodeRetrySlot(identity.householdId, booking.id);
  if (retryAfterSec > 0) {
    c.header("Retry-After", String(retryAfterSec));
    return c.json({ error: "Please wait before retrying geocoding for this booking." }, 429);
  }
  const updated = await geocodeAndPersistBooking(c, booking, { onlyIfUnmapped: true });
  return c.json(updated);
});
