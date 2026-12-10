import { beforeEach, describe, expect, it } from "vitest";
import { env } from "cloudflare:test";
import { createApp, type AppBindings } from "../../../src/server/index.js";
import { Keyring } from "../../../src/server/crypto/envelope.js";
import type { Identity } from "../../../src/server/auth.js";
import type { Booking } from "../../../src/server/repos/booking.js";
import type { Card } from "../../../src/server/repos/card.js";
import { cancelReminderDueOn } from "../../../src/server/repos/checklist.js";
import type { ChecklistItem } from "../../../src/server/repos/checklist.js";
import type { Trip } from "../../../src/server/repos/trip.js";
import type { TripRollup } from "../../../src/server/repos/rollup.js";
import type { TripMember } from "../../../src/server/repos/trip-access.js";

/**
 * Review findings #2 and #6, over real HTTP with real trip sharing.
 *
 * #2: household card ids are private to full household members. A household
 * viewer and an invited trip guest (viewer or editor) must never see
 * `paidWithCardId` — not in the booking list, the itinerary, the duplicate
 * report, or a write's response — and a trip editor must not be able to set
 * or clear it (403). A household admin acting on a trip keeps full access.
 *
 * #6: the radar's reminder is keyed by booking + exact deadline, enforced by
 * a unique index, so concurrent presses create one item and identical labels
 * on different trips never collide.
 */

const ring = new Keyring("server-v1", { "server-v1": crypto.getRandomValues(new Uint8Array(32)) });
const owner: Identity = {
  userId: "u-owner",
  email: "sid@example.com",
  householdId: "hh-a",
  role: "owner",
};
const admin: Identity = {
  userId: "u-admin",
  email: "ada@example.com",
  householdId: "hh-a",
  role: "admin",
};
const householdViewer: Identity = {
  userId: "u-hhviewer",
  email: "vic@example.com",
  householdId: "hh-a",
  role: "viewer",
};
const testEnv = { DB: env.DB } as unknown as AppBindings;

function send(who: Identity, path: string, method = "GET", body?: unknown) {
  return createApp({ verify: async () => who, ring }).request(
    path,
    {
      method,
      headers: { "content-type": "application/json" },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    },
    testEnv,
  );
}

async function ok<T>(response: Response, status = 200): Promise<T> {
  expect(response.status).toBe(status);
  return (await response.json()) as T;
}

let trip: Trip;
let card: Card;
let booking: Booking;

async function guest(role: "viewer" | "editor", email: string): Promise<Identity> {
  const member = await ok<TripMember>(
    await send(owner, `/api/trips/${trip.id}/members`, "POST", { email, role }),
    201,
  );
  return { userId: member.userId, email: member.email, householdId: "hh-a", role: "viewer" };
}

beforeEach(async () => {
  for (const table of [
    "trip_member",
    "booking_person",
    "checklist_item",
    "booking",
    "card_perk",
    "card",
    "trip_person",
    "person",
    "trip",
    "household_member",
    "user",
    "household",
  ]) {
    await env.DB.exec(`DELETE FROM ${table}`);
  }
  const now = new Date().toISOString();
  await env.DB.prepare("INSERT INTO household (id, name, created_at) VALUES (?, ?, ?)")
    .bind("hh-a", "Badger", now)
    .run();
  for (const who of [owner, admin, householdViewer]) {
    await env.DB.prepare("INSERT INTO user (id, email, created_at) VALUES (?, ?, ?)")
      .bind(who.userId, who.email, now)
      .run();
    await env.DB.prepare(
      "INSERT INTO household_member (household_id, user_id, role) VALUES (?, ?, ?)",
    )
      .bind("hh-a", who.userId, who.role)
      .run();
  }
  trip = await ok<Trip>(await send(owner, "/api/trips", "POST", { title: "Glacier" }), 201);
  card = await ok<Card>(await send(owner, "/api/cards", "POST", { name: "Sapphire Reserve" }), 201);
  booking = await ok<Booking>(
    await send(owner, `/api/trips/${trip.id}/bookings`, "POST", {
      kind: "other",
      title: "Red Bus tour",
      startsAt: "2026-10-09T19:30:00.000Z",
      startsAtTz: "America/Denver",
      cancelBy: "2026-10-07T00:00:00.000Z",
      cancelByTz: "America/Denver",
      paidWithCardId: card.id,
      details: {},
    }),
    201,
  );
  // A same-title twin, so the duplicate report has something to return.
  await ok<Booking>(
    await send(owner, `/api/trips/${trip.id}/bookings`, "POST", {
      kind: "other",
      title: "Red Bus tour",
      startsAt: "2026-10-09T19:30:00.000Z",
      startsAtTz: "America/Denver",
      paidWithCardId: card.id,
      details: {},
    }),
    201,
  );
});

