import { describe, expect, it } from "vitest";
import { base64url, sha256Hex } from "../../../src/server/oidc/tokens.js";
import {
  COSE_ALG_ES256,
  COSE_ALG_RS256,
  WebAuthnError,
  fromBase64url,
  verifyAuthenticationResponse,
  verifyRegistrationResponse,
} from "../../../src/server/local-auth/webauthn.js";

// -------------------------------------------- minimal CBOR + DER test encoder

function cborHead(major: number, n: number): Uint8Array {
  if (n < 24) return new Uint8Array([(major << 5) | n]);
  if (n < 256) return new Uint8Array([(major << 5) | 24, n]);
  if (n < 65536) return new Uint8Array([(major << 5) | 25, n >> 8, n & 0xff]);
  return new Uint8Array([
    (major << 5) | 26,
    (n >>> 24) & 0xff,
    (n >>> 16) & 0xff,
    (n >>> 8) & 0xff,
    n & 0xff,
  ]);
}

function concat(...parts: Uint8Array[]): Uint8Array<ArrayBuffer> {
  const len = parts.reduce((sum, p) => sum + p.length, 0);
  const out = new Uint8Array(new ArrayBuffer(len));
  let offset = 0;
  for (const p of parts) {
    out.set(p, offset);
    offset += p.length;
  }
  return out;
}

function encodeCbor(val: unknown): Uint8Array {
  if (typeof val === "number") {
    return val >= 0 ? cborHead(0, val) : cborHead(1, -1 - val);
  }
  if (typeof val === "string") {
    const bytes = new TextEncoder().encode(val);
    return concat(cborHead(3, bytes.length), bytes);
  }
  if (val instanceof Uint8Array) {
    return concat(cborHead(2, val.length), val);
  }
  if (val instanceof Map) {
    const parts: Uint8Array[] = [cborHead(5, val.size)];
    for (const [k, v] of val.entries()) {
      parts.push(encodeCbor(k), encodeCbor(v));
    }
    return concat(...parts);
  }
  throw new Error(`Unsupported test CBOR value: ${String(val)}`);
}

function p1363ToDer(sig: Uint8Array): Uint8Array {
  function encodeInt(raw: Uint8Array): Uint8Array {
    let i = 0;
    while (i < raw.length - 1 && raw[i] === 0) i++;
    let slice = raw.subarray(i);
    if (slice[0]! & 0x80) slice = concat(new Uint8Array([0x00]), slice);
    return concat(new Uint8Array([0x02, slice.length]), slice);
  }
  const r = encodeInt(sig.subarray(0, 32));
  const s = encodeInt(sig.subarray(32, 64));
  return concat(new Uint8Array([0x30, r.length + s.length]), r, s);
}

async function buildEs256Passkey(opts: {
  rpId: string;
  origin: string;
  challenge: string;
  flags?: number;
  signCount?: number;
}) {
  const keyPair = (await crypto.subtle.generateKey(
    { name: "ECDSA", namedCurve: "P-256" },
    true,
    ["sign", "verify"],
  )) as CryptoKeyPair;
  const jwk = (await crypto.subtle.exportKey("jwk", keyPair.publicKey)) as JsonWebKey;
  const coseKey = encodeCbor(
    new Map<number, unknown>([
      [1, 2], // EC2
      [3, COSE_ALG_ES256],
      [-1, 1], // P-256
      [-2, fromBase64url(jwk.x!)],
      [-3, fromBase64url(jwk.y!)],
    ]),
  );

  const credentialIdBytes = crypto.getRandomValues(new Uint8Array(16));
  const credentialId = base64url(credentialIdBytes);
  const rpIdHash = new Uint8Array(
    await crypto.subtle.digest("SHA-256", new TextEncoder().encode(opts.rpId)),
  );
  const flags = opts.flags ?? (0x01 | 0x04 | 0x08 | 0x10 | 0x40); // UP|UV|BE|BS|AT
  const sc = opts.signCount ?? 0;
  const header = new Uint8Array([
    flags,
    (sc >>> 24) & 0xff,
    (sc >>> 16) & 0xff,
    (sc >>> 8) & 0xff,
    sc & 0xff,
  ]);
  const aaguid = new Uint8Array(16);
  const idLen = new Uint8Array([(credentialIdBytes.length >> 8) & 0xff, credentialIdBytes.length & 0xff]);
  const authData = concat(rpIdHash, header, aaguid, idLen, credentialIdBytes, coseKey);
  const attestationObject = encodeCbor(
    new Map<string, unknown>([
      ["fmt", "none"],
      ["attStmt", new Map()],
      ["authData", authData],
    ]),
  );
  const clientDataJSON = base64url(
    new TextEncoder().encode(
      JSON.stringify({ type: "webauthn.create", challenge: opts.challenge, origin: opts.origin }),
    ),
  );

  return {
    keyPair,
    credentialId,
    registration: {
      id: credentialId,
      type: "public-key" as const,
      response: {
        clientDataJSON,
        attestationObject: base64url(attestationObject),
        transports: ["internal", "hybrid"],
      },
    },
  };
}

