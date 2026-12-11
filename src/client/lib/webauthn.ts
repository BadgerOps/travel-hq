/**
 * Browser WebAuthn (Passkeys) helpers. Converts server JSON options
 * (base64url strings) into browser `ArrayBuffer` buffers and serializes the
 * returned `PublicKeyCredential` back to base64url JSON for the server.
 */

export type PasskeyCreationOptionsJson = {
  challenge: string;
  rp: { id: string; name: string };
  user: { id: string; name: string; displayName: string };
  pubKeyCredParams: Array<{ type: "public-key"; alg: number }>;
  timeout?: number;
  attestation?: AttestationConveyancePreference;
  authenticatorSelection?: AuthenticatorSelectionCriteria;
  excludeCredentials?: Array<{
    type: "public-key";
    id: string;
    transports?: AuthenticatorTransport[];
  }>;
};

export type PasskeyRequestOptionsJson = {
  challenge: string;
  rpId?: string;
  timeout?: number;
  userVerification?: UserVerificationRequirement;
  allowCredentials?: Array<{
    type: "public-key";
    id: string;
    transports?: AuthenticatorTransport[];
  }>;
};

export type SerializedRegistrationCredential = {
  id: string;
  rawId: string;
  type: "public-key";
  response: {
    clientDataJSON: string;
    attestationObject: string;
    transports?: string[];
  };
};

export type SerializedAuthenticationCredential = {
  id: string;
  rawId: string;
  type: "public-key";
  response: {
    clientDataJSON: string;
    authenticatorData: string;
    signature: string;
    userHandle: string | null;
  };
};

export function toBase64url(buf: ArrayBuffer | Uint8Array): string {
  const bytes = buf instanceof Uint8Array ? buf : new Uint8Array(buf);
  let binary = "";
  for (let i = 0; i < bytes.length; i++) binary += String.fromCharCode(bytes[i]!);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

export function fromBase64url(text: string): Uint8Array<ArrayBuffer> {
  const padded = text
    .replace(/-/g, "+")
    .replace(/_/g, "/")
    .padEnd(Math.ceil(text.length / 4) * 4, "=");
  const binary = atob(padded);
  const bytes = new Uint8Array(new ArrayBuffer(binary.length));
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

export function supportsPasskeys(): boolean {
  return (
    typeof window !== "undefined" &&
    typeof window.PublicKeyCredential !== "undefined" &&
    typeof navigator !== "undefined" &&
    typeof navigator.credentials?.create === "function" &&
    typeof navigator.credentials?.get === "function"
  );
}

export async function supportsConditionalPasskeys(): Promise<boolean> {
  if (!supportsPasskeys()) return false;
  const pkc = window.PublicKeyCredential as typeof PublicKeyCredential & {
    isConditionalMediationAvailable?: () => Promise<boolean>;
  };
  if (typeof pkc.isConditionalMediationAvailable !== "function") return false;
  try {
    return await pkc.isConditionalMediationAvailable();
  } catch {
    return false;
  }
}

export async function startPasskeyRegistration(
  options: PasskeyCreationOptionsJson,
): Promise<SerializedRegistrationCredential> {
  const publicKey: PublicKeyCredentialCreationOptions = {
    challenge: fromBase64url(options.challenge),
    rp: options.rp,
    user: {
      id: fromBase64url(options.user.id),
      name: options.user.name,
      displayName: options.user.displayName,
    },
    pubKeyCredParams: options.pubKeyCredParams,
    timeout: options.timeout ?? 60_000,
    attestation: options.attestation ?? "none",
    authenticatorSelection: options.authenticatorSelection ?? {
      residentKey: "required",
      requireResidentKey: true,
      userVerification: "preferred",
    },
    excludeCredentials: (options.excludeCredentials ?? []).map((c) => ({
      type: "public-key",
      id: fromBase64url(c.id),
      ...(c.transports ? { transports: c.transports } : {}),
    })),
  };

  const credential = (await navigator.credentials.create({
    publicKey,
  })) as PublicKeyCredential | null;
  if (!credential) throw new DOMException("No passkey was created.", "NotAllowedError");
  const response = credential.response as AuthenticatorAttestationResponse;
  const transports =
    typeof response.getTransports === "function" ? response.getTransports() : undefined;

  return {
    id: credential.id,
    rawId: toBase64url(credential.rawId),
    type: "public-key",
    response: {
      clientDataJSON: toBase64url(response.clientDataJSON),
      attestationObject: toBase64url(response.attestationObject),
      ...(transports && transports.length > 0 ? { transports } : {}),
    },
  };
}

export async function startPasskeyAuthentication(
  options: PasskeyRequestOptionsJson,
  opts: { conditional?: boolean; signal?: AbortSignal } = {},
): Promise<SerializedAuthenticationCredential> {
  const publicKey: PublicKeyCredentialRequestOptions = {
    challenge: fromBase64url(options.challenge),
    ...(options.rpId ? { rpId: options.rpId } : {}),
    timeout: options.timeout ?? 60_000,
    userVerification: options.userVerification ?? "preferred",
    allowCredentials: (options.allowCredentials ?? []).map((c) => ({
      type: "public-key",
      id: fromBase64url(c.id),
      ...(c.transports ? { transports: c.transports } : {}),
    })),
  };

  const credential = (await navigator.credentials.get({
    publicKey,
    ...(opts.conditional ? { mediation: "conditional" as CredentialMediationRequirement } : {}),
    ...(opts.signal ? { signal: opts.signal } : {}),
  })) as PublicKeyCredential | null;
  if (!credential) throw new DOMException("No passkey was selected.", "NotAllowedError");
  const response = credential.response as AuthenticatorAssertionResponse;

  return {
    id: credential.id,
    rawId: toBase64url(credential.rawId),
    type: "public-key",
    response: {
      clientDataJSON: toBase64url(response.clientDataJSON),
      authenticatorData: toBase64url(response.authenticatorData),
      signature: toBase64url(response.signature),
      userHandle: response.userHandle ? toBase64url(response.userHandle) : null,
    },
  };
}

/**
 * Turns noisy WebAuthn DOMExceptions into calm user-facing copy. Returns null
 * when the user explicitly dismissed/cancelled the system passkey sheet.
 */
export function passkeyErrorMessage(err: unknown): string | null {
  if (err instanceof DOMException) {
    if (err.name === "AbortError") return null;
    if (err.name === "NotAllowedError") {
      return "Passkey prompt was cancelled or timed out. Try again when ready.";
    }
    if (err.name === "InvalidStateError") {
      return "A passkey for this device is already saved on your account.";
    }
    if (err.name === "SecurityError") {
      return "Passkeys require a secure HTTPS connection on this domain.";
    }
  }
  return null;
}
