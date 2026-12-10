import { beforeEach, describe, expect, it } from "vitest";
import { env } from "cloudflare:test";
import { InviteRedemptionError, InviteStore } from "../../../src/server/repos/invite.js";
import { countRows, resetAccounts, ring, seedHousehold, seedUser } from "../helpers/google-oidc.js";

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
