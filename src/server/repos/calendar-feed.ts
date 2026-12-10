import { z } from "zod";
import { TenantRepo, ForbiddenError, NotFoundError } from "./base.js";
import type { HouseholdContext } from "./base.js";
import type { Keyring } from "../crypto/envelope.js";
import { confirmationRef, openConfirmation } from "./confirmation.js";
import { isTripEnvelope } from "../crypto/envelope.js";
import { AuditRepo } from "./audit.js";
import { log } from "../logging.js";
import { isValidCalendarDate } from "../time.js";
import type { CalendarEvent } from "../calendar.js";
import { newId } from "../ids.js";
export type CalendarFeed = {
  id: string;
  label: string;
  person_id: string | null;
  include_confirmations: number;
  revoked_at: string | null;
  created_at: string;
};
type TokenRow = CalendarFeed & { household_id: string; user_id: string };
export const feedSchema = z
  .object({
    label: z.string().trim().min(1).max(100),
    personId: z.string().nullable().default(null),
    includeConfirmations: z.boolean().default(false),
  })
  .strict();
export async function hashFeedToken(token: string) {
  const bytes = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(token),
  );
  return Array.from(new Uint8Array(bytes), (b) =>
    b.toString(16).padStart(2, "0"),
  ).join("");
}
const CALENDAR_LOOKBACK_DAYS = 365;
const CALENDAR_MAX_EVENTS = 500;
const MS_PER_DAY = 86_400_000;

