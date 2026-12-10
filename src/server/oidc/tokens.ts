/**
 * Bearer-token primitives shared by sessions and invites.
 *
 * Both are the same shape: 256 random bits handed to a browser (a cookie, a
 * copy-link URL), and only the SHA-256 of them stored in D1. A row read out of
 * a backup or a log therefore cannot be replayed; the plaintext exists only in
 * the response that minted it and in the holder's hands.
 */

export function base64url(bytes: Uint8Array): string {
  let binary = "";
  for (const b of bytes) binary += String.fromCharCode(b);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

/** 32 random bytes, base64url: 43 characters, URL- and cookie-safe. */
export function randomToken(): string {
  return base64url(crypto.getRandomValues(new Uint8Array(32)));
}

export async function sha256Hex(value: string): Promise<string> {
  const digest = new Uint8Array(
    await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value)),
  );
  return Array.from(digest, (b) => b.toString(16).padStart(2, "0")).join("");
}

export async function sha256Base64url(value: string): Promise<string> {
  return base64url(
    new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value))),
  );
}

/** Length-independent comparison for two short ASCII secrets. */
export function timingSafeEqual(a: string, b: string): boolean {
  let diff = a.length ^ b.length;
  const n = Math.max(a.length, b.length);
  for (let i = 0; i < n; i++) diff |= (a.charCodeAt(i) || 0) ^ (b.charCodeAt(i) || 0);
  return diff === 0;
}

/**
 * The one place an email is normalised (#91). Every write and every lookup
 * goes through this: Google returns lowercase, a human typing an invite does
 * not, and the two must meet.
 */
export function normalizeEmail(email: string): string {
  return email.trim().toLowerCase();
}

const MAX_EMAIL_CHARS = 320;
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

export function isPlausibleEmail(email: string): boolean {
  return email.length <= MAX_EMAIL_CHARS && EMAIL_RE.test(email);
}
