import { beforeEach, describe, expect, it } from "vitest";
import { env } from "cloudflare:test";
import { createApp, type AppBindings } from "../../../src/server/index.js";
import type { Identity } from "../../../src/server/auth.js";
import {
  ring,
  resetAccounts,
  seedHousehold,
  seedMember,
  seedUser,
} from "../helpers/google-oidc.js";

const bindings = { DB: env.DB } as unknown as AppBindings;

const owner: Identity = {
  userId: "u-owner",
  email: "owner@example.com",
  householdId: "hh-a",
  role: "owner",
};
const coOwner: Identity = { ...owner, userId: "u-co", email: "co@example.com" };
const admin: Identity = { ...owner, userId: "u-admin", email: "admin@example.com", role: "admin" };
const viewer: Identity = {
  ...owner,
  userId: "u-viewer",
  email: "viewer@example.com",
  role: "viewer",
};
const outsider: Identity = {
  userId: "u-out",
  email: "out@example.com",
  householdId: "hh-b",
  role: "owner",
};

function appAs(identity: Identity) {
  return createApp({ verify: async () => identity, ring });
}

function call(identity: Identity, path: string, method = "GET", body?: unknown) {
  return appAs(identity).request(
    path,
    body === undefined
      ? { method }
      : { method, headers: { "content-type": "application/json" }, body: JSON.stringify(body) },
    bindings,
  );
}

beforeEach(async () => {
  await env.DB.exec("DELETE FROM household_settings");
  await env.DB.exec("DELETE FROM retired_forward_address");
  await env.DB.exec("DELETE FROM trip");
  await resetAccounts();
  await seedHousehold("hh-a", "Badgers");
  await seedHousehold("hh-b", "Others");
  for (const who of [owner, admin, viewer]) {
    await seedUser(who.userId, who.email);
    await seedMember("hh-a", who.userId, who.role);
  }
  await seedUser(outsider.userId, outsider.email);
  await seedMember("hh-b", outsider.userId, "owner");
});

