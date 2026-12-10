import { z } from "zod";
import {
  TenantRepo,
  NotFoundError,
  ConflictError,
  ForbiddenError,
  householdRoleOf,
  ACCESS_CHANGED,
} from "./base.js";
import type { HouseholdContext } from "./base.js";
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
    cash_comparable_cents: z.number().int().nonnegative().nullable().default(null),
    credit_perk_id: z.string().nullable().default(null),
  })
  .strict()
  .refine(
    (v) =>
      (!v.starts_at || v.starts_at_tz) &&
      (!v.ends_at || v.ends_at_tz) &&
      (!v.starts_at || !v.ends_at || Date.parse(v.starts_at) <= Date.parse(v.ends_at)),
    "Invalid timing",
  );
/** Sharing fields, accepted on create and (optionally) on edit. #96. */
export const optionSharingSchema = z
  .object({
    visibility: z.enum(["private", "shared"]).optional(),
    share_cost: z.boolean().optional(),
  })
  .strict();

type OptionInput = z.infer<typeof optionSchema>;

/**
 * An option as the board receives it. On another household's option the
 * cost fields are null unless that household shared its cost (#96), and the
 * credit perk -- a card benefit of the OWNER household -- is never present.
 */
export type DecisionOption = Omit<
  OptionInput,
  "cost_cents" | "points_used" | "points_program" | "cash_comparable_cents"
> & {
  id: string;
  status: string;
  cost_cents: number | null;
  points_used: number | null;
  points_program: string | null;
  cash_comparable_cents: number | null;
  netCents: number | null;
  cpp: number | null;
  votes: { user_id: string; vote: string; note: string }[];
  owner_household_id?: string;
  owner_household_name?: string | null;
  ownedByViewer?: boolean;
  visibility?: "private" | "shared";
  share_cost?: boolean;
};
export type DecisionGroup = {
  id: string;
  trip_id: string;
  title: string;
  status: string;
  booking_id: string | null;
  options: DecisionOption[];
};

type OptionRow = Omit<DecisionOption, "share_cost" | "visibility" | "ownedByViewer"> & {
  household_id: string;
  group_id: string;
  owner_household_id: string;
  owner_household_name: string | null;
  visibility: string;
  share_cost: number;
  details: string | Record<string, unknown>;
};

export class DecisionRepo extends TenantRepo {
  /** Filters options on ownership/visibility and pins a collaborator to its trip (#96). */
  static override readonly collaborationAware = true;

  constructor(
    private readonly database: D1Database,
    ctx: HouseholdContext,
  ) {
    super(database, ctx);
  }

  private async access(tripId: string, write = false): Promise<void> {
    this.assertCollaborationTrip(tripId);
    if (this.ctx.collaboration) {
      const trip = await this.get<{ id: string }>(
        "SELECT id FROM trip WHERE {scope} AND id = ?2",
        tripId,
      );
      if (!trip) throw new NotFoundError("Trip not found");
      if (write && this.ctx.role === "viewer") throw new ForbiddenError("Read-only trip");
      return;
    }
    const access = await new TripAccessRepo(this.database, this.ctx).roleForTrip(tripId);
    if (!access) throw new NotFoundError("Trip not found");
    if (write && access === "viewer") throw new ForbiddenError("Read-only trip");
  }

  /** Trip-household writers (not collaborators) manage the decision groups themselves. */
  private requireTripHousehold(): void {
    if (this.isCollaborator) {
      throw new ForbiddenError("Only the household that owns this trip can change this decision");
    }
  }

