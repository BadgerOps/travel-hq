import { beforeEach, describe, expect, it } from "vitest";
import { env } from "cloudflare:test";
import { createApp, type AppBindings } from "../../../src/server/index.js";
import type { Principal } from "../../../src/server/auth.js";
import { SessionStore } from "../../../src/server/repos/session.js";
import {
  ring,
  resetAccounts,
  seedHousehold,
  seedMember,
  seedUser,
} from "../helpers/google-oidc.js";

const HEADER = "X-Travel-HQ-Household";
const bindings = { DB: env.DB } as unknown as AppBindings;

function appAs(principal: Principal) {
  return createApp({ authenticate: async () => principal, ring });
}

const ava: Principal = {
  userId: "u1",
  email: "ava@example.com",
  displayName: "Ava",
  via: "override",
};

function json(method: string, body: unknown, headers: Record<string, string> = {}): RequestInit {
  return {
    method,
    headers: { "content-type": "application/json", ...headers },
    body: JSON.stringify(body),
  };
}

beforeEach(async () => {
  await env.DB.exec("DELETE FROM trip");
  await resetAccounts();
  await seedHousehold("hh-a", "Alpha");
  await seedHousehold("hh-b", "Bravo");
  await seedHousehold("hh-c", "Charlie");
  await seedUser("u1", "ava@example.com");
});

describe("GET /api/households", () => {
  it("lists every membership without requiring X-Travel-HQ-Household, even when 2+ make /api/me ambiguous", async () => {
    await seedMember("hh-a", "u1", "owner");
    await seedMember("hh-b", "u1", "viewer");
    const app = appAs(ava);
    const res = await app.request("/api/households", {}, bindings);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual([
      { id: "hh-a", name: "Alpha", role: "owner", active: false },
      { id: "hh-b", name: "Bravo", role: "viewer", active: false },
    ]);
    // Household-scoped routes still fail closed without a selection.
    expect((await app.request("/api/me", {}, bindings)).status).toBe(401);
  });

  it("auto-selects a sole household", async () => {
    await seedMember("hh-a", "u1", "admin");
    const app = appAs(ava);
    expect(await (await app.request("/api/households", {}, bindings)).json()).toEqual([
      { id: "hh-a", name: "Alpha", role: "admin", active: true },
    ]);
    expect(await (await app.request("/api/me", {}, bindings)).json()).toMatchObject({
      householdId: "hh-a",
      role: "admin",
    });
  });

  it("never lists a household the caller is not a member of", async () => {
    await seedMember("hh-a", "u1", "owner");
    await seedUser("u2", "bob@example.com");
    await seedMember("hh-c", "u2", "owner");
    const rows = (await (await appAs(ava).request("/api/households", {}, bindings)).json()) as {
      id: string;
    }[];
    expect(rows.map((r) => r.id)).toEqual(["hh-a"]);
  });

  it("marks the household the header or the session selects as active", async () => {
    await seedMember("hh-a", "u1", "owner");
    await seedMember("hh-b", "u1", "viewer");
    const viaHeader = await appAs(ava).request(
      "/api/households",
      { headers: { [HEADER]: "hh-b" } },
      bindings,
    );
    expect(
      ((await viaHeader.json()) as { id: string; active: boolean }[]).find((r) => r.active)?.id,
    ).toBe("hh-b");
    const viaSession = await appAs({ ...ava, activeHouseholdId: "hh-a" }).request(
      "/api/households",
      {},
      bindings,
    );
    expect(
      ((await viaSession.json()) as { id: string; active: boolean }[]).find((r) => r.active)?.id,
    ).toBe("hh-a");
  });
});

describe("household switching", () => {
  it("switches with the header, and the data follows: no cross-household leak", async () => {
    await seedMember("hh-a", "u1", "owner");
    await seedMember("hh-b", "u1", "owner");
    const now = new Date().toISOString();
    await env.DB.prepare(
      "INSERT INTO trip (id, household_id, title, created_at) VALUES (?, ?, ?, ?)",
    )
      .bind("t-a", "hh-a", "Alpha trip", now)
      .run();
    await env.DB.prepare(
      "INSERT INTO trip (id, household_id, title, created_at) VALUES (?, ?, ?, ?)",
    )
      .bind("t-b", "hh-b", "Bravo trip", now)
      .run();
    const app = appAs(ava);
    const inA = (await (
      await app.request("/api/trips", { headers: { [HEADER]: "hh-a" } }, bindings)
    ).json()) as { id: string }[];
    const inB = (await (
      await app.request("/api/trips", { headers: { [HEADER]: "hh-b" } }, bindings)
    ).json()) as { id: string }[];
    expect(inA.map((t) => t.id)).toEqual(["t-a"]);
    expect(inB.map((t) => t.id)).toEqual(["t-b"]);
    // A trip id from the other household is a 404, never data.
    expect(
      (await app.request("/api/trips/t-b", { headers: { [HEADER]: "hh-a" } }, bindings)).status,
    ).toBe(404);
  });

  it("rejects a header naming a household the caller is not in with 403, identically for a nonexistent one", async () => {
    await seedMember("hh-a", "u1", "owner");
    const app = appAs(ava);
    const notMine = await app.request("/api/me", { headers: { [HEADER]: "hh-c" } }, bindings);
    const missing = await app.request("/api/me", { headers: { [HEADER]: "hh-nope" } }, bindings);
    expect(notMine.status).toBe(403);
    expect(missing.status).toBe(403);
    expect(await notMine.text()).toBe(await missing.text());
  });

  it("a persisted session choice is used when no header is sent, and ignored once membership is gone", async () => {
    await seedMember("hh-a", "u1", "owner");
    await seedMember("hh-b", "u1", "viewer");
    const app = appAs({ ...ava, activeHouseholdId: "hh-b" });
    expect(await (await app.request("/api/me", {}, bindings)).json()).toMatchObject({
      householdId: "hh-b",
    });
    await env.DB.exec("DELETE FROM household_member WHERE household_id = 'hh-b'");
    // Only one membership left: the stale session choice grants nothing, the
    // sole membership is used.
    expect(await (await app.request("/api/me", {}, bindings)).json()).toMatchObject({
      householdId: "hh-a",
    });
  });

  it("PUT /api/households/active persists the choice on the caller's session after checking membership", async () => {
    await seedMember("hh-a", "u1", "owner");
    await seedMember("hh-b", "u1", "viewer");
    const { token } = await new SessionStore(env.DB).create("u1", "hh-a");
    const live = await new SessionStore(env.DB).lookup(token);
    const app = appAs({
      ...ava,
      via: "session",
      sessionId: live!.sessionId,
      activeHouseholdId: "hh-a",
    });

    const denied = await app.request(
      "/api/households/active",
      json("PUT", { householdId: "hh-c" }, { origin: "http://localhost" }),
      bindings,
    );
    expect(denied.status).toBe(403);
    expect((await new SessionStore(env.DB).lookup(token))!.activeHouseholdId).toBe("hh-a");

    const ok = await app.request(
      "/api/households/active",
      json("PUT", { householdId: "hh-b" }, { origin: "http://localhost" }),
      bindings,
    );
    expect(ok.status).toBe(200);
    expect((await new SessionStore(env.DB).lookup(token))!.activeHouseholdId).toBe("hh-b");
  });
});

