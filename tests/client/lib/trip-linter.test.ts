import { describe, it, expect } from "vitest";
import {
  MAX_LINT_DAYS,
  lintTrip,
  type LintBooking,
  type LintCard,
  type LintInput,
  type LintPerson,
} from "../../../src/client/lib/trip-linter.js";

const TRIP = { id: "t1", startsOn: "2027-07-12", endsOn: "2027-07-15" };

const SID: LintPerson = { id: "p_sid", displayName: "Sid" };
const ALEX: LintPerson = { id: "p_alex", displayName: "Alex" };
const PAT: LintPerson = { id: "p_pat", displayName: "Grandma Pat" };

let seq = 0;
function booking(overrides: Partial<LintBooking> & Pick<LintBooking, "kind">): LintBooking {
  seq += 1;
  return {
    id: `b${seq}`,
    title: `Booking ${seq}`,
    location: null,
    startsAt: null,
    startsAtTz: null,
    endsAt: null,
    endsAtTz: null,
    status: "booked",
    details: {},
    personIds: [],
    ...overrides,
  };
}

function flight(
  id: string,
  from: string,
  to: string,
  startsAt: string,
  endsAt: string,
  personIds: string[] = [],
  extra: Partial<LintBooking> = {},
): LintBooking {
  return booking({
    id,
    kind: "flight",
    title: `Flight ${id}`,
    startsAt,
    startsAtTz: "UTC",
    endsAt,
    endsAtTz: "UTC",
    details: {
      carrier: "DL",
      flightNumber: id.toUpperCase(),
      originIata: from,
      destinationIata: to,
    },
    personIds,
    ...extra,
  });
}

function stay(
  id: string,
  checkInDate: string,
  checkOutDate: string,
  personIds: string[] = [],
  extra: Partial<LintBooking> = {},
): LintBooking {
  return booking({
    id,
    kind: "lodging",
    title: `Hotel ${id}`,
    details: { propertyName: `Hotel ${id}`, checkInDate, checkOutDate },
    personIds,
    ...extra,
  });
}

function lint(partial: Partial<LintInput>) {
  return lintTrip({
    trip: TRIP,
    bookings: [],
    travelers: [],
    today: "2027-06-01",
    ...partial,
  });
}

const codes = (input: Partial<LintInput>) => lint(input).map((f) => f.code);

describe("lintTrip — basics", () => {
  it("returns nothing for an empty, undated trip", () => {
    expect(lint({ trip: { id: "t1", startsOn: null, endsOn: null } })).toEqual([]);
  });

  it("returns nothing for a fully covered, well-formed trip", () => {
    const findings = lint({
      travelers: [SID],
      bookings: [
        flight("out", "SEA", "OGG", "2027-07-12T15:00:00Z", "2027-07-12T21:00:00Z", ["p_sid"]),
        stay("h1", "2027-07-12", "2027-07-15", ["p_sid"]),
        flight("home", "OGG", "SEA", "2027-07-15T20:00:00Z", "2027-07-16T02:00:00Z", ["p_sid"]),
      ],
    });
    expect(findings).toEqual([]);
  });

  it("is deterministic: same input, same output, regardless of booking order", () => {
    const bookings = [
      flight("a", "SEA", "DEN", "2027-07-12T15:00:00Z", "2027-07-12T17:00:00Z"),
      flight("b", "DEN", "OGG", "2027-07-12T17:20:00Z", "2027-07-12T23:00:00Z"),
      stay("h1", "2027-07-13", "2027-07-15"),
    ];
    const first = lint({ bookings });
    const second = lint({ bookings: [...bookings].reverse() });
    expect(second).toEqual(first);
    expect(lint({ bookings })).toEqual(first);
  });

  it("orders findings error → gap → tip", () => {
    const findings = lint({
      travelers: [SID],
      cards: [
        {
          id: "c1",
          name: "Sapphire",
          perks: [
            {
              id: "k1",
              name: "Hotel credit",
              kind: "statement_credit",
              valueCents: 5000,
              category: "hotel",
              usedThisPeriod: false,
            },
          ],
        },
      ],
      bookings: [
        stay("h1", "2027-07-12", "2027-07-14", [], { status: "planned" }),
        stay("h2", "2027-07-13", "2027-07-14"),
      ],
    });
    const severities = findings.map((f) => f.severity);
    expect(severities).toEqual(
      [...severities].sort(
        (a, b) => ["error", "gap", "tip"].indexOf(a) - ["error", "gap", "tip"].indexOf(b),
      ),
    );
    expect(severities).toContain("error");
    expect(severities).toContain("gap");
    expect(severities).toContain("tip");
  });

  it("ignores cancelled and draft bookings", () => {
    expect(
      codes({
        bookings: [
          stay("h1", "2027-07-12", "2027-07-15"),
          stay("h2", "2027-07-12", "2027-07-15", [], { status: "cancelled" }),
          stay("h3", "2027-07-12", "2027-07-15", [], { status: "draft" }),
        ],
      }),
    ).toEqual([]);
  });
});