async function signEs256Assertion(opts: {
  privateKey: CryptoKey;
  credentialId: string;
  rpId: string;
  origin: string;
  challenge: string;
  flags?: number;
  signCount?: number;
  type?: string;
}) {
  const rpIdHash = new Uint8Array(
    await crypto.subtle.digest("SHA-256", new TextEncoder().encode(opts.rpId)),
  );
  const flags = opts.flags ?? (0x01 | 0x04 | 0x10); // UP|UV|BS
  const sc = opts.signCount ?? 0;
  const authData = concat(
    rpIdHash,
    new Uint8Array([
      flags,
      (sc >>> 24) & 0xff,
      (sc >>> 16) & 0xff,
      (sc >>> 8) & 0xff,
      sc & 0xff,
    ]),
  );
  const clientDataBytes = new TextEncoder().encode(
    JSON.stringify({
      type: opts.type ?? "webauthn.get",
      challenge: opts.challenge,
      origin: opts.origin,
    }),
  );
  const clientDataHash = new Uint8Array(await crypto.subtle.digest("SHA-256", clientDataBytes));
  const signedData = concat(authData, clientDataHash);
  const p1363 = new Uint8Array(
    await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, opts.privateKey, signedData),
  );
  const der = p1363ToDer(p1363);

  return {
    id: opts.credentialId,
    type: "public-key" as const,
    response: {
      clientDataJSON: base64url(clientDataBytes),
      authenticatorData: base64url(authData),
      signature: base64url(der),
      userHandle: null,
    },
  };
}

