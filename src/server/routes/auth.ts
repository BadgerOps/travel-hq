import { Hono } from "hono";
import type { Context } from "hono";
import type { AppEnv } from "../index.js";
import { SessionStore, SESSION_TTL_MS } from "../repos/session.js";
import {
  OIDC_STATE_COOKIE,
  SESSION_COOKIE,
  clearCookie,
  readCookie,
  setCookie,
} from "../oidc/cookies.js";
import { appOrigin, appSessionsEnabled, googleEnabled } from "../oidc/config.js";
import { passesCsrfCheck } from "../oidc/csrf.js";
import { isJsonAction } from "./request.js";
import {
  OIDC_STATE_TTL_SECONDS,
  OidcError,
  authorizationUrl,
  exchangeCode,
  newOidcState,
  readState,
  signState,
  stateMatches,
  stateSigningKey,
  verifyIdToken,
} from "../oidc/google.js";
import { signInWithGoogle } from "../oidc/sign-in.js";
import { sha256Hex } from "../oidc/tokens.js";
import type { OidcState } from "../oidc/google.js";
import type { AuthErrorCode } from "../../shared/auth-errors.js";
import { safeNextPath } from "../../shared/safe-next-path.js";

/**
 * App-native Google sign-in (#85). Mounted at the app root (not under /api)
 * because these are browser NAVIGATIONS -- redirects to and from Google --
 * not JSON calls. wrangler.toml's run_worker_first lists /auth/* so the SPA
 * fallback never swallows them, and public/sw.js lets them straight through
 * to the network. Copy-link invites are `/invite#<token>`: the SPA serves
 * /invite, and the token never appears in any URL a server sees.
 *
 * Every route 404s when GOOGLE_CLIENT_ID is unset: a Cloudflare Access
 * deployment has no app-native sign-in surface at all.
 */
export const authRoutes = new Hono<AppEnv>();

