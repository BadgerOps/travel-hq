import { afterEach, describe, expect, it, vi } from "vitest";
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { Router } from "wouter";
import { memoryLocation } from "wouter/memory-location";
import { HouseholdMembers } from "../../../src/client/household/HouseholdMembers.js";
import { HouseholdAdmin } from "../../../src/client/household/HouseholdAdmin.js";
import { IdentityProvider } from "../../../src/client/api/identity.js";
import { ApiError, setActiveHousehold } from "../../../src/client/api/client.js";
import type { HouseholdEntry } from "../../../src/client/api/client.js";
import type { HouseholdMember } from "../../../src/client/api/types.js";
import { Shell } from "../../../src/client/components/Shell.js";
import { displayNameFor } from "../../../src/client/pages/Home.js";

const OWNER: HouseholdMember = {
  personId: "p-owner",
  displayName: "Badger",
  email: "badger@example.com",
  userId: "u-owner",
  role: "owner",
  claimed: true,
  status: "onboarded",
};
const PARTNER: HouseholdMember = {
  personId: "p-partner",
  displayName: "Robin",
  email: "robin@example.com",
  userId: "u-partner",
  role: "admin",
  claimed: false,
  status: "invited",
};

afterEach(() => {
  // The switcher persists its choice; never let one test's choice leak into the next.
  setActiveHousehold(null);
});

function membersApi() {
  return {
    household: {
      members: vi.fn(async () => [OWNER, PARTNER]),
      invite: vi.fn(),
      setRole: vi.fn(),
      removeMember: vi.fn(async () => undefined),
      invites: {
        list: vi.fn(async () => [] as unknown[]),
        create: vi.fn(async () => ({
          id: "inv-1",
          email: "new@example.com",
          kind: "join_household",
          householdId: "hh-a",
          householdName: null,
          role: "viewer",
          expiresAt: "2026-12-15T00:00:00.000Z",
          acceptedAt: null,
          revokedAt: null,
          createdAt: "2026-12-01T00:00:00.000Z",
          status: "pending",
          url: "https://trips.example/invite#abc",
        })),
        revoke: vi.fn(async () => ({ id: "inv-1", status: "revoked" })),
      },
    },
  };
}

function asIdentity(role: string, authMode: string, ui: React.ReactNode) {
  const me = async () => ({
    userId: "u-owner",
    email: "badger@example.com",
    householdId: "hh-a",
    role,
    authMode,
  });
  return render(<IdentityProvider api={{ me } as never}>{ui}</IdentityProvider>);
}

