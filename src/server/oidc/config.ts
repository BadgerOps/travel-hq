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
  /** Managed email ingest domain (e.g. in.thetravelhq.app) for auto-provisioning new households. */
  INGEST_DOMAIN?: string;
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
 * The origin cookies, redirects and the CSRF check are anchored to.
 * APP_ORIGIN wins when set (behind a proxy the request URL may not be the
 * public one); otherwise the request's own origin.
 */
export function appOrigin(env: AuthConfigEnv, req: Request): string {
  const configured = env.APP_ORIGIN?.trim();
  if (configured) return new URL(configured).origin;
  return new URL(req.url).origin;
}
