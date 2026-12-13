import { beforeEach, describe, expect, it } from "vitest";
import { env } from "cloudflare:test";
import { createApp } from "../../../src/server/index.js";
import type { AppBindings } from "../../../src/server/index.js";
import { HouseholdInviteRepo } from "../../../src/server/repos/invite.js";
import { MAX_CODES_PER_HOUR } from "../../../src/server/repos/email-challenge.js";
import { MAX_FAILED_LOGINS } from "../../../src/server/repos/account.js";
import { hashPassword } from "../../../src/server/local-auth/password.js";
import {
  ORIGIN,
  cookieFrom,
  countRows,
  resetAccounts,
  ring,
  seedHousehold,
  seedMember,
  seedUser,
} from "../helpers/google-oidc.js";

const PASSWORD = "correct horse battery staple";
const NEW_PASSWORD = "a different long passphrase";
const ownerCtx = { householdId: "hh-a", userId: "u-owner", role: "owner" as const };

type Sent = { to: string; subject: string; text: string; html: string };
let sent: Sent[];

beforeEach(async () => {
  await resetAccounts();
  sent = [];
});

function bindings(extra: Partial<AppBindings> = {}): AppBindings {
  return {
    DB: env.DB,
    GOOGLE_CLIENT_ID: "test-client.apps.googleusercontent.com",
    GOOGLE_CLIENT_SECRET: "test-client-secret",
    PASSWORD_BREACH_CHECK: "off",
    EMAIL_FROM: "no-reply@example.com",
    EMAIL: {
      send: async (m: { to: string; subject: string; text: string; html: string }) => {
        sent.push({ to: m.to, subject: m.subject, text: m.text, html: m.html });
        return { messageId: "m" };
      },
    },
    ...extra,
  } as unknown as AppBindings;
}

function app(breachFetch?: typeof fetch) {
  return createApp({ ring, ...(breachFetch ? { breachFetch } : {}) });
}

function post(
  path: string,
  body: unknown,
  b: AppBindings = bindings(),
  a = app(),
  headers: Record<string, string> = {},
) {
  return a.request(
    path,
    {
      method: "POST",
      headers: {
        origin: ORIGIN,
        "content-type": "application/json",
        "user-agent": "Mozilla/5.0 (X11; Linux x86_64) Firefox/140.0",
        ...headers,
      },
      body: JSON.stringify(body),
    },
    b,
  );
}

function lastCode(): string {
  const mail = sent.at(-1);
  expect(mail, "an email was sent").toBeTruthy();
  const m = /(\d{3}) (\d{3})/.exec(mail!.subject);
  expect(m, `a code in "${mail!.subject}"`).toBeTruthy();
  return `${m![1]}${m![2]}`;
}

function sessionOf(res: Response): string | undefined {
  return cookieFrom(res, "__Host-thq_session") || undefined;
}

async function me(session: string, b: AppBindings = bindings()) {
  return app().request("/api/me", { headers: { cookie: `__Host-thq_session=${session}` } }, b);
}

async function seedOwnedHousehold() {
  await seedHousehold("hh-a", "Example Household");
  await seedUser("u-owner", "owner@example.com", "owner-sub");
  await seedMember("hh-a", "u-owner", "owner");
}

async function seedPasswordUser(
  id: string,
  email: string,
  password = PASSWORD,
  householdId = "hh-a",
) {
  await seedUser(id, email);
  await env.DB.prepare("UPDATE user SET password_hash = ?, password_updated_at = ? WHERE id = ?")
    .bind(await hashPassword(password), new Date().toISOString(), id)
    .run();
  await seedMember(householdId, id, "admin");
}

async function signUpAndVerify(email: string, extra: Record<string, unknown> = {}) {
  const res = await post("/auth/password/signup", {
    name: "Jordan Example",
    email,
    password: PASSWORD,
    ...extra,
  });
  expect(res.status).toBe(200);
  return post("/auth/password/signup/verify", { email, code: lastCode() });
}

