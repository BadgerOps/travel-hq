import { newId } from "../ids.js";
import type { HouseholdCipher, Keyring, TripCipher } from "../crypto/envelope.js";
import { isTripEnvelope } from "../crypto/envelope.js";
import { randomToken, sha256Hex } from "../oidc/tokens.js";
import {
  ACCESS_CHANGED,
  ConflictError,
  ForbiddenError,
  NotFoundError,
  TenantRepo,
  ValidationError,
  householdRoleOf,
} from "./base.js";
import type { CollaborationScope, CollaboratorRole, HouseholdContext, Role } from "./base.js";
import { confirmationRef } from "./confirmation.js";
import { householdCipher } from "./household-key.js";
import { tripCipher } from "./trip-key.js";
import type { Trip, TripRow } from "./trip.js";
import { toTrip } from "./trip.js";
import type { BookingSummary, BookingSummaryRow } from "./booking.js";
import { toBookingSummary } from "./booking.js";

/**
 * Cross-tenant trip collaboration (issue #96).
 *
 * A trip belongs to ONE household (the trip household, A). Its owners/admins
 * can mint single-use invite links that let ANOTHER household (B) join the
 * trip as a `contributor` or `viewer`. Joining shares the trip -- its title,
 * dates and the items each household explicitly slides to Shared -- and
 * NOTHING else: not A's people, passports, cards, loyalty accounts, settings,
 * inbound mail, audit log or other trips, and none of B's either.
 *
 * This is the ONE repository that reads across households on purpose. Every
 * statement below is an explicit `unscoped*` call whose reason names which
 * household it is pinned to and why; tests/server/architecture.test.ts keeps
 * it (with TripAccessRepo) on an explicit allowlist of cross-household
 * repositories, so a second one cannot appear unnoticed.
 *
 * `ctx` is ALWAYS the caller's own, unmodified household identity (B for a
 * collaborator, A for the trip household). The trip-scoped context the rest
 * of the request runs under is minted here by `collaboratorScope()`, and
 * never by rewriting the caller's identity.
 */

export const COLLABORATOR_ROLES = [
  "contributor",
  "viewer",
] as const satisfies readonly CollaboratorRole[];
export const TRIP_INVITE_TTL_MS = 7 * 24 * 60 * 60 * 1000;
/** A redeemable token is 43 base64url chars; anything far off is not one. */
const MAX_TOKEN_CHARS = 256;

export type TripCollaboratorHousehold = {
  householdId: string;
  householdName: string;
  role: CollaboratorRole;
  createdAt: string;
};

export type TripCollaboratorInviteStatus = "pending" | "accepted" | "revoked" | "expired";

export type TripCollaboratorInvite = {
  id: string;
  tripId: string;
  role: CollaboratorRole;
  expiresAt: string;
  acceptedAt: string | null;
  acceptedByHouseholdId: string | null;
  revokedAt: string | null;
  createdAt: string;
  status: TripCollaboratorInviteStatus;
};

export type TripCollaborators = {
  households: TripCollaboratorHousehold[];
  invites: TripCollaboratorInvite[];
};

/** What an invite link shows before it is accepted. No ids, no secrets. */
export type TripInvitePreview = {
  tripTitle: string;
  destination: string | null;
  startsOn: string | null;
  endsOn: string | null;
  ownerHouseholdName: string;
  role: CollaboratorRole;
  expiresAt: string;
};

/** The trip-scoped repository context for one authorized collaborator request. */
export type CollaboratorContext = HouseholdContext & {
  collaboration: CollaborationScope;
  role: "admin" | "viewer";
  tripRole: "editor" | "viewer";
};

type InviteRow = {
  id: string;
  trip_id: string;
  role: CollaboratorRole;
  expires_at: string;
  accepted_at: string | null;
  accepted_by_household_id: string | null;
  revoked_at: string | null;
  created_at: string;
};

const INVITE_COLUMNS =
  "id, trip_id, role, expires_at, accepted_at, accepted_by_household_id, revoked_at, created_at";

function toInvite(row: InviteRow, now = new Date()): TripCollaboratorInvite {
  return {
    id: row.id,
    tripId: row.trip_id,
    role: row.role,
    expiresAt: row.expires_at,
    acceptedAt: row.accepted_at,
    acceptedByHouseholdId: row.accepted_by_household_id,
    revokedAt: row.revoked_at,
    createdAt: row.created_at,
    status: row.revoked_at
      ? "revoked"
      : row.accepted_at
        ? "accepted"
        : row.expires_at <= now.toISOString()
          ? "expired"
          : "pending",
  };
}

