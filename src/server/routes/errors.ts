import { AiQuotaError } from "../repos/ai-usage.js";
import { UpgradeRequiredError } from "../repos/billing.js";
import { ZodError } from "zod";
import {
  ConflictError,
  ForbiddenError,
  NotFoundError,
  RateLimitError,
  TenantScopeError,
  ValidationError,
} from "../repos/base.js";
import { AuthError, HouseholdAccessError, NoHouseholdError } from "../auth.js";

export type MappedError = {
  status: 400 | 401 | 402 | 403 | 404 | 409 | 429 | 500;
  body: { error: string; details?: unknown; code?: string; feature?: string };
};

/**
 * The one place that decides which HTTP status a thrown error becomes.
 * `createApp`'s `app.onError` funnels every route's thrown/rejected error
 * through this, so there is exactly one status-mapping decision in the
 * codebase rather than one inline per route. JSON body parsing goes through
 * `readJsonBody` in `routes/request.ts`, which converts parse failures into
 * `ValidationError` so they flow through `app.onError` without exposing raw
 * `SyntaxError` messages; routes still handle `safeParse` Zod-schema failures
 * inline when they need route-specific error labels.
 *
 * TenantScopeError intentionally gets a generic body: its `.message` is
 * written for logs/grep (see base.ts's `logScopeBug`), not for a client, and
 * surfacing it would hand back exactly the kind of internal detail — which
 * table, which query shape — a scope bug must never disclose over HTTP.
 *
 * This function stays PURE and stays lossy on purpose — it decides a status
 * and a client-safe body, nothing else. It used to be the whole story, which
 * meant a 500's cause was simply dropped on the floor (issue #8). It is not
 * any more: `app.onError` in index.ts logs the full cause — name, message,
 * stack, `cause` chain — through the structured logger BEFORE returning what
 * this returns. Full detail in the logs, generic body in the response; the
 * asymmetry is the design, and the tests for it live in
 * tests/server/logging.test.ts.
 */
export function mapError(err: unknown): MappedError {
  if (err instanceof UpgradeRequiredError) {
    return {
      status: 402,
      body: { error: err.message, code: "upgrade_required", feature: err.feature },
    };
  }
  if (err instanceof AiQuotaError) return { status: 429, body: { error: err.message } };
  if (err instanceof RateLimitError) return { status: 429, body: { error: err.message } };
  // HouseholdAccessError before AuthError: it's a subclass, and the household
  // selection failure it represents is an authorization problem (403), not
  // an authentication one — every *other* AuthError (missing/invalid token,
  // no membership at all, ambiguous membership) still maps to 401.
  if (err instanceof HouseholdAccessError) {
    return { status: 403, body: { error: "Forbidden" } };
  }
  // Signed in with a valid session but a member of no household: 403 with a
  // code the client turns into "create or join a household", not the 401 that
  // would send them round the sign-in loop forever.
  if (err instanceof NoHouseholdError) {
    return { status: 403, body: { error: "No household", code: "no_household" } };
  }
  if (err instanceof AuthError) {
    return { status: 401, body: { error: "Unauthorized" } };
  }
  if (err instanceof ForbiddenError) {
    return { status: 403, body: { error: "Forbidden" } };
  }
  if (err instanceof NotFoundError) {
    return { status: 404, body: { error: "Not found" } };
  }
  if (err instanceof ValidationError) {
    return { status: 400, body: { error: err.message } };
  }
  // Like ValidationError, the message is surfaced verbatim — a conflict is the
  // one case where the server knows something the caller does not, and the
  // client is meant to show it and offer to proceed anyway.
  if (err instanceof ConflictError) {
    return { status: 409, body: { error: err.message } };
  }
  if (err instanceof TenantScopeError) {
    return { status: 500, body: { error: "Internal error" } };
  }
  if (err instanceof ZodError) {
    return { status: 400, body: { error: "Invalid request", details: err.issues } };
  }
  return { status: 500, body: { error: "Internal error" } };
}
