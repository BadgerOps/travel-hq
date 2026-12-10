import { createLocalJWKSet, jwtVerify } from "jose";
import type { JSONWebKeySet } from "jose";
import { isThemeId, type ThemeId } from "../shared/themes.js";
import type { Role } from "./repos/base.js";
import { SessionStore } from "./repos/session.js";
import { SESSION_COOKIE, readCookie } from "./oidc/cookies.js";
import { appSessionsEnabled, googleEnabled } from "./oidc/config.js";

export class AuthError extends Error {}

/**
 * The caller authenticated fine (a valid Access token, a known user) but the
 * household they asked to act as is not one they belong to. This is an
 * authorization failure, not an authentication one -- semantically a 403,
 * not the 401 every other AuthError maps to -- so it gets its own subclass
 * for mapError() to key on. The message text is unchanged from AuthError's:
 * it is deliberately identical whether the named household exists and the
 * caller isn't a member, or the household doesn't exist at all, so this
 * error can never be used as a membership oracle. Only change the class,
 * never the wording.
 */
export class HouseholdAccessError extends AuthError {}

export type Identity = {
  userId: string;
  email: string;
  householdId: string;
  role: Role;
  tripRole?: "viewer" | "editor";
  /** `user.display_name` (#91); absent for identities built by tests/legacy callers. */
  displayName?: string | null;
  /** `user.theme`; cross-device UI theme preference (null = default Nocturne). */
  theme?: ThemeId | null;
  /** See HouseholdContext.householdRole. */
  householdRole?: Role;
};

/**
 * Signed in, but a member of no household at all: an Instance Admin before
 * they have founded one, or someone whose last membership was removed. Not a
 * 401 -- re-authenticating would change nothing -- so it maps to 403 with a
 * machine-readable code the client turns into an onboarding screen.
 */
export class NoHouseholdError extends AuthError {}

export type AuthMode = "google" | "access" | "dev";

/**
 * WHO is calling, before any household is chosen (#90). Account-level routes
 * (GET /api/households, /api/admin/*) need exactly this and no more;
 * household routes go on to resolveIdentity().
 */
export type Principal = {
  userId: string;
  email: string;
  displayName: string | null;
  theme?: ThemeId | null;
  /**
   * How this request authenticated. Only `session` rides an ambient cookie,
   * so only `session` requests are subject to the CSRF origin check -- an
   * Access JWT header or the dev bypass cannot be attached cross-site.
   */
  via: "session" | "access" | "dev" | "override";
  sessionId?: string;
  /** The session's persisted switcher choice; a default, never an authorization. */
  activeHouseholdId?: string | null;
};

export type AccessConfig = {
  /** e.g. https://example.cloudflareaccess.com */
  teamDomain: string;
  /** The Access application's AUD tag. */
  audience: string;
  db: D1Database;
  /** Injectable for tests; defaults to fetching the team's certs endpoint. */
  fetchJwks?: () => Promise<JSONWebKeySet>;
};

const HEADER = "Cf-Access-Jwt-Assertion";

/**
 * Selects which of the caller's households a request acts on. This is a
 * SELECTOR, never a discovery mechanism: `verify()` only ever returns a
 * household the JWT-verified email is already a confirmed member of.
 */
export const HOUSEHOLD_HEADER = "X-Travel-HQ-Household";

const JWKS_TTL_MS = 60 * 60 * 1000;

type Membership = {
  household_id: string;
  role: Role;
};

type UserRow = { id: string; email: string; display_name: string | null; theme: string | null };

/**
 * The account for a verified email, matched case-insensitively (#91). A
 * missing account reads exactly like a missing membership -- the caller must
 * not learn which of the two it was.
 */
async function principalForEmail(
  db: D1Database,
  email: string,
  via: Principal["via"],
): Promise<Principal> {
  const user = await db
    .prepare("SELECT id, email, display_name, theme FROM user WHERE lower(email) = lower(?)")
    .bind(email.trim())
    .first<UserRow>();
  if (!user) throw new AuthError(`No household membership for ${email}`);
  return {
    userId: user.id,
    email: user.email,
    displayName: user.display_name,
    theme: isThemeId(user.theme) ? user.theme : null,
    via,
  };
}

