import { describe, it, expect } from "vitest";
import {
  CONFIRMATIONS_STORE,
  MAX_CONFIRMATION_TTL_MS,
  RECORDS_STORE,
  computeConfirmationExpiresAt,
  createIndexedDbOfflineCache,
} from "../../../src/client/lib/offlineCache.js";
import { formatSyncedAgo } from "../../../src/client/lib/connectivity.js";

/**
 * Minimal spec-compatible in-memory IDBFactory shim so we exercise the real
 * IndexedDB open/upgrade/transaction/index code paths under jsdom without
 * external dependencies.
 */
export function createMemoryIdb(): {
  idb: IDBFactory;
  stores: Map<string, Map<string, Record<string, unknown>>>;
} {
  const stores = new Map<string, Map<string, Record<string, unknown>>>();

  function makeReq<T>(run: () => T): IDBRequest<T> {
    const req: Record<string, unknown> = {
      result: undefined,
      error: null,
      onsuccess: null,
      onerror: null,
    };
    queueMicrotask(() => {
      try {
        req.result = run();
        (req.onsuccess as ((e: Event) => void) | null)?.(new Event("success"));
      } catch (err) {
        req.error = err;
        (req.onerror as ((e: Event) => void) | null)?.(new Event("error"));
      }
    });
    return req as unknown as IDBRequest<T>;
  }

  function makeStore(name: string) {
    const map = stores.get(name)!;
    return {
      createIndex: () => ({}),
      get: (key: string) => makeReq(() => map.get(key)),
      put: (val: Record<string, unknown>) =>
        makeReq(() => {
          map.set(String(val.key), structuredClone(val));
          return val.key;
        }),
      delete: (key: string) =>
        makeReq(() => {
          map.delete(key);
          return undefined;
        }),
      clear: () =>
        makeReq(() => {
          map.clear();
          return undefined;
        }),
      index: (indexName: string) => ({
        getAll: (query?: string) =>
          makeReq(() => {
            const all = [...map.values()];
            if (query === undefined) return all;
            return all.filter((row) => row[indexName] === query);
          }),
      }),
    };
  }

  const db = {
    objectStoreNames: {
      contains: (name: string) => stores.has(name),
    },
    createObjectStore: (name: string) => {
      if (!stores.has(name)) stores.set(name, new Map());
      return makeStore(name);
    },
    transaction: (_names: string | string[]) => {
      const tx: Record<string, unknown> = {
        oncomplete: null,
        onerror: null,
        onabort: null,
        objectStore: (name: string) => makeStore(name),
      };
      queueMicrotask(() => {
        (tx.oncomplete as ((e: Event) => void) | null)?.(new Event("complete"));
      });
      return tx as unknown as IDBTransaction;
    },
    close: () => {},
    onversionchange: null,
  };

  const idb = {
    open: () => {
      const req: Record<string, unknown> = {
        result: db,
        error: null,
        onupgradeneeded: null,
        onsuccess: null,
        onerror: null,
        onblocked: null,
      };
      queueMicrotask(() => {
        if (!stores.has(RECORDS_STORE) || !stores.has(CONFIRMATIONS_STORE)) {
          (req.onupgradeneeded as ((e: Event) => void) | null)?.(new Event("upgradeneeded"));
        }
        (req.onsuccess as ((e: Event) => void) | null)?.(new Event("success"));
      });
      return req as unknown as IDBOpenDBRequest;
    },
  } as unknown as IDBFactory;

  return { idb, stores };
}

