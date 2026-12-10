import { describe, expect, it } from "vitest";
import {
  ADJECTIVES,
  ADVERBS,
  ANIMALS,
  BASE32_ALPHABET,
  BASE32_SUFFIX_LENGTH,
  FORWARD_ADDRESS_ENTROPY_BITS,
  generateForwardAddress,
  normalizeIngestDomain,
} from "../../../src/server/ingest/address.js";

describe("memorable CSPRNG forward address generator (#110)", () => {
  it("provides >= 48 bits of entropy with strictly unique lowercase ASCII wordlists", () => {
    expect(FORWARD_ADDRESS_ENTROPY_BITS).toBeGreaterThanOrEqual(48);
    for (const [label, list] of [
      ["ADJECTIVES", ADJECTIVES],
      ["ANIMALS", ANIMALS],
      ["ADVERBS", ADVERBS],
    ] as const) {
      expect(list.length, label).toBe(256);
      expect(new Set(list).size, `${label} uniqueness`).toBe(256);
      for (const word of list) {
        expect(word, `${label}: ${word}`).toMatch(/^[a-z]{3,16}$/);
      }
    }
    expect(BASE32_ALPHABET).toHaveLength(32);
    expect(new Set(BASE32_ALPHABET).size).toBe(32);
    expect(BASE32_ALPHABET).not.toMatch(/[ilou]/);
  });

  it("generates valid <adjective>-<animal>-<adverb>-<5-base32>@<domain> addresses", () => {
    const pattern = new RegExp(
      `^[a-z]+-[a-z]+-[a-z]+-[${BASE32_ALPHABET}]{${BASE32_SUFFIX_LENGTH}}@in\\.thetravelhq\\.app$`,
    );
    const seen = new Set<string>();
    for (let i = 0; i < 100; i++) {
      const addr = generateForwardAddress(" In.TheTravelHQ.App ");
      expect(addr).toMatch(pattern);
      seen.add(addr);
    }
    expect(seen.size).toBe(100);
  });

  it("rejects malformed INGEST_DOMAIN values", () => {
    expect(normalizeIngestDomain(" in.thetravelhq.app ")).toBe("in.thetravelhq.app");
    for (const bad of [
      "",
      "localhost",
      "bad domain.com",
      "https://in.thetravelhq.app",
      "-bad.app",
    ]) {
      expect(() => normalizeIngestDomain(bad)).toThrow(/INGEST_DOMAIN/);
    }
  });
});
