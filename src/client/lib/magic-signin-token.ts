import { safeNextPath } from "../../shared/safe-next-path.js";

export const MAGIC_SIGNIN_PATH = "/magic-signin";

/**
 * Reads the one-time magic sign-in token from `#<token>` and immediately strips
 * it from the address bar and history before React renders. Because URL
 * fragments never leave the browser, email link-preview scanners cannot consume
 * the token and the token never appears in server/proxy logs.
 */
export function takeMagicSignInToken(
  loc: Location = window.location,
  hist: History = window.history,
): { token: string | null; next: string } {
  if (loc.pathname !== MAGIC_SIGNIN_PATH) return { token: null, next: "/" };
  const raw = loc.hash.startsWith("#") ? loc.hash.slice(1) : "";
  const params = new URLSearchParams(loc.search);
  const next = safeNextPath(params.get("next"), loc.origin);
  hist.replaceState(hist.state, "", MAGIC_SIGNIN_PATH);
  if (raw === "") return { token: null, next };
  try {
    return { token: decodeURIComponent(raw), next };
  } catch {
    return { token: null, next };
  }
}
