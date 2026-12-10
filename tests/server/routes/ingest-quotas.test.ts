import { beforeEach, expect, it, vi } from "vitest";
import { env } from "cloudflare:test";
import { createApp } from "../../../src/server/index.js";
import type { AppBindings } from "../../../src/server/index.js";
import { Keyring } from "../../../src/server/crypto/envelope.js";
import {
  HouseholdSettingsRepo,
  MAX_FORWARD_ADDRESS_ROTATIONS_PER_DAY,
} from "../../../src/server/repos/household-settings.js";
import { AccountStore } from "../../../src/server/repos/account.js";
import { InviteStore } from "../../../src/server/repos/invite.js";
import { signInWithGoogle } from "../../../src/server/oidc/sign-in.js";
import { sha256Hex } from "../../../src/server/oidc/tokens.js";
import { handleInboundEmail } from "../../../src/server/ingest.js";

const MEMORABLE_ADDR = /^[a-z]+-[a-z]+-[a-z]+-[0-9a-hjkmnpqrstvwxyz]{5}@ingest\.example\.com$/;

const identity = {
  householdId: "quota-route",
  userId: "user",
  email: "owner@example.com",
  role: "owner" as const,
};
const ring = new Keyring("test", { test: crypto.getRandomValues(new Uint8Array(32)) });
const app = createApp({ verify: async () => identity, ring });
const run = vi.fn(async () => ({ response: JSON.stringify({ bookings: [] }) }));
const bindings = {
  DB: env.DB,
  AI: { run },
  INGEST_DOMAIN: "ingest.example.com",
  AI_DAILY_EXTRACTION_LIMIT: "1",
  AI_MONTHLY_EXTRACTION_LIMIT: "2",
} as unknown as AppBindings;
const json = (body: unknown) => ({
  method: "POST",
  headers: { "content-type": "application/json" },
  body: JSON.stringify(body),
});
beforeEach(async () => {
  await env.DB.exec("DELETE FROM forward_address_rotation");
  await env.DB.exec("DELETE FROM retired_forward_address");
  await env.DB.exec("DELETE FROM draft_booking");
  await env.DB.exec("DELETE FROM inbound_email");
  await env.DB.exec("DELETE FROM household_settings");
  await env.DB.exec("DELETE FROM ai_usage");
  await env.DB.exec("DELETE FROM invite");
  await env.DB.exec("DELETE FROM household_key");
  await env.DB.exec("DELETE FROM person");
  await env.DB.exec("DELETE FROM household_member");
  await env.DB.exec("DELETE FROM household");
  await env.DB.exec("DELETE FROM user");
  run.mockClear();
  await env.DB.prepare("INSERT INTO household(id,name,created_at) VALUES(?,?,?)")
    .bind(identity.householdId, "Quota", new Date().toISOString())
    .run();
});
it("provisions once under concurrent requests, rotates only for owners, and invalidates the old address", async () => {
  const responses = await Promise.all(
    Array.from({ length: 5 }, () => app.request("/api/settings", {}, bindings)),
  );
  const addresses = await Promise.all(
    responses.map(async (r) => ((await r.json()) as { forwardAddress: string }).forwardAddress),
  );
  expect(new Set(addresses).size).toBe(1);
  expect(addresses[0]).toMatch(MEMORABLE_ADDR);
  for (const role of ["admin", "viewer"] as const) {
    const other = createApp({ verify: async () => ({ ...identity, role }), ring });
    expect(
      (await other.request("/api/settings/forward-address/regenerate", json({}), bindings)).status,
    ).toBe(403);
  }
  const rotated = await app.request("/api/settings/forward-address/regenerate", json({}), bindings);
  expect(rotated.status).toBe(200);
  expect(((await rotated.json()) as { forwardAddress: string }).forwardAddress).not.toBe(
    addresses[0],
  );
  expect(
    await HouseholdSettingsRepo.findHouseholdByForwardAddress(env.DB, addresses[0]!),
  ).toBeUndefined();
});
it("does not disclose whether a proposed address is claimed, with or without INGEST_DOMAIN", async () => {
  const claimed = await new HouseholdSettingsRepo(env.DB, identity).provisionForwardAddress(
    bindings.INGEST_DOMAIN,
  );
  for (const domain of [bindings.INGEST_DOMAIN, undefined]) {
    const responses = [];
    for (const forwardAddress of [claimed.forwardAddress, "unclaimed@example.com"]) {
      const other = createApp({
        verify: async () => ({ ...identity, householdId: "other" }),
        ring,
      });
      const result = await other.request(
        "/api/settings",
        { ...json({ forwardAddress }), method: "PUT" },
        { ...bindings, INGEST_DOMAIN: domain },
      );
      responses.push({ status: result.status, body: await result.json() });
    }
    expect(responses[0]).toEqual(responses[1]);
    expect(responses[0]!.status).toBe(400);
  }
});
it("shares quota between extraction tests and file imports and reports usage", async () => {
  const first = await app.request(
    "/api/settings/extraction-test",
    json({ text: "A booking" }),
    bindings,
  );
  expect(first.status).toBe(200);
  const second = await app.request(
    "/api/settings/extraction-test",
    json({ text: "Another booking" }),
    bindings,
  );
  expect(second.status).toBe(429);
  const form = new FormData();
  form.set("file", new File(["Subject: Booking\r\n\r\nA booking"], "booking.eml"));
  const upload = await app.request("/api/imports/file", { method: "POST", body: form }, bindings);
  expect(upload.status).toBe(429);
  expect(run).toHaveBeenCalledTimes(1);
  const usage = await app.request("/api/settings/ai-usage", {}, bindings);
  expect(await usage.json()).toMatchObject({
    daily: 1,
    monthly: 1,
    dailyLimit: 1,
    monthlyLimit: 2,
  });
});
it("records exhausted email ingest as failed without calling AI or forwarding tenant mail", async () => {
  await new HouseholdSettingsRepo(env.DB, identity).updateSettings({
    forwardAddress: "quota@ingest.example.com",
    senderAllowlist: ["sender@example.com"],
  });
  const forward = vi.fn();
  const raw = "Subject: Booking\r\n\r\nA booking";
  await handleInboundEmail(
    {
      from: "sender@example.com",
      to: "quota@ingest.example.com",
      headers: new Headers({ "Authentication-Results": "mx.cloudflare.net; dmarc=pass" }),
      raw: new Blob([raw]).stream(),
      forward,
      setReject: vi.fn(),
    } as unknown as ForwardableEmailMessage,
    {
      DB: env.DB,
      ENCRYPTION_KEY: env.ENCRYPTION_KEY,
      AI: { run },
      AI_DAILY_EXTRACTION_LIMIT: "0",
      FALLBACK_FORWARD_TO: "foreign@example.com",
    },
  );
  expect(forward).not.toHaveBeenCalled();
  expect(run).not.toHaveBeenCalled();
  const row = await env.DB.prepare("SELECT status, error FROM inbound_email WHERE household_id = ?")
    .bind(identity.householdId)
    .first<{ status: string; error: string }>();
  expect(row?.status).toBe("failed");
  expect(row?.error).toContain("limit reached");
});

