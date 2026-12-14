import type { Context } from "hono";
import type { AppEnv } from "./index.js";
import { BookingRepo, type Booking } from "./repos/booking.js";
import { isValidLatitude, isValidLongitude, resolveGeocodableQuery } from "../shared/location.js";
import { tripScopeOf } from "./trip-authorization.js";

const DEFAULT_GEOCODING_API_URL = "https://nominatim.openstreetmap.org/search";
const DEFAULT_GEOCODING_USER_AGENT = "TravelHQ/1.0 (+https://thetravelhq.app)";
const DEFAULT_GEOCODE_TIMEOUT_MS = 4_000;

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
 * Resolves a street address or place name to WGS84 coordinates via a
 * Nominatim-compatible search endpoint.
 *
 * Fail-soft by design: timeouts, rate limits (429), network errors, and empty
 * results return `null` so booking creation and edits never fail or stall on
 * geocoding latency.
 */
export async function geocodeAddress(
  query: string,
  options: GeocodeOptions = {},
): Promise<GeocodedCoordinates | null> {
  const trimmed = query.trim();
  if (!trimmed) return null;

  const baseUrl = options.apiUrl?.trim() || DEFAULT_GEOCODING_API_URL;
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

export function isGeocodingEnabled(c: Context<AppEnv>): boolean {
  // Tests can inject a fake fetch even when GEOCODING_DISABLED is set in wrangler.test.toml.
  if (c.get("geocodeFetch")) return true;
  return c.env.GEOCODING_DISABLED !== "true";
}

/**
 * Resolves and persists coordinates for a booking, returning the updated
 * booking if coordinates were written (or the unchanged booking otherwise).
 */
export async function geocodeAndPersistBooking(
  c: Context<AppEnv>,
  booking: Booking,
): Promise<Booking> {
  if (!isGeocodingEnabled(c)) return booking;
  const query = resolveGeocodableQuery(booking);
  if (!query) return booking;

  const coords = await geocodeAddress(query, {
    apiUrl: c.env.GEOCODING_API_URL,
    userAgent: c.env.GEOCODING_USER_AGENT,
    fetchFn: c.get("geocodeFetch"),
  });
  if (!coords) return booking;

  const repo = new BookingRepo(c.get("db"), tripScopeOf(c), c.get("ring"));
  return (await repo.setCoordinates(booking.id, coords.latitude, coords.longitude)) ?? booking;
}

/**
 * Schedules geocoding in the background via Cloudflare's `executionCtx.waitUntil`
 * so booking creation and updates return immediately without blocking on
 * external geocoding latency.
 */
export function scheduleBookingGeocode(c: Context<AppEnv>, booking: Booking): void {
  if (!isGeocodingEnabled(c)) return;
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

  const work = geocodeAndPersistBooking(c, booking).catch(() => undefined);
  if (ctx) {
    ctx.waitUntil(work);
  } else {
    void work;
  }
}
