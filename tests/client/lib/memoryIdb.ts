import { CONFIRMATIONS_STORE, RECORDS_STORE } from "../../../src/client/lib/offlineCache.js";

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
    const map = stores.get(name);
    if (!map) throw new Error(`Missing object store: ${name}`);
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
