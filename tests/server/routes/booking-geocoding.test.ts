import { describe, it, expect, beforeEach } from "vitest";
import { env } from "cloudflare:test";
import { Keyring } from "../../../src/server/crypto/envelope.js";
import { createApp } from "../../../src/server/index.js";
import type { AppBindings } from "../../../src/server/index.js";
import type { Identity } from "../../../src/server/auth.js";
import type { Booking } from "../../../src/server/repos/booking.js";
import { seedMembers } from "../helpers/members.js";

const ring = new Keyring("server-v1", { "server-v1": crypto.getRandomValues(new Uint8Array(32)) });
const owner: Identity = {
  userId: "u1",
  email: "maya@example.com",
  householdId: "hh-a",
  role: "owner",
};
const otherHousehold: Identity = {
  userId: "u2",
  email: "other@example.com",
  householdId: "hh-b",
  role: "owner",
};
const viewer: Identity = {
  userId: "u3",
  email: "viewer@example.com",
  householdId: "hh-a",
  role: "viewer",
};
const testEnv = { DB: env.DB } as unknown as AppBindings;

function appAs(who: Identity, geocodeFetch?: typeof globalThis.fetch) {
  return createApp({
    verify: (async () => who) as (req: Request, e: AppBindings) => Promise<Identity>,
    ring,
    geocodeFetch,
  });
}

function send(a: ReturnType<typeof createApp>, path: string, method: string, body?: unknown) {
  return a.request(
    path,
    body === undefined
      ? { method }
      : { method, headers: { "content-type": "application/json" }, body: JSON.stringify(body) },
    testEnv,
  );
}

beforeEach(async () => {
  await env.DB.exec("DELETE FROM booking");
  await env.DB.exec("DELETE FROM trip");
  await env.DB.exec("DELETE FROM household");
  const now = new Date().toISOString();
  for (const id of ["hh-a", "hh-b"]) {
    await env.DB.prepare("INSERT INTO household (id, name, created_at) VALUES (?, ?, ?)")
      .bind(id, id, now)
      .run();
  }
  await seedMembers(env.DB, [owner, otherHousehold, viewer]);
});

