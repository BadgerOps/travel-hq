import { describe, expect, it, vi } from "vitest";
import {
  allowSenderViaSettings,
  describeRejection,
  isSenderInAllowlist,
  normalizeSenderAddress,
} from "../../../src/client/lib/rejectedEmail.js";
import type { HouseholdSettings } from "../../../src/client/api/types.js";

function makeSettings(senderAllowlist: string[]): HouseholdSettings {
  return {
    forwardAddress: "amber-otter@ingest.example.com",
    senderAllowlist,
    aiModel: "@cf/meta/llama-3.1-8b-instruct",
    aiMaxTokens: 4096,
    aiProvider: "workers-ai",
    anthropicModel: "claude-sonnet-4-5",
    anthropicKeyConfigured: false,
    extractionInstructions: "",
  };
}

describe("rejectedEmail helpers", () => {
  it("normalizes exact sender addresses and rejects invalid ones", () => {
    expect(normalizeSenderAddress("  Alex.Personal@Example.COM  ")).toBe(
      "alex.personal@example.com",
    );
    expect(normalizeSenderAddress("<Traveler@Example.com>")).toBe("traveler@example.com");
    expect(normalizeSenderAddress("example.com")).toBeNull();
    expect(normalizeSenderAddress("not an email@example.com")).toBeNull();
    expect(normalizeSenderAddress("")).toBeNull();
  });

  it("matches exact addresses and bare domains unless requireExact is set", () => {
    expect(isSenderInAllowlist("alex@example.com", ["alex@example.com"])).toBe(true);
    expect(isSenderInAllowlist("ALEX@EXAMPLE.COM", ["alex@example.com"])).toBe(true);
    expect(isSenderInAllowlist("alerts@mail.airline.example", ["airline.example"])).toBe(true);
    expect(isSenderInAllowlist("alerts@mail.airline.example", ["airline.example"], true)).toBe(
      false,
    );
    expect(
      isSenderInAllowlist("alerts@mail.airline.example", ["alerts@mail.airline.example"], true),
    ).toBe(true);
    expect(isSenderInAllowlist("alex@other.example", ["example.com"])).toBe(false);
  });

  it("maps unallowlisted rejection strings to plain language and enables Allow sender", () => {
    const simple = describeRejection(
      "Alex@Example.com",
      "sender is not on the household allowlist; Cloudflare authentication verdict unavailable",
    );
    expect(simple.canAllowSender).toBe(true);
    expect(simple.requireExactMatch).toBe(false);
    expect(simple.summary).toMatch(/alex@example\.com is not on your household allowlist/i);
    expect(simple.summary).toMatch(/re-forward/i);
    expect(simple.rawError).toBe(
      "sender is not on the household allowlist; Cloudflare authentication verdict unavailable",
    );

    const combined = describeRejection(
      "alex@example.com",
      "sender is not on the household allowlist; sender did not pass DMARC/SPF authentication",
    );
    expect(combined.canAllowSender).toBe(true);
    expect(combined.summary).toMatch(/not on your household allowlist/i);
    expect(combined.summary).toMatch(/DMARC or SPF/i);
  });

  it("maps exact-address fallback rejection to requireExactMatch", () => {
    const guidance = describeRejection(
      "alex@example.com",
      "Cloudflare authentication verdict unavailable; aligned DKIM fallback requires an exact-address allowlist entry",
    );
    expect(guidance.canAllowSender).toBe(true);
    expect(guidance.requireExactMatch).toBe(true);
    expect(guidance.summary).toMatch(/exact address alex@example\.com/i);
  });

  it("omits Allow sender for pure DMARC/SPF and DKIM authentication failures", () => {
    const dmarc = describeRejection(
      "alex@example.com",
      "sender did not pass DMARC/SPF authentication",
    );
    expect(dmarc.canAllowSender).toBe(false);
    expect(dmarc.summary).toMatch(/DMARC or SPF/i);

    const dkim = describeRejection(
      "alex@example.com",
      "Cloudflare authentication verdict unavailable; sender did not pass independent aligned DKIM authentication",
    );
    expect(dkim.canAllowSender).toBe(false);
    expect(dkim.summary).toMatch(/DKIM/i);
  });

  it("appends normalized exact sender via GET/PUT /api/settings and prevents duplicates", async () => {
    const get = vi.fn(async () => makeSettings(["existing@example.com"]));
    const update = vi.fn(async (input: { senderAllowlist?: string[] }) =>
      makeSettings(input.senderAllowlist ?? []),
    );

    const added = await allowSenderViaSettings(
      { settings: { get, update } as never },
      "  Alex@Example.COM ",
    );
    expect(added.alreadyAllowed).toBe(false);
    expect(added.address).toBe("alex@example.com");
    expect(update).toHaveBeenCalledWith({
      senderAllowlist: ["existing@example.com", "alex@example.com"],
    });

    get.mockResolvedValueOnce(makeSettings(["existing@example.com", "alex@example.com"]));
    update.mockClear();

    const duplicate = await allowSenderViaSettings(
      { settings: { get, update } as never },
      "ALEX@example.com",
    );
    expect(duplicate.alreadyAllowed).toBe(true);
    expect(update).not.toHaveBeenCalled();
  });
});