describe("POST /auth/password/signup", () => {
  it("emails a code to an invited address and creates the account, joined to the household, once the code is confirmed", async () => {
    await seedOwnedHousehold();
    await new HouseholdInviteRepo(env.DB, ownerCtx).create({
      email: "jordan@example.com",
      role: "viewer",
    });

    const res = await post("/auth/password/signup", {
      name: "Jordan Example",
      email: "Jordan@Example.com",
      password: PASSWORD,
    });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, email: "jordan@example.com" });
    expect(sent).toHaveLength(1);
    expect(sent[0]!.to).toBe("jordan@example.com");
    expect(sent[0]!.subject).toMatch(/verification code/);
    // Nothing exists until the code is confirmed; the pending password is stored hashed only.
    expect(await countRows("user")).toBe(1);
    const pending = await env.DB.prepare(
      "SELECT password_hash, code_hash FROM email_challenge",
    ).first<{ password_hash: string; code_hash: string }>();
    expect(pending!.password_hash).toMatch(/^pbkdf2-sha256\$100000\$/);
    expect(JSON.stringify(pending)).not.toContain(PASSWORD);
    expect(pending!.code_hash).toMatch(/^[0-9a-f]{64}$/);

    const verified = await post("/auth/password/signup/verify", {
      email: "jordan@example.com",
      code: lastCode(),
      next: "/trips",
    });
    expect(verified.status).toBe(200);
    expect(await verified.json()).toEqual({ ok: true, next: "/trips" });
    const session = sessionOf(verified)!;
    expect(session).toBeTruthy();
    const meRes = await me(session);
    expect(meRes.status).toBe(200);
    expect(await meRes.json()).toMatchObject({
      email: "jordan@example.com",
      householdId: "hh-a",
      role: "viewer",
      displayName: "Jordan Example",
    });
    const row = await env.DB.prepare("SELECT method, user_agent FROM session").first();
    expect(row).toEqual({ method: "password", user_agent: "Firefox on Linux" });
  });

  it("accepts the code with a space or dash in it, and only once", async () => {
    await seedOwnedHousehold();
    await new HouseholdInviteRepo(env.DB, ownerCtx).create({
      email: "jordan@example.com",
      role: "viewer",
    });
    await post("/auth/password/signup", { email: "jordan@example.com", password: PASSWORD });
    const code = lastCode();
    const first = await post("/auth/password/signup/verify", {
      email: "jordan@example.com",
      code: `${code.slice(0, 3)}-${code.slice(3)}`,
    });
    expect(first.status).toBe(200);
    const again = await post("/auth/password/signup/verify", { email: "jordan@example.com", code });
    expect(again.status).toBe(400);
    expect(sessionOf(again)).toBeUndefined();
  });

  it("answers an uninvited stranger exactly like everyone else, and tells only the mailbox that an invite is needed", async () => {
    const res = await post("/auth/password/signup", {
      email: "stranger@example.com",
      password: PASSWORD,
    });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, email: "stranger@example.com" });
    expect(sent).toHaveLength(1);
    expect(sent[0]!.subject).toBe("Travel HQ needs an invite to sign up");
    expect(sent[0]!.text).not.toMatch(/\d{3} \d{3}/);
    expect(await countRows("user")).toBe(0);

    // No password_hash stored on the rate-limit challenge row.
    const row = await env.DB.prepare(
      "SELECT password_hash FROM email_challenge WHERE email = 'stranger@example.com'",
    ).first<{ password_hash: string | null }>();
    expect(row).toEqual({ password_hash: null });

    // Resend also returns HTTP 200, stores no password_hash, and never mails a 6-digit signup_code.
    const resend = await post("/auth/password/signup/resend", {
      email: "stranger@example.com",
    });
    expect(resend.status).toBe(200);
    expect(await resend.json()).toEqual({ ok: true, email: "stranger@example.com" });
    expect(sent).toHaveLength(2);
    expect(sent[1]!.subject).toBe("Travel HQ needs an invite to sign up");
    expect(sent[1]!.text).not.toMatch(/\d{3} \d{3}/);
    const nonNullHashes = await env.DB.prepare(
      "SELECT count(*) AS n FROM email_challenge WHERE email = 'stranger@example.com' AND password_hash IS NOT NULL",
    ).first<{ n: number }>();
    expect(nonNullHashes).toEqual({ n: 0 });
  });

  it("sends distinct refusal emails for expired/revoked and email-mismatched invites on signup and resend", async () => {
    await seedOwnedHousehold();
    const repo = new HouseholdInviteRepo(env.DB, ownerCtx);
    const validInvite = await repo.create({ email: "invited@example.com", role: "viewer" });

    // Mismatched email on signup + resend
    const mismatchRes = await post("/auth/password/signup", {
      email: "other@example.com",
      password: PASSWORD,
      invite: validInvite.token,
    });
    expect(mismatchRes.status).toBe(200);
    expect(sent[0]!.subject).toBe("That Travel HQ invite was sent to a different email");
    expect(sent[0]!.text).not.toMatch(/\d{3} \d{3}/);

    const mismatchResend = await post("/auth/password/signup/resend", {
      email: "other@example.com",
    });
    expect(mismatchResend.status).toBe(200);
    expect(sent[1]!.subject).toBe("That Travel HQ invite was sent to a different email");
    expect(sent[1]!.text).not.toMatch(/\d{3} \d{3}/);

    // Valid invite on signup, then revoked before resend -> resend mails invite_invalid refusal instead of signup_code
    const okSignup = await post("/auth/password/signup", {
      email: "invited@example.com",
      password: PASSWORD,
      invite: validInvite.token,
    });
    expect(okSignup.status).toBe(200);
    expect(sent[2]!.subject).toMatch(/verification code/);

    await repo.revoke(validInvite.id);
    const revokedResend = await post("/auth/password/signup/resend", {
      email: "invited@example.com",
    });
    expect(revokedResend.status).toBe(200);
    expect(sent[3]!.subject).toBe("That Travel HQ invite link is no longer valid");
    expect(sent[3]!.text).not.toMatch(/\d{3} \d{3}/);
  });

  it("creates a household for a stranger when SIGNUP_MODE=open", async () => {
    // invite_only (the default): no code at all.
    await post("/auth/password/signup", { email: "new@example.com", password: PASSWORD });
    expect(sent[0]!.subject).toBe("Travel HQ needs an invite to sign up");

    sent = [];
    await resetAccounts();
    const b = bindings({ SIGNUP_MODE: "open" });
    await post(
      "/auth/password/signup",
      { name: "Sam Example", email: "new@example.com", password: PASSWORD },
      b,
    );
    const ok = await post(
      "/auth/password/signup/verify",
      { email: "new@example.com", code: lastCode() },
      b,
    );
    expect(ok.status).toBe(200);
    const meBody = (await (await me(sessionOf(ok)!, b)).json()) as { role: string };
    expect(meBody.role).toBe("owner");
    expect(await env.DB.prepare("SELECT name FROM household").first()).toEqual({
      name: "Sam Example's household",
    });
  });

  it("never gives an account that already has a password a second one", async () => {
    await seedOwnedHousehold();
    await seedPasswordUser("u-1", "jordan@example.com");
    const res = await post("/auth/password/signup", {
      email: "jordan@example.com",
      password: NEW_PASSWORD,
    });
    expect(res.status).toBe(200);
    expect(sent[0]!.subject).toBe("You already have a Travel HQ account");
    expect(sent[0]!.text).not.toMatch(/\d{3} \d{3}/);
    const login = await post("/auth/password/login", {
      email: "jordan@example.com",
      password: NEW_PASSWORD,
    });
    expect(login.status).toBe(401);
  });

  it("lets a Google-only account add a password by proving the mailbox", async () => {
    await seedOwnedHousehold();
    const verified = await (async () => {
      await post("/auth/password/signup", { email: "owner@example.com", password: PASSWORD });
      expect(sent[0]!.subject).toMatch(/verification code/);
      expect(sent[0]!.text).toContain("add a password to the Travel HQ account");
      return post("/auth/password/signup/verify", { email: "owner@example.com", code: lastCode() });
    })();
    expect(verified.status).toBe(200);
    const row = await env.DB.prepare(
      "SELECT auth_subject, password_hash FROM user WHERE id = 'u-owner'",
    ).first<{ auth_subject: string; password_hash: string }>();
    expect(row!.auth_subject).toBe("owner-sub");
    expect(row!.password_hash).toMatch(/^pbkdf2-sha256\$/);
    expect(
      (await post("/auth/password/login", { email: "owner@example.com", password: PASSWORD }))
        .status,
    ).toBe(200);
  });

  it("rejects short passwords, and breached ones when the breach list says so", async () => {
    const short = await post("/auth/password/signup", {
      email: "a@example.com",
      password: "short",
    });
    expect(short.status).toBe(400);
    expect(await short.json()).toMatchObject({ code: "password_too_short" });

    // SHA-1("correct horse battery staple") = ABF7A AD6438836DBE526AA231ABDE2D0EEF74D42
    const requested: string[] = [];
    const breachFetch = (async (url: string | URL | Request) => {
      requested.push(String(url));
      return new Response(
        "AD6438836DBE526AA231ABDE2D0EEF74D42:3\r\n0000000000000000000000000000000000A:0",
        { status: 200 },
      );
    }) as typeof fetch;
    const b = bindings({ PASSWORD_BREACH_CHECK: undefined });
    const breached = await post(
      "/auth/password/signup",
      { email: "a@example.com", password: PASSWORD },
      b,
      app(breachFetch),
    );
    expect(breached.status).toBe(400);
    expect(await breached.json()).toMatchObject({ code: "password_breached" });
    // Only the 5-character prefix of the SHA-1 leaves the Worker.
    expect(requested).toEqual(["https://api.pwnedpasswords.com/range/ABF7A"]);
    expect(sent).toHaveLength(0);

    const down = (async () => {
      throw new Error("network down");
    }) as typeof fetch;
    const allowed = await post(
      "/auth/password/signup",
      { email: "a@example.com", password: PASSWORD },
      b,
      app(down),
    );
    expect(allowed.status).toBe(200);
  });

  it(`limits codes to ${MAX_CODES_PER_HOUR} per address per hour, resends included`, async () => {
    await seedOwnedHousehold();
    await new HouseholdInviteRepo(env.DB, ownerCtx).create({
      email: "jordan@example.com",
      role: "viewer",
    });
    await post("/auth/password/signup", { email: "jordan@example.com", password: PASSWORD });
    for (let i = 1; i < MAX_CODES_PER_HOUR; i++) {
      expect(
        (await post("/auth/password/signup/resend", { email: "jordan@example.com" })).status,
      ).toBe(200);
    }
    expect(sent).toHaveLength(MAX_CODES_PER_HOUR);
    const limited = await post("/auth/password/signup/resend", { email: "jordan@example.com" });
    expect(limited.status).toBe(429);
    expect(sent).toHaveLength(MAX_CODES_PER_HOUR);
  });

  it("retires an older code when a new one is sent", async () => {
    await seedOwnedHousehold();
    await new HouseholdInviteRepo(env.DB, ownerCtx).create({
      email: "jordan@example.com",
      role: "viewer",
    });
    await post("/auth/password/signup", { email: "jordan@example.com", password: PASSWORD });
    const old = lastCode();
    await post("/auth/password/signup/resend", { email: "jordan@example.com" });
    const fresh = lastCode();
    if (old !== fresh) {
      expect(
        (await post("/auth/password/signup/verify", { email: "jordan@example.com", code: old }))
          .status,
      ).toBe(400);
    }
    expect(
      (await post("/auth/password/signup/verify", { email: "jordan@example.com", code: fresh }))
        .status,
    ).toBe(200);
  });

  it("locks a code after 5 wrong guesses, even the right code afterwards", async () => {
    await seedOwnedHousehold();
    await new HouseholdInviteRepo(env.DB, ownerCtx).create({
      email: "jordan@example.com",
      role: "viewer",
    });
    await post("/auth/password/signup", { email: "jordan@example.com", password: PASSWORD });
    const code = lastCode();
    const wrong = code === "000000" ? "111111" : "000000";
    const statuses: number[] = [];
    for (let i = 0; i < 5; i++) {
      statuses.push(
        (await post("/auth/password/signup/verify", { email: "jordan@example.com", code: wrong }))
          .status,
      );
    }
    expect(statuses).toEqual([400, 400, 400, 400, 429]);
    const right = await post("/auth/password/signup/verify", { email: "jordan@example.com", code });
    expect(right.status).toBe(429);
    expect(await countRows("session")).toBe(0);
  });

  it("redeems an explicit invite link, and refuses one addressed to someone else", async () => {
    await seedOwnedHousehold();
    const invite = await new HouseholdInviteRepo(env.DB, ownerCtx).create({
      email: "jordan@example.com",
      role: "admin",
    });
    // A forwarded link is worth nothing to whoever it was forwarded to.
    await post("/auth/password/signup", {
      email: "other@example.com",
      password: PASSWORD,
      invite: invite.token,
    });
    expect(sent.at(-1)!.subject).toBe("That Travel HQ invite was sent to a different email");
    expect(await countRows("user")).toBe(1);

    const right = await signUpAndVerify("jordan@example.com", { invite: invite.token });
    expect(right.status).toBe(200);
    expect(await (await me(sessionOf(right)!)).json()).toMatchObject({
      householdId: "hh-a",
      role: "admin",
    });
  });
});

