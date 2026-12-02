import { isJsonAction } from "../routes/request.js";

const SAFE_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);

/**
 * CSRF defence-in-depth for cookie-authenticated requests (#85).
 *
 * SameSite=Lax already keeps the session cookie off cross-site POST/PUT/
 * DELETE. This is the second wall, for the cases Lax does not cover (a
 * same-SITE but different-ORIGIN sibling, an older browser):
 *
 *  - A mutating request carrying `Origin` must carry exactly ours.
 *  - One carrying no `Origin` at all is accepted only when the browser itself
 *    says it is same-origin (`Sec-Fetch-Site`) AND it is a JSON action -- a
 *    content type no HTML form can produce and no cross-origin fetch can send
 *    without a preflight this API never grants (see routes/request.ts).
 *
 * Only applied to session (cookie) requests: an Access JWT header or a test
 * override cannot be attached by a third-party page in the first place.
 */
export function passesCsrfCheck(req: Request, expectedOrigin: string): boolean {
  if (SAFE_METHODS.has(req.method.toUpperCase())) return true;
  const origin = req.headers.get("origin");
  if (origin !== null) return origin === expectedOrigin;
  return req.headers.get("sec-fetch-site") === "same-origin" && isJsonAction(req);
}
