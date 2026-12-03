import { z } from "zod";
import {
  TenantRepo,
  NotFoundError,
  ConflictError,
  ForbiddenError,
} from "./base.js";
import { newId } from "../ids.js";
import { TripAccessRepo } from "./trip-access.js";
import { CardRepo } from "./card.js";
import { BOOKING_KINDS, parseDetails } from "../schemas/booking-kinds.js";
import { isValidInstant, isValidTimezone } from "../time.js";

export const optionSchema = z
  .object({
    title: z.string().trim().min(1).max(300),
    kind: z.enum(BOOKING_KINDS).default("other"),
    details: z.record(z.string(), z.unknown()).default({}),
    location: z.string().max(500).nullable().default(null),
    starts_at: z.string().refine(isValidInstant).nullable().default(null),
    starts_at_tz: z.string().refine(isValidTimezone).nullable().default(null),
    ends_at: z.string().refine(isValidInstant).nullable().default(null),
    ends_at_tz: z.string().refine(isValidTimezone).nullable().default(null),
    cost_cents: z.number().int().nonnegative(),
    points_used: z.number().int().nonnegative().default(0),
    points_program: z.string().max(100).nullable().default(null),
    cash_comparable_cents: z
      .number()
      .int()
      .nonnegative()
      .nullable()
      .default(null),
    credit_perk_id: z.string().nullable().default(null),
  })
  .strict()
  .refine(
    (v) =>
      (!v.starts_at || v.starts_at_tz) &&
      (!v.ends_at || v.ends_at_tz) &&
      (!v.starts_at ||
        !v.ends_at ||
        Date.parse(v.starts_at) <= Date.parse(v.ends_at)),
    "Invalid timing",
  );
