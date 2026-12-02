import { beforeEach, describe, expect, it } from "vitest";
import { env } from "cloudflare:test";
import { createApp, type AppBindings } from "../../../src/server/index.js";
import { Keyring } from "../../../src/server/crypto/envelope.js";
import type { Identity } from "../../../src/server/auth.js";
import type { Booking } from "../../../src/server/repos/booking.js";
import type { Card } from "../../../src/server/repos/card.js";
import type { ChecklistItem } from "../../../src/server/repos/checklist.js";
import type { Trip } from "../../../src/server/repos/trip.js";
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
const owner: Identity = { userId: "u-owner", email: "sid@example.com", householdId: "hh-a", role: "owner" };
const admin: Identity = { userId: "u-admin", email: "ada@example.com", householdId: "hh-a", role: "admin" };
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
    await env.DB.prepare("INSERT INTO household_member (household_id, user_id, role) VALUES (?, ?, ?)")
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
    for (const who of [await guest("viewer", "v@example.com"), await guest("editor", "e@example.com")]) {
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
  const reminder = (tripId: string, bookingId: string, label = "Decide on Red Bus tour") => ({
    tripId,
    label,
    dueOn: "2026-10-05",
    cancelReminderBookingId: bookingId,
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
      Array.from({ length: 5 }, () => send(owner, "/api/checklist", "POST", reminder(trip.id, booking.id))),
    );
    const items = await Promise.all(responses.map((r) => r.json() as Promise<ChecklistItem>));
    expect(new Set(items.map((i) => i.id)).size).toBe(1);
    expect(responses.filter((r) => r.status === 201)).toHaveLength(1);
    const rows = await env.DB.prepare("SELECT COUNT(*) AS n FROM checklist_item WHERE dedupe_key IS NOT NULL")
      .first<{ n: number }>();
    expect(rows!.n).toBe(1);
  });

  it("keeps identically labelled reminders for different bookings on different trips apart", async () => {
    const other = await ok<Trip>(await send(owner, "/api/trips", "POST", { title: "Glacier again" }), 201);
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
    await send(owner, `/api/bookings/${booking.id}`, "PUT", { cancelBy: "2026-10-06T00:00:00.000Z" });
    const moved = await send(owner, "/api/checklist", "POST", reminder(trip.id, booking.id));
    expect(moved.status).toBe(201);
  });

  it("rejects a booking from another trip, and one with no deadline", async () => {
    const other = await ok<Trip>(await send(owner, "/api/trips", "POST", { title: "Elsewhere" }), 201);
    expect((await send(owner, "/api/checklist", "POST", reminder(other.id, booking.id))).status).toBe(404);
    const plain = await ok<Booking>(
      await send(owner, `/api/trips/${trip.id}/bookings`, "POST", { kind: "other", title: "Picnic", details: {} }),
      201,
    );
    expect((await send(owner, "/api/checklist", "POST", reminder(trip.id, plain.id))).status).toBe(400);
  });
});
