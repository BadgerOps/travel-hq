import { Hono } from "hono";
import type { Context, Next } from "hono";
import { z } from "zod";
import type { AppEnv } from "../index.js";
import { HouseholdAccessError, HOUSEHOLD_HEADER } from "../auth.js";
import { AccountStore, MAX_DISPLAY_NAME_CHARS, normalizeDisplayName } from "../repos/account.js";
import type { HouseholdSummary } from "../repos/account.js";
import { ForbiddenError } from "../repos/base.js";
import { InviteStore } from "../repos/invite.js";
import type { CreatedInvite } from "../repos/invite.js";
import { SessionStore } from "../repos/session.js";
import { appOrigin, isInstanceAdmin, signupMode } from "../oidc/config.js";
import { sendInviteEmail } from "../email/invites.js";
import { THEME_IDS } from "../../shared/themes.js";

/**
 * Account-level API (#90, #91, #92): authenticated as a USER, before -- and
 * independent of -- household selection. index.ts skips household
 * resolution for these prefixes, so a caller in two households can list them
 * without first naming one, and an Instance Admin with no household at all
 * can still reach /api/admin.
 */

export type HouseholdListEntry = HouseholdSummary & { active: boolean };

async function readJson(
  c: Context<AppEnv>,
): Promise<{ ok: true; body: unknown } | { ok: false; res: Response }> {
  try {
    return { ok: true, body: await c.req.json() };
  } catch {
    return { ok: false, res: c.json({ error: "Invalid JSON body" }, 400) };
  }
}

export function inviteLink(c: Context<AppEnv>, invite: CreatedInvite) {
  const { token, ...rest } = invite;
  return { ...rest, url: `${appOrigin(c.env, c.req.raw)}/invite#${encodeURIComponent(token)}` };
}

// ------------------------------------------------------------ /api/households

export const households = new Hono<AppEnv>();

/**
 * Every household the caller is a confirmed member of, with which one this
 * request would act as (`active`): the header's choice if it names a
 * membership, else the session's persisted choice, else a sole membership.
 */
households.get("/", async (c) => {
  const principal = c.get("principal");
  const rows = await new AccountStore(c.get("db")).memberships(principal.userId);
  const requested = c.req.header(HOUSEHOLD_HEADER) ?? null;
  const ids = new Set(rows.map((r) => r.id));
  const active =
    requested !== null && ids.has(requested)
      ? requested
      : principal.activeHouseholdId && ids.has(principal.activeHouseholdId)
        ? principal.activeHouseholdId
        : rows.length === 1
          ? rows[0]!.id
          : null;
  return c.json(rows.map((row): HouseholdListEntry => ({ ...row, active: row.id === active })));
});

const createHouseholdSchema = z.object({ name: z.string().max(200) }).strict();

/**
 * Founding a NEW household. SIGNUP_MODE=open lets any signed-in user do it;
 * under invite_only it is an Instance Admin action (anyone else needs a
 * create_household invite).
 */
households.post("/", async (c) => {
  const principal = c.get("principal");
  if (signupMode(c.env) !== "open" && !isInstanceAdmin(c.env, principal.email)) {
    throw new ForbiddenError("Creating a household requires an invite");
  }
  const parsed = await readJson(c);
  if (!parsed.ok) return parsed.res;
  const input = createHouseholdSchema.safeParse(parsed.body);
  if (!input.success)
    return c.json({ error: "Invalid household", details: input.error.issues }, 400);
  const created = await new AccountStore(c.get("db")).createHousehold(
    { existingUserId: principal.userId },
    input.data.name,
    c.get("ring"),
    new Date(),
    c.env.INGEST_DOMAIN,
  );
  if (principal.sessionId) {
    await new SessionStore(c.get("db")).setActiveHousehold(
      principal.sessionId,
      created.householdId,
    );
  }
  const summary = (await new AccountStore(c.get("db")).memberships(principal.userId)).find(
    (row) => row.id === created.householdId,
  );
  return c.json({ ...summary, active: true }, 201);
});

const selectSchema = z.object({ householdId: z.string().min(1).max(100) }).strict();

/**
 * The switcher. Persists the choice on the session so a new tab opens in the
 * same household; the client ALSO sends X-Travel-HQ-Household on every
 * request, which is what actually scopes it.
 */
