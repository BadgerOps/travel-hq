import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  createPendingInviteTokenStore,
  PENDING_INVITE_TTL_MS,
} from "../../../src/client/lib/pending-invite-token.js";
import {
  clearPendingTripInvite,
  PENDING_TRIP_INVITE_KEY,
  PENDING_TRIP_INVITE_TTL_MS,
  takeTripInviteToken,
  TRIP_INVITE_PATH,
} from "../../../src/client/lib/trip-invite-token.js";

function memoryStorage(): Storage {
  const map = new Map<string, string>();
  return {
    get length() {
      return map.size;
    },
    clear: () => map.clear(),
    getItem: (k: string) => map.get(k) ?? null,
    key: (i: number) => [...map.keys()][i] ?? null,
    removeItem: (k: string) => void map.delete(k),
    setItem: (k: string, v: string) => void map.set(k, String(v)),
  };
}

function fakeHistory() {
  const replaceState = vi.fn();
  return {
    replaceState,
    hist: { state: null, replaceState } as unknown as History,
  };
}

beforeEach(() => {
  window.sessionStorage.clear();
  window.localStorage.clear();
  window.history.pushState(null, "", "/");
});

afterEach(() => {
  vi.restoreAllMocks();
  window.sessionStorage.clear();
  window.localStorage.clear();
  window.history.pushState(null, "", "/");
});

describe("createPendingInviteTokenStore", () => {
  const customPath = "/custom-invite";
  const customKey = "travelhq.customInvite";

  it("extracts a decoded fragment token, wipes history while preserving query string, and persists with default TTL", () => {
    const store = createPendingInviteTokenStore({ path: customPath, storageKey: customKey });
    const storage = memoryStorage();
    const { hist, replaceState } = fakeHistory();
    const t0 = 1_700_000_000_000;

    const token = store.take(
      { pathname: customPath, hash: "#tok%2F123", search: "?auth_error=email_mismatch" },
      hist,
      storage,
      t0,
    );

    expect(token).toBe("tok/123");
    expect(replaceState).toHaveBeenCalledWith(null, "", "/custom-invite?auth_error=email_mismatch");
    expect(JSON.parse(storage.getItem(customKey) ?? "null")).toEqual({
      token: "tok/123",
      expiresAt: t0 + PENDING_INVITE_TTL_MS,
    });
  });

  it("rejects empty stored tokens, clears storage, and returns null", () => {
    const store = createPendingInviteTokenStore({ path: customPath, storageKey: customKey });
    const storage = memoryStorage();
    const { hist, replaceState } = fakeHistory();
    const t0 = 50_000;

    storage.setItem(customKey, JSON.stringify({ token: "", expiresAt: t0 + 60_000 }));

    expect(store.take({ pathname: customPath, hash: "" }, hist, storage, t0)).toBeNull();
    expect(storage.getItem(customKey)).toBeNull();
    expect(replaceState).toHaveBeenCalledWith(null, "", customPath);
  });

  it("rejects empty decoded tokens without persisting them", () => {
    const store = createPendingInviteTokenStore({ path: customPath, storageKey: customKey });
    const storage = memoryStorage();
    const { hist, replaceState } = fakeHistory();
    vi.spyOn(globalThis, "decodeURIComponent").mockReturnValue("");

    expect(store.take({ pathname: customPath, hash: "#encoded" }, hist, storage, 1_000)).toBeNull();
    expect(storage.getItem(customKey)).toBeNull();
    expect(replaceState).toHaveBeenCalledWith(null, "", customPath);
  });

  it("returns null and clears storage for malformed JSON or expired tokens using custom ttlMs", () => {
    const ttlMs = 5_000;
    const store = createPendingInviteTokenStore({
      path: customPath,
      storageKey: customKey,
      ttlMs,
    });
    const storage = memoryStorage();
    const { hist } = fakeHistory();
    const t0 = 10_000;

    expect(store.take({ pathname: customPath, hash: "#fresh" }, hist, storage, t0)).toBe("fresh");
    expect(store.take({ pathname: customPath, hash: "" }, hist, storage, t0 + ttlMs - 1)).toBe(
      "fresh",
    );
    // At exact expiry boundary (expiresAt === now), token is expired and cleared.
    expect(store.take({ pathname: customPath, hash: "" }, hist, storage, t0 + ttlMs)).toBeNull();
    expect(storage.getItem(customKey)).toBeNull();

    // Unreadable JSON is dropped and treated as absent.
    storage.setItem(customKey, "{not-valid-json");
    expect(store.take({ pathname: customPath, hash: "" }, hist, storage, t0)).toBeNull();
    expect(storage.getItem(customKey)).toBeNull();
  });

  it("calls replaceState unconditionally on matching path and ignores other paths", () => {
    const store = createPendingInviteTokenStore({ path: customPath, storageKey: customKey });
    const storage = memoryStorage();
    const { hist, replaceState } = fakeHistory();

    expect(store.take({ pathname: "/other", hash: "#ignored" }, hist, storage)).toBeNull();
    expect(replaceState).not.toHaveBeenCalled();

    expect(store.take({ pathname: customPath, hash: "" }, hist, storage)).toBeNull();
    expect(store.take({ pathname: customPath, hash: "#" }, hist, storage)).toBeNull();
    expect(store.take({ pathname: customPath, hash: "#%E0%A4%A" }, hist, storage)).toBeNull();
    expect(replaceState).toHaveBeenCalledTimes(3);
  });

  it("tolerates throwing Storage implementations", () => {
    const store = createPendingInviteTokenStore({ path: customPath, storageKey: customKey });
    const brokenStorage = {
      getItem: () => {
        throw new Error("denied");
      },
      setItem: () => {
        throw new Error("quota");
      },
      removeItem: () => {
        throw new Error("denied");
      },
    } as unknown as Storage;
    const { hist } = fakeHistory();

    expect(store.take({ pathname: customPath, hash: "#still-works" }, hist, brokenStorage)).toBe(
      "still-works",
    );
    expect(store.take({ pathname: customPath, hash: "" }, hist, brokenStorage)).toBeNull();
    expect(() => store.clear(brokenStorage)).not.toThrow();
  });
});

