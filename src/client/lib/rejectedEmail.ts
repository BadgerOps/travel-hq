import type { api as defaultApi } from "../api/client.js";
import type { HouseholdSettings } from "../api/types.js";

export type RejectionGuidance = {
  /** Plain-language explanation and next-step guidance for the user. */
  summary: string;
  /** Whether adding the exact sender address to senderAllowlist can resolve this rejection. */
  canAllowSender: boolean;
  /**
   * True when Cloudflare omitted an authentication verdict and aligned DKIM
   * fallback requires an exact email address (a bare domain entry is not enough).
   */
  requireExactMatch: boolean;
  /** Original backend error string, if any, for expandable technical details. */
  rawError: string | null;
};

/**
 * Normalizes a sender string to a lowercase exact email address, or null if
 * the string is not a valid bare email address.
 */
export function normalizeSenderAddress(from: string): string | null {
  let trimmed = from.trim();
  if (trimmed.startsWith("<") && trimmed.endsWith(">")) {
    trimmed = trimmed.slice(1, -1).trim();
  }
  const normalized = trimmed.toLowerCase();
  if (normalized === "" || /\s/.test(normalized)) return null;
  const at = normalized.indexOf("@");
  if (at <= 0 || at !== normalized.lastIndexOf("@") || at === normalized.length - 1) {
    return null;
  }
  return normalized;
}

/**
 * Mirrors `senderAllowed` / `exactSenderAllowed` from `src/server/ingest.ts`.
 * When `requireExact` is true, only an exact email-address entry counts.
 */
export function isSenderInAllowlist(
  from: string,
  allowlist: readonly string[],
  requireExact = false,
): boolean {
  const address = normalizeSenderAddress(from);
  if (!address) return false;
  const domain = address.slice(address.indexOf("@") + 1);
  return allowlist.some((rawEntry) => {
    const entry = rawEntry.trim().toLowerCase();
    if (!entry) return false;
    if (entry.includes("@")) return entry === address;
    if (requireExact) return false;
    return domain === entry || domain.endsWith(`.${entry}`);
  });
}

/**
 * Maps raw semicolon-delimited rejection strings emitted by `verifySender` and
 * `verifyAlignedDkim` in `src/server/ingest.ts` into plain-language guidance.
 */
export function describeRejection(from: string, rawError: string | null): RejectionGuidance {
  const sender = normalizeSenderAddress(from) ?? (from.trim() || "This sender");
  const normalizedError = (rawError ?? "").trim();
  const lower = normalizedError.toLowerCase();
  const hasValidAddress = normalizeSenderAddress(from) !== null;

  const notAllowlisted = lower.includes("not on the household allowlist");
  const exactEntryRequired = lower.includes("requires an exact-address allowlist entry");
  const dmarcSpfFailed = lower.includes("did not pass dmarc/spf");
  const dkimFailed =
    !exactEntryRequired &&
    (lower.includes("dkim") || lower.includes("outer from must be one address"));

  if (notAllowlisted && dmarcSpfFailed) {
    return {
      summary: `Blocked because ${sender} is not on your household allowlist and did not pass DMARC or SPF email authentication. Allow this sender, then re-forward the confirmation directly from a verified mail provider.`,
      canAllowSender: hasValidAddress,
      requireExactMatch: false,
      rawError: normalizedError || null,
    };
  }

  if (notAllowlisted) {
    return {
      summary: `Blocked because ${sender} is not on your household allowlist. Allow this sender, then re-forward the confirmation so Travel HQ can extract it.`,
      canAllowSender: hasValidAddress,
      requireExactMatch: false,
      rawError: normalizedError || null,
    };
  }

  if (exactEntryRequired) {
    return {
      summary: `Blocked because email authentication could not be verified for a domain-only allowlist entry. Allow the exact address ${sender}, then re-forward the confirmation so Travel HQ can extract it.`,
      canAllowSender: hasValidAddress,
      requireExactMatch: true,
      rawError: normalizedError || null,
    };
  }

  if (dmarcSpfFailed) {
    return {
      summary: `Blocked because ${sender} failed DMARC or SPF email authentication. Forward the confirmation directly from your mail provider instead of an unauthenticated relay, then re-forward it.`,
      canAllowSender: false,
      requireExactMatch: false,
      rawError: normalizedError || null,
    };
  }

  if (dkimFailed) {
    return {
      summary: `Blocked because Travel HQ could not verify a valid aligned DKIM signature for ${sender}. Forward the confirmation directly from your mail provider so the message stays DKIM-signed, then re-forward it.`,
      canAllowSender: false,
      requireExactMatch: false,
      rawError: normalizedError || null,
    };
  }

  return {
    summary:
      "This email was blocked before extraction. Review your household ingest settings and re-forward the confirmation once resolved.",
    canAllowSender: false,
    requireExactMatch: false,
    rawError: normalizedError || null,
  };
}

export type AllowSenderResult = {
  address: string;
  alreadyAllowed: boolean;
  settings: HouseholdSettings;
};

/**
 * Reads current household settings via GET /api/settings, appends the
 * normalized exact sender address if not already present, and persists via
 * PUT /api/settings.
 */
export async function allowSenderViaSettings(
  api: Pick<typeof defaultApi, "settings">,
  from: string,
): Promise<AllowSenderResult> {
  const address = normalizeSenderAddress(from);
  if (!address) {
    throw new Error("Could not determine a valid sender email address.");
  }
  const current = await api.settings.get();
  const existingExact = current.senderAllowlist.some(
    (entry) => entry.trim().toLowerCase() === address,
  );
  if (existingExact) {
    return { address, alreadyAllowed: true, settings: current };
  }
  const nextAllowlist = [...current.senderAllowlist, address];
  const updated = await api.settings.update({ senderAllowlist: nextAllowlist });
  return { address, alreadyAllowed: false, settings: updated };
}