households.put("/active", async (c) => {
  const principal = c.get("principal");
  const parsed = await readJson(c);
  if (!parsed.ok) return parsed.res;
  const input = selectSchema.safeParse(parsed.body);
  if (!input.success)
    return c.json({ error: "Invalid selection", details: input.error.issues }, 400);
  const rows = await new AccountStore(c.get("db")).memberships(principal.userId);
  const match = rows.find((row) => row.id === input.data.householdId);
  if (!match) {
    // Byte-identical to auth.ts's refusal: not a membership oracle.
    throw new HouseholdAccessError(
      `Not a member of the requested household. Provide a valid ${HOUSEHOLD_HEADER} header.`,
    );
  }
  if (principal.sessionId) {
    await new SessionStore(c.get("db")).setActiveHousehold(principal.sessionId, match.id);
  }
  return c.json({ ...match, active: true });
});

// --------------------------------------------------------------- /api/account

export const account = new Hono<AppEnv>();

const accountSchema = z
  .object({
    displayName: z.string().max(MAX_DISPLAY_NAME_CHARS).nullable().optional(),
    theme: z.enum(THEME_IDS).nullable().optional(),
  })
  .strict()
  .refine((v) => v.displayName !== undefined || v.theme !== undefined, {
    message: "Provide at least one account field to update",
  });

/** The caller's own display name (#91) and UI theme -- theirs to edit, nobody else's. */
account.patch("/", async (c) => {
  const principal = c.get("principal");
  const parsed = await readJson(c);
  if (!parsed.ok) return parsed.res;
  const input = accountSchema.safeParse(parsed.body);
  if (!input.success)
    return c.json({ error: "Invalid account update", details: input.error.issues }, 400);
  const store = new AccountStore(c.get("db"));
  if (input.data.displayName !== undefined) {
    await store.setDisplayName(principal.userId, normalizeDisplayName(input.data.displayName));
  }
  if (input.data.theme !== undefined) {
    await store.setTheme(principal.userId, input.data.theme);
  }
  const user = await store.findById(principal.userId);
  return c.json({
    userId: principal.userId,
    email: principal.email,
    displayName: user?.displayName ?? null,
    theme: user?.theme ?? null,
  });
});

// ----------------------------------------------------------------- /api/admin

/**
 * The Instance Admin boundary (#92): INSTANCE_ADMIN_EMAILS, checked against
 * the AUTHENTICATED email on every request. Deliberately independent of any
 * household role -- an instance admin governs who may found a household, and
 * gains nothing inside households they are not a member of.
 */
async function requireInstanceAdmin(c: Context<AppEnv>, next: Next): Promise<void> {
  if (!isInstanceAdmin(c.env, c.get("principal").email)) {
    throw new ForbiddenError("Instance administrators only");
  }
  await next();
}

export const admin = new Hono<AppEnv>();
admin.use("*", requireInstanceAdmin);

admin.get("/invites", async (c) =>
  c.json(await new InviteStore(c.get("db")).listHouseholdInvites()),
);

const adminInviteSchema = z
  .object({
    email: z.string().trim().min(1).max(320),
    householdName: z.string().max(200).optional(),
  })
  .strict();

admin.post("/invites", async (c) => {
  const parsed = await readJson(c);
  if (!parsed.ok) return parsed.res;
  const input = adminInviteSchema.safeParse(parsed.body);
  if (!input.success)
    return c.json({ error: "Invalid invitation", details: input.error.issues }, 400);
  const principal = c.get("principal");
  const invite = await new InviteStore(c.get("db")).createHouseholdInvite({
    email: input.data.email,
    householdName: input.data.householdName ?? null,
    invitedByUserId: principal.userId,
  });
  const linked = inviteLink(c, invite);
  const inviter = await new AccountStore(c.get("db")).findById(principal.userId).catch(() => null);
  const emailDelivery = await sendInviteEmail(c.env, {
    kind: "create_household",
    to: invite.email,
    householdName: invite.householdName,
    inviterName: inviter?.displayName ?? null,
    inviterEmail: principal.email,
    inviteUrl: linked.url,
    expiresAt: invite.expiresAt,
  });
  return c.json({ ...linked, emailDelivery }, 201);
});

admin.delete("/invites/:id", async (c) =>
  c.json(await new InviteStore(c.get("db")).revokeHouseholdInvite(c.req.param("id"))),
);
