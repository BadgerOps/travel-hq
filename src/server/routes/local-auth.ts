import { Hono } from "hono";
import type { Context } from "hono";
import { z } from "zod";
import type { AppEnv } from "../index.js";
import { AccountStore, normalizeDisplayName, MAX_DISPLAY_NAME_CHARS } from "../repos/account.js";
import { EmailChallengeStore, MAX_CODES_PER_HOUR } from "../repos/email-challenge.js";
import type { ChallengePurpose } from "../repos/email-challenge.js";
import { SessionStore, SESSION_TTL_MS } from "../repos/session.js";
import type { SessionMethod } from "../repos/session.js";
import { SESSION_COOKIE, setCookie } from "../oidc/cookies.js";
import { appOrigin, passwordSignInEnabled, signInMethods } from "../oidc/config.js";
import { passesCsrfCheck } from "../oidc/csrf.js";
import { safeNextPath } from "../oidc/google.js";
import { admitVerifiedEmail, wouldAdmitNewAccount } from "../oidc/sign-in.js";
import type { SignInRefusal } from "../oidc/sign-in.js";
import { isPlausibleEmail, normalizeEmail, sha256Hex } from "../oidc/tokens.js";
import {
  MAX_PASSWORD_CHARS,
  PASSWORD_PROBLEM_MESSAGES,
  hashPassword,
  newVerificationCode,
  normalizeVerificationCode,
  passwordProblem,
  verifyPassword,
} from "../local-auth/password.js";
import { sendAuthEmail } from "../email/auth-emails.js";
import type { AuthEmailPayload } from "../email/auth-emails.js";
import { isJsonAction } from "./request.js";

/**
 * Local email + password sign-in (Option A), next to Google:
 *
 *   POST /auth/password/signup         { name, email, password, invite? } -> "check your email"
 *   POST /auth/password/signup/resend  { email }                          -> a fresh code
 *   POST /auth/password/signup/verify  { email, code, next? }             -> signed in
 *   POST /auth/password/login          { email, password, invite?, next? } -> signed in
 *   POST /auth/password/forgot         { email }                          -> "check your email"
 *   POST /auth/password/reset          { email, code, password, next? }   -> signed in
 *   GET  /auth/methods                                                    -> { google, password }
 *
 * Every route is a same-origin JSON POST (origin-checked, application/json
 * only), and 404s when PASSWORD_SIGN_IN is off. Sign-up and "forgot" answer
 * identically whether or not the address has an account; what differs is the
 * EMAIL that arrives (see email/auth-emails.ts). Sign-in answers one message
 * for an unknown address, a Google-only account and a wrong password.
 */
export const localAuthRoutes = new Hono<AppEnv>();

const HOUR_MS = 60 * 60 * 1000;
const email = z.string().trim().min(3).max(320);
const password = z.string().min(1).max(MAX_PASSWORD_CHARS);
const next = z.string().max(2048).optional();
const invite = z.string().min(1).max(256).optional();

const signupSchema = z
  .object({ name: z.string().max(MAX_DISPLAY_NAME_CHARS).optional(), email, password, invite, next })
  .strict();
const emailOnlySchema = z.object({ email }).strict();
const verifySchema = z.object({ email, code: z.string().max(20), next }).strict();
const loginSchema = z.object({ email, password, invite, next }).strict();
const resetSchema = z.object({ email, code: z.string().max(20), password, next }).strict();

const REFUSAL_MESSAGES: Record<SignInRefusal, string> = {
  invite_only:
    "This Travel HQ is invite-only. Ask a household owner to invite this email address, then open the link in their invite email.",
  invite_invalid: "This invite link has expired, been revoked, or already been used. Ask whoever sent it for a new one.",
  email_mismatch: "This invite was sent to a different email address. Use the address the invite was sent to.",
  email_not_authoritative: "This email address can't be confirmed.",
  subject_mismatch: "This email address is linked to a different account.",
};

const WRONG_CREDENTIALS = "Email or password is incorrect.";
const INVALID_CODE = "That code is incorrect or has expired. Check the newest email, or request a new code.";
const TOO_MANY_ATTEMPTS = "Too many incorrect codes. Request a new code and try again.";

type Guarded = { ok: true; body: unknown } | { ok: false; res: Response };