describe("owner-only household administration (role matrix)", () => {
  const forbiddenFor = [admin, viewer];

  it("rename: owner yes; admin and viewer 403", async () => {
    for (const who of forbiddenFor) {
      expect((await call(who, "/api/household", "PATCH", { name: "Nope" })).status).toBe(403);
    }
    const res = await call(owner, "/api/household", "PATCH", { name: "  The Badgers " });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ id: "hh-a", name: "The Badgers" });
  });

  it("any member may read the household name", async () => {
    for (const who of [owner, admin, viewer]) {
      expect(await (await call(who, "/api/household")).json()).toEqual({
        id: "hh-a",
        name: "Badgers",
      });
    }
  });

  it("invites: owner may create/list/revoke; admin and viewer 403 on all three", async () => {
    for (const who of forbiddenFor) {
      expect((await call(who, "/api/household/invites")).status).toBe(403);
      expect(
        (
          await call(who, "/api/household/invites", "POST", {
            email: "x@example.com",
            role: "viewer",
          })
        ).status,
      ).toBe(403);
    }
    const created = await call(owner, "/api/household/invites", "POST", {
      email: "X@Example.com",
      role: "viewer",
    });
    expect(created.status).toBe(201);
    const invite = (await created.json()) as {
      id: string;
      email: string;
      url: string;
      status: string;
    };
    expect(invite).toMatchObject({ email: "x@example.com", status: "pending" });
    expect(invite).not.toHaveProperty("token");
    expect(invite.url).toMatch(/^http:\/\/localhost\/invite#[A-Za-z0-9_-]{43}$/);

    for (const who of forbiddenFor) {
      expect((await call(who, `/api/household/invites/${invite.id}`, "DELETE")).status).toBe(403);
    }
    const listed = (await (await call(owner, "/api/household/invites")).json()) as { id: string }[];
    expect(listed.map((i) => i.id)).toEqual([invite.id]);
    // Listing never re-exposes the token or its hash.
    expect(JSON.stringify(listed)).not.toContain("token");
    expect((await call(owner, `/api/household/invites/${invite.id}`, "DELETE")).status).toBe(200);
  });

  it("invites with addToRoster pre-seed an unclaimed person row without creating user or membership", async () => {
    const res = await call(owner, "/api/household/invites", "POST", {
      email: "  Jamie.Rivera@Example.com ",
      role: "viewer",
      addToRoster: true,
      displayName: "  Jamie Rivera  ",
    });
    expect(res.status).toBe(201);
    const invite = (await res.json()) as { id: string; email: string; url: string; status: string };
    expect(invite).toMatchObject({ email: "jamie.rivera@example.com", status: "pending" });
    expect(invite.url).toMatch(/^http:\/\/localhost\/invite#[A-Za-z0-9_-]{43}$/);

    // No user or household_member row is created before redemption.
    expect(
      await env.DB.prepare("SELECT count(*) AS n FROM user WHERE lower(email) = ?")
        .bind("jamie.rivera@example.com")
        .first(),
    ).toEqual({ n: 0 });
    expect(
      await env.DB.prepare(
        "SELECT count(*) AS n FROM household_member WHERE household_id = 'hh-a'",
      ).first(),
    ).toEqual({ n: 3 });

    // The pre-seeded traveler appears immediately in GET /api/household/members as unclaimed.
    const roster = (await (await call(owner, "/api/household/members")).json()) as Array<{
      displayName: string | null;
      email: string | null;
      userId: string | null;
      status: string;
    }>;
    expect(roster.find((m) => m.email === "jamie.rivera@example.com")).toMatchObject({
      displayName: "Jamie Rivera",
      email: "jamie.rivera@example.com",
      userId: null,
      status: "unclaimed",
    });

    // Re-inviting with addToRoster does not duplicate the person row.
    const repeat = await call(owner, "/api/household/invites", "POST", {
      email: "jamie.rivera@example.com",
      role: "admin",
      addToRoster: true,
    });
    expect(repeat.status).toBe(201);
    expect(
      await env.DB.prepare(
        "SELECT count(*) AS n FROM person WHERE household_id = 'hh-a' AND lower(trim(email)) = ?",
      )
        .bind("jamie.rivera@example.com")
        .first(),
    ).toEqual({ n: 1 });
  });

  it("invites without addToRoster do not insert a person row", async () => {
    const res = await call(owner, "/api/household/invites", "POST", {
      email: "taylor@example.com",
      role: "viewer",
    });
    expect(res.status).toBe(201);
    expect(
      await env.DB.prepare(
        "SELECT count(*) AS n FROM person WHERE household_id = 'hh-a' AND lower(trim(email)) = ?",
      )
        .bind("taylor@example.com")
        .first(),
    ).toEqual({ n: 0 });
  });

  it("invites reject displayName when addToRoster is not true", async () => {
    for (const payload of [
      { email: "no-roster@example.com", role: "viewer", displayName: "Jamie" },
      { email: "no-roster@example.com", role: "viewer", addToRoster: false, displayName: "Jamie" },
    ]) {
      const res = await call(owner, "/api/household/invites", "POST", payload);
      expect(res.status).toBe(400);
    }
    expect(await env.DB.prepare("SELECT count(*) AS n FROM invite").first()).toEqual({ n: 0 });
    expect(await env.DB.prepare("SELECT count(*) AS n FROM person").first()).toEqual({ n: 0 });
  });

  it("admin and viewer sending addToRoster: true get 403 and nothing is written", async () => {
    for (const who of forbiddenFor) {
      const res = await call(who, "/api/household/invites", "POST", {
        email: "blocked@example.com",
        role: "viewer",
        addToRoster: true,
        displayName: "Blocked",
      });
      expect(res.status).toBe(403);
    }
    expect(await env.DB.prepare("SELECT count(*) AS n FROM invite").first()).toEqual({ n: 0 });
    expect(await env.DB.prepare("SELECT count(*) AS n FROM person").first()).toEqual({ n: 0 });
    expect(await env.DB.prepare("SELECT count(*) AS n FROM audit_log").first()).toEqual({ n: 0 });
  });

  it("invites cannot grant owner, and cannot target someone already a member", async () => {
    expect(
      (
        await call(owner, "/api/household/invites", "POST", {
          email: "x@example.com",
          role: "owner",
        })
      ).status,
    ).toBe(400);
    expect(
      (
        await call(owner, "/api/household/invites", "POST", {
          email: "ADMIN@example.com",
          role: "viewer",
        })
      ).status,
    ).toBe(400);
  });

  it("a re-invite supersedes the earlier link for the same address", async () => {
    const first = (await (
      await call(owner, "/api/household/invites", "POST", {
        email: "x@example.com",
        role: "viewer",
      })
    ).json()) as { id: string };
    await call(owner, "/api/household/invites", "POST", { email: "x@example.com", role: "admin" });
    const rows = (await (await call(owner, "/api/household/invites")).json()) as {
      id: string;
      status: string;
    }[];
    expect(rows.find((r) => r.id === first.id)?.status).toBe("revoked");
    expect(rows.filter((r) => r.status === "pending")).toHaveLength(1);
  });

  it("another household's owner cannot see or revoke this household's invites (404, not 403)", async () => {
    const invite = (await (
      await call(owner, "/api/household/invites", "POST", {
        email: "x@example.com",
        role: "viewer",
      })
    ).json()) as { id: string };
    expect(await (await call(outsider, "/api/household/invites")).json()).toEqual([]);
    expect((await call(outsider, `/api/household/invites/${invite.id}`, "DELETE")).status).toBe(
      404,
    );
    const row = await env.DB.prepare("SELECT revoked_at FROM invite WHERE id = ?")
      .bind(invite.id)
      .first();
    expect(row).toEqual({ revoked_at: null });
  });

  it("Anthropic API key: owner may set and clear it; an admin may not touch it but may still change other settings", async () => {
    expect(
      (await call(admin, "/api/settings", "PUT", { anthropicApiKey: "sk-ant-admin" })).status,
    ).toBe(403);
    expect((await call(admin, "/api/settings", "PUT", { anthropicApiKey: null })).status).toBe(403);
    expect(
      (await call(admin, "/api/settings", "PUT", { extractionInstructions: "Prefer UTC" })).status,
    ).toBe(200);
    expect(
      (await call(viewer, "/api/settings", "PUT", { anthropicApiKey: "sk-ant-viewer" })).status,
    ).toBe(403);
    const set = await call(owner, "/api/settings", "PUT", { anthropicApiKey: "sk-ant-owner" });
    expect(set.status).toBe(200);
    expect(await set.json()).toMatchObject({ anthropicKeyConfigured: true });
    const cleared = await call(owner, "/api/settings", "PUT", { anthropicApiKey: null });
    expect(await cleared.json()).toMatchObject({ anthropicKeyConfigured: false });
  });
});

