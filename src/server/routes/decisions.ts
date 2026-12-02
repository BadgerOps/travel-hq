import { Hono } from "hono";
import { z } from "zod";
import type { AppEnv } from "../index.js";
import { DecisionRepo } from "../repos/decision.js";
import { isJsonAction, readJsonBody } from "./request.js";
export const decisions = new Hono<AppEnv>();
decisions.use("/:tripId/decisions/*", async (c, next) => {
  if (c.req.method !== "GET" && !isJsonAction(c.req.raw))
    return c.json({ error: "Expected application/json" }, 415);
  await next();
});
decisions.get("/:tripId/decisions", async (c) =>
  c.json(
    await new DecisionRepo(c.get("db"), c.get("identity")).list(
      c.req.param("tripId"),
    ),
  ),
);
decisions.post("/:tripId/decisions", async (c) => {
  if (!isJsonAction(c.req.raw))
    return c.json({ error: "Expected application/json" }, 415);
  const b = z
    .object({ title: z.string() })
    .strict()
    .parse(await readJsonBody(c.req.raw));
  return c.json(
    await new DecisionRepo(c.get("db"), c.get("identity")).createGroup(
      c.req.param("tripId"),
      b.title,
    ),
    201,
  );
});
decisions.put("/:tripId/decisions/:groupId", async (c) => {
  const b = z
    .object({ title: z.string() })
    .strict()
    .parse(await readJsonBody(c.req.raw));
  await new DecisionRepo(c.get("db"), c.get("identity")).updateGroup(
    c.req.param("tripId"),
    c.req.param("groupId"),
    b.title,
  );
  return c.body(null, 204);
});
decisions.delete("/:tripId/decisions/:groupId", async (c) => {
  await new DecisionRepo(c.get("db"), c.get("identity")).deleteGroup(
    c.req.param("tripId"),
    c.req.param("groupId"),
  );
  return c.body(null, 204);
});
decisions.post("/:tripId/decisions/:groupId/options", async (c) =>
  c.json(
    await new DecisionRepo(c.get("db"), c.get("identity")).saveOption(
      c.req.param("tripId"),
      c.req.param("groupId"),
      await readJsonBody(c.req.raw),
    ),
    201,
  ),
);
decisions.put("/:tripId/decisions/:groupId/options/:optionId", async (c) =>
  c.json(
    await new DecisionRepo(c.get("db"), c.get("identity")).saveOption(
      c.req.param("tripId"),
      c.req.param("groupId"),
      await readJsonBody(c.req.raw),
      c.req.param("optionId"),
    ),
  ),
);
decisions.delete("/:tripId/decisions/:groupId/options/:optionId", async (c) => {
  await new DecisionRepo(c.get("db"), c.get("identity")).deleteOption(
    c.req.param("tripId"),
    c.req.param("groupId"),
    c.req.param("optionId"),
  );
  return c.body(null, 204);
});
decisions.put(
  "/:tripId/decisions/:groupId/options/:optionId/vote",
  async (c) => {
    const b = z
      .object({
        vote: z.enum(["up", "down", "favorite"]).nullable(),
        note: z.string().default(""),
      })
      .strict()
      .parse(await readJsonBody(c.req.raw));
    await new DecisionRepo(c.get("db"), c.get("identity")).vote(
      c.req.param("tripId"),
      c.req.param("groupId"),
      c.req.param("optionId"),
      b.vote,
      b.note,
    );
    return c.body(null, 204);
  },
);
decisions.post(
  "/:tripId/decisions/:groupId/options/:optionId/choose",
  async (c) =>
    c.json(
      await new DecisionRepo(c.get("db"), c.get("identity")).chooseOption(
        c.req.param("tripId"),
        c.req.param("groupId"),
        c.req.param("optionId"),
      ),
    ),
);
decisions.post("/:tripId/decisions/:groupId/reopen", async (c) => {
  await new DecisionRepo(c.get("db"), c.get("identity")).reopenGroup(
    c.req.param("tripId"),
    c.req.param("groupId"),
  );
  return c.body(null, 204);
});
