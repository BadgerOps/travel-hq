import type { Context } from "hono";
import type { AppEnv } from "./index.js";
import { BookingRepo, type Booking } from "./repos/booking.js";
import { isValidLatitude, isValidLongitude, resolveGeocodableQuery } from "../shared/location.js";
import { tripScopeOf } from "./trip-authorization.js";

const DEFAULT_GEOCODING_USER_AGENT = "TravelHQ/1.0 (+https://thetravelhq.app)";
const DEFAULT_GEOCODE_TIMEOUT_MS = 4_000;
export const GEOCODE_RETRY_COOLDOWN_MS = 60_000;
const MAX_THROTTLE_ENTRIES = 2_000;

/**
 * Best-effort per-isolate cooldown for manual `POST /api/bookings/:id/geocode`
 * retries, keyed by `${householdId}:${bookingId}`.
 *
 * Because this is an in-memory Map scoped to a single Worker isolate, it does
 * not coordinate across isolates and resets on isolate eviction. Move to KV or
 * D1 if strict global rate limiting is needed later.
 */
const geocodeRetryTimestamps = new Map<string, number>();

export function resetGeocodeThrottleForTests(): void {
  geocodeRetryTimestamps.clear();
}

/**
 * Checks whether a manual geocode retry for `(householdId, bookingId)` is
 * currently throttled. Returns the remaining cooldown in whole seconds (> 0)
 * if throttled, or `0` after recording the attempt when allowed.
 */
export function claimGeocodeRetrySlot(
  householdId: string,
  bookingId: string,
  nowMs = Date.now(),
  cooldownMs = GEOCODE_RETRY_COOLDOWN_MS,
): number {
  const key = `${householdId}:${bookingId}`;
  const last = geocodeRetryTimestamps.get(key);
  if (last !== undefined) {
    const elapsed = nowMs - last;
    if (elapsed < cooldownMs) {
      return Math.max(1, Math.ceil((cooldownMs - elapsed) / 1000));
    }
  }
  if (geocodeRetryTimestamps.size >= MAX_THROTTLE_ENTRIES) {
    for (const [entryKey, ts] of geocodeRetryTimestamps) {
      if (nowMs - ts >= cooldownMs) geocodeRetryTimestamps.delete(entryKey);
    }
  }
  geocodeRetryTimestamps.set(key, nowMs);
  return 0;
}

export type GeocodedCoordinates = {
  latitude: number;
  longitude: number;
};

export type GeocodeOptions = {
  apiUrl?: string;
  userAgent?: string;
  timeoutMs?: number;
  fetchFn?: typeof globalThis.fetch;
};

/**
 * Resolves a street address or place name to WGS84 coordinates via an
 * operator-configured Nominatim-compatible search endpoint (`apiUrl`).
 *
 * Opt-in and fail-soft by design: when `apiUrl` is not configured, or on
 * timeouts, rate limits (429), network errors, and empty results, returns
 * `null` so booking creation and edits never send data to an unconfigured
 * third party and never fail or stall on geocoding latency.
 */
