import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { env } from "cloudflare:test";
import { createApp, loggablePath, type AppBindings } from "../../../src/server/index.js";
import type { Identity, Principal } from "../../../src/server/auth.js";
import { HouseholdInviteRepo, InviteRedemptionError, InviteStore } from "../../../src/server/repos/invite.js";
import { HouseholdMemberRepo } from "../../../src/server/repos/household-member.js";
import { HouseholdSettingsRepo } from "../../../src/server/repos/household-settings.js";
import { isEmailAuthoritative } from "../../../src/server/oidc/google.js";
import {
  ORIGIN,
  countRows,
  createGoogleFake,
  oidcApp,
  oidcEnv,
  resetAccounts,
  ring,
  seedHousehold,
  seedMember,
  seedUser,
  signIn,
  type Fake,
} from "../helpers/google-oidc.js";

/**
 * Regression tests for the adversarial review of the OIDC/invites branch.
 * Each describe block names the finding it pins.
 */

let fake: Fake;

beforeEach(async () => {
  await env.DB.exec("DELETE FROM household_settings");
  await resetAccounts();
  fake = await createGoogleFake();
});

async function snapshot() {
  const tables = ["user", "session", "household", "household_member", "household_key", "person", "invite"];
  return Object.fromEntries(await Promise.all(tables.map(async (t) => [t, await countRows(t)] as const)));
}

const ownerCtx = { householdId: "hh-a", userId: "u-owner", role: "owner" as const };

async function seedOwnedHousehold() {
  await seedHousehold("hh-a", "Badgers");
  await seedUser("u-owner", "owner@gmail.com", "owner-sub");
  await seedMember("hh-a", "u-owner", "owner");
}

// ---------------------------------------------------------------- finding 1

describe("[1] Google email authority (hd / gmail)", () => {
  it("isEmailAuthoritative: gmail/googlemail, or hd equal to the domain, and only with email_verified === true", () => {
    expect(isEmailAuthoritative("a@gmail.com", true, undefined)).toBe(true);
    expect(isEmailAuthoritative("a@googlemail.com", true, undefined)).toBe(true);
    expect(isEmailAuthoritative("a@corp.example", true, "corp.example")).toBe(true);
    expect(isEmailAuthoritative("a@corp.example", true, "CORP.example")).toBe(true);
    expect(isEmailAuthoritative("a@corp.example", true, undefined)).toBe(false);
    expect(isEmailAuthoritative("a@corp.example", true, "other.example")).toBe(false);
    expect(isEmailAuthoritative("a@gmail.com", "true", undefined)).toBe(false);
    expect(isEmailAuthoritative("a@gmail.com", false, undefined)).toBe(false);
  });

  for (const [label, hd] of [["no hd claim", null], ["a mismatched hd", "attacker.example"]] as const) {
    it(`refuses first-time linking of an unpinned account with ${label}, writing nothing`, async () => {
      await seedHousehold("hh-a");
      await seedUser("u1", "ava@corp.example");
      await seedMember("hh-a", "u1", "owner");
      const before = await snapshot();
      const { res, session } = await signIn(oidcApp(fake), oidcEnv(), fake, { sub: "new-sub", email: "ava@corp.example", hd });
      expect(res.status).toBe(403);
      expect(await res.text()).toContain("confirm this email");
      expect(session).toBeUndefined();
      expect(await snapshot()).toEqual(before);
      expect(await env.DB.prepare("SELECT auth_subject FROM user WHERE id = 'u1'").first()).toEqual({ auth_subject: null });
    });

    it(`refuses invite redemption by link with ${label}`, async () => {
      await seedOwnedHousehold();
      const invite = await new HouseholdInviteRepo(env.DB, ownerCtx).create({ email: "friend@corp.example", role: "admin" });
      const before = await snapshot();
      const { res } = await signIn(oidcApp(fake), oidcEnv(), fake, { sub: "f", email: "friend@corp.example", hd }, {
        startPath: `/auth/google/start?invite=${invite.token}`,
      });
      expect(res.status).toBe(403);
      expect(await snapshot()).toEqual(before);
      expect((await new InviteStore(env.DB).findByToken(invite.token))!.status).toBe("pending");
    });

    it(`refuses invite auto-match (no link) with ${label}`, async () => {
      await new InviteStore(env.DB).createHouseholdInvite({ email: "founder@corp.example", invitedByUserId: null });
      const before = await snapshot();
      const { res } = await signIn(oidcApp(fake), oidcEnv(), fake, { sub: "f", email: "founder@corp.example", hd });
      expect(res.status).toBe(403);
      expect(await snapshot()).toEqual(before);
    });

    it(`refuses Instance Admin bootstrap with ${label}`, async () => {
      const before = await snapshot();
      const bindings = oidcEnv({ INSTANCE_ADMIN_EMAILS: "ops@corp.example" } as Partial<AppBindings>);
      const { res } = await signIn(oidcApp(fake), bindings, fake, { sub: "ops", email: "ops@corp.example", hd });
      expect(res.status).toBe(403);
      expect(await snapshot()).toEqual(before);
    });
  }

  it("a Gmail address needs no hd to redeem an invite", async () => {
    await seedOwnedHousehold();
    const invite = await new HouseholdInviteRepo(env.DB, ownerCtx).create({ email: "friend@gmail.com", role: "viewer" });
    const { res } = await signIn(oidcApp(fake), oidcEnv(), fake, { sub: "f", email: "friend@gmail.com", hd: null }, {
      startPath: `/auth/google/start?invite=${invite.token}`,
    });
    expect(res.status).toBe(302);
  });

  it("an already-pinned account still signs in by subject without an authoritative email", async () => {
    await seedHousehold("hh-a");
    await seedUser("u1", "ava@corp.example", "pinned-sub");
    await seedMember("hh-a", "u1", "owner");
    const { res, session } = await signIn(oidcApp(fake), oidcEnv(), fake, { sub: "pinned-sub", email: "ava@corp.example", hd: null });
    expect(res.status).toBe(302);
    expect(session).toBeTruthy();
  });
});

