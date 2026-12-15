import { isAuthErrorCode, type AuthErrorCode } from "../../shared/auth-errors.js";

export type { AuthErrorCode };

export const AUTH_ERROR_PARAM = "auth_error";
export const CONTACT_EMAIL = "hello@thetravelhq.app";

export type AuthErrorCopy = {
  title: string;
  body: string;
  showDemoLink?: boolean;
  showContactEmail?: boolean;
};

export const AUTH_ERROR_COPY: Record<AuthErrorCode, AuthErrorCopy> = {
  invite_only: {
    title: "Invite only",
    body: "Travel HQ is currently in invite-only early access. Ask a household owner for an invite link, or sign in with an existing account.",
    showDemoLink: true,
    showContactEmail: true,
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
    body: "Google can't confirm that this account still owns its email address. Use a Gmail or Google Workspace account, or sign in with email and password, a one-time email code, or a passkey instead.",
  },
  subject_mismatch: {
    title: "Account already linked",
    body: "This email address is already linked to a different Google account. Sign in with that account, or use email and password or a passkey.",
  },
  cancelled: {
    title: "Sign-in cancelled",
    body: "Google did not complete the sign-in. Try again, or choose another sign-in method below.",
  },
  expired: {
    title: "Sign-in expired",
    body: "That sign-in attempt expired or did not start in this browser. Try signing in again.",
  },
  failed: {
    title: "Sign-in failed",
    body: "Google sign-in could not be verified. Make sure your Google account's email is verified, then try again.",
  },
};

/** Pure read of `?auth_error=<code>` from the current URL (StrictMode-safe). */
export function readAuthError(
  loc: Pick<Location, "search"> = window.location,
): AuthErrorCode | null {
  const raw = new URLSearchParams(loc.search).get(AUTH_ERROR_PARAM);
  return isAuthErrorCode(raw) ? raw : null;
}

/**
 * Removes `auth_error` from the address bar via `history.replaceState` while
 * preserving the pathname, any other query parameters, and any hash.
 */
export function stripAuthError(
  loc: Pick<Location, "pathname" | "search" | "hash"> = window.location,
  hist: Pick<History, "state" | "replaceState"> = window.history,
): void {
  const params = new URLSearchParams(loc.search);
  if (!params.has(AUTH_ERROR_PARAM)) return;
  params.delete(AUTH_ERROR_PARAM);
  const nextSearch = params.toString();
  const nextUrl = `${loc.pathname}${nextSearch ? `?${nextSearch}` : ""}${loc.hash}`;
  hist.replaceState(hist.state, "", nextUrl);
}