export type DecisionOption = z.infer<typeof optionSchema> & {
  id: string;
  status: string;
  netCents: number;
  cpp: number | null;
  votes: { user_id: string; vote: string; note: string }[];
};
export type DecisionGroup = {
  id: string;
  trip_id: string;
  title: string;
  status: string;
  booking_id: string | null;
  options: DecisionOption[];
};
export class DecisionRepo extends TenantRepo {
  private async access(tripId: string, write = false) {
    const access = await new TripAccessRepo(
      this.database,
      this.ctx,
    ).roleForTrip(tripId);
    if (!access) throw new NotFoundError("Trip not found");
    if (write && access === "viewer")
      throw new ForbiddenError("Read-only trip");
  }
  constructor(
    private readonly database: D1Database,
    ctx: import("./base.js").HouseholdContext,
  ) {
    super(database, ctx);
  }
  private async group(tripId: string, id: string, write = false) {
    await this.access(tripId, write);
    const g = await this.get<DecisionGroup>(
      "SELECT * FROM decision_group WHERE {scope} AND trip_id=?2 AND id=?3",
      tripId,
      id,
    );
    if (!g) throw new NotFoundError("Decision not found");
    return g;
  }
  async list(tripId: string): Promise<DecisionGroup[]> {
    await this.access(tripId);
    const groups = await this.all<DecisionGroup>(
      "SELECT * FROM decision_group WHERE {scope} AND trip_id=?2 ORDER BY created_at,id",
      tripId,
    );
    // Shared-trip access does not grant access to the household card portfolio.
    const cards =
      this.ctx.tripRole || this.ctx.role === "viewer"
        ? []
        : await new CardRepo(this.database, this.ctx).listWithPerks();
    for (const g of groups) {
      g.options = await this.all<DecisionOption>(
        "SELECT * FROM decision_option WHERE {scope} AND group_id=?2 ORDER BY created_at,id",
        g.id,
      );
      for (const o of g.options) {
        if (typeof o.details === "string") o.details = JSON.parse(o.details);
        const perk = cards
          .flatMap((c) => c.perks)
          .find(
            (p) =>
              p.id === o.credit_perk_id &&
              !p.usedThisPeriod &&
              p.kind === "statement_credit",
          );
        o.netCents = Math.max(0, o.cost_cents - (perk?.valueCents ?? 0));
        o.cpp =
          o.points_used > 0 && o.cash_comparable_cents !== null
            ? (o.cash_comparable_cents - o.netCents) / o.points_used
            : null;
        o.votes = await this.all(
          "SELECT user_id,vote,note FROM decision_vote WHERE {scope} AND option_id=?2",
          o.id,
        );
      }
    }
    return groups;
  }
  async createGroup(tripId: string, title: string) {
    await this.access(tripId, true);
    const id = newId();
    await this.insert("decision_group", {
      id,
      trip_id: tripId,
      title: z.string().trim().min(1).max(300).parse(title),
      created_at: new Date().toISOString(),
    });
    return { id };
  }
  async updateGroup(tripId: string, id: string, title: string) {
    await this.group(tripId, id, true);
    await this.run(
      "UPDATE decision_group SET title=?2 WHERE {scope} AND id=?3",
      z.string().trim().min(1).max(300).parse(title),
      id,
    );
  }
  async deleteGroup(tripId: string, id: string) {
    const g = await this.group(tripId, id, true);
    if (g.status !== "open") throw new ConflictError("Reopen first");
    if (
      !(await this.runChanges(
        "DELETE FROM decision_group WHERE {scope} AND id=?2 AND status='open'",
        id,
      ))
    )
      throw new ConflictError("Decision changed; refresh");
  }
  async saveOption(
    tripId: string,
    groupId: string,
    input: unknown,
    id?: string,
  ) {
    const g = await this.group(tripId, groupId, true);
    if (g.status !== "open") throw new ConflictError("Reopen first");
    const parsed = optionSchema.parse(input);
    const v = {
      ...parsed,
      details: JSON.stringify(parseDetails(parsed.kind, parsed.details)),
    };
    if (v.credit_perk_id) {
      if (this.ctx.tripRole)
        throw new ForbiddenError("Household credits require household access");
      const p = await this.get(
        "SELECT id FROM card_perk WHERE {scope} AND id=?2",
        v.credit_perk_id,
      );
      if (!p) throw new NotFoundError("Credit not found");
    }
    if (id) {
      await this.option(tripId, groupId, id);
      if (
        !(await this.runChanges(
          `UPDATE decision_option SET ${Object.keys(v)
            .map((k, i) => `${k}=?${i + 2}`)
            .join(
              ",",
            )} WHERE {scope} AND id=?${Object.keys(v).length + 2} AND EXISTS(SELECT 1 FROM decision_group g WHERE g.id=decision_option.group_id AND g.status='open')`,
          ...Object.values(v),
          id,
        ))
      )
        throw new ConflictError("Decision changed; refresh");
    } else {
      id = newId();
      const values = { id, ...v, created_at: new Date().toISOString() };
      const count = await this.runChanges(
        `INSERT INTO decision_option(household_id,group_id,${Object.keys(values).join(",")}) SELECT household_id,id,${Object.keys(
          values,
        )
          .map((_, i) => `?${i + 3}`)
          .join(
            ",",
          )} FROM decision_group WHERE {scope} AND id=?2 AND status='open'`,
        groupId,
        ...Object.values(values),
      );
      if (!count) throw new ConflictError("Decision changed; refresh");
    }
    return { id };
  }
  private async option(tripId: string, groupId: string, id: string) {
    await this.group(tripId, groupId);
    const o = await this.get<DecisionOption>(
      "SELECT * FROM decision_option WHERE {scope} AND group_id=?2 AND id=?3",
      groupId,
      id,
    );
    if (!o) throw new NotFoundError("Option not found");
    return o;
  }
  async deleteOption(t: string, g: string, id: string) {
    const group = await this.group(t, g, true);
    if (group.status !== "open") throw new ConflictError("Reopen first");
    await this.option(t, g, id);
    if (
      !(await this.runChanges(
        "DELETE FROM decision_option WHERE {scope} AND id=?2 AND EXISTS(SELECT 1 FROM decision_group g WHERE g.id=decision_option.group_id AND g.status='open')",
        id,
      ))
    )
      throw new ConflictError("Decision changed; refresh");
  }
  async vote(t: string, g: string, id: string, value: unknown, note = "") {
    await this.option(t, g, id);
    const vote = z.enum(["up", "down", "favorite"]).nullable().parse(value);
    const text = z.string().max(2000).parse(note);
    if (vote === null)
      await this.roleExemptRun(
        "Caller clears only their own vote",
        "DELETE FROM decision_vote WHERE {scope} AND option_id=?2 AND user_id=?3",
        id,
        this.ctx.userId,
      );
    else
      await this.roleExemptRun(
        "Caller writes only their own vote on an accessible option",
        `INSERT INTO decision_vote(household_id,option_id,user_id,vote,note) SELECT household_id,id,?3,?4,?5 FROM decision_option WHERE {scope} AND id=?2 ON CONFLICT(option_id,user_id) DO UPDATE SET vote=excluded.vote,note=excluded.note`,
        id,
        this.ctx.userId,
        vote,
        text,
      );
  }
  async chooseOption(t: string, g: string, id: string) {
    const group = await this.group(t, g, true);
    await this.option(t, g, id);
    if (group.status !== "open") throw new ConflictError("Already decided");
    const bookingId = newId();
    const h = this.ctx.householdId;
    await this.unscopedBatchRun(
      "Atomic promotion; every statement binds household and group, conditional insert prevents concurrent duplicate winners",
      [
        {
          sql: `INSERT INTO booking(id,household_id,trip_id,kind,title,details,location,starts_at,starts_at_tz,ends_at,ends_at_tz,cost_cents,points_used,points_program,status,created_at) SELECT ?,o.household_id,g.trip_id,o.kind,o.title,o.details,o.location,o.starts_at,o.starts_at_tz,o.ends_at,o.ends_at_tz,o.cost_cents,o.points_used,o.points_program,'planned',? FROM decision_option o JOIN decision_group g ON g.id=o.group_id AND g.household_id=o.household_id WHERE o.household_id=? AND g.id=? AND o.id=? AND g.status='open'`,
          params: [bookingId, new Date().toISOString(), h, g, id],
        },
        {
          sql: `UPDATE decision_group SET status='decided',booking_id=? WHERE household_id=? AND id=? AND status='open' AND EXISTS(SELECT 1 FROM booking WHERE id=?)`,
          params: [bookingId, h, g, bookingId],
        },
        {
          sql: `UPDATE decision_option SET status=CASE WHEN id=? THEN 'chosen' ELSE 'archived' END WHERE household_id=? AND group_id=? AND EXISTS(SELECT 1 FROM decision_group WHERE id=? AND booking_id=?)`,
          params: [id, h, g, g, bookingId],
        },
      ],
    );
    if ((await this.group(t, g)).booking_id !== bookingId)
      throw new ConflictError("Another option was chosen");
    return { bookingId };
  }
  async reopenGroup(t: string, g: string) {
    const group = await this.group(t, g, true);
    if (group.status !== "decided") throw new ConflictError("Already open");
    const h = this.ctx.householdId;
    await this.unscopedBatchRun(
      "Undo only the recorded promotion in this household; all statements atomic",
      [
        {
          sql: "UPDATE decision_option SET status='open' WHERE household_id=? AND group_id=? AND EXISTS(SELECT 1 FROM decision_group WHERE id=? AND booking_id IS ? AND status='decided')",
          params: [h, g, g, group.booking_id],
        },
        {
          sql: "UPDATE decision_group SET status='open',booking_id=NULL WHERE household_id=? AND id=? AND booking_id IS ? AND status='decided'",
          params: [h, g, group.booking_id],
        },
        {
          sql: "DELETE FROM booking WHERE household_id=? AND id=?",
          params: [h, group.booking_id],
        },
      ],
    );
  }
}