// ---------------------------------------------------------------- finding 2

describe("[2] CSRF for Cloudflare Access browser requests, and JSON-only mutations", () => {
  const accessPrincipal: Principal = { userId: "u-owner", email: "owner@gmail.com", displayName: null, via: "access" };
  const bindings = { DB: env.DB, INSTANCE_ADMIN_EMAILS: "owner@gmail.com" } as unknown as AppBindings;
  const app = () => createApp({ authenticate: async () => accessPrincipal, ring });

  const forged = (path: string, method: string, headers: Record<string, string>) =>
    app().request(path, { method, headers, body: JSON.stringify({ email: "x@gmail.com", role: "admin", name: "Pwned", displayName: "Pwned" }) }, bindings);

  const targets: [string, string][] = [
    ["/api/admin/invites", "POST"],
    ["/api/household/invites", "POST"],
    ["/api/household/members", "POST"],
    ["/api/household", "PATCH"],
    ["/api/account", "PATCH"],
    ["/api/households", "POST"],
  ];

  beforeEach(async () => {
    await seedOwnedHousehold();
  });

  it("refuses a cross-origin text/plain form post to every membership, invitation, household and account route", async () => {
    const before = await snapshot();
    for (const [path, method] of targets) {
      const res = await forged(path, method, { origin: "https://evil.example", "content-type": "text/plain" });
      expect(res.status, `${method} ${path}`).toBe(403);
    }
    expect(await snapshot()).toEqual(before);
    expect(await env.DB.prepare("SELECT name FROM household WHERE id = 'hh-a'").first()).toEqual({ name: "Badgers" });
  });

  it("refuses a cross-origin request even when it claims JSON", async () => {
    for (const [path, method] of targets) {
      const res = await forged(path, method, { origin: "https://evil.example", "content-type": "application/json" });
      expect(res.status, `${method} ${path}`).toBe(403);
    }
  });

  it("refuses a no-Origin form post", async () => {
    for (const [path, method] of targets) {
      expect((await forged(path, method, { "content-type": "application/x-www-form-urlencoded" })).status, path).toBe(403);
    }
  });

  it("refuses form-compatible content types (415) even from our own origin", async () => {
    for (const type of ["text/plain", "application/x-www-form-urlencoded", "multipart/form-data; boundary=x"]) {
      for (const [path, method] of targets) {
        const res = await forged(path, method, { origin: ORIGIN, "content-type": type });
        expect(res.status, `${type} ${method} ${path}`).toBe(415);
      }
    }
    const del = await app().request("/api/household", { method: "DELETE", headers: { origin: ORIGIN, "content-type": "text/plain" }, body: JSON.stringify({ confirmName: "Badgers" }) }, bindings);
    expect(del.status).toBe(415);
    expect(await countRows("household")).toBe(1);
  });

  it("lets the legitimate same-origin JSON request through", async () => {
    const res = await app().request(
      "/api/household",
      { method: "PATCH", headers: { origin: ORIGIN, "content-type": "application/json" }, body: JSON.stringify({ name: "Renamed" }) },
      bindings,
    );
    expect(res.status).toBe(200);
    expect(await env.DB.prepare("SELECT name FROM household WHERE id = 'hh-a'").first()).toEqual({ name: "Renamed" });
  });
});

