import type { api as defaultApi } from "../api/client.js";
import { resolveTripState } from "./dates.js";
import { isOfflineNow } from "./connectivity.js";
import { offlineCache } from "./offlineCache.js";

type PrefetchApi = Pick<typeof defaultApi, "trips" | "people">;

const PREFETCH_COOLDOWN_MS = 5 * 60 * 1000;
const MAX_PREFETCH_TRIPS = 10;

const lastPrefetchByHousehold = new Map<string, number>();
const inFlightByHousehold = new Map<string, Promise<void>>();

/**
 * Prefetches active and upcoming trip details, bookings, itineraries,
 * travelers, and cost rollups into IndexedDB in the background while online.
 *
 * Throttled per household and fail-soft: any network or storage error is
 * swallowed quietly so background warming never disrupts the active screen.
 */
export function prefetchUpcomingTrips(
  api: PrefetchApi,
  options: {
    householdId?: string | null;
    today?: string;
    force?: boolean;
    now?: number;
  } = {},
): Promise<void> {
  if (isOfflineNow() || !offlineCache.isAvailable()) {
    return Promise.resolve();
  }

  const key = options.householdId ?? "__default__";
  const now = options.now ?? Date.now();
  const lastRun = lastPrefetchByHousehold.get(key);
  if (!options.force && lastRun !== undefined && now - lastRun < PREFETCH_COOLDOWN_MS) {
    return Promise.resolve();
  }

  const existing = inFlightByHousehold.get(key);
  if (existing) return existing;

  const today = options.today ?? new Intl.DateTimeFormat("en-CA").format(new Date(now));

  const task = (async () => {
    try {
      const [trips] = await Promise.all([
        api.trips.list(),
        api.people.list().catch(() => undefined),
      ]);
      const targets = trips
        .filter((trip) => {
          const state = resolveTripState(trip, today);
          return state === "active" || state === "upcoming";
        })
        .slice(0, MAX_PREFETCH_TRIPS);

      for (const trip of targets) {
        if (isOfflineNow()) break;
        await Promise.allSettled([
          api.trips.get(trip.id),
          api.trips.bookings(trip.id),
          api.trips.itinerary(trip.id),
          api.trips.travelers(trip.id),
          api.trips.rollup(trip.id),
        ]);
      }

      lastPrefetchByHousehold.set(key, now);
    } catch {
      // Background prefetch is strictly best-effort.
    } finally {
      inFlightByHousehold.delete(key);
    }
  })();

  inFlightByHousehold.set(key, task);
  return task;
}

/** Clears prefetch throttle history (on logout or between tests). */
export function resetPrefetchState(): void {
  lastPrefetchByHousehold.clear();
  inFlightByHousehold.clear();
}
