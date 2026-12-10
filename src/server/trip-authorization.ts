import type { Context, Next } from "hono";
import type { AppEnv } from "./index.js";
import { ForbiddenError, NotFoundError } from "./repos/base.js";
import { TripAccessRepo } from "./repos/trip-access.js";
import { CollaborativeTripRepo } from "./repos/collaborative-trip.js";
import type { HouseholdContext } from "./repos/base.js";

/**
 * The repository context for the trip a request addresses (#96).
 *
 * For the trip household's own members (and its individual trip guests) this
 * is simply the request identity, exactly as before. For a member of a
 * COLLABORATING household it is a separate, trip-pinned context minted by
 * CollaborativeTripRepo: `householdId` is the trip household, and
 * `collaboration.callerHouseholdId` is the caller's own. The request
 * `identity` itself is never rewritten to another household, so every route
 * that has not been made collaboration-aware keeps scoping to the caller's
 * own household -- and answers 404 for the shared trip, failing closed.
 */
export type TripScope = HouseholdContext & { email?: string; displayName?: string | null };

export function tripScopeOf(c: Context<AppEnv>): TripScope {
  return c.get("tripScope") ?? c.get("identity");
}

/**
 * Converts a trip-specific editor permission into the ordinary "admin"
 * repository capability for this request only. The account remains a
 * household viewer everywhere else.
 */
export async function authorizeTrip(c: Context<AppEnv>, next: Next, tripId: string): Promise<void> {
  const identity = c.get("identity");
  // Both `/api/trips/:tripId` and `/api/trips/:tripId/*` can match one path,
  // so this may run twice per request. A collaborator scope already minted
  // for THIS trip stands; one minted for any other trip never does.
  const existing = c.get("tripScope");
  if (existing?.collaboration) {
    if (existing.collaboration.tripId !== tripId)
      throw new NotFoundError("Trip not found in this household");
    await next();
    return;
  }
  const access = await new TripAccessRepo(c.get("db"), identity).roleForTrip(tripId);
  if (!access) {
    // Not the caller household's trip: is it one shared WITH the caller
    // household? Only a plain household identity can ask (never an
    // already-elevated or collaborator context).
    if (!identity.tripRole) {
      const scope = await new CollaborativeTripRepo(c.get("db"), identity).collaboratorScope(
        tripId,
      );
      if (scope) {
        c.set("tripScope", scope);
        await next();
        return;
      }
    }
    // Do not disclose whether the trip exists but was not shared.
    throw new NotFoundError("Trip not found in this household");
  }
  // Only guests need a trip-scoped capability. Household admins already
  // have household write access, including the card portfolio.
  if (identity.role === "viewer" && (access === "editor" || access === "viewer")) {
    c.set("identity", {
      ...identity,
      role: access === "editor" ? "admin" : "viewer",
      tripRole: access,
      householdRole: identity.householdRole ?? identity.role,
    });
  }
  c.set("tripScope", c.get("identity"));
  await next();
}

export async function authorizeBooking(
  c: Context<AppEnv>,
  next: Next,
  bookingId: string,
): Promise<void> {
  const identity = c.get("identity");
  const repo = new TripAccessRepo(c.get("db"), identity);
  let tripId = await repo.tripIdForBooking(bookingId);
  if (!tripId && !identity.tripRole) {
    // A booking on a trip another household shared with this one (#96):
    // only the caller household's own rows, or rows explicitly shared.
    tripId = await new CollaborativeTripRepo(c.get("db"), identity).tripIdForBooking(bookingId);
  }
  if (!tripId) throw new NotFoundError("Booking not found in this household");
  await authorizeTrip(c, next, tripId);
}

export async function authorizeChecklistItem(
  c: Context<AppEnv>,
  next: Next,
  itemId: string,
): Promise<void> {
  const repo = new TripAccessRepo(c.get("db"), c.get("identity"));
  const tripId = await repo.tripIdForChecklistItem(itemId);
  if (!tripId) throw new NotFoundError("Checklist item not found in this household");
  await authorizeTrip(c, next, tripId);
}

export async function requireHouseholdWriter(c: Context<AppEnv>, next: Next): Promise<void> {
  if (c.get("identity").role === "viewer") {
    throw new ForbiddenError("This account only has access to shared trips");
  }
  await next();
}