// ---------------------------------------------------------------- finding 3

describe("[3] removal revokes outstanding invites", () => {
  it("a removed member cannot walk back in through an earlier invite link", async () => {
    await seedOwnedHousehold();
    const bindings = oidcEnv();
    const app = oidcApp(fake);
    // The link is issued first; the friend is then added directly and removed.
    const invite = await new HouseholdInviteRepo(env.DB, ownerCtx).create({ email: "friend@gmail.com", role: "admin" });
    const members = new HouseholdMemberRepo(env.DB, ownerCtx);
    const added = await members.invite({ email: "friend@gmail.com", role: "viewer" });
    await members.remove(added.userId!);

    expect((await new InviteStore(env.DB).findByToken(invite.token))!.status).toBe("revoked");
    const { res, session } = await signIn(app, bindings, fake, { sub: "friend", email: "friend@gmail.com" }, {
      startPath: `/auth/google/start?invite=${invite.token}`,
    });
    expect(res.status).toBe(403);
    expect(session).toBeUndefined();
    expect(await env.DB.prepare("SELECT count(*) AS n FROM household_member WHERE user_id = ?").bind(added.userId).first()).toEqual({ n: 0 });
  });

  it("a refused last-owner removal does not revoke anything", async () => {
    await seedOwnedHousehold();
    const invite = await new HouseholdInviteRepo(env.DB, ownerCtx).create({ email: "owner2@gmail.com", role: "admin" });
    await env.DB.prepare("UPDATE invite SET email = 'owner@gmail.com' WHERE id = ?").bind(invite.id).run();
    await expect(new HouseholdMemberRepo(env.DB, ownerCtx).remove("u-owner")).rejects.toThrow(/always have an owner/);
    expect(await env.DB.prepare("SELECT revoked_at FROM invite WHERE id = ?").bind(invite.id).first()).toEqual({ revoked_at: null });
  });
});

// ---------------------------------------------------------------- finding 4