describe("lintTrip — lodging", () => {
  it("reports every uncovered night when no lodging is booked", () => {
    const [f] = lint({});
    expect(f).toMatchObject({
      code: "lodging_gap",
      severity: "gap",
      id: "lodging_gap:t1:2027-07-12:2027-07-14",
    });
    expect(f!.message).toMatch(/No lodging booked yet for 3 nights \(Jul 12–Jul 14\)/);
  });

  it("reports a single-night hole between two stays", () => {
    const findings = lint({
      bookings: [stay("h1", "2027-07-12", "2027-07-13"), stay("h2", "2027-07-14", "2027-07-15")],
    });
    expect(findings).toHaveLength(1);
    expect(findings[0]!.message).toMatch(/No lodging covers 1 night \(Jul 13\)/);
  });

  it("does not treat the departure day as a night", () => {
    expect(codes({ bookings: [stay("h1", "2027-07-12", "2027-07-15")] })).toEqual([]);
  });

  it("derives stay dates from zoned instants, in the property's own zone", () => {
    // 2027-07-12 15:00 HST is 2027-07-13 01:00 UTC; checkout 11:00 HST on 15th.
    const hotel = booking({
      kind: "lodging",
      title: "Maui hotel",
      startsAt: "2027-07-13T01:00:00Z",
      startsAtTz: "Pacific/Honolulu",
      endsAt: "2027-07-15T21:00:00Z",
      endsAtTz: "Pacific/Honolulu",
      details: { propertyName: "Maui hotel" },
    });
    expect(codes({ bookings: [hotel] })).toEqual([]);
  });

  it("falls back to checkInDate + nights", () => {
    const hotel = booking({
      kind: "lodging",
      title: "KOA",
      details: { propertyName: "KOA", checkInDate: "2027-07-12", nights: 3 },
    });
    expect(codes({ bookings: [hotel] })).toEqual([]);
  });

  it("counts an overnight flight as a covered night", () => {
    const findings = lint({
      bookings: [
        flight("redeye", "OGG", "SEA", "2027-07-12T22:00:00Z", "2027-07-13T06:00:00Z"),
        stay("h1", "2027-07-13", "2027-07-15"),
      ],
    });
    expect(findings.map((f) => f.code)).toEqual([]);
  });

  it("uses the stays' own span when the trip has no dates", () => {
    const findings = lint({
      trip: { id: "t1", startsOn: null, endsOn: null },
      bookings: [stay("h1", "2027-07-01", "2027-07-02"), stay("h2", "2027-07-04", "2027-07-05")],
    });
    expect(findings.map((f) => f.id)).toEqual(["lodging_gap:t1:2027-07-02:2027-07-03"]);
  });

  it("flags overlapping stays for the same party", () => {
    const findings = lint({
      bookings: [stay("h1", "2027-07-12", "2027-07-14"), stay("h2", "2027-07-13", "2027-07-15")],
    });
    expect(findings).toHaveLength(1);
    expect(findings[0]).toMatchObject({
      code: "lodging_overlap",
      severity: "error",
      bookingIds: ["h1", "h2"],
    });
    expect(findings[0]!.id).toMatch(/^lodging_overlap:h1\+h2:[0-9a-z]+$/);
    expect(findings[0]!.message).toMatch(/overlap for 1 night \(Jul 13\)/);
  });

  it("does not flag a split party sleeping in two places", () => {
    expect(
      codes({
        travelers: [SID, PAT],
        bookings: [
          stay("h1", "2027-07-12", "2027-07-15", ["p_sid"]),
          stay("h2", "2027-07-12", "2027-07-15", ["p_pat"]),
        ],
      }),
    ).toEqual([]);
  });
});

describe("lintTrip — per-traveler booking overlaps", () => {
  const travelers = [SID, ALEX];

  it("flags a traveler booked on two things at once (UTC instants, not wall clocks)", () => {
    // 10:00 PDT = 17:00Z; the activity is 18:00Z → overlaps the 17:00–20:00Z flight.
    const tour = booking({
      id: "tour",
      kind: "activity",
      title: "Snorkel tour",
      startsAt: "2027-07-12T18:00:00Z",
      startsAtTz: "Pacific/Honolulu",
      endsAt: "2027-07-12T21:00:00Z",
      endsAtTz: "Pacific/Honolulu",
      personIds: ["p_sid"],
    });
    const f = flight(
      "dl1",
      "SEA",
      "OGG",
      "2027-07-12T17:00:00Z",
      "2027-07-12T20:00:00Z",
      ["p_sid", "p_alex"],
      {
        startsAtTz: "America/Los_Angeles",
        endsAtTz: "Pacific/Honolulu",
      },
    );
    const findings = lint({
      travelers,
      bookings: [f, tour, stay("h", "2027-07-12", "2027-07-15")],
    });
    const overlap = findings.find((x) => x.code === "booking_overlap");
    expect(overlap).toMatchObject({
      severity: "error",
      personIds: ["p_sid"],
      bookingIds: ["dl1", "tour"],
    });
    expect(overlap!.id).toMatch(/^booking_overlap:dl1\+tour:[0-9a-z]+$/);
    expect(overlap!.message).toMatch(/^Sid is booked on Flight dl1 and Snorkel tour.*2h overlap/);
  });

  it("does not flag different travelers doing different things at the same time", () => {
    const a = booking({
      kind: "activity",
      title: "Spa",
      startsAt: "2027-07-13T18:00:00Z",
      endsAt: "2027-07-13T20:00:00Z",
      personIds: ["p_sid"],
    });
    const b = booking({
      kind: "activity",
      title: "Golf",
      startsAt: "2027-07-13T18:00:00Z",
      endsAt: "2027-07-13T22:00:00Z",
      personIds: ["p_alex"],
    });
    expect(codes({ travelers, bookings: [a, b, stay("h", "2027-07-12", "2027-07-15")] })).toEqual(
      [],
    );
  });

  it("does not flag back-to-back bookings that merely touch", () => {
    const a = booking({
      kind: "activity",
      title: "A",
      startsAt: "2027-07-13T18:00:00Z",
      endsAt: "2027-07-13T20:00:00Z",
    });
    const b = booking({
      kind: "activity",
      title: "B",
      startsAt: "2027-07-13T20:00:00Z",
      endsAt: "2027-07-13T22:00:00Z",
    });
    expect(codes({ bookings: [a, b, stay("h", "2027-07-12", "2027-07-15")] })).toEqual([]);
  });

  it("treats a booking with no people as the whole party", () => {
    const a = booking({
      kind: "activity",
      title: "Luau",
      startsAt: "2027-07-13T04:00:00Z",
      endsAt: "2027-07-13T07:00:00Z",
    });
    const b = booking({
      kind: "activity",
      title: "Night dive",
      startsAt: "2027-07-13T05:00:00Z",
      endsAt: "2027-07-13T06:00:00Z",
      personIds: ["p_alex"],
    });
    const f = lint({ travelers, bookings: [a, b, stay("h", "2027-07-12", "2027-07-15")] });
    expect(f.find((x) => x.code === "booking_overlap")?.personIds).toEqual(["p_alex"]);
  });

  it("does not count lodging or car rentals as exclusive", () => {
    const car = booking({
      kind: "car",
      title: "Car",
      startsAt: "2027-07-12T22:00:00Z",
      endsAt: "2027-07-15T18:00:00Z",
      details: { vendor: "Hertz" },
    });
    const tour = booking({
      kind: "activity",
      title: "Tour",
      startsAt: "2027-07-13T18:00:00Z",
      endsAt: "2027-07-13T20:00:00Z",
    });
    expect(codes({ bookings: [car, tour, stay("h", "2027-07-12", "2027-07-15")] })).toEqual([]);
  });
});

