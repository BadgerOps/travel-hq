import { newId } from "../ids.js";
import type { Keyring } from "../crypto/envelope.js";
import { isPlausibleEmail, normalizeEmail, randomToken, sha256Hex } from "../oidc/tokens.js";
import { NotFoundError, TenantRepo, ValidationError } from "./base.js";
import type { HouseholdContext, Role } from "./base.js";
import { AuditRepo } from "./audit.js";
import { INVITABLE_ROLES, displayNameFromEmail } from "./household-member.js";
import type { InvitableRole } from "./household-member.js";
import { initialHouseholdKeyStatement } from "./household-key.js";
import { initialHouseholdSettingsStatement } from "./household-settings.js";
import { normalizeHouseholdName } from "./account.js";
import type { NewUser, UserRecord } from "./account.js";

/**
 * Invites (#85, #92): the only way a stranger gets an account under
 * SIGNUP_MODE=invite_only.
 *
 *  - `join_household`: an OWNER invites someone into their own household
 *    (HouseholdInviteRepo, tenant-scoped).
 *  - `create_household`: an INSTANCE ADMIN lets someone found a household of
 *    their own (InviteStore, deployment-scoped).
 *
 * Tokens are 256 random bits, returned once as a copy-link and stored only as
 * a SHA-256. Redemption requires the Google-verified email to equal
 * `invite.email`, so a forwarded link is useless to anyone else.
 */
export const INVITE_TTL_MS = 14 * 24 * 60 * 60 * 1000;

export type InviteKind = "join_household" | "create_household";
export type InviteStatus = "pending" | "accepted" | "revoked" | "expired";

export type Invite = {
  id: string;
  email: string;
  kind: InviteKind;
  householdId: string | null;
  householdName: string | null;
  role: Role;
  invitedByUserId: string | null;
  expiresAt: string;
  acceptedAt: string | null;
  revokedAt: string | null;
  createdAt: string;
  status: InviteStatus;
};

/** An invite as returned the one time its token exists: at creation. */
export type CreatedInvite = Invite & { token: string };

/**
 * Safe summary returned to an authenticated user whose email matches a
 * pending invite, before they choose to accept it.
 */
export type AccountInvitePreview = {
  kind: InviteKind;
  email: string;
  householdName: string | null;
  role: Role;
  inviterName: string | null;
  expiresAt: string;
};

type InvitePreviewRow = InviteRow & {
  target_household_name: string | null;
  inviter_display_name: string | null;
};

type InviteRow = {
  id: string;
  email: string;
  kind: InviteKind;
  household_id: string | null;
  household_name: string | null;
  role: Role;
  invited_by_user_id: string | null;
  expires_at: string;
  accepted_at: string | null;
  revoked_at: string | null;
  created_at: string;
};

const INVITE_COLUMNS = `id, email, kind, household_id, household_name, role, invited_by_user_id,
  expires_at, accepted_at, revoked_at, created_at`;

function toInvite(row: InviteRow, now: Date = new Date()): Invite {
  const status: InviteStatus = row.revoked_at
    ? "revoked"
    : row.accepted_at
      ? "accepted"
      : row.expires_at <= now.toISOString()
        ? "expired"
        : "pending";
  return {
    id: row.id,
    email: row.email,
    kind: row.kind,
    householdId: row.household_id,
    householdName: row.household_name,
    role: row.role,
    invitedByUserId: row.invited_by_user_id,
    expiresAt: row.expires_at,
    acceptedAt: row.accepted_at,
    revokedAt: row.revoked_at,
    createdAt: row.created_at,
    status,
  };
}

function validEmail(raw: string): string {
  const email = normalizeEmail(raw);
  if (!isPlausibleEmail(email)) throw new ValidationError("Enter a valid email address");
  return email;
}

/**
 * Why a redemption was refused. Deliberately coarse: `invalid` covers unknown,
 * revoked, expired and already-used alike, so a guessed token learns nothing.
 */
export class InviteRedemptionError extends Error {
  constructor(readonly reason: "invalid" | "email_mismatch") {
    super(
      reason === "invalid"
        ? "This invite link is no longer valid"
        : "This invite was sent to a different email address",
    );
  }
}

/** Owner-only management of `join_household` invites for the caller's household. */
export class HouseholdInviteRepo extends TenantRepo {
  private readonly audit: AuditRepo;

  constructor(db: D1Database, ctx: HouseholdContext) {
    super(db, ctx);
    this.audit = new AuditRepo(db, ctx);
  }