describe("HouseholdMembers owner controls", () => {
  it("lets an owner remove a member after confirming, then re-reads the roster", async () => {
    const api = membersApi();
    asIdentity("owner", "access", <HouseholdMembers api={api as never} />);
    await userEvent.click(
      await screen.findByRole("button", { name: "Remove Robin from the household" }),
    );
    await userEvent.click(screen.getByRole("button", { name: "Remove Robin" }));
    expect(api.household.removeMember).toHaveBeenCalledWith("u-partner");
    await waitFor(() => expect(api.household.members).toHaveBeenCalledTimes(2));
  });

  it("shows the server's last-owner refusal verbatim", async () => {
    const api = membersApi();
    api.household.removeMember.mockRejectedValue(
      new ApiError(
        "x",
        400,
        "A household must always have an owner. Make someone else an owner before removing the last one.",
      ),
    );
    asIdentity("owner", "access", <HouseholdMembers api={api as never} />);
    await userEvent.click(
      await screen.findByRole("button", { name: "Remove Badger from the household" }),
    );
    await userEvent.click(screen.getByRole("button", { name: "Remove Badger" }));
    expect(await screen.findByRole("alert")).toHaveTextContent(/always have an owner/);
  });

  it("offers no remove control and no invite links to an admin", async () => {
    const api = membersApi();
    asIdentity("admin", "google", <HouseholdMembers api={api as never} />);
    await screen.findByText("Robin");
    expect(screen.queryByRole("button", { name: /^Remove/ })).not.toBeInTheDocument();
    expect(screen.queryByText("Invite links")).not.toBeInTheDocument();
    expect(api.household.invites.list).not.toHaveBeenCalled();
  });

  it("under Google sign-in, an owner sees one unified invite form with multi-method copy and sends a link invite", async () => {
    const api = membersApi();
    asIdentity("owner", "google", <HouseholdMembers api={api as never} />);
    await userEvent.type(await screen.findByLabelText("Email"), "new@example.com");
    expect(screen.queryByText("Add someone directly")).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /^Invite$/ })).not.toBeInTheDocument();
    expect(screen.queryByLabelText("Name (optional)")).not.toBeInTheDocument();
    const note = screen.getByRole("note");
    expect(note).toHaveTextContent(/Google or a Travel HQ account/i);
    expect(note).toHaveTextContent(/password, passkey, or email code/i);
    expect(note).not.toHaveTextContent(/only for someone signing in with Google/i);

    await userEvent.click(screen.getByRole("button", { name: /Send invite/ }));
    expect(api.household.invites.create).toHaveBeenCalledWith({
      email: "new@example.com",
      role: "viewer",
    });
    expect(api.household.members).toHaveBeenCalledTimes(1);
    expect(await screen.findByLabelText("Invite link for new@example.com")).toHaveValue(
      "https://trips.example/invite#abc",
    );
    // No emailDelivery in the response (mail not configured): falls back to share-the-link copy.
    expect(screen.getByText(/Invite link created for new@example.com/)).toBeInTheDocument();
    // The Access-era wording is gone under Google sign-in.
    expect(screen.queryByText(/Cloudflare Access/)).not.toBeInTheDocument();
  });

  it("under Google sign-in, checking addToRoster reveals Name (optional) and refreshes the roster on submit", async () => {
    const api = membersApi();
    asIdentity("owner", "google", <HouseholdMembers api={api as never} />);
    await userEvent.type(await screen.findByLabelText("Email"), "jamie@example.com");
    await userEvent.selectOptions(screen.getByLabelText("Role"), "admin");
    await userEvent.click(
      screen.getByRole("checkbox", {
        name: /Add to household roster now so you can assign them to trips before they sign in/i,
      }),
    );
    const nameInput = screen.getByLabelText("Name (optional)");
    await userEvent.type(nameInput, "Jamie Rivera");
    await userEvent.click(screen.getByRole("button", { name: /Send invite/ }));

    expect(api.household.invites.create).toHaveBeenCalledWith({
      email: "jamie@example.com",
      role: "admin",
      addToRoster: true,
      displayName: "Jamie Rivera",
    });
    await waitFor(() => expect(api.household.members).toHaveBeenCalledTimes(2));
    // Resets checkbox and hides Name (optional) after submit.
    expect(screen.queryByLabelText("Name (optional)")).not.toBeInTheDocument();
  });

  it("under Google sign-in, checking addToRoster with blank Name omits displayName", async () => {
    const api = membersApi();
    asIdentity("owner", "google", <HouseholdMembers api={api as never} />);
    await userEvent.type(await screen.findByLabelText("Email"), "jamie@example.com");
    await userEvent.click(
      screen.getByRole("checkbox", {
        name: /Add to household roster now/i,
      }),
    );
    await userEvent.click(screen.getByRole("button", { name: /Send invite/ }));

    expect(api.household.invites.create).toHaveBeenCalledWith({
      email: "jamie@example.com",
      role: "viewer",
      addToRoster: true,
    });
    await waitFor(() => expect(api.household.members).toHaveBeenCalledTimes(2));
  });

  it("an owner can revoke a pending invite link and refreshes the roster", async () => {
    const api = membersApi();
    api.household.invites.list.mockResolvedValue([
      {
        id: "inv-9",
        email: "late@example.com",
        role: "admin",
        status: "pending",
        expiresAt: "2026-12-15T00:00:00.000Z",
      },
    ]);
    asIdentity("owner", "google", <HouseholdMembers api={api as never} />);
    const list = await screen.findByRole("list", { name: "Pending invite links" });
    await userEvent.click(
      within(list).getByRole("button", { name: "Revoke invite for late@example.com" }),
    );
    expect(api.household.invites.revoke).toHaveBeenCalledWith("inv-9");
    await waitFor(() => expect(api.household.members).toHaveBeenCalledTimes(2));
  });
});

describe("HouseholdAdmin", () => {
  function adminApi() {
    return {
      household: {
        current: vi.fn(async () => ({ id: "hh-a", name: "Badgers" })),
        rename: vi.fn(async (name: string) => ({ id: "hh-a", name })),
        remove: vi.fn(async () => undefined),
      },
    };
  }

  it("renames the household", async () => {
    const api = adminApi();
    render(<HouseholdAdmin api={api as never} />);
    const input = await screen.findByLabelText("Household name");
    await waitFor(() => expect(input).toHaveValue("Badgers"));
    await userEvent.clear(input);
    await userEvent.type(input, "The Badgers");
    await userEvent.click(screen.getByRole("button", { name: /Rename/ }));
    expect(api.household.rename).toHaveBeenCalledWith("The Badgers");
    expect(await screen.findByRole("status")).toHaveTextContent("Household renamed.");
  });

  it("only enables delete once the exact name is typed", async () => {
    const api = adminApi();
    const onDeleted = vi.fn();
    render(<HouseholdAdmin api={api as never} onDeleted={onDeleted} />);
    const button = await screen.findByRole("button", { name: /Delete household/ });
    const confirm = screen.getByLabelText("Household name to confirm");
    await userEvent.type(confirm, "badgers");
    expect(button).toBeDisabled();
    await userEvent.clear(confirm);
    await userEvent.type(confirm, "Badgers");
    expect(button).toBeEnabled();
    await userEvent.click(button);
    expect(api.household.remove).toHaveBeenCalledWith("Badgers");
    expect(onDeleted).toHaveBeenCalled();
  });
});