/** Every response shape a booking can reach a reader through. */
async function everyBookingSeenBy(who: Identity): Promise<Booking[]> {
  const listed = await ok<Booking[]>(await send(who, `/api/trips/${trip.id}/bookings`));
  const days = await ok<Array<{ bookings: Booking[] }>>(
    await send(who, `/api/trips/${trip.id}/itinerary`),
  );
  const { groups: dupes } = await ok<{ groups: Array<{ bookings: Booking[] }> }>(
    await send(who, `/api/trips/${trip.id}/duplicates`),
  );
  const seen = [...listed, ...days.flatMap((d) => d.bookings), ...dupes.flatMap((g) => g.bookings)];
  expect(listed.length).toBeGreaterThan(0);
  expect(days.length).toBeGreaterThan(0);
  expect(dupes.length).toBeGreaterThan(0);
  return seen;
}

describe("paidWithCardId visibility (#2)", () => {
  it("is shown to household owners and admins", async () => {
    for (const who of [owner, admin]) {
      for (const b of await everyBookingSeenBy(who)) expect(b.paidWithCardId).toBe(card.id);
    }
  });

  it("is never shown to a household viewer", async () => {
    // A household viewer reads a trip only once it is shared with them.
    await send(owner, `/api/trips/${trip.id}/members`, "POST", {
      email: householdViewer.email,
      role: "viewer",
    });
    for (const b of await everyBookingSeenBy(householdViewer)) {
      expect(b).not.toHaveProperty("paidWithCardId");
    }
  });

  it("is never shown to an invited trip viewer or trip editor", async () => {
    for (const who of [
      await guest("viewer", "v@example.com"),
      await guest("editor", "e@example.com"),
    ]) {
      const seen = await everyBookingSeenBy(who);
      for (const b of seen) expect(b).not.toHaveProperty("paidWithCardId");
      expect(JSON.stringify(seen)).not.toContain(card.id);
    }
  });

  it("is absent from a trip editor's own write responses", async () => {
    const editor = await guest("editor", "e@example.com");
    const updated = await ok<Booking>(
      await send(editor, `/api/bookings/${booking.id}`, "PUT", { title: "Red Bus (PM)" }),
    );
    expect(updated).not.toHaveProperty("paidWithCardId");
    // …and the household's link survived the guest's edit untouched.
    const listed = await ok<Booking[]>(await send(owner, `/api/trips/${trip.id}/bookings`));
    expect(listed.find((b) => b.id === booking.id)?.paidWithCardId).toBe(card.id);
  });
});

describe("paidWithCardId writes by a trip editor (#2)", () => {
  it("are refused with 403 — setting, re-setting, and clearing alike", async () => {
    const editor = await guest("editor", "e@example.com");
    for (const paidWithCardId of [card.id, null, "probe-guess"]) {
      const res = await send(editor, `/api/bookings/${booking.id}`, "PUT", { paidWithCardId });
      expect(res.status).toBe(403);
    }
    const created = await send(editor, `/api/trips/${trip.id}/bookings`, "POST", {
      kind: "other",
      title: "Sneaky",
      paidWithCardId: card.id,
      details: {},
    });
    expect(created.status).toBe(403);
    const listed = await ok<Booking[]>(await send(owner, `/api/trips/${trip.id}/bookings`));
    expect(listed.find((b) => b.id === booking.id)?.paidWithCardId).toBe(card.id);
    expect(listed.some((b) => b.title === "Sneaky")).toBe(false);
  });

  it("are allowed for a household admin acting on the trip", async () => {
    const res = await send(admin, `/api/bookings/${booking.id}`, "PUT", { paidWithCardId: null });
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ paidWithCardId: null });
  });
});