describe("lintTrip — flight connections", () => {
  const h = stay("h", "2027-07-12", "2027-07-15");

  it("flags a tight connection at the same airport", () => {
    const findings = lint({
      travelers: [SID],
      bookings: [
        flight("a", "SEA", "DEN", "2027-07-12T15:00:00Z", "2027-07-12T17:00:00Z"),
        flight("b", "DEN", "OGG", "2027-07-12T17:35:00Z", "2027-07-12T23:00:00Z"),
        h,
      ],
    });
    expect(findings).toHaveLength(1);
    expect(findings[0]).toMatchObject({ code: "tight_connection", severity: "gap" });
    expect(findings[0]!.id).toMatch(/^tight_connection:a\+b:[0-9a-z]+$/);
    expect(findings[0]!.message).toBe("Sid: only 35m between DL A and DL B at DEN (under 60m).");
    expect(findings[0]!.action).toEqual({ type: "booking", bookingId: "b", label: "Inspect DL B" });
  });

  it("respects a custom minimum connection time", () => {
    const bookings = [
      flight("a", "SEA", "DEN", "2027-07-12T15:00:00Z", "2027-07-12T17:00:00Z"),
      flight("b", "DEN", "OGG", "2027-07-12T17:35:00Z", "2027-07-12T23:00:00Z"),
      h,
    ];
    expect(codes({ bookings, options: { minConnectionMinutes: 30 } })).toEqual([]);
  });

  it("flags a connection that lands and departs at different airports", () => {
    const findings = lint({
      bookings: [
        flight("a", "SEA", "LGA", "2027-07-12T08:00:00Z", "2027-07-12T13:00:00Z"),
        flight("b", "JFK", "LHR", "2027-07-12T16:00:00Z", "2027-07-13T04:00:00Z"),
        stay("h", "2027-07-13", "2027-07-15"),
      ],
    });
    expect(findings.map((f) => f.code)).toEqual(["airport_mismatch"]);
    expect(findings[0]!.message).toBe("DL A lands at LGA, but DL B departs from JFK 3h later.");
  });

  it("does not treat flights days apart as a connection", () => {
    expect(
      codes({
        bookings: [
          flight("out", "SEA", "OGG", "2027-07-12T15:00:00Z", "2027-07-12T21:00:00Z"),
          flight("home", "HNL", "SEA", "2027-07-15T20:00:00Z", "2027-07-16T02:00:00Z"),
          h,
        ],
      }),
    ).toEqual([]);
  });

  it("evaluates connections per traveler", () => {
    // Sid takes a→b (tight); Alex takes a→c (comfortable).
    const findings = lint({
      travelers: [SID, ALEX],
      bookings: [
        flight("a", "SEA", "DEN", "2027-07-12T15:00:00Z", "2027-07-12T17:00:00Z", [
          "p_sid",
          "p_alex",
        ]),
        flight("b", "DEN", "OGG", "2027-07-12T17:30:00Z", "2027-07-12T23:00:00Z", ["p_sid"]),
        flight("c", "DEN", "LAX", "2027-07-12T20:00:00Z", "2027-07-12T22:00:00Z", ["p_alex"]),
        h,
      ],
    });
    const tight = findings.filter((f) => f.code === "tight_connection");
    expect(tight).toHaveLength(1);
    expect(tight[0]!.personIds).toEqual(["p_sid"]);
  });

  it("skips flights without both instants rather than guessing", () => {
    const undated = booking({
      kind: "flight",
      title: "TBD",
      details: { originIata: "DEN", destinationIata: "OGG" },
    });
    expect(
      codes({
        bookings: [
          flight("a", "SEA", "DEN", "2027-07-12T15:00:00Z", "2027-07-12T17:00:00Z"),
          undated,
          h,
        ],
      }),
    ).toEqual([]);
  });
});