it("keeps BYO Anthropic extraction available when Workers AI quota is zero", async () => {
  await new HouseholdSettingsRepo(env.DB, identity, ring).updateSettings({
    aiProvider: "anthropic",
    anthropicApiKey: "sk-ant-test",
  });
  const create = vi.fn(async () => ({
    content: [{ type: "text", text: JSON.stringify({ bookings: [] }) }],
    stop_reason: "end_turn",
  }));
  const byoApp = createApp({
    verify: async () => identity,
    ring,
    anthropicClientFactory: () => ({ create }),
  });
  const result = await byoApp.request(
    "/api/settings/extraction-test",
    json({ text: "A booking" }),
    { ...bindings, AI_DAILY_EXTRACTION_LIMIT: "0", AI_MONTHLY_EXTRACTION_LIMIT: "0" },
  );
  expect(result.status).toBe(200);
  expect(create).toHaveBeenCalledOnce();
  expect(run).not.toHaveBeenCalled();
  const usage = await byoApp.request("/api/settings/ai-usage", {}, bindings);
  expect(await usage.json()).toMatchObject({ monthly: 0, daily: 0 });
});

it("preserves legacy addresses and has a clear no-domain regeneration error", async () => {
  const repo = new HouseholdSettingsRepo(env.DB, identity);
  await repo.updateSettings({
    forwardAddress: "legacy@example.com",
    senderAllowlist: ["example.com"],
  });
  expect(await repo.provisionForwardAddress(bindings.INGEST_DOMAIN)).toMatchObject({
    forwardAddress: "legacy@example.com",
    senderAllowlist: ["example.com"],
  });
  const result = await app.request("/api/settings/forward-address/regenerate", json({}), {
    ...bindings,
    INGEST_DOMAIN: undefined,
  });
  expect(result.status).toBe(400);
  expect((await repo.getSettings()).forwardAddress).toBe("legacy@example.com");
});