  async list(): Promise<Invite[]> {
    this.requireOwner("Only household owners may manage invites");
    const rows = await this.all<InviteRow>(
      `SELECT ${INVITE_COLUMNS} FROM invite
        WHERE {scope} AND kind = 'join_household'
        ORDER BY created_at DESC`,
    );
    return rows.map((row) => toInvite(row));
  }

  async create(
    input: {
      email: string;
      role: InvitableRole;
      addToRoster?: boolean;
      displayName?: string;
    },
    now: Date = new Date(),
  ): Promise<CreatedInvite> {
    this.requireOwner("Only household owners may manage invites");
    if (!INVITABLE_ROLES.includes(input.role)) {
      throw new ValidationError("Choose a role of admin or viewer");
    }
    const email = validEmail(input.email);
    const existing = await this.unscoped<{ user_id: string }>(
      "household_member is a join table keyed by household and user; pinned to the caller's household below",
      `SELECT hm.user_id FROM household_member hm JOIN user u ON u.id = hm.user_id
        WHERE hm.household_id = ? AND lower(u.email) = ?`,
      this.ctx.householdId,
      email,
    );
    if (existing.length > 0)
      throw new ValidationError("That address is already a member of this household");

    const at = now.toISOString();
    const token = randomToken();
    const id = newId();
    const expiresAt = new Date(now.getTime() + INVITE_TTL_MS).toISOString();
    // One live link per address: a re-invite supersedes the old link rather
    // than leaving two bearer tokens for the same seat in circulation. The
    // revoke, the insert, and (when requested) the unlinked roster person row
    // are ONE atomic batch, so concurrent re-invites serialize and exactly one
    // link survives; idx_invite_one_pending is the schema-level backstop.
    const statements: { sql: string; params: unknown[] }[] = [
      {
        sql: `UPDATE invite SET revoked_at = ?
               WHERE household_id = ? AND kind = 'join_household' AND email = ?
                 AND accepted_at IS NULL AND revoked_at IS NULL`,
        params: [at, this.ctx.householdId, email],
      },
      {
        sql: `INSERT INTO invite (id, email, kind, household_id, household_name, role, token_hash,
                                  invited_by_user_id, expires_at, created_at)
              VALUES (?, ?, 'join_household', ?, NULL, ?, ?, ?, ?, ?)`,
        params: [
          id,
          email,
          this.ctx.householdId,
          input.role,
          await sha256Hex(token),
          this.ctx.userId,
          expiresAt,
          at,
        ],
      },
    ];
    const personId = input.addToRoster ? newId() : null;
    if (personId) {
      // Pre-seed an unclaimed traveler row (`user_id = NULL`) so the owner can
      // assign them to trips immediately without creating a `user` or
      // `household_member` row before redemption. InviteStore.redeem reuses
      // this row by matching `lower(trim(email))`, and revoking the invite
      // cleans it up if it is still unlinked and unassigned.
      const displayName = input.displayName?.trim() || displayNameFromEmail(email);
      statements.push({
        sql: `INSERT INTO person (id, household_id, user_id, display_name, email, created_at)
              SELECT ?, ?, NULL, ?, ?, ?
               WHERE NOT EXISTS (
                 SELECT 1 FROM person
                  WHERE household_id = ? AND lower(trim(email)) = ?
               )`,
        params: [
          personId,
          this.ctx.householdId,
          displayName,
          email,
          at,
          this.ctx.householdId,
          email,
        ],
      });
    }
    const results = await this.unscopedBatchRun(
      "invite and optional pre-seeded person carry household_id and must land in one atomic batch; every statement is pinned to the caller's household explicitly",
      statements,
    );
    if (personId && (results[2]?.meta?.changes ?? 0) === 1) {
      await this.audit.record({
        event: "person_created",
        subjectType: "person",
        subjectId: personId,
        selfService: false,
        fields: ["display_name", "email"],
      });
    }
    const row = await this.get<InviteRow>(
      `SELECT ${INVITE_COLUMNS} FROM invite WHERE {scope} AND id = ?2`,
      id,
    );
    if (!row) throw new Error("Invite disappeared after being written");
    return { ...toInvite(row, now), token };
  }

