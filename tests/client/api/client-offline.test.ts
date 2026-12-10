import { afterEach, describe, expect, it, vi } from "vitest";
import { ApiError, createApi } from "../../../src/client/api/client.js";
import {
  createIndexedDbOfflineCache,
  RECORDS_STORE,
  CONFIRMATIONS_STORE,
} from "../../../src/client/lib/offlineCache.js";
import { resetConnectivityForTests } from "../../../src/client/lib/connectivity.js";
import {
  prefetchUpcomingTrips,
  resetPrefetchState,
} from "../../../src/client/lib/offlinePrefetch.js";
import { createMemoryIdb } from "../lib/memoryIdb.js";

function jsonResponse(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

afterEach(() => {
  vi.restoreAllMocks();
  resetConnectivityForTests(true, null);
  resetPrefetchState();
});

describe("api client offline IndexedDB caching", () => {
  it("serves cached trips, bookings, itinerary, travelers, rollup, and people when offline", async () => {
    const { idb } = createMemoryIdb();
    const cache = createIndexedDbOfflineCache(() => idb);
    let online = true;

    const trip = {
      id: "t1",
      title: "Tokyo Autumn",
      status: "active",
      startsOn: "2026-10-08",
      endsOn: "2026-10-18",
      destination: "Tokyo, Japan",
    };
    const bookings = [{ id: "b1", tripId: "t1", title: "NH 7", kind: "flight", status: "booked" }];
    const itinerary = [{ date: "2026-10-08", bookings }];
    const people = [{ id: "p1", displayName: "Ava" }];
    const rollup = { totalCents: 120000 };

    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      if (!online) throw new TypeError("Failed to fetch");
      const url = String(input);
      if (url === "/api/trips") return jsonResponse([trip]);
      if (url === "/api/trips/t1") return jsonResponse(trip);
      if (url === "/api/trips/t1/bookings") return jsonResponse(bookings);
      if (url === "/api/trips/t1/itinerary") return jsonResponse(itinerary);
      if (url === "/api/trips/t1/travelers") return jsonResponse(people);
      if (url === "/api/trips/t1/rollup") return jsonResponse(rollup);
      if (url === "/api/people") return jsonResponse(people);
      return jsonResponse({}, 404);
    });

    const api = createApi({
      fetch: fetchMock,
      household: () => "hh-a",
      offlineCache: cache,
      userRole: () => "owner",
    });

    // Warm cache online.
    await expect(api.trips.list()).resolves.toEqual([trip]);
    await expect(api.trips.get("t1")).resolves.toEqual(trip);
    await expect(api.trips.bookings("t1")).resolves.toEqual(bookings);
    await expect(api.trips.itinerary("t1")).resolves.toEqual(itinerary);
    await expect(api.trips.travelers("t1")).resolves.toEqual(people);
    await expect(api.trips.rollup("t1")).resolves.toEqual(rollup);
    await expect(api.people.list()).resolves.toEqual(people);

    // Go offline -> every cached read resolves cleanly.
    online = false;
    await expect(api.trips.list()).resolves.toEqual([trip]);
    await expect(api.trips.get("t1")).resolves.toEqual(trip);
    await expect(api.trips.bookings("t1")).resolves.toEqual(bookings);
    await expect(api.trips.itinerary("t1")).resolves.toEqual(itinerary);
    await expect(api.trips.travelers("t1")).resolves.toEqual(people);
    await expect(api.trips.rollup("t1")).resolves.toEqual(rollup);
    await expect(api.people.list()).resolves.toEqual(people);

    // Uncached trip offline -> throws offline ApiError.
    await expect(api.trips.get("t-uncached")).rejects.toMatchObject({
      status: 0,
      code: "offline",
    });
  });

  it("caches revealed confirmation numbers for owners/admins, never for viewers, and never caches identity documents", async () => {
    const { idb, stores } = createMemoryIdb();
    const cache = createIndexedDbOfflineCache(() => idb);
    let online = true;
    let role: "owner" | "admin" | "viewer" = "owner";

    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      if (!online) throw new TypeError("Failed to fetch");
      const url = String(input);
      if (url === "/api/trips/t1") {
        return jsonResponse({
          id: "t1",
          title: "Tokyo",
          startsOn: "2099-10-08",
          endsOn: "2099-10-18",
        });
      }
      if (url === "/api/trips/t1/bookings/b1/reveal") {
        return jsonResponse({ value: "CONF-TOKYO-1" });
      }
      if (url === "/api/people/p1/reveal/passport_number") {
        return jsonResponse({ value: "P12345678" });
      }
      return jsonResponse({}, 404);
    });

    const api = createApi({
      fetch: fetchMock,
      household: () => "hh-a",
      offlineCache: cache,
      userRole: () => role,
    });

    // Owner reveals confirmation & passport online.
    await api.trips.get("t1");
    await expect(api.trips.revealConfirmation("t1", "b1")).resolves.toEqual({
      value: "CONF-TOKYO-1",
    });
    await expect(api.people.reveal("p1", "passport_number")).resolves.toEqual({
      value: "P12345678",
    });

    // Passport number must NEVER appear anywhere in IndexedDB.
    for (const store of stores.values()) {
      expect(JSON.stringify([...store.values()])).not.toContain("P12345678");
    }

    // Offline: owner gets cached confirmation; uncached booking & passport fail with offline error.
    online = false;
    await expect(api.trips.revealConfirmation("t1", "b1")).resolves.toEqual({
      value: "CONF-TOKYO-1",
    });
    await expect(api.trips.revealConfirmation("t1", "b-uncached")).rejects.toMatchObject({
      status: 0,
      code: "offline",
    });
    await expect(api.people.reveal("p1", "passport_number")).rejects.toMatchObject({
      status: 0,
      code: "offline",
    });

    // Viewer role: never reads or writes cached confirmations.
    role = "viewer";
    await expect(api.trips.revealConfirmation("t1", "b1")).rejects.toMatchObject({
      status: 0,
      code: "offline",
    });

    online = true;
    await cache.clearAll();
    await api.trips.revealConfirmation("t1", "b1");
    expect(stores.get(CONFIRMATIONS_STORE)!.size).toBe(0);
  });

  it("partitions cached records by household ID when switching households", async () => {
    const { idb } = createMemoryIdb();
    const cache = createIndexedDbOfflineCache(() => idb);
    let currentHousehold = "hh-a";
    let online = true;

    const fetchMock = vi.fn(async () => {
      if (!online) throw new TypeError("Failed to fetch");
      return jsonResponse([{ id: `trip-${currentHousehold}`, title: `Trip ${currentHousehold}` }]);
    });

    const api = createApi({
      fetch: fetchMock,
      household: () => currentHousehold,
      offlineCache: cache,
    });

    await api.trips.list();
    currentHousehold = "hh-b";
    await api.trips.list();

    online = false;
    currentHousehold = "hh-a";
    await expect(api.trips.list()).resolves.toEqual([{ id: "trip-hh-a", title: "Trip hh-a" }]);

    currentHousehold = "hh-b";
    await expect(api.trips.list()).resolves.toEqual([{ id: "trip-hh-b", title: "Trip hh-b" }]);

    currentHousehold = "hh-c";
    await expect(api.trips.list()).rejects.toThrow(ApiError);
  });

  it("purges all IndexedDB stores immediately upon receiving HTTP 401", async () => {
    const { idb, stores } = createMemoryIdb();
    const cache = createIndexedDbOfflineCache(() => idb);

    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse([{ id: "t1", title: "Tokyo" }]))
      .mockResolvedValueOnce(jsonResponse({ value: "CONF99" }))
      .mockResolvedValueOnce(jsonResponse({ error: "Unauthorized" }, 401));

    const api = createApi({
      fetch: fetchMock,
      household: () => "hh-a",
      offlineCache: cache,
      userRole: () => "owner",
    });

    await api.trips.list();
    await api.trips.revealConfirmation("t1", "b1");
    expect(stores.get(RECORDS_STORE)!.size).toBeGreaterThan(0);
    expect(stores.get(CONFIRMATIONS_STORE)!.size).toBe(1);

    await expect(api.trips.list()).rejects.toMatchObject({ status: 401 });

    // Wait for async clearAll microtasks to settle.
    await vi.waitFor(() => {
      expect(stores.get(RECORDS_STORE)!.size).toBe(0);
      expect(stores.get(CONFIRMATIONS_STORE)!.size).toBe(0);
    });
  });

  it("prefetches only active and upcoming trips in the background", async () => {
    const fetched: string[] = [];
    const mockApi = {
      trips: {
        list: vi.fn(async () => [
          { id: "t-active", status: "planning", startsOn: "2026-10-08", endsOn: "2026-10-18" },
          { id: "t-upcoming", status: "planning", startsOn: "2026-11-25", endsOn: "2026-11-29" },
          { id: "t-past", status: "planning", startsOn: "2025-01-01", endsOn: "2025-01-05" },
          { id: "t-cancelled", status: "cancelled", startsOn: "2026-12-01", endsOn: "2026-12-05" },
        ]),
        get: vi.fn(async (id: string) => {
          fetched.push(`get:${id}`);
          return {};
        }),
        bookings: vi.fn(async (id: string) => {
          fetched.push(`bookings:${id}`);
          return [];
        }),
        itinerary: vi.fn(async (id: string) => {
          fetched.push(`itinerary:${id}`);
          return [];
        }),
        travelers: vi.fn(async (id: string) => {
          fetched.push(`travelers:${id}`);
          return [];
        }),
        rollup: vi.fn(async (id: string) => {
          fetched.push(`rollup:${id}`);
          return {};
        }),
      },
      people: {
        list: vi.fn(async () => []),
      },
    };

    // Temporarily stub indexedDB availability check so prefetch runs under jsdom.
    const origIdb = globalThis.indexedDB;
    Object.defineProperty(globalThis, "indexedDB", {
      value: createMemoryIdb().idb,
      configurable: true,
    });
    try {
      await prefetchUpcomingTrips(mockApi as never, {
        householdId: "hh-a",
        today: "2026-10-10",
        force: true,
      });
    } finally {
      Object.defineProperty(globalThis, "indexedDB", {
        value: origIdb,
        configurable: true,
      });
    }

    expect(fetched).toContain("itinerary:t-active");
    expect(fetched).toContain("itinerary:t-upcoming");
    expect(fetched).not.toContain("itinerary:t-past");
    expect(fetched).not.toContain("itinerary:t-cancelled");
  });
});