describe("POST /auth/password/signup/verify", () => {
  it("creates nothing if the invite is revoked between sign-up and confirming the code", async () => {
    await seedOwnedHousehold();
    const invite = await new HouseholdInviteRepo(env.DB, ownerCtx).create({
      email: "jordan@example.com",
      role: "viewer",
    });
    await post("/auth/password/signup", {
      email: "jordan@example.com",
      password: PASSWORD,
      invite: invite.token,
    });
    const code = lastCode();
    await new HouseholdInviteRepo(env.DB, ownerCtx).revoke(invite.id);
    const res = await post("/auth/password/signup/verify", { email: "jordan@example.com", code });
    expect(res.status).toBe(403);
    expect(await res.json()).toMatchObject({ code: "invite_invalid" });
    expect(sessionOf(res)).toBeUndefined();
    expect(await countRows("user")).toBe(1);
  });
});

describe("POST /auth/password/login", () => {
  it("signs in with the right password, and gives one answer for a wrong password, an unknown email and a Google-only account", async () => {
    await seedOwnedHousehold();
    await seedPasswordUser("u-1", "jordan@example.com");

    const ok = await post("/auth/password/login", {
      email: " Jordan@example.com ",
      password: PASSWORD,
      next: "https://evil.example/",
    });
    expect(ok.status).toBe(200);
    expect(await ok.json()).toEqual({ ok: true, next: "/" });
    const setCookie = ok.headers.getSetCookie().find((c) => c.startsWith("__Host-thq_session="))!;
    expect(setCookie).toMatch(/HttpOnly/);
    expect(setCookie).toMatch(/Secure/);
    expect(setCookie).toMatch(/SameSite=Lax/);
    expect((await me(sessionOf(ok)!)).status).toBe(200);

    const bodies = [];
    for (const attempt of [
      { email: "jordan@example.com", password: "wrong password here" },
      { email: "nobody@example.com", password: PASSWORD },
      { email: "owner@example.com", password: PASSWORD },
    ]) {
      const res = await post("/auth/password/login", attempt);
      expect(res.status).toBe(401);
      expect(sessionOf(res)).toBeUndefined();
      bodies.push(await res.json());
    }
    expect(new Set(bodies.map((b) => JSON.stringify(b))).size).toBe(1);
  });

  it(`locks password sign-in after ${MAX_FAILED_LOGINS} wrong passwords, and a reset clears the lock`, async () => {
    await seedOwnedHousehold();
    await seedPasswordUser("u-1", "jordan@example.com");
    for (let i = 0; i < MAX_FAILED_LOGINS; i++) {
      expect(
        (
          await post("/auth/password/login", {
            email: "jordan@example.com",
            password: "wrong password here",
          })
        ).status,
      ).toBe(401);
    }
    const locked = await post("/auth/password/login", {
      email: "jordan@example.com",
      password: PASSWORD,
    });
    expect(locked.status).toBe(429);
    expect(await locked.json()).toMatchObject({ code: "locked" });

    await post("/auth/password/forgot", { email: "jordan@example.com" });
    const reset = await post("/auth/password/reset", {
      email: "jordan@example.com",
      code: lastCode(),
      password: NEW_PASSWORD,
    });
    expect(reset.status).toBe(200);
    expect(
      (await post("/auth/password/login", { email: "jordan@example.com", password: NEW_PASSWORD }))
        .status,
    ).toBe(200);
  });

  it("redeems an invite a signed-out member opens", async () => {
    await seedOwnedHousehold();
    await seedHousehold("hh-b", "Second Household");
    await seedPasswordUser("u-1", "jordan@example.com", PASSWORD, "hh-b");
    const invite = await new HouseholdInviteRepo(env.DB, ownerCtx).create({
      email: "jordan@example.com",
      role: "viewer",
    });
    const res = await post("/auth/password/login", {
      email: "jordan@example.com",
      password: PASSWORD,
      invite: invite.token,
    });
    expect(res.status).toBe(200);
    const member = await env.DB.prepare(
      "SELECT role FROM household_member WHERE household_id = 'hh-a' AND user_id = 'u-1'",
    ).first();
    expect(member).toEqual({ role: "viewer" });
  });
});