describe("member removal", () => {
  it("is owner-only", async () => {
    expect((await call(admin, `/api/household/members/${viewer.userId}`, "DELETE")).status).toBe(
      403,
    );
    expect((await call(viewer, `/api/household/members/${admin.userId}`, "DELETE")).status).toBe(
      403,
    );
    expect(
      await env.DB.prepare(
        "SELECT count(*) AS n FROM household_member WHERE household_id = 'hh-a'",
      ).first(),
    ).toEqual({ n: 3 });
  });

  it("removes a member, unlinks their person row, and drops their shared-trip grants in this household only", async () => {
    const now = new Date().toISOString();
    await env.DB.prepare(
      "INSERT INTO person (id, household_id, user_id, display_name, email, created_at) VALUES (?, ?, ?, ?, ?, ?)",
    )
      .bind("p-viewer", "hh-a", viewer.userId, "Vee", viewer.email, now)
      .run();
    await env.DB.prepare(
      "INSERT INTO trip (id, household_id, title, created_at) VALUES (?, ?, ?, ?)",
    )
      .bind("t-a", "hh-a", "A", now)
      .run();
    await env.DB.prepare(
      "INSERT INTO trip (id, household_id, title, created_at) VALUES (?, ?, ?, ?)",
    )
      .bind("t-b", "hh-b", "B", now)
      .run();
    await env.DB.prepare(
      "INSERT INTO trip_member (trip_id, user_id, role, created_at) VALUES (?, ?, 'viewer', ?)",
    )
      .bind("t-a", viewer.userId, now)
      .run();
    await env.DB.prepare(
      "INSERT INTO trip_member (trip_id, user_id, role, created_at) VALUES (?, ?, 'viewer', ?)",
    )
      .bind("t-b", viewer.userId, now)
      .run();

    expect((await call(owner, `/api/household/members/${viewer.userId}`, "DELETE")).status).toBe(
      204,
    );
    expect(
      await env.DB.prepare("SELECT count(*) AS n FROM household_member WHERE user_id = ?")
        .bind(viewer.userId)
        .first(),
    ).toEqual({ n: 0 });
    expect(
      await env.DB.prepare("SELECT user_id FROM person WHERE id = 'p-viewer'").first(),
    ).toEqual({ user_id: null });
    const grants = await env.DB.prepare("SELECT trip_id FROM trip_member WHERE user_id = ?")
      .bind(viewer.userId)
      .all();
    expect(grants.results).toEqual([{ trip_id: "t-b" }]);
  });

  it("refuses to remove the last owner (400), including the owner removing themselves", async () => {
    const res = await call(owner, `/api/household/members/${owner.userId}`, "DELETE");
    expect(res.status).toBe(400);
    expect(((await res.json()) as { error: string }).error).toMatch(/always have an owner/);
    expect(
      await env.DB.prepare("SELECT role FROM household_member WHERE user_id = ?")
        .bind(owner.userId)
        .first(),
    ).toEqual({ role: "owner" });
  });

  it("lets an owner leave when a co-owner remains", async () => {
    await seedUser(coOwner.userId, coOwner.email);
    await seedMember("hh-a", coOwner.userId, "owner");
    expect((await call(owner, `/api/household/members/${owner.userId}`, "DELETE")).status).toBe(
      204,
    );
  });

  it("two co-owners removing each other concurrently can never leave zero owners", async () => {
    await seedUser(coOwner.userId, coOwner.email);
    await seedMember("hh-a", coOwner.userId, "owner");
    const results = await Promise.all([
      call(owner, `/api/household/members/${coOwner.userId}`, "DELETE"),
      call(coOwner, `/api/household/members/${owner.userId}`, "DELETE"),
    ]);
    expect(results.map((r) => r.status).sort()).toEqual([204, 400]);
    expect(
      await env.DB.prepare(
        "SELECT count(*) AS n FROM household_member WHERE household_id = 'hh-a' AND role = 'owner'",
      ).first(),
    ).toEqual({ n: 1 });
  });

  it("two co-owners demoting each other concurrently can never leave zero owners", async () => {
    await seedUser(coOwner.userId, coOwner.email);
    await seedMember("hh-a", coOwner.userId, "owner");
    const results = await Promise.all([
      call(owner, `/api/household/members/${coOwner.userId}/role`, "PUT", { role: "admin" }),
      call(coOwner, `/api/household/members/${owner.userId}/role`, "PUT", { role: "admin" }),
    ]);
    expect(results.map((r) => r.status).sort()).toEqual([200, 400]);
    expect(
      await env.DB.prepare(
        "SELECT count(*) AS n FROM household_member WHERE household_id = 'hh-a' AND role = 'owner'",
      ).first(),
    ).toEqual({ n: 1 });
  });

  it("a member of another household is a 404, not a removal", async () => {
    expect((await call(owner, `/api/household/members/${outsider.userId}`, "DELETE")).status).toBe(
      404,
    );
    expect(
      await env.DB.prepare("SELECT count(*) AS n FROM household_member WHERE user_id = ?")
        .bind(outsider.userId)
        .first(),
    ).toEqual({ n: 1 });
  });
});

