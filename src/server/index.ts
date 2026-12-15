import { calendarFeeds } from "./routes/calendar-feeds.js";
import { decisions } from "./routes/decisions.js";
import { tripCollaborators, tripInvites } from "./routes/trip-collaboration.js";
import { CalendarFeedRepo } from "./repos/calendar-feed.js";
import { calendar } from "./calendar.js";
import { Hono } from "hono";
import type { Context } from "hono";
import { matchedRoutes } from "hono/route";
import { loadKeyring } from "./crypto/envelope.js";
import type { Keyring } from "./crypto/envelope.js";
import { resolveAuthenticator, resolveIdentity } from "./auth.js";
import type { Authenticator, AuthMode, Identity, Principal, WorkerAuthEnv } from "./auth.js";
import { authRoutes } from "./routes/auth.js";
import { localAuthRoutes } from "./routes/local-auth.js";
import { accountSecurity } from "./routes/account-security.js";
import { account, admin, households } from "./routes/households.js";
import { appOrigin, appSessionsEnabled, isInstanceAdmin, signInMethods } from "./oidc/config.js";
import { passesCsrfCheck } from "./oidc/csrf.js";
import { isJsonAction } from "./routes/request.js";
import type { GoogleDeps } from "./oidc/google.js";
import { people } from "./routes/people.js";
import { household } from "./routes/household.js";
import { trips, tripSummaries } from "./routes/trips.js";
import { itinerary } from "./routes/itinerary.js";
import { bookings } from "./routes/bookings.js";
import { checklist } from "./routes/checklist.js";
import { cards } from "./routes/cards.js";
import { settings } from "./routes/settings.js";
import { notifications, notificationSubjects } from "./routes/notifications.js";
import { inboundEmails } from "./routes/inbound-emails.js";
import { imports } from "./routes/imports.js";
import { audit } from "./routes/audit.js";
import { billing, handleStripeWebhook } from "./routes/billing.js";
import type { StripeClient } from "./billing/stripe.js";
import { mapError } from "./routes/errors.js";
import { createLogger, log } from "./logging.js";
import type { Logger } from "./logging.js";
import { createAnthropicClient } from "./ingest/providers.js";
import type { AnthropicClientFactory } from "./ingest/providers.js";
import { WorkersAiModelCatalog } from "./ingest/model-catalog.js";
import { isGeocodingEnabled } from "./geocoding.js";
import type { TripScope } from "./trip-authorization.js";
import {
  authorizeBooking,
  authorizeChecklistItem,
  authorizeTrip,
  requireHouseholdWriter,
} from "./trip-authorization.js";

export type AppBindings = {
  DB: D1Database;
  AI: Ai;
  TRIP_PHOTOS: R2Bucket;
  /**
   * Private, tenant-prefixed, DEK-sealed object storage (issue #95). Only
   * src/server/storage/ may call it; everything else passes it through.
   * Optional so a deployment (or a test env) without the bucket still
   * serves every route, falling back to sealed-in-D1 storage.
   */
  BLOBS?: R2Bucket;
  ENCRYPTION_KEY: string;
  TRAVEL_HQ_ENV?: string;
  TRAVEL_HQ_DEV_EMAIL?: string;
  CF_ACCESS_TEAM_DOMAIN?: string;
  CF_ACCESS_AUD?: string;
  /**
   * App-native Google sign-in (#85). When GOOGLE_CLIENT_ID is set the app
   * authenticates with its own D1-backed sessions instead of trusting a
   * Cloudflare Access JWT; unset, Access works exactly as before. The client
   * secret is a `wrangler secret`, never a [vars] entry.
   */
  GOOGLE_CLIENT_ID?: string;
  GOOGLE_CLIENT_SECRET?: string;
  /** "invite_only" (default, and the fallback for any unrecognised value) | "open". */
  SIGNUP_MODE?: string;
  /** Email + password sign-in: unset follows Google, "on" forces it on, "off" turns it off. */
  PASSWORD_SIGN_IN?: string;
  /** "off" skips the Have I Been Pwned check on new passwords (it fails open anyway). */
  PASSWORD_BREACH_CHECK?: string;
  /** Comma-separated emails allowed to issue create_household invites. */
  INSTANCE_ADMIN_EMAILS?: string;
  /** Canonical public origin; optional, defaults to the request's own. */
  APP_ORIGIN?: string;
  // Optional forwarding destination for confirmed unclaimed recipients only.
  FALLBACK_FORWARD_TO?: string;
  INGEST_DOMAIN?: string;
  /** Native Cloudflare Email Service binding for transactional invite emails. */
  EMAIL?: SendEmail;
  /** Sender address for transactional emails (falls back to invites@<INGEST_DOMAIN>). */
  EMAIL_FROM?: string;
  AI_DAILY_EXTRACTION_LIMIT?: string;
  AI_MONTHLY_EXTRACTION_LIMIT?: string;
  // Web Push (issue #61). The public key is handed to the browser as
  // `applicationServerKey`; the private key is a secret and never leaves the
  // Worker; the subject is the `mailto:`/`https:` contact RFC 8292 requires.
  // ALL THREE OPTIONAL, on purpose: a deployment without push configured must
  // still serve every other route, and the notification endpoints degrade with
  // an explanation rather than a 5xx (see routes/notifications.ts).
  VAPID_PUBLIC_KEY?: string;
  VAPID_PRIVATE_KEY?: string;
  VAPID_SUBJECT?: string;
  // Stripe Freemium billing (Free Starter + Family Pro). Opt-in: leaving
  // BILLING_ENFORCED unset keeps every household unlocked (self-hosted / dev).
  BILLING_ENFORCED?: string;
  STRIPE_PRICE_ID_PRO_ANNUAL?: string;
  STRIPE_SECRET_KEY?: string;
  STRIPE_WEBHOOK_SECRET?: string;
  /**
   * Opt-in Nominatim-compatible geocoding endpoint & User-Agent header.
   * Geocoding is disabled unless `GEOCODING_API_URL` is configured.
   */
  GEOCODING_API_URL?: string;
  GEOCODING_USER_AGENT?: string;
  /** "true" acts as an emergency kill switch even when GEOCODING_API_URL is set. */
  GEOCODING_DISABLED?: string;
};