describe("POST /auth/password/forgot + /reset", () => {
  it("resets the password, signs out every other session, and keeps quiet about unknown addresses", async () => {
    await seedOwnedHousehold();
    await seedPasswordUser("u-1", "jordan@example.com");
    const before = sessionOf(
      await post("/auth/password/login", { email: "jordan@example.com", password: PASSWORD }),
    )!;

    const unknown = await post("/auth/password/forgot", { email: "nobody@example.com" });
    expect(unknown.status).toBe(200);
    expect(await unknown.json()).toEqual({ ok: true, email: "nobody@example.com" });
    expect(sent).toHaveLength(0);

    const res = await post("/auth/password/forgot", { email: "jordan@example.com" });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, email: "jordan@example.com" });
    expect(sent[0]!.subject).toMatch(/password reset code/);

    const badCode = await post("/auth/password/reset", {
      email: "jordan@example.com",
      code: "12345",
      password: NEW_PASSWORD,
    });
    expect(badCode.status).toBe(400);
    const reset = await post("/auth/password/reset", {
      email: "jordan@example.com",
      code: lastCode(),
      password: NEW_PASSWORD,
    });
    expect(reset.status).toBe(200);
    const after = sessionOf(reset)!;

    expect((await me(before)).status).toBe(401);
    expect((await me(after)).status).toBe(200);
    expect(
      (await post("/auth/password/login", { email: "jordan@example.com", password: PASSWORD }))
        .status,
    ).toBe(401);
  });

  it("redeems a valid household invite during password reset and activates the invited household", async () => {
    await seedOwnedHousehold();
    await seedHousehold("hh-b", "Second Household");
    await seedPasswordUser("u-1", "jordan@example.com", PASSWORD, "hh-b");
    const before = sessionOf(
      await post("/auth/password/login", { email: "jordan@example.com", password: PASSWORD }),
    )!;
    const invite = await new HouseholdInviteRepo(env.DB, ownerCtx).create({
      email: "jordan@example.com",
      role: "viewer",
    });

    await post("/auth/password/forgot", { email: "jordan@example.com" });
    const reset = await post("/auth/password/reset", {
      email: "jordan@example.com",
      code: lastCode(),
      password: NEW_PASSWORD,
      invite: invite.token,
    });
    expect(reset.status).toBe(200);
    const after = sessionOf(reset)!;
    expect(after).toBeTruthy();

    // Prior session was revoked.
    expect((await me(before)).status).toBe(401);

    // New session has activeHouseholdId set to the invited household (hh-a) and membership was created.
    const meRes = await me(after);
    expect(meRes.status).toBe(200);
    expect(await meRes.json()).toMatchObject({
      email: "jordan@example.com",
      householdId: "hh-a",
      role: "viewer",
    });
  });

  it("returns 403 with matching refusal code when password reset is given an invalid or mismatched invite", async () => {
    await seedOwnedHousehold();
    await seedHousehold("hh-b", "Second Household");
    await seedPasswordUser("u-1", "jordan@example.com", PASSWORD, "hh-b");
    const repo = new HouseholdInviteRepo(env.DB, ownerCtx);
    const otherInvite = await repo.create({ email: "someone-else@example.com", role: "viewer" });

    // Mismatched email invite
    await post("/auth/password/forgot", { email: "jordan@example.com" });
    const mismatch = await post("/auth/password/reset", {
      email: "jordan@example.com",
      code: lastCode(),
      password: NEW_PASSWORD,
      invite: otherInvite.token,
    });
    expect(mismatch.status).toBe(403);
    expect(await mismatch.json()).toMatchObject({
      code: "email_mismatch",
      error: expect.stringMatching(/different email address/i),
    });

    // Invalid / revoked invite
    const revokedInvite = await repo.create({ email: "jordan@example.com", role: "viewer" });
    await repo.revoke(revokedInvite.id);
    await post("/auth/password/forgot", { email: "jordan@example.com" });
    const invalid = await post("/auth/password/reset", {
      email: "jordan@example.com",
      code: lastCode(),
      password: NEW_PASSWORD,
      invite: revokedInvite.token,
    });
    expect(invalid.status).toBe(403);
    expect(await invalid.json()).toMatchObject({
      code: "invite_invalid",
      error: expect.stringMatching(/expired, been revoked, or already been used/i),
    });
  });
});

