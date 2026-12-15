import { beforeEach, describe, expect, it } from "vitest";
import { env } from "cloudflare:test";
import {
  HouseholdInviteRepo,
  InviteRedemptionError,
  InviteStore,
} from "../../../src/server/repos/invite.js";
import { admitVerifiedEmail } from "../../../src/server/oidc/sign-in.js";
import {
  countRows,
  resetAccounts,
  ring,
  seedHousehold,
  seedMember,
  seedUser,
} from "../helpers/google-oidc.js";

const newUser = { email: "founder@example.com", authSubject: "sub-f", displayName: "Founder" };

beforeEach(async () => {
  await resetAccounts();
});

async function totals() {
  return {
    user: await countRows("user"),
    household: await countRows("household"),
    household_member: await countRows("household_member"),
    household_key: await countRows("household_key"),
    person: await countRows("person"),
  };
}

describe("InviteStore.redeem atomicity", () => {
  it("writes nothing when the invite is revoked between the pre-check and the batch", async () => {
    const store = new InviteStore(env.DB);
    const created = await store.createHouseholdInvite({
      email: "founder@example.com",
      invitedByUserId: null,
    });
    const snapshot = (await store.findByToken(created.token))!;
    expect(snapshot.status).toBe("pending");
    await env.DB.prepare("UPDATE invite SET revoked_at = ? WHERE id = ?")
      .bind(new Date().toISOString(), created.id)
      .run();

    const before = await totals();
    await expect(store.redeem(snapshot, { newUser }, "founder@example.com", ring)).rejects.toThrow(
      InviteRedemptionError,
    );
    expect(await totals()).toEqual(before);
  });

  it("a create_household invite redeemed twice in the same instant founds exactly one household", async () => {
    const store = new InviteStore(env.DB);
    const created = await store.createHouseholdInvite({
      email: "founder@example.com",
      invitedByUserId: null,
    });
    const invite = (await store.findByToken(created.token))!;
    const now = new Date();
    await store.redeem(invite, { newUser }, "founder@example.com", ring, now);
    const after = await totals();
    await expect(
      store.redeem(
        invite,
        { newUser: { ...newUser, authSubject: "sub-other" } },
        "founder@example.com",
        ring,
        now,
      ),
    ).rejects.toThrow();
    expect(await totals()).toEqual(after);
    expect(after).toEqual({
      user: 1,
      household: 1,
      household_member: 1,
      household_key: 1,
      person: 1,
    });
  });

  it("refuses an email mismatch before writing anything", async () => {
    const store = new InviteStore(env.DB);
    await seedHousehold("hh-a");
    const created = await store.createHouseholdInvite({
      email: "founder@example.com",
      invitedByUserId: null,
    });
    const invite = (await store.findByToken(created.token))!;
    const before = await totals();
    await expect(
      store.redeem(invite, { newUser }, "someone@example.com", ring),
    ).rejects.toMatchObject({ reason: "email_mismatch" });
    expect(await totals()).toEqual(before);
  });

  it("stores only a hash of the token", async () => {
    const store = new InviteStore(env.DB);
    await seedUser("u-ops", "ops@example.com");
    const created = await store.createHouseholdInvite({
      email: "a@example.com",
      invitedByUserId: "u-ops",
    });
    const row = await env.DB.prepare("SELECT token_hash FROM invite WHERE id = ?")
      .bind(created.id)
      .first<{ token_hash: string }>();
    expect(row!.token_hash).not.toContain(created.token);
    expect(await store.findByToken(created.token)).toMatchObject({ id: created.id });
    expect(await store.findByToken(created.token.slice(0, -1) + "x")).toBeUndefined();
  });

  it("the schema itself refuses an owner join invite and a non-normalised email", async () => {
    await seedHousehold("hh-a");
    const now = new Date().toISOString();
    await expect(
      env.DB.prepare(
        `INSERT INTO invite (id, email, kind, household_id, role, token_hash, expires_at, created_at)
         VALUES ('i1', 'a@example.com', 'join_household', 'hh-a', 'owner', 'h1', ?, ?)`,
      )
        .bind(now, now)
        .run(),
    ).rejects.toThrow();
    await expect(
      env.DB.prepare(
        `INSERT INTO invite (id, email, kind, household_id, role, token_hash, expires_at, created_at)
         VALUES ('i2', 'A@Example.com', 'join_household', 'hh-a', 'viewer', 'h2', ?, ?)`,
      )
        .bind(now, now)
        .run(),
    ).rejects.toThrow();
  });
});

