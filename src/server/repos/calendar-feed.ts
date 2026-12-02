import { z } from "zod";
import { TenantRepo, ForbiddenError, NotFoundError } from "./base.js";
import type { HouseholdContext } from "./base.js";
import type { Keyring } from "../crypto/envelope.js";
import { openConfirmation } from "./confirmation.js";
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
export class CalendarFeedRepo extends TenantRepo {
  constructor(
    db: D1Database,
    ctx: HouseholdContext,
    private readonly ring: Keyring,
  ) {
    super(db, ctx);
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
  async events(feed: TokenRow) {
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
    const rows = await this.all<{
      id: string;
      title: string;
      location: string | null;
      starts_at: string;
      ends_at: string | null;
      confirmation_number: string | null;
    }>(
      `SELECT b.id,b.title,b.location,b.starts_at,b.ends_at,${feed.include_confirmations ? "b.confirmation_number" : "NULL AS confirmation_number"} FROM booking b WHERE {scope} AND b.status IN ('planned','booked') AND b.starts_at IS NOT NULL
   AND (?2 IS NULL OR EXISTS(SELECT 1 FROM booking_person bp WHERE bp.booking_id=b.id AND bp.person_id=?2) OR EXISTS(SELECT 1 FROM trip_person tp WHERE tp.trip_id=b.trip_id AND tp.person_id=?2))
   AND (?3 <> 'viewer' OR EXISTS(SELECT 1 FROM trip_member tm WHERE tm.trip_id=b.trip_id AND tm.user_id=?4)) ORDER BY b.starts_at,b.id`,
      feed.person_id,
      this.ctx.role,
      this.ctx.userId,
    );
    return Promise.all(
      rows.map(async (r) => ({
        id: r.id,
        title: r.title,
        location: r.location,
        startsAt: r.starts_at,
        endsAt: r.ends_at,
        confirmation: feed.include_confirmations
          ? await openConfirmation(
              this.householdCipher(this.ring),
              r.id,
              r.confirmation_number,
            )
          : null,
      })),
    );
  }
}
