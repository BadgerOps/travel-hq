import { describe, it, expect, vi } from "vitest";
import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import {
  TravelPacketTab,
  addressOf,
  groupByLocalDay,
} from "../../../src/client/trip/TravelPacketTab.js";

const TRIP = {
  id: "t1",
  title: "Glacier",
  destination: "West Glacier, MT",
  startsOn: "2026-10-09",
  endsOn: "2026-10-12",
  status: "planning" as const,
  notes: null,
  photoUrl: null,
};

function booking(over: Record<string, unknown>) {
  return {
    id: "b",
    tripId: "t1",
    sourceInboundEmailId: null,
    kind: "other",
    title: "Thing",
    location: null,
    startsAt: null,
    startsAtTz: null,
    endsAt: null,
    endsAtTz: null,
    confirmationNumberMasked: null,
    costCents: null,
    pointsUsed: null,
    pointsProgram: null,
    status: "booked",
    details: {},
    personIds: [],
    paidWithCardId: null,
    ...over,
  };
}

const FLIGHT = booking({
  id: "f1",
  kind: "flight",
  title: "DL1422 BOI → FCA",
  startsAt: "2026-10-09T15:00:00.000Z",
  startsAtTz: "America/Boise",
  details: { carrier: "Delta", flightNumber: "1422", originIata: "BOI", destinationIata: "FCA" },
  confirmationNumberMasked: "••••X4T2",
  personIds: ["p1"],
  paidWithCardId: "c1",
});
const LODGE = booking({
  id: "l1",
  kind: "lodging",
  title: "Lake McDonald Lodge",
  details: {
    propertyName: "Lake McDonald Lodge",
    address: "288 Lake McDonald Lodge Loop, West Glacier, MT",
    checkInDate: "2026-10-09",
  },
  refundability: "non_refundable",
});
const TOUR = booking({
  id: "a1",
  kind: "activity",
  title: "Red Bus tour",
  startsAt: "2026-10-10T19:30:00.000Z",
  startsAtTz: "America/Denver",
  details: { pickupLocation: "Quarter Circle Parking Lot", pickupTime: "1:30 PM" },
  cancelBy: "2026-10-09T00:00:00.000Z",
  cancelByTz: "America/Denver",
  refundability: "refundable",
});
const CANCELLED = booking({
  id: "x1",
  title: "Old plan",
  status: "cancelled",
  startsAt: "2026-10-09T10:00:00.000Z",
  startsAtTz: "UTC",
});

const AVA = {
  id: "p1",
  displayName: "Ava",
  phone: "+1 208 555 0101",
  email: "ava@example.com",
  passportNumberMasked: "••••6789",
  passportExpiry: "2031-04-01",
  passportCountry: "USA",
  knownTravelerNumberMasked: "••••4321",
};
const BEN = {
  id: "p2",
  displayName: "Ben",
  phone: null,
  email: null,
  passportNumberMasked: null,
  passportExpiry: null,
  knownTravelerNumberMasked: null,
};

const RESERVE = {
  id: "c1",
  name: "Sapphire Reserve",
  issuer: null,
  pointsProgram: null,
  pointsBalance: null,
  balanceUpdatedAt: null,
  rentalCdw: "primary",
  tripDelayTerms: "$500 after 6 hours",
  baggageTerms: null,
  benefitsPhone: "+1 800 555 0100",
  perks: [],
  unspentCents: 0,
};

function renderPacket(cards: unknown[] | undefined, cardsEnabled = false) {
  render(
    <TravelPacketTab
      trip={TRIP as never}
      bookings={[TOUR, LODGE, FLIGHT, CANCELLED] as never}
      travelers={[AVA, BEN] as never}
      people={[AVA, BEN] as never}
      cards={cards as never}
      cardsEnabled={cardsEnabled}
      today="2026-10-01"
    />,
  );
}