export class CalendarFeedRepo extends TenantRepo {
  constructor(
    private readonly database: D1Database,
    ctx: HouseholdContext,
    private readonly ring: Keyring,
  ) {
    super(database, ctx);
  }
  async list() {
    return this.all<CalendarFeed>(
      "SELECT id,label,person_id,include_confirmations,revoked_at,created_at FROM calendar_feed_token WHERE {scope} AND user_id=?2 ORDER BY created_at DESC",
      this.ctx.userId,
    );
  }
  async create(input: unknown) {
    const v = feedSchema.parse(input);
    let person = v.personId;
    if (this.ctx.role === "viewer") {
      const own = await this.get<{ id: string }>(
        "SELECT id FROM person WHERE {scope} AND user_id=?2",
        this.ctx.userId,
      );
      if (!own || (person && person !== own.id) || v.includeConfirmations)
        throw new ForbiddenError(
          "Viewers may create only personal feeds without confirmations",
        );
      person = own.id;
    }
    if (
      person &&
      !(await this.get("SELECT id FROM person WHERE {scope} AND id=?2", person))
    )
      throw new NotFoundError("Person not found");
    const token = Array.from(crypto.getRandomValues(new Uint8Array(32)), (b) =>
      b.toString(16).padStart(2, "0"),
    ).join("");
    const id = newId();
    await this.roleExemptInsert(
      "Caller creates their own feed; viewer scope checked above",
      "calendar_feed_token",
      {
        id,
        user_id: this.ctx.userId,
        person_id: person,
        label: v.label,
        token_hash: await hashFeedToken(token),
        include_confirmations: Number(v.includeConfirmations),
        created_at: new Date().toISOString(),
      },
    );
    return { id, token };
  }
  async revoke(id: string) {
    const row = await this.get(
      "SELECT id FROM calendar_feed_token WHERE {scope} AND id=?2 AND user_id=?3",
      id,
      this.ctx.userId,
    );
    if (!row) throw new NotFoundError("Feed not found");
    await this.roleExemptRun(
      "Caller revokes only their own feed",
      "UPDATE calendar_feed_token SET revoked_at=?2 WHERE {scope} AND id=?3 AND user_id=?4",
      new Date().toISOString(),
      id,
      this.ctx.userId,
    );
  }
  /** Capability bootstrap: no household is known until the random token hash resolves. Never return this row to HTTP. */
  static async resolve(
    db: D1Database,
    token: string,
  ): Promise<(TokenRow & { role: HouseholdContext["role"] }) | null> {
    if (!/^[a-f0-9]{64}$/.test(token)) return null;
    return db
      .prepare(
        `SELECT f.id,f.household_id,f.user_id,f.person_id,f.label,f.include_confirmations,f.revoked_at,f.created_at,m.role FROM calendar_feed_token f JOIN household_member m ON m.household_id=f.household_id AND m.user_id=f.user_id WHERE f.token_hash=? AND f.revoked_at IS NULL`,
      )
      .bind(await hashFeedToken(token))
      .first();
  }
  async events(feed: TokenRow, now: Date = new Date()): Promise<CalendarEvent[]> {
    // Re-evaluate membership and person ownership on every fetch. A demoted owner cannot keep a household capability.
    if (this.ctx.role === "viewer") {
      if (!feed.person_id || feed.include_confirmations)
        throw new NotFoundError("Feed not found");
      if (
        !(await this.get(
          "SELECT id FROM person WHERE {scope} AND id=?2 AND user_id=?3",
          feed.person_id,
          this.ctx.userId,
        ))
      )
        throw new NotFoundError("Feed not found");
    }
    const cutoff = new Date(
      now.getTime() - CALENDAR_LOOKBACK_DAYS * MS_PER_DAY,
    )
      .toISOString()
      .slice(0, 10);
    const rows = await this.all<{
      id: string;
      trip_id: string;
      title: string;
      location: string | null;
      starts_at: string | null;
      ends_at: string | null;
      check_in: string | null;
      check_out: string | null;
      confirmation_number: string | null;
    }>(
      `SELECT b.id,b.trip_id,b.title,b.location,b.starts_at,b.ends_at,
              CASE WHEN b.kind='lodging' THEN json_extract(b.details,'$.checkInDate') END AS check_in,
              CASE WHEN b.kind='lodging' THEN json_extract(b.details,'$.checkOutDate') END AS check_out,
              ${feed.include_confirmations ? "b.confirmation_number" : "NULL AS confirmation_number"}
         FROM booking b
         JOIN trip t ON t.id=b.trip_id AND t.household_id=b.household_id
        WHERE b.{scope} AND b.owner_household_id = b.household_id
          AND t.status <> 'cancelled' AND b.status IN ('planned','booked')
          AND ((b.starts_at IS NOT NULL AND substr(COALESCE(b.ends_at, b.starts_at), 1, 10) >= ?5)
            OR (b.starts_at IS NULL AND b.kind='lodging' AND json_extract(b.details,'$.checkOutDate') >= ?5))
          AND (?2 IS NULL
            OR EXISTS(SELECT 1 FROM booking_person bp WHERE bp.booking_id=b.id AND bp.person_id=?2)
            OR (NOT EXISTS(SELECT 1 FROM booking_person bp WHERE bp.booking_id=b.id)
              AND EXISTS(SELECT 1 FROM trip_person tp WHERE tp.trip_id=b.trip_id AND tp.person_id=?2)))
          AND (?3 <> 'viewer' OR EXISTS(SELECT 1 FROM trip_member tm WHERE tm.trip_id=b.trip_id AND tm.user_id=?4))
        ORDER BY b.starts_at,b.id
        LIMIT ?6`,
      feed.person_id,
      this.ctx.role,
      this.ctx.userId,
      cutoff,
      CALENDAR_MAX_EVENTS,
    );
    // The capability issuer is the accountable actor, not the anonymous client
    // polling it. Resolve their email from membership rather than request data.
    const issuer = feed.include_confirmations
      ? await this.get<{ email: string }>(
          "SELECT u.email FROM household_member m JOIN user u ON u.id=m.user_id WHERE {scope} AND m.user_id=?2",
          this.ctx.userId,
        )
      : undefined;
    if (feed.include_confirmations && !issuer)
      throw new NotFoundError("Feed not found");
    const auditContext = { ...this.ctx, email: issuer?.email };
    const audit = new AuditRepo(this.database, auditContext);
    const results = await Promise.all(
      rows.map(
        async (
          r,
        ): Promise<{
          event: CalendarEvent;
          reveal: { subjectId: string; tripId: string } | null;
        } | null> => {
          const allDay = r.starts_at === null;
          // Old/partial lodging details must not generate malformed calendar lines.
          if (
            allDay &&
            (typeof r.check_in !== "string" ||
              typeof r.check_out !== "string" ||
              !isValidCalendarDate(r.check_in) ||
              !isValidCalendarDate(r.check_out) ||
              r.check_out <= r.check_in)
          )
            return null;
          let confirmation: string | null = null;
          if (feed.include_confirmations && r.confirmation_number !== null) {
            try {
              // An own booking whose number the household chose to share on
              // the trip is sealed under the trip key (#96).
              confirmation = isTripEnvelope(r.confirmation_number)
                ? await (await this.tripCipher(this.ring, r.trip_id)).open(
                    confirmationRef(r.id),
                    r.confirmation_number,
                  )
                : await openConfirmation(
                    this.householdCipher(this.ring),
                    r.id,
                    r.confirmation_number,
                  );
            } catch (error) {
              log.warn("calendar_confirmation_unreadable", {
                householdId: this.ctx.householdId,
                bookingId: r.id,
                feedId: feed.id,
                errorClass:
                  error instanceof Error ? error.constructor.name : "unknown",
              });
            }
          }
          return {
            event: {
              id: r.id,
              title: r.title,
              location: r.location,
              startsAt: r.starts_at ?? r.check_in!,
              endsAt: allDay ? r.check_out : r.ends_at,
              allDay,
              confirmation,
            },
            reveal: confirmation ? { subjectId: r.id, tripId: r.trip_id } : null,
          };
        },
      ),
    );
    const events: CalendarEvent[] = [];
    const reveals: { subjectId: string; tripId: string }[] = [];
    for (const item of results) {
      if (!item) continue;
      events.push(item.event);
      if (item.reveal) reveals.push(item.reveal);
    }
    // Audit failure must fail the export, not silently release a secret.
    // Keep this outside the decryption catch above.
    if (reveals.length > 0) {
      await audit.recordCalendarFeedReveals(feed.id, reveals);
    }
    return events;
  }
}