  /** 404 for an id outside this household -- never a membership oracle. */
  async revoke(id: string, now: Date = new Date()): Promise<Invite> {
    this.requireOwner("Only household owners may manage invites");
    const at = now.toISOString();
    const results = await this.unscopedBatchRun(
      "revoking a join_household invite and cleaning up an unlinked, unassigned person row it pre-seeded must land in one atomic batch; every statement is pinned to the caller's household explicitly",
      [
        {
          sql: `UPDATE invite SET revoked_at = ?
                 WHERE household_id = ? AND id = ? AND kind = 'join_household'
                   AND accepted_at IS NULL AND revoked_at IS NULL`,
          params: [at, this.ctx.householdId, id],
        },
        {
          // Remove a pre-seeded person row only when THIS revoke transitioned
          // the invite, the person is still unlinked (`user_id IS NULL`), was
          // created by this invite (or an earlier superseded unaccepted invite
          // for the same address), has no remaining live invite, and has no
          // trip, booking, or checklist assignments.
          sql: `DELETE FROM person
                 WHERE household_id = ?
                   AND user_id IS NULL
                   AND EXISTS (
                     SELECT 1 FROM invite cur
                      WHERE cur.household_id = person.household_id
                        AND cur.id = ?
                        AND cur.kind = 'join_household'
                        AND cur.accepted_at IS NULL
                        AND cur.revoked_at = ?
                        AND cur.email = lower(trim(person.email))
                   )
                   AND EXISTS (
                     SELECT 1 FROM invite origin
                      WHERE origin.household_id = person.household_id
                        AND origin.kind = 'join_household'
                        AND origin.email = lower(trim(person.email))
                        AND origin.created_at = person.created_at
                        AND origin.accepted_at IS NULL
                   )
                   AND NOT EXISTS (
                     SELECT 1 FROM invite live
                      WHERE live.household_id = person.household_id
                        AND live.kind = 'join_household'
                        AND live.email = lower(trim(person.email))
                        AND live.accepted_at IS NULL
                        AND live.revoked_at IS NULL
                   )
                   AND NOT EXISTS (SELECT 1 FROM trip_person tp WHERE tp.person_id = person.id)
                   AND NOT EXISTS (SELECT 1 FROM booking_person bp WHERE bp.person_id = person.id)
                   AND NOT EXISTS (SELECT 1 FROM checklist_item ci WHERE ci.person_id = person.id)`,
          params: [this.ctx.householdId, id, at],
        },
      ],
    );
    const changed = results[0]?.meta?.changes ?? 0;
    const row = await this.get<InviteRow>(
      `SELECT ${INVITE_COLUMNS} FROM invite WHERE {scope} AND id = ?2`,
      id,
    );
    if (!row || row.kind !== "join_household") throw new NotFoundError("Invite not found");
    if (changed === 0 && row.accepted_at)
      throw new ValidationError("That invite has already been accepted");
    return toInvite(row, now);
  }
}

/**
 * Deployment-scoped invite operations: Instance Admin `create_household`
 * invites, and redemption (which happens before the redeemer has any
 * household context at all).
 */
export class InviteStore {
  constructor(private readonly db: D1Database) {}

  async createHouseholdInvite(
    input: { email: string; householdName?: string | null; invitedByUserId: string | null },
    now: Date = new Date(),
  ): Promise<CreatedInvite> {
    const email = validEmail(input.email);
    const householdName = input.householdName ? normalizeHouseholdName(input.householdName) : null;
    const at = now.toISOString();
    const token = randomToken();
    const id = newId();
    // Revoke-and-replace as one batch (see HouseholdInviteRepo.create).
    await this.db.batch([
      this.db
        .prepare(
          `UPDATE invite SET revoked_at = ?
            WHERE kind = 'create_household' AND email = ? AND accepted_at IS NULL AND revoked_at IS NULL`,
        )
        .bind(at, email),
      this.db
        .prepare(
          `INSERT INTO invite (id, email, kind, household_id, household_name, role, token_hash,
                               invited_by_user_id, expires_at, created_at)
           VALUES (?, ?, 'create_household', NULL, ?, 'owner', ?, ?, ?, ?)`,
        )
        .bind(
          id,
          email,
          householdName,
          await sha256Hex(token),
          input.invitedByUserId,
          new Date(now.getTime() + INVITE_TTL_MS).toISOString(),
          at,
        ),
    ]);
    const created = await this.byId(id);
    if (!created) throw new Error("Invite disappeared after being written");
    return { ...toInvite(created, now), token };
  }

  async listHouseholdInvites(now: Date = new Date()): Promise<Invite[]> {
    const { results } = await this.db
      .prepare(
        `SELECT ${INVITE_COLUMNS} FROM invite WHERE kind = 'create_household' ORDER BY created_at DESC`,
      )
      .all<InviteRow>();
    return results.map((row) => toInvite(row, now));
  }

