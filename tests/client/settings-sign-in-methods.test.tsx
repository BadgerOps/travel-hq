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
      {
        id: "s1",
        current: true,
        method: "google",
        device: "Firefox on Linux",
        createdAt: "2026-12-01T00:00:00.000Z",
      },
      {
        id: "s2",
        current: false,
        method: "password",
        device: "Safari on iOS",
        createdAt: "2026-12-02T00:00:00.000Z",
      },
    ],
    ...overrides,
  };
}

function makeApi(first: SignInMethodsInfo) {
  const account = {
    signInMethods: vi.fn(async () => first),
    setPassword: vi.fn(async () => undefined),
    removePassword: vi.fn(async () => undefined),
    passkeyOptions: vi.fn(async () => ({
      challengeId: "ch-reg",
      options: {
        challenge: "QUFB",
        rp: { id: "trips.example.com", name: "Travel HQ" },
        user: { id: "dTE", name: "jordan@example.com", displayName: "Jordan" },
        pubKeyCredParams: [{ type: "public-key" as const, alg: -7 }],
      },
    })),
    registerPasskey: vi.fn(async () => ({
      passkey: {
        id: "pk-1",
        name: "Mac passkey",
        credentialId: "cred-1",
        backedUp: true,
        transports: ["internal"],
        createdAt: "2026-12-10T00:00:00.000Z",
        lastUsedAt: null,
      },
    })),
    renamePasskey: vi.fn(async () => ({ id: "pk-1", name: "iPhone Face ID" })),
    removePasskey: vi.fn(async () => undefined),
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
    expect(api.account.setPassword).toHaveBeenCalledWith({
      newPassword: "a long enough passphrase",
    });
    expect(await screen.findByRole("status")).toHaveTextContent("Password saved");
  });

  it("changing a password needs the current one, and shows the server's refusal", async () => {
    const api = makeApi(
      info({ password: { available: true, set: true, updatedAt: "2026-12-01T00:00:00.000Z" } }),
    );
    api.account.setPassword.mockRejectedValueOnce(
      new ApiError("x", 400, "Your current password is incorrect."),
    );
    render(<SignInMethodsCard api={api as never} />);
    await userEvent.click(await screen.findByRole("button", { name: "Change password" }));
    await userEvent.type(screen.getByLabelText("Current password"), "old password here");
    await userEvent.type(screen.getByLabelText("New password"), "a long enough passphrase");
    await userEvent.click(screen.getByRole("button", { name: "Save password" }));
    expect(api.account.setPassword).toHaveBeenCalledWith({
      currentPassword: "old password here",
      newPassword: "a long enough passphrase",
    });
    const form = screen.getByLabelText("Current password").closest("form")!;
    expect(await within(form).findByRole("alert")).toHaveTextContent(
      "Your current password is incorrect.",
    );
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

  it("only offers to remove the password while Google or a passkey is linked", async () => {
    const api = makeApi(
      info({
        google: { available: true, linked: false },
        password: { available: true, set: true, updatedAt: null },
        passkeys: { available: true, items: [] },
      }),
    );
    render(<SignInMethodsCard api={api as never} />);
    await screen.findByText("Password");
    expect(screen.queryByRole("button", { name: "Remove" })).not.toBeInTheDocument();
  });

  it("registers, renames, and removes passkeys", async () => {
    const origPkc = window.PublicKeyCredential;
    const origCreds = navigator.credentials;
    Object.defineProperty(window, "PublicKeyCredential", {
      configurable: true,
      value: {},
    });
    Object.defineProperty(navigator, "credentials", {
      configurable: true,
      value: {
        create: vi.fn(async () => ({
          id: "cred-1",
          rawId: new Uint8Array([1, 2]).buffer,
          type: "public-key",
          response: {
            clientDataJSON: new Uint8Array([3]).buffer,
            attestationObject: new Uint8Array([4]).buffer,
            getTransports: () => ["internal"],
          },
        })),
        get: vi.fn(),
      },
    });

    try {
      const api = makeApi(
        info({
          emailCode: { available: true },
          passkeys: {
            available: true,
            items: [
              {
                id: "pk-1",
                name: "Mac passkey",
                credentialId: "cred-1",
                backedUp: true,
                transports: ["internal"],
                createdAt: "2026-12-10T00:00:00.000Z",
                lastUsedAt: null,
              },
            ],
          },
          sessions: [
            {
              id: "s1",
              current: true,
              method: "passkey",
              device: "Safari on macOS",
              createdAt: "2026-12-10T00:00:00.000Z",
            },
          ],
        }),
      );
      render(<SignInMethodsCard api={api as never} />);
      expect(await screen.findByText("Mac passkey")).toBeInTheDocument();
      expect(screen.getByText("Synced")).toBeInTheDocument();
      expect(screen.getByText(/with a passkey/)).toBeInTheDocument();

      await userEvent.click(screen.getByRole("button", { name: "Add a passkey" }));
      expect(api.account.passkeyOptions).toHaveBeenCalledTimes(1);
      expect(api.account.registerPasskey).toHaveBeenCalledTimes(1);

      await userEvent.click(screen.getByRole("button", { name: "Rename" }));
      const nameInput = screen.getByLabelText("Passkey name");
      await userEvent.clear(nameInput);
      await userEvent.type(nameInput, "iPhone Face ID");
      await userEvent.click(screen.getByRole("button", { name: "Save" }));
      expect(api.account.renamePasskey).toHaveBeenCalledWith("pk-1", "iPhone Face ID");

      await userEvent.click(screen.getByRole("button", { name: "Remove" }));
      expect(api.account.removePasskey).not.toHaveBeenCalled();
      await userEvent.click(screen.getByRole("button", { name: "Cancel" }));
      expect(api.account.removePasskey).not.toHaveBeenCalled();

      await userEvent.click(screen.getByRole("button", { name: "Remove" }));
      await userEvent.click(screen.getByRole("button", { name: "Confirm remove" }));
      expect(api.account.removePasskey).toHaveBeenCalledWith("pk-1");
    } finally {
      Object.defineProperty(window, "PublicKeyCredential", {
        configurable: true,
        value: origPkc,
      });
      Object.defineProperty(navigator, "credentials", {
        configurable: true,
        value: origCreds,
      });
    }
  });

  it("ignores AbortError when passkey registration is cancelled", async () => {
    const origPkc = window.PublicKeyCredential;
    const origCreds = navigator.credentials;
    Object.defineProperty(window, "PublicKeyCredential", {
      configurable: true,
      value: {},
    });
    Object.defineProperty(navigator, "credentials", {
      configurable: true,
      value: {
        create: vi.fn(async () => {
          throw new DOMException("The operation was aborted.", "AbortError");
        }),
        get: vi.fn(),
      },
    });

    try {
      const api = makeApi(
        info({
          passkeys: { available: true, items: [] },
        }),
      );
      render(<SignInMethodsCard api={api as never} />);
      const addBtn = await screen.findByRole("button", { name: "Add a passkey" });
      await userEvent.click(addBtn);
      expect(addBtn).toBeEnabled();
      expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    } finally {
      Object.defineProperty(window, "PublicKeyCredential", {
        configurable: true,
        value: origPkc,
      });
      Object.defineProperty(navigator, "credentials", {
        configurable: true,
        value: origCreds,
      });
    }
  });

  it("requires confirmation before removing a password", async () => {
    const api = makeApi(
      info({
        google: { available: true, linked: true },
        password: { available: true, set: true, updatedAt: "2026-12-01T00:00:00.000Z" },
      }),
    );
    render(<SignInMethodsCard api={api as never} />);
    await userEvent.click(await screen.findByRole("button", { name: "Remove" }));
    expect(api.account.removePassword).not.toHaveBeenCalled();
    await userEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(api.account.removePassword).not.toHaveBeenCalled();

    await userEvent.click(screen.getByRole("button", { name: "Remove" }));
    await userEvent.click(screen.getByRole("button", { name: "Confirm remove" }));
    expect(api.account.removePassword).toHaveBeenCalledTimes(1);
  });
});
