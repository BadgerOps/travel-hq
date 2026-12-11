import { base64url, timingSafeEqual } from "../oidc/tokens.js";

/**
 * Password hashing for local (email + password) sign-in.
 *
 * PBKDF2-HMAC-SHA256 through WebCrypto: the only password KDF the Workers
 * runtime provides natively. Workers caps PBKDF2 at 100,000 iterations, so
 * that is the cost used. The stored form is self-describing, so a later move
 * to a stronger KDF (or a higher count) can rehash on the next good sign-in
 * without a migration:
 *
 *   pbkdf2-sha256$<iterations>$<salt, base64url>$<hash, base64url>
 */
export const PBKDF2_ITERATIONS = 100_000;
const SALT_BYTES = 16;
const HASH_BITS = 256;
const SCHEME = "pbkdf2-sha256";

export const MIN_PASSWORD_CHARS = 12;
/** Bounds the KDF's work per request; long passphrases still fit comfortably. */
export const MAX_PASSWORD_CHARS = 256;

function fromBase64url(text: string): Uint8Array<ArrayBuffer> {
  const padded = text
    .replace(/-/g, "+")
    .replace(/_/g, "/")
    .padEnd(Math.ceil(text.length / 4) * 4, "=");
  const binary = atob(padded);
  return Uint8Array.from(binary, (ch) => ch.charCodeAt(0));
}

async function derive(
  password: string,
  salt: Uint8Array<ArrayBuffer>,
  iterations: number,
): Promise<Uint8Array> {
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(password),
    "PBKDF2",
    false,
    ["deriveBits"],
  );
  const bits = await crypto.subtle.deriveBits(
    { name: "PBKDF2", hash: "SHA-256", salt, iterations },
    key,
    HASH_BITS,
  );
  return new Uint8Array(bits);
}

export async function hashPassword(
  password: string,
  iterations: number = PBKDF2_ITERATIONS,
): Promise<string> {
  const salt = crypto.getRandomValues(new Uint8Array(SALT_BYTES));
  const hash = await derive(password, salt, iterations);
  return `${SCHEME}$${iterations}$${base64url(salt)}$${base64url(hash)}`;
}

/** A well-formed hash nobody's password matches, so an unknown email costs the same KDF work as a known one. */
const DUMMY_HASH = `${SCHEME}$${PBKDF2_ITERATIONS}$${"A".repeat(22)}$${"A".repeat(43)}`;

/**
 * True when `password` matches `stored`. A null `stored` (no such account, or
 * a Google-only account) still runs the KDF against a dummy hash, so response
 * time does not reveal which accounts have a password.
 */
export async function verifyPassword(password: string, stored: string | null): Promise<boolean> {
  const parts = (stored ?? DUMMY_HASH).split("$");
  if (parts.length !== 4 || parts[0] !== SCHEME) return false;
  const iterations = Number(parts[1]);
  if (!Number.isInteger(iterations) || iterations < 1 || iterations > PBKDF2_ITERATIONS)
    return false;
  let salt: Uint8Array<ArrayBuffer>;
  try {
    salt = fromBase64url(parts[2]!);
  } catch {
    return false;
  }
  const actual = base64url(await derive(password, salt, iterations));
  return stored !== null && timingSafeEqual(actual, parts[3]!);
}

export type PasswordProblem = "too_short" | "too_long" | "breached";

export const PASSWORD_PROBLEM_MESSAGES: Record<PasswordProblem, string> = {
  too_short: `Use at least ${MIN_PASSWORD_CHARS} characters.`,
  too_long: `Use at most ${MAX_PASSWORD_CHARS} characters.`,
  breached: "This password has appeared in a known data breach. Choose a different one.",
};

/** Length rules only: the cheap, offline half of the policy. */
export function passwordLengthProblem(password: string): PasswordProblem | null {
  if ([...password].length < MIN_PASSWORD_CHARS) return "too_short";
  if (password.length > MAX_PASSWORD_CHARS) return "too_long";
  return null;
}

export type BreachCheckEnv = { PASSWORD_BREACH_CHECK?: string };

/**
 * Have I Been Pwned's k-anonymity range API: only the first 5 hex characters
 * of the password's SHA-1 leave the Worker, never the password or its full
 * hash. Padding is requested so the response size says nothing either.
 *
 * Fails OPEN: an outage of a third-party service must not stop people from
 * creating accounts. Turned off entirely with PASSWORD_BREACH_CHECK=off.
 */
export async function isBreachedPassword(
  password: string,
  env: BreachCheckEnv,
  doFetch: typeof globalThis.fetch = globalThis.fetch,
): Promise<boolean> {
  if (env.PASSWORD_BREACH_CHECK?.trim().toLowerCase() === "off") return false;
  const digest = new Uint8Array(
    await crypto.subtle.digest("SHA-1", new TextEncoder().encode(password)),
  );
  const hex = Array.from(digest, (b) => b.toString(16).padStart(2, "0"))
    .join("")
    .toUpperCase();
  const prefix = hex.slice(0, 5);
  const suffix = hex.slice(5);
  try {
    const res = await doFetch(`https://api.pwnedpasswords.com/range/${prefix}`, {
      headers: { "Add-Padding": "true", "User-Agent": "travel-hq-password-check" },
      signal: AbortSignal.timeout(3000),
    });
    if (!res.ok) return false;
    const body = await res.text();
    for (const line of body.split("\n")) {
      const [candidate, count] = line.trim().split(":");
      if (candidate === suffix && Number(count) > 0) return true;
    }
    return false;
  } catch {
    return false;
  }
}

/** Full policy: length first (no network), then the breach list. */
export async function passwordProblem(
  password: string,
  env: BreachCheckEnv,
  doFetch?: typeof globalThis.fetch,
): Promise<PasswordProblem | null> {
  return (
    passwordLengthProblem(password) ??
    ((await isBreachedPassword(password, env, doFetch)) ? "breached" : null)
  );
}

/** A 6-digit, uniformly random verification code. */
export function newVerificationCode(): string {
  // Rejection sampling: 10^6 does not divide 2^32 evenly.
  const limit = Math.floor(0x1_0000_0000 / 1_000_000) * 1_000_000;
  const buf = new Uint32Array(1);
  for (;;) {
    crypto.getRandomValues(buf);
    if (buf[0]! < limit) return String(buf[0]! % 1_000_000).padStart(6, "0");
  }
}

/** Accepts "418 207", "418-207" and the like; anything else is null. */
export function normalizeVerificationCode(input: string): string | null {
  const digits = input.replace(/[\s-]/g, "");
  return /^\d{6}$/.test(digits) ? digits : null;
}
