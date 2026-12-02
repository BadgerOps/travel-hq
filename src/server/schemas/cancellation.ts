/**
 * Cancellation vocabulary shared by the repositories, the routes and the
 * extraction funnel (#87).
 *
 * Its own module, below both `repos/` and `ingest/`, for the same reason
 * `time.ts` is: the ingest normalizer must not drag the tenancy layer in just
 * to learn three words.
 *
 * Kept in sync by hand with the CHECK on `booking.refundability` and
 * `draft_booking.refundability` (migrations/0024). Exported as a value: the
 * route schemas, the extraction normalizer and the booking dialog all need the
 * list at runtime, and a second spelling of it is how one of them ends up
 * accepting a value the CHECK constraint rejects.
 */
export const REFUNDABILITY_VALUES = ["refundable", "credit_only", "non_refundable"] as const;

export type Refundability = (typeof REFUNDABILITY_VALUES)[number];

/** Long enough for a full policy paragraph; short enough to stay a note. */
export const MAX_CANCELLATION_TERMS_CHARS = 2000;

export function isRefundability(value: unknown): value is Refundability {
  return typeof value === "string" && (REFUNDABILITY_VALUES as readonly string[]).includes(value);
}