/** The shared gate: feature on, same origin, JSON. */
async function guard(c: Context<AppEnv>): Promise<Guarded> {
  if (!passwordSignInEnabled(c.env)) return { ok: false, res: c.notFound() as Response };
  if (!passesCsrfCheck(c.req.raw, appOrigin(c.env, c.req.raw))) {
    return { ok: false, res: c.json({ error: "Cross-site request refused" }, 403) };
  }
  if (!isJsonAction(c.req.raw)) {
    return { ok: false, res: c.json({ error: "This endpoint requires application/json" }, 415) };
  }
  try {
    return { ok: true, body: await c.req.json() };
  } catch {
    return { ok: false, res: c.json({ error: "Invalid JSON body" }, 400) };
  }
}

function invalid(c: Context<AppEnv>, error: z.ZodError) {
  return c.json({ error: "Invalid request", details: error.issues }, 400);
}

/**
 * Runs `work` after the response when the runtime allows it, so how long a
 * request takes says nothing about whether an email was sent. Tests (no
 * execution context) simply await it.
 */
async function inBackground(c: Context<AppEnv>, work: Promise<unknown>): Promise<void> {
  let ctx: ExecutionContext | undefined;
  try {
    ctx = c.executionCtx as ExecutionContext;
  } catch {
    ctx = undefined;
  }
  if (ctx) ctx.waitUntil(work);
  else await work;
}

async function startSession(
  c: Context<AppEnv>,
  userId: string,
  activeHouseholdId: string | null,
  method: SessionMethod,
  nextPath: string | undefined,
): Promise<Response> {
  const session = await new SessionStore(c.get("db")).create(userId, activeHouseholdId, new Date(), {
    method,
    userAgent: c.req.header("user-agent") ?? null,
  });
  c.header("Set-Cookie", setCookie(SESSION_COOKIE, session.token, SESSION_TTL_MS / 1000), { append: true });
  return c.json({ ok: true, next: safeNextPath(nextPath ?? null) });
}

async function checkPassword(c: Context<AppEnv>, candidate: string): Promise<Response | null> {
  const problem = await passwordProblem(candidate, c.env, c.get("breachFetch"));
  return problem ? c.json({ error: PASSWORD_PROBLEM_MESSAGES[problem], code: `password_${problem}` }, 400) : null;
}

function appUrl(c: Context<AppEnv>): string {
  return appOrigin(c.env, c.req.raw);
}

/**
 * Issues a challenge (counted against the send limit whether or not its code
 * is mailed) and returns the code. The caller decides which email to send.
 */
async function issueChallenge(
  c: Context<AppEnv>,
  purpose: ChallengePurpose,
  address: string,
  extra: { displayName?: string | null; passwordHash?: string | null; inviteTokenHash?: string | null } = {},
): Promise<{ code: string } | { limited: Response }> {
  const challenges = new EmailChallengeStore(c.get("db"));
  const now = new Date();
  if ((await challenges.countSince(address, purpose, new Date(now.getTime() - HOUR_MS))) >= MAX_CODES_PER_HOUR) {
    return {
      limited: c.json({ error: "Too many emails requested for this address. Wait an hour and try again.", code: "rate_limited" }, 429),
    };
  }
  const code = newVerificationCode();
  await challenges.issue({ email: address, purpose, code, ...extra }, now);
  return { code };
}

/**
 * Which sign-in methods this deployment offers, for pages that render before
 * any API call has answered 401 (the /invite page). Deployment-level and
 * non-sensitive, like the 401 body that carries the same thing.
 */
localAuthRoutes.get("/auth/methods", (c) => c.json(signInMethods(c.env)));

// ------------------------------------------------------------------ sign-up

