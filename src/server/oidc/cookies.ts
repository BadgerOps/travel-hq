/**
 * Cookie names and (de)serialisation for app-native sign-in.
 *
 * `__Host-` prefix on both: the browser then refuses the cookie unless it is
 * Secure, Path=/ and carries no Domain -- so a sibling subdomain cannot plant
 * or overwrite it (cookie tossing), and it is never sent over plain HTTP.
 * Browsers treat http://localhost as a secure context, so this still works
 * under `wrangler dev`.
 */
export const SESSION_COOKIE = "__Host-thq_session";
export const OIDC_STATE_COOKIE = "__Host-thq_oidc";

export function readCookie(req: Request, name: string): string | undefined {
  const header = req.headers.get("cookie");
  if (!header) return undefined;
  for (const part of header.split(";")) {
    const eq = part.indexOf("=");
    if (eq === -1) continue;
    if (part.slice(0, eq).trim() === name) {
      const value = part.slice(eq + 1).trim();
      return value === "" ? undefined : value;
    }
  }
  return undefined;
}

/**
 * HttpOnly (no script can read it -- an XSS cannot exfiltrate the session),
 * Secure, SameSite=Lax (sent on a top-level navigation back from Google, NOT
 * on a cross-site POST or fetch).
 */
export function setCookie(name: string, value: string, maxAgeSeconds: number): string {
  return `${name}=${value}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=${Math.max(0, Math.floor(maxAgeSeconds))}`;
}

export function clearCookie(name: string): string {
  return `${name}=; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=0`;
}
