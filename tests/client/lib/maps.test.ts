import { describe, it, expect, beforeEach } from "vitest";
import {
  hasValidCoordinates,
  isValidLatitude,
  isValidLongitude,
  resolveBookingAddress,
  resolveGeocodableQuery,
} from "../../../src/shared/location.js";
import {
  bookingMapTarget,
  buildDirectionsUrl,
  buildMultiStopRouteUrl,
  getMapProvider,
  isApplePlatform,
  resetMapProviderForTests,
  setMapProvider,
} from "../../../src/client/lib/maps.js";

beforeEach(() => {
  resetMapProviderForTests(null);
});

describe("shared location resolution", () => {
  it("resolves address priority: details.address > details.pickupLocation > location > dropoffLocation", () => {
    expect(
      resolveBookingAddress({
        kind: "hotel",
        title: "Hotel The Mitsui Kyoto",
        location: "Kyoto",
        details: { address: "284 Nijoaburanokojicho, Nakagyo Ward" },
      }),
    ).toBe("284 Nijoaburanokojicho, Nakagyo Ward");

    expect(
      resolveBookingAddress({
        kind: "activity",
        title: "Fushimi Inari Taisha Tour",
        location: "Kyoto",
        details: { pickupLocation: "Kyoto Station Hachijo Exit" },
      }),
    ).toBe("Kyoto Station Hachijo Exit");

    expect(
      resolveBookingAddress({
        kind: "activity",
        title: "Nishiki Market Food Walk",
        location: "Nishikikoji-dori, Nakagyo Ward",
        details: {},
      }),
    ).toBe("Nishikikoji-dori, Nakagyo Ward");

    expect(
      resolveBookingAddress({
        kind: "car",
        title: "Rental car",
        location: null,
        details: { dropoffLocation: "Kansai International Airport" },
      }),
    ).toBe("Kansai International Airport");
  });

  it("prefixes venue or propertyName when it adds context distinct from title and address", () => {
    expect(
      resolveBookingAddress({
        kind: "hotel",
        title: "Kyoto stay",
        location: null,
        details: { propertyName: "Hotel The Mitsui Kyoto", address: "284 Nijoaburanokojicho" },
      }),
    ).toBe("Hotel The Mitsui Kyoto, 284 Nijoaburanokojicho");

    // Does not duplicate when propertyName matches booking title
    expect(
      resolveBookingAddress({
        kind: "hotel",
        title: "Hotel The Mitsui Kyoto",
        location: null,
        details: { propertyName: "Hotel The Mitsui Kyoto", address: "284 Nijoaburanokojicho" },
      }),
    ).toBe("284 Nijoaburanokojicho");
  });

  it("skips flight route strings during automatic geocoding unless an explicit address exists", () => {
    expect(
      resolveGeocodableQuery({
        kind: "flight",
        title: "Flight JL 001",
        location: "SFO -> KIX",
        details: {},
      }),
    ).toBeNull();

    expect(
      resolveGeocodableQuery({
        kind: "flight",
        title: "Flight JL 001",
        location: "SFO -> KIX",
        details: { address: "Kansai International Airport Terminal 1" },
      }),
    ).toBe("Kansai International Airport Terminal 1");
  });

  it("validates latitude and longitude bounds", () => {
    expect(isValidLatitude(35.0116)).toBe(true);
    expect(isValidLatitude(-90)).toBe(true);
    expect(isValidLatitude(90.1)).toBe(false);
    expect(isValidLongitude(135.7681)).toBe(true);
    expect(isValidLongitude(181)).toBe(false);
    expect(hasValidCoordinates({ latitude: 35.01, longitude: 135.76 })).toBe(true);
    expect(hasValidCoordinates({ latitude: 35.01, longitude: null })).toBe(false);
  });
});

describe("maps URL generation and provider preference", () => {
  it("builds Google Maps and Apple Maps single-stop URLs preferring coordinates over address", () => {
    const coordTarget = {
      latitude: 35.0135,
      longitude: 135.7518,
      address: "284 Nijoaburanokojicho, Nakagyo Ward",
      label: "Hotel The Mitsui Kyoto",
    };

    expect(buildDirectionsUrl(coordTarget, "google")).toBe(
      "https://www.google.com/maps/dir/?api=1&destination=35.0135%2C135.7518",
    );
    expect(buildDirectionsUrl(coordTarget, "apple")).toBe(
      "https://maps.apple.com/?daddr=35.0135%2C135.7518&q=Hotel+The+Mitsui+Kyoto",
    );

    const addressOnly = { address: "Nishikikoji-dori, Nakagyo Ward" };
    expect(buildDirectionsUrl(addressOnly, "google")).toBe(
      "https://www.google.com/maps/dir/?api=1&destination=Nishikikoji-dori%2C+Nakagyo+Ward",
    );
    expect(buildDirectionsUrl(addressOnly, "apple")).toBe(
      "https://maps.apple.com/?daddr=Nishikikoji-dori%2C+Nakagyo+Ward",
    );

    expect(buildDirectionsUrl({ address: "   " }, "google")).toBeNull();
  });

  it("builds multi-stop Google Maps routes with origin, waypoints, destination, and deduplication", () => {
    expect(buildMultiStopRouteUrl([])).toBeNull();
    expect(buildMultiStopRouteUrl([{ address: "Only One Stop" }])).toBeNull();

    // Consecutive duplicates collapse to one stop -> null
    expect(
      buildMultiStopRouteUrl([{ address: "Same Place" }, { address: "Same Place" }]),
    ).toBeNull();

    const twoStop = buildMultiStopRouteUrl([
      { latitude: 34.9671, longitude: 135.7727 },
      { latitude: 35.0135, longitude: 135.7518 },
    ]);
    expect(twoStop).toBe(
      "https://www.google.com/maps/dir/?api=1&origin=34.9671%2C135.7727&destination=35.0135%2C135.7518",
    );

    const threeStop = buildMultiStopRouteUrl([
      { address: "Kyoto Station Hachijo Exit" },
      { address: "Nishikikoji-dori, Nakagyo Ward" },
      { latitude: 35.0135, longitude: 135.7518 },
    ]);
    expect(threeStop).toContain("origin=Kyoto+Station+Hachijo+Exit");
    expect(threeStop).toContain("waypoints=Nishikikoji-dori%2C+Nakagyo+Ward");
    expect(threeStop).toContain("destination=35.0135%2C135.7518");
  });

  it("extracts bookingMapTarget and persists provider preference", () => {
    expect(
      bookingMapTarget({
        kind: "activity",
        title: "No location",
        location: null,
        details: {},
      }),
    ).toBeNull();

    expect(getMapProvider()).toBe("google");
    setMapProvider("apple");
    expect(getMapProvider()).toBe("apple");

    expect(
      isApplePlatform("Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X)", "iPhone"),
    ).toBe(true);
    expect(isApplePlatform("Mozilla/5.0 (X11; Linux x86_64)", "Linux x86_64")).toBe(false);
  });
});