  /** The trip household's owners/admins may moderate other households' SHARED options. */
  private isTripModerator(): boolean {
    const role = householdRoleOf(this.ctx);
    return (
      !this.isCollaborator &&
      !this.ctx.tripRole &&
      (role === "owner" || role === "admin") &&
      this.ctx.role !== "viewer"
    );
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
    if (groups.length === 0) return [];
    // Credits come from the CALLER household's own card portfolio (#96), and
    // only for a household writer: an individual trip guest, or a household
    // viewer, never sees the portfolio.
    const householdRole = householdRoleOf(this.ctx);
    const cards =
      (this.ctx.tripRole && !this.isCollaborator) ||
      householdRole === "viewer" ||
      this.ctx.role === "viewer"
        ? []
        : await new CardRepo(this.database, {
            householdId: this.callerHouseholdId,
            userId: this.ctx.userId,
            role: householdRole,
          }).listWithPerks();
    const optionRows = await this.all<OptionRow>(
      `SELECT o.*, (SELECT name FROM household h WHERE h.id = o.owner_household_id) AS owner_household_name
         FROM decision_option o
         JOIN decision_group g ON g.id = o.group_id AND g.household_id = o.household_id
        WHERE o.{scope} AND g.trip_id = ?2 AND (o.owner_household_id = ?3 OR o.visibility = 'shared')
        ORDER BY o.created_at, o.id`,
      tripId,
      this.callerHouseholdId,
    );
    const voteRows =
      optionRows.length === 0
        ? []
        : await this.all<{ option_id: string; user_id: string; vote: string; note: string }>(
            `SELECT v.option_id, v.user_id, v.vote, v.note
               FROM decision_vote v
               JOIN decision_option o ON o.id = v.option_id AND o.household_id = v.household_id
               JOIN decision_group g ON g.id = o.group_id AND g.household_id = o.household_id
              WHERE v.{scope} AND g.trip_id = ?2 AND (o.owner_household_id = ?3 OR o.visibility = 'shared')
              ORDER BY v.option_id, v.user_id`,
            tripId,
            this.callerHouseholdId,
          );
    const optionsByGroup = new Map<string, OptionRow[]>();
    for (const row of optionRows) {
      const list = optionsByGroup.get(row.group_id);
      if (list) list.push(row);
      else optionsByGroup.set(row.group_id, [row]);
    }
    const votesByOption = new Map<string, { user_id: string; vote: string; note: string }[]>();
    for (const { option_id, user_id, vote, note } of voteRows) {
      const list = votesByOption.get(option_id);
      const entry = { user_id, vote, note };
      if (list) list.push(entry);
      else votesByOption.set(option_id, [entry]);
    }
    for (const g of groups) {
      const rows = optionsByGroup.get(g.id) ?? [];
      g.options = [];
      for (const row of rows) {
        const owned = row.owner_household_id === this.callerHouseholdId;
        const shareCost = row.visibility === "shared" && row.share_cost === 1;
        const details = typeof row.details === "string" ? JSON.parse(row.details) : row.details;
        const { household_id: _household, ...rest } = row;
        void _household;
        const o: DecisionOption = {
          ...rest,
          details,
          visibility: row.visibility === "shared" ? "shared" : "private",
          share_cost: shareCost,
          ownedByViewer: owned,
          netCents: null,
          cpp: null,
          votes: votesByOption.get(row.id) ?? [],
        };
        if (owned) {
          const perk = cards
            .flatMap((c) => c.perks)
            .find(
              (p) =>
                p.id === row.credit_perk_id && !p.usedThisPeriod && p.kind === "statement_credit",
            );
          const cost = row.cost_cents ?? 0;
          o.netCents = Math.max(0, cost - (perk?.valueCents ?? 0));
          o.cpp =
            (row.points_used ?? 0) > 0 && row.cash_comparable_cents !== null
              ? (row.cash_comparable_cents - o.netCents) / row.points_used!
              : null;
        } else {
          o.credit_perk_id = null;
          if (shareCost) {
            o.netCents = row.cost_cents;
            o.cpp =
              (row.points_used ?? 0) > 0 &&
              row.cash_comparable_cents !== null &&
              row.cost_cents !== null
                ? (row.cash_comparable_cents - row.cost_cents) / row.points_used!
                : null;
          } else {
            o.cost_cents = null;
            o.points_used = null;
            o.points_program = null;
            o.cash_comparable_cents = null;
          }
        }
        g.options.push(o);
      }
    }
    return groups;
  }
  async createGroup(tripId: string, title: string) {
    await this.access(tripId, true);
    const id = newId();
    const written = await this.fencedInsert(
      "decision_group",
      {
        id,
        trip_id: tripId,
        title: z.string().trim().min(1).max(300).parse(title),
        created_at: new Date().toISOString(),
      },
      tripId,
    );
    if (!written) throw new ForbiddenError(ACCESS_CHANGED);
    return { id };
  }
  async updateGroup(tripId: string, id: string, title: string) {
    await this.group(tripId, id, true);
    this.requireTripHousehold();
    const fence = this.writerFence(tripId, 4);
    const changed = await this.runChanges(
      `UPDATE decision_group SET title=?2 WHERE {scope} AND id=?3${fence.sql}`,
      z.string().trim().min(1).max(300).parse(title),
      id,
      ...fence.params,
    );
    if (!changed) await this.raiseLostWrite(tripId, "Decision not found");
  }
  async deleteGroup(tripId: string, id: string) {
    const g = await this.group(tripId, id, true);
    this.requireTripHousehold();
    if (g.status !== "open") throw new ConflictError("Reopen first");
    // Deleting a group would cascade into options other households kept
    // private -- items this household may never see, let alone delete (#96).
    const foreignPrivate = await this.get<{ id: string }>(
      `SELECT id FROM decision_option
        WHERE {scope} AND group_id=?2 AND owner_household_id <> ?3 AND visibility = 'private' LIMIT 1`,
      id,
      this.callerHouseholdId,
    );
    if (foreignPrivate) {
      throw new ConflictError(
        "Another household has private options in this decision, so it can't be deleted",
      );
    }
    const fence = this.writerFence(tripId, 4);
    if (
      !(await this.runChanges(
        `DELETE FROM decision_group WHERE {scope} AND id=?2 AND status='open'
           AND NOT EXISTS (SELECT 1 FROM decision_option o WHERE o.group_id = decision_group.id
                            AND o.owner_household_id <> ?3 AND o.visibility = 'private')${fence.sql}`,
        id,
        this.callerHouseholdId,
        ...fence.params,
      ))
    )
      await this.raiseLostWrite(tripId);
  }

