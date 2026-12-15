import { describe, it, expect, vi } from "vitest";
import { Keyring, loadKeyring, mask } from "../../../src/server/crypto/envelope.js";

function randomKey(): Uint8Array<ArrayBuffer> {
  return crypto.getRandomValues(new Uint8Array(32));
}

function keyToB64(bytes: Uint8Array): string {
  let s = "";
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s);
}

const key = randomKey();
const ring = new Keyring("server-v1", { "server-v1": key });

describe("envelope", () => {
  it("round-trips a value", async () => {
    const env = await ring.encrypt("C03X72119");
    expect(await ring.decrypt(env)).toBe("C03X72119");
  });

  it("produces different ciphertext for the same plaintext", async () => {
    expect(await ring.encrypt("same")).not.toBe(await ring.encrypt("same"));
  });

  it("tags the envelope with the key id and format", async () => {
    const env = await ring.encrypt("x");
    expect(env.startsWith("v1.server-v1.")).toBe(true);
    // Four dot-separated parts: format, keyId, iv, ct+tag.
    expect(env.split(".")).toHaveLength(4);
  });

  it("can decrypt under an older key after rotation", async () => {
    const oldEnv = await ring.encrypt("legacy");
    const rotated = new Keyring("server-v2", {
      "server-v1": key,
      "server-v2": randomKey(),
    });
    expect(await rotated.decrypt(oldEnv)).toBe("legacy");
    expect((await rotated.encrypt("new")).startsWith("v1.server-v2.")).toBe(true);
  });

  it("rejects a tampered envelope", async () => {
    const env = await ring.encrypt("secret");
    const parts = env.split(".");
    // The ciphertext+tag is the 4th part now; corrupt it.
    parts[3] = "AAAAAAAAAAAAAAAAAAAAAA";
    await expect(ring.decrypt(parts.join("."))).rejects.toThrow();
  });

  it("throws on a malformed envelope", async () => {
    await expect(ring.decrypt("not-an-envelope")).rejects.toThrow(/malformed/i);
  });

  it("throws on an unknown key id", async () => {
    await expect(ring.decrypt("v1.nope.AAAA.BBBB")).rejects.toThrow(/unknown key/i);
  });

  it("masks to the last four characters for values longer than four characters", () => {
    expect(mask("C03X72119")).toBe("••••2119");
    expect(mask(null)).toBe(null);
  });

  describe("mask() on short values", () => {
    it("fully masks a value shorter than four characters", () => {
      expect(mask("ab")).toBe("••••••••");
    });
    it("fully masks a value of exactly four characters", () => {
      expect(mask("ABCD")).toBe("••••••••");
    });
    it("fully masks an empty string", () => {
      expect(mask("")).toBe("••••••••");
    });
    it("still reveals the trailing four characters of a longer value", () => {
      expect(mask("ABCDE")).toBe("••••BCDE");
    });
    it("never lets a short mask leak the plaintext it stands in for", () => {
      expect(mask("ab")).not.toContain("ab");
      expect(mask("ABCD")).not.toContain("ABCD");
    });
  });
});