// No LIMIT: resolution must confirm membership in the requested household,
// never guess one. ORDER BY makes result order reproducible.
async function membershipsFor(db: D1Database, userId: string): Promise<Membership[]> {
  const { results } = await db
    .prepare(
      `SELECT household_id, role FROM household_member
        WHERE user_id = ?
        ORDER BY household_id`,
    )
    .bind(userId)
    .all<Membership>();
  return results;
}

/**
 * Picks the household one request acts as, from the caller's CONFIRMED
 * memberships only. The single place this decision is made, shared by the
 * Access verifier, the Google session path and the dev bypass (#90 parity).
 *
 *  1. `X-Travel-HQ-Household` present: it must name a membership, or this
 *     fails outright -- never falls back to a different household.
 *  2. Otherwise the session's persisted choice, if still a membership.
 *  3. Otherwise the sole membership.
 *  4. Two or more and nothing chosen: fail closed, naming the header.
 */
function selectMembership(
  memberships: Membership[],
  requested: string | null,
  preferred: string | null | undefined,
  email: string,
): Membership {
  if (requested !== null) {
    const match = memberships.find((m) => m.household_id === requested);
    if (!match) {
      // Deliberately the same message whether `requested` names a
      // household the caller isn't in, or one that doesn't exist at all.
      // Distinguishing those would let a client use this error to probe
      // which household ids exist -- a membership oracle. (HouseholdAccessError
      // changes only the HTTP status this maps to -- the message itself
      // must stay byte-identical between both cases.)
      throw new HouseholdAccessError(
        `Not a member of the requested household. Provide a valid ${HOUSEHOLD_HEADER} header.`,
      );
    }
    return match;
  }
  if (preferred) {
    const match = memberships.find((m) => m.household_id === preferred);
    if (match) return match;
  }
  if (memberships.length === 1 && memberships[0]) return memberships[0];
  // Two or more memberships and no selection: never guess. Fail closed and
  // name the header the caller needs to send.
  throw new AuthError(
    `Ambiguous household membership for ${email}; specify the ${HOUSEHOLD_HEADER} header.`,
  );
}

/**
 * Principal -> Identity: the household-scoping step every /api/* route other
 * than the account-level ones goes through.
 */
export async function resolveIdentity(
  db: D1Database,
  principal: Principal,
  req: Request,
): Promise<Identity> {
  const memberships = await membershipsFor(db, principal.userId);
  if (memberships.length === 0) {
    const message = `No household membership for ${principal.email}`;
    // Only a session holder can be "signed in with no household"; on the
    // Access path an account with no membership is simply not let in.
    throw principal.via === "session" ? new NoHouseholdError(message) : new AuthError(message);
  }
  const membership = selectMembership(
    memberships,
    req.headers.get(HOUSEHOLD_HEADER),
    principal.activeHouseholdId,
    principal.email,
  );
  return {
    userId: principal.userId,
    email: principal.email,
    householdId: membership.household_id,
    role: membership.role,
    displayName: principal.displayName,
    theme: principal.theme ?? null,
  };
}

/**
 * Resolves an identity from a bare email, with no JWT involved at all. Used
 * only by the development auth bypass (`resolveVerifier`'s dev-email path),
 * which skips the Cf-Access-Jwt-Assertion check entirely on a laptop with no
 * Cloudflare Access in front of it -- but never the membership check below.
 *
 * Honors `X-Travel-HQ-Household` exactly as production does (#90): pass the
 * header's value as `requestedHousehold`, and a non-member household throws
 * HouseholdAccessError, two memberships with no selection throw AuthError.
 *
 * This lives in auth.ts, not worker.ts, for the same reason the rest of this
 * file is the documented bootstrap exception to "repositories are the only
 * raw-SQL callers": you cannot scope a query by household before you've
 * resolved which household the request belongs to. Returns `undefined` --
 * never invents a household -- for an email with no confirmed
 * household_member row; the caller is responsible for turning that into an
 * AuthError.
 */
