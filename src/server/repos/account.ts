import { newId } from "../ids.js";
import type { Keyring } from "../crypto/envelope.js";
import { normalizeEmail } from "../oidc/tokens.js";
import { isThemeId, type ThemeId } from "../../shared/themes.js";
import type { Role } from "./base.js";
import { ValidationError } from "./base.js";
import { initialHouseholdKeyStatement } from "./household-key.js";
import { initialHouseholdSettingsStatement } from "./household-settings.js";

/**
 * User accounts and the households they belong to, BEFORE any household is
 * selected (#85, #90, #91).
 *
 * Not a TenantRepo, by necessity: sign-in has to find the account and list
 * its memberships in order to decide which household a request acts as at
 * all. Every query is keyed by an id or email the caller has already
 * authenticated (a verified Google token, a live session), never by a
 * household id taken from a request.
 */
export type UserRecord = {
  id: string;
  email: string;
  authSubject: string | null;
  displayName: string | null;
  theme?: ThemeId | null;
};

export type HouseholdSummary = { id: string; name: string; role: Role };

export const MAX_HOUSEHOLD_NAME_CHARS = 100;
export const MAX_DISPLAY_NAME_CHARS = 100;

type UserRow = {
  id: string;
  email: string;
  auth_subject: string | null;
  display_name: string | null;
  theme: string | null;
};

function toUser(row: UserRow): UserRecord {
  return {
    id: row.id,
    email: row.email,
    authSubject: row.auth_subject,
    displayName: row.display_name,
    theme: isThemeId(row.theme) ? row.theme : null,
  };
}

export function normalizeHouseholdName(name: string): string {
  const trimmed = name.trim();
  if (trimmed === "") throw new ValidationError("Give the household a name");
  if (trimmed.length > MAX_HOUSEHOLD_NAME_CHARS) {
    throw new ValidationError(`Household names are at most ${MAX_HOUSEHOLD_NAME_CHARS} characters`);
  }
  return trimmed;
}

/** Display names come from Google; trimmed and capped, empty becomes null. */
export function normalizeDisplayName(name: string | null | undefined): string | null {
  if (typeof name !== "string") return null;
  const trimmed = name.trim().slice(0, MAX_DISPLAY_NAME_CHARS);
  return trimmed === "" ? null : trimmed;
}

/** "Ava Smith" -> "Ava Smith's household"; no name -> the email's local part. */
export function defaultHouseholdName(displayName: string | null, email: string): string {
  const who = displayName ?? email.split("@")[0] ?? "My";
  return `${who}'s household`.slice(0, MAX_HOUSEHOLD_NAME_CHARS);
}

export type NewUser = {
  email: string;
  authSubject: string | null;
  displayName: string | null;
  /** Local sign-in: an already-hashed password (local-auth/password.ts). */
  passwordHash?: string | null;
};

/** Failed passwords allowed before the account's password sign-in is locked. */
export const MAX_FAILED_LOGINS = 10;
export const LOGIN_LOCK_MS = 15 * 60 * 1000;

/**
 * What password sign-in needs to know about an account. Kept apart from
 * UserRecord so a password hash is only ever read by the code that checks it.
 */
export type Credentials = {
  id: string;
  email: string;
  authSubject: string | null;
  displayName: string | null;
  passwordHash: string | null;
  passwordUpdatedAt: string | null;
  loginLockedUntil: string | null;
};

type CredentialsRow = {
  id: string;
  email: string;
  auth_subject: string | null;
  display_name: string | null;
  password_hash: string | null;
  password_updated_at: string | null;
  login_locked_until: string | null;
};

const CREDENTIAL_COLUMNS =
  "id, email, auth_subject, display_name, password_hash, password_updated_at, login_locked_until";

function toCredentials(row: CredentialsRow): Credentials {
  return {
    id: row.id,
    email: row.email,
    authSubject: row.auth_subject,
    displayName: row.display_name,
    passwordHash: row.password_hash,
    passwordUpdatedAt: row.password_updated_at,
    loginLockedUntil: row.login_locked_until,
  };
}

export class AccountStore {
  constructor(private readonly db: D1Database) {}

