import { describe, it, expect, vi } from "vitest";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { Router } from "wouter";
import { memoryLocation } from "wouter/memory-location";
import { Home } from "../../../src/client/pages/Home.js";
import { ApiError } from "../../../src/client/api/client.js";
import { IdentityProvider } from "../../../src/client/api/identity.js";
import { LiveAnnouncerProvider } from "../../../src/client/components/LiveAnnouncer.js";

const TRIP_ACTIVE = {
  id: "t1",
  title: "Mary & Winter Wedding",
  destination: "Guerneville, CA",
  startsOn: "2026-10-09",
  endsOn: "2026-10-11",
  status: "active" as const,
  notes: null,
  photoUrl: null,
};

// `planning`, not the vestigial `active` this fixture used to carry: stored
// `active` now forces the active state regardless of dates (resolveTripState),
// and the idle-hero case below is specifically about a trip whose DATES are in
// the future with nobody having forced anything.
const TRIP_FUTURE = {
  ...TRIP_ACTIVE,
  startsOn: "2027-01-01",
  endsOn: "2027-01-05",
  status: "planning" as const,
};

function booking(over: Record<string, unknown> = {}) {
  return {
    id: "b1",
    tripId: "t1",
    kind: "flight",
    title: "DL1422 BOI → ATL",
    location: null,
    startsAt: "2026-10-09T15:00:00Z",
    startsAtTz: "America/Boise",
    endsAt: "2026-10-09T21:15:00Z",
    endsAtTz: "America/New_York",
    confirmationNumberMasked: "••••X4T2",
    costCents: 42000,
    pointsUsed: null,
    pointsProgram: null,
    status: "booked" as const,
    details: {},
    personIds: ["p-badger"],
    ...over,
  };
}

const BOOKING = booking();
const PEOPLE = [{ id: "p-badger", displayName: "Badger" }];

/**
 * `days` is what GET /api/trips/:id/itinerary returns: bookings already
 * grouped into calendar days in each booking's own timezone, by the server.
 */
function renderHome(
  trips: unknown[],
  days: unknown[],
  today: string,
  now = new Date(`${today}T12:00:00Z`),
  overrides: Record<string, unknown> = {},
) {
  const flatBookings = days.flatMap((d) => (d as { bookings: unknown[] }).bookings);
  const bookingsByTrip = Object.fromEntries(
    (trips as { id: string }[]).map((trip) => [
      trip.id,
      flatBookings.filter((b) => (b as { tripId?: string }).tripId === trip.id),
    ]),
  );
  const api = {
    me: vi.fn(async () => {
      throw new Error("not used");
    }),
    trips: {
      list: vi.fn(async () => trips),
      summaries: vi.fn(async () => ({ trips, bookingsByTrip })),
      bookings: vi.fn(async () => flatBookings),
      itinerary: vi.fn(async () => days),
      revealConfirmation: vi.fn(async () => ({ value: "ABCDX4T2" })),
    },
    people: { list: vi.fn(async () => PEOPLE), reveal: vi.fn() },
    imports: {
      pending: vi.fn(async () => []),
      createTrip: vi.fn(),
    },
    ...overrides,
  };
  const { hook } = memoryLocation({ path: "/" });
  const rendered = render(
    <LiveAnnouncerProvider>
      <Router hook={hook}>
        <Home api={api as never} today={today} now={now} />
      </Router>
    </LiveAnnouncerProvider>,
  );
  return { ...rendered, api, hook };
}