  /** Only the owner household's owners/admins may share an option with other households. */
  private requireSharingAuthority(): void {
    const role = householdRoleOf(this.ctx);
    if (
      this.ctx.role === "viewer" ||
      (role !== "owner" && role !== "admin") ||
      (this.ctx.tripRole && !this.isCollaborator)
    ) {
      throw new ForbiddenError(
        "Only household owners and admins may share options with other households",
      );
    }
  }

  async saveOption(tripId: string, groupId: string, input: unknown, id?: string) {
    const g = await this.group(tripId, groupId, true);
    if (g.status !== "open") throw new ConflictError("Reopen first");
    const raw = (input && typeof input === "object" ? input : {}) as Record<string, unknown>;
    const { visibility: rawVisibility, share_cost: rawShareCost, ...optionInput } = raw;
    const sharingInput = optionSharingSchema.parse({
      ...(rawVisibility !== undefined ? { visibility: rawVisibility } : {}),
      ...(rawShareCost !== undefined ? { share_cost: rawShareCost } : {}),
    });
    const parsed = optionSchema.parse(optionInput);
    const v: Record<string, unknown> = {
      ...parsed,
      details: JSON.stringify(parseDetails(parsed.kind, parsed.details)),
    };
    if (parsed.credit_perk_id) {
      // A statement credit is a benefit of the CALLER household's own cards.
      if ((this.ctx.tripRole && !this.isCollaborator) || householdRoleOf(this.ctx) === "viewer")
        throw new ForbiddenError("Household credits require household access");
      const p = await this.unscoped<{ id: string }>(
        "credit perk ownership pinned to the caller's own household",
        "SELECT id FROM card_perk WHERE household_id = ? AND id = ?",
        this.callerHouseholdId,
        parsed.credit_perk_id,
      );
      if (p.length === 0) throw new NotFoundError("Credit not found");
    }
    if (id) {
      const existing = await this.option(tripId, groupId, id);
      if (existing.owner_household_id !== this.callerHouseholdId) {
        throw new ForbiddenError("Only the household that added this option can change it");
      }
      // Sharing columns are written ONLY when this request names them (#96):
      // an ordinary edit must never write back the sharing state it happened
      // to read, or it would silently undo a concurrent un-share. When they
      // ARE named, the caller needs sharing authority, and the UPDATE is
      // conditioned on the sharing state that decision was made against.
      const sharingNamed =
        sharingInput.visibility !== undefined || sharingInput.share_cost !== undefined;
      const guard: unknown[] = [];
      let guardSql = "";
      if (sharingNamed) {
        this.requireSharingAuthority();
        const visibility =
          sharingInput.visibility ?? (existing.visibility === "shared" ? "shared" : "private");
        const shareCost =
          visibility === "shared" && (sharingInput.share_cost ?? existing.share_cost === 1);
        v.visibility = visibility;
        v.share_cost = shareCost ? 1 : 0;
      }
      const keys = Object.keys(v);
      let next = keys.length + 4;
      if (sharingNamed) {
        guardSql = ` AND visibility=?${next} AND share_cost=?${next + 1}`;
        guard.push(existing.visibility, existing.share_cost);
        next += 2;
      }
      const fence = this.writerFence(tripId, next);
      if (
        !(await this.runChanges(
          `UPDATE decision_option SET ${keys
            .map((k, i) => `${k}=?${i + 2}`)
            .join(
              ",",
            )} WHERE {scope} AND id=?${keys.length + 2} AND owner_household_id=?${keys.length + 3} AND EXISTS(SELECT 1 FROM decision_group g WHERE g.id=decision_option.group_id AND g.status='open')${guardSql}${fence.sql}`,
          ...Object.values(v),
          id,
          this.callerHouseholdId,
          ...guard,
          ...fence.params,
        ))
      )
        await this.raiseLostWrite(tripId);
    } else {
      const visibility = sharingInput.visibility ?? "private";
      const shareCost = visibility === "shared" && sharingInput.share_cost === true;
      if (visibility === "shared") this.requireSharingAuthority();
      id = newId();
      const values: Record<string, unknown> = {
        id,
        ...v,
        owner_household_id: this.callerHouseholdId,
        visibility,
        share_cost: shareCost ? 1 : 0,
        created_at: new Date().toISOString(),
      };
      const fence = this.writerFence(tripId, Object.keys(values).length + 3);
      const count = await this.runChanges(
        `INSERT INTO decision_option(household_id,group_id,${Object.keys(values).join(",")}) SELECT household_id,id,${Object.keys(
          values,
        )
          .map((_, i) => `?${i + 3}`)
          .join(",")} FROM decision_group WHERE {scope} AND id=?2 AND status='open'${fence.sql}`,
        groupId,
        ...Object.values(values),
        ...fence.params,
      );
      if (!count) await this.raiseLostWrite(tripId);
    }
    return { id };
  }

