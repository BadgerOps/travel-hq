import { createPendingInviteTokenStore, PENDING_INVITE_TTL_MS } from "./pending-invite-token.js";

export const TRIP_INVITE_PATH = "/trip-invite";

/**
 * A trip invite waiting on sign-in (#96 review finding 9).
 *
 * TAB-SCOPED sessionStorage only: never localStorage, never a URL, never a log.
 * Short-lived (30 minutes), and cleared the moment the invite is redeemed,
 * found invalid, or abandoned.
 */
export const PENDING_TRIP_INVITE_KEY = "travelhq.pendingTripInvite";
export const PENDING_TRIP_INVITE_TTL_MS = PENDING_INVITE_TTL_MS;

const store = createPendingInviteTokenStore({
  path: TRIP_INVITE_PATH,
  storageKey: PENDING_TRIP_INVITE_KEY,
  ttlMs: PENDING_TRIP_INVITE_TTL_MS,
});

export const clearPendingTripInvite = store.clear;
export const takeTripInviteToken = store.take;
