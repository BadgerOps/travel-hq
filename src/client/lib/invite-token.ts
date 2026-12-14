export const INVITE_PATH = "/invite";

/**
 * A household invite token held in tab-scoped sessionStorage across OAuth
 * redirects. When Google sign-in fails (e.g. wrong Google account selected)
 * and redirects back to `/invite?auth_error=...`, the `#<token>` fragment has
 * already been wiped from the address bar; keeping a short-lived copy in
 * sessionStorage lets the user retry Google or switch to email/passkey in the
 * same tab without reopening the invite link.
 *
 * TAB-SCOPED sessionStorage only: never localStorage (which outlives the tab
 * and leaks across tabs), never query parameters, never cookies, never logs.
 * Cleared on redemption, `invite_invalid`, or navigating back to standard
 * sign-in.
 */
export const PENDING_INVITE_KEY = "travelhq.pendingInvite";
export const PENDING_INVITE_TTL_MS = 30 * 60 * 1000;

function sessionStore(): Storage | null {
  try {
    return typeof window === "undefined" ? null : window.sessionStorage;
  } catch {
    return null;
  }
}

function rememberPendingInvite(token: string, storage: Storage | null, now: number): void {
  try {
    storage?.setItem(
      PENDING_INVITE_KEY,
      JSON.stringify({ token, expiresAt: now + PENDING_INVITE_TTL_MS }),
    );
  } catch {
    // Storage full or disabled: the invite still works in this page load.
  }
}

function pendingInvite(storage: Storage | null, now: number): string | null {
  try {
    const raw = storage?.getItem(PENDING_INVITE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as { token?: unknown; expiresAt?: unknown };
    if (
      typeof parsed.token === "string" &&
      parsed.token.length > 0 &&
      typeof parsed.expiresAt === "number" &&
      parsed.expiresAt > now
    ) {
      return parsed.token;
    }
  } catch {
    // Unreadable: treat as absent, and drop it below.
  }
  clearPendingInvite(storage);
  return null;
}

export function clearPendingInvite(storage: Storage | null = sessionStore()): void {
  try {
    storage?.removeItem(PENDING_INVITE_KEY);
  } catch {
    // Nothing to clear.
  }
}

/**
 * Reads a copy-link invite token from `/invite#<token>`, saves it in
 * tab-scoped `sessionStorage` with a 30-minute expiry, and immediately erases
 * the fragment from the address bar and history. Call ONCE, before React
 * renders: a fragment is never sent in any HTTP request, so the token reaches
 * the server only in the JSON body InviteLanding posts.
 *
 * Preserves any query string (such as `?auth_error=...`) so `InviteLanding`
 * can read and strip it on mount. With no fragment (e.g. returning from an
 * OIDC error redirect), falls back to the tab's pending invite if still fresh.
 */
export function takeInviteToken(
  loc: Pick<Location, "pathname" | "hash"> & { search?: string } = window.location,
  hist: History = window.history,
  storage: Storage | null = sessionStore(),
  now: number = Date.now(),
): string | null {
  if (loc.pathname !== INVITE_PATH) return null;
  const raw = loc.hash.startsWith("#") ? loc.hash.slice(1) : "";
  const search = loc.search ?? "";
  hist.replaceState(hist.state, "", `${INVITE_PATH}${search}`);
  if (raw === "") return pendingInvite(storage, now);
  let token: string;
  try {
    token = decodeURIComponent(raw);
  } catch {
    return null;
  }
  if (token === "") return null;
  rememberPendingInvite(token, storage, now);
  return token;
}