/**
 * Invalid, expired, revoked and already-used links are one answer, so a
 * guessed or stale token learns nothing about which it was.
 */
export class TripInviteInvalidError extends NotFoundError {
  constructor() {
    super("This trip invite link is no longer valid");
  }
}

function assertCollaboratorRole(role: unknown): CollaboratorRole {
  if (role !== "contributor" && role !== "viewer") {
    throw new ValidationError("Choose a role of contributor or viewer");
  }
  return role;
}

/**
 * min(caller's household role, the household's collaborator role). Only a
 * household owner/admin in a CONTRIBUTOR household may write; everyone else
 * reads. Recomputed on every request from live rows, so demoting the caller
 * in B, demoting B on the trip, removing the caller from B, or removing B
 * from the trip all take effect on the very next request.
 */
export function effectiveCollaboratorWrite(
  householdRole: Role,
  collaboratorRole: CollaboratorRole,
): boolean {
  return householdRole !== "viewer" && collaboratorRole === "contributor";
}

/**
 * "The caller is a REAL member of the collaborating household `c`" (#96),
 * re-checked live in every cross-household lookup. Binds one parameter: the
 * caller's user id.
 *
 * Owners and admins are real members. A viewer is one only with a linked
 * person row in that household -- the same distinction
 * HouseholdMemberRepo.requireRosterRead() draws. An individual trip guest
 * (0014) also holds a viewer household_member row, but no person row: they
 * were invited to ONE trip of that household, and must not inherit every
 * trip other households share with it.
 */
const REAL_MEMBER_SQL = `EXISTS (
  SELECT 1 FROM household_member rm
   WHERE rm.household_id = c.household_id AND rm.user_id = ?
     AND (rm.role IN ('owner','admin')
          OR EXISTS (SELECT 1 FROM person rp WHERE rp.household_id = rm.household_id AND rp.user_id = rm.user_id)))`;

export class CollaborativeTripRepo extends TenantRepo {
  constructor(
    db: D1Database,
    ctx: HouseholdContext,
    private readonly ring?: Keyring,
  ) {
    super(db, ctx);
    if (ctx.collaboration || ctx.tripRole) {
      // Always built from the caller's own household identity; a trip-scoped
      // (elevated or collaborator) context must never manage collaboration.
      throw new ForbiddenError("Trip collaboration requires a household identity");
    }
  }

  // ------------------------------------------------------------------ access

  /**
   * The caller household's collaborator row for a trip it does NOT own, or
   * undefined. Never answers for the caller's own trips (those go through
   * TripAccessRepo unchanged).
   */
  async collaboratorScope(tripId: string): Promise<CollaboratorContext | undefined> {
    const rows = await this.unscoped<{ household_id: string; role: CollaboratorRole }>(
      "cross-household trip access: pinned to the caller's own household id from its resolved identity",
      `SELECT t.household_id, c.role
         FROM trip_collaborator_household c
         JOIN trip t ON t.id = c.trip_id
        WHERE c.trip_id = ? AND c.household_id = ? AND t.household_id <> c.household_id
          AND ${REAL_MEMBER_SQL}`,
      tripId,
      this.ctx.householdId,
      this.ctx.userId,
    );
    const row = rows[0];
    if (!row) return undefined;
    const householdRole = householdRoleOf(this.ctx);
    const write = effectiveCollaboratorWrite(householdRole, row.role);
    const identity = this.ctx as HouseholdContext & { email?: string; displayName?: string | null };
    return {
      ...(identity.email !== undefined ? { email: identity.email } : {}),
      ...(identity.displayName !== undefined ? { displayName: identity.displayName } : {}),
      householdId: row.household_id,
      userId: this.ctx.userId,
      role: write ? "admin" : "viewer",
      tripRole: write ? "editor" : "viewer",
      householdRole,
      collaboration: {
        tripId,
        callerHouseholdId: this.ctx.householdId,
        callerHouseholdRole: householdRole,
        collaboratorRole: row.role,
      },
    };
  }

