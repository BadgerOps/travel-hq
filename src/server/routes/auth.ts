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
  safeNextPath,
  signState,
  stateMatches,
  stateSigningKey,
  verifyIdToken,
} from "../oidc/google.js";
import { signInWithGoogle } from "../oidc/sign-in.js";
import { sha256Hex } from "../oidc/tokens.js";
import type { SignInRefusal } from "../oidc/sign-in.js";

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

const INTERACTIVE_DEMO_URL = "https://thetravelhq.app/demo.html";
const CONTACT_EMAIL = "hello@thetravelhq.app";

const REFUSALS: Record<
  SignInRefusal,
  {
    title: string;
    body: string;
    extraLinks?: ReadonlyArray<{ href: string; label: string }>;
    contactGuidance?: string;
  }
> = {
  invite_only: {
    title: "Invite only",
    body: "Travel HQ is currently in invite-only early access. Ask a household owner to send you an invite link, then open it and sign in with the same Google account it was sent to.",
    extraLinks: [{ href: INTERACTIVE_DEMO_URL, label: "Try the interactive demo" }],
    contactGuidance: "Looking for early access or have questions? Email",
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
function page(
  c: Context<AppEnv>,
  status: 400 | 401 | 403 | 404,
  title: string,
  body: string,
  opts?: {
    extraLinks?: ReadonlyArray<{ href: string; label: string }>;
    contactGuidance?: string;
  },
): Response {
  c.header("Set-Cookie", clearCookie(OIDC_STATE_COOKIE), { append: true });
  const linksHtml = [
    `<a href="/auth/google/start">Try a different account</a>`,
    ...(opts?.extraLinks ?? []).map(
      (link) => `<a href="${escapeHtml(link.href)}">${escapeHtml(link.label)}</a>`,
    ),
  ].join(" &middot; ");
  const contactHtml = opts?.contactGuidance
    ? `<p>${escapeHtml(opts.contactGuidance)} <a href="mailto:${escapeHtml(CONTACT_EMAIL)}">${escapeHtml(CONTACT_EMAIL)}</a>.</p>`
    : "";
  return c.html(
    `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">` +
      `<title>${escapeHtml(title)} · Travel HQ</title>` +
      `<style>body{font-family:system-ui,sans-serif;max-width:32rem;margin:4rem auto;padding:0 1rem;line-height:1.5}a{color:inherit}</style>` +
      `</head><body><h1>${escapeHtml(title)}</h1><p>${escapeHtml(body)}</p>` +
      `<p>${linksHtml}</p>${contactHtml}</body></html>`,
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
    return page(
      c,
      400,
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
    return page(
      c,
      400,
      "Sign-in expired",
      "That sign-in attempt expired or did not start here. Start again.",
    );
  }
  if (c.req.query("error")) {
    return page(c, 401, "Sign-in cancelled", "Google did not complete the sign-in.");
  }
  if (!stateMatches(state.state, c.req.query("state"))) {
    return page(
      c,
      400,
      "Sign-in expired",
      "That sign-in attempt expired or did not start here. Start again.",
    );
  }
  const code = c.req.query("code");
  if (!code) return page(c, 400, "Sign-in failed", "Google returned no authorization code.");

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
      return page(
        c,
        401,
        "Sign-in failed",
        "Google sign-in could not be verified. Make sure your Google account's email is verified, then try again.",
      );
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
    const refusal = REFUSALS[result.reason];
    return page(c, 403, refusal.title, refusal.body, {
      ...(refusal.extraLinks ? { extraLinks: refusal.extraLinks } : {}),
      ...(refusal.contactGuidance ? { contactGuidance: refusal.contactGuidance } : {}),
    });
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
  return c.redirect(safeNextPath(state.next), 302);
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
