import { describe, expect, it, vi } from "vitest";
import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { ApiError } from "../../src/client/api/client.js";
import type { SignInMethodsInfo } from "../../src/client/api/client.js";
import { SignInMethodsCard } from "../../src/client/settings/SignInMethodsCard.js";

function info(overrides: Partial<SignInMethodsInfo> = {}): SignInMethodsInfo {
  return {
    email: "jordan@example.com",
    google: { available: true, linked: true },
    password: { available: true, set: false, updatedAt: null },
    sessions: [
      { id: "s1", current: true, method: "google", device: "Firefox on Linux", createdAt: "2026-12-01T00:00:00.000Z" },
      { id: "s2", current: false, method: "password", device: "Safari on iOS", createdAt: "2026-12-02T00:00:00.000Z" },
    ],
    ...overrides,
  };
}

function makeApi(first: SignInMethodsInfo) {
  const account = {
    signInMethods: vi.fn(async () => first),
    setPassword: vi.fn(async () => undefined),
    removePassword: vi.fn(async () => undefined),
    revokeSession: vi.fn(async () => undefined),
    signOutOtherSessions: vi.fn(async () => undefined),
  };
  return { account };
}

describe("SignInMethodsCard", () => {
  it("adds a first password without asking for a current one", async () => {
    const api = makeApi(info());
    render(<SignInMethodsCard api={api as never} />);
    expect(await screen.findByText("Linked as jordan@example.com")).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Set a password" }));
    expect(screen.queryByLabelText("Current password")).not.toBeInTheDocument();
    await userEvent.type(screen.getByLabelText("New password"), "a long enough passphrase");
    await userEvent.click(screen.getByRole("button", { name: "Save password" }));
    expect(api.account.setPassword).toHaveBeenCalledWith({ newPassword: "a long enough passphrase" });
    expect(await screen.findByRole("status")).toHaveTextContent("Password saved");
  });

  it("changing a password needs the current one, and shows the server's refusal", async () => {
    const api = makeApi(info({ password: { available: true, set: true, updatedAt: "2026-12-01T00:00:00.000Z" } }));
    api.account.setPassword.mockRejectedValueOnce(new ApiError("x", 400, "Your current password is incorrect."));
    render(<SignInMethodsCard api={api as never} />);
    await userEvent.click(await screen.findByRole("button", { name: "Change password" }));
    await userEvent.type(screen.getByLabelText("Current password"), "old password here");
    await userEvent.type(screen.getByLabelText("New password"), "a long enough passphrase");
    await userEvent.click(screen.getByRole("button", { name: "Save password" }));
    expect(api.account.setPassword).toHaveBeenCalledWith({ currentPassword: "old password here", newPassword: "a long enough passphrase" });
    expect(await screen.findByRole("alert")).toHaveTextContent("Your current password is incorrect.");
  });

  it("signs out another device but never offers to sign out this one", async () => {
    const api = makeApi(info());
    render(<SignInMethodsCard api={api as never} />);
    const thisDevice = (await screen.findByText(/Firefox on Linux · this device/)).closest("li")!;
    expect(within(thisDevice).queryByRole("button")).not.toBeInTheDocument();
    const other = screen.getByText("Safari on iOS").closest("li")!;
    await userEvent.click(within(other).getByRole("button", { name: "Sign out" }));
    expect(api.account.revokeSession).toHaveBeenCalledWith("s2");
  });

  it("only offers to remove the password while Google is linked", async () => {
    const api = makeApi(info({ google: { available: true, linked: false }, password: { available: true, set: true, updatedAt: null } }));
    render(<SignInMethodsCard api={api as never} />);
    await screen.findByText("Password");
    expect(screen.queryByRole("button", { name: "Remove" })).not.toBeInTheDocument();
  });
});
