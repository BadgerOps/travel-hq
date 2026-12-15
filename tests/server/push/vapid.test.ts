import { describe, it, expect, vi } from "vitest";
import { decodeJwt, decodeProtectedHeader, jwtVerify } from "jose";
import {
  createVapidAuthorization,
  generateVapidKeys,
  importVapidPrivateKey,
  validatePushEndpoint,
  vapidAudience,
  verifyVapidKeys,
  MAX_VAPID_EXPIRY_SECONDS,
} from "../../../src/server/push/vapid.js";
import type { VapidConfig, VapidKeys } from "../../../src/server/push/vapid.js";

const SUBJECT = "mailto:ops@example.com";

async function config(): Promise<VapidConfig> {
  return { ...(await generateVapidKeys()), subject: SUBJECT };
}

function splitHeader(header: string): { t: string; k: string } {
  const match = /^vapid t=([^,]+), k=(.+)$/.exec(header);
  if (!match) throw new Error(`Authorization header is not RFC 8292 shaped: ${header}`);
  return { t: match[1]!, k: match[2]! };
}

/** Import the `k=` value as an ECDSA verification key, the way a push service would. */
async function verificationKey(publicKeyB64: string): Promise<CryptoKey> {
  const b64 = publicKeyB64.replace(/-/g, "+").replace(/_/g, "/");
  const bin = atob(b64);
  const raw = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) raw[i] = bin.charCodeAt(i);
  return crypto.subtle.importKey("raw", raw, { name: "ECDSA", namedCurve: "P-256" }, false, [
    "verify",
  ]);
}

describe("vapidAudience", () => {
  it("uses the endpoint origin and drops the path", () => {
    expect(vapidAudience("https://fcm.googleapis.com/fcm/send/dK9xY-abc123")).toBe(
      "https://fcm.googleapis.com",
    );
    expect(vapidAudience("https://updates.push.services.mozilla.com/wpush/v2/gAAAA")).toBe(
      "https://updates.push.services.mozilla.com",
    );
    expect(vapidAudience("https://web.push.apple.com/QF12345/very/long/path?x=1#y")).toBe(
      "https://web.push.apple.com",
    );
  });

  it("has no trailing slash", () => {
    expect(vapidAudience("https://fcm.googleapis.com/")).toBe("https://fcm.googleapis.com");
    expect(vapidAudience("https://fcm.googleapis.com/").endsWith("/")).toBe(false);
  });

  it("accepts trusted push service subdomains and explicit port 443", () => {
    expect(vapidAudience("https://wns2-bn3p.notify.windows.com/w/?token=abc")).toBe(
      "https://wns2-bn3p.notify.windows.com",
    );
    expect(vapidAudience("https://fcm.googleapis.com:443/fcm/send/abc")).toBe(
      "https://fcm.googleapis.com",
    );
  });

  it("rejects non-URLs, non-https schemes, credentials, non-443 ports, IPs, localhost, and untrusted hosts", () => {
    expect(() => vapidAudience("not-a-url")).toThrow(/not a valid URL/);
    expect(() => vapidAudience("ftp://fcm.googleapis.com/x")).toThrow(/https:/);
    expect(() => vapidAudience("http://fcm.googleapis.com/fcm/send/abc")).toThrow(/https:/);
    expect(() => vapidAudience("https://user:pass@fcm.googleapis.com/fcm/send/abc")).toThrow(
      /credentials/,
    );
    expect(() => vapidAudience("https://fcm.googleapis.com:8443/fcm/send/abc")).toThrow(
      /default HTTPS port/,
    );
    expect(() => vapidAudience("https://localhost:8788/push/abc")).toThrow(/default HTTPS port/);
    expect(() => vapidAudience("https://localhost/push/abc")).toThrow(
      /not an allowed push service/,
    );
    expect(() => vapidAudience("https://127.0.0.1/push/abc")).toThrow(
      /not an allowed push service/,
    );
    expect(() => vapidAudience("https://[::1]/push/abc")).toThrow(/not an allowed push service/);
    expect(() => vapidAudience("https://169.254.169.254/latest/meta-data")).toThrow(
      /not an allowed push service/,
    );
    expect(() => vapidAudience("https://example.com/push/abc")).toThrow(
      /not an allowed push service/,
    );
    expect(() => vapidAudience("https://evilfcm.googleapis.com/fcm/send/abc")).toThrow(
      /not an allowed push service/,
    );
    expect(() => vapidAudience("https://fcm.googleapis.com.evil.com/fcm/send/abc")).toThrow(
      /not an allowed push service/,
    );
    expect(() => vapidAudience("https://fcm.googleapis.com./fcm/send/abc")).toThrow(
      /not an allowed push service/,
    );
  });
});

