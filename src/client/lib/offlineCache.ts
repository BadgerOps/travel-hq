/**
 * Client-side IndexedDB cache for read-only trip, itinerary, and TTL-scoped
 * confirmation number access while offline.
 *
 * Guardrails:
 *  - Every entry is partitioned by active household ID and carries a `syncedAt`
 *    timestamp.
 *  - Never stores identity documents (passport, driver's license, KTN, redress).
 *  - Confirmation numbers expire after the trip end date or 7 days (whichever
 *    comes first) and are never cached or read for viewer roles.
 *  - Degrades cleanly to no-op / cache-miss when IndexedDB is unavailable
 *    (e.g., private browsing mode or restricted environments).
 */

export const OFFLINE_DB_NAME = "travel-hq-offline";
export const OFFLINE_DB_VERSION = 1;
export const RECORDS_STORE = "records";
export const CONFIRMATIONS_STORE = "confirmations";
export const MAX_CONFIRMATION_TTL_MS = 7 * 24 * 60 * 60 * 1000;

export type CachedRecord<T = unknown> = {
  key: string;
  householdId: string;
  resourceKey: string;
  data: T;
  syncedAt: number;
};

export type CachedConfirmation = {
  key: string;
  householdId: string;
  tripId: string;
  bookingId: string;
  value: string;
  syncedAt: number;
  expiresAt: number;
};

export interface OfflineCache {
  isAvailable(): boolean;
  getRecord<T>(householdId: string, resourceKey: string): Promise<CachedRecord<T> | null>;
  putRecord<T>(householdId: string, resourceKey: string, data: T, syncedAt?: number): Promise<void>;
  getConfirmation(
    householdId: string,
    tripId: string,
    bookingId: string,
    now?: number,
  ): Promise<CachedConfirmation | null>;
  putConfirmation(
    householdId: string,
    tripId: string,
    bookingId: string,
    value: string,
    tripEndDate?: string | null,
    now?: number,
  ): Promise<void>;
  getLatestSyncedAt(householdId: string): Promise<number | null>;
  clearAll(): Promise<void>;
}

export function recordCompositeKey(householdId: string, resourceKey: string): string {
  return `${householdId}::${resourceKey}`;
}

export function confirmationCompositeKey(
  householdId: string,
  tripId: string,
  bookingId: string,
): string {
  return `${householdId}::${tripId}::${bookingId}`;
}

/**
 * Computes when a cached confirmation number must expire: the earlier of
 * `now + 7 days` and the end of the trip's final calendar day (UTC).
 * Returns `null` if the trip has already ended (already expired).
 */
export function computeConfirmationExpiresAt(
  tripEndDate: string | null | undefined,
  now = Date.now(),
): number | null {
  const maxExpiry = now + MAX_CONFIRMATION_TTL_MS;
  if (!tripEndDate || !/^\d{4}-\d{2}-\d{2}$/.test(tripEndDate)) {
    return maxExpiry;
  }
  const tripEndMs = Date.parse(`${tripEndDate}T23:59:59.999Z`);
  if (Number.isNaN(tripEndMs)) return maxExpiry;
  const expiresAt = Math.min(maxExpiry, tripEndMs);
  return expiresAt > now ? expiresAt : null;
}

function idbRequest<T>(req: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error ?? new Error("IndexedDB request failed"));
  });
}

function idbTransactionDone(tx: IDBTransaction): Promise<void> {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error ?? new Error("IndexedDB transaction failed"));
    tx.onabort = () => reject(tx.error ?? new Error("IndexedDB transaction aborted"));
  });
}