describe("Shell account menu (#90, #91)", () => {
  const households: HouseholdEntry[] = [
    { id: "hh-a", name: "Alpha", role: "owner", active: true },
    { id: "hh-b", name: "Bravo", role: "viewer", active: false },
  ];

  function renderShell(
    list: HouseholdEntry[],
    identity: Record<string, unknown>,
    api: unknown = { auth: { logout: vi.fn() } },
  ) {
    const providerApi = {
      me: async () => ({ userId: "u1", householdId: "hh-a", ...identity }),
      households: {
        list: vi.fn(async () => list),
        select: vi.fn(async () => list[1]),
        create: vi.fn(),
      },
    };
    const { hook } = memoryLocation({ path: "/trips/t1" });
    render(
      <IdentityProvider api={providerApi as never}>
        <Router hook={hook}>
          <Shell identity={identity as never} api={api as never}>
            <p>page</p>
          </Shell>
        </Router>
      </IdentityProvider>,
    );
    return providerApi;
  }

  it("offers a household switcher only with two or more households, and switching selects it", async () => {
    const providerApi = renderShell(households, {
      email: "ava@example.com",
      role: "owner",
      displayName: "Ava Badger",
    });
    await userEvent.click(await screen.findByRole("button", { name: "Account menu" }));
    const group = screen.getByRole("group", { name: "Switch Household" });
    expect(within(group).getByRole("button", { name: "Alpha" })).toHaveAttribute(
      "aria-current",
      "true",
    );
    await userEvent.click(within(group).getByRole("button", { name: "Bravo" }));
    await waitFor(() => expect(providerApi.households.select).toHaveBeenCalledWith("hh-b"));
  });

  it("shows the active household pill beside the avatar, and it opens the account menu", async () => {
    renderShell(households, { email: "ava@example.com", role: "owner", displayName: "Ava Badger" });
    const pill = await screen.findByRole("button", { name: "Alpha owner, active household" });
    expect(pill).toHaveClass("household-pill-btn");
    expect(pill).toHaveTextContent("Alpha");
    expect(pill).toHaveTextContent("owner");
    expect(pill).toHaveAttribute("aria-expanded", "false");
    await userEvent.click(pill);
    expect(pill).toHaveAttribute("aria-expanded", "true");
    const menu = within(screen.getByTestId("nav-user-menu"));
    expect(menu.getByText("Switch Household")).toBeInTheDocument();
    expect(menu.getByText("Account")).toBeInTheDocument();
    expect(menu.getByRole("button", { name: "Alpha" })).toHaveClass("active");
    expect(menu.getByRole("button", { name: "Alpha" })).toHaveAttribute("aria-current", "true");
    expect(menu.getByRole("button", { name: "Bravo" })).not.toHaveClass("active");
    expect(menu.getByRole("button", { name: "Bravo" })).not.toHaveAttribute("aria-current");
  });

  it("names a viewer's role on the pill", async () => {
    renderShell([{ ...households[1]!, active: true }], { email: "v@example.com", role: "viewer" });
    expect(
      await screen.findByRole("button", { name: "Bravo viewer, active household" }),
    ).toBeInTheDocument();
  });

  it("hides the switcher for a single household and shows the display name", async () => {
    renderShell([households[0]!], {
      email: "ava@example.com",
      role: "owner",
      displayName: "Ava Badger",
    });
    const button = await screen.findByRole("button", { name: "Account menu" });
    expect(button).toHaveTextContent("A");
    await userEvent.click(button);
    expect(screen.queryByRole("group", { name: "Switch Household" })).not.toBeInTheDocument();
    expect(screen.getByText("Ava Badger")).toBeInTheDocument();
  });

  it("offers Sign out only under Google sign-in, and it calls logout", async () => {
    const logout = vi.fn(async () => undefined);
    const assign = vi.fn();
    const original = window.location;
    Object.defineProperty(window, "location", {
      configurable: true,
      value: { ...original, assign },
    });
    try {
      renderShell(
        [households[0]!],
        { email: "ava@example.com", role: "owner", authMode: "google" },
        { auth: { logout } },
      );
      await userEvent.click(await screen.findByRole("button", { name: "Account menu" }));
      await userEvent.click(screen.getByRole("button", { name: "Sign out" }));
      expect(logout).toHaveBeenCalled();
      await waitFor(() => expect(assign).toHaveBeenCalledWith("/"));
    } finally {
      Object.defineProperty(window, "location", { configurable: true, value: original });
    }
  });

  it("has no Sign out under Cloudflare Access", async () => {
    renderShell([households[0]!], { email: "ava@example.com", role: "owner", authMode: "access" });
    await userEvent.click(await screen.findByRole("button", { name: "Account menu" }));
    expect(screen.queryByRole("button", { name: "Sign out" })).not.toBeInTheDocument();
  });
});

describe("Home greeting name (#91)", () => {
  it("prefers the account's display name and falls back to the email", () => {
    expect(displayNameFor("ava.b@example.com", "Ava Badger")).toBe("Ava");
    expect(displayNameFor("ava@example.com", null)).toBe("Ava");
    expect(displayNameFor("ava@example.com", "   ")).toBe("Ava");
    expect(displayNameFor(undefined, undefined)).toBeNull();
  });
});