  /**
   * The Private <-> Shared slider for one option (#96). The owner household's
   * owners/admins set it; the trip household's owners/admins may only
   * un-share another household's shared option.
   */
  async setOptionSharing(tripId: string, groupId: string, id: string, input: unknown) {
    await this.group(tripId, groupId, true);
    const sharing = optionSharingSchema.parse(input);
    const existing = await this.option(tripId, groupId, id);
    let visibility: "private" | "shared";
    let shareCost: boolean;
    if (existing.owner_household_id === this.callerHouseholdId) {
      this.requireSharingAuthority();
      visibility = sharing.visibility ?? (existing.visibility === "shared" ? "shared" : "private");
      shareCost = visibility === "shared" && (sharing.share_cost ?? existing.share_cost === 1);
    } else {
      if (
        !this.isTripModerator() ||
        sharing.visibility !== "private" ||
        sharing.share_cost === true
      ) {
        throw new ForbiddenError("You can only stop sharing another household's option");
      }
      visibility = "private";
      shareCost = false;
    }
    const fence = this.writerFence(tripId, 8);
    if (
      !(await this.runChanges(
        `UPDATE decision_option SET visibility=?2, share_cost=?3
          WHERE {scope} AND id=?4 AND owner_household_id=?5 AND visibility=?6 AND share_cost=?7${fence.sql}`,
        visibility,
        shareCost ? 1 : 0,
        id,
        existing.owner_household_id,
        existing.visibility,
        existing.share_cost,
        ...fence.params,
      ))
    )
      await this.raiseLostWrite(tripId);
  }

