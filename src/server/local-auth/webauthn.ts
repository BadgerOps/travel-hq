import { base64url, sha256Hex, timingSafeEqual } from "../oidc/tokens.js";

/**
 * WebAuthn (Passkeys) server verification built directly on WebCrypto so the
 * Worker needs zero external CBOR/Node dependencies.
 *
 * Supports the two universal passkey algorithms:
 *   - ES256 (COSE alg -7, P-256 ECDSA + SHA-256): Apple Face ID/Touch ID,
 *     iCloud Keychain, Android/Google Password Manager, 1Password, Bitwarden.
 *   - RS256 (COSE alg -257, RSASSA-PKCS1-v1_5 + SHA-256): Windows Hello and
 *     older platform/hardware TPM authenticators.
 *
 * Attestation is requested as `"none"` (standard for consumer passkeys) and
 * verification checks every WebAuthn L2/L3 invariant: clientDataJSON type,
 * constant-time challenge match, strict origin match, SHA-256 rpIdHash match,
 * User Present (UP) flag, cryptographic assertion signature over
 * `authData || sha256(clientDataJSON)`, and monotonic signCount replay check.
 */

export const COSE_ALG_ES256 = -7;
export const COSE_ALG_RS256 = -257;
export const SUPPORTED_ALGS = [COSE_ALG_ES256, COSE_ALG_RS256] as const;

export class WebAuthnError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "WebAuthnError";
  }
}

