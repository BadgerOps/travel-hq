import { resolveFromEmail } from "../email/invites.js";
import type { OutboundEmailSender } from "../email/invites.js";
import { normalizeEmail } from "./tokens.js";

/**
 * Deployment-level auth configuration, parsed from the Worker env in one
 * place so every caller agrees on the defaults.
 */
export type SignupMode = "invite_only" | "open";

export type AuthConfigEnv = {
  GOOGLE_CLIENT_ID?: string;
  GOOGLE_CLIENT_SECRET?: string;
  SIGNUP_MODE?: string;
  INSTANCE_ADMIN_EMAILS?: string;
  /** Canonical public origin (https://trips.example.com). Optional; defaults to the request's. */
  APP_ORIGIN?: string;
  /** Managed email ingest domain (e.g. thetravelhq.app) for auto-provisioning new households. */
  INGEST_DOMAIN?: string;
  /** Native Cloudflare Email Service binding for transactional emails. */
  EMAIL?: OutboundEmailSender;
  /** Explicit sender address for transactional emails (falls back to invites@<INGEST_DOMAIN>). */
  EMAIL_FROM?: string;
  /**
   * Local email + password sign-in. "on" or unset: available wherever
   * app-native sign-in is (GOOGLE_CLIENT_ID set); "on" also enables it on a
   * deployment with no Google at all. "off": Google only.
   */
  PASSWORD_SIGN_IN?: string;
};

/**
 * `invite_only` unless the operator explicitly typed `open`. Anything else --
 * a typo, a stray capital -- fails CLOSED: an unrecognised value must never
 * be what lets strangers create households.
 */
export function signupMode(env: AuthConfigEnv): SignupMode {
  return env.SIGNUP_MODE?.trim() === "open" ? "open" : "invite_only";
}

/** Comma/whitespace separated, normalised. Empty when unset. */
export function instanceAdminEmails(env: AuthConfigEnv): ReadonlySet<string> {
  return new Set(
    (env.INSTANCE_ADMIN_EMAILS ?? "")
      .split(/[\s,]+/)
      .map(normalizeEmail)
      .filter((e) => e.length > 0),
  );
}

export function isInstanceAdmin(env: AuthConfigEnv, email: string): boolean {
  return instanceAdminEmails(env).has(normalizeEmail(email));
}

/** True when the app runs its own Google sign-in rather than sitting behind Access. */
export function googleEnabled(env: AuthConfigEnv): boolean {
  return typeof env.GOOGLE_CLIENT_ID === "string" && env.GOOGLE_CLIENT_ID.trim() !== "";
}

/**
 * Whether email + password sign-in is offered. Unset follows Google: a
 * deployment that already runs its own sessions gets it; one still behind
 * Cloudflare Access does not, unless the operator says "on".
 */
export function passwordSignInEnabled(env: AuthConfigEnv): boolean {
  const flag = env.PASSWORD_SIGN_IN?.trim().toLowerCase();
  if (flag === "off") return false;
  return flag === "on" || googleEnabled(env);
}

/** True when the app authenticates with its own D1 sessions (Google and/or password). */
export function appSessionsEnabled(env: AuthConfigEnv): boolean {
  return googleEnabled(env) || passwordSignInEnabled(env);
}

/** True when outbound transactional email can actually be sent (binding + sender address). */
export function outboundEmailConfigured(env: AuthConfigEnv): boolean {
  return Boolean(env.EMAIL && resolveFromEmail(env));
}

export type SignInMethods = {
  google: boolean;
  password: boolean;
  emailCode?: boolean;
  passkey?: boolean;
  signupMode?: SignupMode;
};

export function signInMethods(env: AuthConfigEnv): Required<SignInMethods> {
  const password = passwordSignInEnabled(env);
  const sessions = appSessionsEnabled(env);
  return {
    google: googleEnabled(env),
    password,
    emailCode: password && outboundEmailConfigured(env),
    passkey: sessions,
    signupMode: signupMode(env),
  };
}

/**
 * The origin cookies, redirects and the CSRF check are anchored to.
 * APP_ORIGIN wins when set (behind a proxy the request URL may not be the
 * public one); otherwise the request's own origin.
 */
export function appOrigin(env: AuthConfigEnv, req: Request): string {
  const configured = env.APP_ORIGIN?.trim();
  if (configured) return new URL(configured).origin;
  return new URL(req.url).origin;
}