export type AppEnv = {
  Bindings: AppBindings;
  Variables: {
    db: D1Database;
    ring: Keyring;
    identity: Identity;
    /**
     * Set by authorizeTrip/authorizeBooking: the repository context for the
     * addressed trip. Read it through tripScopeOf(). For a collaborating
     * household this is a separate trip-pinned context (#96); `identity`
     * always stays the caller's own household.
     */
    tripScope?: TripScope;
    /** Who is calling, before household selection; set on every /api/* request. */
    principal: Principal;
    authMode: AuthMode;
    googleDeps: GoogleDeps;
    /** Undefined in production: the breach check uses global fetch. */
    breachFetch?: typeof globalThis.fetch;
    /** Undefined in production: booking geocoding uses global fetch. */
    geocodeFetch?: typeof globalThis.fetch;
    anthropicClientFactory: AnthropicClientFactory;
    modelCatalog: WorkersAiModelCatalog;
    stripe?: StripeClient;
    /** Correlates every log line of one request with its X-Request-Id header. */
    requestId: string;
    /** Request-scoped child logger; already carries `requestId`. */
    logger: Logger;
  };
};

/**
 * Test seam. Production passes nothing: db/ring/verify are derived from the
 * per-request env. Tests inject `verify` (to supply an identity without a real
 * Access token) and `ring` (to control the encryption key).
 */
export type AppOverrides = {
  /** Supplies a complete identity (household included), bypassing auth entirely. */
  verify?: (req: Request, env: AppBindings) => Promise<Identity>;
  /**
   * Supplies only the PRINCIPAL; household selection then runs for real
   * against D1, header and session choice included. For account-level and
   * multi-household tests.
   */
  authenticate?: (req: Request, env: AppBindings) => Promise<Principal>;
  /** Google token endpoint / JWKS fakes for the OIDC callback. */
  google?: GoogleDeps;
  /** Fake for the password breach-list lookup (local-auth/password.ts). */
  breachFetch?: typeof globalThis.fetch;
  /** Fake for external geocoding lookups (geocoding.ts). */
  geocodeFetch?: typeof globalThis.fetch;
  ring?: Keyring;
  anthropicClientFactory?: AnthropicClientFactory;
  modelCatalog?: WorkersAiModelCatalog;
  stripe?: StripeClient;
};

// Isolate-lifetime cache of the Workers AI model catalog (see model-catalog.ts).
const defaultModelCatalog = new WorkersAiModelCatalog();

// The Access verifier caches JWKS; cache it per env object so that survives
// across requests within an isolate.
const authenticatorCache = new WeakMap<AppBindings, Authenticator>();

