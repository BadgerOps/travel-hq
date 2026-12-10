import { afterEach, describe, expect, it, vi } from "vitest";
import {
  HOUSEHOLD_HEADER,
  createApi,
  getActiveHousehold,
  setActiveHousehold,
} from "../../../src/client/api/client.js";

function okFetch(body: unknown = {}, status = 200) {
  return vi.fn(async (_url: string, _init: RequestInit) =>
    status === 204
      ? new Response(null, { status })
      : new Response(JSON.stringify(body), { status }),
  );
}

function sentHeaders(fetchMock: ReturnType<typeof okFetch>): Record<string, string> {
  const init = fetchMock.mock.calls[0]![1];
  return (init.headers ?? {}) as Record<string, string>;
}

afterEach(() => {
  setActiveHousehold(null);
});

describe("X-Travel-HQ-Household (#90)", () => {
  it("is not sent until a household is selected", async () => {
    const fetchMock = okFetch();
    await createApi({ fetch: fetchMock as unknown as typeof fetch, household: () => null }).me();
    expect(sentHeaders(fetchMock)).not.toHaveProperty(HOUSEHOLD_HEADER);
  });

  it("is attached to reads once a household is selected", async () => {
    const fetchMock = okFetch([]);
    await createApi({
      fetch: fetchMock as unknown as typeof fetch,
      household: () => "hh-b",
    }).trips.list();
    expect(sentHeaders(fetchMock)[HOUSEHOLD_HEADER]).toBe("hh-b");
  });

  it("is merged into writes without dropping their content-type", async () => {
    const fetchMock = okFetch({ id: "hh-b", name: "B" });
    await createApi({
      fetch: fetchMock as unknown as typeof fetch,
      household: () => "hh-b",
    }).household.rename("B");
    expect(sentHeaders(fetchMock)).toEqual({
      "content-type": "application/json",
      [HOUSEHOLD_HEADER]: "hh-b",
    });
  });

  it("follows the shared store by default, and persists the choice", async () => {
    setActiveHousehold("hh-a");
    expect(getActiveHousehold()).toBe("hh-a");
    expect(localStorage.getItem("travelhq.activeHousehold")).toBe("hh-a");
    const fetchMock = okFetch();
    await createApi({ fetch: fetchMock as unknown as typeof fetch }).me();
    expect(sentHeaders(fetchMock)[HOUSEHOLD_HEADER]).toBe("hh-a");
    setActiveHousehold(null);
    expect(localStorage.getItem("travelhq.activeHousehold")).toBeNull();
  });
});

describe("account-level and owner endpoints", () => {
  it("lists, selects and creates households", async () => {
    const fetchMock = okFetch([]);
    const api = createApi({ fetch: fetchMock as unknown as typeof fetch, household: () => null });
    await api.households.list();
    await api.households.select("hh-b");
    await api.households.create("New");
    expect(fetchMock.mock.calls.map((c) => [c[0], c[1].method ?? "GET", c[1].body])).toEqual([
      ["/api/households", "GET", undefined],
      ["/api/households/active", "PUT", JSON.stringify({ householdId: "hh-b" })],
      ["/api/households", "POST", JSON.stringify({ name: "New" })],
    ]);
  });

  it("manages invite links and members", async () => {
    const fetchMock = okFetch({});
    const api = createApi({ fetch: fetchMock as unknown as typeof fetch, household: () => null });
    await api.household.invites.list();
    await api.household.invites.create({ email: "a@example.com", role: "viewer" });
    await api.household.invites.revoke("inv/1");
    await api.household.removeMember("u 1");
    await api.household.remove("Badgers");
    expect(fetchMock.mock.calls.map((c) => [c[0], c[1].method ?? "GET"])).toEqual([
      ["/api/household/invites", "GET"],
      ["/api/household/invites", "POST"],
      ["/api/household/invites/inv%2F1", "DELETE"],
      ["/api/household/members/u%201", "DELETE"],
      ["/api/household", "DELETE"],
    ]);
    expect(fetchMock.mock.calls[4]![1].body).toBe(JSON.stringify({ confirmName: "Badgers" }));
  });

  it("logs out with a POST to /auth/logout", async () => {
    const fetchMock = okFetch(undefined, 204);
    await createApi({
      fetch: fetchMock as unknown as typeof fetch,
      household: () => null,
    }).auth.logout();
    expect(fetchMock).toHaveBeenCalledWith(
      "/auth/logout",
      expect.objectContaining({ method: "POST", credentials: "same-origin" }),
    );
  });
});