describe("local sign-in hardening", () => {
  it("refuses cross-origin and non-JSON requests, and is absent when PASSWORD_SIGN_IN=off", async () => {
    const cross = await post(
      "/auth/password/login",
      { email: "a@example.com", password: PASSWORD },
      bindings(),
      app(),
      { origin: "https://evil.example" },
    );
    expect(cross.status).toBe(403);

    const form = await app().request(
      "/auth/password/login",
      {
        method: "POST",
        headers: { origin: ORIGIN, "content-type": "application/x-www-form-urlencoded" },
        body: "email=a&password=b",
      },
      bindings(),
    );
    expect(form.status).toBe(415);

    const off = bindings({ PASSWORD_SIGN_IN: "off" });
    for (const path of [
      "/auth/password/signup",
      "/auth/password/login",
      "/auth/password/forgot",
      "/auth/password/reset",
      "/auth/password/signup/verify",
    ]) {
      expect((await post(path, {}, off)).status, path).toBe(404);
    }
  });

  it("works without Google when PASSWORD_SIGN_IN=on, and the 401 says which methods exist", async () => {
    await seedOwnedHousehold();
    await seedPasswordUser("u-1", "jordan@example.com");
    const noGoogle = bindings({
      GOOGLE_CLIENT_ID: undefined,
      GOOGLE_CLIENT_SECRET: undefined,
      PASSWORD_SIGN_IN: "on",
    });

    const anon = await app().request("/api/me", {}, noGoogle);
    expect(anon.status).toBe(401);
    expect(await anon.json()).toMatchObject({ signInMethods: { google: false, password: true } });
    expect((await app().request("/auth/google/start", {}, noGoogle)).status).toBe(404);

    const ok = await post(
      "/auth/password/login",
      { email: "jordan@example.com", password: PASSWORD },
      noGoogle,
    );
    expect(ok.status).toBe(200);
    expect((await me(sessionOf(ok)!, noGoogle)).status).toBe(200);

    expect(await (await app().request("/auth/methods", {}, noGoogle)).json()).toEqual({
      google: false,
      password: true,
      emailCode: true,
      passkey: true,
      signupMode: "invite_only",
    });
    expect(
      await (await app().request("/auth/methods", {}, bindings({ SIGNUP_MODE: "open" }))).json(),
    ).toEqual({
      google: true,
      password: true,
      emailCode: true,
      passkey: true,
      signupMode: "open",
    });
    const both = await app().request("/api/me", {}, bindings());
    expect(await both.json()).toMatchObject({
      signIn: "google",
      signInMethods: { google: true, password: true },
    });
  });
});

