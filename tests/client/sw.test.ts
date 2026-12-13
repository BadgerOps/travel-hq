import { readFileSync } from "node:fs";
import { join } from "node:path";
import vm from "node:vm";
import { describe, expect, it, type Mock, vi } from "vitest";

const SW_SOURCE = readFileSync(join(process.cwd(), "public", "sw.js"), "utf8");
const ORIGIN = "https://app.thetravelhq.app";

type CacheKeyInput = string | { url: string };

interface MockCache {
  store: Map<string, Response>;
  add: Mock<(input: CacheKeyInput) => Promise<void>>;
  put: Mock<(input: CacheKeyInput, response: Response) => Promise<void>>;
  match: Mock<(input: CacheKeyInput) => Promise<Response | undefined>>;
}

interface MockCaches {
  buckets: Map<string, MockCache>;
  open: Mock<(name: string) => Promise<MockCache>>;
  match: Mock<(input: CacheKeyInput) => Promise<Response | undefined>>;
  keys: Mock<() => Promise<string[]>>;
  delete: Mock<(name: string) => Promise<boolean>>;
}

interface SwHarness {
  listeners: Map<string, Array<(event: unknown) => void>>;
  caches: MockCaches;
  fetch: Mock<(input: unknown) => Promise<Response>>;
  skipWaiting: Mock<() => Promise<void>>;
  clientsClaim: Mock<() => Promise<void>>;
  dispatchInstall: () => Promise<void>;
  dispatchActivate: () => Promise<void>;
  dispatchFetch: (request: {
    url: string;
    method?: string;
    mode?: string;
  }) => Promise<{ intercepted: boolean; response?: Response }>;
}

function normalizeCacheKey(input: string | { url: string }): string {
  const raw = typeof input === "string" ? input : input.url;
  const parsed = new URL(raw, ORIGIN);
  // HTTP/Cache API strips URL fragments when matching cache keys.
  parsed.hash = "";
  return parsed.href;
}

function createSwHarness(options?: {
  fetchImpl?: (input: unknown) => Promise<Response>;
  seedCaches?: Record<string, Record<string, Response>>;
  cacheAddError?: Error;
}): SwHarness {
  const listeners = new Map<string, Array<(event: unknown) => void>>();
  const fetchMock = vi.fn(
    options?.fetchImpl ?? (async () => new Response("<html>shell</html>", { status: 200 })),
  );

  const buckets = new Map<string, MockCache>();

  function getOrCreateBucket(name: string): MockCache {
    let bucket = buckets.get(name);
    if (!bucket) {
      const store = new Map<string, Response>();
      bucket = {
        store,
        add: vi.fn(async (input: string | { url: string }) => {
          if (options?.cacheAddError) throw options.cacheAddError;
          const response = await fetchMock(input);
          if (!response.ok) throw new TypeError(`Request failed with ${response.status}`);
          store.set(normalizeCacheKey(input), response.clone());
        }),
        put: vi.fn(async (input: string | { url: string }, response: Response) => {
          store.set(normalizeCacheKey(input), response);
        }),
        match: vi.fn(async (input: string | { url: string }) => {
          const hit = store.get(normalizeCacheKey(input));
          return hit ? hit.clone() : undefined;
        }),
      };
      buckets.set(name, bucket);
    }
    return bucket;
  }

  if (options?.seedCaches) {
    for (const [cacheName, entries] of Object.entries(options.seedCaches)) {
      const bucket = getOrCreateBucket(cacheName);
      for (const [url, response] of Object.entries(entries)) {
        bucket.store.set(normalizeCacheKey(url), response);
      }
    }
  }

  const cachesMock: MockCaches = {
    buckets,
    open: vi.fn(async (name: string) => getOrCreateBucket(name)),
    match: vi.fn(async (input: string | { url: string }) => {
      const key = normalizeCacheKey(input);
      for (const bucket of buckets.values()) {
        const hit = bucket.store.get(key);
        if (hit) return hit.clone();
      }
      return undefined;
    }),
    keys: vi.fn(async () => Array.from(buckets.keys())),
    delete: vi.fn(async (name: string) => buckets.delete(name)),
  };

  const skipWaiting = vi.fn(async () => undefined);
  const clientsClaim = vi.fn(async () => undefined);

  const selfMock = {
    location: new URL(`${ORIGIN}/sw.js`),
    addEventListener(type: string, listener: (event: unknown) => void) {
      const list = listeners.get(type) ?? [];
      list.push(listener);
      listeners.set(type, list);
    },
    skipWaiting,
    clients: {
      claim: clientsClaim,
      matchAll: vi.fn(async () => []),
      openWindow: vi.fn(async () => null),
    },
    registration: {
      showNotification: vi.fn(async () => undefined),
    },
  };

  const context = vm.createContext({
    self: selfMock,
    caches: cachesMock,
    fetch: fetchMock,
    Response,
    Request,
    Headers,
    URL,
    Promise,
  });

  vm.runInContext(SW_SOURCE, context, { filename: "public/sw.js" });

  async function dispatchLifecycle(type: "install" | "activate") {
    const waitPromises: Array<Promise<unknown>> = [];
    const event = {
      waitUntil(promise: Promise<unknown>) {
        waitPromises.push(Promise.resolve(promise));
      },
    };
    for (const listener of listeners.get(type) ?? []) {
      listener(event);
    }
    await Promise.all(waitPromises);
  }

  async function dispatchFetch(req: { url: string; method?: string; mode?: string }) {
    const waitPromises: Array<Promise<unknown>> = [];
    let responsePromise: Promise<Response> | null = null;
    const request = {
      url: req.url,
      method: req.method ?? "GET",
      mode: req.mode ?? "cors",
    };
    const event = {
      request,
      respondWith(promise: Promise<Response> | Response) {
        responsePromise = Promise.resolve(promise);
      },
      waitUntil(promise: Promise<unknown>) {
        waitPromises.push(Promise.resolve(promise));
      },
    };
    for (const listener of listeners.get("fetch") ?? []) {
      listener(event);
    }
    if (!responsePromise) {
      await Promise.all(waitPromises);
      return { intercepted: false };
    }
    const response = await responsePromise;
    await Promise.all(waitPromises);
    return { intercepted: true, response };
  }

  return {
    listeners,
    caches: cachesMock,
    fetch: fetchMock,
    skipWaiting,
    clientsClaim,
    dispatchInstall: () => dispatchLifecycle("install"),
    dispatchActivate: () => dispatchLifecycle("activate"),
    dispatchFetch,
  };
}