localAuthRoutes.post("/auth/password/signup", async (c) => {
  const g = await guard(c);
  if (!g.ok) return g.res;
  const input = signupSchema.safeParse(g.body);
  if (!input.success) return invalid(c, input.error);
  const address = normalizeEmail(input.data.email);
  if (!isPlausibleEmail(address)) return c.json({ error: "Enter a valid email address." }, 400);
  const rejected = await checkPassword(c, input.data.password);
  if (rejected) return rejected;

  const db = c.get("db");
  const inviteTokenHash = input.data.invite ? await sha256Hex(input.data.invite) : null;
  const existing = await new AccountStore(db).credentialsByEmail(address);
  // Hashed BEFORE it is stored on the challenge: a pending sign-up never
  // holds a usable password, only what the account will be created with.
  const passwordHash = existing?.passwordHash ? null : await hashPassword(input.data.password);
  const issued = await issueChallenge(c, "signup", address, {
    displayName: normalizeDisplayName(input.data.name),
    passwordHash,
    inviteTokenHash,
  });
  if ("limited" in issued) return issued.limited;

  let payload: AuthEmailPayload;
  if (existing?.passwordHash) {
    payload = { kind: "already_registered", to: address, appUrl: appUrl(c) };
  } else if (existing) {
    payload = { kind: "add_password_code", to: address, code: issued.code, appUrl: appUrl(c) };
  } else if (await wouldAdmitNewAccount({ db, env: c.env, email: address, ...(inviteTokenHash ? { inviteTokenHash } : {}) })) {
    payload = { kind: "signup_code", to: address, code: issued.code, appUrl: appUrl(c) };
  } else {
    payload = { kind: "invite_required", to: address, appUrl: appUrl(c) };
  }
  await inBackground(c, sendAuthEmail(c.env, payload));
  return c.json({ ok: true, email: address });
});

localAuthRoutes.post("/auth/password/signup/resend", async (c) => {
  const g = await guard(c);
  if (!g.ok) return g.res;
  const input = emailOnlySchema.safeParse(g.body);
  if (!input.success) return invalid(c, input.error);
  const address = normalizeEmail(input.data.email);
  const db = c.get("db");
  const pending = await new EmailChallengeStore(db).latestOpen(address, "signup");
  // Nothing pending (never started, expired, or already used): answer the
  // same as success -- the sign-up form starts over in that case anyway.
  if (!pending || !pending.passwordHash) return c.json({ ok: true, email: address });
  const issued = await issueChallenge(c, "signup", address, {
    displayName: pending.displayName,
    passwordHash: pending.passwordHash,
    inviteTokenHash: pending.inviteTokenHash,
  });
  if ("limited" in issued) return issued.limited;
  const existing = await new AccountStore(db).credentialsByEmail(address);
  const kind = existing ? "add_password_code" : "signup_code";
  await inBackground(c, sendAuthEmail(c.env, { kind, to: address, code: issued.code, appUrl: appUrl(c) }));
  return c.json({ ok: true, email: address });
});

localAuthRoutes.post("/auth/password/signup/verify", async (c) => {
  const g = await guard(c);
  if (!g.ok) return g.res;
  const input = verifySchema.safeParse(g.body);
  if (!input.success) return invalid(c, input.error);
  const address = normalizeEmail(input.data.email);
  const code = normalizeVerificationCode(input.data.code);
  if (!code) return c.json({ error: INVALID_CODE, code: "invalid_code" }, 400);

  const db = c.get("db");
  const checked = await new EmailChallengeStore(db).check(address, "signup", code);
  if (!checked.ok) {
    return checked.reason === "too_many_attempts"
      ? c.json({ error: TOO_MANY_ATTEMPTS, code: "too_many_attempts" }, 429)
      : c.json({ error: INVALID_CODE, code: "invalid_code" }, 400);
  }
  const challenge = checked.challenge;
  if (!challenge.passwordHash) return c.json({ error: INVALID_CODE, code: "invalid_code" }, 400);

  const accounts = new AccountStore(db);
  const existing = await accounts.credentialsByEmail(address);
  if (existing) {
    // The code proved the mailbox: the same authority as "forgot password",
    // so a Google-only account may add a password this way -- but an account
    // that already HAS one is never silently given another.
    if (existing.passwordHash) {
      return c.json({ error: "This email already has an account. Sign in, or reset your password.", code: "account_exists" }, 409);
    }
  }
  const user = existing ? await accounts.findById(existing.id) : undefined;
  const result = await admitVerifiedEmail({
    db,
    ring: c.get("ring"),
    env: c.env,
    email: address,
    emailAuthoritative: true,
    user,
    newUser: { email: address, authSubject: null, displayName: challenge.displayName, passwordHash: challenge.passwordHash },
    ...(challenge.inviteTokenHash ? { inviteTokenHash: challenge.inviteTokenHash } : {}),
  });
  if (!result.ok) {
    c.get("logger").info("sign_in_refused", { reason: result.reason, method: "password" });
    return c.json({ error: REFUSAL_MESSAGES[result.reason], code: result.reason }, 403);
  }
  // Only once admitted: a refused attempt leaves an existing account as it was.
  if (existing) await accounts.setPasswordHash(existing.id, challenge.passwordHash);
  return startSession(c, result.userId, result.activeHouseholdId, "password", input.data.next);
});

