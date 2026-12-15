const FALLBACK_BASE_ORIGIN = "https://app.invalid";

function resolveBaseOrigin(baseOrigin?: string): string {
  if (!baseOrigin) return FALLBACK_BASE_ORIGIN;
  try {
    const parsed = new URL(baseOrigin);
    if ((parsed.protocol === "https:" || parsed.protocol === "http:") && parsed.origin !== "null") {
      return parsed.origin;
    }
  } catch {
    // Fall through to synthetic origin.
  }
  return FALLBACK_BASE_ORIGIN;
}

/**
 * Validates that a redirect target is a safe same-origin absolute path.
 * Anything else (protocol-relative URLs, backslashes, ASCII control characters,
 * `/auth/` or `/invite/` prefixes, overly long paths, or anything resolving to
 * a different origin) falls back to `"/"`.
 */
export function safeNextPath(next: string | null | undefined, baseOrigin?: string): string {
  if (
    typeof next !== "string" ||
    !next.startsWith("/") ||
    next.startsWith("//") ||
    next.includes("\\")
  ) {
    return "/";
  }
  // Browsers strip tab/CR/LF while parsing a URL, so "/\t/evil.example"
  // would become the protocol-relative "//evil.example". Refuse every
  // control character outright.
  // biome-ignore lint/suspicious/noControlCharactersInRegex: intentionally rejects control characters in redirect paths
  if (/[\u0000-\u001f\u007f]/.test(next)) return "/";
  if (next.startsWith("/auth/") || next.startsWith("/invite/")) return "/";
  if (next.length > 512) return "/";

  const origin = resolveBaseOrigin(baseOrigin);
  try {
    const resolved = new URL(next, origin);
    if (
      resolved.origin !== origin ||
      resolved.pathname.startsWith("//") ||
      resolved.pathname.startsWith("/auth/") ||
      resolved.pathname.startsWith("/invite/")
    ) {
      return "/";
    }
  } catch {
    return "/";
  }
  return next;
}
