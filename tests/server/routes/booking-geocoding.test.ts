import { describe, it, expect, beforeEach } from "vitest";
import { env } from "cloudflare:test";
import { Keyring } from "../../../src/server/crypto/envelope.js";
import { createApp } from "../../../src/server/index.js";
import type { AppBindings } from "../../../src/server/index.js";
import type { Identity } from "../../../src/server/auth.js";
import type { Booking } from "../../../src/server/repos/booking.js";
import { geocodeAddress, resetGeocodeThrottleForTests } from "../../../src/server/geocoding.js";
import { InboundEmailRepo } from "../../../src/server/repos/inbound-email.js";
import { DraftBookingRepo } from "../../../src/server/repos/draft-booking.js";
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

const unconfiguredEnv = { DB: env.DB } as unknown as AppBindings;
const configuredEnv = {
  DB: env.DB,
  GEOCODING_API_URL: "https://geocode.example/search",
} as unknown as AppBindings;

function appAs(who: Identity, geocodeFetch?: typeof globalThis.fetch) {
  return createApp({
    verify: (async () => who) as (req: Request, e: AppBindings) => Promise<Identity>,
    ring,
    geocodeFetch,
  });
}

function makeExecCtx() {
  const pending: Promise<unknown>[] = [];
  const ctx = {
    waitUntil(promise: Promise<unknown>) {
      pending.push(promise);
    },
    passThroughOnException() {},
  } as unknown as ExecutionContext;
  return {
    ctx,
    pending,
    flush: async () => {
      await Promise.all(pending.splice(0));
    },
  };
}

function send(
  a: ReturnType<typeof createApp>,
  path: string,
  method: string,
  body?: unknown,
  bindings: AppBindings = unconfiguredEnv,
  execCtx?: ExecutionContext,
) {
  return a.request(
    path,
    body === undefined
      ? { method }
      : { method, headers: { "content-type": "application/json" }, body: JSON.stringify(body) },
    bindings,
    execCtx,
  );
}

