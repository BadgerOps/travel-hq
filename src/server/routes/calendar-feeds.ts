import { Hono } from "hono";
import type { AppEnv } from "../index.js";
import { CalendarFeedRepo } from "../repos/calendar-feed.js";
import { BillingRepo } from "../repos/billing.js";
import { isJsonAction, readJsonBody } from "./request.js";
export const calendarFeeds = new Hono<AppEnv>();
calendarFeeds.use("*", async (c, next) => {
  if (c.req.method !== "GET" && !isJsonAction(c.req.raw))
    return c.json({ error: "Expected application/json" }, 415);
  await next();
});
calendarFeeds.get("/", async (c) =>
  c.json(
    await new CalendarFeedRepo(
      c.get("db"),
      c.get("identity"),
      c.get("ring"),
    ).list(),
  ),
);
calendarFeeds.post("/", async (c) => {
  await new BillingRepo(c.get("db"), c.get("identity")).requireFeature(c.env, "calendar_feeds");
  return c.json(
    await new CalendarFeedRepo(
      c.get("db"),
      c.get("identity"),
      c.get("ring"),
    ).create(await readJsonBody(c.req.raw)),
    201,
  );
});
calendarFeeds.delete("/:id", async (c) => {
  await new CalendarFeedRepo(
    c.get("db"),
    c.get("identity"),
    c.get("ring"),
  ).revoke(c.req.param("id"));
  return c.body(null, 204);
});
