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
 * and history (preserving any query string), and keeps a short-lived copy in
 * `sessionStorage` so OAuth redirects, reloads, and account switches in the
 * same tab can recover the token without reopening the link.
 *
 * TAB-SCOPED `sessionStorage` only: never `localStorage`, never URLs, never
 * cookies, never logs.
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
