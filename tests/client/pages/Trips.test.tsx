import { describe, it, expect, vi } from "vitest";
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { Router } from "wouter";
import { memoryLocation } from "wouter/memory-location";
import { Trips } from "../../../src/client/pages/Trips.js";
import { markOffline, resetConnectivityForTests } from "../../../src/client/lib/connectivity.js";

const TRIP = {
  id: "t1",
  title: "Mary & Winter Wedding",
  destination: "Guerneville, CA",
  startsOn: "2026-10-09",
  endsOn: "2026-10-11",
  status: "planning" as const,
  notes: null,
  photoUrl: null,
};

const PEOPLE = [
  { id: "p1", displayName: "Badger" },
  { id: "p2", displayName: "Ava" },
];

const BOOKING = {
  id: "b1",
  tripId: "t1",
  kind: "flight",
  title: "DL 2214 BOI → STS",
  location: null,
  startsAt: "2026-10-09T15:00:00Z",
  startsAtTz: "America/Boise",
  endsAt: null,
  endsAtTz: null,
  confirmationNumberMasked: null,
  costCents: null,
  pointsUsed: null,
  pointsProgram: null,
  status: "booked" as const,
  details: {},
  personIds: ["p1"],
};

function makeApi(trips = [TRIP], bookingsByTrip: Record<string, unknown[]> = {}) {
  return {
    trips: {
      list: vi.fn(async () => trips),
      summaries: vi.fn(async () => ({ trips, bookingsByTrip })),
      bookings: vi.fn(async () => [] as unknown[]),
      create: vi.fn(async () => ({ ...TRIP, id: "t2", title: "Kauai" })),
      addTraveler: vi.fn(async () => undefined),
    },
    people: { list: vi.fn(async () => PEOPLE) },
    imports: {
      pending: vi.fn(async () => []),
      createTrip: vi.fn(),
    },
  };
}

function renderTrips(api = makeApi()) {
  const { hook } = memoryLocation({ path: "/trips" });
  render(
    <Router hook={hook}>
      <Trips api={api as never} today="2026-07-21" />
    </Router>,
  );
  return api;
}

