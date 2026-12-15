import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import L from "leaflet";
import { TripMapTab } from "../../../src/client/trip/TripMapTab.js";
import type { Booking, ItineraryDay, Person, Trip } from "../../../src/client/api/types.js";
import { resetMapProviderForTests } from "../../../src/client/lib/maps.js";

const mockMapInstance = {
  setView: vi.fn().mockReturnThis(),
  panTo: vi.fn(),
  fitBounds: vi.fn(),
  zoomIn: vi.fn(),
  zoomOut: vi.fn(),
  remove: vi.fn(),
};
const mockLayerGroup = {
  addTo: vi.fn().mockReturnThis(),
  clearLayers: vi.fn(),
};

vi.mock("leaflet", () => {
  const L = {
    map: vi.fn(() => mockMapInstance),
    tileLayer: vi.fn(() => ({ addTo: vi.fn() })),
    layerGroup: vi.fn(() => mockLayerGroup),
    divIcon: vi.fn((opts: unknown) => opts),
    marker: vi.fn(() => ({
      on: vi.fn().mockReturnThis(),
      addTo: vi.fn().mockReturnThis(),
    })),
    polyline: vi.fn(() => ({ addTo: vi.fn() })),
    latLngBounds: vi.fn((pts: unknown) => pts),
  };
  return { default: L, ...L };
});

const geocodingEnabledState = { value: true };
vi.mock("../../../src/client/api/identity.js", () => ({
  useCanWrite: () => true,
  useGeocodingEnabled: () => geocodingEnabledState.value,
}));

const offlineState = { value: false };
vi.mock("../../../src/client/lib/connectivity.js", () => ({
  useIsOffline: () => offlineState.value,
}));

const trip = {
  id: "trip-kyoto",
  title: "Kyoto Autumn Trip",
  destination: "Kyoto, Japan",
  startsOn: "2026-10-09",
  endsOn: "2026-10-14",
  status: "planning" as const,
  notes: null,
  photoUrl: null,
  createdAt: "2026-09-01T00:00:00Z",
} as unknown as Trip;

const people = [
  { id: "p-maya", displayName: "Maya" },
  { id: "p-sam", displayName: "Sam" },
] as unknown as Person[];

function makeBooking(overrides: Partial<Booking> & { id: string; title: string }): Booking {
  return {
    tripId: trip.id,
    kind: "activity",
    status: "booked",
    startsAt: "2026-10-09T00:00:00.000Z",
    startsAtTz: "Asia/Tokyo",
    endsAt: null,
    endsAtTz: null,
    location: null,
    latitude: null,
    longitude: null,
    geocodedAt: null,
    confirmationNumberMasked: null,
    costCents: null,
    pointsUsed: null,
    pointsProgram: null,
    details: {},
    personIds: ["p-maya", "p-sam"],
    createdAt: "2026-09-01T00:00:00Z",
    ...overrides,
  } as Booking;
}

const fushimi = makeBooking({
  id: "b-fushimi",
  title: "Fushimi Inari Taisha Tour",
  location: "Kyoto Station Hachijo Exit",
  latitude: 34.9671,
  longitude: 135.7727,
  confirmationNumberMasked: "••••4821",
  personIds: ["p-maya", "p-sam"],
});

const nishiki = makeBooking({
  id: "b-nishiki",
  title: "Nishiki Market Food Walk",
  status: "planned",
  startsAt: "2026-10-09T04:30:00.000Z",
  location: "Nishikikoji-dori, Nakagyo Ward",
  latitude: 35.005,
  longitude: 135.7649,
  personIds: ["p-maya"],
});

const hotel = makeBooking({
  id: "b-hotel",
  kind: "hotel",
  title: "Hotel The Mitsui Kyoto",
  startsAt: "2026-10-09T06:00:00.000Z",
  location: "284 Nijoaburanokojicho, Nakagyo Ward",
  latitude: 35.0135,
  longitude: 135.7518,
  personIds: ["p-maya", "p-sam"],
});

const flight = makeBooking({
  id: "b-flight",
  kind: "flight",
  title: "Flight JL 001 (SFO -> KIX)",
  location: "SFO -> KIX",
  latitude: null,
  longitude: null,
  personIds: ["p-maya", "p-sam"],
});