function htmlResponse(body: string, status = 200): Response {
  return new Response(body, {
    status,
    headers: { "Content-Type": "text/html; charset=utf-8" },
  });
}

describe("public/sw.js", () => {
  describe("install and activate lifecycle", () => {
    it("precaches '/' into travelhq-static-v5 on install and calls skipWaiting", async () => {
      const sw = createSwHarness({
        fetchImpl: async () => htmlResponse("<!doctype html><div id='root'>shell</div>"),
      });

      await sw.dispatchInstall();

      expect(sw.caches.open).toHaveBeenCalledWith("travelhq-static-v5");
      const cache = sw.caches.buckets.get("travelhq-static-v5");
      expect(cache?.add).toHaveBeenCalledWith("/");
      const cachedShell = await cache?.match("/");
      expect(await cachedShell?.text()).toContain("shell");
      expect(sw.skipWaiting).toHaveBeenCalledTimes(1);
    });

    it("does not block install or skipWaiting if precaching '/' fails transiently", async () => {
      const sw = createSwHarness({
        cacheAddError: new TypeError("Failed to fetch"),
      });

      await expect(sw.dispatchInstall()).resolves.toBeUndefined();
      expect(sw.skipWaiting).toHaveBeenCalledTimes(1);
    });

    it("deletes stale travelhq-* caches on activate and preserves v5 and unrelated caches", async () => {
      const sw = createSwHarness({
        seedCaches: {
          "travelhq-static-v4": { "/": htmlResponse("old-shell") },
          "travelhq-static-v5": { "/": htmlResponse("new-shell") },
          "other-app-v1": { "/": htmlResponse("other") },
        },
      });

      await sw.dispatchActivate();

      expect(sw.caches.delete).toHaveBeenCalledWith("travelhq-static-v4");
      expect(sw.caches.delete).not.toHaveBeenCalledWith("travelhq-static-v5");
      expect(sw.caches.delete).not.toHaveBeenCalledWith("other-app-v1");
      expect(sw.clientsClaim).toHaveBeenCalledTimes(1);
    });
  });

  describe("navigation caching and offline fallback", () => {
    it("caches successful HTML navigation under both the exact URL and canonical '/'", async () => {
      const sw = createSwHarness({
        fetchImpl: async () => htmlResponse("<!doctype html><div id='root'>trip-shell</div>"),
      });

      const result = await sw.dispatchFetch({
        url: `${ORIGIN}/trips/trip-42`,
        mode: "navigate",
      });

      expect(result.intercepted).toBe(true);
      expect(result.response?.status).toBe(200);
      expect(await result.response?.text()).toContain("trip-shell");

      const cache = sw.caches.buckets.get("travelhq-static-v5");
      const exactHit = await cache?.match(`${ORIGIN}/trips/trip-42`);
      const shellHit = await cache?.match("/");
      expect(await exactHit?.text()).toContain("trip-shell");
      expect(await shellHit?.text()).toContain("trip-shell");
    });

    it("does not overwrite canonical '/' with a non-HTML navigation response", async () => {
      const sw = createSwHarness({
        seedCaches: {
          "travelhq-static-v5": { "/": htmlResponse("canonical-shell") },
        },
        fetchImpl: async () =>
          new Response("plain text", {
            status: 200,
            headers: { "Content-Type": "text/plain" },
          }),
      });

      await sw.dispatchFetch({
        url: `${ORIGIN}/notes.txt`,
        mode: "navigate",
      });

      const cache = sw.caches.buckets.get("travelhq-static-v5");
      const shellHit = await cache?.match("/");
      expect(await shellHit?.text()).toBe("canonical-shell");
    });

    it("returns the exact cached response first when offline on a previously cached URL", async () => {
      const sw = createSwHarness({
        seedCaches: {
          "travelhq-static-v5": {
            "/": htmlResponse("generic-shell"),
            "/trips/trip-42": htmlResponse("exact-trip-42-shell"),
          },
        },
        fetchImpl: async () => {
          throw new TypeError("NetworkError");
        },
      });

      const result = await sw.dispatchFetch({
        url: `${ORIGIN}/trips/trip-42`,
        mode: "navigate",
      });

      expect(result.intercepted).toBe(true);
      expect(result.response?.status).toBe(200);
      expect(await result.response?.text()).toBe("exact-trip-42-shell");
    });

    it("falls back to the cached '/' app shell on offline /trips/:id reloads", async () => {
      const sw = createSwHarness({
        seedCaches: {
          "travelhq-static-v5": {
            "/": htmlResponse("<!doctype html><div id='root'>cached-spa-shell</div>"),
          },
        },
        fetchImpl: async () => {
          throw new TypeError("NetworkError");
        },
      });

      const result = await sw.dispatchFetch({
        url: `${ORIGIN}/trips/trip-99`,
        mode: "navigate",
      });

      expect(result.intercepted).toBe(true);
      expect(result.response?.status).toBe(200);
      expect(await result.response?.text()).toContain("cached-spa-shell");
    });

    it("falls back to the cached '/' app shell for offline push notification deep links", async () => {
      const sw = createSwHarness({
        seedCaches: {
          "travelhq-static-v5": {
            "/": htmlResponse("<!doctype html><div id='root'>cached-spa-shell</div>"),
          },
        },
        fetchImpl: async () => {
          throw new TypeError("NetworkError");
        },
      });

      const result = await sw.dispatchFetch({
        url: `${ORIGIN}/trips/trip-99#days:2026-07-04`,
        mode: "navigate",
      });

      expect(result.intercepted).toBe(true);
      expect(result.response?.status).toBe(200);
      expect(await result.response?.text()).toContain("cached-spa-shell");
    });

    it("returns a self-contained 503 HTML offline fallback page when Cache Storage is empty", async () => {
      const sw = createSwHarness({
        fetchImpl: async () => {
          throw new TypeError("NetworkError");
        },
      });

      const result = await sw.dispatchFetch({
        url: `${ORIGIN}/trips/trip-99`,
        mode: "navigate",
      });

      expect(result.intercepted).toBe(true);
      expect(result.response?.status).toBe(503);
      expect(result.response?.headers.get("content-type")).toContain("text/html");
      const body = await result.response?.text();
      expect(body).toContain("offline");
      expect(body).toContain("<button");
      expect(body).toContain("window.location.reload()");
    });
  });

  describe("bypass guardrails and immutable assets", () => {
    it("never intercepts /api/*, /auth/*, /healthz, non-GET, or cross-origin requests", async () => {
      const sw = createSwHarness({
        seedCaches: {
          "travelhq-static-v5": { "/": htmlResponse("cached-spa-shell") },
        },
      });

      const bypassed = [
        { url: `${ORIGIN}/api/trips`, mode: "navigate" },
        { url: `${ORIGIN}/auth/google/callback`, mode: "navigate" },
        { url: `${ORIGIN}/healthz`, mode: "navigate" },
        { url: `${ORIGIN}/trips/trip-42`, method: "POST", mode: "navigate" },
        { url: "https://example.com/trips/trip-42", mode: "navigate" },
      ];

      for (const req of bypassed) {
        const result = await sw.dispatchFetch(req);
        expect(result.intercepted, `${req.method ?? "GET"} ${req.url}`).toBe(false);
      }
      expect(sw.fetch).not.toHaveBeenCalled();
    });

    it("continues serving /assets/* cache-first", async () => {
      const sw = createSwHarness({
        seedCaches: {
          "travelhq-static-v5": {
            "/assets/app-abc123.js": new Response("console.log('cached');", {
              status: 200,
              headers: { "Content-Type": "application/javascript" },
            }),
          },
        },
      });

      const result = await sw.dispatchFetch({
        url: `${ORIGIN}/assets/app-abc123.js`,
        mode: "no-cors",
      });

      expect(result.intercepted).toBe(true);
      expect(await result.response?.text()).toBe("console.log('cached');");
      expect(sw.fetch).not.toHaveBeenCalled();
    });
  });
});