describe("trip-invite-token wrapper stricter validation", () => {
  it("exports the expected 30-minute TTL constant", () => {
    expect(PENDING_TRIP_INVITE_TTL_MS).toBe(PENDING_INVITE_TTL_MS);
  });

  it("rejects empty stored trip invite tokens and clears them", () => {
    const storage = memoryStorage();
    const { hist, replaceState } = fakeHistory();
    const t0 = 20_000;

    storage.setItem(PENDING_TRIP_INVITE_KEY, JSON.stringify({ token: "", expiresAt: t0 + 60_000 }));

    expect(
      takeTripInviteToken({ pathname: TRIP_INVITE_PATH, hash: "" }, hist, storage, t0),
    ).toBeNull();
    expect(storage.getItem(PENDING_TRIP_INVITE_KEY)).toBeNull();
    expect(replaceState).toHaveBeenCalledWith(null, "", TRIP_INVITE_PATH);
  });

  it("rejects empty fragments and empty decoded tokens while still wiping history", () => {
    const storage = memoryStorage();
    const { hist, replaceState } = fakeHistory();

    expect(
      takeTripInviteToken({ pathname: TRIP_INVITE_PATH, hash: "#" }, hist, storage, 1_000),
    ).toBeNull();
    expect(storage.getItem(PENDING_TRIP_INVITE_KEY)).toBeNull();
    expect(replaceState).toHaveBeenCalledWith(null, "", TRIP_INVITE_PATH);

    vi.spyOn(globalThis, "decodeURIComponent").mockReturnValue("");
    expect(
      takeTripInviteToken({ pathname: TRIP_INVITE_PATH, hash: "#empty" }, hist, storage, 1_000),
    ).toBeNull();
    expect(storage.getItem(PENDING_TRIP_INVITE_KEY)).toBeNull();
    expect(replaceState).toHaveBeenCalledTimes(2);

    clearPendingTripInvite(storage);
  });
});