describe("lintTrip — car vs flight timing", () => {
  const arrive = flight("dl412", "SEA", "OGG", "2027-07-12T18:40:00Z", "2027-07-13T00:40:00Z", [], {
    startsAtTz: "America/Los_Angeles",
    endsAtTz: "Pacific/Honolulu",
  });
  const depart = flight("dl419", "OGG", "SEA", "2027-07-15T20:00:00Z", "2027-07-16T02:00:00Z", [], {
    startsAtTz: "Pacific/Honolulu",
    endsAtTz: "America/Los_Angeles",
  });
  const h = stay("h", "2027-07-12", "2027-07-15");

  function car(startsAt: string, endsAt: string, details: Record<string, unknown> = {}) {
    return booking({
      id: "hertz",
      kind: "car",
      title: "Hertz SUV",
      startsAt,
      startsAtTz: "Pacific/Honolulu",
      endsAt,
      endsAtTz: "Pacific/Honolulu",
      details: { vendor: "Hertz", pickupLocation: "OGG Kahului Airport", ...details },
    });
  }

  it("flags a pickup before the flight lands at that airport", () => {
    // 12:30 HST = 22:30Z, flight lands 14:40 HST = 00:40Z next day.
    const findings = lint({
      bookings: [arrive, h, car("2027-07-12T22:30:00Z", "2027-07-15T18:00:00Z"), depart],
    });
    const conflict = findings.find((f) => f.code === "car_before_arrival");
    expect(conflict).toMatchObject({ severity: "error", label: "Timing conflict" });
    expect(conflict!.id).toMatch(/^car_before_arrival:hertz\+dl412:/);
    expect(conflict!.message).toBe(
      "Hertz pickup (12:30 PM HST) is 2h 10m before DL DL412 lands at OGG (2:40 PM HST).",
    );
    expect(conflict!.action).toMatchObject({ type: "booking", bookingId: "hertz" });
  });

  it("accepts a pickup after landing", () => {
    expect(
      codes({ bookings: [arrive, h, car("2027-07-13T01:30:00Z", "2027-07-15T18:00:00Z"), depart] }),
    ).toEqual([]);
  });

  it("never flags a pickup at the origin airport (driving to the gate)", () => {
    const toAirport = car("2027-07-12T15:00:00Z", "2027-07-12T17:00:00Z", {
      pickupLocation: "SEA",
      dropoffLocation: "SEA",
    });
    expect(codes({ bookings: [arrive, h, toAirport] })).toEqual([]);
  });

  it("flags a dropoff after the flight home departs", () => {
    // Drop off 11:00 HST = 21:00Z, flight leaves 10:00 HST = 20:00Z.
    const findings = lint({
      bookings: [arrive, h, car("2027-07-13T01:30:00Z", "2027-07-15T21:00:00Z"), depart],
    });
    const conflict = findings.find((f) => f.code === "car_after_departure");
    expect(conflict).toMatchObject({ severity: "error" });
    expect(conflict!.id).toMatch(/^car_after_departure:hertz\+dl419:/);
    expect(conflict!.message).toMatch(
      /Hertz dropoff \(11:00 AM HST\) is 1h after DL DL419 departs OGG/,
    );
  });

  it("ignores flights the car's people are not on", () => {
    const theirs = { ...arrive, personIds: ["p_alex"] };
    const mine = { ...car("2027-07-12T22:30:00Z", "2027-07-15T18:00:00Z"), personIds: ["p_sid"] };
    const findings = lint({ travelers: [SID, ALEX], bookings: [theirs, h, mine] });
    expect(findings.some((f) => f.code === "car_before_arrival")).toBe(false);
  });
});

describe("lintTrip — traveler coverage", () => {
  const h = (ids: string[]) => stay("h", "2027-07-12", "2027-07-15", ids);

  it("flags a trip traveler missing from the return flight", () => {
    const findings = lint({
      travelers: [SID, ALEX, PAT],
      bookings: [
        flight("dl412", "SEA", "OGG", "2027-07-12T15:00:00Z", "2027-07-12T21:00:00Z", [
          "p_sid",
          "p_alex",
          "p_pat",
        ]),
        flight("dl419", "OGG", "SEA", "2027-07-15T20:00:00Z", "2027-07-16T02:00:00Z", [
          "p_sid",
          "p_alex",
        ]),
        h(["p_sid", "p_alex", "p_pat"]),
      ],
    });
    expect(findings).toHaveLength(1);
    expect(findings[0]).toMatchObject({
      code: "traveler_missing_from_flight",
      severity: "gap",
      personIds: ["p_pat"],
      bookingIds: ["dl419"],
      id: "traveler_missing_from_flight:dl419:p_pat",
    });
    expect(findings[0]!.message).toBe(
      "Grandma Pat is on other flights this trip but not on DL DL419 (OGG→SEA).",
    );
  });

  it("flags a trip traveler on no booking at all", () => {
    const findings = lint({ travelers: [SID, PAT], bookings: [h(["p_sid"])] });
    // Pat also has nowhere to sleep — per-traveler lodging coverage.
    expect(findings.map((f) => f.id)).toEqual([
      "lodging_gap:t1:2027-07-12:2027-07-14:p_pat",
      "traveler_unbooked:p_pat",
    ]);
    const unbooked = findings.find((f) => f.code === "traveler_unbooked")!;
    expect(unbooked.action).toEqual({ type: "tab", tab: "travelers", label: "Open travelers" });
  });

  it("treats a booking with no people as covering everyone", () => {
    expect(codes({ travelers: [SID, PAT], bookings: [h([])] })).toEqual([]);
  });

  it("flags someone on a booking who is not on the trip roster, by name", () => {
    const findings = lint({
      travelers: [SID],
      people: [SID, ALEX],
      bookings: [h(["p_sid", "p_alex"])],
    });
    expect(findings.map((f) => f.code)).toEqual(["booking_person_not_on_trip"]);
    expect(findings[0]!.message).toBe("Alex is on Hotel h but not on the trip's traveler list.");
  });

  it("stays quiet about the roster when the roster is empty", () => {
    expect(codes({ travelers: [], bookings: [h(["p_sid"])] })).toEqual([]);
  });
});