function escapeHtml(text: string): string {
  return text.replace(/[&<>"']/g, (ch) => `&#${ch.charCodeAt(0)};`);
}

/** Minimal 400 response when a caller puts a raw ?invite= token on GET /auth/google/start. */
function invalidStartPage(c: Context<AppEnv>, title: string, body: string): Response {
  c.header("Set-Cookie", clearCookie(OIDC_STATE_COOKIE), { append: true });
  return c.html(
    `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">` +
      `<title>${escapeHtml(title)} · Travel HQ</title>` +
      `<style>body{font-family:system-ui,sans-serif;max-width:32rem;margin:4rem auto;padding:0 1rem;line-height:1.5}a{color:inherit}</style>` +
      `</head><body><h1>${escapeHtml(title)}</h1><p>${escapeHtml(body)}</p>` +
      `<p><a href="/">Back to Travel HQ</a></p></body></html>`,
    400,
  );
}

const utf8Encoder = new TextEncoder();

/**
 * Percent-encodes non-ASCII characters as UTF-8 so HTTP `Location` headers
 * only contain ASCII ByteString values without double-encoding existing `%XX`
 * sequences or throwing on lone surrogates.
 */
function encodeRedirectLocation(path: string): string {
  return path.replace(/[^\u0020-\u007e]+/g, (segment) =>
    Array.from(
      utf8Encoder.encode(segment),
      (byte) => `%${byte.toString(16).toUpperCase().padStart(2, "0")}`,
    ).join(""),
  );
}

function appendAuthErrorParam(base: string, code: AuthErrorCode): string {
  const hashIdx = base.indexOf("#");
  const withoutHash = hashIdx === -1 ? base : base.slice(0, hashIdx);
  const hash = hashIdx === -1 ? "" : base.slice(hashIdx);
  const sep =
    withoutHash.endsWith("?") || withoutHash.endsWith("&")
      ? ""
      : withoutHash.includes("?")
        ? "&"
        : "?";
  const candidate = `${withoutHash}${sep}auth_error=${code}${hash}`;
  return safeNextPath(candidate) === candidate ? candidate : `/?auth_error=${code}`;
}

/**
 * Clears the OIDC state cookie and redirects back to the React SPA with a
 * coarse `auth_error` query parameter. When the verified state cookie carried
 * an `inviteHash`, returns to `/invite`; otherwise returns to
 * `safeNextPath(state?.next)`.
 */
function redirectAuthError(
  c: Context<AppEnv>,
  code: AuthErrorCode,
  state?: Pick<OidcState, "inviteHash" | "next">,
): Response {
  c.header("Set-Cookie", clearCookie(OIDC_STATE_COOKIE), { append: true });
  const base = state?.inviteHash ? "/invite" : safeNextPath(state?.next);
  return c.redirect(encodeRedirectLocation(appendAuthErrorParam(base, code)), 302);
}

function requireGoogle(c: Context<AppEnv>): { clientId: string; clientSecret: string } | null {
  if (!googleEnabled(c.env)) return null;
  const clientSecret = c.env.GOOGLE_CLIENT_SECRET;
  if (!clientSecret) throw new Error("GOOGLE_CLIENT_SECRET must be set when GOOGLE_CLIENT_ID is");
  return { clientId: c.env.GOOGLE_CLIENT_ID!.trim(), clientSecret };
}

function redirectUri(c: Context<AppEnv>): string {
  return `${appOrigin(c.env, c.req.raw)}/auth/google/callback`;
}

/**
 * Begins a sign-in and returns where to send the browser. Shared by both
 * entry points below; `invite` only ever arrives via the JSON POST.
 */
async function beginSignIn(
  c: Context<AppEnv>,
  google: { clientId: string; clientSecret: string },
  opts: { invite?: string; next?: unknown },
): Promise<string> {
  const state = newOidcState({
    ...(opts.invite ? { inviteHash: await sha256Hex(opts.invite) } : {}),
    next: safeNextPath(typeof opts.next === "string" ? opts.next : null),
  });
  const cookie = await signState(state, await stateSigningKey(google.clientSecret));
  c.header("Set-Cookie", setCookie(OIDC_STATE_COOKIE, cookie, OIDC_STATE_TTL_SECONDS));
  return authorizationUrl({ clientId: google.clientId, redirectUri: redirectUri(c), state });
}

/**
 * Plain sign-in, as a navigation (the signed-out screen links here). It
 * REFUSES an `invite` query parameter rather than honouring it: a token in a
 * URL is recorded by Cloudflare's own invocation logs, browser history and
 * any proxy, whatever this Worker logs. Invite tokens only travel in the
 * fragment of the copy link and in the JSON body of the POST below.
 */
authRoutes.get("/auth/google/start", async (c) => {
  const google = requireGoogle(c);
  if (!google) return c.notFound();
  if (c.req.query("invite") !== undefined) {
    return invalidStartPage(
      c,
      "Open the invite link itself",
      "Invite links must be opened exactly as they were sent, so Travel HQ can read the invite without putting it in a web address. Open the link again, or ask for a new one.",
    );
  }
  return c.redirect(await beginSignIn(c, google, { next: c.req.query("next") }), 302);
});

/**
 * Invite sign-in. The SPA's /invite page reads the token from the link's
 * #fragment (never sent over HTTP), then posts it here as JSON. Origin-checked
 * and JSON-only, so another site cannot plant an invite into someone's
 * sign-in. Only the token's SHA-256 goes into the signed, HttpOnly state
 * cookie (signed is not encrypted); the response tells the page where Google is.
 */
authRoutes.post("/auth/google/start", async (c) => {
  const google = requireGoogle(c);
  if (!google) return c.notFound();
  if (!passesCsrfCheck(c.req.raw, appOrigin(c.env, c.req.raw))) {
    return c.json({ error: "Cross-site request refused" }, 403);
  }
  if (!isJsonAction(c.req.raw))
    return c.json({ error: "This endpoint requires application/json" }, 415);
  let body: unknown;
  try {
    body = await c.req.json();
  } catch {
    return c.json({ error: "Invalid JSON" }, 400);
  }
  const { invite, next } = (body ?? {}) as { invite?: unknown; next?: unknown };
  if (
    invite !== undefined &&
    (typeof invite !== "string" || invite.length === 0 || invite.length > 256)
  ) {
    return c.json({ error: "Invalid invite" }, 400);
  }
  return c.json({ url: await beginSignIn(c, google, { ...(invite ? { invite } : {}), next }) });
});

authRoutes.get("/auth/google/callback", async (c) => {
  const google = requireGoogle(c);
  if (!google) return c.notFound();

  let state: Awaited<ReturnType<typeof readState>>;
  try {
    state = await readState(
      readCookie(c.req.raw, OIDC_STATE_COOKIE),
      await stateSigningKey(google.clientSecret),
    );
  } catch {
    return redirectAuthError(c, "expired");
  }
  if (c.req.query("error")) {
    return redirectAuthError(c, "cancelled", state);
  }
  if (!stateMatches(state.state, c.req.query("state"))) {
    return redirectAuthError(c, "expired", state);
  }
  const code = c.req.query("code");
  if (!code) return redirectAuthError(c, "failed", state);

  const deps = c.get("googleDeps");
  let identity: Awaited<ReturnType<typeof verifyIdToken>>;
  try {
    const idToken = await exchangeCode(
      {
        clientId: google.clientId,
        clientSecret: google.clientSecret,
        code,
        verifier: state.verifier,
        redirectUri: redirectUri(c),
      },
      deps,
    );
    identity = await verifyIdToken(
      idToken,
      { clientId: google.clientId, nonce: state.nonce },
      deps,
    );
  } catch (err) {
    if (err instanceof OidcError) {
      c.get("logger").info("oidc_rejected", { errorClass: "OidcError" });
      return redirectAuthError(c, "failed", state);
    }
    throw err;
  }

  const result = await signInWithGoogle({
    db: c.get("db"),
    ring: c.get("ring"),
    env: c.env,
    google: identity,
    ...(state.inviteHash ? { inviteTokenHash: state.inviteHash } : {}),
  });
  if (!result.ok) {
    c.get("logger").info("sign_in_refused", { reason: result.reason });
    return redirectAuthError(c, result.reason, state);
  }

  const session = await new SessionStore(c.get("db")).create(
    result.userId,
    result.activeHouseholdId,
    new Date(),
    {
      method: "google",
      userAgent: c.req.header("user-agent") ?? null,
    },
  );
  c.header("Set-Cookie", clearCookie(OIDC_STATE_COOKIE), { append: true });
  c.header("Set-Cookie", setCookie(SESSION_COOKIE, session.token, SESSION_TTL_MS / 1000), {
    append: true,
  });
  return c.redirect(encodeRedirectLocation(safeNextPath(state.next)), 302);
});

/**
 * POST only, and origin-checked: a logout reachable by GET (or by a
 * cross-site form) lets any page sign the user out at will.
 */
authRoutes.post("/auth/logout", async (c) => {
  if (!appSessionsEnabled(c.env)) return c.notFound();
  if (!passesCsrfCheck(c.req.raw, appOrigin(c.env, c.req.raw))) {
    return c.json({ error: "Cross-site request refused" }, 403);
  }
  const token = readCookie(c.req.raw, SESSION_COOKIE);
  if (token) await new SessionStore(c.get("db")).revoke(token);
  c.header("Set-Cookie", clearCookie(SESSION_COOKIE));
  return c.body(null, 204);
});