describe("booking coordinates & geocoding", () => {
  it("persists optional coordinates on create and update, and rejects invalid/unpaired values", async () => {
    const app = appAs(owner);
    const trip = (await (
      await send(app, "/api/trips", "POST", { title: "Kyoto Autumn Trip" })
    ).json()) as { id: string };

    // Create with valid coordinates
    const createRes = await send(app, `/api/trips/${trip.id}/bookings`, "POST", {
      kind: "lodging",
      title: "Hotel The Mitsui Kyoto",
      location: "284 Nijoaburanokojicho, Nakagyo Ward, Kyoto",
      latitude: 35.0135,
      longitude: 135.7518,
      details: { propertyName: "Hotel The Mitsui Kyoto" },
    });
    expect(createRes.status).toBe(201);
    const created = (await createRes.json()) as Booking;
    expect(created.latitude).toBeCloseTo(35.0135, 4);
    expect(created.longitude).toBeCloseTo(135.7518, 4);
    expect(created.geocodedAt).toBeTruthy();

    // Reject unpaired latitude without longitude
    const unpairedRes = await send(app, `/api/trips/${trip.id}/bookings`, "POST", {
      kind: "activity",
      title: "Bad Pin",
      latitude: 35.0,
      details: {},
    });
    expect(unpairedRes.status).toBe(400);

    // Reject out-of-range coordinates
    const outOfRangeRes = await send(app, `/api/bookings/${created.id}`, "PUT", {
      latitude: 95,
      longitude: 135.75,
    });
    expect(outOfRangeRes.status).toBe(400);

    // Changing location without explicit coordinates clears stale coordinates
    const movedRes = await send(app, `/api/bookings/${created.id}`, "PUT", {
      location: "Gion, Higashiyama Ward, Kyoto",
    });
    expect(movedRes.status).toBe(200);
    const moved = (await movedRes.json()) as Booking;
    expect(moved.latitude).toBeNull();
    expect(moved.longitude).toBeNull();
    expect(moved.geocodedAt).toBeNull();

    // Setting manual coordinates via PUT restores them
    const manualRes = await send(app, `/api/bookings/${created.id}`, "PUT", {
      latitude: 35.0037,
      longitude: 135.7785,
    });
    expect(manualRes.status).toBe(200);
    const manual = (await manualRes.json()) as Booking;
    expect(manual.latitude).toBeCloseTo(35.0037, 4);
    expect(manual.longitude).toBeCloseTo(135.7785, 4);
    expect(manual.geocodedAt).toBeTruthy();
  });

  it("geocodes on demand via POST /api/bookings/:bookingId/geocode with custom User-Agent", async () => {
    const calls: { url: string; userAgent: string | null }[] = [];
    const fakeFetch: typeof globalThis.fetch = async (input, init) => {
      const headers = new Headers(init?.headers);
      calls.push({ url: String(input), userAgent: headers.get("User-Agent") });
      return new Response(JSON.stringify([{ lat: "35.0050", lon: "135.7649" }]), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    };

    // Create without geocodeFetch so initial row stays unmapped
    const plainApp = appAs(owner);
    const trip = (await (
      await send(plainApp, "/api/trips", "POST", { title: "Kyoto" })
    ).json()) as {
      id: string;
    };
    const booking = (await (
      await send(plainApp, `/api/trips/${trip.id}/bookings`, "POST", {
        kind: "activity",
        title: "Nishiki Market Food Walk",
        location: "Nishikikoji-dori, Nakagyo Ward, Kyoto",
        details: {},
      })
    ).json()) as Booking;
    expect(booking.latitude).toBeNull();

    // Retry geocoding via POST /api/bookings/:bookingId/geocode
    const geoApp = appAs(owner, fakeFetch);
    const res = await send(geoApp, `/api/bookings/${booking.id}/geocode`, "POST");
    expect(res.status).toBe(200);
    const updated = (await res.json()) as Booking;
    expect(updated.latitude).toBeCloseTo(35.005, 4);
    expect(updated.longitude).toBeCloseTo(135.7649, 4);
    expect(updated.geocodedAt).toBeTruthy();
    expect(calls).toHaveLength(1);
    expect(calls[0]?.url).toContain("Nishikikoji-dori");
    expect(calls[0]?.userAgent).toContain("TravelHQ");
  });

  it("degrades cleanly when geocoding fails and enforces household & viewer authorization", async () => {
    const failingFetch: typeof globalThis.fetch = async () =>
      new Response("rate limited", { status: 429 });

    const plainApp = appAs(owner);
    const trip = (await (
      await send(plainApp, "/api/trips", "POST", { title: "Kyoto" })
    ).json()) as {
      id: string;
    };
    const booking = (await (
      await send(plainApp, `/api/trips/${trip.id}/bookings`, "POST", {
        kind: "activity",
        title: "Fushimi Inari Taisha Tour",
        location: "Kyoto Station Hachijo Exit",
        details: {},
      })
    ).json()) as Booking;

    // Rate-limited geocoder returns 200 with unchanged unmapped booking
    const res = await send(
      appAs(owner, failingFetch),
      `/api/bookings/${booking.id}/geocode`,
      "POST",
    );
    expect(res.status).toBe(200);
    const unchanged = (await res.json()) as Booking;
    expect(unchanged.latitude).toBeNull();
    expect(unchanged.longitude).toBeNull();

    // Another household receives 404
    const crossRes = await send(
      appAs(otherHousehold, failingFetch),
      `/api/bookings/${booking.id}/geocode`,
      "POST",
    );
    expect(crossRes.status).toBe(404);

    // Viewer cannot mutate coordinates via geocode endpoint
    const viewerRes = await send(
      appAs(viewer, failingFetch),
      `/api/bookings/${booking.id}/geocode`,
      "POST",
    );
    expect([403, 404]).toContain(viewerRes.status);
  });
});
