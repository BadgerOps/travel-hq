import { createPendingInviteTokenStore, PENDING_INVITE_TTL_MS } from "./pending-invite-token.js";

export const INVITE_PATH = "/invite";

/**
 * An account or household invite token held in tab-scoped sessionStorage across
 * OAuth redirects, reloads, and account switches.
 *
 * TAB-SCOPED sessionStorage only: never localStorage, never query parameters,
 * never cookies, never logs. Short-lived (30 minutes), and cleared explicitly
 * when the invite is redeemed, found invalid (`invite_invalid`), or abandoned.
 */
export const PENDING_INVITE_KEY = "travelhq.pendingInvite";
export { PENDING_INVITE_TTL_MS };

const store = createPendingInviteTokenStore({
  path: INVITE_PATH,
  storageKey: PENDING_INVITE_KEY,
  ttlMs: PENDING_INVITE_TTL_MS,
});

export const clearPendingInvite = store.clear;
export const takeInviteToken = store.take;