describe("lintTrip — card perk nudges", () => {
  const cards = (perks: LintCard["perks"]): LintCard[] => [
    { id: "c1", name: "Sapphire Reserve", perks },
  ];
  const perk = (overrides: Partial<LintCard["perks"][number]> = {}) => ({
    id: "k1",
    name: "Travel credit",
    kind: "statement_credit",
    valueCents: 30000,
    category: "travel",
    usedThisPeriod: false,
    ...overrides,
  });
  const planned = stay("h", "2027-07-12", "2027-07-15", [], {
    status: "planned",
    title: "Maui resort",
  });

  it("nudges an unspent credit toward a matching planned booking", () => {
    const findings = lint({ cards: cards([perk()]), bookings: [planned] });
    expect(findings).toEqual([
      {
        id: "unspent_perk:k1",
        code: "unspent_perk",
        severity: "tip",
        label: "Unspent card perk",
        message:
          "$300.00 Travel credit on Sapphire Reserve is unspent — it could cover Maui resort (planned).",
        bookingIds: ["h"],
        personIds: [],
        action: { type: "route", href: "/cards", label: "View cards" },
      },
    ]);
  });

  it("matches a free night only to lodging", () => {
    const fn = perk({ kind: "free_night", name: "Anniversary night", category: null });
    const f = flight("a", "SEA", "OGG", "2027-07-12T15:00:00Z", "2027-07-12T21:00:00Z", [], {
      status: "planned",
    });
    const booked = stay("h2", "2027-07-12", "2027-07-15");
    expect(codes({ cards: cards([fn]), bookings: [f, booked] })).toEqual([]);
    expect(codes({ cards: cards([fn]), bookings: [planned] })).toEqual(["unspent_perk"]);
  });

  it("matches an airline credit to a planned flight, not a hotel", () => {
    const air = perk({ name: "Airline fee credit", category: "airline", kind: "fee_offset" });
    expect(codes({ cards: cards([air]), bookings: [planned] })).toEqual([]);
    const f = flight("a", "SEA", "OGG", "2027-07-12T15:00:00Z", "2027-07-12T21:00:00Z", [], {
      status: "planned",
    });
    const findings = lint({
      cards: cards([air]),
      bookings: [f, stay("h2", "2027-07-12", "2027-07-15")],
    });
    expect(findings.map((x) => x.bookingIds)).toEqual([["a"]]);
  });

  it("skips perks already used, worthless, multipliers, or unrelated categories", () => {
    const perks = [
      perk({ id: "used", usedThisPeriod: true }),
      perk({ id: "none", valueCents: null }),
      perk({ id: "mult", kind: "multiplier", valueCents: 0 }),
      perk({ id: "lounge", kind: "lounge", name: "Priority Pass" }),
      perk({ id: "stream", name: "Streaming credit", category: "streaming" }),
    ];
    expect(codes({ cards: cards(perks), bookings: [planned] })).toEqual([]);
  });

  it("only nudges toward planned bookings that are still upcoming", () => {
    const booked = stay("h2", "2027-07-12", "2027-07-15");
    expect(codes({ cards: cards([perk()]), bookings: [booked] })).toEqual([]);
    expect(
      codes({
        cards: cards([perk()]),
        bookings: [planned],
        today: "2027-08-01",
        trip: { id: "t1", startsOn: null, endsOn: null },
      }),
    ).toEqual([]);
  });
});

describe("lintTrip — passports", () => {
  it("folds the passport check in, expired as error and short as gap", () => {
    const findings = lint({
      travelers: [
        { id: "p1", displayName: "Finn", passportExpiry: "2027-09-01" },
        { id: "p2", displayName: "Maya", passportExpiry: "2027-01-01" },
      ],
      bookings: [stay("h", "2027-07-12", "2027-07-15")],
    });
    expect(findings.map((f) => [f.code, f.severity, f.personIds[0]])).toEqual([
      ["passport", "error", "p2"],
      ["passport", "gap", "p1"],
    ]);
    expect(findings[1]!.message).toMatch(/under six months/);
  });
});

/* ───────────── regressions from adversarial review ───────────── */