  async revokeHouseholdInvite(id: string, now: Date = new Date()): Promise<Invite> {
    await this.db
      .prepare(
        `UPDATE invite SET revoked_at = ?
          WHERE id = ? AND kind = 'create_household' AND accepted_at IS NULL AND revoked_at IS NULL`,
      )
      .bind(now.toISOString(), id)
      .run();
    const row = await this.byId(id);
    if (!row || row.kind !== "create_household") throw new NotFoundError("Invite not found");
    return toInvite(row, now);
  }

  /** The invite a token names, in any state; undefined for an unknown token. */
  async findByToken(token: string): Promise<Invite | undefined> {
    if (token === "" || token.length > 256) return undefined;
    return this.findByTokenHash(await sha256Hex(token));
  }

  /**
   * Previews a pending invite for an authenticated caller, verifying that
   * `invite.email === verifiedEmail` before revealing household or inviter
   * details. Throws `InviteRedemptionError("invalid")` for unknown, expired,
   * revoked, or already-used tokens (or a deleted target household), and
   * `InviteRedemptionError("email_mismatch")` when the token belongs to a
   * different email address.
   */
  async previewForEmail(
    token: string,
    verifiedEmail: string,
    now: Date = new Date(),
  ): Promise<AccountInvitePreview> {
    if (token === "" || token.length > 256) throw new InviteRedemptionError("invalid");
    const tokenHash = await sha256Hex(token);
    const row = await this.db
      .prepare(
        `SELECT i.id, i.email, i.kind, i.household_id, i.household_name, i.role,
                i.invited_by_user_id, i.expires_at, i.accepted_at, i.revoked_at, i.created_at,
                h.name AS target_household_name,
                u.display_name AS inviter_display_name
           FROM invite i
           LEFT JOIN household h ON h.id = i.household_id
           LEFT JOIN user u ON u.id = i.invited_by_user_id
          WHERE i.token_hash = ?`,
      )
      .bind(tokenHash)
      .first<InvitePreviewRow>();
    if (!row) throw new InviteRedemptionError("invalid");
    const invite = toInvite(row, now);
    if (invite.status !== "pending") throw new InviteRedemptionError("invalid");
    if (invite.kind === "join_household" && (!invite.householdId || !row.target_household_name)) {
      throw new InviteRedemptionError("invalid");
    }
    const email = normalizeEmail(verifiedEmail);
    if (invite.email !== email) throw new InviteRedemptionError("email_mismatch");
    return {
      kind: invite.kind,
      email: invite.email,
      householdName:
        invite.kind === "join_household" ? row.target_household_name : invite.householdName,
      role: invite.role,
      inviterName: row.inviter_display_name ?? null,
      expiresAt: invite.expiresAt,
    };
  }

  /** Lookup by the stored SHA-256 hex, as carried in the OIDC state cookie. */
  async findByTokenHash(tokenHash: string, now: Date = new Date()): Promise<Invite | undefined> {
    if (!/^[0-9a-f]{64}$/.test(tokenHash)) return undefined;
    const row = await this.db
      .prepare(`SELECT ${INVITE_COLUMNS} FROM invite WHERE token_hash = ?`)
      .bind(tokenHash)
      .first<InviteRow>();
    return row ? toInvite(row, now) : undefined;
  }

  /** The newest still-redeemable invite for an address, if any. */
  async latestPendingForEmail(email: string, now: Date = new Date()): Promise<Invite | undefined> {
    const row = await this.db
      .prepare(
        `SELECT ${INVITE_COLUMNS} FROM invite
          WHERE email = ? AND accepted_at IS NULL AND revoked_at IS NULL AND expires_at > ?
          ORDER BY created_at DESC LIMIT 1`,
      )
      .bind(normalizeEmail(email), now.toISOString())
      .first<InviteRow>();
    return row ? toInvite(row, now) : undefined;
  }