export async function geocodeAddress(
  query: string,
  options: GeocodeOptions = {},
): Promise<GeocodedCoordinates | null> {
  const trimmed = query.trim();
  if (!trimmed) return null;

  const baseUrl = options.apiUrl?.trim();
  if (!baseUrl) return null;

  const userAgent = options.userAgent?.trim() || DEFAULT_GEOCODING_USER_AGENT;
  const timeoutMs = options.timeoutMs ?? DEFAULT_GEOCODE_TIMEOUT_MS;
  const fetchFn = options.fetchFn ?? globalThis.fetch;

  let url: URL;
  try {
    url = new URL(baseUrl);
  } catch {
    return null;
  }
  url.searchParams.set("q", trimmed);
  url.searchParams.set("format", "jsonv2");
  url.searchParams.set("limit", "1");

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetchFn(url.toString(), {
      method: "GET",
      headers: {
        Accept: "application/json",
        "User-Agent": userAgent,
      },
      signal: controller.signal,
    });
    if (!res.ok) return null;
    const payload = (await res.json()) as unknown;
    if (!Array.isArray(payload) || payload.length === 0) return null;
    const first = payload[0] as { lat?: unknown; lon?: unknown } | undefined;
    if (!first) return null;
    const lat = typeof first.lat === "number" ? first.lat : Number.parseFloat(String(first.lat));
    const lon = typeof first.lon === "number" ? first.lon : Number.parseFloat(String(first.lon));
    if (!isValidLatitude(lat) || !isValidLongitude(lon)) return null;
    return { latitude: lat, longitude: lon };
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Geocoding is strictly opt-in: disabled unless `GEOCODING_API_URL` is
 * configured (and not explicitly disabled via `GEOCODING_DISABLED=true`).
 */
export function isGeocodingEnabled(c: Context<AppEnv>): boolean {
  if (c.env.GEOCODING_DISABLED === "true") return false;
  return Boolean(c.env.GEOCODING_API_URL?.trim());
}

function locationSnapshotOf(booking: Booking) {
  return {
    kind: booking.kind,
    title: booking.title,
    location: booking.location,
    detailsJson: JSON.stringify(booking.details),
  };
}

/**
 * Resolves and persists coordinates for a booking, returning the updated
 * booking if coordinates were written (or the unchanged booking otherwise).
 */
export async function geocodeAndPersistBooking(
  c: Context<AppEnv>,
  booking: Booking,
  options: { onlyIfUnmapped?: boolean } = {},
): Promise<Booking> {
  if (!isGeocodingEnabled(c)) return booking;
  const query = resolveGeocodableQuery(booking);
  if (!query) return booking;

  const expectedSnapshot = locationSnapshotOf(booking);
  const coords = await geocodeAddress(query, {
    apiUrl: c.env.GEOCODING_API_URL,
    userAgent: c.env.GEOCODING_USER_AGENT,
    fetchFn: c.get("geocodeFetch"),
  });
  if (!coords) return booking;

  const repo = new BookingRepo(c.get("db"), tripScopeOf(c), c.get("ring"));
  const updated = await repo.setCoordinates(booking.id, coords.latitude, coords.longitude, {
    onlyIfUnmapped: options.onlyIfUnmapped,
    expectedSnapshot,
  });
  if (updated) return updated;
  return (await repo.findById(booking.id)) ?? booking;
}

/**
 * Schedules geocoding in the background via Cloudflare's `executionCtx.waitUntil`
 * so booking creation and updates return immediately without blocking on
 * external geocoding latency.
 *
 * Uses `onlyIfUnmapped: true` + `expectedSnapshot` so a stale background result
 * can never overwrite manually placed coordinates or an address edited after
 * geocoding began.
 */
export function scheduleBookingGeocode(c: Context<AppEnv>, booking: Booking): void {
  if (!isGeocodingEnabled(c)) return;
  if (booking.ownedByViewer === false) return;
  if (
    booking.latitude !== null &&
    booking.latitude !== undefined &&
    booking.longitude !== null &&
    booking.longitude !== undefined
  ) {
    return;
  }
  const query = resolveGeocodableQuery(booking);
  if (!query) return;

  const customFetch = c.get("geocodeFetch");
  let ctx: { waitUntil(promise: Promise<unknown>): void } | null = null;
  try {
    ctx = c.executionCtx;
  } catch {
    ctx = null;
  }

  // Never fire untracked live network requests in unit tests that invoke
  // `app.request()` without a Worker ExecutionContext or injected `geocodeFetch`.
  if (!ctx && !customFetch) return;

  const work = geocodeAndPersistBooking(c, booking, { onlyIfUnmapped: true }).catch(
    () => undefined,
  );
  if (ctx) {
    ctx.waitUntil(work);
  } else {
    void work;
  }
}