export function fromBase64url(text: string): Uint8Array<ArrayBuffer> {
  if (!/^[A-Za-z0-9_-]+$/.test(text)) {
    throw new WebAuthnError("Invalid base64url encoding");
  }
  const padded = text
    .replace(/-/g, "+")
    .replace(/_/g, "/")
    .padEnd(Math.ceil(text.length / 4) * 4, "=");
  let binary: string;
  try {
    binary = atob(padded);
  } catch {
    throw new WebAuthnError("Invalid base64url encoding");
  }
  const bytes = new Uint8Array(new ArrayBuffer(binary.length));
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

export function rpIdFromOrigin(origin: string): string {
  return new URL(origin).hostname;
}

export function defaultPasskeyName(userAgent: string | null): string {
  if (!userAgent) return "Passkey";
  if (/iPhone/i.test(userAgent)) return "iPhone passkey";
  if (/iPad/i.test(userAgent)) return "iPad passkey";
  if (/Macintosh|Mac OS X/i.test(userAgent)) return "Mac passkey";
  if (/Android/i.test(userAgent)) return "Android passkey";
  if (/Windows/i.test(userAgent)) return "Windows passkey";
  if (/Linux/i.test(userAgent)) return "Linux passkey";
  return "Passkey";
}

// ------------------------------------------------------------------- CBOR

type CborValue =
  | number
  | boolean
  | null
  | Uint8Array
  | string
  | CborValue[]
  | Map<number | string, CborValue>;

const MAX_CBOR_DEPTH = 12;

/**
 * Minimal RFC 8949 CBOR decoder covering the subset used by WebAuthn
 * `attestationObject` and COSE public keys. Returns the decoded value and the
 * exact byte offset immediately after it, so callers can slice out the raw
 * COSE key bytes verbatim.
 */
export function decodeCborFirst(
  data: Uint8Array,
  startOffset = 0,
): { value: CborValue; endOffset: number } {
  let offset = startOffset;

  function readUint(additional: number): number {
    if (additional < 24) return additional;
    if (additional === 24) {
      if (offset + 1 > data.length) throw new WebAuthnError("Truncated CBOR uint8");
      return data[offset++]!;
    }
    if (additional === 25) {
      if (offset + 2 > data.length) throw new WebAuthnError("Truncated CBOR uint16");
      const val = (data[offset]! << 8) | data[offset + 1]!;
      offset += 2;
      return val;
    }
    if (additional === 26) {
      if (offset + 4 > data.length) throw new WebAuthnError("Truncated CBOR uint32");
      const val =
        ((data[offset]! << 24) |
          (data[offset + 1]! << 16) |
          (data[offset + 2]! << 8) |
          data[offset + 3]!) >>>
        0;
      offset += 4;
      return val;
    }
    throw new WebAuthnError(`Unsupported CBOR length encoding: ${additional}`);
  }

  function readItem(depth: number): CborValue {
    if (depth > MAX_CBOR_DEPTH) throw new WebAuthnError("CBOR nesting too deep");
    if (offset >= data.length) throw new WebAuthnError("Unexpected end of CBOR data");
    const initial = data[offset++]!;
    const major = initial >> 5;
    const additional = initial & 0x1f;

    switch (major) {
      case 0: // unsigned integer
        return readUint(additional);
      case 1: // negative integer
        return -1 - readUint(additional);
      case 2: {
        // byte string
        const len = readUint(additional);
        if (offset + len > data.length) throw new WebAuthnError("Truncated CBOR byte string");
        const slice = data.slice(offset, offset + len);
        offset += len;
        return slice;
      }
      case 3: {
        // UTF-8 text string
        const len = readUint(additional);
        if (offset + len > data.length) throw new WebAuthnError("Truncated CBOR text string");
        const text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(
          data.subarray(offset, offset + len),
        );
        offset += len;
        return text;
      }
      case 4: {
        // array
        const len = readUint(additional);
        if (len > 128) throw new WebAuthnError("CBOR array too large");
        const arr: CborValue[] = [];
        for (let i = 0; i < len; i++) arr.push(readItem(depth + 1));
        return arr;
      }
      case 5: {
        // map
        const len = readUint(additional);
        if (len > 128) throw new WebAuthnError("CBOR map too large");
        const map = new Map<number | string, CborValue>();
        for (let i = 0; i < len; i++) {
          const key = readItem(depth + 1);
          if (typeof key !== "number" && typeof key !== "string") {
            throw new WebAuthnError("Unsupported CBOR map key type");
          }
          map.set(key, readItem(depth + 1));
        }
        return map;
      }
      case 7: // simple values
        if (additional === 20) return false;
        if (additional === 21) return true;
        if (additional === 22 || additional === 23) return null;
        throw new WebAuthnError(`Unsupported CBOR simple value: ${additional}`);
      default:
        throw new WebAuthnError(`Unsupported CBOR major type: ${major}`);
    }
  }

  const value = readItem(0);
  return { value, endOffset: offset };
}

// ------------------------------------------------------------ clientData & authData

type ClientData = {
  type?: unknown;
  challenge?: unknown;
  origin?: unknown;
  crossOrigin?: unknown;
};

async function verifyClientData(
  clientDataJSONB64: string,
  expectedType: "webauthn.create" | "webauthn.get",
  challengeCheck: { expectedChallenge?: string; expectedChallengeHash?: string },
  expectedOrigin: string,
): Promise<Uint8Array<ArrayBuffer>> {
  const bytes = fromBase64url(clientDataJSONB64);
  let parsed: ClientData;
  try {
    parsed = JSON.parse(
      new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(bytes),
    ) as ClientData;
  } catch {
    throw new WebAuthnError("Invalid clientDataJSON");
  }
  if (parsed.type !== expectedType) {
    throw new WebAuthnError("Unexpected WebAuthn ceremony type");
  }
  if (typeof parsed.challenge !== "string" || parsed.challenge.length === 0) {
    throw new WebAuthnError("WebAuthn challenge mismatch");
  }
  if (challengeCheck.expectedChallengeHash !== undefined) {
    const actualHash = await sha256Hex(parsed.challenge);
    if (!timingSafeEqual(actualHash, challengeCheck.expectedChallengeHash)) {
      throw new WebAuthnError("WebAuthn challenge mismatch");
    }
  } else if (
    challengeCheck.expectedChallenge === undefined ||
    !timingSafeEqual(parsed.challenge, challengeCheck.expectedChallenge)
  ) {
    throw new WebAuthnError("WebAuthn challenge mismatch");
  }
  if (parsed.origin !== expectedOrigin) {
    throw new WebAuthnError("WebAuthn origin mismatch");
  }
  if (parsed.crossOrigin === true) {
    throw new WebAuthnError("Cross-origin WebAuthn ceremonies are not allowed");
  }
  return bytes;
}

type ParsedAuthData = {
  rpIdHash: Uint8Array;
  userPresent: boolean;
  userVerified: boolean;
  backupEligible: boolean;
  backedUp: boolean;
  attestedCredentialData: boolean;
  signCount: number;
  credentialId?: Uint8Array;
  publicKeyCose?: Uint8Array;
};

function parseAuthData(authData: Uint8Array): ParsedAuthData {
  if (authData.length < 37) throw new WebAuthnError("Authenticator data is too short");
  const rpIdHash = authData.subarray(0, 32);
  const flags = authData[32]!;
  const signCount =
    ((authData[33]! << 24) | (authData[34]! << 16) | (authData[35]! << 8) | authData[36]!) >>> 0;

  const parsed: ParsedAuthData = {
    rpIdHash,
    userPresent: (flags & 0x01) !== 0,
    userVerified: (flags & 0x04) !== 0,
    backupEligible: (flags & 0x08) !== 0,
    backedUp: (flags & 0x10) !== 0,
    attestedCredentialData: (flags & 0x40) !== 0,
    signCount,
  };

  if (parsed.attestedCredentialData) {
    // 16-byte AAGUID + 2-byte credentialIdLength
    if (authData.length < 37 + 18) {
      throw new WebAuthnError("Attested credential data is truncated");
    }
    const idLen = (authData[53]! << 8) | authData[54]!;
    if (idLen === 0 || idLen > 1023 || 55 + idLen >= authData.length) {
      throw new WebAuthnError("Invalid credential ID length");
    }
    parsed.credentialId = authData.slice(55, 55 + idLen);
    const coseStart = 55 + idLen;
    const { endOffset } = decodeCborFirst(authData, coseStart);
    parsed.publicKeyCose = authData.slice(coseStart, endOffset);
  }

  return parsed;
}

async function verifyRpIdHash(rpIdHash: Uint8Array, expectedRpId: string): Promise<void> {
  const expected = new Uint8Array(
    await crypto.subtle.digest("SHA-256", new TextEncoder().encode(expectedRpId)),
  );
  if (!timingSafeEqual(base64url(rpIdHash), base64url(expected))) {
    throw new WebAuthnError("WebAuthn RP ID hash mismatch");
  }
}

// ------------------------------------------------------------ COSE public key

type ImportedCoseKey = {
  algorithm: number;
  cryptoKey: CryptoKey;
};

async function importCosePublicKey(coseBytes: Uint8Array): Promise<ImportedCoseKey> {
  const { value } = decodeCborFirst(coseBytes, 0);
  if (!(value instanceof Map)) throw new WebAuthnError("COSE public key must be a CBOR map");
  const kty = value.get(1);
  const alg = value.get(3);

  if (kty === 2 && alg === COSE_ALG_ES256) {
    const crv = value.get(-1);
    const x = value.get(-2);
    const y = value.get(-3);
    if (
      crv !== 1 ||
      !(x instanceof Uint8Array) ||
      !(y instanceof Uint8Array) ||
      x.length !== 32 ||
      y.length !== 32
    ) {
      throw new WebAuthnError("Invalid ES256 COSE public key");
    }
    const cryptoKey = await crypto.subtle.importKey(
      "jwk",
      { kty: "EC", crv: "P-256", x: base64url(x), y: base64url(y), ext: true },
      { name: "ECDSA", namedCurve: "P-256" },
      false,
      ["verify"],
    );
    return { algorithm: COSE_ALG_ES256, cryptoKey };
  }

  if (kty === 3 && alg === COSE_ALG_RS256) {
    const n = value.get(-1);
    const e = value.get(-2);
    if (
      !(n instanceof Uint8Array) ||
      !(e instanceof Uint8Array) ||
      n.length < 256 ||
      e.length === 0
    ) {
      throw new WebAuthnError("Invalid RS256 COSE public key");
    }
    const cryptoKey = await crypto.subtle.importKey(
      "jwk",
      { kty: "RSA", n: base64url(n), e: base64url(e), ext: true },
      { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
      false,
      ["verify"],
    );
    return { algorithm: COSE_ALG_RS256, cryptoKey };
  }

  throw new WebAuthnError(`Unsupported passkey algorithm: ${String(alg)}`);
}

/**
 * WebAuthn authenticators encode ECDSA signatures in ASN.1 DER
 * (`SEQUENCE { INTEGER r, INTEGER s }`), whereas WebCrypto's ECDSA `verify`
 * expects raw IEEE P1363 concatenation (`r || s`, 64 bytes for P-256).
 */
export function derEcdsaToP1363(der: Uint8Array, partLen = 32): Uint8Array<ArrayBuffer> {
  if (der.length === partLen * 2 && der[0] !== 0x30) {
    // Already raw P1363
    const out = new Uint8Array(new ArrayBuffer(der.length));
    out.set(der);
    return out;
  }
  let i = 0;
  if (der[i++] !== 0x30) throw new WebAuthnError("Invalid DER signature header");
  let seqLen = der[i++]!;
  if (seqLen & 0x80) {
    const lenBytes = seqLen & 0x7f;
    if (lenBytes === 0 || lenBytes > 2 || i + lenBytes > der.length) {
      throw new WebAuthnError("Invalid DER sequence length");
    }
    seqLen = 0;
    for (let k = 0; k < lenBytes; k++) seqLen = (seqLen << 8) | der[i++]!;
  }
  if (i + seqLen !== der.length) throw new WebAuthnError("DER signature length mismatch");

  function readInt(): Uint8Array {
    if (der[i++] !== 0x02) throw new WebAuthnError("Expected DER INTEGER");
    const len = der[i++]!;
    if (len === 0 || i + len > der.length) throw new WebAuthnError("Invalid DER integer length");
    let slice = der.subarray(i, i + len);
    i += len;
    // Strip leading sign-extension zero byte(s)
    while (slice.length > partLen && slice[0] === 0x00) slice = slice.subarray(1);
    if (slice.length > partLen) throw new WebAuthnError("DER integer exceeds curve size");
    const padded = new Uint8Array(partLen);
    padded.set(slice, partLen - slice.length);
    return padded;
  }

  const r = readInt();
  const s = readInt();
  if (i !== der.length) throw new WebAuthnError("Trailing bytes in DER signature");
  const out = new Uint8Array(new ArrayBuffer(partLen * 2));
  out.set(r, 0);
  out.set(s, partLen);
  return out;
}

// -------------------------------------------------------- public verify APIs

export type RegistrationCredentialInput = {
  id: string;
  rawId?: string;
  type: "public-key";
  response: {
    clientDataJSON: string;
    attestationObject: string;
    transports?: string[];
  };
};

export type VerifiedRegistration = {
  credentialId: string;
  publicKeyCose: string;
  algorithm: number;
  signCount: number;
  backedUp: boolean;
  transports: string[];
};

const KNOWN_TRANSPORTS = new Set(["usb", "nfc", "ble", "smart-card", "hybrid", "internal"]);

export async function verifyRegistrationResponse(opts: {
  credential: RegistrationCredentialInput;
  expectedChallenge?: string;
  expectedChallengeHash?: string;
  expectedOrigin: string;
  expectedRpId: string;
}): Promise<VerifiedRegistration> {
  await verifyClientData(
    opts.credential.response.clientDataJSON,
    "webauthn.create",
    {
      ...(opts.expectedChallenge !== undefined
        ? { expectedChallenge: opts.expectedChallenge }
        : {}),
      ...(opts.expectedChallengeHash !== undefined
        ? { expectedChallengeHash: opts.expectedChallengeHash }
        : {}),
    },
    opts.expectedOrigin,
  );

  const attestationBytes = fromBase64url(opts.credential.response.attestationObject);
  const { value: attObj } = decodeCborFirst(attestationBytes, 0);
  if (!(attObj instanceof Map)) {
    throw new WebAuthnError("Attestation object must be a CBOR map");
  }
  const authData = attObj.get("authData");
  if (!(authData instanceof Uint8Array)) {
    throw new WebAuthnError("Attestation object missing authData");
  }

  const parsed = parseAuthData(authData);
  await verifyRpIdHash(parsed.rpIdHash, opts.expectedRpId);
  if (!parsed.userPresent) throw new WebAuthnError("Authenticator did not confirm user presence");
  if (!parsed.credentialId || !parsed.publicKeyCose) {
    throw new WebAuthnError("Attestation missing credential public key");
  }

  const credentialId = base64url(parsed.credentialId);
  if (!timingSafeEqual(credentialId, opts.credential.id)) {
    throw new WebAuthnError("Credential ID mismatch");
  }

  // Validate COSE key can actually be imported by WebCrypto before storing it.
  const imported = await importCosePublicKey(parsed.publicKeyCose);
  const transports = (opts.credential.response.transports ?? []).filter((t) =>
    KNOWN_TRANSPORTS.has(t),
  );

  return {
    credentialId,
    publicKeyCose: base64url(parsed.publicKeyCose),
    algorithm: imported.algorithm,
    signCount: parsed.signCount,
    backedUp: parsed.backedUp,
    transports,
  };
}

export type AuthenticationCredentialInput = {
  id: string;
  rawId?: string;
  type: "public-key";
  response: {
    clientDataJSON: string;
    authenticatorData: string;
    signature: string;
    userHandle?: string | null;
  };
};

export type VerifiedAuthentication = {
  newSignCount: number;
  backedUp: boolean;
  userVerified: boolean;
};

export async function verifyAuthenticationResponse(opts: {
  credential: AuthenticationCredentialInput;
  expectedChallenge?: string;
  expectedChallengeHash?: string;
  expectedOrigin: string;
  expectedRpId: string;
  storedPublicKeyCose: string;
  storedAlgorithm: number;
  storedSignCount: number;
}): Promise<VerifiedAuthentication> {
  const clientDataBytes = await verifyClientData(
    opts.credential.response.clientDataJSON,
    "webauthn.get",
    {
      ...(opts.expectedChallenge !== undefined
        ? { expectedChallenge: opts.expectedChallenge }
        : {}),
      ...(opts.expectedChallengeHash !== undefined
        ? { expectedChallengeHash: opts.expectedChallengeHash }
        : {}),
    },
    opts.expectedOrigin,
  );

  const authDataBytes = fromBase64url(opts.credential.response.authenticatorData);
  const parsed = parseAuthData(authDataBytes);
  await verifyRpIdHash(parsed.rpIdHash, opts.expectedRpId);
  if (!parsed.userPresent) throw new WebAuthnError("Authenticator did not confirm user presence");

  // Build signed payload: authenticatorData || SHA-256(clientDataJSON)
  const clientDataHash = new Uint8Array(await crypto.subtle.digest("SHA-256", clientDataBytes));
  const signedData = new Uint8Array(new ArrayBuffer(authDataBytes.length + clientDataHash.length));
  signedData.set(authDataBytes, 0);
  signedData.set(clientDataHash, authDataBytes.length);

  const imported = await importCosePublicKey(fromBase64url(opts.storedPublicKeyCose));
  if (imported.algorithm !== opts.storedAlgorithm) {
    throw new WebAuthnError("Stored passkey algorithm mismatch");
  }

  const rawSig = fromBase64url(opts.credential.response.signature);
  let verified = false;
  if (imported.algorithm === COSE_ALG_ES256) {
    const p1363 = derEcdsaToP1363(rawSig, 32);
    verified = await crypto.subtle.verify(
      { name: "ECDSA", hash: "SHA-256" },
      imported.cryptoKey,
      p1363,
      signedData,
    );
  } else if (imported.algorithm === COSE_ALG_RS256) {
    verified = await crypto.subtle.verify(
      { name: "RSASSA-PKCS1-v1_5" },
      imported.cryptoKey,
      rawSig,
      signedData,
    );
  }
  if (!verified) throw new WebAuthnError("Passkey signature verification failed");

  // Per WebAuthn §7.2: if either counter is non-zero, the new counter must
  // strictly increase; synced passkeys legitimately report 0 -> 0.
  if (
    (parsed.signCount > 0 || opts.storedSignCount > 0) &&
    parsed.signCount <= opts.storedSignCount
  ) {
    throw new WebAuthnError("Passkey counter did not advance (possible cloned authenticator)");
  }

  return {
    newSignCount: parsed.signCount,
    backedUp: parsed.backedUp,
    userVerified: parsed.userVerified,
  };
}
