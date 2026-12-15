/**
 * Shared location/address resolution for bookings.
 *
 * Used by both the server geocoder (src/server/geocoding.ts) and the client
 * map/directions surfaces (Map tab, BookingDetailDialog, SharedAgenda,
 * OverviewTab, TravelPacketTab) so every view agrees on which address string
 * represents a booking.
 */

export type LocationResolvableBooking = {
  kind: string;
  title: string;
  location: string | null;
  latitude?: number | null;
  longitude?: number | null;
  details: unknown;
};

function asRecord(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function cleanText(value: unknown): string | null {
  return typeof value === "string" && value.trim() !== "" ? value.trim() : null;
}

/**
 * Resolves the best human-readable street address or place query for a booking:
 *   1. `details.address`
 *   2. `details.pickupLocation`
 *   3. `booking.location`
 *   4. `details.dropoffLocation`
 * Prefixes `details.propertyName` or `details.venue` when it adds context not
 * already in the address or booking title.
 */
export function resolveBookingAddress(booking: LocationResolvableBooking): string | null {
  const d = asRecord(booking.details);
  const address =
    cleanText(d.address) ??
    cleanText(d.pickupLocation) ??
    cleanText(booking.location) ??
    cleanText(d.dropoffLocation);
  const name = cleanText(d.propertyName) ?? cleanText(d.venue);
  if (address && name && !address.includes(name) && name !== booking.title) {
    return `${name}, ${address}`;
  }
  return address ?? (name && name !== booking.title ? name : null);
}

/**
 * Resolves a geocodable query string for automatic server-side geocoding.
 * Flights with only an airport route string (e.g. "SFO -> KIX") are skipped
 * unless they carry an explicit address or non-route location.
 */
export function resolveGeocodableQuery(booking: LocationResolvableBooking): string | null {
  if (booking.kind === "flight") {
    const d = asRecord(booking.details);
    const explicitAddress = cleanText(d.address);
    if (explicitAddress) return explicitAddress;
    return null;
  }
  return resolveBookingAddress(booking);
}

export function isValidLatitude(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= -90 && value <= 90;
}

export function isValidLongitude(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= -180 && value <= 180;
}

export function hasValidCoordinates(
  booking: Pick<LocationResolvableBooking, "latitude" | "longitude">,
): booking is { latitude: number; longitude: number } {
  return isValidLatitude(booking.latitude) && isValidLongitude(booking.longitude);
}
