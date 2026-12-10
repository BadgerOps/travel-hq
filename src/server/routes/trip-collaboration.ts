import { Hono } from "hono";
import type { Context } from "hono";
import { z } from "zod";
import type { AppEnv } from "../index.js";
import { COLLABORATOR_ROLES, CollaborativeTripRepo } from "../repos/collaborative-trip.js";
import { BillingRepo } from "../repos/billing.js";
import { appOrigin } from "../oidc/config.js";
import { isJsonAction } from "./request.js";

/**
 * Cross-household trip collaboration (#96).
 *
 * Every mutation here is JSON-only (an HTML form cannot produce it) and runs
 * behind the app-wide Origin/Sec-Fetch-Site CSRF check. All of them act as the
 * caller's OWN household identity -- never as a trip-scoped context -- and
 * CollaborativeTripRepo decides who may do what:
 *
 *   trip household owners/admins   list, invite, revoke invites, change role,
 *                                  remove a collaborating household
 *   collaborating household owner  leave (DELETE its own household id)
 *   redeeming household owner      redeem a /trip-invite#<token> link
 */

async function readJson(
  c: Context<AppEnv>,
): Promise<{ ok: true; body: unknown } | { ok: false; res: Response }> {
  if (!isJsonAction(c.req.raw)) {
    return { ok: false, res: c.json({ error: "This endpoint requires application/json" }, 415) };
  }
  try {
    return { ok: true, body: await c.req.json() };
  } catch {
    return { ok: false, res: c.json({ error: "Invalid JSON body" }, 400) };
  }
}

const inviteSchema = z.object({ role: z.enum(COLLABORATOR_ROLES) }).strict();
const roleSchema = z.object({ role: z.enum(COLLABORATOR_ROLES) }).strict();
// A bearer token travels ONLY in a JSON body: never a path segment or a query
// string, so it cannot land in an HTTP access log or Cloudflare's invocation
// logs. 256 is a generous ceiling on a 43-character base64url token.
const tokenSchema = z.object({ token: z.string().min(16).max(256) }).strict();

function repo(c: Context<AppEnv>) {
  return new CollaborativeTripRepo(c.get("db"), c.get("identity"), c.get("ring"));
}

/** Mounted at /api/trips, behind authorizeTrip. */
export const tripCollaborators = new Hono<AppEnv>();

tripCollaborators.get("/:tripId/collaborators", async (c) =>
  c.json(await repo(c).list(c.req.param("tripId"))),
);

tripCollaborators.post("/:tripId/collaborator-invites", async (c) => {
  const parsed = await readJson(c);
  if (!parsed.ok) return parsed.res;
  const input = inviteSchema.safeParse(parsed.body);
  if (!input.success) return c.json({ error: "Invalid invite", details: input.error.issues }, 400);
  await new BillingRepo(c.get("db"), c.get("identity")).requireFeature(
    c.env,
    "trip_collaboration_host",
  );
  const { invite, token } = await repo(c).createInvite(c.req.param("tripId"), input.data.role);
  // The ONE time the token exists outside a hash. A #fragment is never sent
  // to a server, so the link a household owner pastes into a chat cannot
  // reach anybody's request log.
  return c.json(
    { invite, url: `${appOrigin(c.env, c.req.raw)}/trip-invite#${encodeURIComponent(token)}` },
    201,
  );
});

tripCollaborators.delete("/:tripId/collaborator-invites/:inviteId", async (c) =>
  c.json(await repo(c).revokeInvite(c.req.param("tripId"), c.req.param("inviteId"))),
);

tripCollaborators.put("/:tripId/collaborators/:householdId", async (c) => {
  const parsed = await readJson(c);
  if (!parsed.ok) return parsed.res;
  const input = roleSchema.safeParse(parsed.body);
  if (!input.success) return c.json({ error: "Invalid role", details: input.error.issues }, 400);
  return c.json(
    await repo(c).setRole(c.req.param("tripId"), c.req.param("householdId"), input.data.role),
  );
});

tripCollaborators.delete("/:tripId/collaborators/:householdId", async (c) => {
  await repo(c).removeHousehold(c.req.param("tripId"), c.req.param("householdId"));
  return c.body(null, 204);
});

/** Mounted at /api/trip-invites. Household-scoped: acts for the ACTIVE household. */
export const tripInvites = new Hono<AppEnv>();

tripInvites.post("/preview", async (c) => {
  const parsed = await readJson(c);
  if (!parsed.ok) return parsed.res;
  const input = tokenSchema.safeParse(parsed.body);
  if (!input.success) return c.json({ error: "This trip invite link is no longer valid" }, 404);
  return c.json(await repo(c).preview(input.data.token));
});

tripInvites.post("/redeem", async (c) => {
  const parsed = await readJson(c);
  if (!parsed.ok) return parsed.res;
  const input = tokenSchema.safeParse(parsed.body);
  if (!input.success) return c.json({ error: "This trip invite link is no longer valid" }, 404);
  return c.json(await repo(c).redeem(input.data.token));
});