describe("radar reminder idempotency (#6)", () => {
  const reminder = (
    tripId: string,
    bookingId: string,
    expectedCancelBy = "2026-10-07T00:00:00.000Z",
    label = "Decide on Red Bus tour",
  ) => ({
    tripId,
    label,
    dueOn: "2026-10-05",
    cancelReminderBookingId: bookingId,
    expectedCancelBy,
  });

  it("creates once, then returns the same item with 200", async () => {
    const first = await send(owner, "/api/checklist", "POST", reminder(trip.id, booking.id));
    expect(first.status).toBe(201);
    const item = (await first.json()) as ChecklistItem;
    expect(item.dedupeKey).toBe(`cancel-by:${booking.id}:2026-10-07T00:00:00.000Z`);
    const again = await send(owner, "/api/checklist", "POST", reminder(trip.id, booking.id));
    expect(again.status).toBe(200);
    expect(((await again.json()) as ChecklistItem).id).toBe(item.id);
  });

  it("lets concurrent presses race without creating a duplicate", async () => {
    const responses = await Promise.all(
      Array.from({ length: 5 }, () =>
        send(owner, "/api/checklist", "POST", reminder(trip.id, booking.id)),
      ),
    );
    const items = await Promise.all(responses.map((r) => r.json() as Promise<ChecklistItem>));
    expect(new Set(items.map((i) => i.id)).size).toBe(1);
    expect(responses.filter((r) => r.status === 201)).toHaveLength(1);
    const rows = await env.DB.prepare(
      "SELECT COUNT(*) AS n FROM checklist_item WHERE dedupe_key IS NOT NULL",
    ).first<{ n: number }>();
    expect(rows!.n).toBe(1);
  });

  it("keeps identically labelled reminders for different bookings on different trips apart", async () => {
    const other = await ok<Trip>(
      await send(owner, "/api/trips", "POST", { title: "Glacier again" }),
      201,
    );
    const twin = await ok<Booking>(
      await send(owner, `/api/trips/${other.id}/bookings`, "POST", {
        kind: "other",
        title: "Red Bus tour",
        cancelBy: "2026-10-07T00:00:00.000Z",
        cancelByTz: "America/Denver",
        details: {},
      }),
      201,
    );
    const a = await send(owner, "/api/checklist", "POST", reminder(trip.id, booking.id));
    const b = await send(owner, "/api/checklist", "POST", reminder(other.id, twin.id));
    expect(a.status).toBe(201);
    expect(b.status).toBe(201);
    expect(((await a.json()) as ChecklistItem).id).not.toBe(((await b.json()) as ChecklistItem).id);
  });

  it("gives a moved deadline a fresh reminder", async () => {
    await send(owner, "/api/checklist", "POST", reminder(trip.id, booking.id));
    await send(owner, `/api/bookings/${booking.id}`, "PUT", {
      cancelBy: "2026-10-06T00:00:00.000Z",
    });
    const moved = await send(
      owner,
      "/api/checklist",
      "POST",
      reminder(trip.id, booking.id, "2026-10-06T00:00:00.000Z"),
    );
    expect(moved.status).toBe(201);
  });

  // Re-review finding #4: a stale tab must not reserve the new deadline's key.
  it("answers 409 to a tab that loaded the old deadline, and reserves nothing", async () => {
    // Tab A loads the dashboard while the deadline is Oct 15...
    await ok<Booking>(
      await send(owner, `/api/bookings/${booking.id}`, "PUT", {
        cancelBy: "2026-10-15T00:00:00.000Z",
      }),
    );
    // ...then another member moves it to Oct 7.
    await ok<Booking>(
      await send(owner, `/api/bookings/${booking.id}`, "PUT", {
        cancelBy: "2026-10-07T00:00:00.000Z",
      }),
    );
    const stale = await send(owner, "/api/checklist", "POST", {
      ...reminder(trip.id, booking.id, "2026-10-15T00:00:00.000Z"),
      dueOn: "2026-10-13",
      label: "Decide on Red Bus tour: free cancellation ends Wed, Oct 14",
    });
    expect(stale.status).toBe(409);
    const count = await env.DB.prepare("SELECT COUNT(*) AS n FROM checklist_item").first<{
      n: number;
    }>();
    expect(count!.n).toBe(0);

    // The fresh tab still gets its timely reminder.
    const fresh = await send(owner, "/api/checklist", "POST", reminder(trip.id, booking.id));
    expect(fresh.status).toBe(201);
  });

  it("derives the due date from the stored deadline, not the client's", async () => {
    const res = await send(owner, "/api/checklist", "POST", {
      ...reminder(trip.id, booking.id),
      dueOn: "2030-01-01",
    });
    const item = await ok<ChecklistItem>(res, 201);
    expect(item.dueOn).toBe(cancelReminderDueOn("2026-10-07T00:00:00.000Z", "America/Denver"));
    expect(item.dueOn).not.toBe("2030-01-01");
  });

  it("requires the expected deadline alongside the booking id", async () => {
    const { expectedCancelBy: _omitted, ...withoutExpected } = reminder(trip.id, booking.id);
    expect((await send(owner, "/api/checklist", "POST", withoutExpected)).status).toBe(400);
  });

  it("rejects a booking from another trip, and one with no deadline", async () => {
    const other = await ok<Trip>(
      await send(owner, "/api/trips", "POST", { title: "Elsewhere" }),
      201,
    );
    expect(
      (await send(owner, "/api/checklist", "POST", reminder(other.id, booking.id))).status,
    ).toBe(404);
    const plain = await ok<Booking>(
      await send(owner, `/api/trips/${trip.id}/bookings`, "POST", {
        kind: "other",
        title: "Picnic",
        details: {},
      }),
      201,
    );
    expect((await send(owner, "/api/checklist", "POST", reminder(trip.id, plain.id))).status).toBe(
      400,
    );
  });
});