describe("Home", () => {
  it("shows the active hero when a trip covers today", async () => {
    renderHome(
      [TRIP_ACTIVE],
      [{ date: "2026-10-09", bookings: [BOOKING] }],
      "2026-10-09",
      new Date("2026-10-09T14:20:00Z"),
    );
    const kicker = await screen.findByText(/NEXT UP · IN 40 MIN/i);
    // Scoped to the hero: the trip card's day teaser repeats booking titles.
    const hero = kicker.closest(".hero-active") as HTMLElement;
    expect(within(hero).getByText("DL1422 BOI → ATL")).toBeInTheDocument();
  });

  it("never shows a departed booking as next up", async () => {
    // Mid-trip: one booking this morning that has already happened, one
    // tonight that has not. Sorting the whole trip and taking [0] picks the
    // wrong one and labels it "NOW".
    const past = booking({
      id: "b-past",
      title: "Breakfast at the inn",
      startsAt: "2026-10-10T14:00:00Z",
    });
    const next = booking({
      id: "b-next",
      title: "Rehearsal dinner",
      startsAt: "2026-10-10T23:00:00Z",
    });
    renderHome(
      [TRIP_ACTIVE],
      [{ date: "2026-10-10", bookings: [past, next] }],
      "2026-10-10",
      new Date("2026-10-10T18:00:00Z"),
    );

    // Scoped to the hero: the card teaser below legitimately lists the whole
    // day, departed bookings included — the hero must not.
    const kicker = await screen.findByText(/Next up/i);
    const hero = kicker.closest(".hero-active") as HTMLElement;
    expect(within(hero).getByText("Rehearsal dinner")).toBeInTheDocument();
    expect(within(hero).queryByText("Breakfast at the inn")).not.toBeInTheDocument();
    expect(within(hero).queryByText(/NOW/i)).not.toBeInTheDocument();
  });

  it("shows the idle hero when no trip covers today", async () => {
    const { api } = renderHome([TRIP_FUTURE], [], "2026-07-20");
    expect(await screen.findByText(/Next trip/i)).toBeInTheDocument();
    expect(screen.queryByText(/NEXT UP/i)).not.toBeInTheDocument();
    expect(api.trips.summaries).toHaveBeenCalledTimes(1);
    expect(api.trips.bookings).not.toHaveBeenCalled();
    expect(api.trips.itinerary).not.toHaveBeenCalled();
  });

  it("masks the confirmation number in the hero", async () => {
    renderHome(
      [TRIP_ACTIVE],
      [{ date: "2026-10-09", bookings: [BOOKING] }],
      "2026-10-09",
      new Date("2026-10-09T14:20:00Z"),
    );
    expect(await screen.findByText("••••X4T2")).toBeInTheDocument();
  });

  it("renders an empty state when there are no trips", async () => {
    renderHome([], [], "2026-07-20");
    expect(await screen.findByText(/No trips yet/i)).toBeInTheDocument();
    expect(screen.getByRole("link", { name: /New trip/i })).toHaveAttribute("href", "/trips");
    expect(screen.getByRole("link", { name: /import a booking confirmation/i })).toHaveAttribute(
      "href",
      "/import",
    );
    // PEOPLE is non-empty in default fixture, so Add family in Settings is omitted.
    expect(screen.queryByRole("link", { name: /Add family in Settings/i })).not.toBeInTheDocument();
  });

  it("links to /settings#members, /trips, and /import when a new household has no people or trips", async () => {
    renderHome([], [], "2026-07-20", undefined, {
      people: { list: vi.fn(async () => []), reveal: vi.fn() },
    });
    expect(await screen.findByText(/No trips yet/i)).toBeInTheDocument();
    expect(screen.getByRole("link", { name: /Add family in Settings/i })).toHaveAttribute(
      "href",
      "/settings#members",
    );
    expect(screen.getByRole("link", { name: /New trip/i })).toHaveAttribute("href", "/trips");
    expect(screen.getByRole("link", { name: /import a booking confirmation/i })).toHaveAttribute(
      "href",
      "/import",
    );
  });

  it("links to /trips when every trip is cancelled", async () => {
    renderHome([{ ...TRIP_FUTURE, status: "cancelled" as const }], [], "2026-07-20");
    expect(await screen.findByText(/Every trip is cancelled/i)).toBeInTheDocument();
    expect(screen.getByRole("link", { name: /Go to Trips/i })).toHaveAttribute("href", "/trips");
  });

  it("hides write actions and Settings/Import links from viewers on the empty Home state", async () => {
    const api = {
      me: vi.fn(async () => ({
        userId: "u-viewer",
        email: "viewer@example.com",
        householdId: "hh-a",
        role: "viewer" as const,
      })),
      trips: {
        list: vi.fn(async () => []),
        summaries: vi.fn(async () => ({ trips: [], bookingsByTrip: {} })),
        bookings: vi.fn(async () => []),
        itinerary: vi.fn(async () => []),
        revealConfirmation: vi.fn(),
      },
      people: { list: vi.fn(async () => []), reveal: vi.fn() },
      imports: { pending: vi.fn(async () => []), createTrip: vi.fn() },
    };
    const { hook } = memoryLocation({ path: "/" });
    render(
      <Router hook={hook}>
        <IdentityProvider api={{ me: api.me } as never}>
          <Home api={api as never} today="2026-07-20" />
        </IdentityProvider>
      </Router>,
    );
    expect(await screen.findByText(/No trips have been shared with you yet/i)).toBeInTheDocument();
    expect(screen.queryByRole("link", { name: /Settings/i })).not.toBeInTheDocument();
    expect(screen.queryByRole("link", { name: /New trip/i })).not.toBeInTheDocument();
    expect(screen.queryByRole("link", { name: /import/i })).not.toBeInTheDocument();
  });

  it("renders the Today page heading", async () => {
    renderHome([TRIP_ACTIVE], [{ date: "2026-10-09", bookings: [BOOKING] }], "2026-10-09");
    expect(await screen.findByRole("heading", { name: "Today" })).toBeInTheDocument();
  });

  it("writes the date long-form in the subline, never raw ISO", async () => {
    renderHome(
      [TRIP_ACTIVE],
      [{ date: "2026-10-09", bookings: [BOOKING] }],
      "2026-10-09",
      new Date("2026-10-09T14:20:00Z"),
    );
    expect(await screen.findByText(/Friday, October 9 · travel day/)).toBeInTheDocument();
    expect(screen.queryByText(/2026-10-09/)).not.toBeInTheDocument();
  });

  it("tags the header with the hero trip's countdown", async () => {
    renderHome(
      [TRIP_ACTIVE],
      [{ date: "2026-10-09", bookings: [BOOKING] }],
      "2026-10-09",
      new Date("2026-10-09T14:20:00Z"),
    );
    expect(await screen.findByText("Mary & Winter Wedding · today")).toBeInTheDocument();
  });

  it("offers day-view and trip-details buttons from the active hero", async () => {
    renderHome(
      [TRIP_ACTIVE],
      [{ date: "2026-10-09", bookings: [BOOKING] }],
      "2026-10-09",
      new Date("2026-10-09T14:20:00Z"),
    );
    const dayView = await screen.findByRole("link", { name: /open day view/i });
    // "#days" is TripDetail's hash id for the Day-by-day tab.
    expect(dayView).toHaveAttribute("href", "/trips/t1#days");
    expect(screen.getByRole("link", { name: /trip details/i })).toHaveAttribute(
      "href",
      "/trips/t1",
    );
  });

  it("counts the rest of today in the hero kicker row", async () => {
    const later = booking({
      id: "b-later",
      title: "Hertz pickup · STS",
      startsAt: "2026-10-09T20:00:00Z",
    });
    renderHome(
      [TRIP_ACTIVE],
      [{ date: "2026-10-09", bookings: [BOOKING, later] }],
      "2026-10-09",
      new Date("2026-10-09T14:20:00Z"),
    );
    expect(await screen.findByText("then 1 more today")).toBeInTheDocument();
  });

  it("loads trip summaries in one batch without per-trip booking requests", async () => {
    const secondTrip = { ...TRIP_FUTURE, id: "t2", title: "Spring Break — Kauai" };
    const secondBooking = booking({ id: "b2", tripId: "t2", title: "Kauai Flight" });
    const { api } = renderHome(
      [TRIP_ACTIVE, secondTrip],
      [{ date: "2026-10-09", bookings: [BOOKING] }],
      "2026-10-09",
      new Date("2026-10-09T14:20:00Z"),
      {
        trips: {
          list: vi.fn(),
          summaries: vi.fn(async () => ({
            trips: [TRIP_ACTIVE, secondTrip],
            bookingsByTrip: { t1: [BOOKING], t2: [secondBooking] },
          })),
          bookings: vi.fn(),
          itinerary: vi.fn(async () => [{ date: "2026-10-09", bookings: [BOOKING] }]),
          revealConfirmation: vi.fn(async () => ({ value: "ABCDX4T2" })),
        },
      },
    );
    await screen.findByText(/NEXT UP/i);
    expect(screen.getByText("Kauai Flight")).toBeInTheDocument();
    expect(api.trips.summaries).toHaveBeenCalledTimes(1);
    expect(api.trips.bookings).not.toHaveBeenCalled();
    expect(api.trips.itinerary).toHaveBeenCalledTimes(1);
    expect(api.trips.itinerary).toHaveBeenCalledWith("t1");
  });

  it("still renders trip cards when a trip has no summary bookings entry", async () => {
    const secondTrip = { ...TRIP_FUTURE, id: "t2", title: "Spring Break — Kauai" };
    renderHome(
      [TRIP_ACTIVE, secondTrip],
      [{ date: "2026-10-09", bookings: [BOOKING] }],
      "2026-10-09",
      new Date("2026-10-09T14:20:00Z"),
      {
        trips: {
          list: vi.fn(async () => [TRIP_ACTIVE, secondTrip]),
          summaries: vi.fn(async () => ({
            trips: [TRIP_ACTIVE, secondTrip],
            bookingsByTrip: {},
          })),
          bookings: vi.fn(),
          itinerary: vi.fn(async () => [{ date: "2026-10-09", bookings: [BOOKING] }]),
          revealConfirmation: vi.fn(async () => ({ value: "ABCDX4T2" })),
        },
      },
    );
    // The hero still works from the itinerary; the upcoming card degrades to no teaser.
    expect(await screen.findByText(/NEXT UP/i)).toBeInTheDocument();
    expect(screen.getByText("Spring Break — Kauai")).toBeInTheDocument();
  });

  it("shows pending imports on the home screen", async () => {
    renderHome([TRIP_FUTURE], [], "2026-07-20", undefined, {
      imports: {
        pending: vi.fn(async () => [
          {
            id: "draft-1",
            inboundEmailId: "email-1",
            title: "Silverwood RV Park Reservation",
            kind: "other",
            location: null,
            startsAt: "2026-07-29T13:00:00.000Z",
            startsAtTz: "America/Boise",
            endsAt: "2026-07-30T10:00:00.000Z",
            endsAtTz: "America/Boise",
            confirmationNumber: null,
            extractionSource: "ai",
            localStartsOn: "2026-07-29",
            localEndsOn: "2026-07-30",
            source: {
              from: "sid@example.com",
              subject: "Fwd: Your Silverwood RV Park Reservation",
              receivedAt: "2026-07-27T19:28:40.411Z",
            },
            suggestedTrip: null,
          },
        ]),
        createTrip: vi.fn(),
      },
    });

    expect(await screen.findByTestId("pending-import-card")).toHaveTextContent(
      "Silverwood RV Park Reservation",
    );
  });

  it("reports an expired session rather than a raw error string", async () => {
    renderHome([], [], "2026-07-20", undefined, {
      trips: {
        list: vi.fn(),
        summaries: vi.fn(async () => {
          throw new ApiError("/api/trip-summaries failed: Unauthorized", 401);
        }),
        bookings: vi.fn(),
        itinerary: vi.fn(),
        revealConfirmation: vi.fn(),
      },
    });
    expect(await screen.findByText(/session has expired/i)).toBeInTheDocument();
    expect(screen.queryByText(/ApiError/)).not.toBeInTheDocument();
  });

  it("never duplicates the hero trip in the lower grid and excludes past and completed trips", async () => {
    const upcomingTrip = {
      ...TRIP_FUTURE,
      id: "t-upcoming",
      title: "Spring Break — Kauai",
      startsOn: "2027-03-20",
      endsOn: "2027-03-28",
    };
    const pastTrip = {
      ...TRIP_FUTURE,
      id: "t-past",
      title: "Summer in Banff",
      startsOn: "2026-06-10",
      endsOn: "2026-06-15",
      status: "planning" as const,
    };
    const completeTrip = {
      ...TRIP_FUTURE,
      id: "t-complete",
      title: "Spring in Kyoto",
      startsOn: "2026-04-01",
      endsOn: "2026-04-10",
      status: "complete" as const,
    };

    const { container } = renderHome(
      [TRIP_ACTIVE, upcomingTrip, pastTrip, completeTrip],
      [{ date: "2026-10-09", bookings: [BOOKING] }],
      "2026-10-09",
      new Date("2026-10-09T14:20:00Z"),
    );

    expect(await screen.findByRole("heading", { name: "Other trips" })).toBeInTheDocument();
    const grid = container.querySelector(".grid-cards") as HTMLElement;
    expect(grid).not.toBeNull();
    expect(within(grid).getByText("Spring Break — Kauai")).toBeInTheDocument();
    expect(within(grid).queryByText("Mary & Winter Wedding")).not.toBeInTheDocument();
    expect(within(grid).queryByText("Summer in Banff")).not.toBeInTheDocument();
    expect(within(grid).queryByText("Spring in Kyoto")).not.toBeInTheDocument();

    expect(screen.getByText("2 past")).toBeInTheDocument();
    expect(screen.getByRole("link", { name: /View all trips/i })).toHaveAttribute("href", "/trips");
  });

  it("caps the Upcoming trips grid at 4 cards and reports remaining upcoming count", async () => {
    const upcomingTrips = Array.from({ length: 6 }, (_, i) => ({
      ...TRIP_FUTURE,
      id: `t-up-${i + 1}`,
      title: `Upcoming Trip ${i + 1}`,
      startsOn: `2027-0${i + 1}-10`,
      endsOn: `2027-0${i + 1}-14`,
    }));

    const { container } = renderHome(upcomingTrips, [], "2026-10-09");

    // Upcoming Trip 1 is the idle hero; trips 2-5 fill the 4-card grid; trip 6 is hidden.
    expect(await screen.findByText("Upcoming Trip 1")).toBeInTheDocument();
    const grid = container.querySelector(".grid-cards") as HTMLElement;
    expect(grid).not.toBeNull();
    expect(within(grid).queryByText("Upcoming Trip 1")).not.toBeInTheDocument();
    expect(within(grid).getByText("Upcoming Trip 2")).toBeInTheDocument();
    expect(within(grid).getByText("Upcoming Trip 5")).toBeInTheDocument();
    expect(within(grid).queryByText("Upcoming Trip 6")).not.toBeInTheDocument();
    expect(screen.getByText("1 more upcoming")).toBeInTheDocument();
    expect(screen.getByRole("link", { name: /View all trips/i })).toHaveAttribute("href", "/trips");
  });

  it("omits the lower card grid and shows a compact /trips link when no other upcoming trips remain", async () => {
    const { container } = renderHome([TRIP_FUTURE], [], "2026-07-20");

    expect(await screen.findByText(/Next trip/i)).toBeInTheDocument();
    expect(container.querySelector(".grid-cards")).toBeNull();
    expect(screen.queryByRole("heading", { name: "Other trips" })).not.toBeInTheDocument();
    expect(screen.getByRole("link", { name: /View all trips/i })).toHaveAttribute("href", "/trips");
  });

  it("labels past and completed fallback trips as Recent trip in IdleTripHero", async () => {
    const pastTrip = {
      ...TRIP_FUTURE,
      id: "t-past",
      title: "Summer in Banff",
      startsOn: "2026-06-10",
      endsOn: "2026-06-15",
      status: "planning" as const,
    };
    const { container, unmount } = renderHome([pastTrip], [], "2026-10-09");
    expect(await screen.findByText("Recent trip")).toBeInTheDocument();
    expect(screen.queryByText(/Next trip/i)).not.toBeInTheDocument();
    expect(container.querySelector(".grid-cards")).toBeNull();
    expect(screen.getByRole("link", { name: /View all trips/i })).toHaveAttribute("href", "/trips");
    unmount();

    const completeTrip = {
      ...TRIP_FUTURE,
      id: "t-complete",
      title: "Spring in Kyoto",
      startsOn: "2027-04-01",
      endsOn: "2027-04-10",
      status: "complete" as const,
    };
    renderHome([completeTrip], [], "2026-10-09");
    expect(await screen.findByText("Recent trip")).toBeInTheDocument();
  });

  it("labels undated upcoming trips as Upcoming trip in IdleTripHero", async () => {
    const undatedTrip = {
      ...TRIP_FUTURE,
      id: "t-undated",
      title: "Someday in Lisbon",
      startsOn: null,
      endsOn: null,
      status: "planning" as const,
    };
    renderHome([undatedTrip], [], "2026-10-09");
    expect(await screen.findByText("Upcoming trip")).toBeInTheDocument();
  });

  it("shows an inline alert with a working Retry button when active itinerary fails to load", async () => {
    const itineraryMock = vi
      .fn()
      .mockRejectedValueOnce(new Error("Network error"))
      .mockResolvedValueOnce([{ date: "2026-10-09", bookings: [BOOKING] }]);

    renderHome([TRIP_ACTIVE], [], "2026-10-09", new Date("2026-10-09T14:20:00Z"), {
      trips: {
        list: vi.fn(async () => [TRIP_ACTIVE]),
        summaries: vi.fn(async () => ({ trips: [TRIP_ACTIVE], bookingsByTrip: {} })),
        bookings: vi.fn(async () => []),
        itinerary: itineraryMock,
        revealConfirmation: vi.fn(async () => ({ value: "ABCDX4T2" })),
      },
    });

    const alertTitle = await screen.findByText(/Could not load today's schedule/i);
    expect(alertTitle.closest('[role="alert"]')).not.toBeNull();
    expect(screen.queryByText(/Nothing scheduled today/i)).not.toBeInTheDocument();
    expect(screen.getByRole("link", { name: /open day view/i })).toHaveAttribute(
      "href",
      "/trips/t1#days",
    );
    expect(screen.getByRole("link", { name: /trip details/i })).toHaveAttribute(
      "href",
      "/trips/t1",
    );

    const retryBtn = screen.getByRole("button", { name: /^Retry$/i });
    retryBtn.focus();
    fireEvent.click(retryBtn);

    const heading = await screen.findByRole("heading", { name: /NEXT UP · IN 40 MIN/i });
    expect(screen.getByText("DL1422 BOI → ATL")).toBeInTheDocument();
    expect(document.activeElement).toBe(heading);
    await waitFor(() => {
      expect(screen.getByRole("status")).toHaveTextContent("Schedule loaded");
    });
    expect(itineraryMock).toHaveBeenCalledTimes(2);
    expect(itineraryMock).toHaveBeenNthCalledWith(1, "t1");
    expect(itineraryMock).toHaveBeenNthCalledWith(2, "t1");
  });

  it("ignores a late retry response after today and the active trip have changed", async () => {
    const tripTwo = {
      ...TRIP_ACTIVE,
      id: "t2",
      title: "Napa Retreat",
      startsOn: "2026-10-12",
      endsOn: "2026-10-14",
      status: "planning" as const,
    };
    const tripOne = {
      ...TRIP_ACTIVE,
      status: "planning" as const,
    };
    const tripTwoBooking = booking({
      id: "b2",
      tripId: "t2",
      title: "Winery Tour",
      startsAt: "2026-10-12T16:00:00Z",
    });

    let resolveLateRetry!: (value: unknown) => void;
    const lateRetryPromise = new Promise((resolve) => {
      resolveLateRetry = resolve;
    });

    const itineraryMock = vi
      .fn()
      .mockRejectedValueOnce(new Error("Temporary outage"))
      .mockReturnValueOnce(lateRetryPromise)
      .mockResolvedValueOnce([{ date: "2026-10-12", bookings: [tripTwoBooking] }]);

    const api = {
      me: vi.fn(async () => {
        throw new Error("not used");
      }),
      trips: {
        list: vi.fn(async () => [tripOne, tripTwo]),
        summaries: vi.fn(async () => ({
          trips: [tripOne, tripTwo],
          bookingsByTrip: { t1: [BOOKING], t2: [tripTwoBooking] },
        })),
        bookings: vi.fn(async () => []),
        itinerary: itineraryMock,
        revealConfirmation: vi.fn(async () => ({ value: "ABCDX4T2" })),
      },
      people: { list: vi.fn(async () => PEOPLE), reveal: vi.fn() },
      imports: { pending: vi.fn(async () => []), createTrip: vi.fn() },
    };

    const { hook } = memoryLocation({ path: "/" });
    const { rerender } = render(
      <LiveAnnouncerProvider>
        <Router hook={hook}>
          <Home api={api as never} today="2026-10-09" now={new Date("2026-10-09T14:20:00Z")} />
        </Router>
      </LiveAnnouncerProvider>,
    );

    const retryBtn = await screen.findByRole("button", { name: /^Retry$/i });
    fireEvent.click(retryBtn);

    // Date advances to tripTwo before the retry for tripOne resolves.
    rerender(
      <LiveAnnouncerProvider>
        <Router hook={hook}>
          <Home api={api as never} today="2026-10-12" now={new Date("2026-10-12T15:00:00Z")} />
        </Router>
      </LiveAnnouncerProvider>,
    );

    expect(await screen.findByText("Winery Tour")).toBeInTheDocument();

    // Now the stale retry from tripOne resolves — it must not overwrite tripTwo's schedule.
    resolveLateRetry([{ date: "2026-10-12", bookings: [BOOKING] }]);
    await waitFor(() => {
      expect(screen.getByText("Winery Tour")).toBeInTheDocument();
    });
    expect(screen.queryByText("DL1422 BOI → ATL")).not.toBeInTheDocument();
  });

  it("shows booked/to-go counts and highlights unbooked items in the active hero", async () => {
    const unbookedDinner = booking({
      id: "b-dinner",
      kind: "activity",
      title: "Book anniversary dinner",
      startsAt: "2026-10-09T20:00:00Z",
      status: "planned",
    });

    renderHome(
      [TRIP_ACTIVE],
      [{ date: "2026-10-09", bookings: [BOOKING, unbookedDinner] }],
      "2026-10-09",
      new Date("2026-10-09T14:20:00Z"),
    );

    const kicker = await screen.findByText(/NEXT UP · IN 40 MIN/i);
    const hero = kicker.closest(".hero-active") as HTMLElement;
    expect(within(hero).getByText(/1 booked/)).toBeInTheDocument();
    const toGo = within(hero).getByText("1 to go");
    expect(toGo).toHaveClass("warning");
    expect(within(hero).getByText("Book anniversary dinner")).toHaveClass("warning");
  });

  it("links every rest-of-today booking row directly to that day in the trip day view", async () => {
    const rental = booking({
      id: "b-car",
      kind: "car",
      title: "Hertz pickup · STS",
      startsAt: "2026-10-09T20:00:00Z",
    });
    const hotel = booking({
      id: "b-hotel",
      kind: "lodging",
      title: "Check-in · Farmhouse Inn",
      startsAt: "2026-10-09T22:30:00Z",
    });

    renderHome(
      [TRIP_ACTIVE],
      [{ date: "2026-10-09", bookings: [BOOKING, rental, hotel] }],
      "2026-10-09",
      new Date("2026-10-09T14:20:00Z"),
    );

    const carLink = await screen.findByRole("link", { name: /Hertz pickup · STS/i });
    const hotelLink = screen.getByRole("link", { name: /Check-in · Farmhouse Inn/i });
    expect(carLink).toHaveAttribute("href", "/trips/t1#days:2026-10-09");
    expect(hotelLink).toHaveAttribute("href", "/trips/t1#days:2026-10-09");
  });
});
