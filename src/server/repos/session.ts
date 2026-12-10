import { newId } from "../ids.js";
import { randomToken, sha256Hex } from "../oidc/tokens.js";
import { isThemeId, type ThemeId } from "../../shared/themes.js";

/**
 * D1-backed browser sessions for app-native Google sign-in (#85).
 *
 * Not a TenantRepo: a session belongs to a USER, and is resolved before any
 * household is known -- the same bootstrap position auth.ts is in. Every
 * statement is keyed by the token hash or the session/user id the caller
 * already authenticated, so there is no input that widens it.
 *
 * The cookie holds a random token; D1 holds only its SHA-256. Logout sets
 * `revoked_at`, which every lookup checks, so revocation is immediate.
 */
export const SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000;

export type SessionPrincipal = {
  sessionId: string;
  userId: string;
  email: string;
  displayName: string | null;
  theme: ThemeId | null;
  activeHouseholdId: string | null;
};

type SessionRow = {
  session_id: string;
  user_id: string;
  email: string;
  display_name: string | null;
  theme: string | null;
  active_household_id: string | null;
};

export class SessionStore {
  constructor(private readonly db: D1Database) {}

  /** Mints a session and returns the plaintext token -- the only time it exists server-side. */
  async create(
    userId: string,
    activeHouseholdId: string | null,
    now: Date = new Date(),
  ): Promise<{ token: string; expiresAt: Date }> {
    const token = randomToken();
    const expiresAt = new Date(now.getTime() + SESSION_TTL_MS);
    await this.db
      .prepare(
        `INSERT INTO session (id, user_id, active_household_id, token_hash, expires_at, created_at)
         VALUES (?, ?, ?, ?, ?, ?)`,
      )
      .bind(
        newId(),
        userId,
        activeHouseholdId,
        await sha256Hex(token),
        expiresAt.toISOString(),
        now.toISOString(),
      )
      .run();
    return { token, expiresAt };
  }

  /** The live session for a token, or undefined if unknown, revoked or expired. */
  async lookup(token: string, now: Date = new Date()): Promise<SessionPrincipal | undefined> {
    if (token === "" || token.length > 256) return undefined;
    const row = await this.db
      .prepare(
        `SELECT s.id AS session_id, u.id AS user_id, u.email, u.display_name, u.theme, s.active_household_id
           FROM session s
           JOIN user u ON u.id = s.user_id
          WHERE s.token_hash = ?
            AND s.revoked_at IS NULL
            AND s.expires_at > ?`,
      )
      .bind(await sha256Hex(token), now.toISOString())
      .first<SessionRow>();
    if (!row) return undefined;
    return {
      sessionId: row.session_id,
      userId: row.user_id,
      email: row.email,
      displayName: row.display_name,
      theme: isThemeId(row.theme) ? row.theme : null,
      activeHouseholdId: row.active_household_id,
    };
  }

  async revoke(token: string, now: Date = new Date()): Promise<void> {
    await this.db
      .prepare("UPDATE session SET revoked_at = ? WHERE token_hash = ? AND revoked_at IS NULL")
      .bind(now.toISOString(), await sha256Hex(token))
      .run();
  }

  /**
   * Persists the household switcher's choice. The CALLER must have confirmed
   * membership first; even so this is only a default -- every request
   * re-checks household_member, so a stale value can never grant access.
   */
  async setActiveHousehold(sessionId: string, householdId: string): Promise<void> {
    await this.db
      .prepare("UPDATE session SET active_household_id = ? WHERE id = ? AND revoked_at IS NULL")
      .bind(householdId, sessionId)
      .run();
  }
}