describe("duplicate merge by a trip editor (#2 follow-up: card links)", () => {
  async function plain(title = "Red Bus tour"): Promise<Booking> {
    return ok<Booking>(
      await send(owner, `/api/trips/${trip.id}/bookings`, "POST", {
        kind: "other",
        title,
        startsAt: "2026-10-09T19:30:00.000Z",
        startsAtTz: "America/Denver",
        details: {},
      }),
      201,
    );
  }

  async function cardOf(id: string): Promise<string | null | undefined> {
    const listed = await ok<Booking[]>(await send(owner, `/api/trips/${trip.id}/bookings`));
    return listed.find((b) => b.id === id)?.paidWithCardId;
  }

  const merge = (who: Identity, keepId: string, mergeIds: string[]) =>
    send(who, `/api/trips/${trip.id}/duplicates/merge`, "POST", { keepId, mergeIds });

  it("refuses to merge into a card-linked keeper", async () => {
    const editor = await guest("editor", "e@example.com");
    const bare = await plain();
    expect((await merge(editor, booking.id, [bare.id])).status).toBe(403);
    expect(await cardOf(booking.id)).toBe(card.id);
    expect(await cardOf(bare.id)).toBeNull();
  });

  it("refuses to copy a card link from a merged-away booking onto an unlinked keeper", async () => {
    const editor = await guest("editor", "e@example.com");
    const bare = await plain();
    expect((await merge(editor, bare.id, [booking.id])).status).toBe(403);
    // Nothing moved and nothing was deleted.
    expect(await cardOf(bare.id)).toBeNull();
    expect(await cardOf(booking.id)).toBe(card.id);
  });

  it("refuses to choose between two conflicting cards", async () => {
    const editor = await guest("editor", "e@example.com");
    const second = await ok<Card>(
      await send(owner, "/api/cards", "POST", { name: "Venture X" }),
      201,
    );
    const other = await plain();
    await ok<Booking>(
      await send(owner, `/api/bookings/${other.id}`, "PUT", { paidWithCardId: second.id }),
    );
    expect((await merge(editor, booking.id, [other.id])).status).toBe(403);
    expect(await cardOf(booking.id)).toBe(card.id);
    expect(await cardOf(other.id)).toBe(second.id);
  });

  it("still lets a trip editor merge bookings that carry no card", async () => {
    const editor = await guest("editor", "e@example.com");
    const a = await plain("Picnic");
    const b = await plain("Picnic");
    const res = await merge(editor, a.id, [b.id]);
    expect(res.status).toBe(200);
    expect(await res.json()).not.toHaveProperty("paidWithCardId");
  });

  it("lets a household owner merge card-linked bookings", async () => {
    const bare = await plain();
    const res = await merge(owner, bare.id, [booking.id]);
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ id: bare.id, paidWithCardId: card.id });
  });
});