  /**
   * The trip of a booking the caller household may address on a trip shared
   * with it: its own booking, or one another household slid to Shared.
   * Undefined otherwise -- a private booking of another household is
   * indistinguishable from one that does not exist.
   */
  async tripIdForBooking(bookingId: string): Promise<string | undefined> {
    const rows = await this.unscoped<{ trip_id: string }>(
      "cross-household booking lookup: pinned to a trip shared with the caller's own household, and to rows it owns or that were explicitly shared",
      `SELECT b.trip_id
         FROM booking b
         JOIN trip_collaborator_household c ON c.trip_id = b.trip_id AND c.household_id = ?
        WHERE b.id = ?
          AND b.household_id <> c.household_id
          AND (b.owner_household_id = c.household_id OR b.visibility = 'shared')
          AND ${REAL_MEMBER_SQL}`,
      this.ctx.householdId,
      bookingId,
      this.ctx.userId,
    );
    return rows[0]?.trip_id;
  }

  /** Trips owned by other households and shared with the caller's household. */
  async sharedTrips(): Promise<Trip[]> {
    const rows = await this.unscoped<TripRow & { collaborator_role: CollaboratorRole }>(
      "cross-household trip list: only trips joined by the caller's own household",
      `SELECT t.*, c.role AS collaborator_role,
              oh.name AS owner_household_name,
              (SELECT COUNT(*) FROM trip_collaborator_household cc WHERE cc.trip_id = t.id)
                AS collaborating_household_count
         FROM trip_collaborator_household c
         JOIN trip t ON t.id = c.trip_id
         JOIN household oh ON oh.id = t.household_id
        WHERE c.household_id = ? AND t.household_id <> c.household_id
          AND ${REAL_MEMBER_SQL}
        ORDER BY t.starts_on IS NULL, t.starts_on`,
      this.ctx.householdId,
      this.ctx.userId,
    );
    const viewerName = await this.householdName(this.ctx.householdId);
    return rows.map((row) => this.toSharedTrip(row, viewerName));
  }

