/**
 * Default lifetime (30 minutes) for a pending invite token stored in
 * tab-scoped `sessionStorage`.
 */
export const PENDING_INVITE_TTL_MS = 30 * 60 * 1000;

export type PendingInviteLocation = Pick<Location, "pathname" | "hash"> & {
  search?: string;
};

export interface PendingInviteTokenStoreOptions {
  path: string;
  storageKey: string;
  ttlMs?: number;
}

export interface PendingInviteTokenStore {
  clear: (storage?: Storage | null) => void;
  take: (
    loc?: PendingInviteLocation,
    hist?: History,
    storage?: Storage | null,
    now?: number,
  ) => string | null;
}

function sessionStore(): Storage | null {
  try {
    return typeof window === "undefined" ? null : window.sessionStorage;
  } catch {
    return null;
  }
}

/**
 * Creates a tab-scoped pending invite token store that reads a `#<token>`
 * fragment from `path`, immediately erases the fragment from the address bar
 * and history (preserving any query string such as `?auth_error=...`), and
 * keeps a short-lived copy in `sessionStorage`. Signing in or retrying auth
 * leaves or reloads the page (Google OAuth redirects, Cloudflare Access
 * reloads, clicking Back, or switching accounts) after the `#fragment` has
 * already been wiped from the address bar, so without this the invite link
 * would silently do nothing unless reopened.
 *
 * TAB-SCOPED `sessionStorage` only: never `localStorage` (it would outlive
 * the tab and leak to every other tab), never URLs or query parameters (the
 * sign-in `next=` carries just `path`, e.g. `/invite` or `/trip-invite`),
 * never cookies, never logs. Short-lived (30 minutes by default), and cleared
 * explicitly when the invite is redeemed, found invalid, or abandoned.
 */
export function createPendingInviteTokenStore({
  path,
  storageKey,
  ttlMs = PENDING_INVITE_TTL_MS,
}: PendingInviteTokenStoreOptions): PendingInviteTokenStore {
  function clear(storage: Storage | null = sessionStore()): void {
    try {
      storage?.removeItem(storageKey);
    } catch {
      // Nothing to clear.
    }
  }

  function remember(token: string, storage: Storage | null, now: number): void {
    try {
      storage?.setItem(storageKey, JSON.stringify({ token, expiresAt: now + ttlMs }));
    } catch {
      // Storage full or disabled: the invite still works in this page load.
    }
  }

  function readPending(storage: Storage | null, now: number): string | null {
    try {
      const raw = storage?.getItem(storageKey);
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
    clear(storage);
    return null;
  }

  function take(
    loc: PendingInviteLocation = window.location,
    hist: History = window.history,
    storage: Storage | null = sessionStore(),
    now: number = Date.now(),
  ): string | null {
    if (loc.pathname !== path) return null;
    const raw = loc.hash.startsWith("#") ? loc.hash.slice(1) : "";
    const search = loc.search ?? "";
    hist.replaceState(hist.state, "", `${path}${search}`);
    if (raw === "") return readPending(storage, now);
    let token: string;
    try {
      token = decodeURIComponent(raw);
    } catch {
      return null;
    }
    if (token === "") return null;
    remember(token, storage, now);
    return token;
  }

  return { clear, take };
}