describe("lintTrip — never throws on hostile dates (review #1)", () => {
  const hostile = (details: Record<string, unknown>, extra: Partial<LintBooking> = {}) =>
    booking({
      kind: "lodging",
      title: "Hotel",
      details: { propertyName: "Hotel", ...details },
      ...extra,
    });

  it("survives nights: 1e9 and clamps the stay to MAX_LINT_DAYS", () => {
    const run = () =>
      lint({
        trip: { id: "t1", startsOn: null, endsOn: null },
        bookings: [hostile({ checkInDate: "2027-07-12", nights: 1_000_000_000 })],
      });
    expect(run).not.toThrow();
    expect(run()).toEqual([]);
  });

  it("survives a stay that runs to the end of the calendar", () => {
    const findings = lint({
      bookings: [
        hostile({ checkInDate: "2027-07-12", checkOutDate: "9999-12-31" }),
        hostile({ checkInDate: "2027-07-13", nights: Number.MAX_SAFE_INTEGER }),
      ],
    });
    expect(findings.map((f) => f.code)).toEqual(["lodging_overlap"]);
    // Both clamp to MAX_LINT_DAYS from their own check-in: a 365-night overlap, computed without a crash.
    expect(findings[0]!.message).toMatch(/overlap for 365 nights/);
  });

  it("bounds an extreme trip range to MAX_LINT_DAYS nights", () => {
    const findings = lint({ trip: { id: "t1", startsOn: "0001-01-01", endsOn: "9999-12-31" } });
    expect(findings).toHaveLength(1);
    expect(findings[0]!.message).toMatch(new RegExp(`for ${MAX_LINT_DAYS} nights`));
  });

  it("survives a range at the very end of the four-digit calendar", () => {
    expect(() =>
      lint({
        trip: { id: "t1", startsOn: "9999-12-30", endsOn: "9999-12-31" },
        bookings: [hostile({ checkInDate: "9999-12-30", nights: 5 })],
      }),
    ).not.toThrow();
  });

  it("ignores out-of-range instants and nonsense zones instead of crashing", () => {
    const weird = [
      booking({
        kind: "lodging",
        title: "Far",
        startsAt: "+275760-09-13T00:00:00Z",
        startsAtTz: "UTC",
        endsAt: "+275760-09-13T00:00:00Z",
        endsAtTz: "UTC",
        details: { propertyName: "Far" },
      }),
      flight("f", "SEA", "OGG", "2027-07-12T15:00:00Z", "9999-12-31T00:00:00Z"),
      booking({
        kind: "car",
        title: "Car",
        startsAt: "2027-07-12T15:00:00Z",
        startsAtTz: "Not/AZone",
        endsAt: "2027-07-12T16:00:00Z",
        endsAtTz: "Not/AZone",
        details: { vendor: "X" },
      }),
      hostile({ checkInDate: "2027-02-30", checkOutDate: "2027-03-02" }),
    ];
    expect(() => lint({ bookings: weird })).not.toThrow();
  });
});

describe("lintTrip — per-traveler lodging coverage (review #2)", () => {
  it("does not let one traveler's hotel hide another's missing bed", () => {
    const findings = lint({
      travelers: [SID, PAT],
      bookings: [
        stay("h1", "2027-07-12", "2027-07-15", ["p_sid"]),
        stay("h2", "2027-07-12", "2027-07-13", ["p_pat"]),
      ],
    });
    expect(findings).toHaveLength(1);
    expect(findings[0]).toMatchObject({
      code: "lodging_gap",
      personIds: ["p_pat"],
      id: "lodging_gap:t1:2027-07-13:2027-07-14:p_pat",
      message: "No lodging covers Grandma Pat for 2 nights (Jul 13–Jul 14).",
    });
  });

  it("groups an identical gap shared by everyone into one unnamed row", () => {
    const findings = lint({
      travelers: [SID, ALEX],
      bookings: [stay("h1", "2027-07-12", "2027-07-13"), stay("h2", "2027-07-14", "2027-07-15")],
    });
    expect(findings).toHaveLength(1);
    expect(findings[0]).toMatchObject({
      id: "lodging_gap:t1:2027-07-13:2027-07-13",
      personIds: ["p_alex", "p_sid"],
      message: "No lodging covers 1 night (Jul 13).",
    });
  });

  it("groups a gap shared by a subset, naming them", () => {
    const findings = lint({
      travelers: [SID, ALEX, PAT],
      bookings: [stay("h1", "2027-07-12", "2027-07-15", ["p_sid"])],
    }).filter((f) => f.code === "lodging_gap");
    expect(findings).toHaveLength(1);
    expect(findings[0]!.personIds).toEqual(["p_alex", "p_pat"]);
    expect(findings[0]!.message).toBe(
      "No lodging booked yet for Alex and Grandma Pat for 3 nights (Jul 12–Jul 14).",
    );
  });

  it("only covers an overnight flight's own passengers", () => {
    const findings = lint({
      travelers: [SID, PAT],
      bookings: [
        flight("redeye", "OGG", "SEA", "2027-07-12T22:00:00Z", "2027-07-13T06:00:00Z", ["p_sid"]),
        stay("h1", "2027-07-13", "2027-07-15"),
        stay("h0", "2027-07-12", "2027-07-13", ["p_pat"]),
      ],
    });
    expect(findings.filter((f) => f.code === "lodging_gap")).toEqual([]);
    const without = lint({
      travelers: [SID, PAT],
      bookings: [
        flight("redeye", "OGG", "SEA", "2027-07-12T22:00:00Z", "2027-07-13T06:00:00Z", ["p_sid"]),
        stay("h1", "2027-07-13", "2027-07-15"),
      ],
    }).filter((f) => f.code === "lodging_gap");
    expect(without.map((f) => f.personIds)).toEqual([["p_pat"]]);
  });

  it("counts a date-line-crossing red-eye as the nights it skips (HNL→AKL)", () => {
    // Leaves HNL Jul 12 14:00 HST, lands AKL Jul 14 09:00 NZST: Jul 12 and 13 are on the plane.
    const findings = lint({
      trip: { id: "t1", startsOn: "2027-07-12", endsOn: "2027-07-16" },
      bookings: [
        booking({
          kind: "flight",
          title: "NZ9",
          startsAt: "2027-07-13T00:00:00Z",
          startsAtTz: "Pacific/Honolulu",
          endsAt: "2027-07-13T21:00:00Z",
          endsAtTz: "Pacific/Auckland",
          details: { originIata: "HNL", destinationIata: "AKL" },
        }),
        booking({
          kind: "lodging",
          title: "Auckland hotel",
          // Check in 15:00 NZST Jul 14 (03:00Z Jul 14), out 10:00 NZST Jul 16.
          startsAt: "2027-07-14T03:00:00Z",
          startsAtTz: "Pacific/Auckland",
          endsAt: "2027-07-15T22:00:00Z",
          endsAtTz: "Pacific/Auckland",
          details: { propertyName: "Auckland hotel" },
        }),
      ],
    });
    expect(findings).toEqual([]);
  });

  it("reads stay dates in the property's zone across a DST change", () => {
    // Check in 2027-11-06 23:30 EDT (03:30Z Nov 7); DST ends Nov 7 at 02:00.
    // Check out 2027-11-08 11:00 EST (16:00Z).
    const hotel = booking({
      kind: "lodging",
      title: "NYC hotel",
      startsAt: "2027-11-07T03:30:00Z",
      startsAtTz: "America/New_York",
      endsAt: "2027-11-08T16:00:00Z",
      endsAtTz: "America/New_York",
      details: { propertyName: "NYC hotel" },
    });
    expect(
      lint({ trip: { id: "t1", startsOn: "2027-11-06", endsOn: "2027-11-08" }, bookings: [hotel] }),
    ).toEqual([]);
  });
});

