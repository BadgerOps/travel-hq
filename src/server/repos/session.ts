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

export type SessionMethod = "google" | "password" | "email_code" | "passkey";

export type SessionSummary = {
  id: string;
  method: SessionMethod | null;
  /** "Firefox on Linux"; null when the browser sent nothing recognisable. */
  device: string | null;
  createdAt: string;
};

const BROWSERS: Array<[RegExp, string]> = [
  [/Edg\//, "Edge"],
  [/OPR\/|Opera/, "Opera"],
  [/Firefox\//, "Firefox"],
  [/Chrome\//, "Chrome"],
  [/Safari\//, "Safari"],
];
const PLATFORMS: Array<[RegExp, string]> = [
  [/iPhone|iPad|iPod/, "iOS"],
  [/Android/, "Android"],
  [/Mac OS X|Macintosh/, "macOS"],
  [/Windows/, "Windows"],
  [/CrOS/, "ChromeOS"],
  [/Linux/, "Linux"],
];

/**
 * "Firefox on Linux" from a User-Agent. Only this coarse label is stored --
 * the full header is a fingerprint, and Settings needs no more than this.
 */
export function deviceLabel(userAgent: string | null): string | null {
  if (!userAgent) return null;
  const browser = BROWSERS.find(([re]) => re.test(userAgent))?.[1];
  const platform = PLATFORMS.find(([re]) => re.test(userAgent))?.[1];
  if (browser && platform) return `${browser} on ${platform}`;
  return browser ?? platform ?? null;
}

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
    meta: { method?: SessionMethod; userAgent?: string | null } = {},
  ): Promise<{ token: string; expiresAt: Date; sessionId: string }> {
    const token = randomToken();
    const sessionId = newId();
    const expiresAt = new Date(now.getTime() + SESSION_TTL_MS);
    await this.db
      .prepare(
        `INSERT INTO session (id, user_id, active_household_id, token_hash, expires_at, created_at, method, user_agent)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .bind(
        sessionId,
        userId,
        activeHouseholdId,
        await sha256Hex(token),
        expiresAt.toISOString(),
        now.toISOString(),
        meta.method ?? null,
        deviceLabel(meta.userAgent ?? null),
      )
      .run();
    return { token, expiresAt, sessionId };
  }

  /** The user's live sessions, newest first -- Settings' "Signed-in devices". */
  async listForUser(userId: string, now: Date = new Date()): Promise<SessionSummary[]> {
    const { results } = await this.db
      .prepare(
        `SELECT id, method, user_agent, created_at FROM session
          WHERE user_id = ? AND revoked_at IS NULL AND expires_at > ?
          ORDER BY created_at DESC, id`,
      )
      .bind(userId, now.toISOString())
      .all<{ id: string; method: string | null; user_agent: string | null; created_at: string }>();
    return results.map((r) => ({
      id: r.id,
      method:
        r.method === "google" ||
        r.method === "password" ||
        r.method === "email_code" ||
        r.method === "passkey"
          ? r.method
          : null,
      device: r.user_agent,
      createdAt: r.created_at,
    }));
  }

  /** Revokes one of the USER's own sessions; false if it is not theirs or already gone. */
  async revokeById(userId: string, sessionId: string, now: Date = new Date()): Promise<boolean> {
    const { meta } = await this.db
      .prepare(
        "UPDATE session SET revoked_at = ? WHERE id = ? AND user_id = ? AND revoked_at IS NULL",
      )
      .bind(now.toISOString(), sessionId, userId)
      .run();
    return (meta.changes ?? 0) === 1;
  }

  /** Signs the user out everywhere, optionally keeping the session making the request. */
  async revokeAllForUser(
    userId: string,
    exceptSessionId: string | null = null,
    now: Date = new Date(),
  ): Promise<void> {
    await this.db
      .prepare(
        `UPDATE session SET revoked_at = ?
          WHERE user_id = ? AND revoked_at IS NULL AND (? IS NULL OR id <> ?)`,
      )
      .bind(now.toISOString(), userId, exceptSessionId, exceptSessionId)
      .run();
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