export async function resolveDevIdentity(
  db: D1Database,
  email: string,
  requestedHousehold: string | null = null,
): Promise<Identity | undefined> {
  let principal: Principal;
  try {
    principal = await principalForEmail(db, email, "dev");
  } catch {
    return undefined;
  }
  const memberships = await membershipsFor(db, principal.userId);
  if (memberships.length === 0) return undefined;
  const membership = selectMembership(memberships, requestedHousehold, null, principal.email);
  return {
    userId: principal.userId,
    email: principal.email,
    householdId: membership.household_id,
    role: membership.role,
    displayName: principal.displayName,
    theme: principal.theme ?? null,
  };
}

/**
 * The Access JWT -> Principal half of createAccessVerifier, for account-level
 * routes that must authenticate before any household is chosen.
 */
export function createAccessAuthenticator(
  config: AccessConfig,
): (req: Request) => Promise<Principal> {
  const fetchJwks =
    config.fetchJwks ??
    (async () => {
      const res = await fetch(`${config.teamDomain}/cdn-cgi/access/certs`);
      if (!res.ok) throw new AuthError(`Could not fetch Access certs: ${res.status}`);
      return (await res.json()) as JSONWebKeySet;
    });

  let cached: { jwks: ReturnType<typeof createLocalJWKSet>; at: number } | null = null;

  async function keys() {
    if (!cached || Date.now() - cached.at > JWKS_TTL_MS) {
      cached = { jwks: createLocalJWKSet(await fetchJwks()), at: Date.now() };
    }
    return cached.jwks;
  }

  return async function authenticate(req: Request): Promise<Principal> {
    const token = req.headers.get(HEADER);
    if (!token) {
      throw new AuthError(`Missing ${HEADER}. Requests must arrive through Cloudflare Access.`);
    }

    let email: string;
    try {
      const { payload } = await jwtVerify(token, await keys(), {
        issuer: config.teamDomain,
        audience: config.audience,
      });
      // ORDER IS LOAD-BEARING. A real Access service-token JWT carries
      // `common_name` and NO `email`, so if this sat after the email check
      // below it could never run: the email check would throw first and this
      // refusal would be dead code that looks like a control. A test
      // asserting only `.rejects.toThrow(AuthError)` would pass either way,
      // satisfied by the wrong branch. It goes first, and its test asserts
      // this exact message.
      if (typeof payload.common_name === "string") {
        throw new AuthError("Service tokens may not use the human API");
      }
      if (typeof payload.email !== "string") {
        throw new AuthError("Access token carries no email claim");
      }
      email = payload.email;
    } catch (err) {
      if (err instanceof AuthError) throw err;
      throw new AuthError(`Invalid Access token: ${String(err)}`);
    }

    return principalForEmail(config.db, email, "access");
  };
}

export function createAccessVerifier(config: AccessConfig) {
  const authenticate = createAccessAuthenticator(config);
  return async function verify(req: Request): Promise<Identity> {
    return resolveIdentity(config.db, await authenticate(req), req);
  };
}

/**
 * Google-session authentication (#85): the `__Host-thq_session` cookie,
 * looked up by hash in D1. A missing, unknown, revoked or expired session is
 * an AuthError (401); the client answers that by starting /auth/google/start.
 */
export function createSessionAuthenticator(db: D1Database): (req: Request) => Promise<Principal> {
  const sessions = new SessionStore(db);
  return async function authenticate(req: Request): Promise<Principal> {
    const token = readCookie(req, SESSION_COOKIE);
    if (!token) throw new AuthError("Not signed in");
    const session = await sessions.lookup(token);
    if (!session) throw new AuthError("Session expired or revoked");
    return {
      userId: session.userId,
      email: session.email,
      displayName: session.displayName,
      theme: session.theme,
      via: "session",
      sessionId: session.sessionId,
      activeHouseholdId: session.activeHouseholdId,
    };
  };
}