describe("loadKeyring", () => {
  const k1 = keyToB64(randomKey());
  const k2 = keyToB64(randomKey());

  it("parses a single-key secret and uses it as the active key", async () => {
    const ring2 = loadKeyring(`server-v1 ${k1}\n`);
    const env = await ring2.encrypt("hello");
    expect(env.startsWith("v1.server-v1.")).toBe(true);
    expect(await ring2.decrypt(env)).toBe("hello");
  });

  it("treats the last listed line as the active key", async () => {
    const ring2 = loadKeyring(`server-v1 ${k1}\nserver-v2 ${k2}\n`);
    expect((await ring2.encrypt("x")).startsWith("v1.server-v2.")).toBe(true);
  });

  it("ignores blank lines and comments", async () => {
    const ring2 = loadKeyring(`# comment\n\n  \nserver-v1 ${k1}\n`);
    expect((await ring2.encrypt("x")).startsWith("v1.server-v1.")).toBe(true);
  });

  it("rejects a malformed key line", () => {
    expect(() => loadKeyring(`server-v1-with-no-key-value\n`)).toThrow(/malformed/i);
  });

  it("rejects a secret with no keys", () => {
    expect(() => loadKeyring(`\n  \n`)).toThrow(/no keys/i);
  });

  it("returns the same Keyring instance for an unchanged ENCRYPTION_KEY and a new one on rotation", () => {
    const secretA = `server-v1 ${k1}\n`;
    const secretB = `server-v1 ${k1}\nserver-v2 ${k2}\n`;

    const first = loadKeyring(secretA);
    const second = loadKeyring(secretA);
    const rotated = loadKeyring(secretB);

    expect(second).toBe(first);
    expect(rotated).not.toBe(first);
    expect(rotated.activeId).toBe("server-v2");
  });

  it("evicts the least-recently-used keyring once the cache exceeds 4 entries", () => {
    const s0 = `k-0 ${keyToB64(randomKey())}\n`;
    const s1 = `k-1 ${keyToB64(randomKey())}\n`;
    const s2 = `k-2 ${keyToB64(randomKey())}\n`;
    const s3 = `k-3 ${keyToB64(randomKey())}\n`;
    const s4 = `k-4 ${keyToB64(randomKey())}\n`;

    const first = loadKeyring(s0);
    loadKeyring(s1);
    loadKeyring(s2);
    loadKeyring(s3);
    // Insert a 5th distinct secret, evicting s0.
    loadKeyring(s4);

    const reloaded = loadKeyring(s0);
    expect(reloaded).not.toBe(first);
  });
});

describe("Keyring CryptoKey memoization", () => {
  it("imports each AES-GCM key identifier only once across encrypt, decrypt, wrapDek, and unwrapDek", async () => {
    const v1 = randomKey();
    const v2 = randomKey();
    const oldRing = new Keyring("server-v1", { "server-v1": v1 });
    const legacyEnvelope = await oldRing.encrypt("legacy-secret");
    const legacyWrapped = await oldRing.wrapDek(randomKey(), "dek|household:h1|version:1");

    const multiRing = new Keyring("server-v2", {
      "server-v1": v1,
      "server-v2": v2,
    });

    const spy = vi.spyOn(crypto.subtle, "importKey");
    try {
      const env1 = await multiRing.encrypt("first");
      const env2 = await multiRing.encrypt("second");
      expect(await multiRing.decrypt(env1)).toBe("first");
      expect(await multiRing.decrypt(env2)).toBe("second");

      const dek = randomKey();
      const wrapped1 = await multiRing.wrapDek(dek, "dek|household:h1|version:2");
      const wrapped2 = await multiRing.wrapDek(dek, "dek|household:h1|version:3");
      expect(
        await multiRing.unwrapDek(wrapped1.kekId, wrapped1.wrapped, "dek|household:h1|version:2"),
      ).toEqual(dek);
      expect(
        await multiRing.unwrapDek(wrapped2.kekId, wrapped2.wrapped, "dek|household:h1|version:3"),
      ).toEqual(dek);

      // Only server-v2 has been used so far -> 1 importKey call.
      expect(spy).toHaveBeenCalledTimes(1);

      // Now exercise server-v1 via decrypt and unwrapDek -> 1 more importKey call (2 total).
      expect(await multiRing.decrypt(legacyEnvelope)).toBe("legacy-secret");
      expect(
        await multiRing.unwrapDek(
          legacyWrapped.kekId,
          legacyWrapped.wrapped,
          "dek|household:h1|version:1",
        ),
      ).toHaveLength(32);
      expect(await multiRing.decrypt(legacyEnvelope)).toBe("legacy-secret");

      expect(spy).toHaveBeenCalledTimes(2);
    } finally {
      spy.mockRestore();
    }
  });

  it("evicts a rejected importKey promise so subsequent calls retry and succeed", async () => {
    const freshRing = new Keyring("server-v1", { "server-v1": randomKey() });
    const spy = vi
      .spyOn(crypto.subtle, "importKey")
      .mockRejectedValueOnce(new Error("transient webcrypto failure"));
    try {
      await expect(freshRing.encrypt("first")).rejects.toThrow("transient webcrypto failure");

      const env = await freshRing.encrypt("second");
      expect(await freshRing.decrypt(env)).toBe("second");
      expect(spy).toHaveBeenCalledTimes(2);
    } finally {
      spy.mockRestore();
    }
  });
});
