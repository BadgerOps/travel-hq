export const INVITE_PATH = "/invite";

/**
 * An account or household invite waiting on sign-in or reload. Signing in
 * (e.g. Google OIDC redirect, or switching accounts) or reloading the tab
 * leaves the page after the `#<token>` fragment has already been wiped from
 * the address bar, so without this the link would dead-end on return.
 *
 * TAB-SCOPED sessionStorage only: never localStorage (it would outlive the
 * tab and leak to every other tab), never a URL, never a log. Short-lived
 * (30 minutes), and cleared explicitly when the invite is redeemed, found
 * invalid, or abandoned.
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
 * Reads a copy-link invite token from `/invite#<token>` and immediately erases
 * it from the address bar and history. Call ONCE, before React renders: a
 * fragment is never sent in any HTTP request, so the token reaches the server
 * only in the JSON body InviteLanding posts.
 *
 * With no fragment (a reload, browser Back from Google OIDC, or an account
 * switch), the tab's pending invite, if one is still fresh, is restored.
 */
export function takeInviteToken(
  loc: Location = window.location,
  hist: History = window.history,
  storage: Storage | null = sessionStore(),
  now: number = Date.now(),
): string | null {
  if (loc.pathname !== INVITE_PATH) return null;
  const raw = loc.hash.startsWith("#") ? loc.hash.slice(1) : "";
  hist.replaceState(hist.state, "", INVITE_PATH);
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
