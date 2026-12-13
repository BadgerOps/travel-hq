import { describe, it, expect, beforeEach } from "vitest";
import { env } from "cloudflare:test";
import { ChecklistRepo } from "../../../src/server/repos/checklist.js";
import { NotFoundError, ForbiddenError, ValidationError } from "../../../src/server/repos/base.js";
import type { HouseholdContext } from "../../../src/server/repos/base.js";

const ctxA: HouseholdContext = { householdId: "hh-a", userId: "u1", role: "owner" };
const ctxB: HouseholdContext = { householdId: "hh-b", userId: "u2", role: "owner" };

beforeEach(async () => {
  await env.DB.exec("DELETE FROM checklist_item");
  await env.DB.exec("DELETE FROM person");
  await env.DB.exec("DELETE FROM trip");
  await env.DB.exec("DELETE FROM household");
  const now = new Date().toISOString();
  await env.DB.prepare("INSERT INTO household (id,name,created_at) VALUES (?,?,?)")
    .bind("hh-a", "A", now)
    .run();
  await env.DB.prepare("INSERT INTO household (id,name,created_at) VALUES (?,?,?)")
    .bind("hh-b", "B", now)
    .run();
  await env.DB.prepare("INSERT INTO trip (id,household_id,title,created_at) VALUES (?,?,?,?)")
    .bind("t1", "hh-a", "Trip", now)
    .run();
  await env.DB.prepare(
    "INSERT INTO person (id,household_id,display_name,created_at) VALUES (?,?,?,?)",
  )
    .bind("p-ava", "hh-a", "Ava", now)
    .run();
  await env.DB.prepare(
    "INSERT INTO person (id,household_id,display_name,created_at) VALUES (?,?,?,?)",
  )
    .bind("p-ben", "hh-b", "Ben", now)
    .run();
});

describe("ChecklistRepo", () => {
  it("creates a family-wide item with a null personId", async () => {
    const item = await new ChecklistRepo(env.DB, ctxA).create({
      tripId: "t1",
      label: "Pack passports",
    });
    expect(item.personId).toBeNull();
  });

  it("creates a person-assigned item", async () => {
    const item = await new ChecklistRepo(env.DB, ctxA).create({
      tripId: "t1",
      label: "Pack",
      personId: "p-ava",
    });
    expect(item.personId).toBe("p-ava");
  });

  it("404s for a trip that does not exist", async () => {
    await expect(
      new ChecklistRepo(env.DB, ctxA).create({ tripId: "nope", label: "X" }),
    ).rejects.toThrow(NotFoundError);
  });

  it("listAll returns items across trips", async () => {
    const repo = new ChecklistRepo(env.DB, ctxA);
    await repo.create({ tripId: "t1", label: "One" });
    expect((await repo.listAll()).map((i) => i.label)).toContain("One");
  });

  it("setDone marks an item done and 404s for an unknown id", async () => {
    const repo = new ChecklistRepo(env.DB, ctxA);
    const item = await repo.create({ tripId: "t1", label: "One" });
    await repo.setDone(item.id, true);
    expect((await repo.findById(item.id))?.doneAt).not.toBeNull();
    await expect(repo.setDone("nope", true)).rejects.toThrow(NotFoundError);
  });

  it("a viewer cannot create, update, or delete an item", async () => {
    const owner = new ChecklistRepo(env.DB, ctxA);
    const created = await owner.create({ tripId: "t1", label: "Pack passports" });
    const viewer = new ChecklistRepo(env.DB, { ...ctxA, role: "viewer" });
    await expect(viewer.create({ tripId: "t1", label: "X" })).rejects.toThrow(ForbiddenError);
    await expect(viewer.update(created.id, { label: "Updated" })).rejects.toThrow(ForbiddenError);
    await expect(viewer.delete(created.id)).rejects.toThrow(ForbiddenError);
  });

  it("updates label, personId, and dueOn and allows clearing nullable fields to null", async () => {
    const repo = new ChecklistRepo(env.DB, ctxA);
    const dated = await repo.create({
      tripId: "t1",
      label: "Pack passports",
      personId: "p-ava",
      dueOn: "2026-10-05",
    });
    const otherDated = await repo.create({
      tripId: "t1",
      label: "Check in",
      dueOn: "2026-10-08",
    });

    const updated = await repo.update(dated.id, {
      label: "  Pack all passports  ",
      personId: null,
      dueOn: null,
    });
    expect(updated.label).toBe("Pack all passports");
    expect(updated.personId).toBeNull();
    expect(updated.dueOn).toBeNull();

    // Clearing dueOn moves the item after dated items in listByTrip sort order.
    const listed = await repo.listByTrip("t1");
    expect(listed.map((i) => i.id)).toEqual([otherDated.id, dated.id]);
  });

  it("validates update inputs and enforces household isolation on update and delete", async () => {
    const repoA = new ChecklistRepo(env.DB, ctxA);
    const repoB = new ChecklistRepo(env.DB, ctxB);
    const itemA = await repoA.create({ tripId: "t1", label: "Pack passports" });

    await expect(repoA.update(itemA.id, { label: "   " })).rejects.toThrow(ValidationError);
    await expect(repoA.update(itemA.id, { dueOn: "not-a-date" })).rejects.toThrow(ValidationError);
    await expect(repoA.update(itemA.id, { personId: "p-ben" })).rejects.toThrow(NotFoundError);
    await expect(repoA.update("nope", { label: "X" })).rejects.toThrow(NotFoundError);

    // Another household cannot update or delete household A's item.
    await expect(repoB.update(itemA.id, { label: "Hijack" })).rejects.toThrow(NotFoundError);
    await expect(repoB.delete(itemA.id)).rejects.toThrow(NotFoundError);

    await repoA.delete(itemA.id);
    expect(await repoA.findById(itemA.id)).toBeUndefined();
    await expect(repoA.delete(itemA.id)).rejects.toThrow(NotFoundError);
  });

  it("allows collaborating households to manage private checklist items on a shared trip", async () => {
    const repoA = new ChecklistRepo(env.DB, ctxA);
    const repoB = new ChecklistRepo(env.DB, ctxB);

    const itemA = await repoA.create({ tripId: "t1", label: "Host family task" });

    // Without verified sharedTripAuthorized, household B cannot touch household A's trip.
    await expect(repoB.listByTrip("t1")).rejects.toThrow(NotFoundError);
    await expect(repoB.create({ tripId: "t1", label: "Sneak" })).rejects.toThrow(NotFoundError);

    // With verified sharedTripAuthorized, household B manages only its own rows.
    const itemB = await repoB.create(
      { tripId: "t1", label: "Collaborator task", personId: "p-ben" },
      { sharedTripAuthorized: true },
    );
    expect(itemB.personId).toBe("p-ben");

    const listA = await repoA.listByTrip("t1");
    const listB = await repoB.listByTrip("t1", { sharedTripAuthorized: true });
    expect(listA.map((i) => i.id)).toEqual([itemA.id]);
    expect(listB.map((i) => i.id)).toEqual([itemB.id]);

    // Household A cannot mutate household B's private item either.
    await expect(repoA.update(itemB.id, { label: "Nope" })).rejects.toThrow(NotFoundError);
    await expect(repoA.delete(itemB.id)).rejects.toThrow(NotFoundError);
  });
});
