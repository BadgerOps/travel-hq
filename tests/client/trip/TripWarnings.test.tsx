import { describe, it, expect, vi, beforeEach } from "vitest";
import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { TripWarnings } from "../../../src/client/trip/TripWarnings.js";
import { lintTrip } from "../../../src/client/lib/trip-linter.js";
import {
  dismissalKey,
  loadDismissed,
  saveDismissed,
  type DismissalStorage,
} from "../../../src/client/trip/lint-dismissals.js";

/* An in-memory Storage, so each test owns its persistence and can inspect it. */
function memoryStorage(
  seed: Record<string, string> = {},
): DismissalStorage & { data: Map<string, string> } {
  const data = new Map(Object.entries(seed));
  return {
    data,
    getItem: (k) => data.get(k) ?? null,
    setItem: (k, v) => void data.set(k, v),
    removeItem: (k) => void data.delete(k),
  };
}

function person(id: string, name: string, expiry: string | null = null) {
  return { id, displayName: name, passportExpiry: expiry };
}

function booking(overrides: Record<string, unknown>) {
  return {
    tripId: "t1",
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
    ...overrides,
  };
}

const UNDATED = { id: "t1", startsOn: null, endsOn: null };

// An undated booking with nobody attached covers the whole party, so the
// passport-only tests below are not also about unbooked travellers.
const WHOLE_PARTY = [booking({ id: "w", kind: "activity", title: "Welcome dinner" })] as never;
const DATED = { id: "t1", startsOn: "2026-10-09", endsOn: "2026-10-11" };

// Two overlapping stays (error) + a free night with a planned stay (tip) +
// an unbooked traveller (gap): one of each severity.
const HOTEL_A = booking({
  id: "hA",
  kind: "lodging",
  title: "Inn A",
  status: "planned",
  personIds: ["p1"],
  details: { propertyName: "Inn A", checkInDate: "2026-10-09", checkOutDate: "2026-10-11" },
});
const HOTEL_B = booking({
  id: "hB",
  kind: "lodging",
  title: "Inn B",
  personIds: ["p1"],
  details: { propertyName: "Inn B", checkInDate: "2026-10-10", checkOutDate: "2026-10-11" },
});
const CARDS = [
  {
    id: "c1",
    name: "Venture",
    issuer: null,
    pointsProgram: null,
    pointsBalance: null,
    balanceUpdatedAt: null,
    unspentCents: 25000,
    perks: [
      {
        id: "k1",
        cardId: "c1",
        name: "Hotel credit",
        kind: "statement_credit",
        valueCents: 25000,
        multiplier: null,
        category: "hotel",
        cadence: "annual",
        resetMonthDay: null,
        usedAt: null,
        usedThisPeriod: false,
      },
    ],
  },
];

type Props = Parameters<typeof TripWarnings>[0];

// Ids carry a fingerprint of the condition, so take them from the engine
// rather than hard-coding them.
const OVERLAP_ID = lintTrip({
  trip: DATED,
  bookings: [HOTEL_A, HOTEL_B] as never,
  travelers: [],
  today: "2026-07-21",
}).find((f) => f.code === "lodging_overlap")!.id;

function renderWarnings(props: Partial<Props> = {}) {
  const storage = props.storage === undefined ? memoryStorage() : props.storage;
  const utils = render(
    <TripWarnings trip={UNDATED} travelers={[]} today="2026-07-21" {...props} storage={storage} />,
  );
  return { ...utils, storage };
}

function fullTrip(extra: Partial<Props> = {}) {
  return renderWarnings({
    trip: DATED,
    travelers: [person("p1", "Finn"), person("p2", "Maya")] as never,
    bookings: [HOTEL_A, HOTEL_B] as never,
    cards: CARDS as never,
    ...extra,
  });
}

beforeEach(() => {
  window.localStorage.clear();
});