beforeEach(async () => {
  resetGeocodeThrottleForTests();
  await env.DB.exec("DELETE FROM decision_vote");
  await env.DB.exec("DELETE FROM decision_option");
  await env.DB.exec("DELETE FROM decision_group");
  await env.DB.exec("DELETE FROM draft_booking");
  await env.DB.exec("DELETE FROM inbound_email");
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

  it("is strictly opt-in: does not call fetch when GEOCODING_API_URL is unset and returns 503 on retry", async () => {
    let fetchCalls = 0;
    const spyFetch: typeof globalThis.fetch = async () => {
      fetchCalls++;
      return new Response(JSON.stringify([{ lat: "35.0", lon: "135.7" }]), { status: 200 });
    };

    // Direct helper returns null without calling fetch when apiUrl is omitted
    const direct = await geocodeAddress("Kyoto Station", { fetchFn: spyFetch });
    expect(direct).toBeNull();
    expect(fetchCalls).toBe(0);

    const exec = makeExecCtx();
    const app = appAs(owner, spyFetch);
    const trip = (await (
      await send(app, "/api/trips", "POST", { title: "Kyoto" }, unconfiguredEnv, exec.ctx)
    ).json()) as { id: string };

    const booking = (await (
      await send(
        app,
        `/api/trips/${trip.id}/bookings`,
        "POST",
        {
          kind: "activity",
          title: "Nishiki Market",
          location: "Nakagyo Ward, Kyoto",
          details: {},
        },
        unconfiguredEnv,
        exec.ctx,
      )
    ).json()) as Booking;
    await exec.flush();
    expect(fetchCalls).toBe(0);

    // Manual retry returns 503 when GEOCODING_API_URL is not configured
    const retryRes = await send(
      app,
      `/api/bookings/${booking.id}/geocode`,
      "POST",
      undefined,
      unconfiguredEnv,
    );
    expect(retryRes.status).toBe(503);
    expect(fetchCalls).toBe(0);

    // /api/me reports geocodingEnabled accurately based on configuration
    const meOff = (await (
      await send(app, "/api/me", "GET", undefined, unconfiguredEnv)
    ).json()) as {
      geocodingEnabled?: boolean;
    };
    expect(meOff.geocodingEnabled).toBe(false);
    const meOn = (await (await send(app, "/api/me", "GET", undefined, configuredEnv)).json()) as {
      geocodingEnabled?: boolean;
    };
    expect(meOn.geocodingEnabled).toBe(true);
  });

  it("geocodes on demand via POST /api/bookings/:bookingId/geocode with custom User-Agent and throttles rapid retries", async () => {
    const calls: { url: string; userAgent: string | null }[] = [];
    const fakeFetch: typeof globalThis.fetch = async (input, init) => {
      const headers = new Headers(init?.headers);
      calls.push({ url: String(input), userAgent: headers.get("User-Agent") });
      return new Response(JSON.stringify([{ lat: "35.0050", lon: "135.7649" }]), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    };

    // Create without GEOCODING_API_URL so initial row stays unmapped
    const plainApp = appAs(owner);
    const trip = (await (
      await send(plainApp, "/api/trips", "POST", { title: "Kyoto" })
    ).json()) as { id: string };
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
    const res = await send(
      geoApp,
      `/api/bookings/${booking.id}/geocode`,
      "POST",
      undefined,
      configuredEnv,
    );
    expect(res.status).toBe(200);
    const updated = (await res.json()) as Booking;
    expect(updated.latitude).toBeCloseTo(35.005, 4);
    expect(updated.longitude).toBeCloseTo(135.7649, 4);
    expect(updated.geocodedAt).toBeTruthy();
    expect(calls).toHaveLength(1);
    expect(calls[0]?.url).toContain("https://geocode.example/search");
    expect(calls[0]?.url).toContain("Nishikikoji-dori");
    expect(calls[0]?.userAgent).toContain("TravelHQ");

    // Immediate second retry on the now-mapped booking is rejected with 409 without calling fetch
    const alreadyMappedRes = await send(
      geoApp,
      `/api/bookings/${booking.id}/geocode`,
      "POST",
      undefined,
      configuredEnv,
    );
    expect(alreadyMappedRes.status).toBe(409);
    expect(calls).toHaveLength(1);

    // Rapid retries on an unmapped booking whose first lookup failed are throttled with 429 + Retry-After
    const unmappedBooking = (await (
      await send(plainApp, `/api/trips/${trip.id}/bookings`, "POST", {
        kind: "activity",
        title: "Unknown Shrine",
        location: "Nowhere Specific, Kyoto",
        details: {},
      })
    ).json()) as Booking;
    let emptyCalls = 0;
    const emptyFetch: typeof globalThis.fetch = async () => {
      emptyCalls++;
      return new Response(JSON.stringify([]), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    };
    const emptyApp = appAs(owner, emptyFetch);
    const firstEmpty = await send(
      emptyApp,
      `/api/bookings/${unmappedBooking.id}/geocode`,
      "POST",
      undefined,
      configuredEnv,
    );
    expect(firstEmpty.status).toBe(200);
    expect(emptyCalls).toBe(1);

    const throttledRes = await send(
      emptyApp,
      `/api/bookings/${unmappedBooking.id}/geocode`,
      "POST",
      undefined,
      configuredEnv,
    );
    expect(throttledRes.status).toBe(429);
    expect(Number(throttledRes.headers.get("Retry-After"))).toBeGreaterThan(0);
    expect(emptyCalls).toBe(1);
  });

  it("never overwrites a manual pin via POST /api/bookings/:bookingId/geocode (rejects mapped bookings with 409 and guards in-flight retries)", async () => {
    let fetchCalls = 0;
    let notifyFetchStarted!: () => void;
    const fetchStarted = new Promise<void>((resolve) => {
      notifyFetchStarted = resolve;
    });
    let resolveInFlight!: (res: Response) => void;
    const controlledFetch: typeof globalThis.fetch = async () => {
      fetchCalls++;
      notifyFetchStarted();
      return await new Promise<Response>((resolve) => {
        resolveInFlight = resolve;
      });
    };

    const plainApp = appAs(owner);
    const trip = (await (
      await send(plainApp, "/api/trips", "POST", { title: "Manual Pin Guard" })
    ).json()) as { id: string };

    // Case 1: User sets a manual pin first, then clicks Retry -> 409 and fetch is never called
    const pinned = (await (
      await send(plainApp, `/api/trips/${trip.id}/bookings`, "POST", {
        kind: "activity",
        title: "Pinned Cafe",
        location: "Gion, Kyoto",
        latitude: 35.0037,
        longitude: 135.7785,
        details: {},
      })
    ).json()) as Booking;

    const geoApp = appAs(owner, controlledFetch);
    const conflictRes = await send(
      geoApp,
      `/api/bookings/${pinned.id}/geocode`,
      "POST",
      undefined,
      configuredEnv,
    );
    expect(conflictRes.status).toBe(409);
    expect(fetchCalls).toBe(0);

    // Case 2: Retry is already in flight when the user saves a manual pin -> manual pin wins
    const unmapped = (await (
      await send(plainApp, `/api/trips/${trip.id}/bookings`, "POST", {
        kind: "activity",
        title: "In-Flight Retry Target",
        location: "Arashiyama, Kyoto",
        details: {},
      })
    ).json()) as Booking;

    const inFlightRetry = send(
      geoApp,
      `/api/bookings/${unmapped.id}/geocode`,
      "POST",
      undefined,
      configuredEnv,
    );
    await fetchStarted;
    expect(fetchCalls).toBe(1);

    // User saves a manual pin while the Retry request is still awaiting the geocoder
    const manualSave = await send(plainApp, `/api/bookings/${unmapped.id}`, "PUT", {
      latitude: 35.0168,
      longitude: 135.6762,
    });
    expect(manualSave.status).toBe(200);

    // Now the in-flight geocode responds with different coordinates
    resolveInFlight(
      new Response(JSON.stringify([{ lat: "35.9999", lon: "135.9999" }]), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
    );

    const retryRes = await inFlightRetry;
    expect(retryRes.status).toBe(200);
    const retryBody = (await retryRes.json()) as Booking;
    expect(retryBody.latitude).toBeCloseTo(35.0168, 4);
    expect(retryBody.longitude).toBeCloseTo(135.6762, 4);

    // Confirm D1 still holds the manual pin
    const allBookings = (await (
      await send(plainApp, `/api/trips/${trip.id}/bookings`, "GET")
    ).json()) as Booking[];
    const stored = allBookings.find((b) => b.id === unmapped.id);
    expect(stored?.latitude).toBeCloseTo(35.0168, 4);
    expect(stored?.longitude).toBeCloseTo(135.6762, 4);
  });

  it("degrades cleanly when geocoding fails and enforces household (404) & viewer (403) authorization", async () => {
    const failingFetch: typeof globalThis.fetch = async () =>
      new Response("rate limited", { status: 429 });

    const plainApp = appAs(owner);
    const trip = (await (
      await send(plainApp, "/api/trips", "POST", { title: "Kyoto" })
    ).json()) as { id: string };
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
      undefined,
      configuredEnv,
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
      undefined,
      configuredEnv,
    );
    expect(crossRes.status).toBe(404);

    // Uninvited household viewer receives 404 (trip existence not disclosed)
    const uninvitedViewerRes = await send(
      appAs(viewer, failingFetch),
      `/api/bookings/${booking.id}/geocode`,
      "POST",
      undefined,
      configuredEnv,
    );
    expect(uninvitedViewerRes.status).toBe(404);

    // Once invited as a trip viewer, they can view the trip but receive 403 on geocode
    const inviteRes = await send(plainApp, `/api/trips/${trip.id}/members`, "POST", {
      email: viewer.email,
      role: "viewer",
    });
    expect(inviteRes.status).toBe(201);
    const invitedViewerRes = await send(
      appAs(viewer, failingFetch),
      `/api/bookings/${booking.id}/geocode`,
      "POST",
      undefined,
      configuredEnv,
    );
    expect(invitedViewerRes.status).toBe(403);
  });

  it("geocodes asynchronously via executionCtx.waitUntil on create and location edit, but skips unchanged PUTs", async () => {
    const queries: string[] = [];
    const fakeFetch: typeof globalThis.fetch = async (input) => {
      const q = new URL(String(input)).searchParams.get("q") ?? "";
      queries.push(q);
      if (q.includes("Unresolvable")) {
        return new Response(JSON.stringify([]), { status: 200 });
      }
      return new Response(JSON.stringify([{ lat: "35.0116", lon: "135.7681" }]), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    };

    const exec = makeExecCtx();
    const app = appAs(owner, fakeFetch);
    const trip = (await (
      await send(app, "/api/trips", "POST", { title: "Kyoto" }, configuredEnv, exec.ctx)
    ).json()) as { id: string };

    // Create schedules background geocode via waitUntil without blocking the 201 response
    const createRes = await send(
      app,
      `/api/trips/${trip.id}/bookings`,
      "POST",
      {
        kind: "activity",
        title: "Unresolvable Spot",
        location: "Unresolvable Place",
        details: {},
      },
      configuredEnv,
      exec.ctx,
    );
    expect(createRes.status).toBe(201);
    const created = (await createRes.json()) as Booking;
    expect(created.latitude).toBeNull();
    expect(exec.pending).toHaveLength(1);
    await exec.flush();
    expect(queries).toEqual(["Unresolvable Place"]);

    // PUT changing only title on an unmapped booking must NOT re-trigger geocoding
    const titleEditRes = await send(
      app,
      `/api/bookings/${created.id}`,
      "PUT",
      { title: "Renamed Spot" },
      configuredEnv,
      exec.ctx,
    );
    expect(titleEditRes.status).toBe(200);
    expect(exec.pending).toHaveLength(0);
    expect(queries).toEqual(["Unresolvable Place"]);

    // PUT changing location DOES schedule a background geocode via waitUntil
    const locEditRes = await send(
      app,
      `/api/bookings/${created.id}`,
      "PUT",
      { location: "Kyoto Imperial Palace" },
      configuredEnv,
      exec.ctx,
    );
    expect(locEditRes.status).toBe(200);
    expect(exec.pending).toHaveLength(1);
    await exec.flush();
    expect(queries).toEqual(["Unresolvable Place", "Kyoto Imperial Palace"]);

    // Coordinates are now persisted in D1
    const listRes = await send(
      app,
      `/api/trips/${trip.id}/bookings`,
      "GET",
      undefined,
      configuredEnv,
    );
    const bookings = (await listRes.json()) as Booking[];
    const stored = bookings.find((b) => b.id === created.id);
    expect(stored?.latitude).toBeCloseTo(35.0116, 4);
    expect(stored?.longitude).toBeCloseTo(135.7681, 4);
  });

  it("prevents a stale background geocode from overwriting a manual pin or a newer address edit", async () => {
    let resolveFirstFetch!: (res: Response) => void;
    let resolveSecondFetch!: (res: Response) => void;
    let callCount = 0;

    const raceFetch: typeof globalThis.fetch = async () => {
      callCount++;
      if (callCount === 1) {
        return await new Promise<Response>((resolve) => {
          resolveFirstFetch = resolve;
        });
      }
      return await new Promise<Response>((resolve) => {
        resolveSecondFetch = resolve;
      });
    };

    const exec = makeExecCtx();
    const app = appAs(owner, raceFetch);
    const trip = (await (
      await send(app, "/api/trips", "POST", { title: "Race Test" }, configuredEnv, exec.ctx)
    ).json()) as { id: string };

    // Case 1: User creates booking, then sets manual pin before background geocode finishes
    const b1 = (await (
      await send(
        app,
        `/api/trips/${trip.id}/bookings`,
        "POST",
        {
          kind: "activity",
          title: "Manual Pin Race",
          location: "Old Address 1",
          details: {},
        },
        configuredEnv,
        exec.ctx,
      )
    ).json()) as Booking;
    expect(exec.pending).toHaveLength(1);

    // User sets a manual pin while geocode #1 is still in flight
    const manualRes = await send(
      app,
      `/api/bookings/${b1.id}`,
      "PUT",
      { latitude: 35.9999, longitude: 135.9999 },
      configuredEnv,
      exec.ctx,
    );
    expect(manualRes.status).toBe(200);

    // Now the stale first geocode resolves with old coordinates
    resolveFirstFetch(
      new Response(JSON.stringify([{ lat: "35.0001", lon: "135.0001" }]), { status: 200 }),
    );
    await exec.flush();

    const list1 = (await (
      await send(app, `/api/trips/${trip.id}/bookings`, "GET", undefined, configuredEnv)
    ).json()) as Booking[];
    const stored1 = list1.find((b) => b.id === b1.id);
    expect(stored1?.latitude).toBeCloseTo(35.9999, 4);
    expect(stored1?.longitude).toBeCloseTo(135.9999, 4);

    // Case 2: User creates booking for Address A, edits location to Address B while geocode A is in flight
    const b2 = (await (
      await send(
        app,
        `/api/trips/${trip.id}/bookings`,
        "POST",
        {
          kind: "activity",
          title: "Address Edit Race",
          location: "Address A",
          details: {},
        },
        configuredEnv,
        exec.ctx,
      )
    ).json()) as Booking;
    expect(exec.pending).toHaveLength(1);

    // User edits location to Address B (using unconfiguredEnv here so only stale geocode A is pending)
    const editRes = await send(
      app,
      `/api/bookings/${b2.id}`,
      "PUT",
      { location: "Address B" },
      unconfiguredEnv,
    );
    expect(editRes.status).toBe(200);

    // Stale geocode for Address A resolves — must NOT overwrite booking whose location is now Address B
    resolveSecondFetch(
      new Response(JSON.stringify([{ lat: "34.1111", lon: "135.1111" }]), { status: 200 }),
    );
    await exec.flush();

    const list2 = (await (
      await send(app, `/api/trips/${trip.id}/bookings`, "GET", undefined, configuredEnv)
    ).json()) as Booking[];
    const stored2 = list2.find((b) => b.id === b2.id);
    expect(stored2?.location).toBe("Address B");
    expect(stored2?.latitude).toBeNull();
    expect(stored2?.longitude).toBeNull();
  });

  it("returns null cleanly when the geocoding request times out", async () => {
    const hangingFetch: typeof globalThis.fetch = (_input, init) =>
      new Promise((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => {
          reject(new DOMException("Aborted", "AbortError"));
        });
      });

    const result = await geocodeAddress("Slow Address", {
      apiUrl: "https://geocode.example/search",
      timeoutMs: 25,
      fetchFn: hangingFetch,
    });
    expect(result).toBeNull();
  });

  it("schedules background geocoding when accepting an email import or promoting a decision option", async () => {
    const queries: string[] = [];
    const fakeFetch: typeof globalThis.fetch = async (input) => {
      const q = new URL(String(input)).searchParams.get("q") ?? "";
      queries.push(q);
      return new Response(JSON.stringify([{ lat: "35.0211", lon: "135.7556" }]), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    };

    const exec = makeExecCtx();
    const app = appAs(owner, fakeFetch);
    const trip = (await (
      await send(app, "/api/trips", "POST", { title: "Kyoto" }, configuredEnv, exec.ctx)
    ).json()) as { id: string };

    // 1. Seed a pending inbound email + draft booking, then accept it via POST /api/imports/accept
    const emailRepo = new InboundEmailRepo(env.DB, owner, ring);
    const email = await emailRepo.create({
      from: "hotel@example.com",
      to: "in@example.com",
      subject: "Booking confirmation",
      raw: "From: hotel@example.com\r\nSubject: Booking\r\n\r\nImported Ryokan",
    });
    const draftRepo = new DraftBookingRepo(env.DB, owner);
    const [draft] = await draftRepo.createMany([
      {
        inboundEmailId: email.id,
        ordinal: 0,
        source: "ai",
        kind: "lodging",
        title: "Imported Ryokan",
        location: "Higashiyama Ward, Kyoto",
        extracted: { details: { propertyName: "Imported Ryokan" } },
      },
    ]);

    const acceptRes = await send(
      app,
      "/api/imports/accept",
      "POST",
      { draftIds: [draft!.id], tripId: trip.id },
      configuredEnv,
      exec.ctx,
    );
    expect(acceptRes.status).toBe(200);
    await exec.flush();
    expect(queries).toContain("Higashiyama Ward, Kyoto");

    // 2. Create a decision group + option and promote it via POST .../choose
    const group = (await (
      await send(
        app,
        `/api/trips/${trip.id}/decisions`,
        "POST",
        { title: "Dinner Choice" },
        configuredEnv,
        exec.ctx,
      )
    ).json()) as { id: string };
    const option = (await (
      await send(
        app,
        `/api/trips/${trip.id}/decisions/${group.id}/options`,
        "POST",
        {
          title: "Kikunoi Honten",
          kind: "activity",
          location: "459 Shimokawaracho, Higashiyama Ward, Kyoto",
          cost_cents: 25000,
        },
        configuredEnv,
        exec.ctx,
      )
    ).json()) as { id: string };

    const chooseRes = await send(
      app,
      `/api/trips/${trip.id}/decisions/${group.id}/options/${option.id}/choose`,
      "POST",
      {},
      configuredEnv,
      exec.ctx,
    );
    expect(chooseRes.status).toBe(200);
    const { bookingId } = (await chooseRes.json()) as { bookingId: string };
    await exec.flush();
    expect(queries).toContain("459 Shimokawaracho, Higashiyama Ward, Kyoto");

    // Both the imported booking and the promoted booking now have coordinates persisted
    const allBookings = (await (
      await send(app, `/api/trips/${trip.id}/bookings`, "GET", undefined, configuredEnv)
    ).json()) as Booking[];
    const imported = allBookings.find((b) => b.title === "Imported Ryokan");
    const promoted = allBookings.find((b) => b.id === bookingId);
    expect(imported?.latitude).toBeCloseTo(35.0211, 4);
    expect(promoted?.latitude).toBeCloseTo(35.0211, 4);
  });
});