  async findBySubject(subject: string): Promise<UserRecord | undefined> {
    const row = await this.db
      .prepare(
        "SELECT id, email, auth_subject, display_name, theme FROM user WHERE auth_subject = ?",
      )
      .bind(subject)
      .first<UserRow>();
    return row ? toUser(row) : undefined;
  }

  async findByEmail(email: string): Promise<UserRecord | undefined> {
    const row = await this.db
      .prepare(
        "SELECT id, email, auth_subject, display_name, theme FROM user WHERE lower(email) = ?",
      )
      .bind(normalizeEmail(email))
      .first<UserRow>();
    return row ? toUser(row) : undefined;
  }

  async findById(id: string): Promise<UserRecord | undefined> {
    const row = await this.db
      .prepare("SELECT id, email, auth_subject, display_name, theme FROM user WHERE id = ?")
      .bind(id)
      .first<UserRow>();
    return row ? toUser(row) : undefined;
  }

  /**
   * Pins a Google `sub` to an account on its first OIDC sign-in (#91). A
   * compare-and-set on `auth_subject IS NULL`: an account already pinned to a
   * DIFFERENT subject is never re-pinned, which is what stops a recycled or
   * re-registered email address from taking over the old account.
   */
  async bindSubject(userId: string, subject: string): Promise<boolean> {
    const { meta } = await this.db
      .prepare("UPDATE user SET auth_subject = ? WHERE id = ? AND auth_subject IS NULL")
      .bind(subject, userId)
      .run();
    return (meta.changes ?? 0) === 1;
  }

  /** Fills display_name from the Google profile without overwriting a name the user chose. */
  async fillDisplayName(userId: string, displayName: string | null): Promise<void> {
    if (!displayName) return;
    await this.db
      .prepare("UPDATE user SET display_name = ? WHERE id = ? AND display_name IS NULL")
      .bind(displayName, userId)
      .run();
  }

  async setDisplayName(userId: string, displayName: string | null): Promise<void> {
    await this.db
      .prepare("UPDATE user SET display_name = ? WHERE id = ?")
      .bind(displayName, userId)
      .run();
  }

  async credentialsByEmail(email: string): Promise<Credentials | undefined> {
    const row = await this.db
      .prepare(`SELECT ${CREDENTIAL_COLUMNS} FROM user WHERE lower(email) = ?`)
      .bind(normalizeEmail(email))
      .first<CredentialsRow>();
    return row ? toCredentials(row) : undefined;
  }

  async credentialsById(id: string): Promise<Credentials | undefined> {
    const row = await this.db
      .prepare(`SELECT ${CREDENTIAL_COLUMNS} FROM user WHERE id = ?`)
      .bind(id)
      .first<CredentialsRow>();
    return row ? toCredentials(row) : undefined;
  }

  /** Sets (or replaces) the password and clears any brute-force lock. */
  async setPasswordHash(
    userId: string,
    passwordHash: string,
    now: Date = new Date(),
  ): Promise<void> {
    await this.db
      .prepare(
        `UPDATE user SET password_hash = ?, password_updated_at = ?, failed_login_count = 0, login_locked_until = NULL
          WHERE id = ?`,
      )
      .bind(passwordHash, now.toISOString(), userId)
      .run();
  }

  async clearPassword(userId: string): Promise<void> {
    await this.db
      .prepare("UPDATE user SET password_hash = NULL, password_updated_at = NULL WHERE id = ?")
      .bind(userId)
      .run();
  }

  /**
   * Counts a wrong password. The MAX_FAILED_LOGINS-th locks password sign-in
   * for LOGIN_LOCK_MS and starts the count again. One statement, so parallel
   * guesses cannot slip past the threshold.
   */
  async recordFailedLogin(userId: string, now: Date = new Date()): Promise<void> {
    const lockedUntil = new Date(now.getTime() + LOGIN_LOCK_MS).toISOString();
    await this.db
      .prepare(
        `UPDATE user
            SET login_locked_until = CASE WHEN failed_login_count + 1 >= ? THEN ? ELSE login_locked_until END,
                failed_login_count = CASE WHEN failed_login_count + 1 >= ? THEN 0 ELSE failed_login_count + 1 END
          WHERE id = ?`,
      )
      .bind(MAX_FAILED_LOGINS, lockedUntil, MAX_FAILED_LOGINS, userId)
      .run();
  }