describe("household deletion", () => {
  it("is owner-only and requires the exact name", async () => {
    expect((await call(admin, "/api/household", "DELETE", { confirmName: "Badgers" })).status).toBe(
      403,
    );
    expect(
      (await call(viewer, "/api/household", "DELETE", { confirmName: "Badgers" })).status,
    ).toBe(403);
    expect((await call(owner, "/api/household", "DELETE", { confirmName: "badgers" })).status).toBe(
      400,
    );
    expect(
      await env.DB.prepare("SELECT count(*) AS n FROM household WHERE id = 'hh-a'").first(),
    ).toEqual({ n: 1 });
  });

  it("deletes the household with its data and DEK, tombstones its forward address, and leaves other households alone", async () => {
    const now = new Date().toISOString();
    await env.DB.prepare(
      "INSERT INTO trip (id, household_id, title, created_at) VALUES (?, ?, ?, ?)",
    )
      .bind("t-a", "hh-a", "A", now)
      .run();
    await env.DB.prepare(
      "INSERT INTO trip (id, household_id, title, created_at) VALUES (?, ?, ?, ?)",
    )
      .bind("t-b", "hh-b", "B", now)
      .run();
    await env.DB.prepare(
      "INSERT INTO household_settings (household_id, forward_address, created_at, updated_at) VALUES (?, ?, ?, ?)",
    )
      .bind("hh-a", "h-dead@ingest.example", now, now)
      .run();
    await env.DB.prepare(
      "INSERT INTO household_key (household_id, version, kek_id, wrapped_dek, created_at) VALUES ('hh-a', 1, 'k', 'w', ?)",
    )
      .bind(now)
      .run();

    expect((await call(owner, "/api/household", "DELETE", { confirmName: "Badgers" })).status).toBe(
      204,
    );
    for (const table of [
      "household",
      "household_member",
      "trip",
      "household_key",
      "household_settings",
    ]) {
      const column = table === "household" ? "id" : "household_id";
      expect(
        await env.DB.prepare(`SELECT count(*) AS n FROM ${table} WHERE ${column} = 'hh-a'`).first(),
        table,
      ).toEqual({ n: 0 });
    }
    expect(
      await env.DB.prepare(
        "SELECT count(*) AS n FROM retired_forward_address WHERE forward_address = 'h-dead@ingest.example'",
      ).first(),
    ).toEqual({ n: 1 });
    expect(
      await env.DB.prepare("SELECT count(*) AS n FROM trip WHERE household_id = 'hh-b'").first(),
    ).toEqual({ n: 1 });
    // Accounts survive; they may belong to other households.
    expect(
      await env.DB.prepare("SELECT count(*) AS n FROM user WHERE id = ?")
        .bind(owner.userId)
        .first(),
    ).toEqual({ n: 1 });
  });
});
