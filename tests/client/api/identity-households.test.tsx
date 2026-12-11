import { afterEach, describe, expect, it, vi } from "vitest";
import { useEffect } from "react";
import { act, render, screen, waitFor } from "@testing-library/react";
import {
  ApiError,
  getActiveHousehold,
  setActiveHousehold,
} from "../../../src/client/api/client.js";
import type { HouseholdEntry } from "../../../src/client/api/client.js";
import {
  IdentityProvider,
  chooseHousehold,
  useHouseholds,
  useIdentity,
} from "../../../src/client/api/identity.js";
import { AuthGate } from "../../../src/client/components/AuthGate.js";

const A: HouseholdEntry = { id: "hh-a", name: "Alpha", role: "owner", active: false };
const B: HouseholdEntry = { id: "hh-b", name: "Bravo", role: "viewer", active: false };

afterEach(() => {
  setActiveHousehold(null);
});

function makeApi(
  households: HouseholdEntry[] | Error,
  me: () => Promise<unknown> = async () => ({
    userId: "u1",
    email: "ava@example.com",
    householdId: getActiveHousehold(),
    role: "owner",
  }),
) {
  return {
    me: vi.fn(me),
    households: {
      list: vi.fn(async () => {
        if (households instanceof Error) throw households;
        return households;
      }),
      select: vi.fn(async (id: string) => ({ ...A, id, active: true })),
      create: vi.fn(),
    },
  };
}

let mounts = 0;
function Probe() {
  const identity = useIdentity();
  const { status, households, activeHouseholdId, switchHousehold } = useHouseholds();
  useEffect(() => {
    mounts++;
  }, []);
  return (
    <div>
      <span data-testid="status">{status}</span>
      <span data-testid="active">{activeHouseholdId ?? "none"}</span>
      <span data-testid="identity">{identity?.householdId ?? "none"}</span>
      <span data-testid="count">{households.length}</span>
      <button type="button" onClick={() => void switchHousehold("hh-b")}>
        switch
      </button>
    </div>
  );
}

describe("chooseHousehold", () => {
  it("keeps a remembered choice that is still a membership", () => {
    expect(chooseHousehold([A, B], "hh-b")).toBe("hh-b");
  });
  it("drops a remembered choice that is no longer a membership", () => {
    expect(chooseHousehold([A, { ...B, active: true }], "hh-gone")).toBe("hh-b");
  });
  it("falls back to the first membership, and to null for none", () => {
    expect(chooseHousehold([A, B], null)).toBe("hh-a");
    expect(chooseHousehold([], null)).toBeNull();
  });
});

describe("IdentityProvider household resolution", () => {
  it("auto-selects a sole household and only then fetches /api/me with it", async () => {
    const api = makeApi([{ ...A, active: true }]);
    render(
      <IdentityProvider api={api as never}>
        <Probe />
      </IdentityProvider>,
    );
    await waitFor(() => expect(screen.getByTestId("status")).toHaveTextContent("ready"));
    expect(screen.getByTestId("active")).toHaveTextContent("hh-a");
    expect(screen.getByTestId("identity")).toHaveTextContent("hh-a");
    expect(getActiveHousehold()).toBe("hh-a");
  });

  it("with no remembered choice, holds the tree back until a household is chosen", async () => {
    let release!: (rows: HouseholdEntry[]) => void;
    const api = makeApi([A, B]);
    api.households.list.mockImplementation(() => new Promise((r) => (release = r)));
    render(
      <IdentityProvider api={api as never}>
        <Probe />
      </IdentityProvider>,
    );
    expect(screen.queryByTestId("status")).not.toBeInTheDocument();
    expect(api.me).not.toHaveBeenCalled();
    await act(async () => release([A, B]));
    await waitFor(() => expect(screen.getByTestId("active")).toHaveTextContent("hh-a"));
  });

  it("switching households re-fetches the identity, persists the choice and remounts every page", async () => {
    setActiveHousehold("hh-a");
    const api = makeApi([A, B]);
    mounts = 0;
    render(
      <IdentityProvider api={api as never}>
        <Probe />
      </IdentityProvider>,
    );
    await waitFor(() => expect(screen.getByTestId("identity")).toHaveTextContent("hh-a"));
    const before = mounts;
    await act(async () => screen.getByText("switch").click());
    await waitFor(() => expect(screen.getByTestId("identity")).toHaveTextContent("hh-b"));
    expect(api.households.select).toHaveBeenCalledWith("hh-b");
    expect(getActiveHousehold()).toBe("hh-b");
    expect(mounts).toBeGreaterThan(before);
  });

  it("reports signedOut on a 401 and noHousehold on an empty list", async () => {
    const { offlineCache } = await import("../../../src/client/lib/offlineCache.js");
    const clearSpy = vi.spyOn(offlineCache, "clearAll").mockResolvedValue(undefined);
    const signedOut = makeApi(new ApiError("x", 401));
    const { unmount } = render(
      <IdentityProvider api={signedOut as never}>
        <Probe />
      </IdentityProvider>,
    );
    await waitFor(() => expect(screen.getByTestId("status")).toHaveTextContent("signedOut"));
    expect(clearSpy).toHaveBeenCalled();
    clearSpy.mockRestore();
    unmount();

    const empty = makeApi([], async () => {
      throw new ApiError("x", 403, "No household");
    });
    render(
      <IdentityProvider api={empty as never}>
        <Probe />
      </IdentityProvider>,
    );
    await waitFor(() => expect(screen.getByTestId("status")).toHaveTextContent("noHousehold"));
  });
});

describe("AuthGate", () => {
  it("shows a Continue with Google link that returns to the current page when signed out", async () => {
    window.history.pushState({}, "", "/trips/t1?tab=days");
    render(
      <IdentityProvider
        api={makeApi(new ApiError("x", 401, undefined, undefined, "google")) as never}
      >
        <AuthGate>
          <p>app</p>
        </AuthGate>
      </IdentityProvider>,
    );
    const link = await screen.findByRole("link", { name: "Continue with Google" });
    expect(link).toHaveAttribute(
      "href",
      `/auth/google/start?next=${encodeURIComponent("/trips/t1?tab=days")}`,
    );
    expect(screen.queryByText("app")).not.toBeInTheDocument();
    window.history.pushState({}, "", "/");
  });

  it("offers to create a household when signed in with none, and explains an invite-only refusal", async () => {
    const api = makeApi([], async () => {
      throw new ApiError("x", 403, "No household");
    });
    api.households.create.mockRejectedValue(new ApiError("x", 403, "Forbidden"));
    render(
      <IdentityProvider api={api as never}>
        <AuthGate api={api as never}>
          <p>app</p>
        </AuthGate>
      </IdentityProvider>,
    );
    const input = await screen.findByLabelText("Household name");
    await act(async () => {
      (input as HTMLInputElement).value = "";
    });
    const { default: userEvent } = await import("@testing-library/user-event");
    await userEvent.type(input, "Mine");
    await userEvent.click(screen.getByRole("button", { name: "Create household" }));
    expect(api.households.create).toHaveBeenCalledWith("Mine");
    expect(await screen.findByRole("alert")).toHaveTextContent(/needs an invite/);
  });

  it("renders the app when ready", async () => {
    render(
      <IdentityProvider api={makeApi([{ ...A, active: true }]) as never}>
        <AuthGate>
          <p>app</p>
        </AuthGate>
      </IdentityProvider>,
    );
    expect(await screen.findByText("app")).toBeInTheDocument();
  });
});
