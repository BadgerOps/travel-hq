import { newId } from "../ids.js";
import { randomToken, sha256Hex, timingSafeEqual } from "../oidc/tokens.js";

/**
 * Passkeys (`user_passkey`) and short-lived WebAuthn ceremony challenges
 * (`webauthn_challenge`).
 *
 * Not a TenantRepo: passkeys belong to a USER and are verified before any
 * household is chosen, alongside `SessionStore` and `EmailChallengeStore`.
 * Every challenge is stored ONLY as its SHA-256 hash and consumed atomically
 * via conditional UPDATE so replay is impossible.
 */

export const WEBAUTHN_CHALLENGE_TTL_MS = 5 * 60 * 1000;
export const MAX_PASSKEY_NAME_CHARS = 60;

export type WebAuthnPurpose = "register" | "authenticate";

export type PasskeySummary = {
  id: string;
  name: string;
  credentialId: string;
  backedUp: boolean;
  transports: string[];
  createdAt: string;
  lastUsedAt: string | null;
};

export type StoredPasskey = PasskeySummary & {
  userId: string;
  publicKeyCose: string;
  algorithm: number;
  signCount: number;
};

type PasskeyRow = {
  id: string;
  user_id: string;
  credential_id: string;
  public_key_cose: string;
  algorithm: number;
  sign_count: number;
  transports: string | null;
  backed_up: number;
  name: string;
  created_at: string;
  last_used_at: string | null;
};

type ChallengeRow = {
  id: string;
  challenge_hash: string;
  purpose: WebAuthnPurpose;
  user_id: string | null;
  invite_token_hash: string | null;
  expires_at: string;
};

function parseTransports(raw: string | null): string[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.filter((v): v is string => typeof v === "string") : [];
  } catch {
    return [];
  }
}

function toStoredPasskey(row: PasskeyRow): StoredPasskey {
  return {
    id: row.id,
    userId: row.user_id,
    credentialId: row.credential_id,
    publicKeyCose: row.public_key_cose,
    algorithm: row.algorithm,
    signCount: row.sign_count,
    transports: parseTransports(row.transports),
    backedUp: row.backed_up === 1,
    name: row.name,
    createdAt: row.created_at,
    lastUsedAt: row.last_used_at,
  };
}

function toSummary(row: PasskeyRow): PasskeySummary {
  const full = toStoredPasskey(row);
  return {
    id: full.id,
    name: full.name,
    credentialId: full.credentialId,
    backedUp: full.backedUp,
    transports: full.transports,
    createdAt: full.createdAt,
    lastUsedAt: full.lastUsedAt,
  };
}

export function normalizePasskeyName(raw: string | null | undefined, fallback: string): string {
  const trimmed = (raw ?? "").trim().replace(/\s+/g, " ");
  if (!trimmed) return fallback.slice(0, MAX_PASSKEY_NAME_CHARS);
  return trimmed.slice(0, MAX_PASSKEY_NAME_CHARS);
}

export class PasskeyStore {
  constructor(private readonly db: D1Database) {}

  async listForUser(userId: string): Promise<PasskeySummary[]> {
    const { results } = await this.db
      .prepare(
        `SELECT id, user_id, credential_id, public_key_cose, algorithm, sign_count,
                transports, backed_up, name, created_at, last_used_at
           FROM user_passkey
          WHERE user_id = ?
          ORDER BY created_at DESC`,
      )
      .bind(userId)
      .all<PasskeyRow>();
    return results.map(toSummary);
  }

  async countForUser(userId: string): Promise<number> {
    const row = await this.db
      .prepare("SELECT count(*) AS n FROM user_passkey WHERE user_id = ?")
      .bind(userId)
      .first<{ n: number }>();
    return row?.n ?? 0;
  }

  async findByCredentialId(credentialId: string): Promise<StoredPasskey | undefined> {
    const row = await this.db
      .prepare(
        `SELECT id, user_id, credential_id, public_key_cose, algorithm, sign_count,
                transports, backed_up, name, created_at, last_used_at
           FROM user_passkey
          WHERE credential_id = ?`,
      )
      .bind(credentialId)
      .first<PasskeyRow>();
    return row ? toStoredPasskey(row) : undefined;
  }