describe("validatePushEndpoint", () => {
  it("returns the parsed URL for allowlisted browser push endpoints", () => {
    const valid = [
      "https://fcm.googleapis.com/fcm/send/token-1",
      "https://updates.push.services.mozilla.com/wpush/v2/token-2",
      "https://push.services.mozilla.com/wpush/v2/token-3",
      "https://web.push.apple.com/QF12345",
      "https://wns2-bl2p.notify.windows.com/w/?token=xyz",
    ];
    for (const endpoint of valid) {
      const parsed = validatePushEndpoint(endpoint);
      expect(parsed.protocol).toBe("https:");
    }
  });
});

describe("generateVapidKeys / verifyVapidKeys", () => {
  it("generates a 65-byte uncompressed public point and a 32-byte private scalar", async () => {
    const keys = await generateVapidKeys();
    const decode = (v: string): Uint8Array => {
      const bin = atob(v.replace(/-/g, "+").replace(/_/g, "/"));
      const out = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
      return out;
    };
    expect(decode(keys.publicKey)).toHaveLength(65);
    expect(decode(keys.publicKey)[0]).toBe(0x04);
    expect(decode(keys.privateKey)).toHaveLength(32);
    // Unpadded base64url: what RFC 8292's `k=` and applicationServerKey want.
    expect(keys.publicKey).not.toContain("=");
    expect(keys.publicKey).not.toContain("+");
    expect(keys.publicKey).not.toContain("/");
  });

  it("confirms a matching pair", async () => {
    await expect(verifyVapidKeys(await generateVapidKeys())).resolves.toBe(true);
  });

  it("reports a mismatched pair as false rather than as a config error", async () => {
    const a = await generateVapidKeys();
    const b = await generateVapidKeys();
    const frankenpair: VapidKeys = { publicKey: a.publicKey, privateKey: b.privateKey };
    await expect(verifyVapidKeys(frankenpair)).resolves.toBe(false);
  });

  it("documents that workerd itself rejects a mismatched d/x/y at import", async () => {
    // Recorded as a test because it is a runtime behaviour we rely on but do
    // not control: other WebCrypto implementations import this happily and
    // fail only when a push service refuses every request.
    const a = await generateVapidKeys();
    const b = await generateVapidKeys();
    await expect(
      importVapidPrivateKey({ publicKey: a.publicKey, privateKey: b.privateKey }),
    ).rejects.toMatchObject({ code: "invalid_vapid_key" });
  });
});

describe("importVapidPrivateKey", () => {
  it("rejects a public key of the wrong length", async () => {
    const keys = await generateVapidKeys();
    await expect(
      importVapidPrivateKey({ ...keys, publicKey: keys.publicKey.slice(0, 40) }),
    ).rejects.toMatchObject({ code: "invalid_vapid_key" });
  });

  it("rejects a private key of the wrong length", async () => {
    const keys = await generateVapidKeys();
    await expect(
      importVapidPrivateKey({ ...keys, privateKey: keys.privateKey.slice(0, 10) }),
    ).rejects.toThrow(/32 bytes/);
  });

  it("rejects a 65-byte public key that is not an uncompressed point", async () => {
    const keys = await generateVapidKeys();
    const bogus = new Uint8Array(65).fill(0x07);
    let s = "";
    for (const b of bogus) s += String.fromCharCode(b);
    const encoded = btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
    await expect(importVapidPrivateKey({ ...keys, publicKey: encoded })).rejects.toThrow(
      /uncompressed P-256 point/,
    );
  });

  it("rejects garbage that is not base64url", async () => {
    const keys = await generateVapidKeys();
    await expect(importVapidPrivateKey({ ...keys, privateKey: "%%%%" })).rejects.toThrow(
      /not valid base64url/,
    );
  });
});