  private async option(tripId: string, groupId: string, id: string): Promise<OptionRow> {
    await this.group(tripId, groupId);
    const o = await this.get<OptionRow>(
      `SELECT * FROM decision_option
        WHERE {scope} AND group_id=?2 AND id=?3 AND (owner_household_id = ?4 OR visibility = 'shared')`,
      groupId,
      id,
      this.callerHouseholdId,
    );
    if (!o) throw new NotFoundError("Option not found");
    return o;
  }
  async deleteOption(t: string, g: string, id: string) {
    const group = await this.group(t, g, true);
    if (group.status !== "open") throw new ConflictError("Reopen first");
    const o = await this.option(t, g, id);
    if (o.owner_household_id !== this.callerHouseholdId && !this.isTripModerator()) {
      throw new ForbiddenError("Only the household that added this option can delete it");
    }
    const fence = this.writerFence(t, 5);
    if (
      !(await this.runChanges(
        `DELETE FROM decision_option WHERE {scope} AND id=?2 AND owner_household_id=?3
           AND (owner_household_id=?4 OR visibility='shared')
           AND EXISTS(SELECT 1 FROM decision_group g WHERE g.id=decision_option.group_id AND g.status='open')${fence.sql}`,
        id,
        o.owner_household_id,
        this.callerHouseholdId,
        ...fence.params,
      ))
    )
      await this.raiseLostWrite(t);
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
        `INSERT INTO decision_vote(household_id,option_id,user_id,vote,note) SELECT household_id,id,?3,?4,?5 FROM decision_option WHERE {scope} AND id=?2 AND (owner_household_id=?6 OR visibility='shared') ON CONFLICT(option_id,user_id) DO UPDATE SET vote=excluded.vote,note=excluded.note`,
        id,
        this.ctx.userId,
        vote,
        text,
        this.callerHouseholdId,
      );
  }

  /**
   * Promote an option to a booking. The booking keeps the option's OWNER
   * household, visibility and share_cost (#96): choosing another household's
   * shared option creates THAT household's booking, exactly as visible as the
   * option was. The owner household may choose its own options; the trip
   * household's owners/admins may also decide on a shared option. Nobody can
   * choose an option they cannot see.
   */
  async chooseOption(t: string, g: string, id: string) {
    const group = await this.group(t, g, true);
    const option = await this.option(t, g, id);
    if (group.status !== "open") throw new ConflictError("Already decided");
    if (option.owner_household_id !== this.callerHouseholdId && !this.isTripModerator()) {
      throw new ForbiddenError("Only the household that added this option can choose it");
    }
    const bookingId = newId();
    const h = this.ctx.householdId;
    const fence = this.writerFence(t, "anon");
    await this.unscopedBatchRun(
      "Atomic promotion; every statement binds household and group, conditional insert prevents concurrent duplicate winners",
      [
        {
          sql: `INSERT INTO booking(id,household_id,owner_household_id,visibility,share_cost,share_confirmation,trip_id,kind,title,details,location,starts_at,starts_at_tz,ends_at,ends_at_tz,cost_cents,points_used,points_program,status,created_at) SELECT ?,o.household_id,o.owner_household_id,o.visibility,CASE WHEN o.visibility='shared' THEN o.share_cost ELSE 0 END,0,g.trip_id,o.kind,o.title,o.details,o.location,o.starts_at,o.starts_at_tz,o.ends_at,o.ends_at_tz,o.cost_cents,o.points_used,o.points_program,'planned',? FROM decision_option o JOIN decision_group g ON g.id=o.group_id AND g.household_id=o.household_id WHERE o.household_id=? AND g.id=? AND o.id=? AND g.status='open' AND (o.owner_household_id=? OR o.visibility='shared')${fence.sql}`,
          params: [
            bookingId,
            new Date().toISOString(),
            h,
            g,
            id,
            this.callerHouseholdId,
            ...fence.params,
          ],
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
    if ((await this.group(t, g)).booking_id !== bookingId) {
      await this.raiseLostWrite(t);
      throw new ConflictError("Another option was chosen");
    }
    return { bookingId };
  }

  /**
   * Undo a promotion, deleting the booking it created. That booking belongs
   * to the chosen option's owner household, so only that household -- or the
   * trip household moderating a booking still SHARED with it -- may undo it.
   */
  async reopenGroup(t: string, g: string) {
    const group = await this.group(t, g, true);
    if (group.status !== "decided") throw new ConflictError("Already open");
    const h = this.ctx.householdId;
    if (group.booking_id) {
      const booking = await this.get<{ owner_household_id: string; visibility: string }>(
        "SELECT owner_household_id, visibility FROM booking WHERE {scope} AND id=?2",
        group.booking_id,
      );
      if (
        booking &&
        booking.owner_household_id !== this.callerHouseholdId &&
        !(this.isTripModerator() && booking.visibility === "shared")
      ) {
        throw new ForbiddenError(
          "Only the household that owns the chosen booking can reopen this decision",
        );
      }
    } else {
      this.requireTripHousehold();
    }
    // One atomic claim gates EVERY statement (#96 re-review 3): it is
    // written only if, at commit time, the group still records exactly the
    // promotion read above, the caller may still remove that booking (its
    // owner -- or a trip-household moderator while it is SHARED), and the
    // caller's live writer authority holds. A concurrent un-share,
    // re-decision or revocation therefore changes nothing at all: no
    // half-reopened group still pointing at a private booking.
    const fence = this.writerFence(t, "anon");
    const claimId = newId();
    const claimed = " AND EXISTS (SELECT 1 FROM write_claim rc WHERE rc.id = ?)";
    const bookingGuard = group.booking_id
      ? ` AND EXISTS (SELECT 1 FROM booking rb WHERE rb.id = ? AND rb.household_id = ? AND (rb.owner_household_id = ?${
          this.isTripModerator() ? " OR rb.visibility = 'shared'" : ""
        }))`
      : "";
    const bookingParams = group.booking_id ? [group.booking_id, h, this.callerHouseholdId] : [];
    const results = await this.unscopedBatchRun(
      "Undo only the recorded promotion in this household; every statement requires this operation's claim",
      [
        {
          sql: `INSERT INTO write_claim (id, household_id, kind, subject_id, created_at)
                SELECT ?, ?, 'decision_reopen', ?, ?
                 WHERE EXISTS (SELECT 1 FROM decision_group rg WHERE rg.id = ? AND rg.household_id = ? AND rg.trip_id = ?
                                 AND rg.status = 'decided' AND rg.booking_id IS ?)${bookingGuard}${fence.sql}`,
          params: [
            claimId,
            h,
            g,
            new Date().toISOString(),
            g,
            h,
            t,
            group.booking_id,
            ...bookingParams,
            ...fence.params,
          ],
        },
        {
          sql: `UPDATE decision_option SET status='open' WHERE household_id=? AND group_id=?${claimed}`,
          params: [h, g, claimId],
        },
        {
          sql: `UPDATE decision_group SET status='open',booking_id=NULL WHERE household_id=? AND id=? AND booking_id IS ?${claimed}`,
          params: [h, g, group.booking_id, claimId],
        },
        {
          sql: `DELETE FROM booking WHERE household_id=? AND id=?${claimed}`,
          params: [h, group.booking_id, claimId],
        },
        { sql: "DELETE FROM write_claim WHERE id = ?", params: [claimId] },
      ],
    );
    if ((results[0]?.meta?.changes ?? 0) !== 1) await this.raiseLostWrite(t);
  }
}