it("does not charge calendar extraction or idempotent re-extraction", async () => {
  const raw = [
    "Subject: Flight",
    "Content-Type: text/calendar",
    "",
    "BEGIN:VCALENDAR",
    "BEGIN:VEVENT",
    "SUMMARY:Flight BOI to STS",
    "DTSTART:20261205T100000Z",
    "DTEND:20261205T120000Z",
    "END:VEVENT",
    "END:VCALENDAR",
  ].join("\r\n");
  const form = new FormData();
  form.set("file", new File([raw], "calendar.eml"));
  const zero = { ...bindings, AI_DAILY_EXTRACTION_LIMIT: "0" };
  const result = await app.request("/api/imports/file", { method: "POST", body: form }, zero);
  expect(result.status).toBe(200);
  const body = (await result.json()) as { inboundEmailId: string; status: string };
  expect(body.status).toBe("extracted");
  const retry = await app.request(`/api/imports/${body.inboundEmailId}/reextract`, json({}), zero);
  expect(retry.status).toBe(200);
  expect(run).not.toHaveBeenCalled();
  expect(await (await app.request("/api/settings/ai-usage", {}, bindings)).json()).toMatchObject({
    monthly: 0,
    daily: 0,
  });
});

it("never forwards retired addresses, even after the ingest domain changes or is unset", async () => {
  const repo = new HouseholdSettingsRepo(env.DB, identity);
  // Rotate a legacy recipient outside the managed domain to exercise the
  // tombstone independently of the domain-wide forwarding prohibition.
  const retired = "legacy-private@example.org";
  await repo.updateSettings({ forwardAddress: retired });
  await repo.provisionForwardAddress(bindings.INGEST_DOMAIN, true);
  expect(await HouseholdSettingsRepo.isRetiredForwardAddress(env.DB, retired)).toBe(true);
  for (const domain of [bindings.INGEST_DOMAIN, undefined, "new.example.com"]) {
    const forward = vi.fn();
    await handleInboundEmail(
      {
        to: retired.toUpperCase(),
        from: "sender@example.com",
        headers: new Headers(),
        raw: new Blob(["Private booking"]).stream(),
        forward,
      } as unknown as ForwardableEmailMessage,
      {
        DB: env.DB,
        INGEST_DOMAIN: domain,
        FALLBACK_FORWARD_TO: "foreign@example.com",
      },
    );
    expect(forward).not.toHaveBeenCalled();
  }
  expect(await env.DB.prepare("SELECT COUNT(*) n FROM inbound_email").first()).toEqual({ n: 0 });
});

it("never forwards unissued managed-domain recipients but retains fallback for other domains", async () => {
  for (const [to, expected] of [
    ["Unissued@INGEST.EXAMPLE.COM", 0],
    ["unknown@example.org", 1],
  ] as const) {
    const forward = vi.fn();
    await handleInboundEmail(
      {
        to,
        from: "sender@example.com",
        headers: new Headers(),
        raw: new Blob(["Private booking"]).stream(),
        forward,
      } as unknown as ForwardableEmailMessage,
      {
        DB: env.DB,
        INGEST_DOMAIN: " Ingest.Example.Com ",
        FALLBACK_FORWARD_TO: "foreign@example.com",
      },
    );
    expect(forward).toHaveBeenCalledTimes(expected);
  }
});