  async create(
    input: {
      userId: string;
      credentialId: string;
      publicKeyCose: string;
      algorithm: number;
      signCount: number;
      transports: string[];
      backedUp: boolean;
      name: string;
    },
    now: Date = new Date(),
  ): Promise<PasskeySummary> {
    const id = newId();
    const at = now.toISOString();
    const transportsJson = input.transports.length > 0 ? JSON.stringify(input.transports) : null;
    await this.db
      .prepare(
        `INSERT INTO user_passkey
           (id, user_id, credential_id, public_key_cose, algorithm, sign_count,
            transports, backed_up, name, created_at, last_used_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)`,
      )
      .bind(
        id,
        input.userId,
        input.credentialId,
        input.publicKeyCose,
        input.algorithm,
        input.signCount,
        transportsJson,
        input.backedUp ? 1 : 0,
        input.name,
        at,
      )
      .run();
    return {
      id,
      name: input.name,
      credentialId: input.credentialId,
      backedUp: input.backedUp,
      transports: input.transports,
      createdAt: at,
      lastUsedAt: null,
    };
  }

  async recordUse(
    id: string,
    newSignCount: number,
    backedUp: boolean,
    now: Date = new Date(),
  ): Promise<void> {
    await this.db
      .prepare(
        `UPDATE user_passkey
            SET sign_count = ?, backed_up = ?, last_used_at = ?
          WHERE id = ?`,
      )
      .bind(newSignCount, backedUp ? 1 : 0, now.toISOString(), id)
      .run();
  }

  async rename(userId: string, id: string, name: string): Promise<boolean> {
    const res = await this.db
      .prepare("UPDATE user_passkey SET name = ? WHERE id = ? AND user_id = ?")
      .bind(name, id, userId)
      .run();
    return (res.meta.changes ?? 0) === 1;
  }

  async remove(userId: string, id: string): Promise<boolean> {
    const res = await this.db
      .prepare("DELETE FROM user_passkey WHERE id = ? AND user_id = ?")
      .bind(id, userId)
      .run();
    return (res.meta.changes ?? 0) === 1;
  }

  // --------------------------------------------------- ceremony challenges

  async issueChallenge(
    input: {
      purpose: WebAuthnPurpose;
      userId?: string | null;
      inviteTokenHash?: string | null;
    },
    now: Date = new Date(),
  ): Promise<{ id: string; challenge: string; expiresAt: string }> {
    const id = newId();
    const challenge = randomToken();
    const at = now.toISOString();
    const expiresAt = new Date(now.getTime() + WEBAUTHN_CHALLENGE_TTL_MS).toISOString();
    await this.db
      .prepare(
        `INSERT INTO webauthn_challenge
           (id, challenge_hash, purpose, user_id, invite_token_hash, expires_at, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      )
      .bind(
        id,
        await sha256Hex(challenge),
        input.purpose,
        input.userId ?? null,
        input.inviteTokenHash ?? null,
        expiresAt,
        at,
      )
      .run();
    return { id, challenge, expiresAt };
  }

  /**
   * Atomically consumes a challenge once, checking purpose, optional expected
   * userId, expiration, and constant-time hash match against the challenge
   * echoed inside the authenticator's `clientDataJSON`.
   */
  async consumeChallenge(
    id: string,
    purpose: WebAuthnPurpose,
    expectedUserId: string | null,
    now: Date = new Date(),
  ): Promise<{
    challengeHash: string;
    userId: string | null;
    inviteTokenHash: string | null;
  } | null> {
    const row = await this.db
      .prepare(
        `SELECT id, challenge_hash, purpose, user_id, invite_token_hash, expires_at
           FROM webauthn_challenge
          WHERE id = ? AND purpose = ? AND consumed_at IS NULL AND expires_at > ?`,
      )
      .bind(id, purpose, now.toISOString())
      .first<ChallengeRow>();
    if (!row) return null;
    if (expectedUserId !== null && row.user_id !== expectedUserId) return null;
    const consumed = await this.db
      .prepare("UPDATE webauthn_challenge SET consumed_at = ? WHERE id = ? AND consumed_at IS NULL")
      .bind(now.toISOString(), row.id)
      .run();
    if ((consumed.meta.changes ?? 0) !== 1) return null;
    return {
      challengeHash: row.challenge_hash,
      userId: row.user_id,
      inviteTokenHash: row.invite_token_hash,
    };
  }

  /** Verifies a candidate challenge string matches the consumed challenge's stored hash. */
  static async challengeMatches(candidate: string, storedHash: string): Promise<boolean> {
    return timingSafeEqual(await sha256Hex(candidate), storedHash);
  }

  /** Deletes expired/consumed WebAuthn challenges older than 1 hour. */
  static async purgeExpiredChallenges(db: D1Database, now: Date = new Date()): Promise<number> {
    const cutoff = new Date(now.getTime() - 60 * 60 * 1000).toISOString();
    const res = await db
      .prepare("DELETE FROM webauthn_challenge WHERE expires_at < ?")
      .bind(cutoff)
      .run();
    return res.meta.changes ?? 0;
  }
}