describe("/api/account sign-in methods", () => {
  async function signedIn(email = "jordan@example.com") {
    const res = await post("/auth/password/login", { email, password: PASSWORD });
    expect(res.status).toBe(200);
    return sessionOf(res)!;
  }

  function account(method: string, path: string, session: string, body?: unknown) {
    return app().request(
      `/api/account${path}`,
      {
        method,
        headers: {
          cookie: `__Host-thq_session=${session}`,
          origin: ORIGIN,
          ...(body !== undefined ? { "content-type": "application/json" } : {}),
        },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      },
      bindings(),
    );
  }

  it("lists methods and devices, and changing the password needs the current one and signs out other devices", async () => {
    await seedOwnedHousehold();
    await seedPasswordUser("u-1", "jordan@example.com");
    const other = await signedIn();
    const current = await signedIn();

    const methods = await account("GET", "/sign-in-methods", current);
    expect(methods.status).toBe(200);
    const body = (await methods.json()) as {
      google: unknown;
      password: { set: boolean };
      sessions: Array<{ current: boolean; device: string }>;
    };
    expect(body.google).toEqual({ available: true, linked: false });
    expect(body.password.set).toBe(true);
    expect(body.sessions).toHaveLength(2);
    expect(body.sessions.filter((s) => s.current)).toHaveLength(1);
    expect(body.sessions[0]!.device).toBe("Firefox on Linux");

    const wrong = await account("PUT", "/password", current, {
      currentPassword: "not my password",
      newPassword: NEW_PASSWORD,
    });
    expect(wrong.status).toBe(400);
    expect(await wrong.json()).toMatchObject({ code: "wrong_current_password" });

    const changed = await account("PUT", "/password", current, {
      currentPassword: PASSWORD,
      newPassword: NEW_PASSWORD,
    });
    expect(changed.status).toBe(204);
    expect((await me(current)).status).toBe(200);
    expect((await me(other)).status).toBe(401);
  });

  it("will not remove the only way in, and revokes only the caller's own sessions", async () => {
    await seedOwnedHousehold();
    await seedPasswordUser("u-1", "jordan@example.com");
    await env.DB.prepare("UPDATE user SET password_hash = ? WHERE id = 'u-owner'")
      .bind(await hashPassword(PASSWORD))
      .run();
    const mine = await signedIn();
    const owners = await signedIn("owner@example.com");

    const remove = await account("DELETE", "/password", mine);
    expect(remove.status).toBe(409);

    const ownerSessionId = (await env.DB.prepare(
      "SELECT id FROM session WHERE user_id = 'u-owner'",
    ).first<{ id: string }>())!.id;
    expect((await account("DELETE", `/sessions/${ownerSessionId}`, mine)).status).toBe(404);
    expect((await me(owners)).status).toBe(200);

    // The owner has Google linked, so they may drop the password.
    expect((await account("DELETE", "/password", owners)).status).toBe(204);
    expect(
      (await post("/auth/password/login", { email: "owner@example.com", password: PASSWORD }))
        .status,
    ).toBe(401);
  });

  it("gates emailCode on outbound email config and returns 503 before account lookup when unconfigured", async () => {
    await seedOwnedHousehold();
    await seedPasswordUser("u-1", "jordan@example.com");
    const session = await signedIn();

    const noMail = bindings({ EMAIL: undefined });
    expect(await (await app().request("/auth/methods", {}, noMail)).json()).toEqual({
      google: true,
      password: true,
      emailCode: false,
      passkey: true,
      signupMode: "invite_only",
    });

    const noSender = bindings({ EMAIL_FROM: undefined, INGEST_DOMAIN: undefined });
    expect(await (await app().request("/auth/methods", {}, noSender)).json()).toEqual({
      google: true,
      password: true,
      emailCode: false,
      passkey: true,
      signupMode: "invite_only",
    });

    const acctMethods = await app().request(
      "/api/account/sign-in-methods",
      { headers: { cookie: `__Host-thq_session=${session}` } },
      noMail,
    );
    expect(acctMethods.status).toBe(200);
    expect(await acctMethods.json()).toMatchObject({ emailCode: { available: false } });

    for (const [path, body] of [
      ["/auth/password/signup", { email: "jordan@example.com", password: PASSWORD }],
      ["/auth/password/signup/resend", { email: "jordan@example.com" }],
      ["/auth/password/forgot", { email: "jordan@example.com" }],
      ["/auth/password/forgot", { email: "nobody@example.com" }],
      ["/auth/email/start", { email: "jordan@example.com" }],
    ] as const) {
      const res = await post(path, body, noMail);
      expect(res.status, path).toBe(503);
      expect(await res.json(), path).toMatchObject({ code: "email_unavailable" });
    }
    expect(await countRows("email_challenge")).toBe(0);
  });

  it("returns 503 with neutral recovery copy when outbound auth email delivery fails", async () => {
    await seedOwnedHousehold();
    await seedPasswordUser("u-1", "jordan@example.com");
    const failing = bindings({
      EMAIL: {
        send: async () => {
          const err = new Error("verified destination required") as Error & { code: string };
          err.code = "E_RECIPIENT_PLAN_RESTRICTED";
          throw err;
        },
      },
    });

    const signupRes = await post(
      "/auth/password/signup",
      { email: "stranger@example.com", password: PASSWORD },
      failing,
    );
    expect(signupRes.status).toBe(503);
    const signupBody = (await signupRes.json()) as { error: string; code: string };
    expect(signupBody.code).toBe("email_delivery_failed");
    expect(signupBody.error).not.toContain("E_RECIPIENT_PLAN_RESTRICTED");

    const forgotRes = await post("/auth/password/forgot", { email: "jordan@example.com" }, failing);
    expect(forgotRes.status).toBe(503);
    expect(await forgotRes.json()).toMatchObject({ code: "email_delivery_failed" });
  });
});