  /**
   * Batch lightweight booking summaries for trips shared with the caller's
   * household. Enforces REAL_MEMBER_SQL and cross-household visibility so a
   * collaborator sees only its own bookings and explicitly shared bookings,
   * never private rows or another household's personIds.
   */
  async sharedTripBookingSummaries(tripIds: string[]): Promise<Record<string, BookingSummary[]>> {
    const uniqueTripIds = [...new Set(tripIds)];
    const byTrip: Record<string, BookingSummary[]> = {};
    for (const id of uniqueTripIds) byTrip[id] = [];
    if (uniqueTripIds.length === 0) return byTrip;

    const batchSize = 90;
    for (let offset = 0; offset < uniqueTripIds.length; offset += batchSize) {
      const batch = uniqueTripIds.slice(offset, offset + batchSize);
      const placeholders = batch.map(() => "?").join(", ");
      const rows = await this.unscoped<BookingSummaryRow>(
        "cross-household booking summaries: pinned to trips joined by the caller's own household, and to rows it owns or that were explicitly shared",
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
           JOIN trip_collaborator_household c
             ON c.trip_id = b.trip_id AND c.household_id = ?
          WHERE b.household_id <> c.household_id
            AND b.status != 'cancelled'
            AND (b.owner_household_id = c.household_id OR b.visibility = 'shared')
            AND ${REAL_MEMBER_SQL}
            AND b.trip_id IN (${placeholders})
          ORDER BY b.starts_at IS NULL, b.starts_at`,
        this.ctx.householdId,
        this.ctx.userId,
        ...batch,
      );

      for (const row of rows) {
        const owned = (row.owner_household_id ?? row.household_id) === this.ctx.householdId;
        const summary = toBookingSummary(row, owned, []);
        const list = byTrip[row.trip_id];
        if (list) list.push(summary);
        else byTrip[row.trip_id] = [summary];
      }
    }

    return byTrip;
  }

  /** One shared trip, as GET /api/trips/:id answers it for a collaborator. */
  async sharedTrip(tripId: string): Promise<Trip | undefined> {
    const rows = await this.unscoped<TripRow & { collaborator_role: CollaboratorRole }>(
      "cross-household trip read: only a trip joined by the caller's own household",
      `SELECT t.*, c.role AS collaborator_role,
              oh.name AS owner_household_name,
              (SELECT COUNT(*) FROM trip_collaborator_household cc WHERE cc.trip_id = t.id)
                AS collaborating_household_count
         FROM trip_collaborator_household c
         JOIN trip t ON t.id = c.trip_id
         JOIN household oh ON oh.id = t.household_id
        WHERE c.household_id = ? AND c.trip_id = ? AND t.household_id <> c.household_id
          AND ${REAL_MEMBER_SQL}`,
      this.ctx.householdId,
      tripId,
      this.ctx.userId,
    );
    const row = rows[0];
    if (!row) return undefined;
    return this.toSharedTrip(row, await this.householdName(this.ctx.householdId));
  }

  private toSharedTrip(
    row: TripRow & { collaborator_role: CollaboratorRole },
    viewerName: string | null,
  ): Trip {
    const write = effectiveCollaboratorWrite(householdRoleOf(this.ctx), row.collaborator_role);
    return {
      ...toTrip({ ...row, access_role: write ? "editor" : "viewer" }),
      isSharedTrip: true,
      ownerHouseholdId: row.household_id,
      ownerHouseholdName: row.owner_household_name ?? null,
      collaboratorRole: row.collaborator_role,
      viewerHouseholdId: this.ctx.householdId,
      viewerHouseholdName: viewerName,
      collaboratingHouseholdCount: row.collaborating_household_count ?? 0,
    };
  }

  private async householdName(householdId: string): Promise<string | null> {
    const rows = await this.unscoped<{ name: string }>(
      "the caller's own household name, for the Private slider label",
      "SELECT name FROM household WHERE id = ?",
      householdId,
    );
    return rows[0]?.name ?? null;
  }

  // ------------------------------------------- trip household: management

  /**
   * Owners and admins of the TRIP household manage who collaborates. Not a
   * trip guest (tripRole), not a household viewer, and never a collaborator.
   */
  private async requireManager(tripId: string): Promise<void> {
    if (this.ctx.role !== "owner" && this.ctx.role !== "admin") {
      throw new ForbiddenError(
        "Only household owners and admins may share a trip with other households",
      );
    }
    const trip = await this.get<{ id: string }>(
      "SELECT id FROM trip WHERE {scope} AND id = ?2",
      tripId,
    );
    if (!trip) throw new NotFoundError("Trip not found in this household");
  }

  /**
   * The checks above run BEFORE the write, so on their own they would let an
   * in-flight request finish after its caller lost the role. Every
   * management mutation therefore also carries one of these predicates in
   * its own SQL (or in its batch's first, claim-writing statement): the
   * caller is STILL, at commit time, a member with the required role.
   *
   *   manager: owner/admin of the household that still owns the trip;
   *   owner:   owner of the given household (leave, redeem).
   */
  private liveManager(tripId: string): { sql: string; params: unknown[] } {
    return {
      sql:
        " AND EXISTS (SELECT 1 FROM household_member lm WHERE lm.household_id = ? AND lm.user_id = ? AND lm.role IN ('owner','admin'))" +
        " AND EXISTS (SELECT 1 FROM trip lt WHERE lt.id = ? AND lt.household_id = ?)",
      params: [this.ctx.householdId, this.ctx.userId, tripId, this.ctx.householdId],
    };
  }

  private liveOwner(householdId: string): { sql: string; params: unknown[] } {
    return {
      sql: " AND EXISTS (SELECT 1 FROM household_member lo WHERE lo.household_id = ? AND lo.user_id = ? AND lo.role = 'owner')",
      params: [householdId, this.ctx.userId],
    };
  }

  /** A guarded write changed nothing: 403 if the live authority is what failed. */
  private async assertStillAuthorized(guard: { sql: string; params: unknown[] }): Promise<void> {
    const rows = await this.unscoped<{ ok: number }>(
      "live-authority probe: the caller's own membership row and trip ownership, no data",
      `SELECT 1 AS ok WHERE 1${guard.sql}`,
      ...guard.params,
    );
    if (rows.length === 0) throw new ForbiddenError(ACCESS_CHANGED);
  }

  /** One guarded statement; returns how many rows it changed. */
  private async guardedRun(reason: string, sql: string, params: unknown[]): Promise<number> {
    const [result] = await this.unscopedBatchRun(reason, [{ sql, params }]);
    return result?.meta?.changes ?? 0;
  }

  async list(tripId: string, now = new Date()): Promise<TripCollaborators> {
    await this.requireManager(tripId);
    const households = await this.unscoped<{
      household_id: string;
      name: string;
      role: CollaboratorRole;
      created_at: string;
    }>(
      "collaborator list for a trip confirmed in the caller's household above",
      `SELECT c.household_id, h.name, c.role, c.created_at
         FROM trip_collaborator_household c
         JOIN household h ON h.id = c.household_id
        WHERE c.trip_id = ?
        ORDER BY c.created_at, c.household_id`,
      tripId,
    );
    const invites = await this.unscoped<InviteRow>(
      "invite list for a trip confirmed in the caller's household above",
      `SELECT ${INVITE_COLUMNS} FROM trip_collaborator_invite
        WHERE trip_id = ? AND accepted_at IS NULL AND revoked_at IS NULL AND expires_at > ?
        ORDER BY created_at DESC`,
      tripId,
      now.toISOString(),
    );
    return {
      households: households.map((h) => ({
        householdId: h.household_id,
        householdName: h.name,
        role: h.role,
        createdAt: h.created_at,
      })),
      invites: invites.map((row) => toInvite(row, now)),
    };
  }

  /**
   * A single-use link. The token exists ONLY in the return value: the row
   * holds its SHA-256.
   */
  async createInvite(
    tripId: string,
    role: CollaboratorRole,
    now = new Date(),
  ): Promise<{ invite: TripCollaboratorInvite; token: string }> {
    assertCollaboratorRole(role);
    await this.requireManager(tripId);
    const token = randomToken();
    const id = newId();
    const at = now.toISOString();
    const guard = this.liveManager(tripId);
    const written = await this.guardedRun(
      "invite row for a trip confirmed in the caller's household above; written only while the caller is still a manager",
      `INSERT INTO trip_collaborator_invite
         (id, trip_id, role, token_hash, invited_by_user_id, expires_at, created_at)
       SELECT ?, ?, ?, ?, ?, ?, ? WHERE 1${guard.sql}`,
      [
        id,
        tripId,
        role,
        await sha256Hex(token),
        this.ctx.userId,
        new Date(now.getTime() + TRIP_INVITE_TTL_MS).toISOString(),
        at,
        ...guard.params,
      ],
    );
    if (written !== 1) {
      await this.assertStillAuthorized(guard);
      throw new ConflictError("The invite could not be created; try again");
    }
    const row = await this.inviteRow(tripId, id);
    if (!row) throw new Error("Trip invite disappeared after being written");
    return { invite: toInvite(row, now), token };
  }

  async revokeInvite(
    tripId: string,
    inviteId: string,
    now = new Date(),
  ): Promise<TripCollaboratorInvite> {
    await this.requireManager(tripId);
    const row = await this.inviteRow(tripId, inviteId);
    if (!row) throw new NotFoundError("Invite not found");
    if (row.accepted_at) throw new ConflictError("That invite has already been accepted");
    const guard = this.liveManager(tripId);
    const revoked = await this.guardedRun(
      "invite revoke for a trip confirmed in the caller's household above; only while the caller is still a manager",
      `UPDATE trip_collaborator_invite SET revoked_at = ?
        WHERE id = ? AND trip_id = ? AND accepted_at IS NULL AND revoked_at IS NULL${guard.sql}`,
      [now.toISOString(), inviteId, tripId, ...guard.params],
    );
    // Nothing changed: a lost role is 403; otherwise it was already revoked
    // or accepted, which the re-read below reports.
    if (revoked === 0) await this.assertStillAuthorized(guard);
    const after = await this.inviteRow(tripId, inviteId);
    if (!after) throw new NotFoundError("Invite not found");
    if (after.accepted_at) throw new ConflictError("That invite has already been accepted");
    return toInvite(after, now);
  }

  private async inviteRow(tripId: string, id: string): Promise<InviteRow | undefined> {
    const rows = await this.unscoped<InviteRow>(
      "invite read, pinned to a trip id the caller already proved is its household's",
      `SELECT ${INVITE_COLUMNS} FROM trip_collaborator_invite WHERE id = ? AND trip_id = ?`,
      id,
      tripId,
    );
    return rows[0];
  }

  async setRole(
    tripId: string,
    householdId: string,
    role: CollaboratorRole,
  ): Promise<TripCollaboratorHousehold> {
    assertCollaboratorRole(role);
    await this.requireManager(tripId);
    const guard = this.liveManager(tripId);
    const changed = await this.guardedRun(
      "collaborator role change for a trip confirmed in the caller's household above; only while the caller is still a manager",
      `UPDATE trip_collaborator_household SET role = ? WHERE trip_id = ? AND household_id = ?${guard.sql}`,
      [role, tripId, householdId, ...guard.params],
    );
    if (changed === 0) await this.assertStillAuthorized(guard);
    const found = (await this.list(tripId)).households.find((h) => h.householdId === householdId);
    if (!found) throw new NotFoundError("That household is not collaborating on this trip");
    return found;
  }

  /**
   * Remove a collaborating household (trip household owner/admin), or LEAVE
   * a shared trip (the collaborating household's own owner).
   *
   * Either way the departing household's items on the trip are un-shared on
   * the way out -- every booking and decision option it owns there goes back
   * to Private, and every confirmation number it had shared is re-sealed
   * under ITS OWN household DEK, so the trip key can no longer open it. The
   * rows themselves are kept (they are that household's data, and a re-invite
   * restores them); nobody else on the trip can see them any more.
   */
  async removeHousehold(tripId: string, householdId: string): Promise<void> {
    const leaving = householdId === this.ctx.householdId;
    if (leaving) {
      if (this.ctx.role !== "owner") {
        throw new ForbiddenError("Only a household owner may leave a shared trip");
      }
      const scope = await this.collaboratorScope(tripId);
      if (!scope) throw new NotFoundError("Trip not found");
    } else {
      await this.requireManager(tripId);
      const present = await this.unscoped<{ household_id: string }>(
        "collaborator existence check for a trip confirmed in the caller's household above",
        "SELECT household_id FROM trip_collaborator_household WHERE trip_id = ? AND household_id = ?",
        tripId,
        householdId,
      );
      if (present.length === 0)
        throw new NotFoundError("That household is not collaborating on this trip");
    }

    // Leaving needs the caller to still own the departing household;
    // removing needs them to still manage the trip household. Checked again
    // inside the revocation batch's claim.
    await this.revokeAndReseal(
      tripId,
      householdId,
      leaving ? this.liveOwner(householdId) : this.liveManager(tripId),
    );
  }

  /** Seams for the re-seal step; overridable so tests can inject a failure. */
  protected tripKeys(tripId: string): Pick<TripCipher, "open"> {
    if (!this.ring) throw new Error("A keyring is required to re-seal shared confirmation numbers");
    return tripCipher(this.d1Handle, tripId, this.ring);
  }

  protected ownerKeys(householdId: string): Pick<HouseholdCipher, "seal"> {
    if (!this.ring) throw new Error("A keyring is required to re-seal shared confirmation numbers");
    return householdCipher(this.d1Handle, householdId, this.ring);
  }

  /**
   * Revocation and re-sealing as ONE atomic step (#96).
   *
   *   1. Read every trip-key (`t1.`) confirmation number the departing
   *      household owns on the trip, and prepare its replacement under that
   *      household's OWN DEK -- all decryption and encryption happens here,
   *      before anything is written. A key, D1 or Worker failure in this
   *      phase changes nothing, and the caller can simply retry.
   *   2. One D1 batch. Statement 0 writes a claim ONLY if the departing
   *      household is still collaborating and its trip-key envelopes are
   *      still exactly the set read in step 1 (same rows, same ciphertext).
   *      Every later statement -- each ciphertext swap, the privacy reset of
   *      its bookings and options, and the membership DELETE -- requires that
   *      claim, and the last statement removes it.
   *
   * A concurrent edit in between therefore leaves membership AND ciphertext
   * untouched (409, retry), instead of revoking access while a confirmation
   * number is still readable with the trip key.
   */
  private async revokeAndReseal(
    tripId: string,
    householdId: string,
    authority: { sql: string; params: unknown[] },
  ): Promise<void> {
    for (let attempt = 0; attempt < 3; attempt++) {
      const rows = await this.unscoped<{ id: string; confirmation_number: string }>(
        "re-seal read pinned to (trip, departing household) before revocation",
        `SELECT id, confirmation_number FROM booking
          WHERE trip_id = ? AND owner_household_id = ? AND household_id <> owner_household_id
            AND confirmation_number LIKE 't1.%'
          ORDER BY id`,
        tripId,
        householdId,
      );
      const replacements: { id: string; from: string; to: string }[] = [];
      if (rows.length > 0) {
        const fromTrip = this.tripKeys(tripId);
        const toOwner = this.ownerKeys(householdId);
        for (const row of rows) {
          if (!isTripEnvelope(row.confirmation_number)) continue;
          const plain = await fromTrip.open(confirmationRef(row.id), row.confirmation_number);
          replacements.push({
            id: row.id,
            from: row.confirmation_number,
            to: await toOwner.seal(confirmationRef(row.id), plain),
          });
        }
      }

      const claimId = newId();
      const claimed = " AND EXISTS (SELECT 1 FROM write_claim wc WHERE wc.id = ?)";
      // The expected (id, old ciphertext, new ciphertext) triples travel as
      // ONE JSON parameter, read through json_each: every statement binds
      // the same few parameters however many confirmations are re-sealed
      // (D1 caps a statement at 100 bound parameters).
      const swaps = JSON.stringify(replacements.map((r) => [r.id, r.from, r.to]));
      const statements: { sql: string; params: unknown[] }[] = [
        {
          // The claim: still collaborating, the trip-sealed set is EXACTLY
          // the set prepared above (same count, every id still holding the
          // very ciphertext that was opened, ids distinct).
          sql: `INSERT INTO write_claim (id, household_id, kind, subject_id, created_at)
                SELECT ?, ?, 'collaborator_revoke', ?, ?
                 WHERE EXISTS (SELECT 1 FROM trip_collaborator_household WHERE trip_id = ? AND household_id = ?)
                   AND (SELECT COUNT(*) FROM booking
                         WHERE trip_id = ? AND owner_household_id = ? AND household_id <> owner_household_id
                           AND confirmation_number LIKE 't1.%') = ?
                   AND (SELECT COUNT(*) FROM json_each(?) e
                          JOIN booking x ON x.id = json_extract(e.value, '$[0]')
                         WHERE x.trip_id = ? AND x.owner_household_id = ?
                           AND x.confirmation_number = json_extract(e.value, '$[1]')) = ?
                   AND (SELECT COUNT(DISTINCT json_extract(value, '$[0]')) FROM json_each(?)) = ?${authority.sql}`,
          params: [
            claimId,
            householdId,
            tripId,
            new Date().toISOString(),
            tripId,
            householdId,
            tripId,
            householdId,
            replacements.length,
            swaps,
            tripId,
            householdId,
            replacements.length,
            swaps,
            replacements.length,
            ...authority.params,
          ],
        },
        {
          // Every swap in one set-based statement, each still checking the
          // old ciphertext it replaces.
          sql: `UPDATE booking
                   SET confirmation_number = (SELECT json_extract(e.value, '$[2]') FROM json_each(?) e
                                               WHERE json_extract(e.value, '$[0]') = booking.id)
                 WHERE trip_id = ? AND owner_household_id = ?
                   AND id IN (SELECT json_extract(value, '$[0]') FROM json_each(?))
                   AND confirmation_number = (SELECT json_extract(e.value, '$[1]') FROM json_each(?) e
                                               WHERE json_extract(e.value, '$[0]') = booking.id)${claimed}`,
          params: [swaps, tripId, householdId, swaps, swaps, claimId],
        },
        {
          sql: `UPDATE booking SET visibility = 'private', share_cost = 0, share_confirmation = 0
                 WHERE trip_id = ? AND owner_household_id = ? AND household_id <> owner_household_id${claimed}`,
          params: [tripId, householdId, claimId],
        },
        {
          sql: `UPDATE decision_option SET visibility = 'private', share_cost = 0
                 WHERE owner_household_id = ? AND household_id <> owner_household_id
                   AND group_id IN (SELECT id FROM decision_group WHERE trip_id = ?)${claimed}`,
          params: [householdId, tripId, claimId],
        },
        {
          sql: `DELETE FROM trip_collaborator_household WHERE trip_id = ? AND household_id = ?${claimed}`,
          params: [tripId, householdId, claimId],
        },
        { sql: "DELETE FROM write_claim WHERE id = ?", params: [claimId] },
      ];
      const results = await this.unscopedBatchRun(
        "atomic collaboration revocation + re-seal: pinned to (trip, departing household); trip ownership or the caller's own membership proved above; every statement requires this operation's claim",
        statements,
      );
      if ((results[0]?.meta?.changes ?? 0) === 1) return;
      await this.assertStillAuthorized(authority);
      const still = await this.unscoped<{ household_id: string }>(
        "post-batch check: is the departing household still collaborating?",
        "SELECT household_id FROM trip_collaborator_household WHERE trip_id = ? AND household_id = ?",
        tripId,
        householdId,
      );
      if (still.length === 0)
        throw new NotFoundError("That household is not collaborating on this trip");
    }
    throw new ConflictError(
      "Shared confirmation numbers changed while removing this household; try again",
    );
  }

  // ---------------------------------------------------- redeeming household

  private async pendingInvite(
    token: unknown,
    now: Date,
  ): Promise<InviteRow & { trip_household_id: string }> {
    if (typeof token !== "string" || token.length < 16 || token.length > MAX_TOKEN_CHARS) {
      throw new TripInviteInvalidError();
    }
    const rows = await this.unscoped<InviteRow & { trip_household_id: string }>(
      "bearer-capability lookup by token hash; nothing is returned to the caller beyond a preview",
      `SELECT i.id, i.trip_id, i.role, i.expires_at, i.accepted_at, i.accepted_by_household_id,
              i.revoked_at, i.created_at, t.household_id AS trip_household_id
         FROM trip_collaborator_invite i
         JOIN trip t ON t.id = i.trip_id
        WHERE i.token_hash = ?`,
      await sha256Hex(token),
    );
    const row = rows[0];
    if (!row || toInvite(row, now).status !== "pending") throw new TripInviteInvalidError();
    return row;
  }

  async preview(token: unknown, now = new Date()): Promise<TripInvitePreview> {
    const invite = await this.pendingInvite(token, now);
    const rows = await this.unscoped<{
      title: string;
      destination: string | null;
      starts_on: string | null;
      ends_on: string | null;
      owner_name: string;
    }>(
      "invite preview: the trip a valid bearer link names",
      `SELECT t.title, t.destination, t.starts_on, t.ends_on, h.name AS owner_name
         FROM trip t JOIN household h ON h.id = t.household_id WHERE t.id = ?`,
      invite.trip_id,
    );
    const trip = rows[0];
    if (!trip) throw new TripInviteInvalidError();
    return {
      tripTitle: trip.title,
      destination: trip.destination,
      startsOn: trip.starts_on,
      endsOn: trip.ends_on,
      ownerHouseholdName: trip.owner_name,
      role: invite.role,
      expiresAt: invite.expires_at,
    };
  }

  /**
   * Accept a household invite FOR THE CALLER'S ACTIVE HOUSEHOLD. Only that
   * household's owner may commit it. One D1 batch: the first statement claims
   * the invite with a random claim_id (compare-and-set on
   * accepted/revoked/expiry), and the collaborator row is inserted only if
   * THAT claim won -- so two concurrent redemptions produce exactly one
   * collaborator and one consumed link, never two.
   */
  async redeem(
    token: unknown,
    now = new Date(),
  ): Promise<{ tripId: string; role: CollaboratorRole }> {
    if (this.ctx.role !== "owner") {
      throw new ForbiddenError("Only a household owner may join a shared trip for the household");
    }
    const invite = await this.pendingInvite(token, now);
    if (invite.trip_household_id === this.ctx.householdId) {
      throw new ValidationError("This trip already belongs to your household");
    }
    const already = await this.unscoped<{ household_id: string }>(
      "collaborator existence check pinned to the caller's own household",
      "SELECT household_id FROM trip_collaborator_household WHERE trip_id = ? AND household_id = ?",
      invite.trip_id,
      this.ctx.householdId,
    );
    if (already.length > 0) {
      throw new ConflictError("Your household is already collaborating on this trip");
    }

    const at = now.toISOString();
    const claimId = randomToken();
    // The claim (statement 0) is written only while the caller still owns
    // the redeeming household; the INSERT requires that claim.
    const owner = this.liveOwner(this.ctx.householdId);
    await this.unscopedBatchRun(
      "single-use invite redemption: claim-then-insert in one atomic batch, pinned to the caller's own household",
      [
        {
          sql: `UPDATE trip_collaborator_invite
                   SET accepted_at = ?, claim_id = ?, accepted_by_household_id = ?
                 WHERE id = ? AND accepted_at IS NULL AND revoked_at IS NULL AND expires_at > ?${owner.sql}`,
          params: [at, claimId, this.ctx.householdId, invite.id, at, ...owner.params],
        },
        {
          sql: `INSERT INTO trip_collaborator_household (trip_id, household_id, role, invited_by_user_id, created_at)
                SELECT i.trip_id, ?, i.role, i.invited_by_user_id, ?
                  FROM trip_collaborator_invite i
                  JOIN trip t ON t.id = i.trip_id
                 WHERE i.id = ? AND i.claim_id = ? AND i.revoked_at IS NULL
                   AND t.household_id <> ?
                   AND NOT EXISTS (SELECT 1 FROM trip_collaborator_household x
                                    WHERE x.trip_id = i.trip_id AND x.household_id = ?)`,
          params: [
            this.ctx.householdId,
            at,
            invite.id,
            claimId,
            this.ctx.householdId,
            this.ctx.householdId,
          ],
        },
      ],
    );
    const won = await this.unscoped<{ claim_id: string | null }>(
      "redemption outcome check for the invite just claimed",
      "SELECT claim_id FROM trip_collaborator_invite WHERE id = ?",
      invite.id,
    );
    if (won[0]?.claim_id !== claimId) {
      await this.assertStillAuthorized(owner);
      throw new TripInviteInvalidError();
    }
    const joined = await this.collaboratorScope(invite.trip_id);
    if (!joined) throw new TripInviteInvalidError();
    return { tripId: invite.trip_id, role: joined.collaboration.collaboratorRole };
  }
}