describe("rollup points balance visibility", () => {
  beforeEach(async () => {
    await ok<Card>(
      await send(owner, "/api/cards", "POST", {
        name: "Inert Primary",
        pointsProgram: "INERT_PROGRAM",
        pointsBalance: 10_000,
      }),
      201,
    );
    await ok<Card>(
      await send(owner, "/api/cards", "POST", {
        name: "Inert Secondary",
        pointsProgram: "INERT_PROGRAM",
        pointsBalance: 2_345,
      }),
      201,
    );
    await ok<Card>(
      await send(owner, "/api/cards", "POST", {
        name: "Probe Card",
        pointsProgram: "PROBE_PROGRAM",
        pointsBalance: 67_890,
      }),
      201,
    );
    await ok<Booking>(
      await send(owner, `/api/trips/${trip.id}/bookings`, "POST", {
        kind: "other",
        title: "Points Booking",
        status: "booked",
        pointsProgram: "INERT_PROGRAM",
        pointsUsed: 500,
        details: {},
      }),
      201,
    );
  });

  it("returns summed points balances to household owners and admins", async () => {
    for (const who of [owner, admin]) {
      const rollup = await ok<TripRollup>(await send(who, `/api/trips/${trip.id}/rollup`));
      expect(rollup.points).toEqual([{ program: "INERT_PROGRAM", used: 500, balance: 12_345 }]);
    }
  });

  it("returns balance: null to a household viewer", async () => {
    await ok<TripMember>(
      await send(owner, `/api/trips/${trip.id}/members`, "POST", {
        email: householdViewer.email,
        role: "viewer",
      }),
      201,
    );
    const rollup = await ok<TripRollup>(
      await send(householdViewer, `/api/trips/${trip.id}/rollup`),
    );
    expect(rollup.points).toEqual([{ program: "INERT_PROGRAM", used: 500, balance: null }]);
  });

  it("returns balance: null to trip viewers and trip editors, including when probing another program", async () => {
    const tripViewer = await guest("viewer", "v@example.com");
    const tripEditor = await guest("editor", "e@example.com");

    const viewerRollup = await ok<TripRollup>(
      await send(tripViewer, `/api/trips/${trip.id}/rollup`),
    );
    expect(viewerRollup.points).toEqual([{ program: "INERT_PROGRAM", used: 500, balance: null }]);

    await ok<Booking>(
      await send(tripEditor, `/api/trips/${trip.id}/bookings`, "POST", {
        kind: "other",
        title: "Probe Booking",
        status: "planned",
        pointsProgram: "PROBE_PROGRAM",
        pointsUsed: 1,
        details: {},
      }),
      201,
    );

    const editorRollup = await ok<TripRollup>(
      await send(tripEditor, `/api/trips/${trip.id}/rollup`),
    );
    expect(editorRollup.points).toEqual([
      { program: "INERT_PROGRAM", used: 500, balance: null },
      { program: "PROBE_PROGRAM", used: 1, balance: null },
    ]);

    const viewerRollupAfter = await ok<TripRollup>(
      await send(tripViewer, `/api/trips/${trip.id}/rollup`),
    );
    expect(viewerRollupAfter.points).toEqual([
      { program: "INERT_PROGRAM", used: 500, balance: null },
      { program: "PROBE_PROGRAM", used: 1, balance: null },
    ]);

    // Household writers still see both balances.
    const ownerRollup = await ok<TripRollup>(await send(owner, `/api/trips/${trip.id}/rollup`));
    expect(ownerRollup.points).toEqual([
      { program: "INERT_PROGRAM", used: 500, balance: 12_345 },
      { program: "PROBE_PROGRAM", used: 1, balance: 67_890 },
    ]);
  });
});

describe("cancelReminderDueOn", () => {
  it("is 48 hours before the deadline, as a date in the deadline's zone", () => {
    const now = new Date("2026-10-01T12:00:00.000Z");
    // Oct 8 03:00Z is Oct 7 9 PM in Denver; 48h earlier is Oct 5 in Denver.
    expect(cancelReminderDueOn("2026-10-08T03:00:00.000Z", "America/Denver", now)).toBe(
      "2026-10-05",
    );
    // The same instant in Tokyo is Oct 8 noon; 48h earlier is Oct 6.
    expect(cancelReminderDueOn("2026-10-08T03:00:00.000Z", "Asia/Tokyo", now)).toBe("2026-10-06");
  });

  it("never lands before today in the deadline's zone", () => {
    const now = new Date("2026-10-01T12:00:00.000Z");
    expect(cancelReminderDueOn("2026-10-02T00:00:00.000Z", "UTC", now)).toBe("2026-10-01");
  });
});
