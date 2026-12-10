import { beforeEach, describe, expect, it, vi } from "vitest";
import { env } from "cloudflare:test";
import { AiQuotaError, AiUsageRepo } from "../../../src/server/repos/ai-usage.js";
import { ForbiddenError } from "../../../src/server/repos/base.js";

const ctx = { householdId: "quota-a", userId: "u1", role: "owner" as const };
const limits = { AI_DAILY_EXTRACTION_LIMIT: "2", AI_MONTHLY_EXTRACTION_LIMIT: "3" };
const day = new Date("2026-12-01T23:59:59Z");
beforeEach(async () => {
  await env.DB.exec("DELETE FROM draft_booking");
  await env.DB.exec("DELETE FROM inbound_email");
  await env.DB.exec("DELETE FROM household_settings");
  await env.DB.exec("DELETE FROM ai_usage");
  await env.DB.exec("DELETE FROM household");
  for (const id of ["quota-a", "quota-b"]) {
    await env.DB.prepare("INSERT INTO household(id, name, created_at) VALUES (?, ?, ?)")
      .bind(id, id, day.toISOString())
      .run();
  }
});
describe("AiUsageRepo", () => {
  it("atomically caps concurrent reservations and isolates households", async () => {
    const repo = new AiUsageRepo(env.DB, ctx);
    const results = await Promise.allSettled(
      Array.from({ length: 10 }, () => repo.reserve(limits, day)),
    );
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(2);
    expect(
      results.filter((r) => r.status === "rejected").every((r) => r.reason instanceof AiQuotaError),
    ).toBe(true);
    expect(await repo.usage(limits, day)).toMatchObject({ monthly: 2, daily: 2 });
    const other = new AiUsageRepo(env.DB, { ...ctx, householdId: "quota-b" });
    expect(await other.usage(limits, day)).toMatchObject({ monthly: 0, daily: 0 });
    await other.reserve(limits, day);
  });
  it("resets daily and monthly windows in UTC without resetting the other counter", async () => {
    const repo = new AiUsageRepo(env.DB, ctx);
    await repo.reserve(limits, day);
    await repo.reserve(limits, day);
    const tomorrow = new Date("2026-12-02T00:00:00Z");
    await repo.reserve(limits, tomorrow);
    await expect(repo.reserve(limits, tomorrow)).rejects.toThrow(AiQuotaError);
    expect(await repo.usage(limits, tomorrow)).toMatchObject({ daily: 1, monthly: 3 });
    const january = new Date("2027-01-01T00:00:00Z");
    await repo.reserve(limits, january);
    expect(await repo.usage(limits, january)).toMatchObject({ daily: 1, monthly: 1 });
  });
  it("supports zero caps, rejects invalid config and denies viewers", async () => {
    const repo = new AiUsageRepo(env.DB, ctx);
    await expect(repo.reserve({ AI_DAILY_EXTRACTION_LIMIT: "0" })).rejects.toThrow(AiQuotaError);
    await expect(repo.reserve({ AI_MONTHLY_EXTRACTION_LIMIT: "-1" })).rejects.toThrow("Invalid");
    await expect(new AiUsageRepo(env.DB, { ...ctx, role: "viewer" }).reserve({})).rejects.toThrow(
      ForbiddenError,
    );
  });
  it("counts failed attempts and bypasses limits only for BYO provider calls", async () => {
    const repo = new AiUsageRepo(env.DB, ctx);
    const extract = vi.fn(async () => {
      throw new Error("provider failure");
    });
    const prompt = { system: "", user: "" };
    await expect(repo.limit({ name: "workers-ai", extract }, {})!.extract(prompt)).rejects.toThrow(
      "provider failure",
    );
    expect((await repo.usage({})).monthly).toBe(1);
    const byo = { name: "anthropic" as const, extract: vi.fn(async () => []) };
    await repo.limit(byo, { AI_MONTHLY_EXTRACTION_LIMIT: "0" })!.extract(prompt);
    expect((await repo.usage({})).monthly).toBe(1);
  });
});