describe("createVapidAuthorization", () => {
  it("emits the RFC 8292 single-header form with the public key as k=", async () => {
    const cfg = await config();
    const header = await createVapidAuthorization("https://fcm.googleapis.com/fcm/send/abc", cfg);
    expect(header.startsWith("vapid t=")).toBe(true);
    const { t, k } = splitHeader(header);
    expect(k).toBe(cfg.publicKey);
    expect(t.split(".")).toHaveLength(3);
  });

  it("signs with ES256 and typ JWT", async () => {
    const cfg = await config();
    const { t } = splitHeader(
      await createVapidAuthorization("https://fcm.googleapis.com/fcm/send/abc", cfg),
    );
    expect(decodeProtectedHeader(t)).toMatchObject({ alg: "ES256", typ: "JWT" });
  });

  it("produces a signature that verifies against the advertised public key", async () => {
    const cfg = await config();
    const header = await createVapidAuthorization("https://web.push.apple.com/QF1/abc", cfg);
    const { t, k } = splitHeader(header);
    const { payload } = await jwtVerify(t, await verificationKey(k), {
      audience: "https://web.push.apple.com",
    });
    expect(payload.sub).toBe(SUBJECT);
  });

  it("does not verify against a different application server's key", async () => {
    const cfg = await config();
    const other = await generateVapidKeys();
    const { t } = splitHeader(
      await createVapidAuthorization("https://web.push.apple.com/QF1/abc", cfg),
    );
    await expect(jwtVerify(t, await verificationKey(other.publicKey))).rejects.toThrow();
  });

  it("sets aud to the endpoint origin, never the full endpoint", async () => {
    const cfg = await config();
    const endpoint = "https://updates.push.services.mozilla.com/wpush/v2/secret-capability";
    const { t } = splitHeader(await createVapidAuthorization(endpoint, cfg));
    const claims = decodeJwt(t);
    expect(claims.aud).toBe("https://updates.push.services.mozilla.com");
    // The endpoint path is a bearer capability: it must not ride along in a
    // token that gets copied into logs and proxies.
    expect(t).not.toContain("secret-capability");
  });

  it("defaults to a 12-hour expiry and stays inside RFC 8292's 24-hour ceiling", async () => {
    const cfg = await config();
    const nowMs = Date.UTC(2026, 0, 2, 3, 4, 5);
    const { t } = splitHeader(
      await createVapidAuthorization("https://fcm.googleapis.com/fcm/send/1", cfg, { nowMs }),
    );
    const claims = decodeJwt(t);
    const exp = claims.exp!;
    expect(exp).toBe(Math.floor(nowMs / 1000) + 12 * 60 * 60);
    expect(exp).toBeGreaterThan(Math.floor(nowMs / 1000));
    expect(exp - Math.floor(nowMs / 1000)).toBeLessThanOrEqual(MAX_VAPID_EXPIRY_SECONDS);
  });

  it("clamps an over-long requested lifetime to 24 hours", async () => {
    const cfg = await config();
    const nowMs = Date.UTC(2026, 0, 2);
    const { t } = splitHeader(
      await createVapidAuthorization("https://fcm.googleapis.com/fcm/send/1", cfg, {
        nowMs,
        expiresInSeconds: 30 * 24 * 60 * 60,
      }),
    );
    expect(decodeJwt(t).exp).toBe(Math.floor(nowMs / 1000) + MAX_VAPID_EXPIRY_SECONDS);
  });

  it("honours a shorter requested lifetime", async () => {
    const cfg = await config();
    const nowMs = Date.UTC(2026, 0, 2);
    const { t } = splitHeader(
      await createVapidAuthorization("https://fcm.googleapis.com/fcm/send/1", cfg, {
        nowMs,
        expiresInSeconds: 60,
      }),
    );
    expect(decodeJwt(t).exp).toBe(Math.floor(nowMs / 1000) + 60);
  });

  it("rejects a non-positive lifetime rather than minting an expired token", async () => {
    const cfg = await config();
    await expect(
      createVapidAuthorization("https://fcm.googleapis.com/fcm/send/1", cfg, {
        expiresInSeconds: 0,
      }),
    ).rejects.toThrow(/lifetime must be positive/);
  });

  it("accepts an https: subject as well as mailto:", async () => {
    const keys = await generateVapidKeys();
    const header = await createVapidAuthorization("https://fcm.googleapis.com/fcm/send/1", {
      ...keys,
      subject: "https://travel-hq.example/contact",
    });
    const { t } = splitHeader(header);
    expect(decodeJwt(t).sub).toBe("https://travel-hq.example/contact");
  });

  it("rejects a subject that is not a mailto: or https: URI", async () => {
    const keys = await generateVapidKeys();
    await expect(
      createVapidAuthorization("https://fcm.googleapis.com/fcm/send/1", {
        ...keys,
        subject: "ops@example.com",
      }),
    ).rejects.toMatchObject({ code: "invalid_vapid_key" });
  });

  it("rejects a malformed or disallowed endpoint before signing anything", async () => {
    const cfg = await config();
    await expect(createVapidAuthorization("nope", cfg)).rejects.toThrow(/not a valid URL/);
    await expect(createVapidAuthorization("ftp://fcm.googleapis.com/x", cfg)).rejects.toThrow(
      /https:/,
    );
    await expect(createVapidAuthorization("http://127.0.0.1/x", cfg)).rejects.toThrow(/https:/);
    await expect(createVapidAuthorization("https://example.com/x", cfg)).rejects.toThrow(
      /not an allowed push service/,
    );
  });

  describe("key and token caching", () => {
    it("reuses both the imported CryptoKey and signed JWT for the same origin within the refresh window", async () => {
      const cfg = await config();
      const nowMs = Date.UTC(2026, 3, 1, 0, 0, 0);
      const importSpy = vi.spyOn(crypto.subtle, "importKey");
      const signSpy = vi.spyOn(crypto.subtle, "sign");
      try {
        const first = await createVapidAuthorization(
          "https://fcm.googleapis.com/fcm/send/device-1",
          cfg,
          { nowMs },
        );
        // Same origin, different subscription path, 30 minutes later -> cache hit.
        const second = await createVapidAuthorization(
          "https://fcm.googleapis.com/fcm/send/device-2",
          cfg,
          { nowMs: nowMs + 30 * 60 * 1000 },
        );
        // Exactly at the 1-hour refresh margin boundary (11 hours elapsed) -> still valid.
        const atBoundary = await createVapidAuthorization(
          "https://fcm.googleapis.com/fcm/send/device-3",
          cfg,
          { nowMs: nowMs + 11 * 60 * 60 * 1000 },
        );

        expect(second).toBe(first);
        expect(atBoundary).toBe(first);
        expect(importSpy).toHaveBeenCalledTimes(1);
        expect(signSpy).toHaveBeenCalledTimes(1);
      } finally {
        importSpy.mockRestore();
        signSpy.mockRestore();
      }
    });

    it("signs a new JWT when the clock advances past the refresh margin while reusing the imported key", async () => {
      const cfg = await config();
      const nowMs = Date.UTC(2026, 3, 1, 0, 0, 0);
      const importSpy = vi.spyOn(crypto.subtle, "importKey");
      const signSpy = vi.spyOn(crypto.subtle, "sign");
      try {
        const first = await createVapidAuthorization(
          "https://fcm.googleapis.com/fcm/send/device-1",
          cfg,
          { nowMs },
        );
        // 11 hours + 1 second elapsed -> less than 1 hour left -> refresh.
        const refreshedNowMs = nowMs + (11 * 60 * 60 + 1) * 1000;
        const refreshed = await createVapidAuthorization(
          "https://fcm.googleapis.com/fcm/send/device-1",
          cfg,
          { nowMs: refreshedNowMs },
        );

        expect(refreshed).not.toBe(first);
        expect(decodeJwt(splitHeader(refreshed).t).exp).toBe(
          Math.floor(refreshedNowMs / 1000) + 12 * 60 * 60,
        );
        expect(importSpy).toHaveBeenCalledTimes(1);
        expect(signSpy).toHaveBeenCalledTimes(2);
      } finally {
        importSpy.mockRestore();
        signSpy.mockRestore();
      }
    });

    it("signs a new JWT when nowMs moves backwards past MAX_VAPID_EXPIRY_SECONDS", async () => {
      const cfg = await config();
      const nowMs = Date.UTC(2026, 3, 2, 12, 0, 0);
      const first = await createVapidAuthorization(
        "https://fcm.googleapis.com/fcm/send/device-1",
        cfg,
        { nowMs },
      );
      // 13 hours earlier -> cached exp would be 25 hours ahead (> 24h ceiling).
      const earlierNowMs = nowMs - 13 * 60 * 60 * 1000;
      const reissued = await createVapidAuthorization(
        "https://fcm.googleapis.com/fcm/send/device-1",
        cfg,
        { nowMs: earlierNowMs },
      );

      expect(reissued).not.toBe(first);
      expect(decodeJwt(splitHeader(reissued).t).exp).toBe(
        Math.floor(earlierNowMs / 1000) + 12 * 60 * 60,
      );
    });

    it("signs distinct JWTs per push origin while sharing one ECDSA key import", async () => {
      const cfg = await config();
      const nowMs = Date.UTC(2026, 3, 1, 0, 0, 0);
      const importSpy = vi.spyOn(crypto.subtle, "importKey");
      const signSpy = vi.spyOn(crypto.subtle, "sign");
      try {
        const fcm = await createVapidAuthorization("https://fcm.googleapis.com/fcm/send/1", cfg, {
          nowMs,
        });
        const apple = await createVapidAuthorization("https://web.push.apple.com/QF1/1", cfg, {
          nowMs,
        });
        const fcmAgain = await createVapidAuthorization(
          "https://fcm.googleapis.com/fcm/send/2",
          cfg,
          { nowMs },
        );

        expect(apple).not.toBe(fcm);
        expect(fcmAgain).toBe(fcm);
        expect(decodeJwt(splitHeader(apple).t).aud).toBe("https://web.push.apple.com");
        expect(importSpy).toHaveBeenCalledTimes(1);
        expect(signSpy).toHaveBeenCalledTimes(2);
      } finally {
        importSpy.mockRestore();
        signSpy.mockRestore();
      }
    });

    it("signs a fresh JWT when custom expiresInSeconds is passed without polluting the default cache", async () => {
      const cfg = await config();
      const nowMs = Date.UTC(2026, 3, 1, 0, 0, 0);
      const importSpy = vi.spyOn(crypto.subtle, "importKey");
      const signSpy = vi.spyOn(crypto.subtle, "sign");
      try {
        const cachedDefault = await createVapidAuthorization(
          "https://fcm.googleapis.com/fcm/send/1",
          cfg,
          { nowMs },
        );
        const custom = await createVapidAuthorization(
          "https://fcm.googleapis.com/fcm/send/1",
          cfg,
          { nowMs, expiresInSeconds: 120 },
        );
        const afterCustom = await createVapidAuthorization(
          "https://fcm.googleapis.com/fcm/send/2",
          cfg,
          { nowMs },
        );

        expect(custom).not.toBe(cachedDefault);
        expect(decodeJwt(splitHeader(custom).t).exp).toBe(Math.floor(nowMs / 1000) + 120);
        expect(afterCustom).toBe(cachedDefault);
        expect(importSpy).toHaveBeenCalledTimes(1);
        expect(signSpy).toHaveBeenCalledTimes(2);
      } finally {
        importSpy.mockRestore();
        signSpy.mockRestore();
      }
    });

    it("misses the cache when subject or VAPID keys change", async () => {
      const cfg1 = await config();
      const cfg2 = await config();
      const nowMs = Date.UTC(2026, 3, 1, 0, 0, 0);

      const h1 = await createVapidAuthorization("https://fcm.googleapis.com/fcm/send/1", cfg1, {
        nowMs,
      });
      const hDifferentSubject = await createVapidAuthorization(
        "https://fcm.googleapis.com/fcm/send/1",
        { ...cfg1, subject: "https://travel-hq.example/contact" },
        { nowMs },
      );
      const hRotatedKey = await createVapidAuthorization(
        "https://fcm.googleapis.com/fcm/send/1",
        cfg2,
        { nowMs },
      );

      expect(hDifferentSubject).not.toBe(h1);
      expect(hRotatedKey).not.toBe(h1);
    });

    it("still rejects invalid subjects and endpoints after the cache is warm", async () => {
      const cfg = await config();
      await createVapidAuthorization("https://fcm.googleapis.com/fcm/send/1", cfg);

      await expect(
        createVapidAuthorization("https://fcm.googleapis.com/fcm/send/1", {
          ...cfg,
          subject: "invalid-subject",
        }),
      ).rejects.toMatchObject({ code: "invalid_vapid_key" });

      await expect(
        createVapidAuthorization("https://example.com/push/1", cfg),
      ).rejects.toMatchObject({ code: "invalid_subscription" });
    });

    it("evicts a rejected importVapidPrivateKey promise so subsequent imports retry", async () => {
      const keys = await generateVapidKeys();
      const importSpy = vi
        .spyOn(crypto.subtle, "importKey")
        .mockRejectedValueOnce(new Error("transient import failure"));
      try {
        await expect(importVapidPrivateKey(keys)).rejects.toMatchObject({
          code: "invalid_vapid_key",
        });

        const key = await importVapidPrivateKey(keys);
        expect(key.extractable).toBe(false);
        expect(importSpy).toHaveBeenCalledTimes(2);
      } finally {
        importSpy.mockRestore();
      }
    });

    it("evicts a rejected token signing promise so subsequent calls retry and cache the result", async () => {
      const cfg = await config();
      const nowMs = Date.UTC(2026, 3, 1, 0, 0, 0);
      const importSpy = vi.spyOn(crypto.subtle, "importKey");
      const signSpy = vi
        .spyOn(crypto.subtle, "sign")
        .mockRejectedValueOnce(new Error("transient sign failure"));
      try {
        await expect(
          createVapidAuthorization("https://fcm.googleapis.com/fcm/send/1", cfg, { nowMs }),
        ).rejects.toThrow("transient sign failure");

        const header = await createVapidAuthorization(
          "https://fcm.googleapis.com/fcm/send/1",
          cfg,
          { nowMs },
        );
        const cached = await createVapidAuthorization(
          "https://fcm.googleapis.com/fcm/send/2",
          cfg,
          { nowMs },
        );

        expect(cached).toBe(header);
        expect(decodeJwt(splitHeader(header).t).aud).toBe("https://fcm.googleapis.com");
        expect(importSpy).toHaveBeenCalledTimes(1);
        expect(signSpy).toHaveBeenCalledTimes(2);
      } finally {
        importSpy.mockRestore();
        signSpy.mockRestore();
      }
    });
  });
});
