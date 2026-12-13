import { Hono } from "hono";
import { z } from "zod";
import {
  CardRepo,
  MAX_PROTECTION_TERMS_CHARS,
  PERK_KINDS,
  PERK_CADENCES,
  RENTAL_CDW_LEVELS,
} from "../repos/card.js";
import type { UpdateCardInput, UpdatePerkInput } from "../repos/card.js";
import type { AppEnv } from "../index.js";
import { readJsonBody } from "./request.js";

const createCardSchema = z.object({
  name: z.string().min(1),
  issuer: z.string().optional(),
  pointsProgram: z.string().optional(),
  pointsBalance: z.number().int().nonnegative().optional(),
  rentalCdw: z.enum(RENTAL_CDW_LEVELS).optional(),
  tripDelayTerms: z.string().max(MAX_PROTECTION_TERMS_CHARS).optional(),
  baggageTerms: z.string().max(MAX_PROTECTION_TERMS_CHARS).optional(),
  benefitsPhone: z.string().max(40).optional(),
});

/**
 * `.nullable().optional()` is the tri-state at the HTTP boundary (absent =
 * leave, null = clear, value = set) and `.strict()` rejects unknown keys, the
 * same shape and reasoning as updatePersonSchema.
 */
const updateCardSchema = z
  .object({
    name: z.string().min(1).optional(),
    issuer: z.string().nullable().optional(),
    pointsProgram: z.string().nullable().optional(),
    pointsBalance: z.number().int().nonnegative().nullable().optional(),
    rentalCdw: z.enum(RENTAL_CDW_LEVELS).nullable().optional(),
    tripDelayTerms: z.string().max(MAX_PROTECTION_TERMS_CHARS).nullable().optional(),
    baggageTerms: z.string().max(MAX_PROTECTION_TERMS_CHARS).nullable().optional(),
    benefitsPhone: z.string().max(40).nullable().optional(),
  })
  .strict();

const createPerkSchema = z.object({
  name: z.string().min(1),
  kind: z.enum(PERK_KINDS),
  valueCents: z.number().int().positive().optional(),
  multiplier: z.number().positive().optional(),
  category: z.string().min(1).optional(),
  cadence: z.enum(PERK_CADENCES),
  resetMonthDay: z.string().optional(),
});

const updatePerkSchema = z
  .object({
    name: z.string().min(1).optional(),
    kind: z.enum(PERK_KINDS).optional(),
    valueCents: z.number().int().positive().nullable().optional(),
    multiplier: z.number().positive().nullable().optional(),
    category: z.string().min(1).nullable().optional(),
    cadence: z.enum(PERK_CADENCES).optional(),
    resetMonthDay: z.string().nullable().optional(),
  })
  .strict();

const usedSchema = z.object({ used: z.boolean() });

export const cards = new Hono<AppEnv>();

cards.get("/", async (c) =>
  c.json(await new CardRepo(c.get("db"), c.get("identity")).listWithPerks()),
);

cards.post("/", async (c) => {
  const parsed = createCardSchema.safeParse(await readJsonBody(c.req.raw));
  if (!parsed.success) {
    return c.json({ error: "Invalid card", details: parsed.error.issues }, 400);
  }
  // A viewer role reaching requireWrite() throws ForbiddenError, mapped by
  // createApp's app.onError via mapError() -- no local try/catch.
  return c.json(await new CardRepo(c.get("db"), c.get("identity")).createCard(parsed.data), 201);
});

cards.put("/:cardId", async (c) => {
  const parsed = updateCardSchema.safeParse(await readJsonBody(c.req.raw));
  if (!parsed.success) {
    return c.json({ error: "Invalid card", details: parsed.error.issues }, 400);
  }
  // NotFoundError (404), ForbiddenError (403), ValidationError (400) all
  // reach app.onError, the single status-mapping decision.
  return c.json(
    await new CardRepo(c.get("db"), c.get("identity")).updateCard(
      c.req.param("cardId"),
      parsed.data satisfies UpdateCardInput,
    ),
  );
});

cards.delete("/:cardId", async (c) => {
  await new CardRepo(c.get("db"), c.get("identity")).deleteCard(c.req.param("cardId"));
  return c.body(null, 204);
});

cards.post("/:cardId/perks", async (c) => {
  const parsed = createPerkSchema.safeParse(await readJsonBody(c.req.raw));
  if (!parsed.success) {
    return c.json({ error: "Invalid perk", details: parsed.error.issues }, 400);
  }
  // Cross-kind rules (a multiplier needs category and forbids valueCents,
  // credits need values, resetMonthDay is annual-only) live in the repo's
  // validatePerkShape -- ValidationError, 400 via mapError -- so non-HTTP
  // callers get exactly the same checks.
  return c.json(
    await new CardRepo(c.get("db"), c.get("identity")).createPerk(
      c.req.param("cardId"),
      parsed.data,
    ),
    201,
  );
});

cards.put("/:cardId/perks/:perkId", async (c) => {
  const parsed = updatePerkSchema.safeParse(await readJsonBody(c.req.raw));
  if (!parsed.success) {
    return c.json({ error: "Invalid perk", details: parsed.error.issues }, 400);
  }
  return c.json(
    await new CardRepo(c.get("db"), c.get("identity")).updatePerk(
      c.req.param("cardId"),
      c.req.param("perkId"),
      parsed.data satisfies UpdatePerkInput,
    ),
  );
});

cards.delete("/:cardId/perks/:perkId", async (c) => {
  await new CardRepo(c.get("db"), c.get("identity")).deletePerk(
    c.req.param("cardId"),
    c.req.param("perkId"),
  );
  return c.body(null, 204);
});

cards.put("/:cardId/perks/:perkId/used", async (c) => {
  const parsed = usedSchema.safeParse(await readJsonBody(c.req.raw));
  if (!parsed.success) return c.json({ error: "Expected { used: boolean }" }, 400);
  // An unknown/cross-household id throws NotFoundError -> 404; a viewer
  // throws ForbiddenError -> 403; a multiplier perk throws ValidationError
  // -> 400. All via app.onError.
  await new CardRepo(c.get("db"), c.get("identity")).setPerkUsed(
    c.req.param("cardId"),
    c.req.param("perkId"),
    parsed.data.used,
  );
  return c.body(null, 204);
});