export function createIndexedDbOfflineCache(
  getIdb: () => IDBFactory | undefined = () =>
    typeof globalThis !== "undefined" ? globalThis.indexedDB : undefined,
): OfflineCache {
  let dbPromise: Promise<IDBDatabase | null> | null = null;

  function openDb(): Promise<IDBDatabase | null> {
    const idb = getIdb();
    if (!idb) return Promise.resolve(null);
    if (dbPromise) return dbPromise;

    dbPromise = new Promise<IDBDatabase | null>((resolve) => {
      try {
        const req = idb.open(OFFLINE_DB_NAME, OFFLINE_DB_VERSION);
        req.onupgradeneeded = () => {
          const db = req.result;
          if (!db.objectStoreNames.contains(RECORDS_STORE)) {
            const store = db.createObjectStore(RECORDS_STORE, { keyPath: "key" });
            store.createIndex("householdId", "householdId", { unique: false });
          }
          if (!db.objectStoreNames.contains(CONFIRMATIONS_STORE)) {
            const store = db.createObjectStore(CONFIRMATIONS_STORE, { keyPath: "key" });
            store.createIndex("householdId", "householdId", { unique: false });
          }
        };
        req.onsuccess = () => {
          const db = req.result;
          db.onversionchange = () => {
            db.close();
            dbPromise = null;
          };
          resolve(db);
        };
        req.onerror = () => {
          dbPromise = null;
          resolve(null);
        };
        req.onblocked = () => {
          dbPromise = null;
          resolve(null);
        };
      } catch {
        dbPromise = null;
        resolve(null);
      }
    });

    return dbPromise;
  }

  return {
    isAvailable(): boolean {
      try {
        return Boolean(getIdb());
      } catch {
        return false;
      }
    },

    async getRecord<T>(householdId: string, resourceKey: string): Promise<CachedRecord<T> | null> {
      const db = await openDb();
      if (!db) return null;
      try {
        const tx = db.transaction(RECORDS_STORE, "readonly");
        const store = tx.objectStore(RECORDS_STORE);
        const result = (await idbRequest(
          store.get(recordCompositeKey(householdId, resourceKey)),
        )) as CachedRecord<T> | undefined;
        return result ?? null;
      } catch {
        return null;
      }
    },

    async putRecord<T>(
      householdId: string,
      resourceKey: string,
      data: T,
      syncedAt = Date.now(),
    ): Promise<void> {
      const db = await openDb();
      if (!db) return;
      try {
        const tx = db.transaction(RECORDS_STORE, "readwrite");
        const store = tx.objectStore(RECORDS_STORE);
        const entry: CachedRecord<T> = {
          key: recordCompositeKey(householdId, resourceKey),
          householdId,
          resourceKey,
          data,
          syncedAt,
        };
        store.put(entry);
        await idbTransactionDone(tx);
      } catch {
        // Degrade cleanly if quota exceeded or storage is unavailable.
      }
    },

    async getConfirmation(
      householdId: string,
      tripId: string,
      bookingId: string,
      now = Date.now(),
    ): Promise<CachedConfirmation | null> {
      const db = await openDb();
      if (!db) return null;
      const key = confirmationCompositeKey(householdId, tripId, bookingId);
      try {
        const tx = db.transaction(CONFIRMATIONS_STORE, "readonly");
        const store = tx.objectStore(CONFIRMATIONS_STORE);
        const entry = (await idbRequest(store.get(key))) as CachedConfirmation | undefined;
        if (!entry) return null;
        if (entry.expiresAt <= now) {
          // Prune expired entry in the background.
          try {
            const delTx = db.transaction(CONFIRMATIONS_STORE, "readwrite");
            delTx.objectStore(CONFIRMATIONS_STORE).delete(key);
          } catch {
            // Best-effort cleanup.
          }
          return null;
        }
        return entry;
      } catch {
        return null;
      }
    },

    async putConfirmation(
      householdId: string,
      tripId: string,
      bookingId: string,
      value: string,
      tripEndDate?: string | null,
      now = Date.now(),
    ): Promise<void> {
      const db = await openDb();
      if (!db) return;
      const key = confirmationCompositeKey(householdId, tripId, bookingId);
      const expiresAt = computeConfirmationExpiresAt(tripEndDate, now);
      try {
        const tx = db.transaction(CONFIRMATIONS_STORE, "readwrite");
        const store = tx.objectStore(CONFIRMATIONS_STORE);
        if (expiresAt === null) {
          store.delete(key);
        } else {
          const entry: CachedConfirmation = {
            key,
            householdId,
            tripId,
            bookingId,
            value,
            syncedAt: now,
            expiresAt,
          };
          store.put(entry);
        }
        await idbTransactionDone(tx);
      } catch {
        // Degrade cleanly.
      }
    },

    async getLatestSyncedAt(householdId: string): Promise<number | null> {
      const db = await openDb();
      if (!db) return null;
      try {
        const tx = db.transaction(RECORDS_STORE, "readonly");
        const index = tx.objectStore(RECORDS_STORE).index("householdId");
        const rows = (await idbRequest(index.getAll(householdId))) as CachedRecord[];
        let latest: number | null = null;
        for (const row of rows) {
          if (typeof row.syncedAt === "number" && (latest === null || row.syncedAt > latest)) {
            latest = row.syncedAt;
          }
        }
        return latest;
      } catch {
        return null;
      }
    },

    async clearAll(): Promise<void> {
      const db = await openDb();
      if (!db) return;
      try {
        const tx = db.transaction([RECORDS_STORE, CONFIRMATIONS_STORE], "readwrite");
        tx.objectStore(RECORDS_STORE).clear();
        tx.objectStore(CONFIRMATIONS_STORE).clear();
        await idbTransactionDone(tx);
      } catch {
        // Best-effort wipe.
      }
    },
  };
}

/** Shared browser IndexedDB cache singleton. */
export const offlineCache: OfflineCache = createIndexedDbOfflineCache();

/** Clears all Travel HQ IndexedDB object stores (called on logout and HTTP 401). */
export function clearOfflineCache(): Promise<void> {
  return offlineCache.clearAll();
}