  /**
   * Redeems an invite for a Google-verified identity, atomically.
   *
   * One `db.batch()`: the first statement CLAIMS the invite (a compare-and-set
   * on accepted_at/revoked_at/expires_at/email that also stamps a random
   * claim_id), and every later statement is conditioned on THAT claim_id. A lost race, a
   * concurrent revoke, or an expiry between the pre-check and the batch
   * therefore writes NOTHING -- no orphan user, no half-made household. A
   * create_household invite's household id IS the invite id, so even two
   * redemptions in the same millisecond cannot both create one: the second
   * hits the primary key and the whole batch rolls back.
   */
  async redeem(
    invite: Invite,
    redeemer: { existing: UserRecord } | { newUser: NewUser },
    verifiedEmail: string,
    ring: Keyring,
    now: Date = new Date(),
    ingestDomain?: string,
  ): Promise<{ householdId: string; userId: string }> {
    const email = normalizeEmail(verifiedEmail);
    if (invite.status !== "pending") throw new InviteRedemptionError("invalid");
    if (invite.email !== email) throw new InviteRedemptionError("email_mismatch");

    const at = now.toISOString();
    // A random id for THIS attempt. Only the attempt whose claim UPDATE wins
    // writes it, and every later statement checks for it -- so a losing
    // attempt writes nothing, even one stamped with the same millisecond
    // (accepted_at alone could not tell the two apart).
    const claimId = randomToken();
    const claim = {
      sql: "EXISTS (SELECT 1 FROM invite WHERE id = ? AND claim_id = ? AND revoked_at IS NULL)",
      params: [invite.id, claimId],
    };
    const statements: D1PreparedStatement[] = [
      this.db
        .prepare(
          `UPDATE invite SET accepted_at = ?, claim_id = ?
            WHERE id = ? AND email = ? AND accepted_at IS NULL AND revoked_at IS NULL AND expires_at > ?`,
        )
        .bind(at, claimId, invite.id, email, at),
    ];

    let userId: string;
    let displayName: string;
    if ("existing" in redeemer) {
      userId = redeemer.existing.id;
      displayName = redeemer.existing.displayName ?? email;
    } else {
      userId = newId();
      displayName = redeemer.newUser.displayName ?? email;
      statements.push(
        this.db
          .prepare(
            `INSERT INTO user (id, email, auth_subject, display_name, password_hash, password_updated_at, created_at)
             SELECT ?, ?, ?, ?, ?, ?, ? WHERE ${claim.sql}`,
          )
          .bind(
            userId,
            email,
            redeemer.newUser.authSubject,
            redeemer.newUser.displayName,
            redeemer.newUser.passwordHash ?? null,
            redeemer.newUser.passwordHash ? at : null,
            at,
            ...claim.params,
          ),
      );
    }

    let householdId: string;
    if (invite.kind === "create_household") {
      householdId = invite.id;
      const name = invite.householdName ?? `${displayName}'s household`;
      statements.push(
        this.db
          .prepare(`INSERT INTO household (id, name, created_at) SELECT ?, ?, ? WHERE ${claim.sql}`)
          .bind(householdId, normalizeHouseholdName(name.slice(0, 100)), at, ...claim.params),
        this.db
          .prepare(
            `INSERT INTO household_member (household_id, user_id, role)
             SELECT ?, ?, 'owner' WHERE ${claim.sql}`,
          )
          .bind(householdId, userId, ...claim.params),
        this.db
          .prepare(
            `INSERT INTO person (id, household_id, user_id, display_name, email, created_at)
             SELECT ?, ?, ?, ?, ?, ? WHERE ${claim.sql}`,
          )
          .bind(newId(), householdId, userId, displayName, email, at, ...claim.params),
        await initialHouseholdKeyStatement(this.db, householdId, ring, at, claim),
        await initialHouseholdSettingsStatement(
          this.db,
          householdId,
          email,
          ingestDomain,
          at,
          claim,
        ),
      );
    } else {
      if (!invite.householdId) throw new InviteRedemptionError("invalid");
      householdId = invite.householdId;
      statements.push(
        this.db
          .prepare(
            `INSERT INTO household_member (household_id, user_id, role)
             SELECT ?, ?, ? WHERE ${claim.sql}
             ON CONFLICT(household_id, user_id) DO NOTHING`,
          )
          .bind(householdId, userId, invite.role, ...claim.params),
        // Same shape as HouseholdMemberRepo.invite(): an unlinked person row
        // that PersonRepo.ensureCurrentUser links on first visit, unless the
        // household already tracks this person.
        this.db
          .prepare(
            `INSERT INTO person (id, household_id, user_id, display_name, email, created_at)
             SELECT ?, ?, NULL, ?, ?, ?
              WHERE ${claim.sql}
                AND NOT EXISTS (
                  SELECT 1 FROM person
                   WHERE household_id = ? AND (user_id = ? OR lower(trim(email)) = ?)
                )`,
          )
          .bind(
            newId(),
            householdId,
            displayName,
            email,
            at,
            ...claim.params,
            householdId,
            userId,
            email,
          ),
      );
    }

    const results = await this.db.batch(statements);
    if ((results[0]?.meta.changes ?? 0) !== 1) throw new InviteRedemptionError("invalid");
    return { householdId, userId };
  }

  private async byId(id: string): Promise<InviteRow | null> {
    return this.db
      .prepare(`SELECT ${INVITE_COLUMNS} FROM invite WHERE id = ?`)
      .bind(id)
      .first<InviteRow>();
  }
}