function authenticatorFor(env: AppBindings): Authenticator {
  let a = authenticatorCache.get(env);
  if (!a) {
    a = resolveAuthenticator(env as WorkerAuthEnv);
    authenticatorCache.set(env, a);
  }
  return a;
}

/**
 * Account-level API prefixes: authenticated as a user but NOT household-
 * scoped (#90). Everything else under /api/* resolves a household first.
 */
const ACCOUNT_PREFIXES = ["/api/households", "/api/account", "/api/admin"];

function isAccountPath(path: string): boolean {
  return ACCOUNT_PREFIXES.some((prefix) => path === prefix || path.startsWith(`${prefix}/`));
}

/** Prefixes whose every body-carrying mutation must be application/json. */
const JSON_ONLY_PREFIXES = [
  ...ACCOUNT_PREFIXES,
  "/api/household",
  "/api/trip-invites",
  "/api/billing",
];
const BODY_METHODS = new Set(["POST", "PUT", "PATCH"]);

function requiresJsonBody(path: string, req: Request): boolean {
  if (!JSON_ONLY_PREFIXES.some((prefix) => path === prefix || path.startsWith(`${prefix}/`)))
    return false;
  const method = req.method.toUpperCase();
  if (BODY_METHODS.has(method)) return true;
  // DELETE /api/household carries its name confirmation as a JSON body; any
  // DELETE that declares a body type must declare JSON.
  return method === "DELETE" && (path === "/api/household" || req.headers.has("content-type"));
}

/**
 * The route PATTERN a request matched ("/api/trips/:tripId/bookings"), not the
 * concrete path. Patterns are what make a log query aggregate: "every 500 on
 * the reveal route" is answerable, "every 500 on /api/trips/<one uuid>/..." is
 * not.
 *
 * `routePath` is the path of the CURRENTLY EXECUTING handler, which inside
 * this middleware is always "*". `matchedRoutes(c)` (the `hono/route` helper
 * that replaced `c.req.matchedRoutes` in Hono 5) holds every entry the
 * router matched, middleware included; middleware is registered with `app.use`
 * and therefore carries method "ALL", so the last non-ALL entry is the actual
 * endpoint. Nothing matched (a 404) yields null rather than a fake route.
 */
function matchedRoutePattern(c: Context<AppEnv>): string | null {
  const routes = matchedRoutes(c).filter((route) => route.method !== "ALL");
  return routes[routes.length - 1]?.path ?? null;
}

/**
 * The concrete path, minus any bearer secret it could carry. Invite tokens
 * no longer travel in URLs at all (copy links use a #fragment and the token
 * is POSTed as JSON), but a stale or hand-built `/invite/<token>` must still
 * never land in our log stream verbatim. Query strings (the OAuth `code`)
 * are never logged.
 */
export function loggablePath(pathname: string): string {
  if (pathname.startsWith("/api/calendar/")) return "/api/calendar/[redacted].ics";
  return pathname
    .replace(/^\/invite\/[^/]*/, "/invite/:token")
    .replace(/^\/trip-invite\/[^/]*/, "/trip-invite/:token")
    .replace(/^\/magic-signin\/[^/]*/, "/magic-signin/:token");
}

/**
 * Which KIND of failure this was, as one greppable word.
 *
 * `err.name` is useless for our taxonomy: none of the RepoError subclasses in
 * repos/base.ts assign `this.name`, so every one of them reports "Error". The
 * constructor name is what actually distinguishes NotFoundError from
 * ConflictError from a raw D1 failure -- which is the whole reason to log a
 * class at all rather than a message we have decided not to log.
 */
function errorClassOf(err: unknown): string {
  if (!(err instanceof Error)) return typeof err;
  return err.constructor?.name || err.name || "Error";
}

