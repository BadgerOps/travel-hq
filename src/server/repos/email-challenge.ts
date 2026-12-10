import { newId } from "../ids.js";
import { normalizeEmail, sha256Hex, timingSafeEqual } from "../oidc/tokens.js";

/**
 * Six-digit codes mailed to prove control of an address, for local sign-in:
 *
 *  - `signup`: a new account, or a password added to an account that only
 *    had Google. The challenge carries what the account is created with once
 *    the code checks out -- the password already hashed.
 *  - `reset`: "forgot password".
 *
 * Not a TenantRepo: like sessions and invites it runs before anyone is signed
 * in. Only a SHA-256 of `<challenge id>:<code>` is stored; a code is good for
 * one use, CODE_TTL_MS, and MAX_CODE_ATTEMPTS guesses, and issuing a new code
 * retires every older one for the same address and purpose.
 */
export const CODE_TTL_MS = 15 * 60 * 1000;
export const MAX_CODE_ATTEMPTS = 5;
/** Codes sent per address and purpose per hour, resends included. */
export const MAX_CODES_PER_HOUR = 5;

export type ChallengePurpose = "signup" | "reset";

export type EmailChallenge = {
  id: string;
  email: string;
  purpose: ChallengePurpose;
  displayName: string | null;
  passwordHash: string | null;
  inviteTokenHash: string | null;
  attempts: number;
  expiresAt: string;
};

type Row = {
  id: string;
  email: string;
  purpose: ChallengePurpose;
  code_hash: string;
  display_name: string | null;
  password_hash: string | null;
  invite_token_hash: string | null;
  attempts: number;
  expires_at: string;
};

const COLUMNS =
  "id, email, purpose, code_hash, display_name, password_hash, invite_token_hash, attempts, expires_at";

function toChallenge(row: Row): EmailChallenge {
  return {
    id: row.id,
    email: row.email,
    purpose: row.purpose,
    displayName: row.display_name,
    passwordHash: row.password_hash,
    inviteTokenHash: row.invite_token_hash,
    attempts: row.attempts,
    expiresAt: row.expires_at,
  };
}

async function codeHash(id: string, code: string): Promise<string> {
  return sha256Hex(`${id}:${code}`);
}

export type ChallengeCheck =
  | { ok: true; challenge: EmailChallenge }
  | { ok: false; reason: "invalid" | "too_many_attempts" };

export class EmailChallengeStore {
  constructor(private readonly db: D1Database) {}

  /** Codes issued for this address and purpose since `since` -- the send rate limit. */
  async countSince(email: string, purpose: ChallengePurpose, since: Date): Promise<number> {
    const row = await this.db
      .prepare("SELECT count(*) AS n FROM email_challenge WHERE email = ? AND purpose = ? AND created_at > ?")
      .bind(normalizeEmail(email), purpose, since.toISOString())
      .first<{ n: number }>();
    return row?.n ?? 0;
  }

  /**
   * Issues a code, retiring every still-open code for the same address and
   * purpose in the same batch -- only the newest code is ever redeemable.
   */
  async issue(
    input: {
      email: string;
      purpose: ChallengePurpose;
      code: string;
      displayName?: string | null;
      passwordHash?: string | null;
      inviteTokenHash?: string | null;
    },
    now: Date = new Date(),
  ): Promise<EmailChallenge> {
    const id = newId();
    const email = normalizeEmail(input.email);
    const at = now.toISOString();
    const expiresAt = new Date(now.getTime() + CODE_TTL_MS).toISOString();
    await this.db.batch([
      this.db
        .prepare("UPDATE email_challenge SET consumed_at = ? WHERE email = ? AND purpose = ? AND consumed_at IS NULL")
        .bind(at, email, input.purpose),
      this.db
        .prepare(
          `INSERT INTO email_challenge
             (id, email, purpose, code_hash, display_name, password_hash, invite_token_hash, attempts, expires_at, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, 0, ?, ?)`,
        )
        .bind(
          id,
          email,
          input.purpose,
          await codeHash(id, input.code),
          input.displayName ?? null,
          input.passwordHash ?? null,
          input.inviteTokenHash ?? null,
          expiresAt,
          at,
        ),
    ]);
    return {
      id,
      email,
      purpose: input.purpose,
      displayName: input.displayName ?? null,
      passwordHash: input.passwordHash ?? null,
      inviteTokenHash: input.inviteTokenHash ?? null,
      attempts: 0,
      expiresAt,
    };
  }

  /** The newest open (unconsumed, unexpired) challenge, if any. */
  async latestOpen(email: string, purpose: ChallengePurpose, now: Date = new Date()): Promise<EmailChallenge | undefined> {
    const row = await this.db
      .prepare(
        `SELECT ${COLUMNS} FROM email_challenge
          WHERE email = ? AND purpose = ? AND consumed_at IS NULL AND expires_at > ?
          ORDER BY created_at DESC LIMIT 1`,
      )
      .bind(normalizeEmail(email), purpose, now.toISOString())
      .first<Row>();
    return row ? toChallenge(row) : undefined;
  }

  /**
   * Checks a code against the newest open challenge and, on a match, consumes
   * it. Each call spends one attempt BEFORE comparing, with a conditional
   * UPDATE, so parallel guesses cannot exceed the cap; and consumption is
   * conditional too, so one code signs in at most once.
   */
  async check(email: string, purpose: ChallengePurpose, code: string, now: Date = new Date()): Promise<ChallengeCheck> {
    const row = await this.db
      .prepare(
        `SELECT ${COLUMNS} FROM email_challenge
          WHERE email = ? AND purpose = ? AND consumed_at IS NULL AND expires_at > ?
          ORDER BY created_at DESC LIMIT 1`,
      )
      .bind(normalizeEmail(email), purpose, now.toISOString())
      .first<Row>();
    if (!row) return { ok: false, reason: "invalid" };
    const spent = await this.db
      .prepare(
        "UPDATE email_challenge SET attempts = attempts + 1 WHERE id = ? AND attempts < ? AND consumed_at IS NULL",
      )
      .bind(row.id, MAX_CODE_ATTEMPTS)
      .run();
    if ((spent.meta.changes ?? 0) !== 1) return { ok: false, reason: "too_many_attempts" };
    if (!timingSafeEqual(await codeHash(row.id, code), row.code_hash)) {
      return { ok: false, reason: row.attempts + 1 >= MAX_CODE_ATTEMPTS ? "too_many_attempts" : "invalid" };
    }
    const consumed = await this.db
      .prepare("UPDATE email_challenge SET consumed_at = ? WHERE id = ? AND consumed_at IS NULL")
      .bind(now.toISOString(), row.id)
      .run();
    if ((consumed.meta.changes ?? 0) !== 1) return { ok: false, reason: "invalid" };
    return { ok: true, challenge: toChallenge({ ...row, attempts: row.attempts + 1 }) };
  }
}
