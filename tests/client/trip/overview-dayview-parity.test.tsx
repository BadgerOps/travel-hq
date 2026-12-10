import { describe, it, expect, vi } from "vitest";
import { render, screen, within } from "@testing-library/react";
import { OverviewTab } from "../../../src/client/trip/OverviewTab.js";
import { DayView } from "../../../src/client/dayview/DayView.js";
import { IdentityProvider, TripRoleBoundary } from "../../../src/client/api/identity.js";

/**
 * Finding 2: OverviewTab renders against the household's full `people` list;
 * DayView/SharedAgenda render against `travelers` (trip_person). Before this
 * wave's fix, BookingRepo.assignPerson could put someone on a booking
 * without adding them to trip_person, so the same booking would show a
 * chip on Overview and silently omit it in the day view. The fix
 * (assignPerson also does `INSERT OR IGNORE INTO trip_person`) means every
 * personId that appears on a booking is guaranteed to be in `travelers` --
 * this test locks in the consequence: given the same bookings and a
 * `travelers` list built the way the fixed assignPerson guarantees it (a
 * superset of every booking's personIds), the two tabs must agree on which
 * bookings exist for the trip.
 */

const TRIP = {
  id: "t1",
  title: "Wedding",
  destination: "Guerneville, CA",
  startsOn: "2026-10-09",
  endsOn: "2026-10-11",
  status: "planning" as const,
  notes: null,
  photoUrl: null,
};

const TRAVELERS = [
  { id: "p-badger", displayName: "Badger" },
  { id: "p-ava", displayName: "Ava" },
];

// OverviewTab is given the whole household, which may include people not on
// this trip at all -- that's the point of the split. It must not affect
// which *bookings* render.
const HOUSEHOLD_PEOPLE = [...TRAVELERS, { id: "p-guest", displayName: "Guest" }];

function booking(id: string, title: string, personIds: string[]) {
  return {
    id,
    tripId: "t1",
    kind: "other" as const,
    title,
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
    personIds,
  };
}

const BOOKINGS = [
  booking("b1", "Shared flight", ["p-badger", "p-ava"]),
  booking("b2", "Rehearsal dinner", ["p-badger"]),
];

describe("Overview and day-view booking-set parity", () => {
  it("renders the same booking titles in Overview and the day view for the same trip", async () => {
    const overview = render(
      <OverviewTab
        trip={TRIP}
        bookings={BOOKINGS as never}
        people={HOUSEHOLD_PEOPLE as never}
        api={{ trips: { revealConfirmation: vi.fn() } } as never}
      />,
    );
    expect(within(overview.container).getByText("Shared flight")).toBeInTheDocument();
    expect(within(overview.container).getByText("Rehearsal dinner")).toBeInTheDocument();

    const api = {
      trips: {
        itinerary: vi.fn(async () => [{ date: "2026-10-09", bookings: BOOKINGS }]),
      },
    };
    const dayView = render(<DayView tripId="t1" people={TRAVELERS as never} api={api as never} />);

    expect(await within(dayView.container).findByText("Shared flight")).toBeInTheDocument();
    expect(within(dayView.container).getByText("Rehearsal dinner")).toBeInTheDocument();
  });
});