describe("TravelPacketTab", () => {
  it("lists the itinerary chronologically with local addresses, leaving out cancelled bookings", () => {
    renderPacket([RESERVE]);
    const items = screen.getAllByTestId("packet-item");
    expect(
      items.map(
        (i) =>
          within(i).getByText(/BOI → FCA|Lodge|Red Bus/, { selector: ".packet-item-title" })
            .textContent,
      ),
    ).toEqual([
      expect.stringContaining("DL1422"),
      expect.stringContaining("Lake McDonald Lodge"),
      expect.stringContaining("Red Bus tour"),
    ]);
    expect(screen.getByText("288 Lake McDonald Lodge Loop, West Glacier, MT")).toBeInTheDocument();
    expect(screen.getByText("Quarter Circle Parking Lot")).toBeInTheDocument();
    expect(screen.queryByText("Old plan")).not.toBeInTheDocument();
    expect(items[0]).toHaveTextContent("Confirmation ••••X4T2 · Ava");
    expect(items[2]).toHaveTextContent(/Refundable\s*Free cancellation until/);
  });

  it("hides card coverage and benefits hotlines by default while cards optimizer is staged", () => {
    renderPacket([RESERVE]);
    expect(screen.queryByRole("heading", { name: "What is covered?" })).not.toBeInTheDocument();
    expect(screen.queryAllByTestId("coverage-row")).toEqual([]);
    const section = screen.getByRole("heading", { name: "Emergency contacts" }).parentElement!;
    expect(section).toHaveTextContent("Ava · +1 208 555 0101 · ava@example.com");
    expect(section).not.toHaveTextContent("Sapphire Reserve benefits");
  });

  it("ties each booking to the paying card's protections and hotline when cardsEnabled is on", () => {
    renderPacket([RESERVE], true);
    const rows = screen.getAllByTestId("coverage-row");
    const flight = rows.find((r) => r.textContent?.includes("DL1422"))!;
    expect(flight).toHaveTextContent("Sapphire Reserve");
    expect(flight).toHaveTextContent("Primary CDW");
    expect(flight).toHaveTextContent("$500 after 6 hours");
    expect(within(flight).getByRole("link", { name: "+1 800 555 0100" })).toHaveAttribute(
      "href",
      "tel:+18005550100",
    );
    const lodge = rows.find((r) => r.textContent?.includes("Lake McDonald"))!;
    expect(lodge).toHaveTextContent("No card recorded — coverage unknown");
  });

  it("says so when the viewer cannot see the household's cards", () => {
    renderPacket(undefined, true);
    expect(
      screen.getByText("Card protections are visible to household members only."),
    ).toBeInTheDocument();
    expect(screen.queryAllByTestId("coverage-row")).toEqual([]);
  });

  it("lists traveler contacts and the benefits hotline as emergency contacts when cardsEnabled is on", () => {
    renderPacket([RESERVE], true);
    const section = screen.getByRole("heading", { name: "Emergency contacts" }).parentElement!;
    expect(section).toHaveTextContent("Ava · +1 208 555 0101 · ava@example.com");
    expect(section).toHaveTextContent("Ben · no contact details on file");
    expect(section).toHaveTextContent("Sapphire Reserve benefits · +1 800 555 0100");
  });

  it("prints no passport or KTN digits by default, and only masked endings on request", async () => {
    renderPacket([RESERVE]);
    const packet = screen.getByRole("article");
    expect(packet.textContent).not.toMatch(/6789|4321/);
    const [ava] = screen.getAllByTestId("document-row");
    expect(ava).toHaveTextContent("On file · USA · expires 2031-04-01");

    await userEvent.click(screen.getByLabelText("Show masked document endings"));
    expect(ava).toHaveTextContent("On file (••••6789)");
    expect(ava).toHaveTextContent("On file (••••4321)");
  });

  it("names both packet tables via visually hidden captions", () => {
    renderPacket([RESERVE], true);
    const coverageTable = screen.getByRole("table", { name: "What is covered?" });
    expect(coverageTable).toHaveClass("packet-table");
    expect(coverageTable.querySelector("caption")).toHaveClass("sr-only");

    const documentsTable = screen.getByRole("table", { name: "Travel documents" });
    expect(documentsTable).toHaveClass("packet-table");
    expect(documentsTable.querySelector("caption")).toHaveClass("sr-only");
  });

  it("prints through the browser", async () => {
    const print = vi.spyOn(window, "print").mockImplementation(() => {});
    renderPacket([RESERVE]);
    await userEvent.click(screen.getByRole("button", { name: /Print/ }));
    expect(print).toHaveBeenCalledTimes(1);
    print.mockRestore();
  });

  it("wraps both packet tables in keyboard-focusable .table-scroll regions", () => {
    renderPacket([RESERVE], true);
    const coverageRegion = screen.getByRole("region", { name: "Booking card coverage table" });
    expect(coverageRegion).toHaveClass("table-scroll");
    expect(coverageRegion).toHaveAttribute("tabindex", "0");
    expect(within(coverageRegion).getByRole("table")).toHaveClass("packet-table");

    const documentsRegion = screen.getByRole("region", { name: "Travel documents table" });
    expect(documentsRegion).toHaveClass("table-scroll");
    expect(documentsRegion).toHaveAttribute("tabindex", "0");
    expect(within(documentsRegion).getByRole("table")).toHaveClass("packet-table");
  });
});

describe("packet helpers", () => {
  it("groups by each booking's own local date, undated last", () => {
    const days = groupByLocalDay([
      TOUR,
      booking({ id: "u", title: "Someday" }),
      LODGE,
      FLIGHT,
    ] as never);
    expect(days.map((d) => d.date)).toEqual(["2026-10-09", "2026-10-10", null]);
    // The timed flight before the date-only check-in on the same day.
    expect(days[0]!.bookings.map((b) => b.id)).toEqual(["f1", "l1"]);
  });

  it("puts the property name beside an address that lacks it", () => {
    expect(
      addressOf(
        booking({ title: "Stay", details: { propertyName: "Inn", address: "1 Main St" } }) as never,
      ),
    ).toBe("Inn, 1 Main St");
  });
});