export function createApp(overrides: AppOverrides = {}) {
  const app = new Hono<AppEnv>();

  /**
   * Request-scoped structured logging (issue #8). First in the chain, and on
   * "*" rather than "/api/*", so that the log line and the X-Request-Id header
   * cover EVERY response the Worker produces -- including the ones produced by
   * app.onError below, and including a 404 for a path no route claimed.
   *
   * What the line carries, and why each field earns its place:
   *   requestId  -- also returned as X-Request-Id, so a user-reported failure
   *                 ("it broke, here's the id") is directly greppable.
   *   method/route/path -- what was called. `route` is the pattern (aggregable),
   *                 `path` the concrete one (ids only -- no route in this app
   *                 puts a name, address or document in its path, and the query
   *                 string, which is caller-controlled, is dropped).
   *   householdId/userId -- WHICH TENANT, as opaque ids. Never the email: the
   *                 audit trail names people (it must), the log stream does not.
   *   status/outcome/durationMs -- the answer to "did it work, and how slowly".
   *
   * The id is minted here and never taken from an inbound header: a
   * client-supplied X-Request-Id would let a caller forge, collide with, or
   * flood other requests' correlation ids.
   */
  app.use("*", async (c, next) => {
    const requestId = crypto.randomUUID();
    const logger = createLogger({ requestId });
    c.set("requestId", requestId);
    c.set("logger", logger);
    // Set before next() so it is merged into whatever response the chain
    // produces -- the same mechanism the no-store header below relies on.
    c.header("X-Request-Id", requestId);

    // Date.now() is coarse in Workers (it only advances across I/O), so this
    // measures I/O-bound time -- D1 round trips, AI calls -- which is exactly
    // the part worth watching, and reads 0 for a pure-CPU handler.
    const startedAt = Date.now();
    let threw = false;
    try {
      await next();
    } catch (err) {
      // Reaching here means the error escaped app.onError (a non-Error
      // throwable). Log the fact, then rethrow: swallowing it would turn a
      // hard failure into a silent one.
      threw = true;
      logger.error("request_failed", { errorClass: errorClassOf(err) });
      throw err;
    } finally {
      // Only read c.res on the non-throwing path: its getter MATERIALIZES a
      // 404 response when nothing set one, which would mask the real failure.
      const identity = c.get("identity") as Identity | undefined;
      logger.info("request", {
        method: c.req.method,
        route: matchedRoutePattern(c),
        path: loggablePath(new URL(c.req.url).pathname),
        status: threw ? null : c.res.status,
        outcome: threw ? "error" : c.res.status < 400 ? "ok" : "rejected",
        householdId: identity?.householdId ?? null,
        userId: identity?.userId ?? (c.get("principal") as Principal | undefined)?.userId ?? null,
        durationMs: Date.now() - startedAt,
      });
    }
  });

  // API responses contain private household data, and the explicit reveal
  // endpoints can contain plaintext passport, KTN, redress, and confirmation
  // numbers. Do not leave caching behavior to browsers, intermediary proxies,
  // or future Cloudflare cache rules. Set this before auth/routing so error
  // responses are covered too.
  app.use("/api/*", async (c, next) => {
    c.header("Cache-Control", "no-store");
    await next();
  });
  // Sign-in responses set and clear session cookies; never cache them either.
  app.use("/auth/*", async (c, next) => {
    c.header("Cache-Control", "no-store");
    c.set("db", c.env.DB);
    c.set("ring", overrides.ring ?? loadKeyring(c.env.ENCRYPTION_KEY));
    c.set("googleDeps", overrides.google ?? {});
    if (overrides.breachFetch) c.set("breachFetch", overrides.breachFetch);
    await next();
  });

  // The one place every thrown/rejected error in a route funnels through, so
  // there is exactly one status-mapping decision (routes/errors.ts) -- and,
  // since issue #8, exactly one place that WRITES THE CAUSE DOWN.
  app.onError((err, c) => {
    const mapped = mapError(err);
    // The logger is set by the outermost middleware, so it is present for any
    // error thrown after routing began. `log` covers the vanishingly rare case
    // of a failure before that (and keeps this branch total).
    const logger = (c.get("logger") as Logger | undefined) ?? log;
    if (mapped.status >= 500) {
      // A 500 answers the client `{"error":"Internal error"}` and nothing more
      // -- deliberately, see mapError. That makes this line the ONLY surviving
      // evidence of what actually broke, so it carries the full cause: name,
      // message, stack, and the `cause` chain a rethrow may have wrapped.
      // None of it reaches the response body.
      logger.error("unhandled_error", {
        status: mapped.status,
        route: matchedRoutePattern(c),
        method: c.req.method,
        errorClass: errorClassOf(err),
        errorMessage: err instanceof Error ? err.message : String(err),
        stack: err instanceof Error ? err.stack : undefined,
        cause: err instanceof Error && err.cause ? String(err.cause) : undefined,
      });
    } else {
      // 4xx is the API working as designed (a viewer denied, an unknown id),
      // not an incident. Record that it happened and its class, but not the
      // message: ValidationError/ConflictError messages quote what the CALLER
      // sent, which is the one place caller data could leak into the stream.
      logger.info("request_rejected", {
        status: mapped.status,
        errorClass: errorClassOf(err),
      });
    }
    // A 401 tells the client HOW to recover -- Travel HQ's own sign-in screen
    // (and which of Google / email + password it offers), or (behind
    // Cloudflare Access) reload so Access re-authenticates. Deployment-level
    // and non-sensitive: it names mechanisms, never an account. `signIn` is
    // kept for clients that predate `signInMethods`.
    if (mapped.status === 401) {
      return c.json(
        {
          ...mapped.body,
          signIn: appSessionsEnabled(c.env) ? "google" : "access",
          signInMethods: signInMethods(c.env),
        },
        401,
      );
    }
    return c.json(mapped.body, mapped.status);
  });

  // Calendar clients cannot use Access cookies. This single GET authenticates
  // through a hashed, revocable capability before the ordinary auth middleware.
  app.get("/api/calendar/:tokenFile", async (c) => {
    const file = c.req.param("tokenFile");
    const feed = file.endsWith(".ics")
      ? await CalendarFeedRepo.resolve(c.env.DB, file.slice(0, -4))
      : null;
    if (!feed) return c.text("Not found", 404);
    const repo = new CalendarFeedRepo(
      c.env.DB,
      { householdId: feed.household_id, userId: feed.user_id, role: feed.role },
      overrides.ring ?? loadKeyring(c.env.ENCRYPTION_KEY),
    );
    c.header("Content-Type", "text/calendar; charset=utf-8");
    return c.body(calendar(await repo.events(feed)));
  });

  // Stripe webhooks authenticate via HMAC-SHA256 signature (`Stripe-Signature`)
  // before the browser-session auth middleware.
  app.post("/api/webhooks/stripe", (c) => handleStripeWebhook(c));

  app.use("/api/*", async (c, next) => {
    const env = c.env;
    c.set("db", env.DB);
    c.set("ring", overrides.ring ?? loadKeyring(env.ENCRYPTION_KEY));
    c.set("anthropicClientFactory", overrides.anthropicClientFactory ?? createAnthropicClient);
    c.set("modelCatalog", overrides.modelCatalog ?? defaultModelCatalog);
    if (overrides.breachFetch) c.set("breachFetch", overrides.breachFetch);
    if (overrides.geocodeFetch) c.set("geocodeFetch", overrides.geocodeFetch);
    if (overrides.stripe) c.set("stripe", overrides.stripe);
    const req = c.req.raw;
    const accountScoped = isAccountPath(new URL(req.url).pathname);

    // 1. WHO. A real authenticator rejects only with AuthError -> 401.
    let identity: Identity | undefined;
    let principal: Principal;
    if (overrides.verify) {
      identity = await overrides.verify(req, env);
      principal = {
        userId: identity.userId,
        email: identity.email,
        displayName: identity.displayName ?? null,
        via: "override",
      };
      c.set("authMode", "access");
    } else if (overrides.authenticate) {
      principal = await overrides.authenticate(req, env);
      c.set("authMode", principal.via === "session" ? "google" : "access");
    } else {
      const authenticator = authenticatorFor(env);
      principal = await authenticator.authenticate(req);
      c.set("authMode", authenticator.mode);
    }
    c.set("principal", principal);

    // 2. CSRF (#85). Both production authenticators ride an AMBIENT browser
    // credential: our session cookie, or Cloudflare Access's CF_Authorization
    // cookie, from which Access itself attaches Cf-Access-Jwt-Assertion to
    // whatever request the browser sent -- including a cross-site form post.
    // So both are origin-checked. Excluded: test overrides, and the dev
    // bypass, whose Vite proxy legitimately presents a different localhost
    // port as its Origin (development-only by construction; see auth.ts).
    if (
      (principal.via === "session" || principal.via === "access") &&
      !passesCsrfCheck(req, appOrigin(env, req))
    ) {
      return c.json({ error: "Cross-site request refused" }, 403);
    }
    // 2b. Household, membership, invitation, account and admin mutations are
    // JSON-only: a content type an HTML form can produce (text/plain,
    // urlencoded, multipart) is refused outright, independent of the origin
    // check, so a forged form can never even reach their parsers.
    if (requiresJsonBody(new URL(req.url).pathname, req) && !isJsonAction(req)) {
      return c.json({ error: "This endpoint requires application/json" }, 415);
    }

    // 3. WHICH HOUSEHOLD -- skipped for account-level routes, which must work
    // before (and without) a household being chosen.
    if (!accountScoped) {
      c.set("identity", identity ?? (await resolveIdentity(env.DB, principal, req)));
    }
    await next();
  });

  // Resolved by the middleware from the authenticated principal + confirmed
  // membership; this route invents nothing.
  app.get("/api/me", (c) =>
    c.json({
      ...c.get("identity"),
      displayName: c.get("identity").displayName ?? null,
      theme: c.get("identity").theme ?? null,
      instanceAdmin: isInstanceAdmin(c.env, c.get("identity").email),
      authMode: c.get("authMode"),
      geocodingEnabled: isGeocodingEnabled(c),
    }),
  );

  // Shared-trip accounts stay household viewers globally. These narrow
  // middlewares grant their per-trip role only after resolving and checking
  // the resource being addressed.
  app.use("/api/trips/:tripId", (c, next) => authorizeTrip(c, next, c.req.param("tripId")));
  app.use("/api/trips/:tripId/*", (c, next) => authorizeTrip(c, next, c.req.param("tripId")));
  app.use("/api/bookings/:bookingId", (c, next) =>
    authorizeBooking(c, next, c.req.param("bookingId")),
  );
  app.use("/api/bookings/:bookingId/*", (c, next) =>
    authorizeBooking(c, next, c.req.param("bookingId")),
  );
  app.use("/api/checklist/:itemId", (c, next) =>
    authorizeChecklistItem(c, next, c.req.param("itemId")),
  );
  app.use("/api/checklist/:itemId/*", (c, next) =>
    authorizeChecklistItem(c, next, c.req.param("itemId")),
  );

  // Household-wide operational data is not part of a trip invitation.
  app.use("/api/cards/*", requireHouseholdWriter);
  app.use("/api/cards", requireHouseholdWriter);
  app.use("/api/settings/*", requireHouseholdWriter);
  app.use("/api/settings", requireHouseholdWriter);
  app.use("/api/inbound-emails/*", requireHouseholdWriter);
  app.use("/api/inbound-emails", requireHouseholdWriter);
  app.use("/api/imports/*", requireHouseholdWriter);
  app.use("/api/imports", requireHouseholdWriter);

  // /api/notifications is DELIBERATELY ABSENT from the list above. Every row
  // behind it is keyed by the authenticated user — their phone, their digest
  // time, the events they personally follow — and none of it is household
  // data, so the household write role has no question to answer about it.
  // Gating it would lock out every shared-trip account, which is a household
  // `viewer` globally and is the exact person #61 exists to serve.

  // Account-level (not household-scoped): see ACCOUNT_PREFIXES above.
  app.route("/api/households", households);
  app.route("/api/account", account);
  app.route("/api/account", accountSecurity);
  app.route("/api/admin", admin);

  app.route("/api/people", people);
  // NOT behind requireHouseholdWriter, unlike /api/settings which it sits
  // beside in the UI: reading the roster is open to every member, and inviting
  // is owner-only inside HouseholdMemberRepo. See routes/household.ts.
  app.route("/api/household", household);
  app.route("/api/trips", trips);
  app.route("/api/trip-summaries", tripSummaries);
  app.route("/api/trips", decisions);
  // Cross-household collaboration (#96): management under the trip (behind
  // authorizeTrip above), redemption at the household level.
  app.route("/api/trips", tripCollaborators);
  app.route("/api/trip-invites", tripInvites);
  app.route("/api/calendar-feeds", calendarFeeds);
  app.route("/api", itinerary);
  app.route("/api/bookings", bookings);
  app.route("/api/checklist", checklist);
  app.route("/api/cards", cards);
  app.route("/api/settings", settings);
  app.route("/api/notifications", notifications);
  // At "/api", not under /api/notifications: these two live at
  // /api/bookings/:bookingId/notification and /api/trips/:tripId/notification
  // so the authorizeBooking/authorizeTrip middleware registered above matches
  // them and the parent check cannot be skipped. Same reason routes/itinerary.ts
  // is mounted here.
  app.route("/api", notificationSubjects);
  app.route("/api/inbound-emails", inboundEmails);
  app.route("/api/imports", imports);
  // Owner-only; the gate lives in AuditRepo (requireOwner), not in a
  // middleware, so a non-HTTP caller gets the same answer.
  app.route("/api/audit", audit);
  app.route("/api/billing", billing);

  // App-native Google sign-in and invite links (#85). Not under /api: these
  // are top-level navigations, not JSON calls.
  app.route("/", authRoutes);
  app.route("/", localAuthRoutes);

  app.get("/healthz", (c) => c.text("ok"));

  return app;
}