describe("HouseholdInviteRepo.create optional roster pre-seeding", () => {
  it("pre-seeds an unclaimed person row, writes person_created audit, and InviteStore.redeem reuses it without duplicating", async () => {
    await seedHousehold("hh-a");
    await seedUser("u-owner", "owner@example.com");
    await seedMember("hh-a", "u-owner", "owner");

    const repo = new HouseholdInviteRepo(env.DB, {
      householdId: "hh-a",
      userId: "u-owner",
      role: "owner",
    });
    const created = await repo.create({
      email: "jamie.rivera@example.com",
      role: "viewer",
      addToRoster: true,
      displayName: "Jamie Rivera",
    });

    // Invite created + unlinked person created; no new user or household_member yet.
    expect(await countRows("user")).toBe(1);
    expect(await countRows("household_member")).toBe(1);
    const seeded = await env.DB.prepare(
      "SELECT id, user_id, display_name, email FROM person WHERE household_id = 'hh-a'",
    ).all<{ id: string; user_id: string | null; display_name: string; email: string }>();
    expect(seeded.results).toEqual([
      {
        id: expect.any(String),
        user_id: null,
        display_name: "Jamie Rivera",
        email: "jamie.rivera@example.com",
      },
    ]);

    // Audit entry recorded for the pre-seeded person row.
    const audits = await env.DB.prepare(
      "SELECT event, actor_user_id, subject_type, subject_id, detail FROM audit_log WHERE household_id = 'hh-a'",
    ).all<{
      event: string;
      actor_user_id: string;
      subject_type: string;
      subject_id: string;
      detail: string | null;
    }>();
    expect(audits.results).toEqual([
      {
        event: "person_created",
        actor_user_id: "u-owner",
        subject_type: "person",
        subject_id: seeded.results[0]!.id,
        detail: JSON.stringify({ fields: ["display_name", "email"] }),
      },
    ]);

    // Redeeming the invite creates the user and membership and reuses the pre-seeded person row.
    const store = new InviteStore(env.DB);
    const invite = (await store.findByToken(created.token))!;
    const redeemed = await store.redeem(
      invite,
      {
        newUser: {
          email: "jamie.rivera@example.com",
          authSubject: "sub-jamie",
          displayName: "Jamie R.",
        },
      },
      "jamie.rivera@example.com",
      ring,
    );
    expect(redeemed.householdId).toBe("hh-a");
    expect(await countRows("user")).toBe(2);
    expect(await countRows("household_member")).toBe(2);
    const afterRedeem = await env.DB.prepare(
      "SELECT id, display_name, email FROM person WHERE household_id = 'hh-a'",
    ).all<{ id: string; display_name: string; email: string }>();
    expect(afterRedeem.results).toEqual([
      {
        id: seeded.results[0]!.id,
        display_name: "Jamie Rivera",
        email: "jamie.rivera@example.com",
      },
    ]);
  });

  it("derives displayName from email when addToRoster is true and displayName is omitted", async () => {
    await seedHousehold("hh-a");
    await seedUser("u-owner", "owner@example.com");
    await seedMember("hh-a", "u-owner", "owner");

    const repo = new HouseholdInviteRepo(env.DB, {
      householdId: "hh-a",
      userId: "u-owner",
      role: "owner",
    });
    await repo.create({
      email: "sam.rivera@example.com",
      role: "admin",
      addToRoster: true,
    });

    const row = await env.DB.prepare(
      "SELECT display_name, user_id, email FROM person WHERE household_id = 'hh-a'",
    ).first<{ display_name: string; user_id: string | null; email: string }>();
    expect(row).toEqual({
      display_name: "Sam Rivera",
      user_id: null,
      email: "sam.rivera@example.com",
    });
  });

  it("revoking a pre-seeded invite deletes the unlinked, unassigned person row and leaves the recipient refused under SIGNUP_MODE=invite_only with zero writes", async () => {
    await seedHousehold("hh-a");
    await seedUser("u-owner", "owner@example.com");
    await seedMember("hh-a", "u-owner", "owner");

    const repo = new HouseholdInviteRepo(env.DB, {
      householdId: "hh-a",
      userId: "u-owner",
      role: "owner",
    });
    const created = await repo.create({
      email: "revoked@example.com",
      role: "viewer",
      addToRoster: true,
      displayName: "Revoked Guest",
    });
    expect(await countRows("person")).toBe(1);

    await repo.revoke(created.id);

    const before = await totals();
    expect(before.user).toBe(1);
    expect(before.household_member).toBe(1);
    expect(before.person).toBe(0);

    const result = await admitVerifiedEmail({
      db: env.DB,
      ring,
      env: { SIGNUP_MODE: "invite_only" },
      email: "revoked@example.com",
      emailAuthoritative: true,
      user: undefined,
      newUser: { email: "revoked@example.com", authSubject: "sub-rev", displayName: "Revoked" },
    });
    expect(result).toEqual({ ok: false, reason: "invite_only" });
    expect(await totals()).toEqual(before);
  });

  it("revoking an invite preserves a pre-seeded person row that has a trip assignment", async () => {
    await seedHousehold("hh-a");
    await seedUser("u-owner", "owner@example.com");
    await seedMember("hh-a", "u-owner", "owner");

    const repo = new HouseholdInviteRepo(env.DB, {
      householdId: "hh-a",
      userId: "u-owner",
      role: "owner",
    });
    const created = await repo.create({
      email: "assigned@example.com",
      role: "viewer",
      addToRoster: true,
      displayName: "Assigned Guest",
    });
    const person = (await env.DB.prepare(
      "SELECT id FROM person WHERE household_id = 'hh-a'",
    ).first<{
      id: string;
    }>())!;
    const now = new Date().toISOString();
    await env.DB.prepare(
      "INSERT INTO trip (id, household_id, title, created_at) VALUES (?, ?, ?, ?)",
    )
      .bind("trip-1", "hh-a", "Summer", now)
      .run();
    await env.DB.prepare("INSERT INTO trip_person (trip_id, person_id) VALUES (?, ?)")
      .bind("trip-1", person.id)
      .run();

    await repo.revoke(created.id);
    expect(await countRows("person")).toBe(1);
  });

  it("revoking an invite preserves a person row that already existed before the invite", async () => {
    await seedHousehold("hh-a");
    await seedUser("u-owner", "owner@example.com");
    await seedMember("hh-a", "u-owner", "owner");

    const earlier = new Date(Date.now() - 60_000).toISOString();
    await env.DB.prepare(
      "INSERT INTO person (id, household_id, user_id, display_name, email, created_at) VALUES (?, ?, NULL, ?, ?, ?)",
    )
      .bind("p-existing", "hh-a", "Pre-existing", "existing@example.com", earlier)
      .run();

    const repo = new HouseholdInviteRepo(env.DB, {
      householdId: "hh-a",
      userId: "u-owner",
      role: "owner",
    });
    const created = await repo.create({
      email: "existing@example.com",
      role: "viewer",
      addToRoster: true,
    });
    await repo.revoke(created.id);

    const remaining = await env.DB.prepare(
      "SELECT id FROM person WHERE household_id = 'hh-a'",
    ).all<{
      id: string;
    }>();
    expect(remaining.results).toEqual([{ id: "p-existing" }]);
  });

  it("re-inviting preserves the pre-seeded person without duplicating audit entries, and revoking the replacement cleans it up", async () => {
    await seedHousehold("hh-a");
    await seedUser("u-owner", "owner@example.com");
    await seedMember("hh-a", "u-owner", "owner");

    const repo = new HouseholdInviteRepo(env.DB, {
      householdId: "hh-a",
      userId: "u-owner",
      role: "owner",
    });
    const t1 = new Date("2026-12-01T10:00:00.000Z");
    const t2 = new Date("2026-12-01T10:05:00.000Z");
    const t3 = new Date("2026-12-01T10:10:00.000Z");

    await repo.create(
      { email: "repeat@example.com", role: "viewer", addToRoster: true, displayName: "Repeat" },
      t1,
    );
    const second = await repo.create(
      { email: "repeat@example.com", role: "admin", addToRoster: true, displayName: "Repeat" },
      t2,
    );

    expect(await countRows("person")).toBe(1);
    expect(
      await env.DB.prepare(
        "SELECT count(*) AS n FROM audit_log WHERE household_id = 'hh-a' AND event = 'person_created'",
      ).first(),
    ).toEqual({ n: 1 });

    await repo.revoke(second.id, t3);
    expect(await countRows("person")).toBe(0);
  });

  it("pre-seeds in this household even when the same email already exists as a person in another household", async () => {
    await seedHousehold("hh-a");
    await seedHousehold("hh-b");
    await seedUser("u-owner", "owner@example.com");
    await seedMember("hh-a", "u-owner", "owner");

    const now = new Date().toISOString();
    await env.DB.prepare(
      "INSERT INTO person (id, household_id, user_id, display_name, email, created_at) VALUES (?, ?, NULL, ?, ?, ?)",
    )
      .bind("p-other", "hh-b", "Other Household Jamie", "jamie@example.com", now)
      .run();

    const repo = new HouseholdInviteRepo(env.DB, {
      householdId: "hh-a",
      userId: "u-owner",
      role: "owner",
    });
    await repo.create({
      email: "jamie@example.com",
      role: "viewer",
      addToRoster: true,
      displayName: "Jamie Here",
    });

    const here = await env.DB.prepare(
      "SELECT display_name, email FROM person WHERE household_id = 'hh-a'",
    ).all<{ display_name: string; email: string }>();
    expect(here.results).toEqual([{ display_name: "Jamie Here", email: "jamie@example.com" }]);

    const there = await env.DB.prepare(
      "SELECT id, display_name, email FROM person WHERE household_id = 'hh-b'",
    ).all<{ id: string; display_name: string; email: string }>();
    expect(there.results).toEqual([
      { id: "p-other", display_name: "Other Household Jamie", email: "jamie@example.com" },
    ]);
  });

  it("does not duplicate an existing person whose email differs only in case or whitespace", async () => {
    await seedHousehold("hh-a");
    await seedUser("u-owner", "owner@example.com");
    await seedMember("hh-a", "u-owner", "owner");

    const earlier = new Date(Date.now() - 60_000).toISOString();
    await env.DB.prepare(
      "INSERT INTO person (id, household_id, user_id, display_name, email, created_at) VALUES (?, ?, NULL, ?, ?, ?)",
    )
      .bind("p-case", "hh-a", "Existing Jamie", "  Jamie.Rivera@Example.COM  ", earlier)
      .run();

    const repo = new HouseholdInviteRepo(env.DB, {
      householdId: "hh-a",
      userId: "u-owner",
      role: "owner",
    });
    await repo.create({
      email: "jamie.rivera@example.com",
      role: "viewer",
      addToRoster: true,
      displayName: "New Jamie",
    });

    const rows = await env.DB.prepare(
      "SELECT id, display_name FROM person WHERE household_id = 'hh-a'",
    ).all<{ id: string; display_name: string }>();
    expect(rows.results).toEqual([{ id: "p-case", display_name: "Existing Jamie" }]);
    expect(
      await env.DB.prepare(
        "SELECT count(*) AS n FROM audit_log WHERE household_id = 'hh-a' AND event = 'person_created'",
      ).first(),
    ).toEqual({ n: 0 });
  });
});