describe("TripWarnings — passports (carried over from the banner)", () => {
  it("renders nothing when every passport is comfortable", () => {
    const { container } = renderWarnings({
      travelers: [person("p1", "Badger", "2028-01-01")] as never,
      bookings: WHOLE_PARTY,
    });
    expect(container).toBeEmptyDOMElement();
  });

  it("warns about a passport short of validity at arrival", () => {
    renderWarnings({
      trip: { id: "t1", startsOn: "2026-10-09", endsOn: null },
      travelers: [person("p1", "Finn", "2027-01-15")] as never,
    });
    const panel = screen.getByTestId("trip-linter");
    expect(panel).toHaveTextContent(/Finn/);
    expect(panel).toHaveTextContent(/under six months/i);
  });

  it("lists every affected traveller, not just the first", () => {
    renderWarnings({
      trip: { id: "t1", startsOn: "2026-10-09", endsOn: null },
      travelers: [
        person("p1", "Finn", "2027-01-15"),
        person("p2", "Maya", "2026-01-01"),
        person("p3", "Badger", "2028-01-01"),
      ] as never,
      bookings: WHOLE_PARTY,
    });
    const panel = screen.getByTestId("trip-linter");
    expect(panel).toHaveTextContent(/Finn/);
    expect(panel).toHaveTextContent(/Maya/);
    expect(panel).not.toHaveTextContent(/Badger/);
  });

  it("renders nothing for a trip with no travellers and no bookings", () => {
    const { container } = renderWarnings();
    expect(container).toBeEmptyDOMElement();
  });
});

describe("TripWarnings — grouping and badges", () => {
  it("summarises counts per severity in a status line", () => {
    fullTrip();
    const status = screen.getByRole("status");
    expect(status).toHaveTextContent("1 conflict");
    expect(status).toHaveTextContent("2 gaps");
    expect(status).toHaveTextContent("1 tip");
  });

  it("groups rows under Conflicts, Gaps and Tips in severity order", () => {
    fullTrip();
    const groups = screen.getAllByRole("group");
    expect(groups.map((g) => within(g).getByRole("heading").textContent)).toEqual([
      "Conflicts",
      "Gaps",
      "Tips",
    ]);
    expect(within(groups[0]!).getByText(/Inn A and Inn B overlap/)).toBeInTheDocument();
    expect(
      within(groups[1]!).getByText(/Maya is on the trip but not on any booking/),
    ).toBeInTheDocument();
    expect(within(groups[1]!).getByText(/No lodging booked yet for Maya/)).toBeInTheDocument();
    expect(within(groups[2]!).getByText(/\$250\.00 Hotel credit on Venture/)).toBeInTheDocument();
  });

  it("tags each row with a severity badge", () => {
    fullTrip();
    const rows = screen.getAllByRole("listitem");
    expect(rows.map((r) => r.className)).toEqual([
      expect.stringContaining("sev-error"),
      expect.stringContaining("sev-gap"),
      expect.stringContaining("sev-gap"),
      expect.stringContaining("sev-tip"),
    ]);
    expect(within(rows[0]!).getByText("Double-booked lodging")).toHaveClass("lint-tag-error");
  });
});