describe("lintTrip — dismissal ids carry no passport data (review #3)", () => {
  it("keys passport findings by status, never by expiry date", () => {
    const findings = lint({
      travelers: [
        { id: "p1", displayName: "Finn", passportExpiry: "2027-09-01" },
        { id: "p2", displayName: "Maya", passportExpiry: "2027-01-02" },
      ],
      bookings: [stay("h", "2027-07-12", "2027-07-15")],
    });
    expect(findings.map((f) => f.id)).toEqual(["passport:p2:expired", "passport:p1:short"]);
    for (const f of findings) {
      expect(f.id).not.toMatch(/\d{4}-\d{2}-\d{2}/);
      expect(f.id).not.toContain("2027");
    }
  });
});

describe("lintTrip — journey-level flight coverage (review #4)", () => {
  const h = stay("h", "2027-07-12", "2027-07-15");
  const ALICE: LintPerson = { id: "p_alice", displayName: "Alice" };
  const BOB: LintPerson = { id: "p_bob", displayName: "Bob" };

  it("does not flag split-origin travelers meeting at the destination", () => {
    const findings = lint({
      travelers: [ALICE, BOB],
      bookings: [
        flight("as1", "SEA", "OGG", "2027-07-12T15:00:00Z", "2027-07-12T21:00:00Z", ["p_alice"]),
        flight("ua1", "BOS", "SFO", "2027-07-12T11:00:00Z", "2027-07-12T17:30:00Z", ["p_bob"]),
        flight("ua2", "SFO", "OGG", "2027-07-12T19:00:00Z", "2027-07-12T23:30:00Z", ["p_bob"]),
        flight("as2", "OGG", "SEA", "2027-07-15T20:00:00Z", "2027-07-16T02:00:00Z", ["p_alice"]),
        flight("ua3", "OGG", "BOS", "2027-07-15T18:00:00Z", "2027-07-16T06:00:00Z", ["p_bob"]),
        h,
      ],
    });
    expect(findings).toEqual([]);
  });

  it("still flags the traveler with no way home", () => {
    const findings = lint({
      travelers: [ALICE, BOB],
      bookings: [
        flight("as1", "SEA", "OGG", "2027-07-12T15:00:00Z", "2027-07-12T21:00:00Z", ["p_alice"]),
        flight("ua2", "SFO", "OGG", "2027-07-12T19:00:00Z", "2027-07-12T23:30:00Z", ["p_bob"]),
        flight("as2", "OGG", "SEA", "2027-07-15T20:00:00Z", "2027-07-16T02:00:00Z", ["p_alice"]),
        h,
      ],
    });
    expect(findings.map((f) => [f.code, f.personIds, f.bookingIds])).toEqual([
      ["traveler_missing_from_flight", ["p_bob"], ["as2"]],
    ]);
  });

  it("flags someone stranded at the connecting airport", () => {
    const findings = lint({
      travelers: [SID, PAT],
      bookings: [
        flight("a", "SEA", "DEN", "2027-07-12T15:00:00Z", "2027-07-12T17:00:00Z", [
          "p_sid",
          "p_pat",
        ]),
        flight("b", "DEN", "OGG", "2027-07-12T18:30:00Z", "2027-07-12T23:00:00Z", ["p_sid"]),
        h,
      ],
    });
    const missing = findings.find((f) => f.code === "traveler_missing_from_flight")!;
    expect(missing.personIds).toEqual(["p_pat"]);
    expect(missing.bookingIds).toEqual(["a", "b"]);
    expect(missing.message).toBe(
      "Grandma Pat is on other flights this trip but not on DL A + DL B (SEA→OGG).",
    );
  });

  it("uses whole-party semantics for flights with no people attached", () => {
    // The outbound has nobody attached (= everyone); the return names only Sid.
    const findings = lint({
      travelers: [SID, PAT],
      bookings: [
        flight("out", "SEA", "OGG", "2027-07-12T15:00:00Z", "2027-07-12T21:00:00Z"),
        flight("home", "OGG", "SEA", "2027-07-15T20:00:00Z", "2027-07-16T02:00:00Z", ["p_sid"]),
        h,
      ],
    });
    expect(findings.map((f) => [f.code, f.personIds])).toEqual([
      ["traveler_missing_from_flight", ["p_pat"]],
    ]);
  });
});

