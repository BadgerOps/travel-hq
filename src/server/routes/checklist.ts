import { Hono, type Context } from "hono";
import { z } from "zod";
import { ChecklistRepo } from "../repos/checklist.js";
import type { HouseholdContext } from "../repos/base.js";
import { isValidCalendarDate } from "../time.js";
import type { AppEnv } from "../index.js";
import { authorizeTrip, tripScopeOf } from "../trip-authorization.js";

const createSchema = z
  .object({
    tripId: z.string().min(1),
    label: z.string().min(1),
    personId: z.string().optional(),
    // Mirrors ChecklistRepo.create's own assertCalendarDate. A due date is sorted
    // on and compared against today to render the urgency badge, neither of which
    // survives a free-text date.
    dueOn: z
      .string()
      .refine(isValidCalendarDate, { message: "dueOn must be a well-formed YYYY-MM-DD date" })
      .optional(),
    // The cancellation radar's reminder (#87): idempotent per booking deadline.
    cancelReminderBookingId: z.string().min(1).optional(),
    // The deadline the radar displayed; a mismatch with the stored one is 409.
    expectedCancelBy: z.string().min(1).optional(),
  })
  .refine((v) => (v.cancelReminderBookingId === undefined) === (v.expectedCancelBy === undefined), {
    message: "cancelReminderBookingId and expectedCancelBy must be sent together",
    path: ["expectedCancelBy"],
  });

const updateSchema = z
  .object({
    label: z.string().trim().min(1).optional(),
    personId: z.string().min(1).nullable().optional(),
    dueOn: z
      .string()
      .refine(isValidCalendarDate, { message: "dueOn must be a well-formed YYYY-MM-DD date" })
      .nullable()
      .optional(),
  })
  .refine((v) => v.label !== undefined || v.personId !== undefined || v.dueOn !== undefined, {
    message: "At least one field must be provided",
  });

const doneSchema = z.object({ done: z.boolean() });

/**
 * Keeps checklist queries scoped to the caller's own household while enforcing
 * a read-only role when the caller is a viewer collaborator on a shared trip.
 */
function checklistIdentityOf(c: Context<AppEnv>): HouseholdContext {
  const identity = c.get("identity");
  const scope = tripScopeOf(c);
  if (scope.collaboration && scope.role === "viewer") {
    return { ...identity, role: "viewer" };
  }
  return identity;
}

export const checklist = new Hono<AppEnv>();

checklist.get("/", async (c) => {
  const tripId = c.req.query("tripId");
  let sharedTripAuthorized = false;
  if (tripId) {
    // The trip id lives in the query string, so the path-based trip
    // authorization middleware cannot resolve it.
    await authorizeTrip(c, async () => {}, tripId);
    sharedTripAuthorized = tripScopeOf(c).collaboration?.tripId === tripId;
  }
  const repo = new ChecklistRepo(c.get("db"), checklistIdentityOf(c));
  return c.json(
    tripId ? await repo.listByTrip(tripId, { sharedTripAuthorized }) : await repo.listAll(),
  );
});

checklist.post("/", async (c) => {
  let body: unknown;
  try {
    body = await c.req.json();
  } catch {
    // A JSON.parse-level SyntaxError, not a domain error -- mapError() does
    // not recognize it and its generic fallback would answer 500 for what is
    // plainly a malformed request. Handled here, directly, without echoing
    // the parser's own message. This early return is the ONE thing routes
    // handle locally; everything else belongs to app.onError.
    return c.json({ error: "Invalid JSON body" }, 400);
  }
  const parsed = createSchema.safeParse(body);
  if (!parsed.success) {
    return c.json({ error: "Invalid checklist item", details: parsed.error.issues }, 400);
  }
  // This trip id lives in JSON rather than the URL, so the app-wide
  // trip-scoped middleware cannot resolve it.
  await authorizeTrip(c, async () => {}, parsed.data.tripId);
  const sharedTripAuthorized = tripScopeOf(c).collaboration?.tripId === parsed.data.tripId;
  // No try/catch. An unknown trip/person (NotFoundError, 404) or a viewer
  // role (ForbiddenError, 403) throws here and createApp's app.onError maps
  // it through mapError() -- the single status-mapping decision in the
  // codebase. A local `catch (err) => c.json({ error: String(err) }, 400)`
  // would forward an internal message over HTTP *and* flatten 403/404 into
  // 400. Match routes/trips.ts exactly.
  const repo = new ChecklistRepo(c.get("db"), checklistIdentityOf(c));
  // 201 for a new row; 200 with the existing row when a keyed reminder was
  // already there (a retry, a second tab, another family member).
  const { item, created } = await repo.createIdempotent(parsed.data, { sharedTripAuthorized });
  return c.json(item, created ? 201 : 200);
});

checklist.put("/:id", async (c) => {
  let body: unknown;
  try {
    body = await c.req.json();
  } catch {
    return c.json({ error: "Invalid JSON body" }, 400);
  }
  const parsed = updateSchema.safeParse(body);
  if (!parsed.success) {
    return c.json({ error: "Invalid checklist update", details: parsed.error.issues }, 400);
  }
  const updated = await new ChecklistRepo(c.get("db"), checklistIdentityOf(c)).update(
    c.req.param("id"),
    parsed.data,
  );
  return c.json(updated, 200);
});

checklist.delete("/:id", async (c) => {
  await new ChecklistRepo(c.get("db"), checklistIdentityOf(c)).delete(c.req.param("id"));
  return c.body(null, 204);
});

checklist.put("/:id/done", async (c) => {
  let body: unknown;
  try {
    body = await c.req.json();
  } catch {
    return c.json({ error: "Invalid JSON body" }, 400);
  }
  const parsed = doneSchema.safeParse(body);
  if (!parsed.success) return c.json({ error: "Expected { done: boolean }" }, 400);
  // An unknown/cross-household item id throws NotFoundError -> 404 via
  // app.onError; a viewer throws ForbiddenError -> 403.
  await new ChecklistRepo(c.get("db"), checklistIdentityOf(c)).setDone(
    c.req.param("id"),
    parsed.data.done,
  );
  return c.body(null, 204);
});