describe("TripWarnings — dismiss and restore", () => {
  it("dismisses a finding and persists it per trip", async () => {
    const { storage } = fullTrip();
    await userEvent.click(
      screen.getByRole("button", { name: /^Dismiss: Inn A and Inn B overlap/ }),
    );

    expect(screen.queryByText(/Inn A and Inn B overlap/)).not.toBeInTheDocument();
    expect(screen.getByRole("status")).not.toHaveTextContent(/conflict/);
    expect(
      JSON.parse((storage as ReturnType<typeof memoryStorage>).data.get(dismissalKey("t1"))!),
    ).toEqual([OVERLAP_ID]);
  });

  it("moves focus to the panel heading after a dismissal", async () => {
    fullTrip();
    await userEvent.click(screen.getByRole("button", { name: /^Dismiss: Inn A/ }));
    expect(screen.getByRole("heading", { name: "Trip check" })).toHaveFocus();
  });

  it("remembers dismissals across remounts", () => {
    const storage = memoryStorage({ [dismissalKey("t1")]: JSON.stringify([OVERLAP_ID]) });
    fullTrip({ storage });
    expect(screen.queryByText(/Inn A and Inn B overlap/)).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Show dismissed (1)" })).toBeInTheDocument();
  });

  it("keeps dismissals separate per trip", () => {
    const storage = memoryStorage({ [dismissalKey("other")]: JSON.stringify([OVERLAP_ID]) });
    fullTrip({ storage });
    expect(screen.getByText(/Inn A and Inn B overlap/)).toBeInTheDocument();
  });

  it("shows dismissed findings on request and restores one", async () => {
    const storage = memoryStorage({ [dismissalKey("t1")]: JSON.stringify([OVERLAP_ID]) });
    fullTrip({ storage });

    const toggle = screen.getByRole("button", { name: "Show dismissed (1)" });
    expect(toggle).toHaveAttribute("aria-expanded", "false");
    await userEvent.click(toggle);
    expect(screen.getByRole("button", { name: "Hide dismissed (1)" })).toHaveAttribute(
      "aria-expanded",
      "true",
    );

    const dismissedGroup = screen.getByRole("group", { name: "Dismissed checks" });
    expect(within(dismissedGroup).getByText(/Inn A and Inn B overlap/)).toBeInTheDocument();

    await userEvent.click(within(dismissedGroup).getByRole("button", { name: /^Restore:/ }));
    expect(screen.getByRole("status")).toHaveTextContent("1 conflict");
    expect(storage.data.has(dismissalKey("t1"))).toBe(false);
    expect(screen.queryByRole("button", { name: /dismissed/ })).not.toBeInTheDocument();
  });

  it("restores everything at once", async () => {
    const storage = memoryStorage({
      [dismissalKey("t1")]: JSON.stringify([OVERLAP_ID, "unspent_perk:k1"]),
    });
    fullTrip({ storage });
    await userEvent.click(screen.getByRole("button", { name: "Show dismissed (2)" }));
    await userEvent.click(screen.getByRole("button", { name: "Restore all" }));
    expect(screen.getByRole("status")).toHaveTextContent("1 conflict");
    expect(screen.getByRole("status")).toHaveTextContent("1 tip");
  });

  it("says all clear when every finding is dismissed, rather than vanishing", async () => {
    fullTrip();
    for (const name of [
      /^Dismiss: Inn A/,
      /^Dismiss: Maya/,
      /^Dismiss: No lodging/,
      /^Dismiss: \$250/,
    ]) {
      await userEvent.click(screen.getByRole("button", { name }));
    }
    expect(screen.getByRole("status")).toHaveTextContent("All clear — 4 dismissed");
    expect(screen.getByRole("button", { name: "Show dismissed (4)" })).toBeInTheDocument();
  });

  it("uses window.localStorage by default", async () => {
    render(
      <TripWarnings
        trip={DATED}
        travelers={[person("p1", "Finn")] as never}
        bookings={[HOTEL_A, HOTEL_B] as never}
        today="2026-07-21"
      />,
    );
    await userEvent.click(screen.getByRole("button", { name: /^Dismiss: Inn A/ }));
    expect(window.localStorage.getItem(dismissalKey("t1"))).toBe(JSON.stringify([OVERLAP_ID]));
  });

  it("survives storage that throws", async () => {
    const broken: DismissalStorage = {
      getItem: () => {
        throw new Error("denied");
      },
      setItem: () => {
        throw new Error("quota");
      },
      removeItem: () => {
        throw new Error("denied");
      },
    };
    fullTrip({ storage: broken });
    await userEvent.click(screen.getByRole("button", { name: /^Dismiss: Inn A/ }));
    expect(screen.queryByText(/Inn A and Inn B overlap/)).not.toBeInTheDocument();
  });
});