describe("[4] concurrent re-invitations leave exactly one live link", () => {
  it("join_household", async () => {
    await seedOwnedHousehold();
    const repo = () => new HouseholdInviteRepo(env.DB, ownerCtx);
    await Promise.all([
      repo().create({ email: "x@gmail.com", role: "viewer" }),
      repo().create({ email: "x@gmail.com", role: "admin" }),
      repo().create({ email: "X@gmail.com", role: "viewer" }),
    ]);
    const pending = await env.DB.prepare(
      "SELECT count(*) AS n FROM invite WHERE email = 'x@gmail.com' AND accepted_at IS NULL AND revoked_at IS NULL",
    ).first();
    expect(pending).toEqual({ n: 1 });
  });

  it("create_household", async () => {
    const store = () => new InviteStore(env.DB);
    await Promise.all([
      store().createHouseholdInvite({ email: "f@gmail.com", invitedByUserId: null }),
      store().createHouseholdInvite({ email: "f@gmail.com", householdName: "Other", invitedByUserId: null }),
    ]);
    const pending = await env.DB.prepare(
      "SELECT count(*) AS n FROM invite WHERE email = 'f@gmail.com' AND accepted_at IS NULL AND revoked_at IS NULL",
    ).first();
    expect(pending).toEqual({ n: 1 });
  });

  it("the schema refuses a second live link outright", async () => {
    await seedOwnedHousehold();
    await new HouseholdInviteRepo(env.DB, ownerCtx).create({ email: "x@gmail.com", role: "viewer" });
    const now = new Date().toISOString();
    await expect(
      env.DB.prepare(
        `INSERT INTO invite (id, email, kind, household_id, role, token_hash, expires_at, created_at)
         VALUES ('dup', 'x@gmail.com', 'join_household', 'hh-a', 'admin', 'h-dup', ?, ?)`,
      ).bind(now, now).run(),
    ).rejects.toThrow();
  });
});

// ---------------------------------------------------------------- finding 5

describe("[5] redemption is guarded by the winning claim, not a timestamp", () => {
  it("a same-millisecond losing redemption cannot restore a membership removed in between", async () => {
    await seedOwnedHousehold();
    const created = await new HouseholdInviteRepo(env.DB, ownerCtx).create({ email: "friend@gmail.com", role: "admin" });
    const store = new InviteStore(env.DB);
    const snapshotInvite = (await store.findByToken(created.token))!;
    const instant = new Date();
    const redeemer = { newUser: { email: "friend@gmail.com", authSubject: "friend-sub", displayName: "Friend" } };

    const won = await store.redeem(snapshotInvite, redeemer, "friend@gmail.com", ring, instant);
    await new HouseholdMemberRepo(env.DB, ownerCtx).remove(won.userId);

    // The loser holds the same stale snapshot and the same timestamp.
    await expect(
      store.redeem(snapshotInvite, { existing: { id: won.userId, email: "friend@gmail.com", authSubject: "friend-sub", displayName: null } }, "friend@gmail.com", ring, instant),
    ).rejects.toThrow(InviteRedemptionError);
    expect(await env.DB.prepare("SELECT count(*) AS n FROM household_member WHERE user_id = ?").bind(won.userId).first()).toEqual({ n: 0 });
  });

  it("stores a claim id only for the winning attempt", async () => {
    const store = new InviteStore(env.DB);
    const created = await store.createHouseholdInvite({ email: "f@gmail.com", invitedByUserId: null });
    const invite = (await store.findByToken(created.token))!;
    await store.redeem(invite, { newUser: { email: "f@gmail.com", authSubject: "s", displayName: null } }, "f@gmail.com", ring);
    const row = await env.DB.prepare("SELECT claim_id FROM invite WHERE id = ?").bind(created.id).first<{ claim_id: string }>();
    expect(row!.claim_id).toMatch(/^[A-Za-z0-9_-]{43}$/);
  });
});

// ---------------------------------------------------------------- finding 6

