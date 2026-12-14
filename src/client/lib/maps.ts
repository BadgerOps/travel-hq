import { useSyncExternalStore } from "react";
import {
  hasValidCoordinates,
  resolveBookingAddress,
  type LocationResolvableBooking,
} from "../../shared/location.js";

export type MapProvider = "google" | "apple";

export type MapTarget = {
  address?: string | null;
  latitude?: number | null;
  longitude?: number | null;
  label?: string | null;
};

const STORAGE_KEY = "travelhq.mapProvider";
const MAX_GOOGLE_WAYPOINTS = 9;

const listeners = new Set<() => void>();
let cachedProvider: MapProvider | null = null;

/**
 * Detects iOS / iPadOS / macOS browsers where native Apple Maps is available.
 */
export function isApplePlatform(
  userAgent = typeof navigator !== "undefined" ? navigator.userAgent : "",
  platform = typeof navigator !== "undefined" ? navigator.platform : "",
): boolean {
  const combined = `${userAgent} ${platform}`;
  return /iPhone|iPad|iPod|Macintosh|Mac OS X/i.test(combined);
}

function readStoredProvider(): MapProvider | null {
  try {
    const raw = globalThis.localStorage?.getItem(STORAGE_KEY);
    if (raw === "google" || raw === "apple") return raw;
  } catch {
    // Storage unavailable (private mode or non-browser test).
  }
  return null;
}

export function getMapProvider(): MapProvider {
  if (cachedProvider) return cachedProvider;
  const stored = readStoredProvider();
  cachedProvider = stored ?? "google";
  return cachedProvider;
}

export function setMapProvider(provider: MapProvider): void {
  cachedProvider = provider;
  try {
    globalThis.localStorage?.setItem(STORAGE_KEY, provider);
  } catch {
    // Fall back to in-memory preference.
  }
  for (const listener of listeners) listener();
}

export function resetMapProviderForTests(provider: MapProvider | null = null): void {
  cachedProvider = provider;
  try {
    if (provider === null) globalThis.localStorage?.removeItem(STORAGE_KEY);
    else globalThis.localStorage?.setItem(STORAGE_KEY, provider);
  } catch {
    // Ignore storage errors in tests.
  }
  for (const listener of listeners) listener();
}

function subscribeProvider(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function useMapProvider(): [MapProvider, (next: MapProvider) => void] {
  const provider = useSyncExternalStore<MapProvider>(
    subscribeProvider,
    getMapProvider,
    () => "google",
  );
  return [provider, setMapProvider];
}

/**
 * Formats a target as "lat,lng" when valid coordinates exist, or its trimmed
 * address string otherwise. Returns null if the target is not mappable.
 */
export function formatMapQuery(target: MapTarget): string | null {
  if (hasValidCoordinates(target)) {
    return `${target.latitude},${target.longitude}`;
  }
  const address = target.address?.trim();
  return address && address.length > 0 ? address : null;
}

/**
 * Extracts a mappable target from a booking, combining resolved address text
 * and optional geocoded coordinates. Returns null if the booking has neither.
 */
export function bookingMapTarget(booking: LocationResolvableBooking): MapTarget | null {
  const address = resolveBookingAddress(booking);
  const hasCoords = hasValidCoordinates(booking);
  if (!address && !hasCoords) return null;
  return {
    address,
    latitude: hasCoords ? booking.latitude : null,
    longitude: hasCoords ? booking.longitude : null,
    label: booking.title,
  };
}

/**
 * Builds a one-tap turn-by-turn directions URL for Google Maps (default) or
 * Apple Maps. Prefers exact coordinates when stored and degrades cleanly to
 * the resolved street address otherwise.
 */
export function buildDirectionsUrl(
  target: MapTarget,
  provider: MapProvider = getMapProvider(),
): string | null {
  const query = formatMapQuery(target);
  if (!query) return null;

  if (provider === "apple") {
    const params = new URLSearchParams({ daddr: query });
    const label = target.label?.trim() || target.address?.trim();
    if (hasValidCoordinates(target) && label) {
      params.set("q", label);
    }
    return `https://maps.apple.com/?${params.toString()}`;
  }

  const params = new URLSearchParams({
    api: "1",
    destination: query,
  });
  return `https://www.google.com/maps/dir/?${params.toString()}`;
}

/**
 * Builds a multi-stop Google Maps directions URL from chronologically ordered
 * stops (origin -> waypoints -> destination). Returns null when fewer than two
 * distinct mappable stops are available.
 */
export function buildMultiStopRouteUrl(stops: MapTarget[]): string | null {
  const queries: string[] = [];
  for (const stop of stops) {
    const query = formatMapQuery(stop);
    if (!query) continue;
    // Avoid consecutive duplicate legs (e.g. two adjacent bookings at the same venue).
    if (queries[queries.length - 1] === query) continue;
    queries.push(query);
  }
  if (queries.length < 2) return null;

  const origin = queries[0]!;
  const destination = queries[queries.length - 1]!;
  const middle = queries.slice(1, -1).slice(0, MAX_GOOGLE_WAYPOINTS);

  const params = new URLSearchParams({
    api: "1",
    origin,
    destination,
  });
  if (middle.length > 0) {
    params.set("waypoints", middle.join("|"));
  }
  return `https://www.google.com/maps/dir/?${params.toString()}`;
}