describe("POST /api/households (founding another household)", () => {
  it("is refused under invite_only for a non-admin, with nothing written", async () => {
    await seedMember("hh-a", "u1", "owner");
    const res = await appAs(ava).request(
      "/api/households",
      json("POST", { name: "Mine" }),
      bindings,
    );
    expect(res.status).toBe(403);
    expect(await env.DB.prepare("SELECT count(*) AS n FROM household").first()).toEqual({ n: 3 });
  });

  it("is allowed under SIGNUP_MODE=open, creating owner membership and the DEK together", async () => {
    const open = { ...bindings, SIGNUP_MODE: "open" } as AppBindings;
    const res = await appAs(ava).request(
      "/api/households",
      json("POST", { name: "  Fresh Start  " }),
      open,
    );
    expect(res.status).toBe(201);
    const body = (await res.json()) as { id: string; name: string; role: string };
    expect(body).toMatchObject({ name: "Fresh Start", role: "owner", active: true });
    expect(
      await env.DB.prepare("SELECT count(*) AS n FROM household_key WHERE household_id = ?")
        .bind(body.id)
        .first(),
    ).toEqual({ n: 1 });
  });

  it("is allowed for an Instance Admin under invite_only", async () => {
    const admin = { ...bindings, INSTANCE_ADMIN_EMAILS: "ava@example.com" } as AppBindings;
    const res = await appAs(ava).request("/api/households", json("POST", { name: "Ops" }), admin);
    expect(res.status).toBe(201);
  });

  it("rejects a blank name", async () => {
    const open = { ...bindings, SIGNUP_MODE: "open" } as AppBindings;
    const res = await appAs(ava).request("/api/households", json("POST", { name: "   " }), open);
    expect(res.status).toBe(400);
  });
});

describe("PATCH /api/account", () => {
  it("lets the caller set and clear their own display name", async () => {
    await seedMember("hh-a", "u1", "viewer");
    const app = appAs(ava);
    const res = await app.request(
      "/api/account",
      json("PATCH", { displayName: "  Ava B  " }),
      bindings,
    );
    expect(await res.json()).toMatchObject({ displayName: "Ava B", theme: null });
    const cleared = await app.request("/api/account", json("PATCH", { displayName: "" }), bindings);
    expect(await cleared.json()).toMatchObject({ displayName: null, theme: null });
  });

  it("persists a user's theme preference across sessions without clobbering displayName", async () => {
    await seedMember("hh-a", "u1", "viewer");
    const app = appAs(ava);
    await app.request("/api/account", json("PATCH", { displayName: "Ava" }), bindings);

    const updated = await app.request("/api/account", json("PATCH", { theme: "dark" }), bindings);
    expect(updated.status).toBe(200);
    expect(await updated.json()).toMatchObject({ displayName: "Ava", theme: "dark" });

    // A fresh session (second device) reads the persisted theme straight from D1.
    const sessions = new SessionStore(env.DB);
    const { token } = await sessions.create("u1", "hh-a");
    const lookedUp = await sessions.lookup(token);
    expect(lookedUp?.theme).toBe("dark");

    // Resetting to null clears the preference without touching displayName.
    const cleared = await app.request("/api/account", json("PATCH", { theme: null }), bindings);
    expect(cleared.status).toBe(200);
    expect(await cleared.json()).toMatchObject({ displayName: "Ava", theme: null });
  });

  it("rejects unknown theme slugs and empty updates", async () => {
    await seedMember("hh-a", "u1", "viewer");
    const app = appAs(ava);
    const badTheme = await app.request(
      "/api/account",
      json("PATCH", { theme: "neon-garbage" }),
      bindings,
    );
    expect(badTheme.status).toBe(400);
    const empty = await app.request("/api/account", json("PATCH", {}), bindings);
    expect(empty.status).toBe(400);
  });
});