describe("[6] an admin settings save never touches the credential column", () => {
  it("an owner's key removal between an admin's read and write is not undone", async () => {
    await seedOwnedHousehold();
    await seedUser("u-admin", "admin@gmail.com");
    await seedMember("hh-a", "u-admin", "admin");
    await new HouseholdSettingsRepo(env.DB, ownerCtx, ring).updateSettings({ anthropicApiKey: "sk-ant-original" });

    // A D1 wrapper that lets the owner clear the key the moment the admin's
    // repository has read the settings row -- the exact interleaving.
    let fired = false;
    const interleaved = new Proxy(env.DB, {
      get(target, prop, receiver) {
        if (prop !== "prepare") return Reflect.get(target, prop, receiver);
        return (sql: string) => {
          const stmt = target.prepare(sql);
          if (fired || !/SELECT forward_address, sender_allowlist/.test(sql)) return stmt;
          return new Proxy(stmt, {
            get(s, p, r) {
              if (p !== "bind") return Reflect.get(s, p, r);
              return (...args: unknown[]) => {
                const bound = s.bind(...args);
                return new Proxy(bound, {
                  get(b, q, rr) {
                    if (q !== "first") return Reflect.get(b, q, rr);
                    return async () => {
                      const row = await b.first();
                      if (!fired) {
                        fired = true;
                        await new HouseholdSettingsRepo(env.DB, ownerCtx, ring).updateSettings({ anthropicApiKey: null });
                      }
                      return row;
                    };
                  },
                });
              };
            },
          });
        };
      },
    }) as D1Database;

    await new HouseholdSettingsRepo(interleaved, { householdId: "hh-a", userId: "u-admin", role: "admin" }, ring).updateSettings({
      extractionInstructions: "Prefer UTC",
    });
    expect(fired).toBe(true);
    const row = await env.DB.prepare("SELECT anthropic_api_key, extraction_instructions FROM household_settings WHERE household_id = 'hh-a'").first();
    expect(row).toEqual({ anthropic_api_key: null, extraction_instructions: "Prefer UTC" });
  });
});

// ---------------------------------------------------------------- finding 7

describe("[7] invite tokens never reach the log stream", () => {
  let info: ReturnType<typeof vi.spyOn>;
  let warn: ReturnType<typeof vi.spyOn>;
  let error: ReturnType<typeof vi.spyOn>;
  beforeEach(() => {
    info = vi.spyOn(console, "info").mockImplementation(() => {});
    warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    error = vi.spyOn(console, "error").mockImplementation(() => {});
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("redacts /invite/<token> and never logs ?invite= or the decoded token", async () => {
    await seedOwnedHousehold();
    const invite = await new HouseholdInviteRepo(env.DB, ownerCtx).create({ email: "friend@gmail.com", role: "viewer" });
    const app = oidcApp(fake);
    const bindings = oidcEnv();
    await app.request(`/invite/${invite.token}`, {}, bindings);
    await app.request(`/invite/${encodeURIComponent(invite.token)}%2F`, {}, bindings);
    await signIn(app, bindings, fake, { sub: "friend", email: "friend@gmail.com" }, {
      startPath: `/auth/google/start?invite=${invite.token}`,
    });

    const logged = [...info.mock.calls, ...warn.mock.calls, ...error.mock.calls].map((c) => c.map(String).join(" ")).join("\n");
    expect(logged).toContain("/invite/:token");
    expect(logged).not.toContain(invite.token);
    expect(logged).not.toContain(encodeURIComponent(invite.token));
  });

  it("loggablePath only rewrites the invite segment", () => {
    expect(loggablePath("/invite/abc")).toBe("/invite/:token");
    expect(loggablePath("/invite/abc/extra")).toBe("/invite/:token/extra");
    expect(loggablePath("/api/trips/t1")).toBe("/api/trips/t1");
  });
});

describe("401 bodies name the sign-in mechanism (for [8])", () => {
  it("says google when the app runs its own sign-in, access otherwise", async () => {
    const google = await oidcApp(fake).request("/api/me", {}, oidcEnv());
    expect(await google.json()).toEqual({ error: "Unauthorized", signIn: "google" });
    const access = await createApp({
      verify: async () => {
        const { AuthError } = await import("../../../src/server/auth.js");
        throw new AuthError("no");
      },
      ring,
    }).request("/api/me", {}, { DB: env.DB } as unknown as AppBindings);
    expect(await access.json()).toEqual({ error: "Unauthorized", signIn: "access" });
  });
});

// Keep the type import used.
export type _Identity = Identity;
