import { SignJWT, createRemoteJWKSet, jwtVerify } from "jose";
import type { JWTVerifyGetKey } from "jose";
import { randomToken, sha256Base64url, timingSafeEqual } from "./tokens.js";

/**
 * App-native Google OpenID Connect (#85): authorization-code flow with PKCE,
 * a signed state/nonce cookie, and ID-token verification via jose.
 *
 * Pure protocol code -- no D1. What an authenticated Google identity is then
 * ALLOWED to do (sign in, redeem an invite, found a household) is decided in
 * routes/auth.ts against the account and invite stores.
 */
export const GOOGLE_AUTHORIZE_URL = "https://accounts.google.com/o/oauth2/v2/auth";
export const GOOGLE_TOKEN_URL = "https://oauth2.googleapis.com/token";
export const GOOGLE_JWKS_URL = "https://www.googleapis.com/oauth2/v3/certs";
export const GOOGLE_ISSUERS = ["https://accounts.google.com", "accounts.google.com"];

/** How long a sign-in may sit at Google's consent screen before the state cookie expires. */
export const OIDC_STATE_TTL_SECONDS = 10 * 60;

const STATE_ISSUER = "travel-hq";
const STATE_AUDIENCE = "travel-hq/oidc-state";

export class OidcError extends Error {}

export type GoogleDeps = {
  /** Injectable for tests; defaults to global fetch. */
  fetch?: typeof globalThis.fetch;
  /** Injectable for tests; defaults to Google's published JWKS. */
  jwks?: JWTVerifyGetKey;
};

/** What the state cookie carries across the round trip to Google. */
export type OidcState = {
  state: string;
  nonce: string;
  verifier: string;
  /**
   * SHA-256 (hex) of the copy-link invite token this sign-in redeems, if any.
   * The state cookie is signed, not encrypted, so it carries the same hash
   * the invite table stores -- never the bearer token itself.
   */
  inviteHash?: string;
  /** Same-origin path to land on afterwards. */
  next?: string;
};

export type GoogleIdentity = {
  sub: string;
  email: string;
  name: string | null;
  /**
   * Whether Google's word on `email` proves CURRENT ownership of that
   * mailbox. Google documents that `email_verified` alone is not
   * authoritative for a consumer account on a non-Google domain: the address
   * was verified once, but the domain (and its mailboxes) may since have
   * changed hands. It is authoritative only for Gmail addresses, or for a
   * Workspace account whose `hd` claim equals the email's domain.
   *
   * Anything that grants access BY EMAIL -- linking an unpinned account,
   * redeeming an invite, Instance Admin bootstrap -- requires this. A login
   * by an already-pinned `sub` does not, because it never consults the email.
   */
  emailAuthoritative: boolean;
};

const GMAIL_DOMAINS = new Set(["gmail.com", "googlemail.com"]);

export function isEmailAuthoritative(email: string, emailVerified: unknown, hd: unknown): boolean {
  if (emailVerified !== true) return false;
  const domain = email.slice(email.lastIndexOf("@") + 1).toLowerCase();
  if (domain === "" || !email.includes("@")) return false;
  if (GMAIL_DOMAINS.has(domain)) return true;
  return typeof hd === "string" && hd.trim().toLowerCase() === domain;
}

// One remote JWKS per isolate: jose caches and rate-limits refetches itself.
let defaultJwks: JWTVerifyGetKey | undefined;
function googleJwks(): JWTVerifyGetKey {
  defaultJwks ??= createRemoteJWKSet(new URL(GOOGLE_JWKS_URL));
  return defaultJwks;
}

/**
 * The HMAC key for the state cookie, derived (HKDF, domain-separated) from
 * the Google client secret so the deployment needs no additional secret.
 * Rotating the client secret only invalidates sign-ins already in flight.
 */
export async function stateSigningKey(secret: string): Promise<Uint8Array> {
  const base = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    "HKDF",
    false,
    ["deriveBits"],
  );
  const bits = await crypto.subtle.deriveBits(
    {
      name: "HKDF",
      hash: "SHA-256",
      salt: new TextEncoder().encode("travel-hq"),
      info: new TextEncoder().encode("oidc-state-cookie v1"),
    },
    base,
    256,
  );
  return new Uint8Array(bits);
}

export function newOidcState(extra: { inviteHash?: string; next?: string } = {}): OidcState {
  return { state: randomToken(), nonce: randomToken(), verifier: randomToken(), ...extra };
}

export async function signState(state: OidcState, key: Uint8Array): Promise<string> {
  return new SignJWT({ ...state })
    .setProtectedHeader({ alg: "HS256" })
    .setIssuer(STATE_ISSUER)
    .setAudience(STATE_AUDIENCE)
    .setIssuedAt()
    .setExpirationTime(`${OIDC_STATE_TTL_SECONDS}s`)
    .sign(key);
}

