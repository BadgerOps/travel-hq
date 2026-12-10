import { describe, it, expect, beforeEach } from "vitest";
import { env } from "cloudflare:test";
import { Keyring } from "../../../src/server/crypto/envelope.js";
import { createApp } from "../../../src/server/index.js";
import type { AppBindings } from "../../../src/server/index.js";
import type { Identity } from "../../../src/server/auth.js";
import type { Booking } from "../../../src/server/repos/booking.js";
import type { Card } from "../../../src/server/repos/card.js";
import { seedMembers } from "../helpers/members.js";

/**
 * The HTTP surface of #87/#89: cancellation facts and card linking on the
 * booking create/update routes, and travel protections on the card routes.
 * The headline case is a cross-household card id, which must answer 404 and
 * change nothing — the same answer as a card that does not exist at all.
 */

const ring = new Keyring("server-v1", { "server-v1": crypto.getRandomValues(new Uint8Array(32)) });
const ownerA: Identity = {
  userId: "u1",
  email: "a@example.com",
  householdId: "hh-a",
  role: "owner",
};
const ownerB: Identity = {
  userId: "u2",
  email: "b@example.com",
  householdId: "hh-b",
  role: "owner",
};
const testEnv = { DB: env.DB } as unknown as AppBindings;

function appAs(who: Identity) {
  return createApp({
    verify: (async () => who) as (req: Request, e: AppBindings) => Promise<Identity>,
    ring,
  });
}

function send(who: Identity, path: string, method: string, body?: unknown) {
  return appAs(who).request(
    path,
    {
      method,
      headers: { "content-type": "application/json" },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    },
    testEnv,
  );
}

async function card(who: Identity, body: Record<string, unknown>): Promise<Card> {
  const res = await send(who, "/api/cards", "POST", body);
  expect(res.status).toBe(201);
  return (await res.json()) as Card;
}

async function trip(): Promise<string> {
  const res = await send(ownerA, "/api/trips", "POST", { title: "Glacier" });
  return ((await res.json()) as { id: string }).id;
}

const STAY = {
  kind: "lodging",
  title: "Lake McDonald Lodge",
  details: { propertyName: "Lake McDonald Lodge" },
};

beforeEach(async () => {
  for (const table of ["booking", "card_perk", "card", "trip", "household"]) {
    await env.DB.exec(`DELETE FROM ${table}`);
  }
  const now = new Date().toISOString();
  for (const id of ["hh-a", "hh-b"]) {
    await env.DB.prepare("INSERT INTO household (id, name, created_at) VALUES (?, ?, ?)")
      .bind(id, id, now)
      .run();
  }
  await seedMembers(env.DB, [ownerA, ownerB]);
});

describe("booking cancellation facts over HTTP", () => {
  it("creates a booking with a deadline, refundability, terms and an own card", async () => {
    const tripId = await trip();
    const mine = await card(ownerA, { name: "Sapphire Reserve" });
    const res = await send(ownerA, `/api/trips/${tripId}/bookings`, "POST", {
      ...STAY,
      cancelBy: "2026-10-07T00:00:00.000Z",
      cancelByTz: "America/Denver",
      refundability: "refundable",
      cancellationTerms: "Free cancellation until 48 hours before check-in.",
      paidWithCardId: mine.id,
    });
    expect(res.status).toBe(201);
    expect(await res.json()).toMatchObject({
      cancelBy: "2026-10-07T00:00:00.000Z",
      cancelByTz: "America/Denver",
      refundability: "refundable",
      paidWithCardId: mine.id,
    });
  });

  it("rejects an unpaired deadline and an unknown refundability with 400", async () => {
    const tripId = await trip();
    const unpaired = await send(ownerA, `/api/trips/${tripId}/bookings`, "POST", {
      ...STAY,
      cancelBy: "2026-10-07T00:00:00.000Z",
    });
    expect(unpaired.status).toBe(400);

    const created = (await (
      await send(ownerA, `/api/trips/${tripId}/bookings`, "POST", STAY)
    ).json()) as Booking;
    const badWord = await send(ownerA, `/api/bookings/${created.id}`, "PUT", {
      refundability: "maybe",
    });
    expect(badWord.status).toBe(400);
    const halfCleared = await send(ownerA, `/api/bookings/${created.id}`, "PUT", {
      cancelBy: "2026-10-07T00:00:00.000Z",
    });
    expect(halfCleared.status).toBe(400);
  });

  it("answers 404 for another household's card on create, and creates nothing", async () => {
    const tripId = await trip();
    const theirs = await card(ownerB, {
      name: "Neighbour's Amex",
      benefitsPhone: "+1 800 555 0199",
    });
    const res = await send(ownerA, `/api/trips/${tripId}/bookings`, "POST", {
      ...STAY,
      paidWithCardId: theirs.id,
    });
    expect(res.status).toBe(404);
    const listed = (await (
      await send(ownerA, `/api/trips/${tripId}/bookings`, "GET")
    ).json()) as Booking[];
    expect(listed).toEqual([]);
  });

  it("answers 404 for another household's card on update, keeping the stored card", async () => {
    const tripId = await trip();
    const mine = await card(ownerA, { name: "Mine" });
    const theirs = await card(ownerB, { name: "Theirs" });
    const created = (await (
      await send(ownerA, `/api/trips/${tripId}/bookings`, "POST", {
        ...STAY,
        paidWithCardId: mine.id,
      })
    ).json()) as Booking;

    const res = await send(ownerA, `/api/bookings/${created.id}`, "PUT", {
      paidWithCardId: theirs.id,
    });
    expect(res.status).toBe(404);
    // The 404 must not say "that card exists but is not yours".
    expect(JSON.stringify(await res.json())).not.toContain("Theirs");

    const after = (await (
      await send(ownerA, `/api/trips/${tripId}/bookings`, "GET")
    ).json()) as Booking[];
    expect(after[0]!.paidWithCardId).toBe(mine.id);
  });

  it("refuses to let another household link a card to MY booking", async () => {
    const tripId = await trip();
    const created = (await (
      await send(ownerA, `/api/trips/${tripId}/bookings`, "POST", STAY)
    ).json()) as Booking;
    const theirs = await card(ownerB, { name: "Theirs" });
    const res = await send(ownerB, `/api/bookings/${created.id}`, "PUT", {
      paidWithCardId: theirs.id,
    });
    expect(res.status).toBe(404);
  });
});

describe("card travel protections over HTTP", () => {
  it("round-trips protections through create, update and list", async () => {
    const created = await card(ownerA, {
      name: "Sapphire Reserve",
      rentalCdw: "primary",
      tripDelayTerms: "$500 per ticket after 6 hours",
    });
    expect(created).toMatchObject({ rentalCdw: "primary", baggageTerms: null });

    const res = await send(ownerA, `/api/cards/${created.id}`, "PUT", {
      baggageTerms: "$100/day for delayed bags",
      benefitsPhone: "+1 800 555 0100",
    });
    expect(res.status).toBe(200);
    const listed = (await (await send(ownerA, "/api/cards", "GET")).json()) as Card[];
    expect(listed[0]).toMatchObject({
      rentalCdw: "primary",
      tripDelayTerms: "$500 per ticket after 6 hours",
      baggageTerms: "$100/day for delayed bags",
      benefitsPhone: "+1 800 555 0100",
    });
  });

  it("rejects an unknown CDW level with 400", async () => {
    const res = await send(ownerA, "/api/cards", "POST", { name: "X", rentalCdw: "tertiary" });
    expect(res.status).toBe(400);
  });
});