describe("Trips", () => {
  it("lists trips", async () => {
    const api = renderTrips();
    expect(await screen.findByText("Mary & Winter Wedding")).toBeInTheDocument();
    expect(api.trips.summaries).toHaveBeenCalledTimes(1);
    expect(api.trips.bookings).not.toHaveBeenCalled();
  });

  it("renders photo cards with a built-in scenic cover when no photo is uploaded", async () => {
    renderTrips();
    await screen.findByText("Mary & Winter Wedding");
    const card = screen.getByRole("link", { name: /Mary & Winter Wedding/ });
    const img = card.querySelector("img.cover-preset");
    expect(img).not.toBeNull();
    expect(img).toHaveAttribute("src", "/covers/countryside-vineyard.webp");
  });

  it("loads trip summaries in one request and renders the day teaser with chips", async () => {
    const api = makeApi([TRIP], { t1: [BOOKING] });
    renderTrips(api);
    await screen.findByText("Mary & Winter Wedding");
    expect(api.trips.summaries).toHaveBeenCalledTimes(1);
    expect(api.trips.bookings).not.toHaveBeenCalled();
    // 15:00Z is 9:00 AM Fri Oct 9 in Boise — the teaser's day gutter.
    expect(await screen.findByText("Fri 9")).toBeInTheDocument();
    expect(screen.getByText("DL 2214 BOI → STS")).toBeInTheDocument();
    // People were fetched, so the traveler on the booking gets a chip.
    expect(screen.getByTitle("Badger")).toBeInTheDocument();
  });

  it("still renders cards when a trip has no bookings summary entry", async () => {
    const api = makeApi([TRIP], {});
    renderTrips(api);
    expect(await screen.findByText("Mary & Winter Wedding")).toBeInTheDocument();
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });

  it("shows pending imports on the trips screen", async () => {
    const api = makeApi();
    api.imports.pending.mockResolvedValueOnce([
      {
        id: "draft-1",
        inboundEmailId: "email-1",
        title: "Silverwood RV Park Reservation",
        kind: "other" as const,
        location: null,
        startsAt: "2026-07-29T13:00:00.000Z",
        startsAtTz: "America/Boise",
        endsAt: "2026-07-30T10:00:00.000Z",
        endsAtTz: "America/Boise",
        confirmationNumber: null,
        extractionSource: "ai" as const,
        localStartsOn: "2026-07-29",
        localEndsOn: "2026-07-30",
        source: {
          from: "sid@example.com",
          subject: "Fwd: Your Silverwood RV Park Reservation",
          receivedAt: "2026-07-27T19:28:40.411Z",
        },
        suggestedTrip: null,
      },
    ] as never);
    renderTrips(api);

    expect(await screen.findByTestId("pending-import-card")).toHaveTextContent(
      "Silverwood RV Park Reservation",
    );
  });

  it("offers an empty state with a single New trip button and a Settings link when no people exist", async () => {
    const api = makeApi([]);
    api.people.list = vi.fn(async () => []);
    renderTrips(api);
    expect(await screen.findByText(/no trips yet/i)).toBeInTheDocument();
    expect(screen.getAllByRole("button", { name: /new trip/i })).toHaveLength(1);
    expect(screen.getByRole("link", { name: /Add family in Settings/i })).toHaveAttribute(
      "href",
      "/settings#members",
    );
  });

  it("keeps the empty-state New trip button disabled with offline tooltip when offline", async () => {
    markOffline();
    try {
      renderTrips(makeApi([]));
      expect(await screen.findByText(/no trips yet/i)).toBeInTheDocument();
      const btn = screen.getByRole("button", { name: /new trip/i });
      expect(btn).toBeDisabled();
      expect(btn).toHaveAttribute("title", "Unavailable while offline");
    } finally {
      resetConnectivityForTests(true, null);
    }
  });

  it("reports a failed load rather than spinning forever", async () => {
    const api = makeApi();
    api.trips.summaries = vi.fn(async () => {
      throw new Error("500");
    });
    renderTrips(api);
    expect(await screen.findByRole("alert")).toBeInTheDocument();
    expect(screen.queryByText(/Loading/)).not.toBeInTheDocument();
  });

  it("creates a trip and attaches the selected travellers", async () => {
    const api = renderTrips();
    await userEvent.click(await screen.findByRole("button", { name: /new trip/i }));
    await userEvent.type(screen.getByLabelText("Title"), "Kauai");
    await userEvent.click(screen.getByRole("button", { name: /Badger/ }));
    await userEvent.click(screen.getByRole("button", { name: /save trip/i }));

    expect(api.trips.create).toHaveBeenCalledWith(expect.objectContaining({ title: "Kauai" }));
    // The trip and its roster are two calls; the second is what makes the
    // day view able to filter by person at all.
    expect(api.trips.addTraveler).toHaveBeenCalledWith("t2", "p1");
    expect(api.trips.addTraveler).not.toHaveBeenCalledWith("t2", "p2");
    expect(await screen.findByText("Kauai")).toBeInTheDocument();
  });

  it("refuses to submit a trip with no title", async () => {
    const api = renderTrips();
    await userEvent.click(await screen.findByRole("button", { name: /new trip/i }));
    await userEvent.click(screen.getByRole("button", { name: /save trip/i }));
    expect(api.trips.create).not.toHaveBeenCalled();
    expect(screen.getByRole("alert")).toHaveTextContent(/title/i);
  });

  it("keeps the dialog open and reports a rejected create", async () => {
    const api = makeApi();
    api.trips.create = vi.fn(async () => {
      throw new Error("403");
    });
    renderTrips(api);
    await userEvent.click(await screen.findByRole("button", { name: /new trip/i }));
    await userEvent.type(screen.getByLabelText("Title"), "Kauai");
    await userEvent.click(screen.getByRole("button", { name: /save trip/i }));
    expect(await screen.findByRole("alert")).toBeInTheDocument();
    expect(screen.getByRole("dialog")).toBeInTheDocument();
  });

  it("still shows the trip when attaching a traveller fails", async () => {
    // The trip exists at this point -- the POST succeeded. Hiding it because
    // a follow-up PUT failed would leave a real trip invisible until reload
    // and invite the operator to create it twice.
    const api = makeApi();
    api.trips.addTraveler = vi.fn(async () => {
      throw new Error("500");
    });
    renderTrips(api);
    await userEvent.click(await screen.findByRole("button", { name: /new trip/i }));
    await userEvent.type(screen.getByLabelText("Title"), "Kauai");
    await userEvent.click(screen.getByRole("button", { name: /Badger/ }));
    await userEvent.click(screen.getByRole("button", { name: /save trip/i }));
    expect(await screen.findByText("Kauai")).toBeInTheDocument();
    expect(await screen.findByRole("alert")).toHaveTextContent(/travellers/i);
  });

  describe("search, status filters, and grouped sections", () => {
    const MIXED_TRIPS = [
      {
        ...TRIP,
        id: "t-active",
        title: "Boise Summer Stay",
        destination: "Boise, ID",
        startsOn: "2026-07-20",
        endsOn: "2026-07-23",
        status: "planning" as const,
      },
      {
        ...TRIP,
        id: "t-upcoming",
        title: "Mary & Winter Wedding",
        destination: "Guerneville, CA",
        startsOn: "2026-10-09",
        endsOn: "2026-10-11",
        status: "planning" as const,
      },
      {
        ...TRIP,
        id: "t-past",
        title: "Portland Weekend",
        destination: "Portland, OR",
        startsOn: "2026-05-14",
        endsOn: "2026-05-16",
        status: "planning" as const,
      },
      {
        ...TRIP,
        id: "t-complete",
        title: "Banff Summer",
        destination: "Banff, AB",
        startsOn: "2026-07-04",
        endsOn: "2026-07-09",
        status: "complete" as const,
      },
      {
        ...TRIP,
        id: "t-cancelled",
        title: "Austin Tech Summit",
        destination: "Austin, TX",
        startsOn: "2026-11-02",
        endsOn: "2026-11-05",
        status: "cancelled" as const,
      },
    ];

    it("groups trips under Active & upcoming, Past & completed, and default-collapsed Cancelled", async () => {
      renderTrips(makeApi(MIXED_TRIPS as never));
      await screen.findByText("Boise Summer Stay");

      expect(screen.getByRole("heading", { name: "Active & upcoming" })).toBeInTheDocument();
      expect(screen.getByRole("heading", { name: "Past & completed" })).toBeInTheDocument();

      expect(screen.getByRole("button", { name: "All (5)" })).toHaveAttribute(
        "aria-pressed",
        "true",
      );
      expect(screen.getByRole("button", { name: "Upcoming (2)" })).toHaveAttribute(
        "aria-pressed",
        "false",
      );
      expect(screen.getByRole("button", { name: "Past (2)" })).toHaveAttribute(
        "aria-pressed",
        "false",
      );
      expect(screen.getByRole("button", { name: "Cancelled (1)" })).toHaveAttribute(
        "aria-pressed",
        "false",
      );

      const cancelledSummary = screen
        .getByText("Cancelled", { selector: "summary .trips-cancelled-title" })
        .closest("summary");
      expect(cancelledSummary).not.toBeNull();
      expect(cancelledSummary).toHaveTextContent("Cancelled1Show");
      expect(cancelledSummary).not.toHaveTextContent(/click/i);
      const cancelledDetails = cancelledSummary?.closest("details");
      expect(cancelledDetails).not.toBeNull();
      expect(cancelledDetails).not.toHaveAttribute("open");
    });

    it("sorts Past & completed most-recent-first across past planning and completed trips", async () => {
      renderTrips(makeApi(MIXED_TRIPS as never));
      await screen.findByText("Boise Summer Stay");

      const pastSection = screen
        .getByRole("heading", { name: "Past & completed" })
        .closest("section");
      expect(pastSection).not.toBeNull();
      const cardTitles = Array.from(pastSection?.querySelectorAll("a .card-title") ?? []).map(
        (el) => el.textContent,
      );
      // Banff Summer (2026-07-04, complete) is more recent than Portland Weekend (2026-05-14, past).
      expect(cardTitles).toEqual(["Banff Summer", "Portland Weekend"]);
    });

    it("filters case-insensitively by title and destination and clears with the clear button", async () => {
      renderTrips(makeApi(MIXED_TRIPS as never));
      await screen.findByText("Boise Summer Stay");

      const search = screen.getByRole("searchbox", { name: "Search trips" });
      await userEvent.type(search, "guerneville");

      expect(screen.getByText("Mary & Winter Wedding")).toBeInTheDocument();
      expect(screen.queryByText("Boise Summer Stay")).not.toBeInTheDocument();
      expect(screen.queryByText("Portland Weekend")).not.toBeInTheDocument();

      await userEvent.click(screen.getByRole("button", { name: "Clear search" }));
      expect(search).toHaveValue("");
      expect(search).toHaveFocus();
      expect(screen.getByText("Boise Summer Stay")).toBeInTheDocument();
      expect(screen.getByText("Portland Weekend")).toBeInTheDocument();

      await userEvent.type(search, "BANFF");
      expect(screen.getByText("Banff Summer")).toBeInTheDocument();
      expect(screen.queryByText("Mary & Winter Wedding")).not.toBeInTheDocument();
    });

    it("filters by status chips and auto-expands Cancelled when searching or filtering by Cancelled", async () => {
      renderTrips(makeApi(MIXED_TRIPS as never));
      await screen.findByText("Boise Summer Stay");

      await userEvent.click(screen.getByRole("button", { name: "Past (2)" }));
      expect(screen.getByRole("heading", { name: "Past & completed" })).toBeInTheDocument();
      expect(screen.queryByRole("heading", { name: "Active & upcoming" })).not.toBeInTheDocument();
      expect(screen.getByText("Portland Weekend")).toBeInTheDocument();
      expect(screen.getByText("Banff Summer")).toBeInTheDocument();

      await userEvent.click(screen.getByRole("button", { name: "Cancelled (1)" }));
      const cancelledSummary = screen
        .getByText("Cancelled", { selector: "summary .trips-cancelled-title" })
        .closest("summary");
      expect(cancelledSummary).toHaveTextContent("Cancelled1Hide");
      const cancelledDetails = cancelledSummary?.closest("details");
      expect(cancelledDetails).toHaveAttribute("open");
      expect(screen.getByText("Austin Tech Summit")).toBeInTheDocument();

      await userEvent.click(screen.getByRole("button", { name: "All (5)" }));
      expect(
        screen
          .getByText("Cancelled", { selector: "summary .trips-cancelled-title" })
          .closest("details"),
      ).not.toHaveAttribute("open");

      const search = screen.getByRole("searchbox", { name: "Search trips" });
      await userEvent.type(search, "austin");
      expect(
        screen
          .getByText("Cancelled", { selector: "summary .trips-cancelled-title" })
          .closest("details"),
      ).toHaveAttribute("open");
      expect(screen.getByText("Austin Tech Summit")).toBeInTheDocument();
    });

    it("shows a filtered empty state with Clear filters button when no trips match", async () => {
      renderTrips(makeApi(MIXED_TRIPS as never));
      await screen.findByText("Boise Summer Stay");

      const search = screen.getByRole("searchbox", { name: "Search trips" });
      await userEvent.type(search, "antarctica");

      expect(screen.getByText("No matching trips")).toBeInTheDocument();
      await userEvent.click(screen.getByRole("button", { name: "Clear filters" }));

      expect(search).toHaveValue("");
      expect(screen.getByText("Boise Summer Stay")).toBeInTheDocument();
      expect(screen.getByText("Portland Weekend")).toBeInTheDocument();
    });

    it("resets active filters when a new trip is created so the new trip appears immediately", async () => {
      const api = makeApi(MIXED_TRIPS as never);
      renderTrips(api);
      await screen.findByText("Boise Summer Stay");

      await userEvent.click(screen.getByRole("button", { name: "Cancelled (1)" }));
      expect(screen.queryByText("Kauai")).not.toBeInTheDocument();

      await userEvent.click(screen.getByRole("button", { name: /new trip/i }));
      await userEvent.type(screen.getByLabelText("Title"), "Kauai");
      await userEvent.click(screen.getByRole("button", { name: /save trip/i }));

      expect(await screen.findByText("Kauai")).toBeInTheDocument();
      expect(screen.getByRole("button", { name: "All (6)" })).toHaveAttribute(
        "aria-pressed",
        "true",
      );
    });
  });
});