describe("WebAuthn passkey verification", () => {
  const ORIGIN = "https://trips.example.com";
  const RP_ID = "trips.example.com";

  it("verifies ES256 (P-256) registration and authentication with DER signatures", async () => {
    const regChallenge = "reg-challenge-1234567890";
    const built = await buildEs256Passkey({ rpId: RP_ID, origin: ORIGIN, challenge: regChallenge });

    const reg = await verifyRegistrationResponse({
      credential: built.registration,
      expectedChallengeHash: await sha256Hex(regChallenge),
      expectedOrigin: ORIGIN,
      expectedRpId: RP_ID,
    });
    expect(reg.credentialId).toBe(built.credentialId);
    expect(reg.algorithm).toBe(COSE_ALG_ES256);
    expect(reg.backedUp).toBe(true);
    expect(reg.transports).toEqual(["internal", "hybrid"]);

    // Synced passkeys report 0 -> 0 signCount, which is valid per WebAuthn §7.2.
    const authChallenge = "auth-challenge-abcdef";
    const assertion = await signEs256Assertion({
      privateKey: built.keyPair.privateKey,
      credentialId: built.credentialId,
      rpId: RP_ID,
      origin: ORIGIN,
      challenge: authChallenge,
      signCount: 0,
    });
    const verified = await verifyAuthenticationResponse({
      credential: assertion,
      expectedChallengeHash: await sha256Hex(authChallenge),
      expectedOrigin: ORIGIN,
      expectedRpId: RP_ID,
      storedPublicKeyCose: reg.publicKeyCose,
      storedAlgorithm: reg.algorithm,
      storedSignCount: 0,
    });
    expect(verified).toEqual({ newSignCount: 0, backedUp: true, userVerified: true });
  });

  it("verifies RS256 (RSA-2048) registration and authentication", async () => {
    const keyPair = (await crypto.subtle.generateKey(
      {
        name: "RSASSA-PKCS1-v1_5",
        modulusLength: 2048,
        publicExponent: new Uint8Array([1, 0, 1]),
        hash: "SHA-256",
      },
      true,
      ["sign", "verify"],
    )) as CryptoKeyPair;
    const jwk = (await crypto.subtle.exportKey("jwk", keyPair.publicKey)) as JsonWebKey;
    const coseKey = encodeCbor(
      new Map<number, unknown>([
        [1, 3], // RSA
        [3, COSE_ALG_RS256],
        [-1, fromBase64url(jwk.n!)],
        [-2, fromBase64url(jwk.e!)],
      ]),
    );
    const credBytes = crypto.getRandomValues(new Uint8Array(16));
    const credId = base64url(credBytes);
    const rpIdHash = new Uint8Array(
      await crypto.subtle.digest("SHA-256", new TextEncoder().encode(RP_ID)),
    );
    const authData = concat(
      rpIdHash,
      new Uint8Array([0x01 | 0x40, 0, 0, 0, 1]),
      new Uint8Array(16),
      new Uint8Array([0, credBytes.length]),
      credBytes,
      coseKey,
    );
    const attObj = encodeCbor(
      new Map<string, unknown>([
        ["fmt", "none"],
        ["attStmt", new Map()],
        ["authData", authData],
      ]),
    );
    const reg = await verifyRegistrationResponse({
      credential: {
        id: credId,
        type: "public-key",
        response: {
          clientDataJSON: base64url(
            new TextEncoder().encode(
              JSON.stringify({ type: "webauthn.create", challenge: "rsa-c1", origin: ORIGIN }),
            ),
          ),
          attestationObject: base64url(attObj),
        },
      },
      expectedChallenge: "rsa-c1",
      expectedOrigin: ORIGIN,
      expectedRpId: RP_ID,
    });
    expect(reg.algorithm).toBe(COSE_ALG_RS256);
    expect(reg.signCount).toBe(1);

    const getAuthData = concat(rpIdHash, new Uint8Array([0x01, 0, 0, 0, 2]));
    const clientDataBytes = new TextEncoder().encode(
      JSON.stringify({ type: "webauthn.get", challenge: "rsa-c2", origin: ORIGIN }),
    );
    const signedData = concat(
      getAuthData,
      new Uint8Array(await crypto.subtle.digest("SHA-256", clientDataBytes)),
    );
    const sig = new Uint8Array(
      await crypto.subtle.sign({ name: "RSASSA-PKCS1-v1_5" }, keyPair.privateKey, signedData),
    );
    const auth = await verifyAuthenticationResponse({
      credential: {
        id: credId,
        type: "public-key",
        response: {
          clientDataJSON: base64url(clientDataBytes),
          authenticatorData: base64url(getAuthData),
          signature: base64url(sig),
        },
      },
      expectedChallenge: "rsa-c2",
      expectedOrigin: ORIGIN,
      expectedRpId: RP_ID,
      storedPublicKeyCose: reg.publicKeyCose,
      storedAlgorithm: reg.algorithm,
      storedSignCount: 1,
    });
    expect(auth.newSignCount).toBe(2);
  });

  it("rejects tampered origin, wrong rpId, wrong challenge, missing UP flag, and signCount rollback", async () => {
    const built = await buildEs256Passkey({ rpId: RP_ID, origin: ORIGIN, challenge: "c-reg" });
    const reg = await verifyRegistrationResponse({
      credential: built.registration,
      expectedChallenge: "c-reg",
      expectedOrigin: ORIGIN,
      expectedRpId: RP_ID,
    });

    const goodAssertion = await signEs256Assertion({
      privateKey: built.keyPair.privateKey,
      credentialId: built.credentialId,
      rpId: RP_ID,
      origin: ORIGIN,
      challenge: "c-auth",
      signCount: 5,
    });

    // Wrong origin
    await expect(
      verifyAuthenticationResponse({
        credential: goodAssertion,
        expectedChallenge: "c-auth",
        expectedOrigin: "https://evil.example.com",
        expectedRpId: RP_ID,
        storedPublicKeyCose: reg.publicKeyCose,
        storedAlgorithm: reg.algorithm,
        storedSignCount: 4,
      }),
    ).rejects.toThrow(WebAuthnError);

    // Wrong rpId
    await expect(
      verifyAuthenticationResponse({
        credential: goodAssertion,
        expectedChallenge: "c-auth",
        expectedOrigin: ORIGIN,
        expectedRpId: "other.example.com",
        storedPublicKeyCose: reg.publicKeyCose,
        storedAlgorithm: reg.algorithm,
        storedSignCount: 4,
      }),
    ).rejects.toThrow(WebAuthnError);

    // Wrong challenge
    await expect(
      verifyAuthenticationResponse({
        credential: goodAssertion,
        expectedChallenge: "different-challenge",
        expectedOrigin: ORIGIN,
        expectedRpId: RP_ID,
        storedPublicKeyCose: reg.publicKeyCose,
        storedAlgorithm: reg.algorithm,
        storedSignCount: 4,
      }),
    ).rejects.toThrow(WebAuthnError);

    // Non-advancing signCount (5 <= 5)
    await expect(
      verifyAuthenticationResponse({
        credential: goodAssertion,
        expectedChallenge: "c-auth",
        expectedOrigin: ORIGIN,
        expectedRpId: RP_ID,
        storedPublicKeyCose: reg.publicKeyCose,
        storedAlgorithm: reg.algorithm,
        storedSignCount: 5,
      }),
    ).rejects.toThrow(WebAuthnError);

    // Missing UP flag (flags = 0x00)
    const noUp = await signEs256Assertion({
      privateKey: built.keyPair.privateKey,
      credentialId: built.credentialId,
      rpId: RP_ID,
      origin: ORIGIN,
      challenge: "c-noup",
      flags: 0x00,
    });
    await expect(
      verifyAuthenticationResponse({
        credential: noUp,
        expectedChallenge: "c-noup",
        expectedOrigin: ORIGIN,
        expectedRpId: RP_ID,
        storedPublicKeyCose: reg.publicKeyCose,
        storedAlgorithm: reg.algorithm,
        storedSignCount: 0,
      }),
    ).rejects.toThrow(WebAuthnError);
  });
});