describe("TripWarnings — actions", () => {
  it("focuses the offending booking", async () => {
    const onFocusBooking = vi.fn();
    fullTrip({ onFocusBooking });
    await userEvent.click(screen.getByRole("button", { name: "Inspect Inn B" }));
    expect(onFocusBooking).toHaveBeenCalledWith("hB");
  });

  it("opens the relevant tab", async () => {
    const onOpenTab = vi.fn();
    fullTrip({ onOpenTab });
    await userEvent.click(screen.getByRole("button", { name: "Open travelers" }));
    expect(onOpenTab).toHaveBeenCalledWith("travelers");
  });

  it("links perk tips to the cards page", () => {
    fullTrip();
    expect(screen.getByRole("link", { name: "View cards" })).toHaveAttribute("href", "/cards");
  });

  it("hides booking/tab actions when the host offers no handler", () => {
    fullTrip();
    expect(screen.queryByRole("button", { name: "Inspect Inn B" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Open travelers" })).not.toBeInTheDocument();
  });
});

describe("lint-dismissals", () => {
  it("round-trips a sorted, de-duplicated id list", () => {
    const s = memoryStorage();
    saveDismissed("t9", ["b", "a", "b"], s);
    expect(s.data.get(dismissalKey("t9"))).toBe('["a","b"]');
    expect(loadDismissed("t9", s)).toEqual(["a", "b"]);
  });

  it("ignores malformed stored values", () => {
    expect(loadDismissed("t1", memoryStorage({ [dismissalKey("t1")]: "{not json" }))).toEqual([]);
    expect(loadDismissed("t1", memoryStorage({ [dismissalKey("t1")]: '{"a":1}' }))).toEqual([]);
    expect(loadDismissed("t1", memoryStorage({ [dismissalKey("t1")]: '["ok",3,null]' }))).toEqual([
      "ok",
    ]);
  });

  it("removes the key when nothing is dismissed", () => {
    const s = memoryStorage({ [dismissalKey("t1")]: '["x"]' });
    saveDismissed("t1", [], s);
    expect(s.data.has(dismissalKey("t1"))).toBe(false);
  });

  it("is a no-op without storage", () => {
    expect(loadDismissed("t1", null)).toEqual([]);
    expect(() => saveDismissed("t1", ["x"], null)).not.toThrow();
  });
});

describe("TripWarnings — review regressions", () => {
  it("never writes a passport expiry date into localStorage (review #3)", async () => {
    render(
      <TripWarnings
        trip={{ id: "t1", startsOn: "2026-10-09", endsOn: null }}
        travelers={
          [person("p1", "Finn", "2027-01-15"), person("p2", "Maya", "2026-01-01")] as never
        }
        bookings={WHOLE_PARTY}
        today="2026-07-21"
      />,
    );
    await userEvent.click(screen.getByRole("button", { name: /^Dismiss: Finn/ }));
    await userEvent.click(screen.getByRole("button", { name: /^Dismiss: Maya/ }));
    expect(screen.getByRole("status")).toHaveTextContent("All clear — 2 dismissed");

    const stored: string[] = [];
    for (let i = 0; i < window.localStorage.length; i++) {
      const key = window.localStorage.key(i)!;
      stored.push(key, window.localStorage.getItem(key) ?? "");
    }
    const all = stored.join("\n");
    expect(all).toContain("passport:p1:short");
    expect(all).not.toContain("2027-01-15");
    expect(all).not.toContain("2026-01-01");
    expect(all).not.toMatch(/\d{4}-\d{2}-\d{2}/);
  });

  it("renders rather than crashing on an overflowing stay (review #1)", () => {
    const hostile = booking({
      id: "h",
      kind: "lodging",
      title: "Hotel",
      details: { propertyName: "Hotel", checkInDate: "2027-07-12", nights: 1_000_000_000 },
    });
    expect(() =>
      renderWarnings({
        trip: { id: "t1", startsOn: "0001-01-01", endsOn: "9999-12-31" },
        bookings: [hostile] as never,
      }),
    ).not.toThrow();
    expect(screen.getByTestId("trip-linter")).toHaveTextContent(/Lodging gap/);
  });
});