describe("lintTrip — ids change when the condition changes (review #5)", () => {
  const h = stay("h", "2027-07-12", "2027-07-15");
  const connection = (departs: string) =>
    lint({
      bookings: [
        flight("a", "SEA", "DEN", "2027-07-12T15:00:00Z", "2027-07-12T17:00:00Z"),
        flight("b", "DEN", "OGG", departs, "2027-07-12T23:00:00Z"),
        h,
      ],
    })[0]!.id;

  it("re-keys a tight connection when it gets tighter", () => {
    const at55 = connection("2027-07-12T17:55:00Z");
    const at5 = connection("2027-07-12T17:05:00Z");
    expect(at55).toMatch(/^tight_connection:a\+b:/);
    expect(at5).toMatch(/^tight_connection:a\+b:/);
    expect(at5).not.toBe(at55);
    expect(connection("2027-07-12T17:55:00Z")).toBe(at55);
  });

  it("re-keys a booking overlap when either booking moves", () => {
    const overlapId = (end: string) =>
      lint({
        bookings: [
          booking({
            id: "x",
            kind: "activity",
            title: "X",
            startsAt: "2027-07-13T18:00:00Z",
            endsAt: "2027-07-13T20:00:00Z",
          }),
          booking({
            id: "y",
            kind: "activity",
            title: "Y",
            startsAt: "2027-07-13T19:00:00Z",
            endsAt: end,
          }),
          h,
        ],
      })[0]!.id;
    expect(overlapId("2027-07-13T21:00:00Z")).not.toBe(overlapId("2027-07-13T23:00:00Z"));
  });

  it("measures a connection across a DST change in real minutes", () => {
    // DST starts 2027-03-14 02:00 in Denver. Land 01:30 MST (08:30Z),
    // depart 03:10 MDT (09:10Z): 40 real minutes though the clocks say 1h40.
    const findings = lint({
      trip: { id: "t1", startsOn: null, endsOn: null },
      bookings: [
        flight("a", "SEA", "DEN", "2027-03-14T05:00:00Z", "2027-03-14T08:30:00Z", [], {
          endsAtTz: "America/Denver",
        }),
        flight("b", "DEN", "ORD", "2027-03-14T09:10:00Z", "2027-03-14T11:30:00Z", [], {
          startsAtTz: "America/Denver",
        }),
      ],
    });
    expect(findings.map((f) => f.code)).toEqual(["tight_connection"]);
    expect(findings[0]!.message).toMatch(/only 40m between/);
  });
});

describe("lintTrip — free nights without a dollar value (review #6)", () => {
  it("nudges an unvalued free night with non-monetary wording", () => {
    const findings = lint({
      cards: [
        {
          id: "c1",
          name: "Hyatt card",
          perks: [
            {
              id: "fn",
              name: "Anniversary night",
              kind: "free_night",
              valueCents: null,
              category: null,
              usedThisPeriod: false,
            },
          ],
        },
      ],
      bookings: [
        stay("h", "2027-07-12", "2027-07-15", [], { status: "planned", title: "Park Hyatt" }),
      ],
    });
    expect(findings.map((f) => f.message)).toEqual([
      "Unspent free night on Hyatt card (Anniversary night) — it could cover Park Hyatt (planned).",
    ]);
    expect(findings[0]!.message).not.toContain("$");
  });

  it("still skips an unvalued statement credit", () => {
    expect(
      codes({
        cards: [
          {
            id: "c1",
            name: "X",
            perks: [
              {
                id: "k",
                name: "Hotel credit",
                kind: "statement_credit",
                valueCents: null,
                category: "hotel",
                usedThisPeriod: false,
              },
            ],
          },
        ],
        bookings: [stay("h", "2027-07-12", "2027-07-15", [], { status: "planned" })],
      }),
    ).toEqual([]);
  });
});

describe("lintTrip — unbooked travelers with no active bookings (review #7)", () => {
  it("reports everyone when every booking is cancelled or draft", () => {
    const findings = lint({
      travelers: [SID, PAT],
      bookings: [
        stay("h", "2027-07-12", "2027-07-15", ["p_sid", "p_pat"], { status: "cancelled" }),
        stay("h2", "2027-07-12", "2027-07-15", ["p_sid"], { status: "draft" }),
      ],
    });
    const unbooked = findings.find((f) => f.code === "traveler_unbooked")!;
    expect(unbooked).toMatchObject({
      id: "traveler_unbooked:p_pat+p_sid",
      personIds: ["p_pat", "p_sid"],
      message: "Grandma Pat and Sid are on the trip but not on any booking yet.",
    });
  });

  it("reports travelers on a trip with no bookings at all", () => {
    expect(codes({ travelers: [SID] })).toContain("traveler_unbooked");
  });
});