/**
 * Resolves the human verifier from the Worker env. Development must be opted
 * INTO explicitly (TRAVEL_HQ_ENV === "development" AND TRAVEL_HQ_DEV_EMAIL
 * set); TRAVEL_HQ_DEV_EMAIL set with any other (or missing) TRAVEL_HQ_ENV is
 * refused outright rather than silently falling through to production
 * verification -- a wrangler.toml or CI env misconfiguration must fail loud,
 * not quietly disable the bypass. The bypass resolves an identity exactly as
 * createAccessVerifier does once a JWT checks out -- via a confirmed
 * household membership -- it just skips the JWT because a laptop has no
 * Cloudflare Access in front of it.
 *
 * Precedence: dev bypass, then app-native sessions (Google sign-in when
 * GOOGLE_CLIENT_ID is set, and/or email + password -- see
 * passwordSignInEnabled), then Cloudflare Access. Google mode requires its
 * secret too; a half-configured deployment fails closed rather than falling
 * back to Access (or to nothing).
 */
export type WorkerAuthEnv = {
  DB: D1Database;
  TRAVEL_HQ_ENV?: string;
  TRAVEL_HQ_DEV_EMAIL?: string;
  CF_ACCESS_TEAM_DOMAIN?: string;
  CF_ACCESS_AUD?: string;
  GOOGLE_CLIENT_ID?: string;
  GOOGLE_CLIENT_SECRET?: string;
  PASSWORD_SIGN_IN?: string;
};

export type Authenticator = {
  mode: AuthMode;
  authenticate: (req: Request) => Promise<Principal>;
};

export function resolveAuthenticator(env: WorkerAuthEnv): Authenticator {
  const isDevelopment = env.TRAVEL_HQ_ENV === "development";
  const devEmail = env.TRAVEL_HQ_DEV_EMAIL;

  if (devEmail) {
    if (!isDevelopment) {
      throw new Error("TRAVEL_HQ_DEV_EMAIL must never be set outside development");
    }
    console.warn(`[dev] AUTH BYPASS ACTIVE -- every request acts as ${devEmail}`);
    return {
      mode: "dev",
      authenticate: async () => {
        try {
          return await principalForEmail(env.DB, devEmail, "dev");
        } catch {
          throw new AuthError(`No household membership for ${devEmail}.`);
        }
      },
    };
  }

  if (appSessionsEnabled(env)) {
    if (googleEnabled(env) && !env.GOOGLE_CLIENT_SECRET) {
      throw new Error("GOOGLE_CLIENT_SECRET must be set when GOOGLE_CLIENT_ID is");
    }
    // "google" names the APP-SESSION mode (the client keys sign-out on it),
    // whichever of Google or email + password created the session.
    return { mode: "google", authenticate: createSessionAuthenticator(env.DB) };
  }

  const teamDomain = env.CF_ACCESS_TEAM_DOMAIN;
  const audience = env.CF_ACCESS_AUD;
  if (!teamDomain || !audience) {
    throw new Error("CF_ACCESS_TEAM_DOMAIN and CF_ACCESS_AUD must be set");
  }
  return {
    mode: "access",
    authenticate: createAccessAuthenticator({ teamDomain, audience, db: env.DB }),
  };
}

/** Authenticate + resolve the household in one step: the full per-request identity. */
export function resolveVerifier(env: WorkerAuthEnv): (req: Request) => Promise<Identity> {
  const { mode, authenticate } = resolveAuthenticator(env);
  return async function verify(req: Request): Promise<Identity> {
    const principal = await authenticate(req);
    if (mode === "dev") {
      // Same selection as production, header included (#90 parity).
      const identity = await resolveDevIdentity(
        env.DB,
        principal.email,
        req.headers.get(HOUSEHOLD_HEADER),
      );
      if (!identity) throw new AuthError(`No household membership for ${principal.email}.`);
      return identity;
    }
    return resolveIdentity(env.DB, principal, req);
  };
}