it("retains every address under concurrent rotations", async () => {
  const repo = new HouseholdSettingsRepo(env.DB, identity);
  const original = await repo.provisionForwardAddress(bindings.INGEST_DOMAIN);
  await Promise.all(
    Array.from({ length: 5 }, () => repo.provisionForwardAddress(bindings.INGEST_DOMAIN, true)),
  );
  const retired = await env.DB.prepare("SELECT forward_address FROM retired_forward_address").all<{
    forward_address: string;
  }>();
  expect(retired.results).toHaveLength(5);
  expect(retired.results.map((row) => row.forward_address)).toContain(original.forwardAddress);
  expect(retired.results.map((row) => row.forward_address)).not.toContain(
    (await repo.getSettings()).forwardAddress,
  );
});

it("rolls back rotation if recording the retired address fails", async () => {
  const repo = new HouseholdSettingsRepo(env.DB, identity);
  const original = await repo.provisionForwardAddress(bindings.INGEST_DOMAIN);
  await env.DB.prepare(`CREATE TRIGGER fail_retirement BEFORE INSERT ON retired_forward_address
    BEGIN SELECT RAISE(ABORT, 'injected retirement failure'); END`).run();
  try {
    await expect(repo.provisionForwardAddress(bindings.INGEST_DOMAIN, true)).rejects.toThrow();
    expect((await repo.getSettings()).forwardAddress).toBe(original.forwardAddress);
    expect(
      await HouseholdSettingsRepo.isRetiredForwardAddress(env.DB, original.forwardAddress!),
    ).toBe(false);
  } finally {
    await env.DB.prepare("DROP TRIGGER fail_retirement").run();
  }
});

it("rejects CSRF-compatible form posts without changing the forward address", async () => {
  const repo = new HouseholdSettingsRepo(env.DB, identity);
  const original = await repo.provisionForwardAddress(bindings.INGEST_DOMAIN);
  for (const contentType of [
    "application/x-www-form-urlencoded",
    "text/plain",
    "multipart/form-data",
  ]) {
    const response = await app.request(
      "/api/settings/forward-address/regenerate",
      {
        method: "POST",
        headers: { "content-type": contentType },
        body: "rotate=true",
      },
      bindings,
    );
    expect(response.status).toBe(415);
    expect((await repo.getSettings()).forwardAddress).toBe(original.forwardAddress);
  }
  const missingType = await app.request(
    "/api/settings/forward-address/regenerate",
    { method: "POST" },
    bindings,
  );
  expect(missingType.status).toBe(415);
  expect((await repo.getSettings()).forwardAddress).toBe(original.forwardAddress);
  expect(await env.DB.prepare("SELECT COUNT(*) n FROM retired_forward_address").first()).toEqual({
    n: 0,
  });
});

it("does not forward when rotation happens during recipient resolution", async () => {
  const repo = new HouseholdSettingsRepo(env.DB, identity);
  const retired = "racing-private@example.org";
  await repo.updateSettings({ forwardAddress: retired });
  const lookup = HouseholdSettingsRepo.findHouseholdByForwardAddress;
  const spy = vi
    .spyOn(HouseholdSettingsRepo, "findHouseholdByForwardAddress")
    .mockImplementationOnce(async (db, to) => {
      await repo.provisionForwardAddress(bindings.INGEST_DOMAIN, true);
      return lookup(db, to);
    });
  const forward = vi.fn();
  try {
    await handleInboundEmail(
      {
        to: retired,
        from: "sender@example.com",
        headers: new Headers(),
        raw: new Blob(["Private booking"]).stream(),
        forward,
      } as unknown as ForwardableEmailMessage,
      {
        DB: env.DB,
        FALLBACK_FORWARD_TO: "foreign@example.com",
      },
    );
    expect(forward).not.toHaveBeenCalled();
  } finally {
    spy.mockRestore();
  }
});