describe("collaborative booking cards (Nocturne shared/private accents)", () => {
  const collab = [
    {
      ...booking("b1", "Shared flight", ["p-badger"]),
      visibility: "shared",
      shareCost: true,
      shareConfirmation: false,
      ownedByViewer: true,
      paidWithCardId: "card-1",
    },
    {
      ...booking("b2", "Surprise dinner", ["p-badger"]),
      visibility: "private",
      shareCost: false,
      shareConfirmation: false,
      ownedByViewer: true,
    },
    {
      ...booking("b3", "Their tour", ["p-ava"]),
      visibility: "shared",
      ownedByViewer: false,
      ownerHouseholdName: "Bravo",
      paidWithCardId: "card-1",
    },
  ];
  const rowOf = (title: string) => screen.getByText(title).closest(".booking-row")!;

  it("accents Overview rows, shows the subtoggle bar, and badges the card paid with", async () => {
    const api = {
      trips: { revealConfirmation: vi.fn() },
      bookings: { setSharing: vi.fn() },
      cards: { list: vi.fn(async () => [{ id: "card-1", name: "Sapphire Reserve", perks: [] }]) },
    };
    const me = async () => ({
      userId: "u1",
      email: "a@example.com",
      householdId: "hh-a",
      role: "owner",
    });
    render(
      <IdentityProvider api={{ me } as never}>
        <OverviewTab
          trip={TRIP}
          bookings={collab as never}
          people={HOUSEHOLD_PEOPLE as never}
          api={api as never}
          collaborative
          cardsEnabled
          householdName="Alpha"
        />
      </IdentityProvider>,
    );
    await screen.findByText("Shared flight");
    const shared = rowOf("Shared flight");
    expect(shared).toHaveClass("is-shared");
    expect(within(shared as HTMLElement).getByLabelText("Share cost")).toBeChecked();
    expect(await within(shared as HTMLElement).findByText(/Paid w\/ Sapphire Reserve/)).toHaveClass(
      "tag-accent",
    );

    const priv = rowOf("Surprise dinner");
    expect(priv).toHaveClass("is-private");
    expect(within(priv as HTMLElement).getByText(/Private to/)).toHaveTextContent(
      "Private to Alpha",
    );
    expect(within(priv as HTMLElement).queryByLabelText("Share cost")).toBeNull();

    // Another household's booking: no slider, and never their card.
    const theirs = rowOf("Their tour");
    expect(theirs).toHaveClass("is-shared");
    expect(within(theirs as HTMLElement).getByText("Shared by Bravo")).toBeInTheDocument();
    expect(within(theirs as HTMLElement).queryByRole("switch")).toBeNull();
    expect(within(theirs as HTMLElement).queryByText(/Paid w\//)).toBeNull();
  });

  function renderAs(householdRole: "owner" | "admin" | "viewer", cardsEnabled = true) {
    const api = {
      trips: { revealConfirmation: vi.fn() },
      bookings: { setSharing: vi.fn() },
      cards: { list: vi.fn(async () => [{ id: "card-1", name: "Sapphire Reserve", perks: [] }]) },
    };
    const me = async () => ({
      userId: "u1",
      email: "a@example.com",
      householdId: "hh-a",
      role: householdRole,
    });
    render(
      <IdentityProvider api={{ me } as never}>
        {/* A trip editor -- useCanWrite() says yes -- whatever the household role. */}
        <TripRoleBoundary role="editor">
          <OverviewTab
            trip={TRIP}
            bookings={collab as never}
            people={HOUSEHOLD_PEOPLE as never}
            api={api as never}
            collaborative
            cardsEnabled={cardsEnabled}
            householdName="Alpha"
          />
        </TripRoleBoundary>
      </IdentityProvider>,
    );
    return api;
  }

  it("never asks a household viewer's cards, even as a trip editor", async () => {
    const api = renderAs("viewer");
    // Wait for the identity to resolve: the editor's slider is still offered.
    expect(await screen.findAllByRole("switch")).toHaveLength(2);
    await new Promise((r) => setTimeout(r, 0));
    expect(api.cards.list).not.toHaveBeenCalled();
    expect(screen.queryByText(/Paid w\//)).toBeNull();
  });

  it("names the card for a household admin", async () => {
    const api = renderAs("admin");
    expect(await screen.findByText(/Paid w\/ Sapphire Reserve/)).toBeInTheDocument();
    expect(api.cards.list).toHaveBeenCalled();
  });

  it("leaves single-household rows unaccented", () => {
    render(
      <OverviewTab
        trip={TRIP}
        bookings={collab as never}
        people={HOUSEHOLD_PEOPLE as never}
        api={{ trips: { revealConfirmation: vi.fn() } } as never}
      />,
    );
    expect(rowOf("Shared flight")).not.toHaveClass("is-shared");
    expect(rowOf("Surprise dinner")).not.toHaveClass("is-private");
  });

  it("accents day-view cards the same way", async () => {
    const api = {
      trips: { itinerary: vi.fn(async () => [{ date: "2026-10-09", bookings: collab }]) },
      bookings: { setSharing: vi.fn() },
    };
    render(
      <DayView
        tripId="t1"
        people={TRAVELERS as never}
        api={api as never}
        collaborative
        householdName="Alpha"
      />,
    );
    await screen.findByText("Shared flight");
    expect(rowOf("Shared flight")).toHaveClass("is-shared");
    expect(rowOf("Surprise dinner")).toHaveClass("is-private");
    expect(screen.getAllByRole("switch")).toHaveLength(2);
  });
});
