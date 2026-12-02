import { Hono } from "hono";
import type { Context } from "hono";
import type { AppEnv } from "../index.js";
import { SessionStore, SESSION_TTL_MS } from "../repos/session.js";
import { OIDC_STATE_COOKIE, SESSION_COOKIE, clearCookie, readCookie, setCookie } from "../oidc/cookies.js";
import { appOrigin, googleEnabled } from "../oidc/config.js";
import { passesCsrfCheck } from "../oidc/csrf.js";
import {
  OIDC_STATE_TTL_SECONDS,
  OidcError,
  authorizationUrl,
  exchangeCode,
  newOidcState,
  readState,
  safeNextPath,
  signState,
  stateMatches,
  stateSigningKey,
  verifyIdToken,
} from "../oidc/google.js";
import { signInWithGoogle } from "../oidc/sign-in.js";
import type { SignInRefusal } from "../oidc/sign-in.js";

/**
 * App-native Google sign-in (#85). Mounted at the app root (not under /api)
 * because these are browser NAVIGATIONS -- redirects to and from Google --
 * not JSON calls. wrangler.toml's run_worker_first lists /auth/* and
 * /invite/* so the SPA fallback never swallows them, and public/sw.js lets
 * them straight through to the network.
 *
 * Every route 404s when GOOGLE_CLIENT_ID is unset: a Cloudflare Access
 * deployment has no app-native sign-in surface at all.
 */
export const authRoutes = new Hono<AppEnv>();

const REFUSALS: Record<SignInRefusal, { title: string; body: string }> = {
  invite_only: {
    title: "Invite only",
    body: "Travel HQ is invite only. Ask a household owner to send you an invite link, then open it and sign in with the same Google account it was sent to.",
  },
  invite_invalid: {
    title: "Invite link no longer valid",
    body: "This invite link has expired, been revoked, or already been used. Ask whoever sent it for a new one.",
  },
  email_mismatch: {
    title: "Wrong Google account",
    body: "This invite was sent to a different email address. Sign in with the Google account the invite was addressed to.",
  },
  email_not_authoritative: {
    title: "Can't confirm this email address",
    body: "Google can't confirm that this Google account still owns its email address, so it can't be used to accept an invite or link an existing account. Use a Gmail address or a Google Workspace account for the invited address.",
  },
  subject_mismatch: {
    title: "Account already linked",
    body: "This email address is already linked to a different Google account. Sign in with that account, or ask the operator for help.",
  },
};

function escapeHtml(text: string): string {
  return text.replace(/[&<>"']/g, (ch) => `&#${ch.charCodeAt(0)};`);
}

/** A tiny self-contained page. Only fixed strings from this file are interpolated. */
function page(c: Context<AppEnv>, status: 400 | 401 | 403 | 404, title: string, body: string): Response {
  c.header("Set-Cookie", clearCookie(OIDC_STATE_COOKIE), { append: true });
  return c.html(
    `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">` +
      `<title>${escapeHtml(title)} · Travel HQ</title>` +
      `<style>body{font-family:system-ui,sans-serif;max-width:32rem;margin:4rem auto;padding:0 1rem;line-height:1.5}a{color:inherit}</style>` +
      `</head><body><h1>${escapeHtml(title)}</h1><p>${escapeHtml(body)}</p>` +
      `<p><a href="/auth/google/start">Try a different account</a></p></body></html>`,
    status,
  );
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

authRoutes.get("/auth/google/start", async (c) => {
  const google = requireGoogle(c);
  if (!google) return c.notFound();
  const invite = c.req.query("invite");
  const next = c.req.query("next");
  const state = newOidcState({
    ...(invite && invite.length <= 256 ? { invite } : {}),
    next: safeNextPath(next),
  });
  const cookie = await signState(state, await stateSigningKey(google.clientSecret));
  c.header("Set-Cookie", setCookie(OIDC_STATE_COOKIE, cookie, OIDC_STATE_TTL_SECONDS));
  return c.redirect(await authorizationUrl({ clientId: google.clientId, redirectUri: redirectUri(c), state }), 302);
});

authRoutes.get("/auth/google/callback", async (c) => {
  const google = requireGoogle(c);
  if (!google) return c.notFound();

  let state;
  try {
    state = await readState(readCookie(c.req.raw, OIDC_STATE_COOKIE), await stateSigningKey(google.clientSecret));
  } catch {
    return page(c, 400, "Sign-in expired", "That sign-in attempt expired or did not start here. Start again.");
  }
  if (c.req.query("error")) {
    return page(c, 401, "Sign-in cancelled", "Google did not complete the sign-in.");
  }
  if (!stateMatches(state.state, c.req.query("state"))) {
    return page(c, 400, "Sign-in expired", "That sign-in attempt expired or did not start here. Start again.");
  }
  const code = c.req.query("code");
  if (!code) return page(c, 400, "Sign-in failed", "Google returned no authorization code.");

  const deps = c.get("googleDeps");
  let identity;
  try {
    const idToken = await exchangeCode(
      { clientId: google.clientId, clientSecret: google.clientSecret, code, verifier: state.verifier, redirectUri: redirectUri(c) },
      deps,
    );
    identity = await verifyIdToken(idToken, { clientId: google.clientId, nonce: state.nonce }, deps);
  } catch (err) {
    if (err instanceof OidcError) {
      c.get("logger").info("oidc_rejected", { errorClass: "OidcError" });
      return page(c, 401, "Sign-in failed", "Google sign-in could not be verified. Make sure your Google account's email is verified, then try again.");
    }
    throw err;
  }

  const result = await signInWithGoogle({
    db: c.get("db"),
    ring: c.get("ring"),
    env: c.env,
    google: identity,
    ...(state.invite ? { inviteToken: state.invite } : {}),
  });
  if (!result.ok) {
    c.get("logger").info("sign_in_refused", { reason: result.reason });
    const refusal = REFUSALS[result.reason];
    return page(c, 403, refusal.title, refusal.body);
  }

  const session = await new SessionStore(c.get("db")).create(result.userId, result.activeHouseholdId);
  c.header("Set-Cookie", clearCookie(OIDC_STATE_COOKIE), { append: true });
  c.header("Set-Cookie", setCookie(SESSION_COOKIE, session.token, SESSION_TTL_MS / 1000), { append: true });
  return c.redirect(safeNextPath(state.next), 302);
});

/**
 * POST only, and origin-checked: a logout reachable by GET (or by a
 * cross-site form) lets any page sign the user out at will.
 */
authRoutes.post("/auth/logout", async (c) => {
  if (!googleEnabled(c.env)) return c.notFound();
  if (!passesCsrfCheck(c.req.raw, appOrigin(c.env, c.req.raw))) {
    return c.json({ error: "Cross-site request refused" }, 403);
  }
  const token = readCookie(c.req.raw, SESSION_COOKIE);
  if (token) await new SessionStore(c.get("db")).revoke(token);
  c.header("Set-Cookie", clearCookie(SESSION_COOKIE));
  return c.body(null, 204);
});

/**
 * The copy-link target. The token travels into the signed state cookie and
 * is only acted on after Google has verified who is holding it.
 */
authRoutes.get("/invite/:token", (c) => {
  if (!googleEnabled(c.env)) return c.notFound();
  const token = c.req.param("token");
  return c.redirect(`/auth/google/start?invite=${encodeURIComponent(token)}`, 302);
});