it("rate-limits forward address regeneration to 5 per household per UTC day with 429", async () => {
  const repo = new HouseholdSettingsRepo(env.DB, identity);
  await repo.provisionForwardAddress(bindings.INGEST_DOMAIN);

  for (let i = 0; i < MAX_FORWARD_ADDRESS_ROTATIONS_PER_DAY; i++) {
    const res = await app.request("/api/settings/forward-address/regenerate", json({}), bindings);
    expect(res.status).toBe(200);
  }
  const beforeLimit = (await repo.getSettings()).forwardAddress;
  const blocked = await app.request("/api/settings/forward-address/regenerate", json({}), bindings);
  expect(blocked.status).toBe(429);
  expect((await repo.getSettings()).forwardAddress).toBe(beforeLimit);

  // A different household has its own independent daily budget.
  await env.DB.prepare("INSERT INTO household(id,name,created_at) VALUES(?,?,?)")
    .bind("other-hh", "Other", new Date().toISOString())
    .run();
  const otherApp = createApp({
    verify: async () => ({ ...identity, householdId: "other-hh" }),
    ring,
  });
  const otherRes = await otherApp.request(
    "/api/settings/forward-address/regenerate",
    json({}),
    bindings,
  );
  expect(otherRes.status).toBe(200);
});

it("auto-seeds owner email into sender_allowlist and provisions a memorable ingest address on household creation", async () => {
  // 1. Open signup via Google OIDC
  const openRes = await signInWithGoogle({
    db: env.DB,
    ring,
    env: { SIGNUP_MODE: "open", INGEST_DOMAIN: "ingest.example.com" },
    google: {
      sub: "g-open-1",
      email: "Alice.Smith@example.com",
      name: "Alice",
      emailAuthoritative: true,
    },
  });
  expect(openRes.ok).toBe(true);
  if (!openRes.ok || !openRes.activeHouseholdId) throw new Error("expected household");
  const openSettings = await new HouseholdSettingsRepo(env.DB, {
    householdId: openRes.activeHouseholdId,
    userId: openRes.userId,
    role: "owner",
  }).getSettings();
  expect(openSettings.forwardAddress).toMatch(MEMORABLE_ADDR);
  expect(openSettings.senderAllowlist).toEqual(["alice.smith@example.com"]);

  // 2. Invite-based create_household redemption
  const inv = await new InviteStore(env.DB).createHouseholdInvite({
    email: "Bob.Jones@example.com",
    householdName: "Jones Family",
    invitedByUserId: openRes.userId,
  });
  const inviteRes = await signInWithGoogle({
    db: env.DB,
    ring,
    env: { SIGNUP_MODE: "invite_only", INGEST_DOMAIN: "ingest.example.com" },
    google: {
      sub: "g-inv-1",
      email: "bob.jones@example.com",
      name: "Bob",
      emailAuthoritative: true,
    },
    inviteTokenHash: await sha256Hex(inv.token),
  });
  expect(inviteRes.ok).toBe(true);
  if (!inviteRes.ok || !inviteRes.activeHouseholdId) throw new Error("expected invited household");
  const inviteSettings = await new HouseholdSettingsRepo(env.DB, {
    householdId: inviteRes.activeHouseholdId,
    userId: inviteRes.userId,
    role: "owner",
  }).getSettings();
  expect(inviteSettings.forwardAddress).toMatch(MEMORABLE_ADDR);
  expect(inviteSettings.senderAllowlist).toEqual(["bob.jones@example.com"]);
  expect(inviteSettings.forwardAddress).not.toBe(openSettings.forwardAddress);

  // 3. AccountStore.createHousehold directly (POST /api/households path)
  const direct = await new AccountStore(env.DB).createHousehold(
    { existingUserId: openRes.userId },
    "Second Crew",
    ring,
    new Date(),
    "ingest.example.com",
  );
  const directSettings = await new HouseholdSettingsRepo(env.DB, {
    householdId: direct.householdId,
    userId: openRes.userId,
    role: "owner",
  }).getSettings();
  expect(directSettings.forwardAddress).toMatch(MEMORABLE_ADDR);
  expect(directSettings.senderAllowlist).toEqual(["alice.smith@example.com"]);
});
