import { beforeEach, expect, it, vi } from "vitest";
import { env } from "cloudflare:test";
import { createApp } from "../../../src/server/index.js";
import type { AppBindings } from "../../../src/server/index.js";
import { Keyring } from "../../../src/server/crypto/envelope.js";
import { HouseholdSettingsRepo } from "../../../src/server/repos/household-settings.js";
import { handleInboundEmail } from "../../../src/server/ingest.js";

const identity = { householdId: "quota-route", userId: "user", email: "owner@example.com", role: "owner" as const };
const ring = new Keyring("test", { test: crypto.getRandomValues(new Uint8Array(32)) });
const app = createApp({ verify: async () => identity, ring });
const run = vi.fn(async () => ({ response: JSON.stringify({ bookings: [] }) }));
const bindings = { DB: env.DB, AI: { run }, INGEST_DOMAIN: "ingest.example.com",
  AI_DAILY_EXTRACTION_LIMIT: "1", AI_MONTHLY_EXTRACTION_LIMIT: "2" } as unknown as AppBindings;
const json = (body: unknown) => ({ method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
beforeEach(async () => {
  await env.DB.exec("DELETE FROM draft_booking");
  await env.DB.exec("DELETE FROM inbound_email");
  await env.DB.exec("DELETE FROM household_settings");
  await env.DB.exec("DELETE FROM ai_usage");
  await env.DB.exec("DELETE FROM household");
  run.mockClear();
  await env.DB.prepare("INSERT INTO household(id,name,created_at) VALUES(?,?,?)")
    .bind(identity.householdId, "Quota", new Date().toISOString()).run();
});
it("provisions once under concurrent requests, rotates only for owners, and invalidates the old address", async () => {
  const responses = await Promise.all(Array.from({ length: 5 }, () => app.request("/api/settings", {}, bindings)));
  const addresses = await Promise.all(responses.map(async r => (await r.json() as { forwardAddress: string }).forwardAddress));
  expect(new Set(addresses).size).toBe(1);
  expect(addresses[0]).toMatch(/^h-[a-f0-9]{32}@ingest.example.com$/);
  for (const role of ["admin", "viewer"] as const) {
    const other = createApp({ verify: async () => ({ ...identity, role }), ring });
    expect((await other.request("/api/settings/forward-address/regenerate", json({}), bindings)).status).toBe(403);
  }
  const rotated = await app.request("/api/settings/forward-address/regenerate", json({}), bindings);
  expect(rotated.status).toBe(200);
  expect((await rotated.json() as { forwardAddress: string }).forwardAddress).not.toBe(addresses[0]);
  expect(await HouseholdSettingsRepo.findHouseholdByForwardAddress(env.DB, addresses[0]!)).toBeUndefined();
});
it("does not disclose whether a proposed address is claimed, with or without INGEST_DOMAIN", async () => {
  const claimed = await new HouseholdSettingsRepo(env.DB, identity).provisionForwardAddress(bindings.INGEST_DOMAIN);
  for (const domain of [bindings.INGEST_DOMAIN, undefined]) {
    const responses = [];
    for (const forwardAddress of [claimed.forwardAddress, "unclaimed@example.com"]) {
      const other = createApp({ verify: async () => ({ ...identity, householdId: "other" }), ring });
      const result = await other.request("/api/settings", { ...json({ forwardAddress }), method: "PUT" }, { ...bindings, INGEST_DOMAIN: domain });
      responses.push({ status: result.status, body: await result.json() });
    }
    expect(responses[0]).toEqual(responses[1]);
    expect(responses[0]!.status).toBe(400);
  }
});
it("shares quota between extraction tests and file imports and reports usage", async () => {
  const first = await app.request("/api/settings/extraction-test", json({ text: "A booking" }), bindings);
  expect(first.status).toBe(200);
  const second = await app.request("/api/settings/extraction-test", json({ text: "Another booking" }), bindings);
  expect(second.status).toBe(429);
  const form = new FormData();
  form.set("file", new File(["Subject: Booking\r\n\r\nA booking"], "booking.eml"));
  const upload = await app.request("/api/imports/file", { method: "POST", body: form }, bindings);
  expect(upload.status).toBe(429);
  expect(run).toHaveBeenCalledTimes(1);
  const usage = await app.request("/api/settings/ai-usage", {}, bindings);
  expect(await usage.json()).toMatchObject({ daily: 1, monthly: 1, dailyLimit: 1, monthlyLimit: 2 });
});
it("records exhausted email ingest as failed without calling AI or forwarding tenant mail", async () => {
  await new HouseholdSettingsRepo(env.DB, identity).updateSettings({
    forwardAddress: "quota@ingest.example.com", senderAllowlist: ["sender@example.com"],
  });
  const forward = vi.fn();
  const raw = "Subject: Booking\r\n\r\nA booking";
  await handleInboundEmail({
    from: "sender@example.com", to: "quota@ingest.example.com",
    headers: new Headers({ "Authentication-Results": "mx.cloudflare.net; dmarc=pass" }),
    raw: new Blob([raw]).stream(), forward, setReject: vi.fn(),
  } as unknown as ForwardableEmailMessage, {
    DB: env.DB, ENCRYPTION_KEY: env.ENCRYPTION_KEY, AI: { run }, AI_DAILY_EXTRACTION_LIMIT: "0", FALLBACK_FORWARD_TO: "foreign@example.com",
  });
  expect(forward).not.toHaveBeenCalled();
  expect(run).not.toHaveBeenCalled();
  const row = await env.DB.prepare("SELECT status, error FROM inbound_email WHERE household_id = ?")
    .bind(identity.householdId).first<{ status: string; error: string }>();
  expect(row?.status).toBe("failed");
  expect(row?.error).toContain("limit reached");
});

it("keeps BYO Anthropic extraction available when Workers AI quota is zero", async () => {
  await new HouseholdSettingsRepo(env.DB, identity, ring).updateSettings({
    aiProvider: "anthropic", anthropicApiKey: "sk-ant-test",
  });
  const create = vi.fn(async () => ({
    content: [{ type: "text", text: JSON.stringify({ bookings: [] }) }], stop_reason: "end_turn",
  }));
  const byoApp = createApp({ verify: async () => identity, ring, anthropicClientFactory: () => ({ create }) });
  const result = await byoApp.request("/api/settings/extraction-test", json({ text: "A booking" }),
    { ...bindings, AI_DAILY_EXTRACTION_LIMIT: "0", AI_MONTHLY_EXTRACTION_LIMIT: "0" });
  expect(result.status).toBe(200);
  expect(create).toHaveBeenCalledOnce();
  expect(run).not.toHaveBeenCalled();
  const usage = await byoApp.request("/api/settings/ai-usage", {}, bindings);
  expect(await usage.json()).toMatchObject({ monthly: 0, daily: 0 });
});

it("preserves legacy addresses and has a clear no-domain regeneration error", async () => {
  const repo = new HouseholdSettingsRepo(env.DB, identity);
  await repo.updateSettings({ forwardAddress: "legacy@example.com", senderAllowlist: ["example.com"] });
  expect(await repo.provisionForwardAddress(bindings.INGEST_DOMAIN)).toMatchObject({
    forwardAddress: "legacy@example.com", senderAllowlist: ["example.com"],
  });
  const result = await app.request("/api/settings/forward-address/regenerate", json({}),
    { ...bindings, INGEST_DOMAIN: undefined });
  expect(result.status).toBe(400);
  expect((await repo.getSettings()).forwardAddress).toBe("legacy@example.com");
});

it("does not charge calendar extraction or idempotent re-extraction", async () => {
  const raw = [
    "Subject: Flight", "Content-Type: text/calendar", "",
    "BEGIN:VCALENDAR", "BEGIN:VEVENT", "SUMMARY:Flight BOI to STS",
    "DTSTART:20261205T100000Z", "DTEND:20261205T120000Z",
    "END:VEVENT", "END:VCALENDAR",
  ].join("\r\n");
  const form = new FormData();
  form.set("file", new File([raw], "calendar.eml"));
  const zero = { ...bindings, AI_DAILY_EXTRACTION_LIMIT: "0" };
  const result = await app.request("/api/imports/file", { method: "POST", body: form }, zero);
  expect(result.status).toBe(200);
  const body = await result.json() as { inboundEmailId: string; status: string };
  expect(body.status).toBe("extracted");
  const retry = await app.request(`/api/imports/${body.inboundEmailId}/reextract`, json({}), zero);
  expect(retry.status).toBe(200);
  expect(run).not.toHaveBeenCalled();
  expect(await (await app.request("/api/settings/ai-usage", {}, bindings)).json())
    .toMatchObject({ monthly: 0, daily: 0 });
});
