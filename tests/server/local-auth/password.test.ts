import { describe, expect, it } from "vitest";
import {
  MIN_PASSWORD_CHARS,
  hashPassword,
  newVerificationCode,
  normalizeVerificationCode,
  passwordLengthProblem,
  verifyPassword,
} from "../../../src/server/local-auth/password.js";
import { deviceLabel } from "../../../src/server/repos/session.js";

describe("password hashing", () => {
  it("round-trips, salts every hash, and rejects the wrong password", async () => {
    const a = await hashPassword("a long enough passphrase", 1000);
    const b = await hashPassword("a long enough passphrase", 1000);
    expect(a).toMatch(/^pbkdf2-sha256\$1000\$[A-Za-z0-9_-]{22}\$[A-Za-z0-9_-]{43}$/);
    expect(a).not.toBe(b);
    expect(await verifyPassword("a long enough passphrase", a)).toBe(true);
    expect(await verifyPassword("a long enough passphrasE", a)).toBe(false);
  });

  it("never matches a missing, malformed or unknown-scheme hash", async () => {
    expect(await verifyPassword("anything", null)).toBe(false);
    expect(await verifyPassword("anything", "plaintext")).toBe(false);
    expect(await verifyPassword("anything", "bcrypt$10$abc$def")).toBe(false);
    // An iteration count above the cap is refused rather than run.
    expect(
      await verifyPassword("anything", "pbkdf2-sha256$99999999$AAAAAAAAAAAAAAAAAAAAAA$AAAA"),
    ).toBe(false);
  });

  it("enforces the length rule by characters, not bytes", () => {
    expect(passwordLengthProblem("x".repeat(MIN_PASSWORD_CHARS - 1))).toBe("too_short");
    expect(passwordLengthProblem("x".repeat(MIN_PASSWORD_CHARS))).toBeNull();
    expect(passwordLengthProblem("x".repeat(257))).toBe("too_long");
  });
});

describe("verification codes", () => {
  it("are six digits and normalise common separators", () => {
    for (let i = 0; i < 50; i++) expect(newVerificationCode()).toMatch(/^\d{6}$/);
    expect(normalizeVerificationCode(" 418 207 ")).toBe("418207");
    expect(normalizeVerificationCode("418-207")).toBe("418207");
    expect(normalizeVerificationCode("41820")).toBeNull();
    expect(normalizeVerificationCode("41820a")).toBeNull();
  });
});

describe("deviceLabel", () => {
  it("keeps only a coarse browser and platform", () => {
    expect(
      deviceLabel("Mozilla/5.0 (X11; Linux x86_64; rv:140.0) Gecko/20100101 Firefox/140.0"),
    ).toBe("Firefox on Linux");
    expect(
      deviceLabel(
        "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 Version/18.0 Mobile/15E148 Safari/604.1",
      ),
    ).toBe("Safari on iOS");
    expect(
      deviceLabel(
        "Mozilla/5.0 (Windows NT 10.0) AppleWebKit/537.36 Chrome/131.0 Safari/537.36 Edg/131.0",
      ),
    ).toBe("Edge on Windows");
    expect(deviceLabel("curl/8.0")).toBeNull();
    expect(deviceLabel(null)).toBeNull();
  });
});
