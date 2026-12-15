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
  it("pre-seeds an unclaimed person row that InviteStore.redeem reuses without duplicating", async () => {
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

  it("revoking a pre-seeded invite leaves the recipient refused under SIGNUP_MODE=invite_only with zero writes", async () => {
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
    await repo.revoke(created.id);

    const before = await totals();
    expect(before.user).toBe(1);
    expect(before.household_member).toBe(1);
    expect(before.person).toBe(1);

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
});