/** Verifies signature and expiry; throws OidcError on anything else. */
export async function readState(cookie: string | undefined, key: Uint8Array): Promise<OidcState> {
  if (!cookie) throw new OidcError("Missing sign-in state; start again");
  try {
    const { payload } = await jwtVerify(cookie, key, {
      issuer: STATE_ISSUER,
      audience: STATE_AUDIENCE,
      algorithms: ["HS256"],
    });
    const { state, nonce, verifier, inviteHash, next } = payload as Record<string, unknown>;
    if (typeof state !== "string" || typeof nonce !== "string" || typeof verifier !== "string") {
      throw new OidcError("Malformed sign-in state");
    }
    return {
      state,
      nonce,
      verifier,
      ...(typeof inviteHash === "string" ? { inviteHash } : {}),
      ...(typeof next === "string" ? { next } : {}),
    };
  } catch (err) {
    if (err instanceof OidcError) throw err;
    throw new OidcError("Invalid or expired sign-in state; start again");
  }
}

export function stateMatches(expected: string, received: string | null | undefined): boolean {
  return typeof received === "string" && received !== "" && timingSafeEqual(expected, received);
}

export async function authorizationUrl(opts: {
  clientId: string;
  redirectUri: string;
  state: OidcState;
}): Promise<string> {
  const url = new URL(GOOGLE_AUTHORIZE_URL);
  url.searchParams.set("client_id", opts.clientId);
  url.searchParams.set("redirect_uri", opts.redirectUri);
  url.searchParams.set("response_type", "code");
  url.searchParams.set("scope", "openid email profile");
  url.searchParams.set("state", opts.state.state);
  url.searchParams.set("nonce", opts.state.nonce);
  url.searchParams.set("code_challenge", await sha256Base64url(opts.state.verifier));
  url.searchParams.set("code_challenge_method", "S256");
  url.searchParams.set("prompt", "select_account");
  return url.toString();
}

/** Exchanges the authorization code (with the PKCE verifier) for an ID token. */
export async function exchangeCode(
  opts: {
    clientId: string;
    clientSecret: string;
    code: string;
    verifier: string;
    redirectUri: string;
  },
  deps: GoogleDeps = {},
): Promise<string> {
  const doFetch = deps.fetch ?? globalThis.fetch;
  const res = await doFetch(GOOGLE_TOKEN_URL, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded", accept: "application/json" },
    body: new URLSearchParams({
      grant_type: "authorization_code",
      code: opts.code,
      client_id: opts.clientId,
      client_secret: opts.clientSecret,
      redirect_uri: opts.redirectUri,
      code_verifier: opts.verifier,
    }).toString(),
  });
  if (!res.ok) throw new OidcError(`Google token exchange failed (${res.status})`);
  const body = (await res.json()) as { id_token?: unknown };
  if (typeof body.id_token !== "string") throw new OidcError("Google returned no ID token");
  return body.id_token;
}

/**
 * Verifies a Google ID token: signature against Google's keys, issuer,
 * audience (our client id), expiry, and the nonce we sent. Then the claims
 * this app depends on:
 *
 *  - `email_verified === true`, strictly. Not truthy: Google has sent it as a
 *    string in some flows, and an unverified address is exactly the one an
 *    attacker could register to match a pending invite.
 *  - `sub` -- the immutable account id that user.auth_subject pins (#91).
 */
export async function verifyIdToken(
  idToken: string,
  opts: { clientId: string; nonce: string },
  deps: GoogleDeps = {},
): Promise<GoogleIdentity> {
  let payload: Record<string, unknown>;
  try {
    ({ payload } = await jwtVerify(idToken, deps.jwks ?? googleJwks(), {
      issuer: GOOGLE_ISSUERS,
      audience: opts.clientId,
      algorithms: ["RS256"],
    }));
  } catch {
    throw new OidcError("Google ID token failed verification");
  }
  if (typeof payload.nonce !== "string" || !timingSafeEqual(payload.nonce, opts.nonce)) {
    throw new OidcError("Google ID token nonce mismatch");
  }
  if (payload.email_verified !== true) {
    throw new OidcError("Google account email is not verified");
  }
  if (typeof payload.sub !== "string" || payload.sub === "") {
    throw new OidcError("Google ID token has no subject");
  }
  if (typeof payload.email !== "string" || payload.email.trim() === "") {
    throw new OidcError("Google ID token has no email");
  }
  const email = payload.email.trim().toLowerCase();
  return {
    sub: payload.sub,
    email,
    name: typeof payload.name === "string" ? payload.name : null,
    emailAuthoritative: isEmailAuthoritative(email, payload.email_verified, payload.hd),
  };
}

/** Only a same-origin absolute path; anything else (//evil, https://..., \\) becomes "/". */
export function safeNextPath(next: string | null | undefined): string {
  if (
    typeof next !== "string" ||
    !next.startsWith("/") ||
    next.startsWith("//") ||
    next.includes("\\")
  ) {
    return "/";
  }
  // Browsers strip tab/CR/LF while parsing a URL, so "/\t/evil.example"
  // would become the protocol-relative "//evil.example". Refuse every
  // control character outright.
  // biome-ignore lint/suspicious/noControlCharactersInRegex: intentionally rejects control characters in redirect paths
  if (/[\u0000-\u001f\u007f]/.test(next)) return "/";
  if (next.startsWith("/auth/") || next.startsWith("/invite/")) return "/";
  return next.length > 512 ? "/" : next;
}