describe("offlineCache", () => {
  it("partitions records by household ID and records syncedAt", async () => {
    const { idb } = createMemoryIdb();
    const cache = createIndexedDbOfflineCache(() => idb);

    await cache.putRecord("hh-a", "trips:list", [{ id: "t-a" }], 1_000);
    await cache.putRecord("hh-b", "trips:list", [{ id: "t-b" }], 2_000);

    expect(await cache.getRecord("hh-a", "trips:list")).toMatchObject({
      householdId: "hh-a",
      data: [{ id: "t-a" }],
      syncedAt: 1_000,
    });
    expect(await cache.getRecord("hh-b", "trips:list")).toMatchObject({
      householdId: "hh-b",
      data: [{ id: "t-b" }],
      syncedAt: 2_000,
    });
    expect(await cache.getLatestSyncedAt("hh-a")).toBe(1_000);
    expect(await cache.getLatestSyncedAt("hh-b")).toBe(2_000);
  });

  it("clears both records and confirmations stores on clearAll()", async () => {
    const { idb, stores } = createMemoryIdb();
    const cache = createIndexedDbOfflineCache(() => idb);
    const now = Date.parse("2026-10-08T12:00:00Z");

    await cache.putRecord("hh-a", "trips:list", [{ id: "t1" }], now);
    await cache.putConfirmation("hh-a", "t1", "b1", "CONF123", "2026-10-12", now);

    expect(stores.get(RECORDS_STORE)!.size).toBe(1);
    expect(stores.get(CONFIRMATIONS_STORE)!.size).toBe(1);

    await cache.clearAll();

    expect(stores.get(RECORDS_STORE)!.size).toBe(0);
    expect(stores.get(CONFIRMATIONS_STORE)!.size).toBe(0);
    expect(await cache.getRecord("hh-a", "trips:list")).toBeNull();
    expect(await cache.getConfirmation("hh-a", "t1", "b1", now)).toBeNull();
  });

  it("expires cached confirmation numbers after trip end date or 7 days (whichever is sooner)", async () => {
    const { idb } = createMemoryIdb();
    const cache = createIndexedDbOfflineCache(() => idb);
    const now = Date.parse("2026-10-08T12:00:00Z");

    // Trip ends in 2 days -> expires at end of 2026-10-10 UTC, not +7d.
    expect(computeConfirmationExpiresAt("2026-10-10", now)).toBe(
      Date.parse("2026-10-10T23:59:59.999Z"),
    );

    // Trip ends in 30 days -> capped at +7 days.
    expect(computeConfirmationExpiresAt("2026-11-08", now)).toBe(now + MAX_CONFIRMATION_TTL_MS);

    // Trip already ended -> null (not cacheable).
    expect(computeConfirmationExpiresAt("2026-10-07", now)).toBeNull();

    await cache.putConfirmation("hh-a", "t1", "b1", "ABC123", "2026-10-10", now);
    expect(await cache.getConfirmation("hh-a", "t1", "b1", now + 1000)).toMatchObject({
      value: "ABC123",
    });

    // After trip end date, confirmation is expired and pruned.
    const afterEnd = Date.parse("2026-10-11T00:00:01Z");
    expect(await cache.getConfirmation("hh-a", "t1", "b1", afterEnd)).toBeNull();

    // Past-trip confirmation is never stored.
    await cache.putConfirmation("hh-a", "t-past", "b2", "OLD999", "2026-10-01", now);
    expect(await cache.getConfirmation("hh-a", "t-past", "b2", now)).toBeNull();
  });

  it("degrades cleanly when IndexedDB is unavailable or throws (private mode)", async () => {
    const missing = createIndexedDbOfflineCache(() => undefined);
    expect(missing.isAvailable()).toBe(false);
    await expect(missing.putRecord("hh-a", "trips:list", [])).resolves.toBeUndefined();
    await expect(missing.getRecord("hh-a", "trips:list")).resolves.toBeNull();
    await expect(missing.clearAll()).resolves.toBeUndefined();

    const throwing = createIndexedDbOfflineCache(
      () =>
        ({
          open: () => {
            throw new DOMException("SecurityError");
          },
        }) as unknown as IDBFactory,
    );
    await expect(throwing.putRecord("hh-a", "trips:list", [])).resolves.toBeUndefined();
    await expect(throwing.getRecord("hh-a", "trips:list")).resolves.toBeNull();
  });
});

describe("formatSyncedAgo", () => {
  it("formats relative sync times cleanly", () => {
    const now = 1_700_000_000_000;
    expect(formatSyncedAgo(null, now)).toBeNull();
    expect(formatSyncedAgo(now - 20_000, now)).toBe("just now");
    expect(formatSyncedAgo(now - 12 * 60_000, now)).toBe("12m ago");
    expect(formatSyncedAgo(now - 3 * 3_600_000, now)).toBe("3h ago");
    expect(formatSyncedAgo(now - 2 * 86_400_000, now)).toBe("2d ago");
  });
});