  async clearFailedLogins(userId: string): Promise<void> {
    await this.db
      .prepare("UPDATE user SET failed_login_count = 0, login_locked_until = NULL WHERE id = ?")
      .bind(userId)
      .run();
  }

  async setTheme(userId: string, theme: ThemeId | null): Promise<void> {
    await this.db.prepare("UPDATE user SET theme = ? WHERE id = ?").bind(theme, userId).run();
  }

  /** Every household the account is a confirmed member of, with its name. */
  async memberships(userId: string): Promise<HouseholdSummary[]> {
    const { results } = await this.db
      .prepare(
        `SELECT h.id, h.name, hm.role
           FROM household_member hm
           JOIN household h ON h.id = hm.household_id
          WHERE hm.user_id = ?
          ORDER BY lower(h.name), h.id`,
      )
      .bind(userId)
      .all<HouseholdSummary>();
    return results;
  }

  /** An account with no household at all -- an Instance Admin's first sign-in. */
  async createUser(user: NewUser, now: Date = new Date()): Promise<UserRecord> {
    const id = newId();
    await this.insertUserStatement(id, user, now.toISOString()).run();
    return {
      id,
      email: normalizeEmail(user.email),
      authSubject: user.authSubject,
      displayName: user.displayName,
      theme: null,
    };
  }

  /**
   * Creates a household owned by `owner` -- an existing account, or a new one
   * created in the same batch -- together with its owner membership, the
   * owner's person row, and the household's first DEK. One `db.batch()`, so
   * a failure anywhere leaves no half-provisioned tenant behind.
   */
  async createHousehold(
    owner: { existingUserId: string } | { newUser: NewUser },
    name: string,
    ring: Keyring,
    now: Date = new Date(),
    ingestDomain?: string,
  ): Promise<{ householdId: string; userId: string }> {
    const householdName = normalizeHouseholdName(name);
    const at = now.toISOString();
    const householdId = newId();
    const statements: D1PreparedStatement[] = [];
    let userId: string;
    let personName: string;
    let personEmail: string;
    if ("existingUserId" in owner) {
      const user = await this.findById(owner.existingUserId);
      if (!user) throw new ValidationError("Account not found");
      userId = user.id;
      personName = user.displayName ?? user.email;
      personEmail = user.email;
    } else {
      userId = newId();
      personName = owner.newUser.displayName ?? normalizeEmail(owner.newUser.email);
      personEmail = normalizeEmail(owner.newUser.email);
      statements.push(this.insertUserStatement(userId, owner.newUser, at));
    }
    statements.push(
      this.db
        .prepare("INSERT INTO household (id, name, created_at) VALUES (?, ?, ?)")
        .bind(householdId, householdName, at),
      this.db
        .prepare(
          "INSERT INTO household_member (household_id, user_id, role) VALUES (?, ?, 'owner')",
        )
        .bind(householdId, userId),
      this.db
        .prepare(
          `INSERT INTO person (id, household_id, user_id, display_name, email, created_at)
           VALUES (?, ?, ?, ?, ?, ?)`,
        )
        .bind(newId(), householdId, userId, personName, personEmail, at),
      await initialHouseholdKeyStatement(this.db, householdId, ring, at),
      await initialHouseholdSettingsStatement(this.db, householdId, personEmail, ingestDomain, at),
    );
    await this.db.batch(statements);
    return { householdId, userId };
  }

  insertUserStatement(id: string, user: NewUser, at: string): D1PreparedStatement {
    return this.db
      .prepare(
        `INSERT INTO user (id, email, auth_subject, display_name, password_hash, password_updated_at, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      )
      .bind(
        id,
        normalizeEmail(user.email),
        user.authSubject,
        user.displayName,
        user.passwordHash ?? null,
        user.passwordHash ? at : null,
        at,
      );
  }
}
