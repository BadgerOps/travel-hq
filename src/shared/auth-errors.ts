/**
 * Coarse OIDC callback error codes passed from GET /auth/google/callback to
 * the SPA via `?auth_error=<code>`. Never includes raw provider messages,
 * email addresses, or invite tokens.
 */
export const AUTH_ERROR_CODES = [
  "invite_only",
  "invite_invalid",
  "email_mismatch",
  "email_not_authoritative",
  "subject_mismatch",
  "cancelled",
  "expired",
  "failed",
] as const;

export type AuthErrorCode = (typeof AUTH_ERROR_CODES)[number];

const AUTH_ERROR_SET: ReadonlySet<string> = new Set(AUTH_ERROR_CODES);

export function isAuthErrorCode(value: string | null | undefined): value is AuthErrorCode {
  return typeof value === "string" && AUTH_ERROR_SET.has(value);
}