// ------------------------------------------------------------------ sign-in

localAuthRoutes.post("/auth/password/login", async (c) => {
  const g = await guard(c);
  if (!g.ok) return g.res;
  const input = loginSchema.safeParse(g.body);
  if (!input.success) return invalid(c, input.error);
  const address = normalizeEmail(input.data.email);
  const db = c.get("db");
  const accounts = new AccountStore(db);
  const creds = await accounts.credentialsByEmail(address);
  const now = new Date();

  if (creds?.loginLockedUntil && creds.loginLockedUntil > now.toISOString()) {
    return c.json(
      { error: "Too many incorrect passwords. Wait 15 minutes, or reset your password.", code: "locked" },
      429,
    );
  }
  // Always runs the KDF, so an unknown address and a wrong password take
  // the same time.
  const matches = await verifyPassword(input.data.password, creds?.passwordHash ?? null);
  if (!creds || !matches) {
    if (creds?.passwordHash) await accounts.recordFailedLogin(creds.id, now);
    return c.json({ error: WRONG_CREDENTIALS, code: "wrong_credentials" }, 401);
  }
  await accounts.clearFailedLogins(creds.id);

  const user = await accounts.findById(creds.id);
  const result = await admitVerifiedEmail({
    db,
    ring: c.get("ring"),
    env: c.env,
    email: creds.email,
    emailAuthoritative: true,
    user,
    newUser: { email: creds.email, authSubject: null, displayName: null },
    ...(input.data.invite ? { inviteTokenHash: await sha256Hex(input.data.invite) } : {}),
  });
  if (!result.ok) {
    c.get("logger").info("sign_in_refused", { reason: result.reason, method: "password" });
    return c.json({ error: REFUSAL_MESSAGES[result.reason], code: result.reason }, 403);
  }
  return startSession(c, result.userId, result.activeHouseholdId, "password", input.data.next);
});

// ------------------------------------------------------------------- reset

localAuthRoutes.post("/auth/password/forgot", async (c) => {
  const g = await guard(c);
  if (!g.ok) return g.res;
  const input = emailOnlySchema.safeParse(g.body);
  if (!input.success) return invalid(c, input.error);
  const address = normalizeEmail(input.data.email);
  const issued = await issueChallenge(c, "reset", address);
  if ("limited" in issued) return issued.limited;
  const existing = await new AccountStore(c.get("db")).credentialsByEmail(address);
  if (existing) {
    await inBackground(c, sendAuthEmail(c.env, { kind: "reset_code", to: address, code: issued.code, appUrl: appUrl(c) }));
  }
  return c.json({ ok: true, email: address });
});

localAuthRoutes.post("/auth/password/reset", async (c) => {
  const g = await guard(c);
  if (!g.ok) return g.res;
  const input = resetSchema.safeParse(g.body);
  if (!input.success) return invalid(c, input.error);
  const address = normalizeEmail(input.data.email);
  const code = normalizeVerificationCode(input.data.code);
  if (!code) return c.json({ error: INVALID_CODE, code: "invalid_code" }, 400);
  const rejected = await checkPassword(c, input.data.password);
  if (rejected) return rejected;

  const db = c.get("db");
  const checked = await new EmailChallengeStore(db).check(address, "reset", code);
  if (!checked.ok) {
    return checked.reason === "too_many_attempts"
      ? c.json({ error: TOO_MANY_ATTEMPTS, code: "too_many_attempts" }, 429)
      : c.json({ error: INVALID_CODE, code: "invalid_code" }, 400);
  }
  const accounts = new AccountStore(db);
  const user = await accounts.findByEmail(address);
  if (!user) return c.json({ error: INVALID_CODE, code: "invalid_code" }, 400);
  await accounts.setPasswordHash(user.id, await hashPassword(input.data.password));
  // A reset is what someone does when they think their password leaked:
  // every existing session goes, then this browser gets a fresh one.
  await new SessionStore(db).revokeAllForUser(user.id);
  const memberships = await accounts.memberships(user.id);
  return startSession(c, user.id, memberships[0]?.id ?? null, "password", input.data.next);
});