const unmappedCafe = makeBooking({
  id: "b-cafe",
  kind: "restaurant",
  title: "Kissa Master Kyoto",
  startsAt: "2026-10-10T01:00:00.000Z",
  location: "Sakyo Ward, Kyoto",
  latitude: null,
  longitude: null,
  personIds: ["p-sam"],
});

const days: ItineraryDay[] = [
  { date: "2026-10-09", bookings: [fushimi, nishiki, hotel, flight] },
  { date: "2026-10-10", bookings: [unmappedCafe] },
];

function makeApi(overrides: Record<string, unknown> = {}) {
  return {
    trips: {
      itinerary: vi.fn(async (_tripId: string, pid?: string) => {
        if (!pid) return days;
        return days
          .map((d) => ({
            ...d,
            bookings: d.bookings.filter((b) => b.personIds.includes(pid)),
          }))
          .filter((d) => d.bookings.length > 0);
      }),
    },
    bookings: {
      geocode: vi.fn(async () => ({ ...unmappedCafe, latitude: 35.03, longitude: 135.78 })),
      update: vi.fn(async () => ({ ...unmappedCafe, latitude: 35.03, longitude: 135.78 })),
    },
    ...overrides,
  };
}

beforeEach(() => {
  offlineState.value = false;
  geocodingEnabledState.value = true;
  resetMapProviderForTests("google");
  vi.stubEnv("VITE_MAP_TILE_URL", "https://tiles.example/{z}/{x}/{y}.png");
  vi.clearAllMocks();
});

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("TripMapTab", () => {
  it("renders mapped stops, filters by day and traveler, opens popover, and toggles map provider", async () => {
    const user = userEvent.setup();
    const api = makeApi();
    const onBookingClick = vi.fn();

    render(
      <TripMapTab
        trip={trip}
        bookings={[fushimi, nishiki, hotel, flight, unmappedCafe]}
        people={people}
        api={api as never}
        onBookingClick={onBookingClick}
      />,
    );

    expect(await screen.findByText("3 mapped stops")).toBeInTheDocument();
    expect(L.tileLayer).toHaveBeenCalledWith(
      "https://tiles.example/{z}/{x}/{y}.png",
      expect.any(Object),
    );
    expect(screen.getByRole("button", { name: /Fushimi Inari Taisha Tour/i })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /Nishiki Market Food Walk/i })).toBeInTheDocument();
    expect(screen.getByText("(Planned)")).toBeInTheDocument();

    // Multi-stop route link is present when 2+ mappable stops exist
    const routeLink = screen.getByRole("link", { name: /Open day route in Maps/i });
    expect(routeLink.getAttribute("href")).toContain("https://www.google.com/maps/dir/");

    // Selecting a stop opens the popover with Directions and View details
    await user.click(screen.getByRole("button", { name: /Hotel The Mitsui Kyoto/i }));
    const popover = screen.getByTestId("map-stop-popover");
    expect(within(popover).getByText("Hotel The Mitsui Kyoto")).toBeInTheDocument();
    expect(within(popover).getByText("284 Nijoaburanokojicho, Nakagyo Ward")).toBeInTheDocument();
    expect(
      within(popover).getByRole("link", { name: "Directions" }).getAttribute("href"),
    ).toContain("https://www.google.com/maps/dir/");

    // Switching to Apple Maps updates Directions URL
    await user.click(screen.getByRole("button", { name: "Apple Maps" }));
    expect(
      within(popover).getByRole("link", { name: "Directions" }).getAttribute("href"),
    ).toContain("https://maps.apple.com/");

    // Clicking View details opens the booking detail dialog callback
    await user.click(within(popover).getByRole("button", { name: "View details" }));
    expect(onBookingClick).toHaveBeenCalledWith(hotel);

    // Filtering by traveler Sam removes Maya-only stop (Nishiki Market)
    await user.click(screen.getByRole("button", { name: "Sam" }));
    await waitFor(() => {
      expect(screen.getByText("2 mapped stops")).toBeInTheDocument();
    });
    expect(screen.queryByText(/Nishiki Market Food Walk/)).not.toBeInTheDocument();

    // Filtering by day Sat Oct 10 shows only unmappedCafe in unmapped stops
    await user.click(screen.getByRole("button", { name: /Oct 10/i }));
    expect(screen.getByText("0 mapped stops")).toBeInTheDocument();
    const unmapped = screen.getByTestId("unmapped-stops");
    expect(within(unmapped).getByText("Kissa Master Kyoto")).toBeInTheDocument();
  });

  it("supports retrying geocoding and setting manual coordinates for unmapped stops", async () => {
    const user = userEvent.setup();
    const api = makeApi();
    const onBookingUpdated = vi.fn();

    render(
      <TripMapTab
        trip={trip}
        bookings={[unmappedCafe]}
        people={people}
        api={api as never}
        onBookingUpdated={onBookingUpdated}
      />,
    );

    const unmapped = await screen.findByTestId("unmapped-stops");
    const cafeItem = within(unmapped).getByText("Kissa Master Kyoto").closest("li");
    expect(cafeItem).not.toBeNull();
    // Unmapped stop with address still exposes an external map search link
    expect(
      within(cafeItem as HTMLElement)
        .getByRole("link", { name: /Directions/i })
        .getAttribute("href"),
    ).toContain("Sakyo+Ward%2C+Kyoto");

    // Retry geocoding calls api.bookings.geocode
    await user.click(within(cafeItem as HTMLElement).getByRole("button", { name: /Retry/i }));
    expect(api.bookings.geocode).toHaveBeenCalledWith("b-cafe");
    expect(onBookingUpdated).toHaveBeenCalledTimes(1);

    // Manual coordinate entry calls api.bookings.update
    await user.click(within(cafeItem as HTMLElement).getByRole("button", { name: "Set pin" }));
    await user.type(screen.getByLabelText("Latitude for Kissa Master Kyoto"), "35.03");
    await user.type(screen.getByLabelText("Longitude for Kissa Master Kyoto"), "135.78");
    await user.click(within(cafeItem as HTMLElement).getByRole("button", { name: "Save" }));
    expect(api.bookings.update).toHaveBeenCalledWith("b-cafe", {
      latitude: 35.03,
      longitude: 135.78,
    });
  });

  it("renders a graceful offline fallback while keeping cached stops and addresses readable", async () => {
    offlineState.value = true;
    const api = makeApi();

    render(
      <TripMapTab
        trip={trip}
        bookings={[fushimi, hotel, flight]}
        people={people}
        api={api as never}
      />,
    );

    expect(await screen.findByTestId("map-offline-fallback")).toBeInTheDocument();
    expect(screen.getByText("Map tiles unavailable offline")).toBeInTheDocument();
    expect(screen.queryByTestId("leaflet-map-container")).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: /Hotel The Mitsui Kyoto/i })).toBeInTheDocument();
    expect(screen.getByText(/284 Nijoaburanokojicho, Nakagyo Ward/)).toBeInTheDocument();
  });

  it("does not load default third-party tiles when VITE_MAP_TILE_URL is unset", async () => {
    vi.stubEnv("VITE_MAP_TILE_URL", "");
    const api = makeApi();

    render(
      <TripMapTab
        trip={trip}
        bookings={[fushimi, hotel, flight]}
        people={people}
        api={api as never}
      />,
    );

    expect(await screen.findByTestId("map-tiles-unconfigured")).toBeInTheDocument();
    expect(screen.getByText("Map unavailable")).toBeInTheDocument();
    expect(screen.queryByText(/VITE_MAP_TILE_URL/)).not.toBeInTheDocument();
    expect(screen.queryByTestId("leaflet-map-container")).not.toBeInTheDocument();
    expect(L.tileLayer).not.toHaveBeenCalled();
    expect(screen.getByRole("button", { name: /Hotel The Mitsui Kyoto/i })).toBeInTheDocument();
  });

  it("hides the Retry button when server-side geocoding is disabled", async () => {
    geocodingEnabledState.value = false;
    const api = makeApi();

    render(<TripMapTab trip={trip} bookings={[unmappedCafe]} people={people} api={api as never} />);

    const unmapped = await screen.findByTestId("unmapped-stops");
    const cafeItem = within(unmapped).getByText("Kissa Master Kyoto").closest("li") as HTMLElement;
    expect(cafeItem).not.toBeNull();
    expect(within(unmapped).queryByRole("button", { name: /Retry/i })).not.toBeInTheDocument();
    expect(within(cafeItem).getByRole("button", { name: "Set pin" })).toBeInTheDocument();
    expect(within(cafeItem).getByRole("link", { name: /Directions/i })).toBeInTheDocument();
  });
});
